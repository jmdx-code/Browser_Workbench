import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build as esbuildBuild } from 'esbuild';
import { Window } from 'happy-dom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import type {
  BrowserServiceId,
  PluginBrowserServiceDriver,
  PluginHostSdk,
  PluginHttpHandler,
  PluginSqliteDatabase,
  PluginSqliteStatement,
  PluginTabWorkerEnsureOptions,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { parseGoogleDriveFolderId } from '../src/shared/google-sheets.js';
import type { PlatformPostAdapter } from '../plugins/post-exporter/server/adapters/adapter.js';
import { parseFbPayloads } from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import { runEnrichmentPipeline } from '../plugins/post-exporter/server/enrichment-pipeline.js';
import postExporterPlugin from '../plugins/post-exporter/server/index.js';
import { PostExporterJobRunner } from '../plugins/post-exporter/server/job-runner.js';
import {
  detectDirectoryColumnSuggestions,
  detectPlatformFromCellOrUrl,
  detectPostBackfillSuggestions,
  reconstructPostUrlFromId,
  resolveDemandDrivenEnrich,
  resolveEffectiveEnrichOptions,
} from '../plugins/post-exporter/server/sheet-matcher.js';
import { writePostsToSubSheetSmart } from '../plugins/post-exporter/server/sheets-sink.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { TableAutomationRunner } from '../plugins/post-exporter/server/table-automation-runner.js';
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';
import {
  INITIAL_ENRICH,
  discoverAiStudioModelsApi,
  fetchAiStudioModelsApi,
  normalizeEnrichPayload,
} from '../plugins/post-exporter/ui/exporter-api.js';
import {
  DEFAULT_AI_STUDIO_MODEL_ID,
  DEFAULT_AI_STUDIO_MODELS,
  useAiStudioModels,
} from '../plugins/post-exporter/ui/use-ai-studio-models.js';
import type { EnrichConfig } from '../plugins/post-exporter/ui/types.js';
import {
  formatCompletionBillSummary,
  formatTodayYmd,
} from '../plugins/post-exporter/server/directory-pipeline-helpers.js';
import {
  DirectoryBatchJobRequestSchema,
  ExportEnrichOptionsSchema,
  PostBackfillJobRequestSchema,
  SKIPPED_TODAY_REASON,
  UNLIMITED_BY_COUNT_CEILING,
  WorkflowPresetConfigSchema,
  buildDefaultPreset,
  isReelPost,
  resolveCrawlLimitPlan,
  resolveEnrichPolicyDefaults,
} from '../plugins/post-exporter/server/types.js';
import {
  computeInterTargetCooldownMs,
  computeMicroBreakMs,
  resolveWarmOriginUrlForPlatform,
} from '../plugins/post-exporter/server/worker-routing.js';
import { runTabWorkerSessionLoop } from '../plugins/post-exporter/server/tab-worker-session-loop.js';

function openTestSqlite(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  const wrap = (stmt: ReturnType<DatabaseSync['prepare']>): PluginSqliteStatement => ({
    run: (...params) => stmt.run(...(params as Array<string | number | null | Uint8Array>)),
    get: (...params) =>
      stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
        Record<string, unknown> | undefined,
    all: (...params) =>
      stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
        Record<string, unknown>
      >,
  });
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => wrap(raw.prepare(sql)),
    close: () => raw.close(),
  };
}

function makeFakePost(overrides?: Partial<UnifiedPostRecord>): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: '1553722560124367',
    postUrl: 'https://www.facebook.com/reel/942202521847225/',
    publishedAtIso: '2026-11-12T10:30:00.000Z',
    publishedAtEpochMs: Date.parse('2026-11-12T10:30:00.000Z'),
    imageUrls: ['https://example.com/thumb.jpg'],
    hostedImageUrl: null,
    likesCount: 45,
    commentsCount: 10,
    sharesCount: 8,
    viewsCount: null,
    contentText: 'Original Burmese Post',
    contentTextTranslated: '中文正文翻译',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: 'Audio Transcript',
    audioTextTranslated: '',
    postType: '短视频',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: '100064599135258',
    authorName: 'Myanmar Worship',
    sourceType: 'profile',
    sourceUrl: 'https://www.facebook.com/myanmarworship',
    rawPacketSource: 'test-fixture',
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

test('sheet-matcher detects directory & backfill headers without translated-column stealing', () => {
  const dirHeaders = ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'];
  const dirSug = detectDirectoryColumnSuggestions(dirHeaders);
  assert.equal(dirSug.platformHeader, '平台');
  assert.equal(dirSug.targetNameHeader, '专页名字');
  assert.equal(dirSug.targetUrlHeader, '专页链接');
  assert.equal(dirSug.subSheetLinkHeader, '话题导出');
  assert.equal(dirSug.lastExportDateHeader, '最后导出贴文日期');
  assert.equal(dirSug.postCountHeader, '贴文数量');

  // Translated column placed BEFORE base column must NOT be stolen by base key!
  const backfillHeaders = ['贴文ID', '贴文信息翻译', '贴文OCR文本翻译', '贴文点赞量', '贴文信息'];
  const bkfSug = detectPostBackfillSuggestions(backfillHeaders);
  assert.equal(bkfSug.matchedFieldHeaders.contentTextTranslated, '贴文信息翻译');
  assert.equal(bkfSug.matchedFieldHeaders.contentText, '贴文信息');
  assert.equal(bkfSug.matchedFieldHeaders.ocrTextTranslated, '贴文OCR文本翻译');
  assert.equal(bkfSug.matchedFieldHeaders.ocrText, undefined);
  assert.equal(bkfSug.matchedFieldHeaders.likesCount, '贴文点赞量');
});

test('detectPlatformFromCellOrUrl, reconstructPostUrlFromId, and resolveDemandDrivenEnrich behave accurately', () => {
  assert.equal(detectPlatformFromCellOrUrl('FB', ''), 'facebook');
  assert.equal(detectPlatformFromCellOrUrl('IG', ''), 'instagram');
  assert.equal(detectPlatformFromCellOrUrl('YT', ''), 'youtube');
  assert.equal(detectPlatformFromCellOrUrl('TK', ''), 'tiktok');

  assert.equal(
    reconstructPostUrlFromId('#942202521847225', 'facebook'),
    'https://www.facebook.com/942202521847225',
  );
  assert.equal(
    reconstructPostUrlFromId('DgetCLLH-Po', 'instagram'),
    'https://www.instagram.com/p/DgetCLLH-Po/',
  );
  assert.equal(
    reconstructPostUrlFromId('vFsbvyZXOVg', 'youtube'),
    'https://www.youtube.com/watch?v=vFsbvyZXOVg',
  );
  assert.equal(
    reconstructPostUrlFromId('7702482093401591060', 'tiktok'),
    'https://www.tiktok.com/@tiktok/video/7702482093401591060',
  );

  const likesOnly = resolveDemandDrivenEnrich(['likesCount'], 'zh-CN', false);
  assert.deepEqual(likesOnly, {
    autoEnrich: true,
    rehostImages: false,
    translateText: false,
    ocrImages: false,
    translateOcr: false,
    transcribeAudio: false,
    targetLang: 'zh-CN',
  });

  const audioAndOcr = resolveDemandDrivenEnrich(['audioText', 'ocrTextTranslated'], 'zh-CN', false);
  assert.equal(audioAndOcr.transcribeAudio, true);
  assert.equal(audioAndOcr.ocrImages, true);
  assert.equal(audioAndOcr.translateOcr, true);
  assert.equal(audioAndOcr.translateText, false);
});

test('writePostsToSubSheetSmart aligns shuffled headers cleanly and creates new tabs with gid', async () => {
  const appendedCalls: Array<{ sheetName: string; rows: readonly (readonly (string | null)[])[] }> =
    [];
  const createdTabs: Array<{ sheetName: string; headers?: readonly string[] }> = [];
  const tabs = [{ sheetId: 101, title: 'ShuffledTab', rowCount: 10, columnCount: 10 }];

  const mockHost = {
    googleSheets: {
      parseSpreadsheetId: (raw: string) => raw,
      getSpreadsheetMeta: async () => ({
        spreadsheetId: 'sheet-1',
        title: 'Master',
        sheets: tabs,
      }),
      readSheetValues: async (_sid: string, sheetName: string) => {
        if (sheetName === 'ShuffledTab') {
          return {
            formattedRows: [
              ['贴文点赞量', '贴文信息翻译', '贴文信息', '贴文ID'],
              ['10', '旧翻译', 'Old', '#already_exists'],
            ],
            formulaRows: [
              ['贴文点赞量', '贴文信息翻译', '贴文信息', '贴文ID'],
              ['10', '旧翻译', 'Old', '#already_exists'],
            ],
          };
        }
        return { formattedRows: [], formulaRows: [] };
      },
      ensureSheetTab: async (_sid: string, name: string, headers?: readonly string[]) => {
        createdTabs.push({ sheetName: name, headers });
        return { sheetId: 777, created: true };
      },
      appendRows: async (
        _sid: string,
        name: string,
        rows: readonly (readonly (string | null)[])[],
      ) => {
        appendedCalls.push({ sheetName: name, rows });
      },
    },
  } as unknown as PluginHostSdk;

  const preset = buildDefaultPreset(Date.now());
  const dupPost = makeFakePost({ postId: 'already_exists', postUrl: 'https://fb.com/already' });
  const newPost = makeFakePost({
    postId: 'new_post_1',
    likesCount: 99,
    contentText: 'Hello Raw',
    contentTextTranslated: '你好翻译',
  });

  const summaryExisting = await writePostsToSubSheetSmart({
    host: mockHost,
    posts: [dupPost, newPost],
    preset,
    spreadsheetId: 'sheet-1',
    sheetIdHint: 101,
    sheetNameHint: 'ShuffledTab',
  });

  assert.equal(summaryExisting.sheetName, 'ShuffledTab');
  assert.equal(summaryExisting.appendedCount, 1);
  assert.equal(summaryExisting.skippedDuplicateCount, 1);
  assert.equal(summaryExisting.matchedColumnCount, 4);
  assert.deepEqual(appendedCalls[0]?.rows[0], ['99', '你好翻译', 'Hello Raw', '#new_post_1']);

  const summaryNew = await writePostsToSubSheetSmart({
    host: mockHost,
    posts: [newPost],
    preset,
    spreadsheetId: 'sheet-1',
    sheetNameHint: 'BrandNewPage',
  });
  assert.equal(summaryNew.sheetCreated, true);
  assert.equal(summaryNew.sheetId, 777);
  assert.equal(
    summaryNew.subSheetUrl,
    'https://docs.google.com/spreadsheets/d/sheet-1/edit#gid=777',
  );
  assert.equal(createdTabs[0]?.sheetName, 'BrandNewPage');
});

