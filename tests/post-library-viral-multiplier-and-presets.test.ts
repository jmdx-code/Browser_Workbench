import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import {
  BUILTIN_IMPORT_PRESETS,
  PostLibraryImportPresetsStore,
  type LibraryImportPresetRecord,
} from '../plugins/post-exporter/server/library-import-presets-store.js';
import {
  computeSortedMedian,
  computeViralMultiplier,
} from '../plugins/post-exporter/server/library-median-helpers.js';
import {
  executeLibraryPostLocate,
  executeLibraryPostsQuery,
} from '../plugins/post-exporter/server/library-query-engine.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertDirectoryPageInput,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import {
  LibraryColumnMappingSchema,
  type LibraryPageRecord,
  type LibraryPostsQueryResult,
} from '../plugins/post-exporter/server/library-types.js';
import { createInitialWriteTelemetry } from '../plugins/post-exporter/server/library-write-schema.js';
import { PostLibraryWriteStore } from '../plugins/post-exporter/server/library-write-store.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';

type RouteHandler = (req: {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string | undefined>;
  readonly body: unknown;
}) => Promise<unknown> | unknown;

function openTempSqlite(): {
  readonly tmpDir: string;
  readonly db: PluginSqliteDatabase;
  readonly raw: DatabaseSync;
  readonly cleanup: () => void;
} {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'wb-m3b-viral-presets-'));
  const dbPath = path.join(tmpDir, 'plugin.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  const db = raw as unknown as PluginSqliteDatabase;
  return {
    tmpDir,
    db,
    raw,
    cleanup: () => {
      try {
        raw.close();
      } catch {
        // ignore already closed
      }
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makePageInput(
  rowNumber: number,
  slug: string,
  platform: 'facebook' | 'youtube' = 'facebook',
): UpsertDirectoryPageInput {
  return {
    sheetRowNumber: rowNumber,
    platform,
    pageName: `Page_${slug}`,
    pageNameZh: `专页_${slug}`,
    pageUrl: `https://www.facebook.com/${slug}`,
    canonicalPageKey: `${platform}:${slug}`,
    avatarUrl: '',
    followersRaw: '10k',
    followersCount: 10000,
    faction: '',
    pageType: '图文',
    subSheetUrl: `https://docs.google.com/spreadsheets/d/SUB_${slug}/edit#gid=0`,
    subSheetSpreadsheetId: `SUB_${slug}`,
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: `SUB_${slug}:0:贴文库`,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '',
    masterPostCount: 10,
    masterPostCountRaw: '10',
    reviewNotes: '',
  };
}

function makePostInput(
  overrides: Partial<UpsertSubSheetPostInput> & {
    readonly sheetRowNumber: number;
    readonly postId: string;
  },
): UpsertSubSheetPostInput {
  return {
    sheetRowNumber: overrides.sheetRowNumber,
    platform: overrides.platform ?? 'facebook',
    postId: overrides.postId,
    canonicalPostKey: `pid:${overrides.platform ?? 'facebook'}:${overrides.postId}`,
    postUrl: overrides.postUrl ?? `https://www.facebook.com/posts/${overrides.postId}`,
    publishedAtText: overrides.publishedAtText ?? '2026-12-20',
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : new Date(2026, 11, 20, 12, 0, 0, 0).getTime(),
    imageUrl: overrides.imageUrl ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 100,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 5,
    sharesCount: overrides.sharesCount ?? null,
    viewsCount: overrides.viewsCount ?? null,
    contentText: overrides.contentText ?? `orig ${overrides.postId}`,
    contentTextZh: overrides.contentTextZh ?? `中文 ${overrides.postId}`,
    ocrText: overrides.ocrText ?? '',
    ocrTextZh: overrides.ocrTextZh ?? '',
    audioText: overrides.audioText ?? '',
    audioTextZh: overrides.audioTextZh ?? '',
    postType: overrides.postType ?? 'photo',
    originType: overrides.originType ?? '',
    editedStatus: overrides.editedStatus ?? '',
    authorId: overrides.authorId ?? '',
    topicCategory: overrides.topicCategory ?? '',
    reviewNotes: overrides.reviewNotes ?? '',
    audioState: overrides.audioState ?? 'missing',
    hasZhCopy: overrides.hasZhCopy ?? true,
    rowFingerprint:
      overrides.rowFingerprint ?? `fp_${overrides.postId}_${overrides.sheetRowNumber}`,
  };
}

function seedPagePosts(
  store: PostLibraryStore,
  page: LibraryPageRecord,
  posts: readonly UpsertSubSheetPostInput[],
): void {
  const res = store.replacePagePosts({
    guard: {
      accountScope: page.accountScope,
      directoryId: page.directoryId,
      pageId: page.id,
      subSheetSpreadsheetId: page.subSheetSpreadsheetId,
      subSheetGid: page.subSheetGid,
      subBindingSignature: page.subBindingSignature,
      bindingGeneration: page.bindingGeneration,
    },
    subSpreadsheetId: page.subSheetSpreadsheetId,
    subSheetGid: page.subSheetGid,
    subSheetTitle: page.subSheetTitle,
    posts,
    syncedAtMs: Date.now(),
  });
  expect(res.committed).toBe(true);
}

function createRoutesHarness(params: {
  readonly db: PluginSqliteDatabase;
  readonly tmpDir: string;
  readonly email: string;
  readonly store: PostLibraryStore;
  readonly writeStore?: PostLibraryWriteStore;
  readonly readyProfilesByService?: Readonly<Record<string, readonly string[]>>;
  readonly omitServicesFacade?: boolean;
  readonly nowProvider?: () => number;
}) {
  const routes = new Map<string, RouteHandler>();
  const emittedEvents: string[] = [];
  const hostBase = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: params.tmpDir,
    signal: new AbortController().signal,
    log: () => {},
    events: {
      emit: (reason?: string) => {
        if (reason) emittedEvents.push(reason);
      },
    },
    http: {
      registerRoute: (method: string, routePath: string, handler: (req: never) => unknown) => {
        routes.set(`${method.toUpperCase()} ${routePath}`, handler as RouteHandler);
      },
    },
    storage: { openSqlite: () => params.db },
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: params.email,
        lastError: null,
      }),
    },
    ...(params.omitServicesFacade
      ? {}
      : {
          services: {
            getReadyProfileIds: async (serviceId: string) => [
              ...(params.readyProfilesByService?.[serviceId] ?? []),
            ],
          },
        }),
  } as unknown as PluginHostSdk;

  const metrics = new LibraryRequestMetricsTracker();
  registerLibraryRoutes({
    host: hostBase,
    libraryStore: params.store,
    syncService: new PostLibrarySyncService(hostBase, params.store, metrics),
    thumbProxy: new LibraryThumbProxy(params.tmpDir, metrics),
    metrics,
    legacyStore: new PostExporterStore(params.db),
    isLegacyRunning: () => false,
    ...(params.writeStore ? { writeStore: params.writeStore } : {}),
    ...(params.nowProvider ? { nowProvider: params.nowProvider } : {}),
  });

  const invoke = async <T>(
    method: 'GET' | 'POST',
    routePath: string,
    opts?: { query?: Record<string, string | undefined>; body?: unknown },
  ): Promise<T> => {
    const handler = routes.get(`${method} ${routePath}`);
    if (!handler) {
      throw new Error(`ROUTE_NOT_REGISTERED:${method} ${routePath}`);
    }
    return (await handler({
      method,
      path: routePath,
      query: opts?.query ?? {},
      body: opts?.body ?? null,
    })) as T;
  };

  return { invoke, emittedEvents };
}

