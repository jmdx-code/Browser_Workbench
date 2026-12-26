import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type {
  PluginHostSdk,
  PluginSqliteDatabase,
  PluginSqliteStatement,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import type { PlatformPostAdapter } from '../plugins/post-exporter/server/adapters/adapter.js';
import {
  AUDIO_CHUNK_SIZE,
  COLAB_NOTEBOOKLM_MISSING_WARNING,
  OCR_CHUNK_SIZE,
  runEnrichmentPipeline,
} from '../plugins/post-exporter/server/enrichment-pipeline.js';
import { sanitizeTextForGoogleTranslate } from '../plugins/post-exporter/server/translation-router.js';
import { PostExporterJobRunner } from '../plugins/post-exporter/server/job-runner.js';
import {
  inspectSpreadsheetHeaders,
  resolveTargetSheetTab,
  writePostsToGoogleSheet,
  writePostsToSubSheetSmart,
} from '../plugins/post-exporter/server/sheets-sink.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { TableAutomationRunner } from '../plugins/post-exporter/server/table-automation-runner.js';
import { buildDefaultPreset } from '../plugins/post-exporter/server/types.js';
import { captureVideoFrameAtOneSecond } from '../plugins/post-exporter/server/video-frame-capture.js';

function makePost(overrides?: Partial<UnifiedPostRecord>): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: '1001',
    postUrl: 'https://www.facebook.com/page/posts/1001',
    sourceUrl: 'https://www.facebook.com/page',
    sourceType: 'profile',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'page1',
    authorName: 'Page One',
    contentText: 'Hello Grace',
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    imageUrls: ['https://img.example/1.jpg', 'https://img.example/2.jpg'],
    hostedImageUrl: null,
    publishedAtIso: '2026-12-01T00:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-01T00:00:00.000Z'),
    likesCount: 10,
    commentsCount: 2,
    sharesCount: 1,
    viewsCount: null,
    rawPacketSource: 'test-fixture',
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

function createFakeHost(input: {
  readyServices?: Record<string, string[]>;
  capabilities?: readonly string[];
  onInvoke?: (capId: string, payload: unknown) => unknown;
  sheetMeta?: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
  valuesByTab?: Record<string, string[][]>;
  appendedLog?: Array<{ spreadsheetId: string; sheetTitle: string; rows: string[][] }>;
}): PluginHostSdk {
  const ctrl = new AbortController();
  const sheets = input.sheetMeta ?? [
    { sheetId: 0, title: '主目录', rowCount: 10, columnCount: 10 },
    { sheetId: 4242, title: '目标子表', rowCount: 10, columnCount: 10 },
  ];
  const valuesByTab = input.valuesByTab ?? {
    主目录: [['专页链接', '专页名字']],
    目标子表: [['贴文ID', '贴文链接', '贴文OCR']],
  };

  return {
    pluginId: 'post-exporter',
    pluginVersion: '1.0.0',
    dataDir: os.tmpdir(),
    signal: ctrl.signal,
    storage: {
      openSqlite: () => {
        throw Error('NOT_USED');
      },
    },
    profiles: { list: async () => [] },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: () => {
        throw Error('NOT_USED');
      },
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async (ids) => ({ reservedIds: [...ids], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async (_cid, work) => {
        const value = await work({ carrierId: 'p', signal: ctrl.signal, permitHeld: true });
        return { ok: true as const, value };
      },
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      listTabs: async () => [],
      closeTab: async () => false,
      withSession: async () => {
        throw Error('NOT_USED');
      },
    },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async (sid) => [...(input.readyServices?.[String(sid)] ?? [])],
      reportStatus: () => {},
      toggle: async () => ({
        profileId: 'p',
        serviceId: 'google-lens',
        enabled: true,
        status: 'ready',
        updatedAtMs: Date.now(),
      }),
      recheck: async () => ({
        profileId: 'p',
        serviceId: 'google-lens',
        enabled: true,
        status: 'ready',
        updatedAtMs: Date.now(),
      }),
    },
    googleSheets: {
      parseSpreadsheetId: (raw) => {
        const m = raw.match(/\/d\/([A-Za-z0-9_-]+)/);
        return m?.[1] ?? raw;
      },
      status: async () => ({
        authorized: true,
        authorizedEmail: 'test@example.com',
        lastError: null,
      }),
      getSpreadsheetMeta: async (spreadsheetId) => ({
        spreadsheetId,
        title: '测试总表',
        sheets,
      }),
      readSheetValues: async (_id, title) => {
        const rows = valuesByTab[title] ?? [[]];
        return { formattedRows: rows, formulaRows: rows };
      },
      ensureSheetTab: async (_id, title) => {
        const existing = sheets.find((s) => s.title === title);
        return { sheetId: existing?.sheetId ?? 99, created: !existing };
      },
      createSpreadsheet: async (opts) => ({
        spreadsheetId: 'created-id',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-id/edit',
        title: opts.title,
        firstSheetId: 0,
        firstSheetName: 'Sheet1',
        copiedFromTemplate: Boolean(opts.templateSpreadsheetId),
      }),
      appendRows: async (spreadsheetId, sheetTitle, rows) => {
        input.appendedLog?.push({
          spreadsheetId,
          sheetTitle,
          rows: rows.map((r) => r.map((c) => c ?? '')),
        });
      },
      batchUpdateCells: async () => {},
    },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    capabilities: {
      register: () => {},
      list: () =>
        (input.capabilities ?? ['chrome-ocr-translate:ocr-image']).map((id) => ({
          id,
          pluginId: id.split(':')[0] ?? 'plugin',
          pluginName: id,
          summary: id,
        })),
      invoke: async (capId, payload) => input.onInvoke?.(capId, payload),
    },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
  };
}