test('workflow presets CRUD and Mode 1 & Mode 2 runners execute end-to-end with minLikes, sub-sheets & batchUpdateCells', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-table-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);

    const savedWf = store.saveWorkflowPreset({
      name: '每日基督教专页母表',
      workflowMode: 'directory-batch',
      config: {
        spreadsheetUrlOrId: 'sheet-master',
        sheetName: '目录',
        targetKind: 'profile',
        maxCount: 25,
        minLikes: 20,
      },
    });
    assert.equal(store.listWorkflowPresets('directory-batch').length, 1);
    assert.equal(savedWf.config.minLikes, 20);
    assert.equal(store.deleteWorkflowPreset(savedWf.id), true);
    assert.equal(store.listWorkflowPresets('directory-batch').length, 0);

    const masterFormattedRows: string[][] = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Myanmar Worship', 'https://www.facebook.com/myanmarworship', '', '2026-11-01', '5'],
    ];
    const backfillFormattedRows: string[][] = [
      ['贴文ID', '平台', '贴文点赞量'],
      ['#p_fill', 'FB', ''],
      ['#p_skip', 'FB', '120'],
    ];
    const batchUpdates: Array<{
      sheetName: string;
      updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>;
    }> = [];
    const subAppends: Array<{ sheetName: string; rows: readonly (readonly (string | null)[])[] }> =
      [];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ mode, targetUrl }) => {
        if (mode === 'profile') {
          return {
            status: 'OK',
            posts: [
              makeFakePost({ postId: 'high_likes', likesCount: 150, sourceUrl: targetUrl }),
              makeFakePost({ postId: 'low_likes', likesCount: 3, sourceUrl: targetUrl }),
            ],
            warnings: [],
          };
        }
        return {
          status: 'OK',
          posts: [makeFakePost({ postId: 'p_fill', likesCount: 888, postUrl: targetUrl })],
          warnings: [],
        };
      },
    };

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.2.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-1',
            displayName: 'Chrome 004',
            alias: '004',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'ONLINE', id: null, name: null },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 2,
        createPool: <T>(items: readonly T[]) => {
          let i = 0;
          return {
            claimNext: () => {
              if (i >= items.length) return undefined;
              const next = items[i];
              i += 1;
              return next;
            },
          };
        },
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (_opts: unknown, fn: (session: unknown) => Promise<unknown>) => fn({}),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async () => ({
          spreadsheetId: 'sheet-master',
          title: 'Master',
          sheets: [
            { sheetId: 0, title: '目录', rowCount: 100, columnCount: 10 },
            { sheetId: 2, title: '贴文回填表', rowCount: 100, columnCount: 5 },
          ],
        }),
        readSheetValues: async (_sid: string, name: string) =>
          name === '目录'
            ? { formattedRows: masterFormattedRows, formulaRows: masterFormattedRows }
            : { formattedRows: backfillFormattedRows, formulaRows: backfillFormattedRows },
        ensureSheetTab: async () => ({ sheetId: 9001, created: true }),
        appendRows: async (
          _sid: string,
          sheetName: string,
          rows: readonly (readonly (string | null)[])[],
        ) => {
          subAppends.push({ sheetName, rows });
        },
        batchUpdateCells: async (
          _sid: string,
          sheetName: string,
          updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
        ) => {
          batchUpdates.push({ sheetName, updates });
        },
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner);

    // Mode 1 test: minLikes=50 filters out low_likes(3), writes high_likes(150) to new tab & updates master row
    const dirRes = await tableRunner.createAndStartDirectoryBatchJob({
      spreadsheetUrlOrId: 'sheet-master',
      masterSheetName: '目录',
      targetKind: 'profile',
      defaultPlatform: 'facebook',
      columnMapping: {
        targetUrlHeader: '专页链接',
        targetNameHeader: '专页名字',
        platformHeader: '平台',
        subSheetLinkHeader: '话题导出',
        lastExportDateHeader: '最后导出贴文日期',
        postCountHeader: '贴文数量',
      },
      useLastExportDateAsStart: true,
      maxCountPerTarget: 10,
      minLikes: 50,
      autoCreateSubSheet: true,
      writeBackMasterMeta: true,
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
    });

    // Wait briefly for async background execution to finish
    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(dirRes.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finishedDir = store.getJob(dirRes.job.id);
    assert.equal(finishedDir?.status, 'completed');
    assert.equal(finishedDir?.extractedPosts, 1);
    assert.equal(subAppends.length, 1);
    assert.equal(subAppends[0]?.sheetName, 'Myanmar Worship');
    assert.equal(subAppends[0]?.rows.length, 1);

    const masterWriteback = batchUpdates.find((b) => b.sheetName === '目录');
    assert.ok(masterWriteback);
    assert.ok(
      masterWriteback.updates.some(
        (u) =>
          u.rowNumber === 2 &&
          u.colIndex === 3 &&
          u.value === 'https://docs.google.com/spreadsheets/d/sheet-master/edit#gid=9001',
      ),
    );
    assert.ok(
      masterWriteback.updates.some((u) => u.rowNumber === 2 && u.colIndex === 5 && u.value === '6'),
    );

    // Mode 2 test: overwriteExisting=false skips row 3 ('120') and only crawls + updates row 2 ('#p_fill')
    const bkfRes = await tableRunner.createAndStartPostBackfillJob({
      spreadsheetUrlOrId: 'sheet-master',
      sheetName: '贴文回填表',
      postIdHeader: '贴文ID',
      platformHeader: '平台',
      defaultPlatform: 'facebook',
      overwriteExisting: false,
      allowRehostImages: false,
      targetLang: 'zh-CN',
      bindings: [{ fieldKey: 'likesCount', targetHeader: '贴文点赞量' }],
      profileIds: [],
    });

    assert.equal(bkfRes.skippedPreFilledRows, 1);
    assert.equal(bkfRes.items.length, 1);

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(bkfRes.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finishedBkf = store.getJob(bkfRes.job.id);
    assert.equal(finishedBkf?.status, 'completed');
    const bkfUpdate = batchUpdates.find((b) => b.sheetName === '贴文回填表');
    assert.ok(bkfUpdate);
    assert.deepEqual(bkfUpdate.updates, [{ rowNumber: 2, colIndex: 2, value: '888' }]);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-enrich resolves required stages from active columns, gracefully falls back when capabilities are absent, and persists customColumns', async () => {
  const autoLikes = resolveEffectiveEnrichOptions(
    {
      autoEnrich: true,
      rehostImages: true,
      translateText: true,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: true,
      targetLang: 'zh-CN',
    },
    [{ key: 'postId' }, { key: 'likesCount' }],
  );
  assert.equal(autoLikes.rehostImages, false);
  assert.equal(autoLikes.translateText, false);
  assert.equal(autoLikes.ocrImages, false);
  assert.equal(autoLikes.transcribeAudio, false);

  const autoRich = resolveEffectiveEnrichOptions(
    {
      autoEnrich: true,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: false,
      targetLang: 'zh-CN',
    },
    [
      { key: 'imageUrl' },
      { key: 'contentTextTranslated' },
      { key: 'ocrTextTranslated' },
      { key: 'audioText' },
    ],
  );
  assert.equal(autoRich.rehostImages, true);
  assert.equal(autoRich.translateText, true);
  assert.equal(autoRich.ocrImages, true);
  assert.equal(autoRich.translateOcr, true);
  assert.equal(autoRich.transcribeAudio, true);

  let invokedCount = 0;
  const fallbackHost = {
    capabilities: {
      list: () => [],
      invoke: async () => {
        invokedCount += 1;
        return {};
      },
    },
    imageHost: {
      uploadDataUrlOrUrl: async () => null,
    },
  } as unknown as PluginHostSdk;

  const rawPost = makeFakePost({
    contentText: 'Original text',
    contentTextTranslated: '',
    ocrText: '',
    audioText: '',
  });
  const res = await runEnrichmentPipeline({
    host: fallbackHost,
    posts: [rawPost],
    options: { ...autoRich, skipVideoCoverOcrWhenAudioEnabled: false },
    signal: new AbortController().signal,
  });

  // Missing sibling plugins must NOT throw or attempt invoke; original post data preserved!
  assert.equal(invokedCount, 0);
  assert.equal(res.posts[0]?.contentText, 'Original text');
  assert.equal(res.posts[0]?.imageUrls[0], 'https://example.com/thumb.jpg');
  assert.ok(res.warnings.some((w) => w.includes('图床')));
  assert.ok(res.warnings.some((w) => w.includes('正文翻译')));
  assert.ok(res.warnings.some((w) => w.includes('图片 OCR')));
  assert.ok(res.warnings.some((w) => w.includes('音频转录')));

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-custom-cols-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const customCols = [
      { key: 'likesCount' as const, header: '赞数' },
      { key: 'postUrl' as const, header: '链接' },
    ];
    store.createJob(
      {
        id: 'job_custom_1',
        platform: 'facebook',
        mode: 'single',
        urls: ['https://www.facebook.com/reel/1'],
        dateFrom: null,
        dateTo: null,
        maxCount: 1,
        minLikes: 0,
        taskKind: 'quick-export',
        profileIds: [],
        enrich: autoLikes,
        presetId: 'standard-17',
        customColumns: customCols,
        sheets: null,
        status: 'queued',
        totalTargets: 1,
        completedTargets: 0,
        extractedPosts: 0,
        enrichedPosts: 0,
        warningCount: 0,
        lastError: null,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        finishedAtMs: null,
      },
      [],
    );
    const reloaded = store.getJob('job_custom_1');
    assert.deepEqual(reloaded?.customColumns, customCols);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FB viewsCount extraction, IG numeric pk shortcode conversion, and Google Drive folder ID parsing', () => {
  const fbPosts = parseFbPayloads(
    [
      {
        data: {
          node: {
            __typename: 'Story',
            post_id: 'fb_vid_1001',
            attachments: [
              {
                media: {
                  __typename: 'Video',
                  id: 'vid_1001',
                  video_view_count: 24680,
                },
              },
            ],
            feedback: {
              id: 'fbk_1001',
              play_count: 24680,
              reaction_count: { count: 321 },
            },
          },
        },
      },
    ],
    'https://www.facebook.com/page1',
    'profile',
  );
  assert.equal(fbPosts.length, 1);
  assert.equal(fbPosts[0]?.viewsCount, 24680);
  assert.equal(fbPosts[0]?.likesCount, 321);

  const igNumeric = reconstructPostUrlFromId('3571234567890123456', 'instagram');
  const igCompound = reconstructPostUrlFromId('3571234567890123456_998877', 'instagram');
  const igShortcode = reconstructPostUrlFromId('DgetCLLH-Po', 'instagram');
  assert.equal(igNumeric, igCompound);
  assert.match(igNumeric ?? '', /^https:\/\/www\.instagram\.com\/p\/[A-Za-z0-9_-]+\/$/);
  assert.equal(igShortcode, 'https://www.instagram.com/p/DgetCLLH-Po/');

  assert.equal(
    parseGoogleDriveFolderId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz'),
    '1AbCdEfGhIjKlMnOpQrStUvWxYz',
  );
  assert.equal(
    parseGoogleDriveFolderId(
      'https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz?usp=sharing',
    ),
    '1AbCdEfGhIjKlMnOpQrStUvWxYz',
  );
  assert.equal(
    parseGoogleDriveFolderId('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUvWxYz'),
    '1AbCdEfGhIjKlMnOpQrStUvWxYz',
  );
  assert.equal(
    parseGoogleDriveFolderId('1AbCdEfGhIjKlMnOpQrStUvWxYz'),
    '1AbCdEfGhIjKlMnOpQrStUvWxYz',
  );
  assert.equal(parseGoogleDriveFolderId('not a folder'), null);
});