describe('M3B: Viral Multiplier Helpers & SQLite Ranking', () => {
  it('computes sorted medians and viral multipliers with strict edge-case guards', () => {
    expect(computeSortedMedian([])).toBeNull();
    expect(computeSortedMedian([Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
    expect(computeSortedMedian([42])).toBe(42);
    expect(computeSortedMedian([100, 10, 50])).toBe(50);
    expect(computeSortedMedian([10, 40, 20, 30])).toBe(25);
    expect(computeSortedMedian([Number.NaN, 10, 30, 20])).toBe(20);

    expect(computeViralMultiplier(100, 20, 2)).toBeNull();
    expect(computeViralMultiplier(100, 20, 0)).toBeNull();
    expect(computeViralMultiplier(100, 0, 5)).toBeNull();
    expect(computeViralMultiplier(100, -10, 5)).toBeNull();
    expect(computeViralMultiplier(100, null, 5)).toBeNull();
    expect(computeViralMultiplier(null, 20, 5)).toBeNull();
    expect(computeViralMultiplier(0, 20, 3)).toBe(0);
    expect(computeViralMultiplier(100, 30, 3)).toBe(3.33);
    expect(computeViralMultiplier(250, 100, 4)).toBe(2.5);
  });

  it('excludes duplicates & null likes in replacePagePosts, recomputes missing medians on demand, and sorts viral_desc deterministically across pages & locate', async () => {
    const { tmpDir, db, raw, cleanup } = openTempSqlite();
    try {
      const store = new PostLibraryStore(db);
      const email = 'viral-m3b@example.com';
      const scope = computeAccountScopeHash(email);
      const colMap = LibraryColumnMappingSchema.parse({});
      const dir = store.upsertDirectory({
        accountScope: scope,
        name: 'M3B目录',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_M3B/edit#gid=0',
        spreadsheetId: 'MASTER_M3B',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: colMap,
      });

      store.replaceDirectoryPages({
        accountScope: scope,
        directoryId: dir.id,
        spreadsheetId: dir.spreadsheetId,
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: colMap,
        syncedAtMs: Date.now(),
        pages: [
          makePageInput(2, 'small_breakout'),
          makePageInput(3, 'large_steady'),
          makePageInput(4, 'under_sample'),
        ],
      });

      const pages = store.listPages({ accountScope: scope, directoryId: dir.id });
      const smallPage = pages.find((p) => p.canonicalPageKey === 'facebook:small_breakout');
      const largePage = pages.find((p) => p.canonicalPageKey === 'facebook:large_steady');
      const underPage = pages.find((p) => p.canonicalPageKey === 'facebook:under_sample');
      expect(smallPage && largePage && underPage).toBeTruthy();
      if (!smallPage || !largePage || !underPage) return;

      // Small page: 3 valid unique likes [10, 20, 30] + 1 null + 2 duplicate rows (9999 likes)
      // Duplicates & null MUST be excluded -> median = 20, sampleCount = 3
      seedPagePosts(store, smallPage, [
        makePostInput({ sheetRowNumber: 2, postId: 's_1', likesCount: 10 }),
        makePostInput({ sheetRowNumber: 3, postId: 's_2', likesCount: 20 }),
        makePostInput({ sheetRowNumber: 4, postId: 's_null', likesCount: null }),
        makePostInput({ sheetRowNumber: 5, postId: 's_dup', likesCount: 9999 }),
        makePostInput({ sheetRowNumber: 6, postId: 's_dup', likesCount: 9999 }),
        makePostInput({ sheetRowNumber: 7, postId: 's_3', likesCount: 30 }),
      ]);

      const smallAfterDup = store.getPage(scope, smallPage.id);
      expect(smallAfterDup?.medianLikes).toBe(20);
      expect(smallAfterDup?.medianLikesSampleCount).toBe(3);

      // Update small page with a 200-like breakout post: unique likes [10, 20, 30, 200] -> median 25, 200/25 = 8.00x
      seedPagePosts(store, smallPage, [
        makePostInput({ sheetRowNumber: 2, postId: 's_1', likesCount: 10 }),
        makePostInput({ sheetRowNumber: 3, postId: 's_2', likesCount: 20 }),
        makePostInput({ sheetRowNumber: 4, postId: 's_3', likesCount: 30 }),
        makePostInput({ sheetRowNumber: 5, postId: 's_breakout', likesCount: 200 }),
      ]);
      const smallUpdated = store.getPage(scope, smallPage.id);
      expect(smallUpdated?.medianLikes).toBe(25);
      expect(smallUpdated?.medianLikesSampleCount).toBe(4);

      // Large page: [1000, 1500, 2000, 2500] -> median 1750, sampleCount 4 -> top post 2500 / 1750 = 1.43x
      seedPagePosts(store, largePage, [
        makePostInput({ sheetRowNumber: 2, postId: 'l_1', likesCount: 1000 }),
        makePostInput({ sheetRowNumber: 3, postId: 'l_2', likesCount: 1500 }),
        makePostInput({ sheetRowNumber: 4, postId: 'l_3', likesCount: 2000 }),
        makePostInput({ sheetRowNumber: 5, postId: 'l_top', likesCount: 2500 }),
      ]);

      // Under-sample page: only 2 posts -> sampleCount = 2 (< 3) -> viralMultiplier must be null
      seedPagePosts(store, underPage, [
        makePostInput({ sheetRowNumber: 2, postId: 'u_1', likesCount: 5000 }),
        makePostInput({ sheetRowNumber: 3, postId: 'u_2', likesCount: 6000 }),
      ]);

      // Clear median_likes on smallPage to test on-demand recomputation
      raw
        .prepare(
          'UPDATE library_pages SET median_likes = NULL, median_likes_sample_count = 0 WHERE id = ?',
        )
        .run(smallPage.id);
      expect(store.getPage(scope, smallPage.id)?.medianLikes).toBeNull();

      const { invoke } = createRoutesHarness({ db, tmpDir, email, store });

      // Query with viral_desc triggers on-demand recomputation & puts 8.00x (200 likes) above 1.43x (2500 likes)
      const qAll = executeLibraryPostsQuery(db, {
        accountScope: scope,
        directoryId: dir.id,
        sort: 'viral_desc',
        limit: 20,
      });
      expect(store.getPage(scope, smallPage.id)?.medianLikes).toBe(25);
      expect(store.getPage(scope, smallPage.id)?.medianLikesSampleCount).toBe(4);

      const orderedPostIds = qAll.posts.map((p) => p.postId);
      // Ranked eligible posts:
      // s_breakout (200 / 25 = 8.00), l_top (2500 / 1750 = 1.43), s_3 (30 / 25 = 1.20),
      // l_3 (2000 / 1750 = 1.14), l_2 (1500 / 1750 = 0.86), s_2 (20 / 25 = 0.80),
      // l_1 (1000 / 1750 = 0.57), s_1 (10 / 25 = 0.40)
      // Followed by ineligible under_sample posts (sampleCount < 3 -> null multiplier) sorted by likes_desc: u_2 (6000), u_1 (5000)
      expect(orderedPostIds).toEqual([
        's_breakout',
        'l_top',
        's_3',
        'l_3',
        'l_2',
        's_2',
        'l_1',
        's_1',
        'u_2',
        'u_1',
      ]);
      expect(qAll.posts[0]?.viralMultiplier).toBe(8);
      expect(qAll.posts[1]?.viralMultiplier).toBe(1.43);
      expect(qAll.posts[8]?.viralMultiplier).toBeNull();
      expect(qAll.posts[9]?.viralMultiplier).toBeNull();

      // Verify pagination + executeLibraryPostLocate consistency with limit=2
      const targetLargeTop = qAll.posts[1];
      const targetUnder = qAll.posts[8];
      expect(targetLargeTop && targetUnder).toBeTruthy();
      if (!targetLargeTop || !targetUnder) return;

      const locTop = executeLibraryPostLocate(db, {
        accountScope: scope,
        directoryId: dir.id,
        postRowId: targetLargeTop.id,
        sort: 'viral_desc',
        limit: 2,
      });
      expect(locTop).toMatchObject({
        found: true,
        index: 1,
        offset: 0,
        total: 10,
        sort: 'viral_desc',
      });

      const locUnder = executeLibraryPostLocate(db, {
        accountScope: scope,
        directoryId: dir.id,
        postRowId: targetUnder.id,
        sort: 'viral_desc',
        limit: 2,
      });
      expect(locUnder).toMatchObject({
        found: true,
        index: 8,
        offset: 8,
        total: 10,
        sort: 'viral_desc',
      });

      const pageSlice = await invoke<LibraryPostsQueryResult>('GET', '/library/posts', {
        query: {
          directoryId: dir.id,
          sort: 'viral_desc',
          limit: '2',
          offset: String(locUnder.offset),
        },
      });
      expect(pageSlice.posts.map((p) => p.postId)).toEqual(['u_2', 'u_1']);

      const httpLoc = await invoke<{ ok: boolean; index: number; offset: number; sort: string }>(
        'GET',
        '/library/posts/locate',
        {
          query: {
            directoryId: dir.id,
            postRowId: targetLargeTop.id,
            sort: 'viral_desc',
            limit: '2',
          },
        },
      );
      expect(httpLoc.ok).toBe(true);
      expect(httpLoc.index).toBe(1);
      expect(httpLoc.sort).toBe('viral_desc');

      // SavedFilterQuerySchema in library-reader-routes.ts accepts viral_desc
      const savedPresetResp = await invoke<{
        ok: boolean;
        preset: { query: { sort: string } };
      }>('POST', '/library/reader/presets', {
        body: {
          directoryId: dir.id,
          name: '爆款视图',
          query: {
            scope: 'all',
            sort: 'viral_desc',
          },
        },
      });
      expect(savedPresetResp.ok).toBe(true);
      expect(savedPresetResp.preset.query.sort).toBe('viral_desc');
    } finally {
      cleanup();
    }
  });
});

describe('M3B: Import Presets Store & HTTP Routes + Dock Summary', () => {
  it('auto-seeds 3 builtin presets, preserves untouched fields on partial patch save, and resets cleanly', async () => {
    const { tmpDir, db, cleanup } = openTempSqlite();
    try {
      const store = new PostLibraryStore(db);
      const email = 'presets-m3b@example.com';
      const scope = computeAccountScopeHash(email);
      const dir = store.upsertDirectory({
        accountScope: scope,
        name: '预设测试目录',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_P/edit#gid=0',
        spreadsheetId: 'MASTER_P',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: LibraryColumnMappingSchema.parse({}),
      });

      const { invoke, emittedEvents } = createRoutesHarness({ db, tmpDir, email, store });

      // 1) First GET auto-seeds the 3 built-in presets in order
      const listRes = await invoke<{
        ok: boolean;
        presets: readonly LibraryImportPresetRecord[];
      }>('GET', '/library/import-presets', { query: { directoryId: dir.id } });
      expect(listRes.ok).toBe(true);
      expect(listRes.presets).toHaveLength(BUILTIN_IMPORT_PRESETS.length);
      expect(listRes.presets.map((p) => p.name)).toEqual([
        '日常极速增量',
        '高赞精采补音频',
        '历史深挖',
      ]);
      expect(listRes.presets.every((p) => p.isBuiltin)).toBe(true);

      const highLikesPreset = listRes.presets.find((p) => p.presetKind === 'high_likes_audio');
      expect(highLikesPreset?.config).toMatchObject({
        minLikesForAudio: 500,
        autoTriggerBackfill: true,
        fieldGroup: 'all',
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
      });
      if (!highLikesPreset) return;

      // 2) Partial patch on existing built-in preset preserves untouched fields (zero-default patch semantics)
      const savePatchRes = await invoke<{
        ok: boolean;
        preset: LibraryImportPresetRecord;
      }>('POST', '/library/import-presets/save', {
        body: {
          directoryId: dir.id,
          id: highLikesPreset.id,
          config: {
            minLikesForAudio: 888,
            aiStudioModelId: 'models/gemini-2.5-pro',
          },
        },
      });
      expect(savePatchRes.ok).toBe(true);
      expect(savePatchRes.preset.config).toMatchObject({
        minLikesForAudio: 888,
        aiStudioModelId: 'models/gemini-2.5-pro',
        autoTriggerBackfill: true,
        fieldGroup: 'all',
        recentDays: 7,
        maxCount: 30,
        audioProvider: 'prod_colab_notebooklm',
      });
      expect(emittedEvents).toContain('post-exporter-library-updated');

      // Second patch modifying only maxCount must preserve aiStudioModelId & minLikesForAudio
      const saveSecondPatch = await invoke<{
        ok: boolean;
        preset: LibraryImportPresetRecord;
      }>('POST', '/library/import-presets/save', {
        body: {
          directoryId: dir.id,
          id: highLikesPreset.id,
          config: {
            maxCount: 77,
          },
        },
      });
      expect(saveSecondPatch.ok).toBe(true);
      expect(saveSecondPatch.preset.config).toMatchObject({
        maxCount: 77,
        minLikesForAudio: 888,
        aiStudioModelId: 'models/gemini-2.5-pro',
        autoTriggerBackfill: true,
        fieldGroup: 'all',
      });

      // Custom preset creation + partial update preserves custom fields
      const customCreated = await invoke<{
        ok: boolean;
        preset: LibraryImportPresetRecord;
      }>('POST', '/library/import-presets/save', {
        body: {
          directoryId: dir.id,
          name: '我的精采预设',
          config: {
            recentDays: 14,
            maxCount: 90,
            minLikesForAudio: 320,
            autoTriggerBackfill: true,
            aiStudioThinkingLevel: 'High',
          },
        },
      });
      expect(customCreated.ok).toBe(true);
      expect(customCreated.preset.isBuiltin).toBe(false);

      const customPatched = await invoke<{
        ok: boolean;
        preset: LibraryImportPresetRecord;
      }>('POST', '/library/import-presets/save', {
        body: {
          directoryId: dir.id,
          id: customCreated.preset.id,
          config: { minLikes: 50 },
        },
      });
      expect(customPatched.ok).toBe(true);
      expect(customPatched.preset.config).toMatchObject({
        recentDays: 14,
        maxCount: 90,
        minLikes: 50,
        minLikesForAudio: 320,
        autoTriggerBackfill: true,
        aiStudioThinkingLevel: 'High',
      });

      // Unknown strict field is rejected cleanly with 400
      const invalidPatch = await invoke<{ status: number; body: { code: string } }>(
        'POST',
        '/library/import-presets/save',
        {
          body: {
            directoryId: dir.id,
            id: highLikesPreset.id,
            config: { unknownField: 123 },
          },
        },
      );
      expect(invalidPatch.status).toBe(400);
      expect(invalidPatch.body.code).toBe('INVALID_IMPORT_PRESET');

      // 3) Reset single built-in preset restores defaults while keeping custom presets intact
      const resetSingle = await invoke<{
        ok: boolean;
        presets: readonly LibraryImportPresetRecord[];
      }>('POST', '/library/import-presets/reset', {
        body: { directoryId: dir.id, id: highLikesPreset.id },
      });
      expect(resetSingle.ok).toBe(true);
      const restored = resetSingle.presets.find((p) => p.id === highLikesPreset.id);
      expect(restored?.config).toMatchObject({
        minLikesForAudio: 500,
        maxCount: 30,
        aiStudioModelId: '',
        autoTriggerBackfill: true,
      });
      expect(resetSingle.presets.some((p) => p.id === customCreated.preset.id)).toBe(true);

      // Direct store verification via PostLibraryImportPresetsStore instance
      const directPresetsStore = new PostLibraryImportPresetsStore(db);
      const directList = directPresetsStore.listPresets(scope, dir.id);
      expect(directList.length).toBe(4);
    } finally {
      cleanup();
    }
  });

  it('serves GET /library/dock-summary cleanly in idle state without optional services and in active backfill state', async () => {
    const { tmpDir, db, cleanup } = openTempSqlite();
    try {
      const store = new PostLibraryStore(db);
      const email = 'dock-m3b@example.com';
      const scope = computeAccountScopeHash(email);
      const dir = store.upsertDirectory({
        accountScope: scope,
        name: '进度条测试目录',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_DOCK/edit#gid=0',
        spreadsheetId: 'MASTER_DOCK',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: LibraryColumnMappingSchema.parse({}),
      });

      // 1) Idle state with ALL optional stores/services & host.services omitted
      const idleHarness = createRoutesHarness({
        db,
        tmpDir,
        email,
        store,
        omitServicesFacade: true,
      });
      const idleSummary = await idleHarness.invoke<{
        ok: boolean;
        running: boolean;
        activeKind: string;
        activeStages: readonly string[];
        activeTaskLabel: string | null;
        crawl: { pagesDone: number; pagesTotal: number; postsCaptured: number };
        ocr: { done: number; total: number };
        audio: { done: number; total: number };
        translation: { done: number; total: number };
        write: { done: number; total: number; chunksDone: number; chunksTotal: number };
        carriers: { googleLens: number; colab: number; notebooklm: number; aiStudio: number };
      }>('GET', '/library/dock-summary', { query: { directoryId: dir.id } });

      expect(idleSummary).toMatchObject({
        ok: true,
        running: false,
        activeKind: 'idle',
        activeStages: [],
        activeTaskLabel: null,
        crawl: { pagesDone: 0, pagesTotal: 0, postsCaptured: 0 },
        ocr: { done: 0, total: 0 },
        audio: { done: 0, total: 0 },
        translation: { done: 0, total: 0 },
        write: { done: 0, total: 0, chunksDone: 0, chunksTotal: 0 },
        carriers: { googleLens: 0, colab: 0, notebooklm: 0, aiStudio: 0 },
      });

      // 2) Active targeted_backfill batch + online carriers + cooldown countdown
      const fixedNowMs = 1_766_000_000_000;
      const writeStore = new PostLibraryWriteStore(db);
      const baseTelemetry = createInitialWriteTelemetry(true, fixedNowMs - 5_000);
      const activeTelemetry = {
        ...baseTelemetry,
        plannedUpdateCells: 6,
        confirmedRows: 2,
        confirmedChunks: 1,
        totalChunks: 3,
        waitingReason: '等待 Colab / NotebookLM 转写',
        waitingSinceMs: fixedNowMs - 2_000,
        nextRetryAtMs: fixedNowMs + 11_200,
        enrich: {
          ...baseTelemetry.enrich,
          ocrDone: 3,
          ocrTotal: 5,
          audioDone: 1,
          audioTotal: 4,
          translateDone: 2,
          translateTotal: 6,
          waitingService: 'colab' as const,
          waitingSinceMs: fixedNowMs - 2_000,
        },
        stages: baseTelemetry.stages.map((s) =>
          s.stage === 'enrich' ? { ...s, status: 'running' as const } : s,
        ),
      };
      const createdBatch = writeStore.createBatch({
        accountScope: scope,
        directoryId: dir.id,
        pageId: 'pg_dock_1',
        pageName: '仰光焦点',
        platform: 'facebook',
        mode: 'targeted_backfill',
        status: 'running',
        currentStage: 'enrich',
        target: {
          directoryId: dir.id,
          directoryName: '进度条测试目录',
          masterSpreadsheetId: 'MASTER_DOCK',
          masterSheetGid: 0,
          masterSheetName: '目录',
          masterRowNumber: 2,
          pageId: 'pg_dock_1',
          pageName: '仰光焦点',
          platform: 'facebook',
          subSpreadsheetId: 'SUB_DOCK_1',
          subSheetGid: 0,
          subSheetTitle: '贴文库',
          headerSignature: 'hdr_dock_1',
          matchedColumns: ['postId', 'contentTextTranslated'],
        },
        bindingGuardJson: '{}',
        filterScope: {
          recentDays: 7,
          maxCount: 30,
          minLikes: 0,
          onlyReels: false,
          duplicatePolicy: 'skip',
          isPartialScope: false,
        },
        preview: null,
        telemetry: activeTelemetry,
        nowMs: fixedNowMs - 5_000,
      });

      const activeHarness = createRoutesHarness({
        db,
        tmpDir,
        email,
        store,
        writeStore,
        nowProvider: () => fixedNowMs,
        readyProfilesByService: {
          'google-lens': ['p-1', 'p-2'],
          colab: ['p-1'],
          notebooklm: ['p-2'],
          'ai-studio': ['p-1', 'p-2', 'p-3'],
        },
      });
      const activeSummary = await activeHarness.invoke<{
        ok: boolean;
        running: boolean;
        activeKind: string;
        activeStages: readonly string[];
        activeTaskLabel: string | null;
        activeBackfillBatchId: string | null;
        ocr: { done: number; total: number };
        audio: { done: number; total: number };
        translation: { done: number; total: number };
        write: { done: number; total: number; chunksDone: number; chunksTotal: number };
        waitingReason: string | null;
        waitingService: string | null;
        cooldownRemainingSec: number | null;
        carriers: { googleLens: number; colab: number; notebooklm: number; aiStudio: number };
        updatedAtMs: number;
      }>('GET', '/library/dock-summary', { query: { directoryId: dir.id } });

      expect(activeSummary).toMatchObject({
        ok: true,
        running: true,
        activeKind: 'backfill',
        activeTaskLabel: '仰光焦点 补齐',
        activeBackfillBatchId: createdBatch.id,
        ocr: { done: 3, total: 5 },
        audio: { done: 1, total: 4 },
        translation: { done: 2, total: 6 },
        write: { done: 2, total: 6, chunksDone: 1, chunksTotal: 3 },
        waitingReason: '等待 Colab / NotebookLM 转写',
        waitingService: 'colab',
        cooldownRemainingSec: 12,
        carriers: { googleLens: 2, colab: 1, notebooklm: 1, aiStudio: 3 },
        updatedAtMs: fixedNowMs,
      });
      expect(activeSummary.activeStages).toEqual(
        expect.arrayContaining(['ocr', 'audio', 'translate']),
      );
    } finally {
      cleanup();
    }
  });
});