test('resolveTargetSheetTab & writePostsToGoogleSheet locate target tab cleanly via #gid= without sheetName', async () => {
  const appended: Array<{ spreadsheetId: string; sheetTitle: string; rows: string[][] }> = [];
  const host = createFakeHost({ appendedLog: appended });

  const byGid = await resolveTargetSheetTab({
    host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/abc123/edit#gid=4242',
  });
  assert.equal(byGid.sheetName, '目标子表');
  assert.equal(byGid.matchedBy, 'gid');

  const firstDefault = await resolveTargetSheetTab({
    host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/abc123/edit',
  });
  assert.equal(firstDefault.sheetName, '主目录');
  assert.equal(firstDefault.matchedBy, 'first');

  await assert.rejects(
    () =>
      resolveTargetSheetTab({
        host,
        spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/abc123/edit#gid=999999',
      }),
    /gid=999999/,
  );

  const inspected = await inspectSpreadsheetHeaders({
    host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/abc123/edit#gid=4242',
  });
  assert.equal(inspected.defaultTab.title, '目标子表');

  const summary = await writePostsToGoogleSheet({
    host,
    spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/abc123/edit#gid=4242',
    posts: [makePost()],
    columns: [
      { key: 'postId', header: '贴文ID' },
      { key: 'postUrl', header: '贴文链接' },
    ],
  });
  assert.equal(summary.sheetName, '目标子表');
  assert.equal(summary.appendedCount, 1);
  assert.equal(appended[0]?.sheetTitle, '目标子表');
});

test('enrichment Stage 3 sends 1st image for photos, t=1s frame for videos, and strictly picks Lens vs Google Translate', async () => {
  const invokedCalls: Array<{ capId: string; payload: Record<string, unknown> }> = [];
  const photoPost = makePost({
    postId: 'p-photo',
    postType: '图文',
    imageUrls: ['https://img.example/main.jpg', 'https://img.example/extra.jpg'],
  });
  const videoPost = makePost({
    postId: 'p-video',
    postType: '视频',
    postUrl: 'https://www.facebook.com/watch/?v=987',
    imageUrls: ['https://img.example/video-cover.jpg'],
  });
  const videoFallbackPost = makePost({
    postId: 'p-video-fb',
    postType: '短视频',
    postUrl: 'https://www.facebook.com/reel/555',
    imageUrls: ['https://img.example/reel-cover.jpg'],
  });

  // Case A: google-lens ready -> strictLensOnly: true
  const lensHost = createFakeHost({
    readyServices: { 'google-lens': ['chrome-004'], 'google-translate': ['chrome-004'] },
    onInvoke: (capId, payload) => {
      const rec = payload as Record<string, unknown>;
      invokedCalls.push({ capId, payload: rec });
      const imgs = rec.images as string[];
      return {
        status: 'OK',
        results: imgs.map((_, i) => ({
          status: 'OK',
          ocrText: `OCR_${i}`,
          translatedText: `译文_${i}`,
        })),
      };
    },
  });

  const lensResult = await runEnrichmentPipeline({
    host: lensHost,
    posts: [photoPost, videoPost, videoFallbackPost],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: false,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
    videoFrameHook: async (post) =>
      post.postId === 'p-video' ? 'data:image/jpeg;base64,VIDEO_FRAME_1S' : null,
  });

  assert.equal(invokedCalls.length, 1);
  assert.equal(invokedCalls[0]?.payload.provider, 'google-lens');
  assert.equal(invokedCalls[0]?.payload.strictLensOnly, true);
  assert.equal(invokedCalls[0]?.payload.fallbackToTranslateOnFailure, true);
  assert.deepEqual(invokedCalls[0]?.payload.images, [
    'https://img.example/main.jpg',
    'data:image/jpeg;base64,VIDEO_FRAME_1S',
    'https://img.example/reel-cover.jpg',
  ]);
  assert.equal(lensResult.posts[1]?.ocrTextTranslated, '译文_1');

  // Case B: google-lens NOT ready -> routes directly to google-translate
  invokedCalls.length = 0;
  const translateHost = createFakeHost({
    readyServices: { 'google-translate': ['chrome-154'] },
    onInvoke: (capId, payload) => {
      const rec = payload as Record<string, unknown>;
      invokedCalls.push({ capId, payload: rec });
      return {
        status: 'OK',
        results: [{ status: 'OK', ocrText: 'RAW', translatedText: '翻译' }],
      };
    },
  });

  await runEnrichmentPipeline({
    host: translateHost,
    posts: [photoPost],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: false,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
  });

  assert.equal(invokedCalls[0]?.payload.provider, 'google-translate');
  assert.equal(invokedCalls[0]?.payload.profileId, 'chrome-154');
});