test('Mode 1 creates standalone spreadsheet via template + Drive folder and validates invalid template/folder inputs', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-template-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const createdCalls: Array<Record<string, unknown>> = [];
    const appendedRows: Array<{ spreadsheetId: string; sheetName: string; rows: string[][] }> = [];
    const masterUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];

    const mockHost = {
      signal: new AbortController().signal,
      profiles: {
        list: async () => [
          {
            id: 'prof-fb',
            displayName: '004',
            alias: '004',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'ready', id: null, name: 'acc' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 2,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        withSession: async (
          _opts: unknown,
          fn: (s: { profileId: string; operationId: string; epoch: number }) => Promise<unknown>,
        ) => fn({ profileId: 'prof-fb', operationId: 'op1', epoch: 1 }),
      },
      googleSheets: {
        parseSpreadsheetId: (raw: string) => {
          const m = raw.match(/\/d\/([a-zA-Z0-9_-]+)/);
          if (m?.[1]) return m[1];
          if (/^[a-zA-Z0-9_-]{8,}$/.test(raw.trim())) return raw.trim();
          throw Error(`无效表格链接: ${raw}`);
        },
        parseDriveFolderId: (raw: string) => parseGoogleDriveFolderId(raw),
        getSpreadsheetMeta: async (spreadsheetId: string) => ({
          spreadsheetId,
          title: spreadsheetId === 'tpl-sheet-123' ? 'Template' : 'Master',
          sheets: [
            { sheetId: 0, title: '目录', gridProperties: { rowCount: 100, columnCount: 20 } },
          ],
        }),
        createSpreadsheet: async (input: {
          title: string;
          templateSpreadsheetId?: string;
          folderId?: string;
          headers?: readonly string[];
        }) => {
          createdCalls.push({ ...input });
          return {
            spreadsheetId: 'created-child-999',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-child-999/edit',
            firstSheetId: 0,
            firstSheetName: 'Posts',
          };
        },
        readSheetValues: async (spreadsheetId: string) => {
          if (spreadsheetId === 'created-child-999') {
            return {
              spreadsheetId,
              sheetName: 'Posts',
              formattedRows: [['贴文ID', '贴文链接', '贴文点赞量']],
              formulaRows: [['贴文ID', '贴文链接', '贴文点赞量']],
            };
          }
          return {
            spreadsheetId,
            sheetName: '目录',
            formattedRows: [
              ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
              ['FB', 'New Page', 'https://www.facebook.com/newpage', '', '', '0'],
            ],
            formulaRows: [
              ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
              ['FB', 'New Page', 'https://www.facebook.com/newpage', '', '', '0'],
            ],
          };
        },
        appendRows: async (spreadsheetId: string, sheetName: string, rows: string[][]) => {
          appendedRows.push({ spreadsheetId, sheetName, rows });
          return { sheetId: 0, sheetName };
        },
        batchUpdateCells: async (
          _sid: string,
          _sheetName: string,
          updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
        ) => {
          masterUpdates.push(...updates);
        },
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const fakeFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async () => ({
        status: 'OK',
        posts: [
          makeFakePost({
            postId: 'np_1',
            postUrl: 'https://www.facebook.com/posts/np_1',
            likesCount: 42,
          }),
        ],
        warnings: [],
      }),
    };

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeFb });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner);

    await assert.rejects(
      () =>
        tableRunner.createAndStartDirectoryBatchJob(
          DirectoryBatchJobRequestSchema.parse({
            spreadsheetUrlOrId: 'master-sheet-1',
            masterSheetName: '目录',
            targetKind: 'profile',
            defaultPlatform: 'facebook',
            columnMapping: { targetUrlHeader: '专页链接' },
            subSheetTemplateUrl: 'bad url',
            autoCreateSubSheet: true,
            writeBackMasterMeta: true,
          }),
        ),
      /无效表格链接/,
    );

    await assert.rejects(
      () =>
        tableRunner.createAndStartDirectoryBatchJob(
          DirectoryBatchJobRequestSchema.parse({
            spreadsheetUrlOrId: 'master-sheet-1',
            masterSheetName: '目录',
            targetKind: 'profile',
            defaultPlatform: 'facebook',
            columnMapping: { targetUrlHeader: '专页链接' },
            subSheetFolderUrl: 'bad folder',
            autoCreateSubSheet: true,
            writeBackMasterMeta: true,
          }),
        ),
      /文件夹链接或 ID 格式无效/,
    );

    const res = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'master-sheet-1',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        subSheetTemplateUrl: 'https://docs.google.com/spreadsheets/d/tpl-sheet-123/edit',
        subSheetFolderUrl: 'https://drive.google.com/drive/folders/folder-abc-456',
        autoCreateSubSheet: true,
        writeBackMasterMeta: true,
      }),
    );

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(res.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(store.getJob(res.job.id)?.status, 'completed');
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]?.title, 'New Page');
    assert.equal(createdCalls[0]?.templateSpreadsheetId, 'tpl-sheet-123');
    assert.equal(createdCalls[0]?.folderId, 'folder-abc-456');
    assert.equal(appendedRows[0]?.spreadsheetId, 'created-child-999');
    assert.ok(
      masterUpdates.some(
        (u) =>
          u.rowNumber === 2 &&
          u.colIndex === 3 &&
          u.value === 'https://docs.google.com/spreadsheets/d/created-child-999/edit',
      ),
    );
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('carrier capability rules persist, strictly isolate per-platform crawling, and resolve capability browsers', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-carrier-rules-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const saved = store.saveCarrierRules([
      {
        profileId: 'prof-fb',
        platforms: { facebook: true, instagram: false, youtube: false, tiktok: false },
        capabilities: { ocrTranslate: true, notebooklm: false },
      },
      {
        profileId: 'prof-ig',
        platforms: { facebook: false, instagram: true, youtube: false, tiktok: false },
        capabilities: { ocrTranslate: false, notebooklm: true },
      },
      {
        profileId: 'prof-tk-offline',
        platforms: { facebook: false, instagram: false, youtube: false, tiktok: true },
        capabilities: { ocrTranslate: false, notebooklm: false },
      },
    ]);
    assert.equal(saved.length, 3);
    assert.equal(store.listCarrierRules().length, 3);

    const crawledBy: Array<{ platform: string; profileId: string }> = [];
    const mockHost = {
      signal: new AbortController().signal,
      profiles: {
        list: async () => [
          {
            id: 'prof-fb',
            displayName: '004',
            alias: '004',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'ready', id: null, name: null },
          },
          {
            id: 'prof-ig',
            displayName: 'IG1',
            alias: 'IG1',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'ready', id: null, name: null },
          },
          {
            id: 'prof-tk-offline',
            displayName: 'tiktok',
            alias: 'tiktok',
            online: false,
            readyForTasks: false,
            supportsAgentBrowser: true,
            account: { state: 'ready', id: null, name: null },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 2,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        withSession: async (
          opts: { profileId: string },
          fn: (s: { profileId: string; operationId: string; epoch: number }) => Promise<unknown>,
        ) => fn({ profileId: opts.profileId, operationId: 'op1', epoch: 1 }),
      },
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async (spreadsheetId: string) => ({
          spreadsheetId,
          title: 'MultiPlatform',
          sheets: [
            { sheetId: 0, title: '目录', gridProperties: { rowCount: 20, columnCount: 10 } },
          ],
        }),
        createSpreadsheet: async (input: { title: string }) => ({
          spreadsheetId: `child-${input.title}`,
          spreadsheetUrl: `https://docs.google.com/spreadsheets/d/child-${input.title}/edit`,
          firstSheetId: 0,
          firstSheetName: 'Posts',
        }),
        readSheetValues: async (spreadsheetId: string) => {
          if (spreadsheetId.startsWith('child-')) {
            return {
              spreadsheetId,
              sheetName: 'Posts',
              formattedRows: [['贴文ID', '贴文链接']],
              formulaRows: [['贴文ID', '贴文链接']],
            };
          }
          return {
            spreadsheetId,
            sheetName: '目录',
            formattedRows: [
              ['平台', '专页名字', '专页链接'],
              ['FB', 'FB Target', 'https://www.facebook.com/fbpage'],
              ['IG', 'IG Target', 'https://www.instagram.com/igpage/'],
              ['TK', 'TK Target', 'https://www.tiktok.com/@tkpage'],
            ],
            formulaRows: [
              ['平台', '专页名字', '专页链接'],
              ['FB', 'FB Target', 'https://www.facebook.com/fbpage'],
              ['IG', 'IG Target', 'https://www.instagram.com/igpage/'],
              ['TK', 'TK Target', 'https://www.tiktok.com/@tkpage'],
            ],
          };
        },
        appendRows: async () => ({ sheetId: 0, sheetName: 'Posts' }),
        batchUpdateCells: async () => {},
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const makeAdapter = (platform: 'facebook' | 'instagram' | 'tiktok'): PlatformPostAdapter => ({
      platform,
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'single', 'batch'],
      extract: async (ctx) => {
        crawledBy.push({ platform, profileId: ctx.session.profileId });
        return {
          status: 'OK',
          posts: [makeFakePost({ platform, postId: `${platform}_1` })],
          warnings: [],
        };
      },
    });

    const jobRunner = new PostExporterJobRunner(mockHost, store, {
      facebook: makeAdapter('facebook'),
      instagram: makeAdapter('instagram'),
      tiktok: makeAdapter('tiktok'),
    });

    assert.equal(await jobRunner.resolveProfileForCapability('ocrTranslate'), 'prof-fb');
    assert.equal(await jobRunner.resolveProfileForCapability('notebooklm'), 'prof-ig');

    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner);
    const res = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'master-multi',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
        },
        autoCreateSubSheet: true,
        writeBackMasterMeta: false,
      }),
    );

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(res.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(store.getJob(res.job.id)?.status, 'completed');
    assert.ok(crawledBy.some((c) => c.platform === 'facebook' && c.profileId === 'prof-fb'));
    assert.ok(crawledBy.some((c) => c.platform === 'instagram' && c.profileId === 'prof-ig'));
    assert.ok(!crawledBy.some((c) => c.platform === 'tiktok'));

    const items = store.listJobItems(res.job.id);
    const tkItem = items.find((item) => item.targetUrl.includes('tiktok.com'));
    assert.equal(tkItem?.status, 'failed');
    assert.match(tkItem?.errorMessage ?? '', /载体当前均离线/);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registers shared social service drivers and serves lightweight /runtime + paginated /posts routes', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-runtime-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const drivers = new Map<string, PluginBrowserServiceDriver>();
    const routes = new Map<string, PluginHttpHandler>();
    let ensureCalls = 0;
    let closedTabs = 0;

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.3.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-004',
            displayName: '004',
            alias: '004',
            browserName: '004',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            supportsTabWorkers: true,
            account: { state: 'LOGGED_IN', id: 'fb1', name: 'Nway', identityType: 'personal' },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 2,
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
        releaseReservation: () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {} as PluginHostSdk['browser'],
      workers: {
        isSupported: (pid: string) => pid === 'prof-004',
        ensure: async (opts: PluginTabWorkerEnsureOptions) => {
          ensureCalls += 1;
          const reused = opts.reuseExisting === true && opts.openIfMissing === false;
          const targetUrl =
            opts.url ?? (opts.matchUrlPrefixes?.[0] || 'https://www.instagram.com/');
          return {
            profileId: opts.profileId,
            tabId: reused ? 500 : 501,
            windowId: 1,
            url: targetUrl,
            title: reused ? 'Facebook' : 'IG',
            workerKey: opts.workerKey,
            workerVersion: '1.0.0',
            reused,
            created: !reused,
            call: async <T = unknown>(method: string): Promise<T> => {
              if (method === 'checkLogin') {
                return {
                  ok: true,
                  status: 'OK',
                  url: targetUrl,
                  title: reused ? 'Facebook' : 'Instagram',
                } as T;
              }
              throw Error(`Unexpected ${method}`);
            },
            close: async () => {
              closedTabs += 1;
              return true;
            },
          };
        },
        call: async () => {
          throw Error('unused');
        },
        getActiveWorkers: () => [],
      },
      services: {
        registerDriver: (serviceId: BrowserServiceId, driver: PluginBrowserServiceDriver) => {
          drivers.set(String(serviceId), driver);
        },
        unregisterDriver: () => {},
        getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
        getReadyProfileIds: async () => ['prof-004'],
        reportStatus: () => {},
        toggle: async () => ({
          profileId: 'prof-004',
          serviceId: 'facebook',
          enabled: true,
          status: 'ready',
          updatedAtMs: Date.now(),
        }),
        recheck: async () => ({
          profileId: 'prof-004',
          serviceId: 'facebook',
          enabled: true,
          status: 'ready',
          updatedAtMs: Date.now(),
        }),
      },
      googleSheets: {
        status: async () => ({
          authorized: true,
          authorizedEmail: 'u@example.com',
          lastError: null,
        }),
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: {
        registerRoute: (method: 'GET' | 'POST', subPath: string, handler: PluginHttpHandler) => {
          routes.set(`${method} ${subPath}`, handler);
        },
      },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    await postExporterPlugin.activate(mockHost);

    // 1. All 4 social drivers registered
    assert.deepEqual([...drivers.keys()].sort(), ['facebook', 'instagram', 'tiktok', 'youtube']);

    // Facebook never shortcuts via account.state; reconcile is null before verification,
    // and ensureReady reuses an existing FB tab without closing it
    const fbDriver = drivers.get('facebook');
    assert.ok(fbDriver);
    const fbPreReconcile = await fbDriver.reconcile?.({ profileId: 'prof-004', tabs: [] });
    assert.equal(fbPreReconcile, null);
    const fbReady = await fbDriver.ensureReady({
      profileId: 'prof-004',
      signal: new AbortController().signal,
    });
    assert.equal(fbReady.ok, true);
    assert.equal(ensureCalls, 1);
    assert.equal(closedTabs, 0);
    const fbReconcile = await fbDriver.reconcile?.({ profileId: 'prof-004', tabs: [] });
    assert.equal(fbReconcile?.status, 'ready');

    // Instagram runs single-page checkLogin and immediately closes the ephemeral test tab
    const igDriver = drivers.get('instagram');
    assert.ok(igDriver);
    const igReady = await igDriver.ensureReady({
      profileId: 'prof-004',
      signal: new AbortController().signal,
    });
    assert.equal(igReady.ok, true);
    assert.equal(ensureCalls, 2);
    assert.equal(closedTabs, 1);
    const igReconcile = await igDriver.reconcile?.({ profileId: 'prof-004', tabs: [] });
    assert.equal(igReconcile?.status, 'ready');

    // 2. Seed 3 posts in SQLite and verify /runtime vs /posts pagination vs /state
    const store = new PostExporterStore(db);
    for (let i = 1; i <= 3; i++) {
      store.upsertPost(
        makeFakePost({
          postId: `post_page_${i}`,
          postUrl: `https://www.facebook.com/posts/post_page_${i}`,
          publishedAtEpochMs: 1_790_000_000_000 + i * 1000,
        }),
        'job_pg_1',
      );
    }

    const runtimeHandler = routes.get('GET /runtime');
    const postsHandler = routes.get('GET /posts');
    const stateHandler = routes.get('GET /state');
    assert.ok(runtimeHandler && postsHandler && stateHandler);

    const runtimeBody = (await runtimeHandler({
      method: 'GET',
      path: '/runtime',
      query: {},
      body: undefined,
    })) as Record<string, unknown>;
    assert.equal('posts' in runtimeBody, false);
    assert.equal(runtimeBody.allPostsTotal, 3);
    assert.equal(Array.isArray(runtimeBody.jobs), true);
    assert.equal(Array.isArray(runtimeBody.recentLogs), true);

    const page1 = (await postsHandler({
      method: 'GET',
      path: '/posts',
      query: { offset: '0', limit: '2' },
      body: undefined,
    })) as { posts: UnifiedPostRecord[]; total: number; offset: number; limit: number };
    assert.equal(page1.total, 3);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 2);
    assert.equal(page1.posts.length, 2);

    const page2 = (await postsHandler({
      method: 'GET',
      path: '/posts',
      query: { offset: '2', limit: '2' },
      body: undefined,
    })) as { posts: UnifiedPostRecord[]; total: number; offset: number; limit: number };
    assert.equal(page2.total, 3);
    assert.equal(page2.posts.length, 1);

    const stateBody = (await stateHandler({
      method: 'GET',
      path: '/state',
      query: {},
      body: undefined,
    })) as Record<string, unknown>;
    assert.equal(Array.isArray(stateBody.posts), true);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PostExporter limitMode mutual exclusivity, recentDays override of master lastExportDate, and onlyReels filter', async () => {
  const fixedNow = Date.parse('2026-12-08T12:00:00.000Z');
  const daysPlan = resolveCrawlLimitPlan({
    limitMode: 'recent_days',
    recentDays: 7,
    maxCount: 12,
    nowMs: fixedNow,
  });
  assert.equal(daysPlan.limitMode, 'recent_days');
  assert.equal(daysPlan.recentDays, 7);
  assert.equal(daysPlan.dateFromMs, fixedNow - 7 * 86_400_000);
  assert.equal(daysPlan.dateToMs, null);
  assert.equal(daysPlan.maxCount, UNLIMITED_BY_COUNT_CEILING);

  const countPlan = resolveCrawlLimitPlan({
    limitMode: 'max_count',
    recentDays: 7,
    maxCount: 25,
    dateFrom: '2026-01-01',
    dateTo: '2026-02-01',
    nowMs: fixedNow,
  });
  assert.equal(countPlan.limitMode, 'max_count');
  assert.equal(countPlan.recentDays, null);
  assert.equal(countPlan.dateFromMs, null);
  assert.equal(countPlan.dateToMs, null);
  assert.equal(countPlan.maxCount, 25);

  assert.equal(
    isReelPost({ postType: '短视频', postUrl: 'https://www.facebook.com/watch/1' }),
    true,
  );
  assert.equal(
    isReelPost({ postType: '视频', postUrl: 'https://www.facebook.com/reel/99887766/' }),
    true,
  );
  assert.equal(
    isReelPost({ postType: '图文', postUrl: 'https://www.facebook.com/posts/123' }),
    false,
  );

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pe-limit-mode-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));

  try {
    const store = new PostExporterStore(db);
    const observedExtractCalls: Array<{
      dateFromMs: number | null;
      dateToMs: number | null;
      maxCount: number;
      onlyReels: boolean | undefined;
    }> = [];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      async extract(input) {
        observedExtractCalls.push({
          dateFromMs: input.dateFromMs,
          dateToMs: input.dateToMs,
          maxCount: input.maxCount,
          onlyReels: input.onlyReels,
        });
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              postId: 'reel_ok',
              postUrl: 'https://www.facebook.com/reel/1001/',
              postType: '短视频',
              likesCount: 240,
            }),
            makeFakePost({
              postId: 'photo_skip',
              postUrl: 'https://www.facebook.com/page/posts/1002/',
              postType: '图文',
              likesCount: 500,
            }),
            makeFakePost({
              postId: 'reel_low_likes',
              postUrl: 'https://www.facebook.com/reel/1003/',
              postType: '短视频',
              likesCount: 15,
            }),
          ],
          warnings: [],
        };
      },
    };

    const masterRows = [
      ['专页链接', '专页名字', '平台', '话题导出', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.facebook.com/myanmarworship',
        'Myanmar Worship',
        'facebook',
        '',
        '2025/01/15',
        '10',
      ],
    ];

    const subAppends: Array<{ sheetName: string; rows: readonly (readonly (string | null)[])[] }> =
      [];

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.0.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'p1',
            displayName: 'Chrome 1',
            alias: 'c1',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'User1' },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 1,
        createPool: <T>(items: readonly T[]) => {
          let i = 0;
          return {
            claimNext: () => {
              if (i >= items.length) return undefined;
              const next = items[i];
              i += 1;
              return next;
            },
          };
        },
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
        releaseReservation: () => {},
        runSoldier: async (
          _carrierId: string,
          work: (ctx: { signal: AbortSignal }) => Promise<void>,
        ) => {
          await work({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        withSession: async (
          opts: { profileId: string },
          fn: (session: unknown) => Promise<unknown>,
        ) =>
          fn({
            profileId: opts.profileId,
            tabId: 'tab-1',
            reusedExistingTab: false,
            signal: new AbortController().signal,
            page: {},
            guard: () => {},
            onResponse: () => () => {},
            captureScreenshot: async () => new Uint8Array(),
          }),
      },
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async () => ({
          spreadsheetId: 'sheet-master',
          title: 'Master',
          sheets: [{ sheetId: 0, title: '目录', rowCount: 100, columnCount: 10 }],
        }),
        readSheetValues: async () => ({ formattedRows: masterRows, formulaRows: masterRows }),
        ensureSheetTab: async () => ({ sheetId: 9002, created: true }),
        appendRows: async (
          _sid: string,
          sheetName: string,
          rows: readonly (readonly (string | null)[])[],
        ) => {
          subAppends.push({ sheetName, rows });
        },
        batchUpdateCells: async () => {},
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner);

    // 1. recent_days mode ignores old master lastExportDate (2025/01/15), uses ~7 days ago, no small maxCount cap, and filters onlyReels + minLikes
    const beforeStart = Date.now();
    const daysDir = await tableRunner.createAndStartDirectoryBatchJob({
      spreadsheetUrlOrId: 'sheet-master',
      masterSheetName: '目录',
      targetKind: 'profile',
      defaultPlatform: 'facebook',
      columnMapping: {
        targetUrlHeader: '专页链接',
        targetNameHeader: '专页名字',
        platformHeader: '平台',
        subSheetLinkHeader: '话题导出',
        lastExportDateHeader: '最后导出贴文日期',
        postCountHeader: '贴文数量',
      },
      useLastExportDateAsStart: false,
      limitMode: 'recent_days',
      recentDays: 7,
      maxCountPerTarget: 15,
      minLikes: 100,
      onlyReels: true,
      autoCreateSubSheet: true,
      writeBackMasterMeta: true,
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
    });

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(daysDir.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const savedDaysJob = store.getJob(daysDir.job.id);
    assert.equal(savedDaysJob?.status, 'completed');
    assert.equal(savedDaysJob?.limitMode, 'recent_days');
    assert.equal(savedDaysJob?.recentDays, 7);
    assert.equal(savedDaysJob?.onlyReels, true);
    assert.equal(savedDaysJob?.maxCount, UNLIMITED_BY_COUNT_CEILING);
    assert.equal(savedDaysJob?.extractedPosts, 1);

    const call1 = observedExtractCalls[0];
    assert.ok(call1);
    assert.equal(call1.maxCount, UNLIMITED_BY_COUNT_CEILING);
    assert.equal(call1.dateToMs, null);
    assert.equal(call1.onlyReels, true);
    assert.ok(
      call1.dateFromMs !== null &&
        Math.abs(call1.dateFromMs - (beforeStart - 7 * 86_400_000)) < 10_000,
    );
    assert.equal(subAppends[0]?.rows.length, 1);

    // 2. max_count mode leaves dateFromMs=null & dateToMs=null and uses exact maxCount
    const countJob = await jobRunner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: ['https://www.facebook.com/myanmarworship'],
      limitMode: 'max_count',
      maxCount: 42,
      minLikes: 0,
      onlyReels: true,
      dateFrom: '2026-01-01',
      dateTo: '2026-02-01',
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
    });

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(countJob.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const savedCountJob = store.getJob(countJob.job.id);
    assert.equal(savedCountJob?.status, 'completed');
    assert.equal(savedCountJob?.limitMode, 'max_count');
    assert.equal(savedCountJob?.recentDays, null);
    assert.equal(savedCountJob?.dateFrom, null);
    assert.equal(savedCountJob?.dateTo, null);
    assert.equal(savedCountJob?.maxCount, 42);
    assert.equal(savedCountJob?.onlyReels, true);
    assert.equal(savedCountJob?.extractedPosts, 2);

    const call2 = observedExtractCalls[1];
    assert.ok(call2);
    assert.equal(call2.dateFromMs, null);
    assert.equal(call2.dateToMs, null);
    assert.equal(call2.maxCount, 42);
    assert.equal(call2.onlyReels, true);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('per-page streaming commit persists Target 1 to sub-sheet and master sheet BEFORE Target 2 finishes, and stopping mid-Target-2 preserves Target 1', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-stream-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const createdSheets: Array<{
      title: string;
      firstSheetName?: string;
      headers?: readonly string[];
    }> = [];
    const subAppends: Array<{ spreadsheetId: string; sheetName: string; rows: string[][] }> = [];
    const masterUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];

    let markBetaStarted: (() => void) | undefined;
    const betaStarted = new Promise<void>((resolve) => {
      markBetaStarted = resolve;
    });
    let betaFinishedNormally = false;

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async ({ targetUrl, signal }) => {
        if (targetUrl.includes('/alpha')) {
          return {
            status: 'OK',
            posts: [
              makeFakePost({
                postId: 'alpha_p1',
                postUrl: 'https://www.facebook.com/alpha/posts/1',
                likesCount: 99,
                sourceUrl: targetUrl,
              }),
            ],
            warnings: [],
          };
        }
        markBetaStarted?.();
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(Error('ABORTED'));
            return;
          }
          signal.addEventListener('abort', () => reject(Error('ABORTED_BY_STOP')), { once: true });
          setTimeout(() => {
            betaFinishedNormally = true;
            resolve();
          }, 15_000);
        });
        return {
          status: 'OK',
          posts: [makeFakePost({ postId: 'beta_p1', sourceUrl: targetUrl })],
          warnings: [],
        };
      },
    };

    const masterRows = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Page Alpha', 'https://www.facebook.com/alpha', '', '', '0'],
      ['FB', 'Page Beta', 'https://www.facebook.com/beta', '', '', '0'],
    ];

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.4.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-1',
            displayName: '001',
            alias: '001',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'U1' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 1,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (_opts: unknown, fn: (session: unknown) => Promise<unknown>) => fn({}),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async (sid: string) => ({
          spreadsheetId: sid,
          title: sid,
          sheets: [
            {
              sheetId: 0,
              title: sid === 'sheet-master' ? '目录' : '贴文库',
              rowCount: 100,
              columnCount: 20,
            },
          ],
        }),
        createSpreadsheet: async (input: {
          title: string;
          firstSheetName?: string;
          headers?: readonly string[];
        }) => {
          createdSheets.push(input);
          return {
            spreadsheetId: `child-${createdSheets.length}`,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/child-${createdSheets.length}/edit`,
            firstSheetId: 0,
            firstSheetName: input.firstSheetName ?? '贴文库',
          };
        },
        readSheetValues: async (sid: string) => {
          if (sid === 'sheet-master') {
            return { formattedRows: masterRows, formulaRows: masterRows };
          }
          return {
            formattedRows: [['贴文ID', '贴文链接', '贴文点赞量']],
            formulaRows: [['贴文ID', '贴文链接', '贴文点赞量']],
          };
        },
        appendRows: async (sid: string, sheetName: string, rows: string[][]) => {
          subAppends.push({ spreadsheetId: sid, sheetName, rows });
        },
        batchUpdateCells: async (
          _sid: string,
          _sheetName: string,
          updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
        ) => {
          masterUpdates.push(...updates);
        },
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
    });

    const started = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-master',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        autoCreateSubSheet: true,
        writeBackMasterMeta: true,
      }),
    );

    await betaStarted;

    // Wait briefly for Target 1's async streaming commit to complete WHILE Target 2 is still running
    for (let w = 0; w < 50; w++) {
      if (
        masterUpdates.some((u) => u.rowNumber === 2) &&
        store.getJob(started.job.id)?.writtenTargets === 1
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Target 1 MUST ALREADY be persisted to sub-sheet ('贴文库') AND master sheet BEFORE Target 2 completes!
    assert.equal(betaFinishedNormally, false);
    assert.equal(createdSheets.length, 1);
    assert.equal(createdSheets[0]?.title, 'Page Alpha');
    assert.equal(createdSheets[0]?.firstSheetName, '贴文库');
    assert.equal(subAppends.length, 1);
    assert.equal(subAppends[0]?.spreadsheetId, 'child-1');
    assert.equal(subAppends[0]?.sheetName, '贴文库');
    assert.ok(
      masterUpdates.some(
        (u) =>
          u.rowNumber === 2 &&
          u.colIndex === 3 &&
          u.value === 'https://docs.google.com/spreadsheets/d/child-1/edit',
      ),
    );
    assert.ok(masterUpdates.some((u) => u.rowNumber === 2 && u.colIndex === 5 && u.value === '1'));
    const midJob = store.getJob(started.job.id);
    assert.equal(midJob?.writtenTargets, 1);
    assert.match(midJob?.stageSummary ?? '', /已落表 1\/2/);

    // Now stop mid-Target-2 and verify Target 1 stays 100% intact
    await tableRunner.stopJob(started.job.id, '用户中途停止');
    for (let w = 0; w < 50; w++) {
      if (!tableRunner.hasActiveExecution()) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const stoppedJob = store.getJob(started.job.id);
    assert.equal(stoppedJob?.status, 'stopped');
    assert.equal(stoppedJob?.writtenTargets, 1);
    assert.equal(stoppedJob?.appendedPosts, 1);
    assert.ok(!(stoppedJob?.stageSummary ?? '').includes('今日已导跳过'));
    assert.match(stoppedJob?.stageSummary ?? '', /未完成跳过 1/);
    assert.equal(createdSheets.length, 1);
    assert.equal(subAppends.length, 1);
    assert.equal(store.listPosts({ jobId: started.job.id }).length, 1);

    const items = store.listJobItems(started.job.id);
    const alphaItem = items.find((it) => it.targetUrl.includes('/alpha'));
    const betaItem = items.find((it) => it.targetUrl.includes('/beta'));
    assert.equal(alphaItem?.status, 'completed');
    assert.equal(betaItem?.status, 'skipped');

    const jobsWithRetry = store.listJobsWithRetryState(10);
    assert.equal(jobsWithRetry[0]?.canRetryFailed, true);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skipExportedToday skips rows exported today accurately and completes cleanly when all rows were exported today', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-skip-today-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const fixedNow = Date.parse('2026-12-08T12:00:00.000Z');
    const todayYmd = formatTodayYmd(fixedNow);
    const todaySlash = todayYmd.replace(/-/g, '/');
    const crawledUrls: string[] = [];

    let sheetRows: string[][] = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Done Today', 'https://www.facebook.com/done_today', '', todaySlash, '5'],
      ['FB', 'Done Yesterday', 'https://www.facebook.com/done_yesterday', '', '2026-12-07', '2'],
      ['FB', 'Never Done', 'https://www.facebook.com/never_done', '', '', '0'],
    ];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async ({ targetUrl }) => {
        crawledUrls.push(targetUrl);
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              postId: `p_${crawledUrls.length}`,
              postUrl: `${targetUrl}/posts/${crawledUrls.length}`,
              sourceUrl: targetUrl,
            }),
          ],
          warnings: [],
        };
      },
    };

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.4.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-1',
            displayName: '001',
            alias: '001',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'U1' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 1,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (_opts: unknown, fn: (session: unknown) => Promise<unknown>) => fn({}),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async (sid: string) => ({
          spreadsheetId: sid,
          title: sid,
          sheets: [{ sheetId: 0, title: '目录', rowCount: 100, columnCount: 10 }],
        }),
        readSheetValues: async () => ({ formattedRows: sheetRows, formulaRows: sheetRows }),
        ensureSheetTab: async () => ({ sheetId: 700, created: true }),
        appendRows: async () => {},
        batchUpdateCells: async () => {},
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
      nowMs: () => fixedNow,
    });

    const partial = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-skip',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        skipExportedToday: true,
        autoCreateSubSheet: true,
        writeBackMasterMeta: true,
      }),
    );

    assert.equal(partial.skippedTodayRows, 1);
    for (let w = 0; w < 40; w++) {
      const latest = store.getJob(partial.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const donePartial = store.getJob(partial.job.id);
    assert.equal(donePartial?.status, 'completed');
    assert.equal(donePartial?.skippedTargets, 1);
    assert.equal(donePartial?.writtenTargets, 2);
    assert.match(donePartial?.stageSummary ?? '', /今日已导跳过 1/);
    assert.ok(!(donePartial?.stageSummary ?? '').includes('未完成跳过'));
    assert.deepEqual(crawledUrls, [
      'https://www.facebook.com/done_yesterday',
      'https://www.facebook.com/never_done',
    ]);
    const todayItem = store
      .listJobItems(partial.job.id)
      .find((it) => it.targetUrl.includes('/done_today'));
    assert.equal(todayItem?.status, 'skipped');
    assert.equal(todayItem?.errorMessage, SKIPPED_TODAY_REASON);

    // When ALL rows in range were already exported today, complete immediately with 0 crawls
    crawledUrls.length = 0;
    sheetRows = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Done 1', 'https://www.facebook.com/d1', '', todayYmd, '3'],
      ['FB', 'Done 2', 'https://www.facebook.com/d2', '', todaySlash, '4'],
    ];
    const allSkipped = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-skip',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        skipExportedToday: true,
      }),
    );
    assert.equal(allSkipped.skippedTodayRows, 2);
    assert.equal(allSkipped.job.status, 'completed');
    assert.equal(allSkipped.job.skippedTargets, 2);
    assert.equal(allSkipped.job.writtenTargets, 0);
    assert.equal(crawledUrls.length, 0);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('retry-failed re-runs ONLY failed targets for directory-batch across restart and quick-export via HTTP route', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-retry-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const fixedNow = Date.parse('2026-12-08T12:00:00.000Z');
    const todayYmd = formatTodayYmd(fixedNow);
    const crawledUrls: string[] = [];
    let failBeta = true;

    const masterRows = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Alpha OK', 'https://www.facebook.com/alpha_ok', '', '2026-12-01', '1'],
      ['FB', 'Beta Flaky', 'https://www.facebook.com/beta_flaky', '', '2026-12-01', '2'],
      ['FB', 'Gamma Today', 'https://www.facebook.com/gamma_today', '', todayYmd, '3'],
    ];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async ({ targetUrl }) => {
        crawledUrls.push(targetUrl);
        if (targetUrl.includes('/beta_flaky') && failBeta) {
          return { status: 'ERROR', posts: [], warnings: [], errorMessage: 'TEMPORARY_NET_ERR' };
        }
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              postId: `retry_post_${crawledUrls.length}`,
              postUrl: `${targetUrl}/posts/${crawledUrls.length}`,
              sourceUrl: targetUrl,
            }),
          ],
          warnings: [],
        };
      },
    };

    const routes = new Map<string, PluginHttpHandler>();
    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.4.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-1',
            displayName: '001',
            alias: '001',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'U1' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 1,
        createPool: <T>(items: readonly T[]) => {
          let idx = 0;
          return {
            claimNext: () => {
              if (idx >= items.length) return undefined;
              const next = items[idx];
              idx += 1;
              return next;
            },
          };
        },
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (_opts: unknown, fn: (session: unknown) => Promise<unknown>) => fn({}),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        parseDriveFolderId: (raw: string) => parseGoogleDriveFolderId(raw),
        getSpreadsheetMeta: async (sid: string) => ({
          spreadsheetId: sid,
          title: sid,
          sheets: [{ sheetId: 0, title: '目录', rowCount: 100, columnCount: 10 }],
        }),
        readSheetValues: async () => ({ formattedRows: masterRows, formulaRows: masterRows }),
        ensureSheetTab: async () => ({ sheetId: 800, created: true }),
        appendRows: async () => {},
        batchUpdateCells: async () => {},
        status: async () => ({
          authorized: true,
          authorizedEmail: 'u@example.com',
          lastError: null,
        }),
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: {
        registerRoute: (method: 'GET' | 'POST', subPath: string, handler: PluginHttpHandler) => {
          routes.set(`${method} ${subPath}`, handler);
        },
      },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const store1 = new PostExporterStore(db);
    const jobRunner1 = new PostExporterJobRunner(
      mockHost,
      store1,
      { facebook: fakeAdapter },
      {
        interTargetDelayMs: 0,
      },
    );
    const tableRunner1 = new TableAutomationRunner(mockHost, store1, jobRunner1, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
      nowMs: () => fixedNow,
    });

    const firstRun = await tableRunner1.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-retry-master',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        skipExportedToday: true,
        enrich: {
          rehostImages: false,
          translateText: false,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: false,
          targetLang: 'zh-CN',
          textTranslationEngine: 'ai-studio',
        },
        presetId: 'standard-17',
      }),
    );

    for (let w = 0; w < 40; w++) {
      const latest = store1.getJob(firstRun.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const doneFirst = store1.getJob(firstRun.job.id);
    assert.equal(doneFirst?.status, 'completed');
    assert.equal(doneFirst?.writtenTargets, 1);
    assert.equal(doneFirst?.failedTargets, 1);
    assert.equal(doneFirst?.skippedTargets, 1);
    assert.deepEqual(crawledUrls, [
      'https://www.facebook.com/alpha_ok',
      'https://www.facebook.com/beta_flaky',
    ]);

    // Simulate process restart with a brand-new Store & TableAutomationRunner reading persisted SQLite retry metadata
    crawledUrls.length = 0;
    failBeta = false;
    const storeAfterRestart = new PostExporterStore(db);
    const jobsState = storeAfterRestart.listJobsWithRetryState(10);
    const firstJobView = jobsState.find((j) => j.id === firstRun.job.id);
    assert.equal(firstJobView?.canRetryFailed, true);
    assert.equal(firstJobView?.failedTargets, 1);

    const jobRunner2 = new PostExporterJobRunner(
      mockHost,
      storeAfterRestart,
      { facebook: fakeAdapter },
      { interTargetDelayMs: 0 },
    );
    const tableRunner2 = new TableAutomationRunner(mockHost, storeAfterRestart, jobRunner2, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
      nowMs: () => fixedNow,
    });

    const retried = await tableRunner2.retryFailedDirectoryBatchJob(firstRun.job.id);
    assert.equal(retried.retriedCount, 1);
    assert.equal(retried.sourceJobId, firstRun.job.id);
    assert.equal(retried.job.enrich.textTranslationEngine, 'ai-studio');

    for (let w = 0; w < 40; w++) {
      const latest = storeAfterRestart.getJob(retried.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // ONLY the failed row (Beta Flaky) was re-crawled — Alpha OK and Gamma Today were NOT touched!
    assert.deepEqual(crawledUrls, ['https://www.facebook.com/beta_flaky']);
    const doneRetry = storeAfterRestart.getJob(retried.job.id);
    assert.equal(doneRetry?.status, 'completed');
    assert.equal(doneRetry?.writtenTargets, 1);
    assert.equal(doneRetry?.failedTargets, 0);

    // Also verify HTTP route POST /jobs/retry-failed returns 400 NO_FAILED_ITEMS for clean completed jobs
    // and supports retrying failed items of a quick-export job
    await postExporterPlugin.activate(mockHost);
    const retryRoute = routes.get('POST /jobs/retry-failed');
    assert.ok(retryRoute);

    const noFailResp = (await retryRoute({
      method: 'POST',
      path: '/jobs/retry-failed',
      query: {},
      body: { jobId: retried.job.id },
    })) as { status?: number; body?: { code?: string } };
    assert.equal(noFailResp.status, 400);
    assert.equal(noFailResp.body?.code, 'NO_FAILED_ITEMS');

    // Seed a quick-export job with 1 completed item + 1 failed item
    const now = Date.now();
    storeAfterRestart.createJob(
      {
        id: 'exp_retry_src',
        platform: 'facebook',
        mode: 'batch',
        urls: ['https://www.facebook.com/ok_post', 'https://www.facebook.com/failed_post'],
        dateFrom: null,
        dateTo: null,
        maxCount: 10,
        minLikes: 0,
        taskKind: 'quick-export',
        profileIds: [],
        enrich: ExportEnrichOptionsSchema.parse({}),
        presetId: 'standard-17',
        sheets: null,
        status: 'completed',
        totalTargets: 2,
        completedTargets: 2,
        failedTargets: 1,
        extractedPosts: 1,
        enrichedPosts: 0,
        warningCount: 0,
        lastError: 'NET_FAIL',
        createdAtMs: now,
        updatedAtMs: now,
        finishedAtMs: now,
      },
      [
        {
          id: 'exp_retry_src_1',
          jobId: 'exp_retry_src',
          targetUrl: 'https://www.facebook.com/ok_post',
          status: 'completed',
          assignedProfileId: 'prof-1',
          extractedCount: 1,
          errorMessage: null,
          updatedAtMs: now,
        },
        {
          id: 'exp_retry_src_2',
          jobId: 'exp_retry_src',
          targetUrl: 'https://www.facebook.com/failed_post',
          status: 'failed',
          assignedProfileId: 'prof-1',
          extractedCount: 0,
          errorMessage: 'NET_FAIL',
          updatedAtMs: now,
        },
      ],
    );

    const quickRetried = (await retryRoute({
      method: 'POST',
      path: '/jobs/retry-failed',
      query: {},
      body: { jobId: 'exp_retry_src' },
    })) as { ok?: boolean; retriedCount?: number; job?: { urls?: string[] } };
    assert.equal(quickRetried.ok, true);
    assert.equal(quickRetried.retriedCount, 1);
    assert.deepEqual(quickRetried.job?.urls, ['https://www.facebook.com/failed_post']);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('per-platform cooldowns and per-profile circuit breaker isolate failing or gated profiles without killing healthy siblings', async () => {
  // 1. Verify per-platform default cooldown ranges
  assert.equal(
    computeInterTargetCooldownMs('youtube', undefined, () => 0),
    3_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('youtube', undefined, () => 0.99999),
    6_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('instagram', undefined, () => 0),
    6_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('instagram', undefined, () => 0.99999),
    12_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('facebook', undefined, () => 0),
    10_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('facebook', undefined, () => 0.99999),
    20_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('tiktok', undefined, () => 0),
    15_000,
  );
  assert.equal(
    computeInterTargetCooldownMs('tiktok', undefined, () => 0.99999),
    26_000,
  );

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-breaker-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const cooldownCalls: string[] = [];
    const attemptsByProfile: Record<string, string[]> = {
      'prof-bad': [],
      'prof-good': [],
    };
    let badMode: 'login_gate' | 'consecutive_err' = 'login_gate';

    const masterRows = [
      ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
      ['FB', 'Page 1', 'https://www.facebook.com/p1', '', '', '0'],
      ['FB', 'Page 2', 'https://www.facebook.com/p2', '', '', '0'],
      ['FB', 'Page 3', 'https://www.facebook.com/p3', '', '', '0'],
      ['FB', 'Page 4', 'https://www.facebook.com/p4', '', '', '0'],
    ];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async ({ targetUrl, session }) => {
        const pid = session.profileId;
        attemptsByProfile[pid] = [...(attemptsByProfile[pid] ?? []), targetUrl];
        if (pid === 'prof-bad') {
          await new Promise((r) => setTimeout(r, 10));
          if (badMode === 'login_gate') {
            return {
              status: 'LOGIN_REQUIRED',
              posts: [],
              warnings: [],
              errorMessage: '账号登录已失效',
            };
          }
          return {
            status: 'ERROR',
            posts: [],
            warnings: [],
            errorMessage: 'PROFILE_NETWORK_BROKEN',
          };
        }
        await new Promise((r) => setTimeout(r, 25));
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              postId: `ok_${targetUrl.slice(-2)}`,
              postUrl: `${targetUrl}/posts/1`,
              sourceUrl: targetUrl,
            }),
          ],
          warnings: [],
        };
      },
    };

    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.4.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-bad',
            displayName: 'Bad',
            alias: 'bad',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'Bad' },
          },
          {
            id: 'prof-good',
            displayName: 'Good',
            alias: 'good',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u2', name: 'Good' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 2,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (
          opts: { profileId: string },
          fn: (s: { profileId: string }) => Promise<unknown>,
        ) => fn({ profileId: opts.profileId }),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        getSpreadsheetMeta: async (sid: string) => ({
          spreadsheetId: sid,
          title: sid,
          sheets: [{ sheetId: 0, title: '目录', rowCount: 100, columnCount: 10 }],
        }),
        readSheetValues: async () => ({ formattedRows: masterRows, formulaRows: masterRows }),
        ensureSheetTab: async () => ({ sheetId: 901, created: true }),
        appendRows: async () => {},
        batchUpdateCells: async () => {},
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner, {
      interTargetDelayMs: (platform) => {
        cooldownCalls.push(platform);
        return 0;
      },
      masterWriteMinIntervalMs: 0,
      consecutiveFailuresToTrip: 2,
    });

    // Case A: Single-account LOGIN_REQUIRED immediately trips ONLY prof-bad and requeues its target to prof-good
    badMode = 'login_gate';
    const gateJob = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-breaker',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
        },
      }),
    );

    for (let w = 0; w < 80; w++) {
      const latest = store.getJob(gateJob.job.id);
      if (
        latest?.status === 'completed' ||
        latest?.status === 'failed' ||
        latest?.status === 'login_required'
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const doneGate = store.getJob(gateJob.job.id);
    assert.equal(doneGate?.status, 'completed');
    assert.equal(doneGate?.writtenTargets, 4);
    assert.equal(doneGate?.failedTargets, 0);
    // prof-bad MUST halt immediately after 1 gate hit (NEVER bypass/retry!)
    assert.equal(attemptsByProfile['prof-bad']?.length, 1);
    assert.equal(attemptsByProfile['prof-good']?.length, 4);
    // Inter-target cooldown ran between consecutive targets on prof-good (3 gaps for 4 targets!)
    assert.equal(cooldownCalls.length, 3);

    // Case B: Consecutive non-gate errors trip ONLY prof-bad at threshold=2 while prof-good finishes batch
    badMode = 'consecutive_err';
    attemptsByProfile['prof-bad'] = [];
    attemptsByProfile['prof-good'] = [];
    const consecJob = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-breaker',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
        },
      }),
    );

    for (let w = 0; w < 80; w++) {
      const latest = store.getJob(consecJob.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const doneConsec = store.getJob(consecJob.job.id);
    assert.equal(doneConsec?.status, 'completed');
    // prof-bad stopped after hitting 2 consecutive failures (never touched remaining targets)
    assert.equal(attemptsByProfile['prof-bad']?.length, 2);
    // prof-good rescued the tripping target + remaining targets (3 written, 1 failed from 1st attempt)
    assert.equal(doneConsec?.writtenTargets, 3);
    assert.equal(doneConsec?.failedTargets, 1);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('new enrich policy and skipExportedToday schema fields parse cleanly and survive resolveEffectiveEnrichOptions', () => {
  const parsedEnrich = ExportEnrichOptionsSchema.parse({
    autoEnrich: true,
    translateText: true,
    transcribeAudio: true,
    targetLang: 'zh-CN',
    requireColabForAudio: false,
    maxAudioDurationSec: 1200,
    textTranslationEngine: 'ai-studio',
    audioTranslationEngine: 'google',
  });
  assert.equal(parsedEnrich.requireColabForAudio, false);
  assert.equal(parsedEnrich.maxAudioDurationSec, 1200);
  assert.equal(parsedEnrich.textTranslationEngine, 'ai-studio');
  assert.equal(parsedEnrich.audioTranslationEngine, 'google');

  assert.deepEqual(resolveEnrichPolicyDefaults({}), {
    requireColabForAudio: true,
    maxAudioDurationSec: 900,
    textTranslationEngine: 'google',
    audioTranslationEngine: 'notebooklm',
  });

  // Bounds & enum validation
  assert.throws(() => ExportEnrichOptionsSchema.parse({ maxAudioDurationSec: 10 }));
  assert.throws(() => ExportEnrichOptionsSchema.parse({ maxAudioDurationSec: 20_000 }));
  assert.throws(() => ExportEnrichOptionsSchema.parse({ textTranslationEngine: 'deepl' }));
  assert.throws(() => ExportEnrichOptionsSchema.parse({ audioTranslationEngine: 'whisper' }));

  // resolveEffectiveEnrichOptions with autoEnrich=true MUST preserve the 4 new policy fields
  const effective = resolveEffectiveEnrichOptions(parsedEnrich, [
    { key: 'contentTextTranslated' },
    { key: 'audioTextTranslated' },
  ]);
  assert.equal(effective.translateText, true);
  assert.equal(effective.transcribeAudio, true);
  assert.equal(effective.requireColabForAudio, false);
  assert.equal(effective.maxAudioDurationSec, 1200);
  assert.equal(effective.textTranslationEngine, 'ai-studio');
  assert.equal(effective.audioTranslationEngine, 'google');

  const parsedDir = DirectoryBatchJobRequestSchema.parse({
    spreadsheetUrlOrId: 'sheet-1',
    columnMapping: { targetUrlHeader: '专页链接' },
    skipExportedToday: true,
    enrich: parsedEnrich,
  });
  assert.equal(parsedDir.skipExportedToday, true);
  assert.equal(parsedDir.enrich.textTranslationEngine, 'ai-studio');

  const parsedBackfill = PostBackfillJobRequestSchema.parse({
    spreadsheetUrlOrId: 'sheet-1',
    bindings: [{ fieldKey: 'audioTextTranslated', targetHeader: '音频翻译' }],
    requireColabForAudio: true,
    maxAudioDurationSec: 600,
    textTranslationEngine: 'google',
    audioTranslationEngine: 'ai-studio',
  });
  assert.equal(parsedBackfill.audioTranslationEngine, 'ai-studio');
  assert.equal(parsedBackfill.maxAudioDurationSec, 600);

  const parsedWf = WorkflowPresetConfigSchema.parse({
    skipExportedToday: true,
    enrich: parsedEnrich,
  });
  assert.equal(parsedWf.skipExportedToday, true);
  assert.equal(parsedWf.enrich?.audioTranslationEngine, 'google');
});

test('runTabWorkerSessionLoop supports single-tab warm-origin reuse without reload, navigateToTarget fallback, TikTok warmup, TAB_WORKER_NOT_REGISTERED retry, and micro-breaks', async () => {
  assert.equal(resolveWarmOriginUrlForPlatform('youtube', 'profile'), 'https://www.youtube.com/');
  assert.equal(resolveWarmOriginUrlForPlatform('youtube', 'single'), 'https://www.youtube.com/');
  assert.equal(resolveWarmOriginUrlForPlatform('instagram', 'profile'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('instagram', 'single'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('facebook', 'profile'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('tiktok', 'profile'), null);

  assert.equal(computeMicroBreakMs('facebook', 17), 0);
  assert.equal(
    computeMicroBreakMs('facebook', 18, undefined, () => 0),
    30_000,
  );
  assert.equal(
    computeMicroBreakMs('tiktok', 12, undefined, () => 0),
    35_000,
  );

  // 1. YouTube warm-origin single-tab reuse (2nd target reuses tabId WITHOUT navigateUrl reload) + navigateToTarget fallback
  const ytEnsureCalls: PluginTabWorkerEnsureOptions[] = [];
  const ytItems = [
    {
      id: 'yt1',
      platform: 'youtube' as const,
      mode: 'profile' as const,
      url: 'https://www.youtube.com/@chan1/videos',
    },
    {
      id: 'yt2',
      platform: 'youtube' as const,
      mode: 'profile' as const,
      url: 'https://www.youtube.com/@chan2/videos',
    },
  ];
  let ytIdx = 0;
  let ytClosed = 0;

  const ytHost = {
    workers: {
      isSupported: () => true,
      ensure: async (opts: PluginTabWorkerEnsureOptions) => {
        ytEnsureCalls.push(opts);
        return {
          profileId: opts.profileId,
          tabId: opts.tabId ?? 701,
          windowId: 1,
          url: opts.navigateUrl ?? opts.url ?? 'https://www.youtube.com/',
          title: 'YouTube',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: Boolean(opts.tabId),
          created: !opts.tabId,
          call: async <T = unknown>() => ({}) as T,
          close: async () => {
            ytClosed += 1;
            return true;
          },
        };
      },
      call: async () => {
        throw Error('unused');
      },
      getActiveWorkers: () => [],
    },
  } as unknown as PluginHostSdk;

  await runTabWorkerSessionLoop({
    host: ytHost,
    profileId: 'prof-yt',
    jobSignal: new AbortController().signal,
    isStopped: () => false,
    claimNext: () => ytItems[ytIdx++],
    getTimeoutMs: () => 10_000,
    getTargetSpec: (item) => ({ platform: item.platform, mode: item.mode, targetUrl: item.url }),
    getInterTargetDelayMs: () => 0,
    onItemStart: () => {},
    runItem: async (item, _handle, _sig, navigateToTarget) => {
      if (item.id === 'yt2') {
        assert.ok(navigateToTarget);
        const navHandle = await navigateToTarget();
        assert.equal(navHandle.tabId, 701);
        assert.match(navHandle.url, /@chan2\/videos/);
      }
    },
    onItemAbortedByJob: () => {},
    onItemFailed: (_item, msg) => {
      throw Error(`unexpected failure: ${msg}`);
    },
    onItemFinally: () => {},
  });

  // Call 0: open warm origin https://www.youtube.com/
  assert.equal(ytEnsureCalls[0]?.url, 'https://www.youtube.com/');
  assert.equal(ytEnsureCalls[0]?.openIfMissing, true);
  assert.equal(ytEnsureCalls[0]?.active, false);
  // Call 1: reuse tab 701 on same origin with NO navigateUrl (zero reload!)
  assert.equal(ytEnsureCalls[1]?.tabId, 701);
  assert.equal(ytEnsureCalls[1]?.navigateUrl, undefined);
  // Call 2: fallback navigateToTarget() navigated tab 701 to @chan2/videos
  assert.equal(ytEnsureCalls[2]?.tabId, 701);
  assert.match(ytEnsureCalls[2]?.navigateUrl ?? '', /@chan2\/videos/);
  assert.equal(ytClosed, 1);

  // 2. TikTok fresh-tab /explore warmup + TAB_WORKER_NOT_REGISTERED 1x retry
  const tkEnsureCalls: PluginTabWorkerEnsureOptions[] = [];
  const tkItems = [
    {
      id: 'tk1',
      platform: 'tiktok' as const,
      mode: 'profile' as const,
      url: 'https://www.tiktok.com/@creator1',
    },
  ];
  let tkIdx = 0;
  let tkAttempts = 0;

  const tkHost = {
    workers: {
      isSupported: () => true,
      ensure: async (opts: PluginTabWorkerEnsureOptions) => {
        tkEnsureCalls.push(opts);
        return {
          profileId: opts.profileId,
          tabId: opts.tabId ?? 801,
          windowId: 1,
          url: opts.navigateUrl ?? opts.url ?? 'https://www.tiktok.com/explore',
          title: 'TikTok',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: Boolean(opts.tabId),
          created: !opts.tabId,
          call: async <T = unknown>() => ({}) as T,
          close: async () => true,
        };
      },
      call: async () => {
        throw Error('unused');
      },
      getActiveWorkers: () => [],
    },
  } as unknown as PluginHostSdk;

  await runTabWorkerSessionLoop({
    host: tkHost,
    profileId: 'prof-tk',
    jobSignal: new AbortController().signal,
    isStopped: () => false,
    claimNext: () => tkItems[tkIdx++],
    getTimeoutMs: () => 10_000,
    getTargetSpec: (item) => ({ platform: item.platform, mode: item.mode, targetUrl: item.url }),
    getInterTargetDelayMs: () => 0,
    tiktokWarmupSettleMs: 10,
    workerNotRegisteredRetryMs: 10,
    onItemStart: () => {},
    runItem: async () => {
      tkAttempts += 1;
      if (tkAttempts === 1) {
        throw Error('TAB_WORKER_NOT_REGISTERED');
      }
    },
    onItemAbortedByJob: () => {},
    onItemFailed: (_item, msg) => {
      throw Error(`unexpected tk failure: ${msg}`);
    },
    onItemFinally: () => {},
  });

  // Call 0: warmup https://www.tiktok.com/explore, Call 1: navigate to @creator1, Call 2: re-ensure tab 801 without reload after TAB_WORKER_NOT_REGISTERED
  assert.equal(tkEnsureCalls[0]?.url, 'https://www.tiktok.com/explore');
  assert.equal(tkEnsureCalls[0]?.active, true);
  assert.equal(tkEnsureCalls[1]?.tabId, 801);
  assert.equal(tkEnsureCalls[1]?.navigateUrl, 'https://www.tiktok.com/@creator1');
  assert.equal(tkEnsureCalls[1]?.active, true);
  assert.equal(tkEnsureCalls[2]?.tabId, 801);
  assert.equal(tkEnsureCalls[2]?.navigateUrl, undefined);
  assert.equal(tkEnsureCalls[2]?.active, true);
  assert.equal(tkAttempts, 2);

  // 3. Facebook profile opens in foreground (active: true) so Chrome does not throttle Comet IntersectionObserver
  const fbEnsureCalls: PluginTabWorkerEnsureOptions[] = [];
  const fbItems = [
    {
      id: 'fb1',
      platform: 'facebook' as const,
      mode: 'profile' as const,
      url: 'https://www.facebook.com/klangmcf/',
    },
  ];
  let fbIdx = 0;
  const fbHost = {
    workers: {
      isSupported: () => true,
      ensure: async (opts: PluginTabWorkerEnsureOptions) => {
        fbEnsureCalls.push(opts);
        return {
          profileId: opts.profileId,
          tabId: opts.tabId ?? 901,
          windowId: 1,
          url: opts.navigateUrl ?? opts.url ?? 'https://www.facebook.com/klangmcf/',
          title: 'Facebook',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused: Boolean(opts.tabId),
          created: !opts.tabId,
          call: async <T = unknown>() => ({}) as T,
          close: async () => true,
        };
      },
      call: async () => {
        throw Error('unused');
      },
      getActiveWorkers: () => [],
    },
  } as unknown as PluginHostSdk;

  await runTabWorkerSessionLoop({
    host: fbHost,
    profileId: 'prof-fb',
    jobSignal: new AbortController().signal,
    isStopped: () => false,
    claimNext: () => fbItems[fbIdx++],
    getTimeoutMs: () => 10_000,
    getTargetSpec: (item) => ({ platform: item.platform, mode: item.mode, targetUrl: item.url }),
    getInterTargetDelayMs: () => 0,
    onItemStart: () => {},
    runItem: async () => {},
    onItemAbortedByJob: () => {},
    onItemFailed: (_item, msg) => {
      throw Error(`unexpected fb failure: ${msg}`);
    },
    onItemFinally: () => {},
  });

  assert.equal(fbEnsureCalls[0]?.active, true);
});

test('stageSummary never emits negative counts on verification_required quick-export and distinguishes skippedTodayTargets from aborted skips', async () => {
  const stoppedOnlySummary = formatCompletionBillSummary({
    status: 'stopped',
    writtenTargets: 1,
    activeTargets: 2,
    appendedPosts: 2,
    updatedPosts: 0,
    skippedPosts: 0,
    skippedTodayTargets: 0,
    skippedOtherTargets: 1,
    failedTargets: 0,
    unitLabel: '专页',
  });
  assert.equal(stoppedOnlySummary.includes('今日已导跳过'), false);
  assert.match(stoppedOnlySummary, /未完成跳过 1/);

  const mixedSummary = formatCompletionBillSummary({
    status: 'stopped',
    writtenTargets: 1,
    activeTargets: 3,
    appendedPosts: 4,
    updatedPosts: 1,
    skippedPosts: 0,
    skippedTodayTargets: 2,
    skippedOtherTargets: 1,
    failedTargets: 1,
    unitLabel: '专页',
  });
  assert.match(mixedSummary, /今日已导跳过 2/);
  assert.match(mixedSummary, /未完成跳过 1/);
  assert.match(mixedSummary, /失败 1/);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-verify-summary-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const gateAdapter: PlatformPostAdapter = {
      platform: 'tiktok',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile'],
      extract: async () => ({
        status: 'VERIFICATION_REQUIRED',
        posts: [],
        warnings: [],
        errorMessage: '触发滑块验证',
      }),
    };
    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.4.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: {
        list: async () => [
          {
            id: 'prof-tk',
            displayName: 'tiktok',
            alias: 'tiktok',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'TK' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 1,
        createPool: <T>(items: readonly T[]) => {
          let i = 0;
          return {
            claimNext: () => (i < items.length ? items[i++] : undefined),
          };
        },
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      } as unknown as PluginHostSdk['workboard'],
      browser: {
        withSession: async (_opts: unknown, fn: (session: unknown) => Promise<unknown>) => fn({}),
      } as unknown as PluginHostSdk['browser'],
      googleSheets: {} as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(
      mockHost,
      store,
      { tiktok: gateAdapter },
      { interTargetDelayMs: 0 },
    );
    const started = await jobRunner.createAndStartJob({
      platform: 'tiktok',
      mode: 'profile',
      urls: ['https://www.tiktok.com/@creator'],
      maxCount: 5,
      profileIds: [],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });

    for (let w = 0; w < 40; w++) {
      const latest = store.getJob(started.job.id);
      if (latest && latest.status !== 'queued' && latest.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const done = store.getJob(started.job.id);
    assert.equal(done?.status, 'verification_required');
    assert.equal(done?.failedTargets, 1);
    assert.match(done?.stageSummary ?? '', /^触发安全验证 · 已采集 0\/1 目标 · 共 0 贴 · 失败 1$/);
    assert.equal((done?.stageSummary ?? '').includes('-1/'), false);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('directory batch records clear minLikes filter note when extracted posts all fail minLikes filter', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-filter-note-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const mockHost = {
      signal: new AbortController().signal,
      profiles: {
        list: async () => [
          {
            id: 'prof-fb',
            displayName: '004',
            alias: '004',
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'ready', id: null, name: 'acc' },
          },
        ],
      },
      workboard: {
        sortTargetsOnlineFirst: (ids: string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        getBrowserConcurrency: () => 1,
        runSoldier: async (_pid: string, fn: (ctx: { signal: AbortSignal }) => Promise<void>) => {
          await fn({ signal: new AbortController().signal });
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        withSession: async (
          _opts: unknown,
          fn: (s: { profileId: string; operationId: string; epoch: number }) => Promise<unknown>,
        ) => fn({ profileId: 'prof-fb', operationId: 'op1', epoch: 1 }),
      },
      googleSheets: {
        parseSpreadsheetId: (raw: string) => raw,
        parseDriveFolderId: () => 'folder-1',
        getSpreadsheetMeta: async () => ({
          spreadsheetId: 'master-sheet-1',
          title: 'Master',
          sheets: [
            { sheetId: 0, title: '目录', gridProperties: { rowCount: 10, columnCount: 10 } },
          ],
        }),
        createSpreadsheet: async () => ({
          spreadsheetId: 'child-405',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/child-405/edit',
          firstSheetId: 0,
          firstSheetName: '贴文库',
        }),
        readSheetValues: async (sid: string) =>
          sid === 'child-405'
            ? {
                spreadsheetId: sid,
                sheetName: '贴文库',
                formattedRows: [['贴文ID', '贴文链接', '贴文点赞量']],
                formulaRows: [['贴文ID', '贴文链接', '贴文点赞量']],
              }
            : {
                spreadsheetId: sid,
                sheetName: '目录',
                formattedRows: [
                  ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
                  ['FB', 'KMCF', 'https://www.facebook.com/101637648103288/', '', '', '0'],
                ],
                formulaRows: [
                  ['平台', '专页名字', '专页链接', '话题导出', '最后导出贴文日期', '贴文数量'],
                  ['FB', 'KMCF', 'https://www.facebook.com/101637648103288/', '', '', '0'],
                ],
              },
        appendRows: async () => ({ sheetId: 0, sheetName: '贴文库' }),
        batchUpdateCells: async () => {},
      } as unknown as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const fakeFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['profile', 'group', 'single', 'batch'],
      extract: async () => ({
        status: 'OK',
        posts: [
          makeFakePost({ postId: 'kmcf_1', likesCount: 24 }),
          makeFakePost({ postId: 'kmcf_2', likesCount: 55 }),
        ],
        warnings: [],
      }),
    };

    const jobRunner = new PostExporterJobRunner(mockHost, store, { facebook: fakeFb });
    const tableRunner = new TableAutomationRunner(mockHost, store, jobRunner);
    const res = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'master-sheet-1',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
          subSheetLinkHeader: '话题导出',
          lastExportDateHeader: '最后导出贴文日期',
          postCountHeader: '贴文数量',
        },
        minLikes: 100,
        autoCreateSubSheet: true,
        writeBackMasterMeta: true,
      }),
    );

    for (let w = 0; w < 30; w++) {
      const latest = store.getJob(res.job.id);
      if (latest?.status === 'completed' || latest?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const items = store.listJobItems(res.job.id);
    assert.equal(items[0]?.status, 'completed');
    assert.equal(items[0]?.extractedCount, 0);
    assert.equal(items[0]?.errorMessage, '已采集 2 贴，经筛选条件过滤后为 0 贴（赞≥100）');
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2 AI Studio model reuse routes, enrich option preservation, translation-router forwarding, and UI payload normalization', async () => {
  // 1. Schema + resolveEffectiveEnrichOptions + resolveEnrichPolicyDefaults
  const parsedEnrich = ExportEnrichOptionsSchema.parse({
    autoEnrich: true,
    translateText: true,
    ocrImages: true,
    transcribeAudio: true,
    targetLang: 'zh-CN',
    textTranslationEngine: 'ai-studio',
    audioTranslationEngine: 'ai-studio',
    disallowGoogleFallback: true,
    disallowGoogleFallbackForAudio: true,
    aiStudioModelId: 'gemini-helium',
    aiStudioThinkingLevel: 'Low',
    skipVideoCoverOcrWhenAudioEnabled: true,
  });
  const effective = resolveEffectiveEnrichOptions(parsedEnrich, [
    { key: 'contentTextTranslated' },
    { key: 'audioTextTranslated' },
  ]);
  assert.equal(effective.aiStudioModelId, 'gemini-helium');
  assert.equal(effective.aiStudioThinkingLevel, 'Low');
  assert.equal(effective.skipVideoCoverOcrWhenAudioEnabled, true);
  assert.equal(effective.disallowGoogleFallback, true);
  assert.equal(effective.disallowGoogleFallbackForAudio, true);

  const policy = resolveEnrichPolicyDefaults(parsedEnrich);
  assert.equal(policy.aiStudioModelId, 'gemini-helium');
  assert.equal(policy.aiStudioThinkingLevel, 'Low');
  assert.equal(policy.skipVideoCoverOcrWhenAudioEnabled, true);
  assert.equal(policy.disallowGoogleFallback, true);
  assert.equal(policy.disallowGoogleFallbackForAudio, true);

  // 2. translation-router forwards studioModelId & thinkingLevel and enforces 0 Google calls when disallowGoogleFallback=true
  const invokedCaps: Array<{ capId: string; payload: Record<string, unknown> }> = [];
  const routerHost = {
    services: {
      getReadyProfileIds: async (svc: string) =>
        svc === 'ai-studio' ? ['prof-ai-1'] : svc === 'google-translate' ? ['prof-gt-1'] : [],
    },
    capabilities: {
      list: () => [
        { id: 'ai-studio-workbench:translate-batch' },
        { id: 'chrome-ocr-translate:translate-text' },
      ],
      invoke: async (capId: string, payload: unknown) => {
        const rec = (payload ?? {}) as Record<string, unknown>;
        invokedCaps.push({ capId, payload: rec });
        if (capId === 'ai-studio-workbench:translate-batch') {
          return {
            status: 'OK',
            results: [{ status: 'OK', sourceText: 'မင်္ဂလာပါ', translatedText: '你好' }],
          };
        }
        throw Error(`Unexpected capability invoked: ${capId}`);
      },
    },
  } as unknown as PluginHostSdk;

  const routerRes = await translateBatchWithRouter({
    host: routerHost,
    texts: ['မင်္ဂလာပါ'],
    targetLang: 'zh-CN',
    engine: 'ai-studio',
    disallowGoogleFallback: true,
    aiStudioModelId: 'gemini-helium',
    aiStudioThinkingLevel: 'Low',
    context: 'post',
    availableCaps: new Set([
      'ai-studio-workbench:translate-batch',
      'chrome-ocr-translate:translate-text',
    ]),
    shouldProbeCap: true,
    signal: new AbortController().signal,
  });
  assert.equal(routerRes.engineUsed, 'ai-studio');
  assert.deepEqual(routerRes.translations, ['你好']);
  assert.equal(invokedCaps.length, 1);
  assert.equal(invokedCaps[0]?.capId, 'ai-studio-workbench:translate-batch');
  assert.equal(invokedCaps[0]?.payload.studioModelId, 'gemini-helium');
  assert.equal(invokedCaps[0]?.payload.thinkingLevel, 'Low');

  // 4. GET /ai-studio/models and POST /ai-studio/models/discover proxy routes in post-exporter/server/index.ts
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-ais-routes-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  const routes = new Map<string, PluginHttpHandler>();
  const capCalls: Array<{ capId: string; payload: unknown }> = [];
  let shouldThrowList = false;

  const routeHost = {
    pluginId: 'post-exporter',
    pluginVersion: '1.4.0',
    dataDir: tmpDir,
    signal: new AbortController().signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getReadyProfileIds: async () => [],
      reportStatus: () => {},
    },
    profiles: { list: async () => [] },
    googleSheets: {
      status: async () => ({ authorized: false, authorizedEmail: null, lastError: null }),
    },
    http: {
      registerRoute: (method: string, routePath: string, handler: PluginHttpHandler) => {
        routes.set(`${method} ${routePath}`, handler);
      },
    },
    capabilities: {
      register: () => {},
      list: () => [],
      invoke: async (capId: string, payload: unknown) => {
        capCalls.push({ capId, payload });
        if (capId === 'ai-studio-workbench:list-models') {
          if (shouldThrowList) throw Error('AI Studio plugin unavailable');
          return {
            ok: true,
            defaultModelId: 'gemini-3.8-flash',
            models: [
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
              { id: 'gemini-helium', label: 'Gemini Helium', paid: false },
            ],
          };
        }
        if (capId === 'ai-studio-workbench:discover-models') {
          return {
            ok: true,
            currentModelId: 'gemini-helium',
            profileId: 'prof-1',
            models: [
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
              { id: 'gemini-helium', label: 'Gemini Helium', paid: false },
              { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', paid: false },
            ],
          };
        }
        return {};
      },
    },
  } as unknown as PluginHostSdk;

  try {
    await postExporterPlugin.activate(routeHost);
    const listHandler = routes.get('GET /ai-studio/models');
    const discoverHandler = routes.get('POST /ai-studio/models/discover');
    assert.ok(listHandler, 'GET /ai-studio/models route must be registered');
    assert.ok(discoverHandler, 'POST /ai-studio/models/discover route must be registered');

    const listRes = (await listHandler({
      method: 'GET',
      path: '/ai-studio/models',
      query: {},
      body: undefined,
    })) as { ok: boolean; defaultModelId: string; models: Array<{ id: string }> };
    assert.equal(listRes.ok, true);
    assert.equal(listRes.defaultModelId, 'gemini-3.8-flash');
    assert.equal(listRes.models.length, 2);

    const discoverRes = (await discoverHandler({
      method: 'POST',
      path: '/ai-studio/models/discover',
      query: {},
      body: { profileId: 'prof-1' },
    })) as {
      ok: boolean;
      currentModelId: string;
      models: Array<{ id: string }>;
      profileId?: string;
    };
    assert.equal(discoverRes.ok, true);
    assert.equal(discoverRes.currentModelId, 'gemini-helium');
    assert.equal(discoverRes.models.length, 3);
    assert.equal(discoverRes.profileId, 'prof-1');
    assert.deepEqual(capCalls[1], {
      capId: 'ai-studio-workbench:discover-models',
      payload: { profileId: 'prof-1' },
    });

    shouldThrowList = true;
    const fallbackListRes = (await listHandler({
      method: 'GET',
      path: '/ai-studio/models',
      query: {},
      body: undefined,
    })) as {
      ok: boolean;
      defaultModelId: string;
      fallback?: boolean;
      models: Array<{ id: string }>;
    };
    assert.equal(fallbackListRes.ok, true);
    assert.equal(fallbackListRes.fallback, true);
    assert.equal(fallbackListRes.defaultModelId, 'gemini-3.8-flash');
    assert.equal(fallbackListRes.models[0]?.id, 'gemini-3.8-flash');

    await postExporterPlugin.deactivate?.();
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. UI normalizeEnrichPayload, API helpers, useAiStudioModels hook, and EnrichEngineBar DOM assertions
  assert.equal(INITIAL_ENRICH.aiStudioModelId, 'gemini-3.8-flash');
  assert.equal(INITIAL_ENRICH.aiStudioThinkingLevel, 'Low');
  assert.equal(INITIAL_ENRICH.skipVideoCoverOcrWhenAudioEnabled, true);
  assert.equal(DEFAULT_AI_STUDIO_MODEL_ID, 'gemini-3.8-flash');
  assert.equal(DEFAULT_AI_STUDIO_MODELS[0]?.id, 'gemini-3.8-flash');

  const normTextAi = normalizeEnrichPayload({
    ...INITIAL_ENRICH,
    textTranslationEngine: 'ai-studio',
    aiStudioModelId: 'gemini-4-hydrogen',
    aiStudioThinkingLevel: 'Minimal',
    skipVideoCoverOcrWhenAudioEnabled: false,
  });
  assert.equal(normTextAi.disallowGoogleFallback, true);
  assert.equal(normTextAi.aiStudioModelId, 'gemini-4-hydrogen');
  assert.equal(normTextAi.aiStudioThinkingLevel, 'Minimal');
  assert.equal(normTextAi.skipVideoCoverOcrWhenAudioEnabled, false);

  const normAudioOnlyAi = normalizeEnrichPayload({
    ...INITIAL_ENRICH,
    textTranslationEngine: 'google',
    audioTranslationEngine: 'ai-studio',
  });
  assert.equal(normAudioOnlyAi.disallowGoogleFallback, false);
  assert.equal(normAudioOnlyAi.disallowGoogleFallbackForAudio, true);
  assert.equal(normAudioOnlyAi.textTranslationEngine, 'google');
  assert.equal(normAudioOnlyAi.audioTranslationEngine, 'ai-studio');
  assert.equal(normAudioOnlyAi.aiStudioModelId, 'gemini-3.8-flash');
  assert.equal(normAudioOnlyAi.aiStudioThinkingLevel, 'Low');
  assert.equal(normAudioOnlyAi.skipVideoCoverOcrWhenAudioEnabled, true);

  // 5b. Mock WorkbenchPluginClient + Happy-DOM render for useAiStudioModels & EnrichEngineBar
  const uiWin = new Window({ url: 'http://127.0.0.1:18767/' });
  const savedUiGlobals = new Map<string, unknown>();
  const setUiGlobal = (key: string, val: unknown): void => {
    savedUiGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, val);
  };
  const apiCalls: Array<{ method: string; subPath: string; body?: unknown }> = [];
  const toasts: string[] = [];
  const mockWorkbenchClient = {
    get: async (_pluginId: string, subPath: string) => {
      apiCalls.push({ method: 'GET', subPath });
      if (subPath === '/ai-studio/models') {
        return {
          ok: true,
          defaultModelId: 'gemini-3.8-flash',
          models: [
            { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
            { id: 'gemini-helium', label: 'Gemini Helium', paid: false },
          ],
        };
      }
      return {};
    },
    post: async (_pluginId: string, subPath: string, body?: unknown) => {
      apiCalls.push({ method: 'POST', subPath, body });
      if (subPath === '/ai-studio/models/discover') {
        return {
          ok: true,
          currentModelId: 'gemini-4-hydrogen',
          models: [
            { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
            { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', paid: false },
          ],
        };
      }
      return {};
    },
    onHostContext: () => () => {},
    toast: (msg: string) => {
      toasts.push(msg);
    },
    subscribeEvents: () => () => {},
    copyText: async () => {},
  };
  Reflect.set(uiWin, 'WorkbenchPluginClient', mockWorkbenchClient);
  setUiGlobal('window', uiWin);
  setUiGlobal('document', uiWin.document);
  setUiGlobal('HTMLElement', uiWin.HTMLElement);
  setUiGlobal('HTMLSelectElement', uiWin.HTMLSelectElement);
  setUiGlobal('HTMLInputElement', uiWin.HTMLInputElement);
  setUiGlobal('HTMLButtonElement', uiWin.HTMLButtonElement);
  setUiGlobal('Event', uiWin.Event);
  setUiGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const uiTmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-ui-bar-'));
  try {
    const fetched = await fetchAiStudioModelsApi();
    assert.equal(fetched.defaultModelId, 'gemini-3.8-flash');
    assert.equal(fetched.models?.length, 2);

    const discovered = await discoverAiStudioModelsApi('prof-ui');
    assert.equal(discovered.currentModelId, 'gemini-4-hydrogen');
    assert.deepEqual(apiCalls[1], {
      method: 'POST',
      subPath: '/ai-studio/models/discover',
      body: { profileId: 'prof-ui' },
    });

    const flushUi = async () => {
      await React.act(async () => {
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
      });
    };

    // Mount useAiStudioModels directly
    let latestHookValue: ReturnType<typeof useAiStudioModels> | null = null;
    const HookProbe: React.FC = () => {
      latestHookValue = useAiStudioModels();
      return React.createElement(
        'div',
        { 'data-testid': 'hook-probe' },
        latestHookValue.defaultModelId,
      );
    };
    const hookContainer = uiWin.document.createElement('div');
    uiWin.document.body.appendChild(hookContainer);
    const hookRoot = createRoot(hookContainer as unknown as Element);
    await React.act(async () => {
      hookRoot.render(React.createElement(HookProbe));
    });
    await flushUi();
    assert.equal(
      (latestHookValue as ReturnType<typeof useAiStudioModels> | null)?.models.length,
      2,
    );
    await React.act(async () => {
      hookRoot.unmount();
    });

    // Bundle and render EnrichEngineBar
    const directBarPath = path.resolve(
      process.cwd(),
      'plugins/post-exporter/ui/enrich-engine-bar.tsx',
    );
    const fallbackBarPath = path.resolve(
      process.cwd(),
      'Browser_Workbench/plugins/post-exporter/ui/enrich-engine-bar.tsx',
    );
    const barEntry = existsSync(directBarPath) ? directBarPath : fallbackBarPath;
    const bundledBarPath = path.join(uiTmpDir, 'enrich-engine-bar.mjs');
    const req = createRequire(
      existsSync(directBarPath)
        ? directBarPath
        : path.resolve(process.cwd(), 'Browser_Workbench/package.json'),
    );
    const reactUrl = pathToFileURL(req.resolve('react')).href;
    const jsxRuntimeUrl = pathToFileURL(req.resolve('react/jsx-runtime')).href;
    const reactDomUrl = pathToFileURL(req.resolve('react-dom')).href;
    await esbuildBuild({
      entryPoints: [barEntry],
      outfile: bundledBarPath,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      jsx: 'automatic',
      plugins: [
        {
          name: 'resolve-workspace-react',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: reactUrl, external: true }));
            b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({
              path: jsxRuntimeUrl,
              external: true,
            }));
            b.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomUrl, external: true }));
          },
        },
      ],
    });

    const { EnrichEngineBar } = (await import(pathToFileURL(bundledBarPath).href)) as {
      EnrichEngineBar: React.FC<{
        readonly testIdPrefix: 'pe-dir' | 'pe-quick' | 'pe-bkf';
        readonly enrich: EnrichConfig;
        readonly audioPipelineReady: boolean;
        readonly colabReadyCount: number;
        readonly notebookLmReadyCount: number;
        readonly aiStudioReadyCount: number;
        readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
      }>;
    };

    const patches: Array<Partial<EnrichConfig>> = [];
    const barContainer = uiWin.document.createElement('div');
    uiWin.document.body.appendChild(barContainer);
    const barRoot = createRoot(barContainer as unknown as Element);
    await React.act(async () => {
      barRoot.render(
        React.createElement(EnrichEngineBar, {
          testIdPrefix: 'pe-dir',
          enrich: {
            ...INITIAL_ENRICH,
            textTranslationEngine: 'google',
            audioTranslationEngine: 'ai-studio',
          },
          audioPipelineReady: true,
          colabReadyCount: 1,
          notebookLmReadyCount: 1,
          aiStudioReadyCount: 0,
          onChangeEnrich: (patch) => patches.push(patch),
        }),
      );
    });
    await flushUi();

    const cueEl = barContainer.querySelector('[data-testid="pe-dir-aistudio-cue"]');
    assert.ok(
      cueEl,
      'aistudio-cue must appear when audioTranslationEngine=ai-studio and readyCount=0',
    );
    assert.equal(cueEl?.textContent, 'AI Studio 未就绪（禁用谷歌回退）');

    const modelSel = barContainer.querySelector(
      '[data-testid="pe-dir-aistudio-model"]',
    ) as HTMLSelectElement | null;
    const thinkingSel = barContainer.querySelector(
      '[data-testid="pe-dir-aistudio-thinking"]',
    ) as HTMLSelectElement | null;
    const skipCoverCb = barContainer.querySelector(
      '[data-testid="pe-dir-skip-video-cover-ocr"]',
    ) as HTMLInputElement | null;
    const refreshBtn = barContainer.querySelector(
      '[data-testid="pe-dir-aistudio-refresh-models"]',
    ) as HTMLButtonElement | null;

    assert.equal(modelSel?.value, 'gemini-3.8-flash');
    assert.equal(thinkingSel?.value, 'Low');
    assert.equal(skipCoverCb?.checked, true);
    assert.equal(refreshBtn?.textContent, '刷新模型列表');

    await React.act(async () => {
      refreshBtn?.click();
    });
    await flushUi();
    assert.ok(
      apiCalls.some((c) => c.method === 'POST' && c.subPath === '/ai-studio/models/discover'),
      'clicking 刷新模型列表 must call POST /ai-studio/models/discover',
    );
    assert.ok(toasts.some((t) => t.includes('已刷新 AI Studio 模型列表')));
    assert.ok(
      Array.from(modelSel?.querySelectorAll('option') ?? []).some(
        (opt) => opt.value === 'gemini-4-hydrogen',
      ),
      'discovered model must appear in model selector',
    );
    await React.act(async () => {
      barRoot.unmount();
    });
  } finally {
    for (const [k, v] of savedUiGlobals.entries()) {
      if (v === undefined) Reflect.deleteProperty(globalThis, k);
      else Reflect.set(globalThis, k, v);
    }
    await uiWin.happyDOM.close();
    rmSync(uiTmpDir, { recursive: true, force: true });
  }
});