test('captureVideoFrameAtOneSecond extracts JPEG frame at t=1s (or t=0 fallback for short clips)', async (t) => {
  const ffmpegBin =
    process.env.WB_FFMPEG_PATH?.trim() || process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
  try {
    execFileSync(ffmpegBin, ['-version'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg binary not available in PATH or WB_FFMPEG_PATH/FFMPEG_PATH');
    return;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pe-ffmpeg-test-'));
  try {
    const mp4TwoSec = path.join(tmpDir, 'sample-2s.mp4');
    execFileSync(
      ffmpegBin,
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-pix_fmt', 'yuv420p', mp4TwoSec],
      { windowsHide: true, stdio: 'ignore' },
    );

    const frame1s = await captureVideoFrameAtOneSecond({
      videoUrl: mp4TwoSec,
      ffmpegPath: ffmpegBin,
    });
    assert.equal(frame1s.ok, true);
    if (frame1s.ok) {
      assert.equal(frame1s.timestampSec, 1);
      assert.equal(frame1s.dataUrl.startsWith('data:image/jpeg;base64,'), true);
    }

    const mp4Short = path.join(tmpDir, 'sample-short.mp4');
    execFileSync(
      ffmpegBin,
      ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=0.4', '-pix_fmt', 'yuv420p', mp4Short],
      { windowsHide: true, stdio: 'ignore' },
    );

    const frameShort = await captureVideoFrameAtOneSecond({
      videoUrl: mp4Short,
      ffmpegPath: ffmpegBin,
    });
    assert.equal(frameShort.ok, true);
    if (frameShort.ok) {
      assert.equal(frameShort.timestampSec, 0);
      assert.equal(frameShort.dataUrl.startsWith('data:image/jpeg;base64,'), true);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writePostsToSubSheetSmart supports update_metrics, overwrite_all (with empty-wipe guard), and skip', async () => {
  const appended: Array<{ spreadsheetId: string; sheetTitle: string; rows: string[][] }> = [];
  const batchUpdates: Array<{
    spreadsheetId: string;
    sheetTitle: string;
    updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>;
  }> = [];

  const subHeaders = [
    '贴文ID',
    '贴文链接',
    '图片链接',
    '贴文点赞量',
    '贴文评论量',
    '播放量',
    '贴文信息',
    '贴文OCR',
  ];
  const existingRows = [
    subHeaders,
    [
      '#dup_1',
      'https://www.facebook.com/page/posts/dup_1',
      'https://img.example/old-thumb.jpg',
      '10',
      '2',
      '100',
      'Old Text',
      'Old OCR',
    ],
  ];

  const baseHost = createFakeHost({
    sheetMeta: [{ sheetId: 4242, title: 'SubTab', rowCount: 20, columnCount: 8 }],
    valuesByTab: { SubTab: existingRows },
    appendedLog: appended,
  });
  const host: PluginHostSdk = {
    ...baseHost,
    googleSheets: {
      ...baseHost.googleSheets,
      batchUpdateCells: async (spreadsheetId, sheetTitle, updates) => {
        batchUpdates.push({ spreadsheetId, sheetTitle, updates });
      },
    },
  };

  const basePreset = buildDefaultPreset(Date.now());
  const preset = {
    ...basePreset,
    columns: [...basePreset.columns, { key: 'viewsCount' as const, header: '播放量' }],
  };
  const dupPostUpdated = makePost({
    postId: 'dup_1',
    postUrl: 'https://www.facebook.com/page/posts/dup_1',
    imageUrls: ['https://img.example/new-ignored.jpg'],
    likesCount: 95,
    commentsCount: 14,
    sharesCount: 7,
    viewsCount: 2400,
    contentText: 'Fixed Caption Text',
    ocrText: '',
  });
  const brandNewPost = makePost({
    postId: 'new_2',
    postUrl: 'https://www.facebook.com/page/posts/new_2',
    likesCount: 33,
  });

  // 1. update_metrics: refreshes only likes/comments/views, preserves static image/caption/OCR, appends new_2 cleanly
  const resMetrics = await writePostsToSubSheetSmart({
    host,
    posts: [dupPostUpdated, brandNewPost],
    preset,
    spreadsheetId: 'sheet-dup',
    sheetIdHint: 4242,
    sheetNameHint: 'SubTab',
    duplicatePolicy: 'update_metrics',
  });
  assert.equal(resMetrics.appendedCount, 1);
  assert.equal(resMetrics.updatedCount, 1);
  assert.equal(resMetrics.skippedDuplicateCount, 0);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.rows.length, 1);
  assert.equal(batchUpdates.length, 1);
  assert.deepEqual(batchUpdates[0]?.updates, [
    { rowNumber: 2, colIndex: 3, value: '95' },
    { rowNumber: 2, colIndex: 4, value: '14' },
    { rowNumber: 2, colIndex: 5, value: '2400' },
  ]);

  // 2. overwrite_all: overwrites Fixed Caption Text & metrics, protects Old OCR against '/' sentinel when ocrText is empty
  appended.length = 0;
  batchUpdates.length = 0;
  const resOverwrite = await writePostsToSubSheetSmart({
    host,
    posts: [dupPostUpdated],
    preset,
    spreadsheetId: 'sheet-dup',
    sheetIdHint: 4242,
    sheetNameHint: 'SubTab',
    duplicatePolicy: 'overwrite_all',
  });
  assert.equal(resOverwrite.appendedCount, 0);
  assert.equal(resOverwrite.updatedCount, 1);
  assert.equal(appended.length, 0);
  const overwriteCols = batchUpdates[0]?.updates.map((u) => u.colIndex) ?? [];
  assert.equal(overwriteCols.includes(6), true); // contentText updated
  assert.equal(overwriteCols.includes(7), false); // empty ocrText does NOT wipe Old OCR with '/'
  assert.equal(overwriteCols.includes(0), false); // primary ID untouched

  // 3. skip: zero cell updates and skips existing row
  appended.length = 0;
  batchUpdates.length = 0;
  const resSkip = await writePostsToSubSheetSmart({
    host,
    posts: [dupPostUpdated, brandNewPost],
    preset,
    spreadsheetId: 'sheet-dup',
    sheetIdHint: 4242,
    sheetNameHint: 'SubTab',
    duplicatePolicy: 'skip',
  });
  assert.equal(resSkip.appendedCount, 1);
  assert.equal(resSkip.updatedCount, 0);
  assert.equal(resSkip.skippedDuplicateCount, 1);
  assert.equal(batchUpdates.length, 0);
});

function openOcrGidTestSqlite(dbPath: string): PluginSqliteDatabase {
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

test('TableAutomationRunner skips expensive OCR/translate enrichment for duplicate rows unless overwrite_all', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pe-dup-runner-'));
  const db = openOcrGidTestSqlite(path.join(tmpDir, 'plugin.sqlite'));

  try {
    const store = new PostExporterStore(db);
    let capInvocations = 0;
    const masterUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
    const subUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
    const subAppends: string[][] = [];

    const masterRows = [
      ['专页链接', '专页名字', '平台', '话题导出', '最后导出贴文日期', '贴文数量'],
      [
        'https://www.facebook.com/page1',
        'Page One',
        'facebook',
        'https://docs.google.com/spreadsheets/d/sub-1/edit#gid=202',
        '2026-12-01',
        '5',
      ],
    ];
    const subRows = [
      ['贴文ID', '贴文链接', '贴文点赞量', '贴文信息', '贴文OCR', '贴文OCR文本翻译'],
      [
        '#p_old',
        'https://www.facebook.com/page1/posts/p_old',
        '10',
        'Old Cap',
        'Old OCR',
        '旧翻译',
      ],
    ];

    const fakeAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      async extract() {
        return {
          status: 'OK',
          posts: [
            makePost({
              postId: 'p_old',
              postUrl: 'https://www.facebook.com/page1/posts/p_old',
              likesCount: 88,
              contentText: 'New Scraped Caption',
              imageUrls: ['https://img.example/dup.jpg'],
            }),
          ],
          warnings: [],
        };
      },
    };

    const host = {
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
            browserName: 'Chrome 1',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            account: { state: 'LOGGED_IN', id: 'u1', name: 'User1' },
          },
        ],
      },
      workboard: {
        getBrowserConcurrency: () => 1,
        createPool: <T>(items: readonly T[] = []) => {
          let i = 0;
          return {
            claimNext: () => {
              if (i >= items.length) return undefined;
              return items[i++];
            },
          };
        },
        sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
        tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
        releaseReservation: () => {},
        runSoldier: async (
          cid: string,
          work: (ctx: {
            carrierId: string;
            signal: AbortSignal;
            permitHeld: boolean;
          }) => Promise<unknown>,
        ) => {
          const val = await work({
            carrierId: cid,
            signal: new AbortController().signal,
            permitHeld: true,
          });
          return { ok: true as const, value: val };
        },
        acquireCarrierSlotAndLaunch: async () => () => {},
      },
      browser: {
        listTabs: async () => [],
        closeTab: async () => false,
        withSession: async (
          _opts: unknown,
          fn: (session: {
            profileId: string;
            tabId: number;
            reusedExistingTab: boolean;
            signal: AbortSignal;
            page: never;
            guard: () => void;
            onResponse: () => () => void;
            captureScreenshot: () => Promise<Uint8Array>;
          }) => Promise<unknown>,
        ) =>
          fn({
            profileId: 'p1',
            tabId: 101,
            reusedExistingTab: false,
            signal: new AbortController().signal,
            page: {} as never,
            guard: () => {},
            onResponse: () => () => {},
            captureScreenshot: async () => new Uint8Array(),
          }),
      },
      services: {
        registerDriver: () => {},
        unregisterDriver: () => {},
        getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
        getReadyProfileIds: async () => ['p1'],
        reportStatus: () => {},
        toggle: async () => ({
          profileId: 'p1',
          serviceId: 'google-lens',
          enabled: true,
          status: 'ready',
          updatedAtMs: Date.now(),
        }),
        recheck: async () => ({
          profileId: 'p1',
          serviceId: 'google-lens',
          enabled: true,
          status: 'ready',
          updatedAtMs: Date.now(),
        }),
      },
      googleSheets: {
        parseSpreadsheetId: (raw: string) => {
          const m = raw.match(/\/d\/([A-Za-z0-9_-]+)/);
          return m?.[1] ?? raw;
        },
        getSpreadsheetMeta: async (sid: string) => ({
          spreadsheetId: sid,
          title: sid,
          sheets:
            sid === 'sub-1'
              ? [{ sheetId: 202, title: 'Page One', rowCount: 20, columnCount: 6 }]
              : [{ sheetId: 0, title: '目录', rowCount: 20, columnCount: 6 }],
        }),
        readSheetValues: async (sid: string) =>
          sid === 'sub-1'
            ? { formattedRows: subRows, formulaRows: subRows }
            : { formattedRows: masterRows, formulaRows: masterRows },
        ensureSheetTab: async () => ({ sheetId: 202, created: false }),
        appendRows: async (
          sid: string,
          _tab: string,
          rows: readonly (readonly (string | null)[])[],
        ) => {
          if (sid === 'sub-1') subAppends.push(...rows.map((r) => r.map((c) => c ?? '')));
        },
        batchUpdateCells: async (
          sid: string,
          _tab: string,
          updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
        ) => {
          if (sid === 'sub-1') subUpdates.push(...updates);
          else masterUpdates.push(...updates);
        },
      },
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: {
        register: () => {},
        list: () => [
          {
            id: 'chrome-ocr-translate:ocr-image',
            pluginId: 'chrome-ocr-translate',
            pluginName: 'OCR',
            summary: 'OCR',
          },
        ],
        invoke: async () => {
          capInvocations += 1;
          return {
            status: 'OK',
            results: [{ status: 'OK', ocrText: 'OCR', translatedText: '译文' }],
          };
        },
      },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const jobRunner = new PostExporterJobRunner(host, store, { facebook: fakeAdapter });
    const tableRunner = new TableAutomationRunner(host, store, jobRunner);

    // Case A: update_metrics skips OCR capability call, updates likes in-place, keeps master count at 5
    const jobA = await tableRunner.createAndStartDirectoryBatchJob({
      spreadsheetUrlOrId: 'master-1',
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
      maxCountPerTarget: 30,
      minLikes: 0,
      duplicatePolicy: 'update_metrics',
      autoCreateSubSheet: true,
      writeBackMasterMeta: true,
      profileIds: [],
      enrich: {
        autoEnrich: true,
        rehostImages: false,
        translateText: false,
        ocrImages: true,
        translateOcr: true,
        transcribeAudio: false,
        targetLang: 'zh-CN',
      },
      presetId: 'standard-17',
    });

    for (let w = 0; w < 30; w++) {
      const st = store.getJob(jobA.job.id)?.status;
      if (st === 'completed' || st === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(store.getJob(jobA.job.id)?.status, 'completed');
    assert.equal(store.getJob(jobA.job.id)?.duplicatePolicy, 'update_metrics');
    assert.equal(capInvocations, 0);
    assert.equal(subAppends.length, 0);
    assert.deepEqual(subUpdates, [{ rowNumber: 2, colIndex: 2, value: '88' }]);
    assert.ok(masterUpdates.some((u) => u.colIndex === 5 && u.value === '5'));

    // Case B: overwrite_all invokes OCR capability for existing post and updates caption/OCR in-place
    subUpdates.length = 0;
    masterUpdates.length = 0;
    const jobB = await tableRunner.createAndStartDirectoryBatchJob({
      spreadsheetUrlOrId: 'master-1',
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
      maxCountPerTarget: 30,
      minLikes: 0,
      duplicatePolicy: 'overwrite_all',
      autoCreateSubSheet: true,
      writeBackMasterMeta: true,
      profileIds: [],
      enrich: {
        autoEnrich: true,
        rehostImages: false,
        translateText: false,
        ocrImages: true,
        translateOcr: true,
        transcribeAudio: false,
        targetLang: 'zh-CN',
      },
      presetId: 'standard-17',
    });

    for (let w = 0; w < 30; w++) {
      const st = store.getJob(jobB.job.id)?.status;
      if (st === 'completed' || st === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(store.getJob(jobB.job.id)?.status, 'completed');
    assert.equal(capInvocations, 1);
    assert.ok(subUpdates.some((u) => u.colIndex === 3 && u.value === 'New Scraped Caption'));
    assert.ok(subUpdates.some((u) => u.colIndex === 5 && u.value === '译文'));
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('enrichment Stage 4 enforces strict Colab + NotebookLM joint gate with graceful blank fallback and zero yt-dlp calls', async () => {
  const videoPost = makePost({
    postId: 'vid-gate-1',
    postType: '短视频',
    postUrl: 'https://www.facebook.com/reel/88888888/',
    contentText: 'Watch this',
    imageUrls: [],
  });

  const allCaps = [
    'chrome-ocr-translate:ocr-image',
    'chrome-ocr-translate:translate-text',
    'ai-studio-workbench:translate-batch',
    'notebooklm-transcriber:transcribe',
  ];

  // Case A: NotebookLM ready, Colab missing -> graceful blank fallback, 0 transcribe calls
  let callsA = 0;
  const hostMissingColab = createFakeHost({
    capabilities: allCaps,
    readyServices: { notebooklm: ['p-004'], colab: [] },
    onInvoke: (capId) => {
      if (capId === 'notebooklm-transcriber:transcribe') callsA += 1;
      return { ok: true, results: [] };
    },
  });
  const resA = await runEnrichmentPipeline({
    host: hostMissingColab,
    posts: [videoPost],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: true,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
  });
  assert.equal(callsA, 0);
  assert.equal(resA.posts[0]?.audioText, '');
  assert.equal(resA.posts[0]?.audioTextTranslated, '');
  assert.ok(resA.warnings.includes(COLAB_NOTEBOOKLM_MISSING_WARNING));

  // Case B: Colab ready, NotebookLM missing -> graceful blank fallback, 0 transcribe calls
  let callsB = 0;
  const hostMissingNlm = createFakeHost({
    capabilities: allCaps,
    readyServices: { notebooklm: [], colab: ['p-004'] },
    onInvoke: (capId) => {
      if (capId === 'notebooklm-transcriber:transcribe') callsB += 1;
      return { ok: true, results: [] };
    },
  });
  const resB = await runEnrichmentPipeline({
    host: hostMissingNlm,
    posts: [videoPost],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: true,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
  });
  assert.equal(callsB, 0);
  assert.equal(resB.posts[0]?.audioText, '');
  assert.equal(resB.posts[0]?.audioTextTranslated, '');
  assert.ok(resB.warnings.includes(COLAB_NOTEBOOKLM_MISSING_WARNING));

  // Case C: Explicit requireColabForAudio: false allows NotebookLM without Colab
  const invokedPayloadsC: Array<Record<string, unknown>> = [];
  const hostOverride = createFakeHost({
    capabilities: allCaps,
    readyServices: { notebooklm: ['p-004'], colab: [] },
    onInvoke: (capId, payload) => {
      if (capId === 'notebooklm-transcriber:transcribe') {
        invokedPayloadsC.push(payload as Record<string, unknown>);
        return {
          ok: true,
          results: [
            {
              postUrl: videoPost.postUrl,
              status: 'completed',
              transcript: 'Raw Burmese Transcript',
              translation: '原始中文翻译',
            },
          ],
        };
      }
      return {};
    },
  });
  const resC = await runEnrichmentPipeline({
    host: hostOverride,
    posts: [videoPost],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: true,
      requireColabForAudio: false,
      maxAudioDurationSec: 600,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
  });
  assert.equal(invokedPayloadsC.length, 1);
  assert.equal('downloadEngine' in (invokedPayloadsC[0] ?? {}), false);
  assert.equal(invokedPayloadsC[0]?.maxAudioDurationSec, 600);
  assert.equal(resC.posts[0]?.audioText, 'Raw Burmese Transcript');
  assert.equal(resC.posts[0]?.audioTextTranslated, '原始中文翻译');
});

test('enrichment routes textTranslationEngine and audioTranslationEngine across google/ai-studio/notebooklm with fallback, quote sanitization, AUDIO_TOO_LONG skip, and multi-carrier Lens omission', async () => {
  // 1. Verify Burmese mixed-quote sanitization preserves Myanmar text & never corrupts original
  const trickyBurmese = `"စွန့်ကြဲခြင်းအရာသည်သာ၍မဂ်လာရှိ၏'' | Saya Myat Nay | 8.12.2026`;
  const sanitized = sanitizeTextForGoogleTranslate(trickyBurmese);
  assert.ok(sanitized.includes('စွန့်ကြဲခြင်းအရာသည်သာ၍မဂ်လာရှိ၏'));
  assert.equal(sanitized.includes("''"), false);
  assert.equal((sanitized.match(/"/g) ?? []).length % 2, 0);

  // 2. Both Colab + NotebookLM ready; audioTranslationEngine = 'google', textTranslationEngine = 'ai-studio'
  const calls: Array<{ capId: string; payload: Record<string, unknown> }> = [];
  const pShort = makePost({
    postId: 'v-short',
    postType: '短视频',
    postUrl: 'https://www.facebook.com/reel/1111/',
    contentText: trickyBurmese,
    imageUrls: ['https://img.example/a.jpg'],
  });
  const pLong = makePost({
    postId: 'v-long',
    postType: '视频',
    postUrl: 'https://www.facebook.com/watch/?v=2222',
    contentText: 'Livestream 90m',
    imageUrls: ['https://img.example/b.jpg'],
  });

  const hostAiReady = createFakeHost({
    capabilities: [
      'chrome-ocr-translate:ocr-image',
      'chrome-ocr-translate:translate-text',
      'ai-studio-workbench:translate-batch',
      'notebooklm-transcriber:transcribe',
    ],
    readyServices: {
      'google-lens': ['chrome-004', 'chrome-ig1'],
      'google-translate': ['chrome-004'],
      'ai-studio': ['chrome-004'],
      notebooklm: ['chrome-004'],
      colab: ['chrome-004'],
    },
    onInvoke: (capId, payload) => {
      const rec = payload as Record<string, unknown>;
      calls.push({ capId, payload: rec });
      if (capId === 'ai-studio-workbench:translate-batch') {
        const texts = rec.texts as string[];
        return {
          status: 'OK',
          results: texts.map((_, idx) => ({ status: 'OK', translatedText: `AIS_TEXT_${idx}` })),
        };
      }
      if (capId === 'chrome-ocr-translate:ocr-image') {
        const imgs = rec.images as string[];
        return {
          status: 'OK',
          results: imgs.map((_, idx) => ({
            status: 'OK',
            ocrText: `ORIG_${idx}`,
            translatedText: `TRANS_${idx}`,
          })),
        };
      }
      if (capId === 'notebooklm-transcriber:transcribe') {
        return {
          ok: true,
          results: [
            {
              postUrl: pShort.postUrl,
              status: 'completed',
              transcript: 'Burmese speech line',
              translation: '',
            },
            {
              postUrl: pLong.postUrl,
              status: 'skipped',
              transcript: '',
              translation: '',
              error: 'AUDIO_TOO_LONG: 视频时长 5400s 超过上限 900s',
            },
          ],
        };
      }
      if (capId === 'chrome-ocr-translate:translate-text') {
        const texts = rec.texts as string[];
        return {
          status: 'OK',
          results: texts.map((t) => ({ status: 'OK', translatedText: `GT(${t})` })),
        };
      }
      return {};
    },
  });

  const res1 = await runEnrichmentPipeline({
    host: hostAiReady,
    posts: [pShort, pLong],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: true,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: true,
      targetLang: 'zh-CN',
      textTranslationEngine: 'ai-studio',
      audioTranslationEngine: 'google',
      maxAudioDurationSec: 900,
    },
    signal: new AbortController().signal,
    videoFrameHook: async (p) => `data:image/jpeg;base64,FRAME_${p.postId}`,
  });

  // Original post.contentText must stay untouched
  assert.equal(res1.posts[0]?.contentText, trickyBurmese);
  assert.equal(res1.posts[0]?.contentTextTranslated, 'AIS_TEXT_0');
  assert.equal(res1.posts[1]?.contentTextTranslated, 'AIS_TEXT_1');

  // Stage 3 omitted profileId because 2 google-lens carriers are ready
  const ocrCall = calls.find((c) => c.capId === 'chrome-ocr-translate:ocr-image');
  assert.equal(ocrCall?.payload.provider, 'google-lens');
  assert.equal('profileId' in (ocrCall?.payload ?? {}), false);

  // Stage 4 called NotebookLM with downloadEngine='colab' and enableTranslation=false (since audioTranslationEngine='google')
  const nlmCall = calls.find((c) => c.capId === 'notebooklm-transcriber:transcribe');
  assert.equal(nlmCall?.payload.downloadEngine, 'colab');
  assert.equal(nlmCall?.payload.enableTranslation, false);
  assert.equal(nlmCall?.payload.maxAudioDurationSec, 900);
  assert.equal(res1.posts[0]?.audioText, 'Burmese speech line');
  assert.equal(res1.posts[0]?.audioTextTranslated, 'GT(Burmese speech line)');
  // Oversized livestream cleanly skipped with blank fields + concise warning
  assert.equal(res1.posts[1]?.audioText, '');
  assert.equal(res1.posts[1]?.audioTextTranslated, '');
  assert.ok(res1.warnings.some((w) => w.includes('音频已跳过') && w.includes('AUDIO_TOO_LONG')));

  // 3. AI Studio unavailable -> automatic fallback to Google Translate for BOTH text & audio
  const fallbackCalls: Array<{ capId: string; payload: Record<string, unknown> }> = [];
  const hostNoAiStudio = createFakeHost({
    capabilities: [
      'chrome-ocr-translate:ocr-image',
      'chrome-ocr-translate:translate-text',
      'ai-studio-workbench:translate-batch',
      'notebooklm-transcriber:transcribe',
    ],
    readyServices: {
      'google-translate': ['chrome-004'],
      'ai-studio': [],
      notebooklm: ['chrome-004'],
      colab: ['chrome-004'],
    },
    onInvoke: (capId, payload) => {
      const rec = payload as Record<string, unknown>;
      fallbackCalls.push({ capId, payload: rec });
      if (capId === 'notebooklm-transcriber:transcribe') {
        return {
          ok: true,
          results: [
            {
              postUrl: pShort.postUrl,
              status: 'completed',
              transcript: 'Audio raw text',
              translation: '',
            },
          ],
        };
      }
      if (capId === 'chrome-ocr-translate:translate-text') {
        const texts = rec.texts as string[];
        return {
          status: 'OK',
          results: texts.map((t) => ({ status: 'OK', translatedText: `GT_FALLBACK:${t}` })),
        };
      }
      return {};
    },
  });

  const resFallback = await runEnrichmentPipeline({
    host: hostNoAiStudio,
    posts: [pShort],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: true,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: true,
      targetLang: 'zh-CN',
      textTranslationEngine: 'ai-studio',
      audioTranslationEngine: 'ai-studio',
    },
    signal: new AbortController().signal,
  });

  assert.equal(
    fallbackCalls.some((c) => c.capId === 'ai-studio-workbench:translate-batch'),
    false,
  );
  assert.equal(resFallback.posts[0]?.contentText, trickyBurmese);
  assert.ok(resFallback.posts[0]?.contentTextTranslated.startsWith('GT_FALLBACK:'));
  // Sanitized quote sent to Google Translate
  const gtTextCall = fallbackCalls.find((c) => c.capId === 'chrome-ocr-translate:translate-text');
  assert.equal((gtTextCall?.payload.texts as string[])?.[0]?.includes("''"), false);
  assert.equal(resFallback.posts[0]?.audioTextTranslated, 'GT_FALLBACK:Audio raw text');
  assert.ok(resFallback.warnings.some((w) => w.includes('已自动回退至 Google 翻译')));
});

test('runEnrichmentPipeline chunks >50 OCR, audio & AI Studio batches and fans out audio across 2 NotebookLM carriers', async () => {
  assert.equal(OCR_CHUNK_SIZE, 10);
  assert.equal(AUDIO_CHUNK_SIZE, 6);

  const ocrChunkSizes: number[] = [];
  const ocrProfileIds: Array<string | undefined> = [];
  const audioChunkSizes: number[] = [];
  const audioProfileIds: string[] = [];
  const aiChunkSizes: number[] = [];

  const host = createFakeHost({
    capabilities: [
      'ai-studio-workbench:translate-batch',
      'chrome-ocr-translate:ocr-image',
      'chrome-ocr-translate:translate-text',
      'notebooklm-transcriber:transcribe',
    ],
    readyServices: {
      'ai-studio': ['chrome-004'],
      'google-lens': ['chrome-004', 'chrome-ig1'],
      'google-translate': ['chrome-004'],
      notebooklm: ['chrome-004', 'chrome-ig1'],
      colab: ['chrome-004'],
    },
    onInvoke: async (capId, payload) => {
      const rec = payload as Record<string, unknown>;
      if (capId === 'ai-studio-workbench:translate-batch') {
        const texts = rec.texts as string[];
        aiChunkSizes.push(texts.length);
        return {
          status: 'OK',
          results: texts.map((t, idx) => ({
            status: 'OK',
            translatedText: `ZH_${idx}_${t.slice(0, 6)}`,
          })),
        };
      }
      if (capId === 'chrome-ocr-translate:ocr-image') {
        const images = rec.images as string[];
        ocrChunkSizes.push(images.length);
        ocrProfileIds.push(typeof rec.profileId === 'string' ? rec.profileId : undefined);
        return {
          status: 'OK',
          results: images.map((src, idx) => ({
            source: src,
            status: 'OK',
            ocrText: `MY_OCR_${idx}_${src.slice(-4)}`,
            translatedText: `ZH_OCR_${idx}_${src.slice(-4)}`,
          })),
        };
      }
      if (capId === 'notebooklm-transcriber:transcribe') {
        const items = rec.items as Array<{ postUrl: string }>;
        audioChunkSizes.push(items.length);
        if (typeof rec.profileId === 'string') {
          audioProfileIds.push(rec.profileId);
        }
        // Small async yield so both pull-pool workers advance concurrently
        await new Promise((r) => setTimeout(r, 10));
        return {
          status: 'OK',
          results: items.map((it) => ({
            postUrl: it.postUrl,
            status: 'completed',
            transcript: `ASR_${it.postUrl.slice(-3)}`,
            translation: '',
          })),
        };
      }
      if (capId === 'chrome-ocr-translate:translate-text') {
        const texts = rec.texts as string[];
        return {
          status: 'OK',
          results: texts.map((t) => ({ status: 'OK', translatedText: `GT_${t}` })),
        };
      }
      return {};
    },
  });

  const posts: UnifiedPostRecord[] = Array.from({ length: 65 }, (_, i) =>
    makePost({
      platform: 'youtube',
      postId: `vid_${String(i).padStart(3, '0')}`,
      postUrl: `https://www.youtube.com/watch?v=id_${String(i).padStart(3, '0')}`,
      postType: i < 15 ? '短视频' : '图文',
      contentText: i < 55 ? `Burmese post line ${i}` : '',
      imageUrls: [`https://img.example/thumb_${i}.jpg`],
    }),
  );

  const res = await runEnrichmentPipeline({
    host,
    posts,
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: true,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: true,
      targetLang: 'zh-CN',
      textTranslationEngine: 'ai-studio',
      audioTranslationEngine: 'google',
    },
    signal: new AbortController().signal,
  });

  assert.deepEqual(aiChunkSizes, [40, 15]);
  assert.deepEqual(ocrChunkSizes, [10, 10, 10, 10, 10, 10, 5]);
  assert.equal(
    ocrProfileIds.every((id) => id === undefined),
    true,
  );
  assert.deepEqual(
    [...audioChunkSizes].sort((a, b) => a - b),
    [5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6],
  );
  assert.equal(new Set(audioProfileIds).size, 2);
  assert.ok(audioProfileIds.includes('chrome-004'));
  assert.ok(audioProfileIds.includes('chrome-ig1'));
  assert.equal(res.posts.filter((p) => p.contentTextTranslated.startsWith('ZH_')).length, 55);
  assert.equal(res.posts.filter((p) => p.ocrText.startsWith('MY_OCR_')).length, 65);
  assert.equal(res.posts.filter((p) => p.ocrTextTranslated.startsWith('ZH_OCR_')).length, 65);
  assert.equal(res.posts.filter((p) => p.audioText.startsWith('ASR_')).length, 65);
  assert.equal(res.posts.filter((p) => p.audioTextTranslated.startsWith('GT_ASR_')).length, 65);
});
