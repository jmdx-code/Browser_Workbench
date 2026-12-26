import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import { executeLibraryPostsQuery } from '../plugins/post-exporter/server/library-query-engine.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { LibraryColumnMappingSchema } from '../plugins/post-exporter/server/library-types.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import {
  ExportEnrichOptionsSchema,
  type ExportJobRecord,
} from '../plugins/post-exporter/server/types.js';
import type {
  PluginHostSdk,
  PluginHttpHandler,
  PluginSqliteDatabase,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';

function createTempSqlite(): {
  readonly dir: string;
  readonly db: PluginSqliteDatabase;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-pe-v3-backend-'));
  const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
  raw.exec('PRAGMA journal_mode = WAL;');
  const db: PluginSqliteDatabase = {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => {
          const info = stmt.run(...(params as Array<string | number | null | Uint8Array>));
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
        },
        get: (...params) =>
          stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
            Record<string, unknown> | undefined,
        all: (...params) =>
          stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
            Record<string, unknown>
          >,
      };
    },
    close: () => raw.close(),
  };
  return {
    dir,
    db,
    cleanup: () => {
      try {
        raw.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createRoutesHarness(dataDir: string, db: PluginSqliteDatabase) {
  const routes = new Map<string, PluginHttpHandler>();
  const emittedEvents: string[] = [];
  let authorized = true;
  let authorizedEmail: string | null = 'qa-v3@example.com';
  let sheetsApiCallCount = 0;

  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.6.0',
    dataDir,
    signal: new AbortController().signal,
    log: () => {},
    storage: { openSqlite: () => db },
    events: {
      emit: (reason?: string) => {
        emittedEvents.push(reason ?? 'updated');
      },
    },
    http: {
      registerRoute: (method, subPath, handler) => {
        routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      },
    },
    capabilities: { register: () => {}, invoke: async () => ({}), list: () => [] },
    execution: { setParticipant: () => {} },
    profiles: { list: async () => [] },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async () => [],
      reportStatus: () => {},
      toggle: async ({ profileId, serviceId }) => ({
        profileId,
        serviceId,
        enabled: true,
        status: 'ready',
        updatedAtMs: Date.now(),
      }),
      recheck: async ({ profileId, serviceId }) => ({
        profileId,
        serviceId,
        enabled: true,
        status: 'ready',
        updatedAtMs: Date.now(),
      }),
    },
    workboard: {
      getBrowserConcurrency: () => 2,
      createPool: () => ({
        enqueue: () => 0,
        claimNext: () => undefined,
        requeue: () => {},
        remaining: () => 0,
        totalAdded: () => 0,
      }),
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async () => ({ reservedIds: [], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async (_c, work) => ({
        ok: true,
        value: await work({
          carrierId: _c,
          signal: new AbortController().signal,
          permitHeld: true,
        }),
      }),
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      withSession: async () => {
        throw Error('unused');
      },
    },
    googleSheets: {
      status: async () => ({
        authorized,
        authorizedEmail: authorized ? authorizedEmail : null,
        lastError: authorized ? null : '未授权',
      }),
      parseSpreadsheetId: (raw) => {
        const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async () => {
        sheetsApiCallCount += 1;
        return { spreadsheetId: 's1', title: 'Sheet', sheets: [] };
      },
      readSheetValues: async () => {
        sheetsApiCallCount += 1;
        return { formulaRows: [], formattedRows: [] };
      },
      readRanges: async () => {
        sheetsApiCallCount += 1;
        return [];
      },
      ensureSheetTab: async () => {
        sheetsApiCallCount += 1;
        return { sheetId: 0, created: false };
      },
      appendRows: async () => {
        sheetsApiCallCount += 1;
      },
      batchUpdateCells: async () => {
        sheetsApiCallCount += 1;
      },
    },
    imageHost: { uploadDataUrlOrUrl: async () => null },
  };

  const libraryStore = new PostLibraryStore(db, { dataDir });
  const legacyStore = new PostExporterStore(db);
  const metrics = new LibraryRequestMetricsTracker();
  const syncService = new PostLibrarySyncService(host, libraryStore, metrics);
  const thumbProxy = new LibraryThumbProxy(dataDir, metrics);

  registerLibraryRoutes({
    host,
    libraryStore,
    syncService,
    thumbProxy,
    metrics,
    legacyStore,
    isLegacyRunning: () => false,
  });

  const callRoute = async <T = unknown>(
    method: 'GET' | 'POST',
    subPath: string,
    opts?: { readonly query?: Record<string, string>; readonly body?: unknown },
  ): Promise<T> => {
    const handler = routes.get(`${method} ${subPath}`);
    if (!handler) throw Error(`Missing route ${method} ${subPath}`);
    return (await handler({
      method,
      path: subPath,
      query: opts?.query ?? {},
      body: opts?.body,
    })) as T;
  };

  return {
    host,
    libraryStore,
    legacyStore,
    emittedEvents,
    callRoute,
    getSheetsApiCallCount: () => sheetsApiCallCount,
    resetSheetsApiCallCount: () => {
      sheetsApiCallCount = 0;
    },
    setAuth: (nextAuth: boolean, email = 'qa-v3@example.com') => {
      authorized = nextAuth;
      authorizedEmail = nextAuth ? email : null;
    },
    accountScope: computeAccountScopeHash('qa-v3@example.com'),
  };
}

function makeUnifiedPost(overrides?: Partial<UnifiedPostRecord>): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: `p_${Math.random().toString(36).slice(2, 9)}`,
    postUrl: 'https://www.facebook.com/page/posts/1',
    publishedAtIso: '2026-12-20T09:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-20T09:00:00.000Z'),
    imageUrls: ['https://img.example.com/a.jpg'],
    hostedImageUrl: null,
    likesCount: 120,
    commentsCount: 12,
    sharesCount: 4,
    viewsCount: null,
    contentText: 'Original text',
    contentTextTranslated: '中文译文',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'auth_1',
    authorName: 'Page Alpha',
    sourceType: 'single',
    sourceUrl: 'https://www.facebook.com/page_alpha',
    rawPacketSource: 'test',
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

function makeSubPost(overrides?: Partial<UpsertSubSheetPostInput>): UpsertSubSheetPostInput {
  return {
    sheetRowNumber: 2,
    platform: 'facebook',
    postId: '10001',
    canonicalPostKey: 'pid:facebook:10001',
    postUrl: 'https://www.facebook.com/p/posts/10001',
    publishedAtText: '2026-12-20',
    publishedAtEpochMs: Date.parse('2026-12-20T08:00:00.000Z'),
    imageUrl: 'https://img.example.com/sub1.jpg',
    likesCount: 80,
    commentsCount: 5,
    sharesCount: 2,
    viewsCount: null,
    contentText: 'Burmese source text',
    contentTextZh: '中文正文',
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'pg1',
    topicCategory: '',
    reviewNotes: '',
    audioState: 'not_applicable',
    hasZhCopy: true,
    rowFingerprint: 'fp_10001',
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('V3 Backend: Multi-Library, Read-State, Instant Crawl & Global Collections', () => {
  it('1. additive migration on legacy schema sets library_kind default directory and creates library_post_read_state', () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);

    // Seed pre-V3 tables WITHOUT library_kind or library_post_read_state
    tmp.db.exec(`
      CREATE TABLE library_directories (
        id TEXT PRIMARY KEY,
        account_scope TEXT NOT NULL,
        name TEXT NOT NULL,
        spreadsheet_url TEXT NOT NULL,
        spreadsheet_id TEXT NOT NULL,
        sheet_gid INTEGER,
        sheet_name TEXT NOT NULL,
        column_mapping_json TEXT NOT NULL,
        last_synced_at_ms INTEGER,
        last_sync_error TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE library_pages (
        id TEXT PRIMARY KEY,
        account_scope TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        sheet_row_number INTEGER NOT NULL,
        platform TEXT NOT NULL,
        page_name TEXT NOT NULL DEFAULT '',
        page_name_zh TEXT NOT NULL DEFAULT '',
        page_url TEXT NOT NULL DEFAULT '',
        canonical_page_key TEXT NOT NULL DEFAULT '',
        avatar_url TEXT NOT NULL DEFAULT '',
        followers_raw TEXT NOT NULL DEFAULT '',
        followers_count INTEGER,
        faction TEXT NOT NULL DEFAULT '',
        page_type TEXT NOT NULL DEFAULT '',
        sub_sheet_url TEXT NOT NULL DEFAULT '',
        sub_sheet_spreadsheet_id TEXT NOT NULL DEFAULT '',
        sub_sheet_gid INTEGER,
        sub_sheet_title TEXT NOT NULL DEFAULT '',
        sub_binding_signature TEXT NOT NULL DEFAULT '',
        rating TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        collector TEXT NOT NULL DEFAULT '',
        master_last_export_date TEXT NOT NULL DEFAULT '',
        master_post_count INTEGER,
        master_post_count_raw TEXT NOT NULL DEFAULT '',
        review_notes TEXT NOT NULL DEFAULT '',
        last_sheet_synced_at_ms INTEGER,
        last_crawl_succeeded_at_ms INTEGER,
        sub_last_synced_at_ms INTEGER,
        sub_last_sync_error TEXT,
        sub_indexed_state TEXT NOT NULL DEFAULT 'unlinked',
        cached_post_count INTEGER NOT NULL DEFAULT 0,
        cached_unique_post_count INTEGER NOT NULL DEFAULT 0,
        duplicate_row_count INTEGER NOT NULL DEFAULT 0,
        latest_post_published_at_iso TEXT,
        latest_post_published_at_ms INTEGER,
        missing_audio_count INTEGER NOT NULL DEFAULT 0,
        missing_zh_count INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE library_posts (
        id TEXT PRIMARY KEY,
        account_scope TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        sub_spreadsheet_id TEXT NOT NULL,
        sub_sheet_gid INTEGER,
        sub_sheet_title TEXT NOT NULL,
        sheet_row_number INTEGER NOT NULL,
        platform TEXT NOT NULL,
        post_id TEXT NOT NULL DEFAULT '',
        canonical_post_key TEXT NOT NULL DEFAULT '',
        post_url TEXT NOT NULL DEFAULT '',
        published_at_text TEXT NOT NULL DEFAULT '',
        published_at_epoch_ms INTEGER,
        image_url TEXT NOT NULL DEFAULT '',
        likes_count INTEGER,
        comments_count INTEGER,
        shares_count INTEGER,
        views_count INTEGER,
        content_text TEXT NOT NULL DEFAULT '',
        content_text_zh TEXT NOT NULL DEFAULT '',
        ocr_text TEXT NOT NULL DEFAULT '',
        ocr_text_zh TEXT NOT NULL DEFAULT '',
        audio_text TEXT NOT NULL DEFAULT '',
        audio_text_zh TEXT NOT NULL DEFAULT '',
        post_type TEXT NOT NULL DEFAULT '',
        origin_type TEXT NOT NULL DEFAULT '',
        edited_status TEXT NOT NULL DEFAULT '',
        author_id TEXT NOT NULL DEFAULT '',
        topic_category TEXT NOT NULL DEFAULT '',
        review_notes TEXT NOT NULL DEFAULT '',
        audio_state TEXT NOT NULL DEFAULT 'unknown',
        has_zh_copy INTEGER NOT NULL DEFAULT 0,
        is_duplicate_row INTEGER NOT NULL DEFAULT 0,
        duplicate_group_size INTEGER NOT NULL DEFAULT 1,
        row_fingerprint TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE library_bookmarks (
        account_scope TEXT NOT NULL,
        directory_id TEXT NOT NULL,
        post_row_id TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (account_scope, post_row_id)
      );
    `);

    const scope = computeAccountScopeHash('legacy@example.com');
    const now = Date.now();
    tmp.db
      .prepare(
        `INSERT INTO library_directories (
          id, account_scope, name, spreadsheet_url, spreadsheet_id, sheet_gid, sheet_name,
          column_mapping_json, is_active, created_at_ms, updated_at_ms
        ) VALUES ('dir_legacy_1', ?, 'Legacy Master', 'https://docs.google.com/spreadsheets/d/s_leg/edit', 's_leg', 0, '目录', '{}', 1, ?, ?)`,
      )
      .run(scope, now, now);

    const store = new PostLibraryStore(tmp.db, { dataDir: tmp.dir });
    const dirs = store.listDirectories(scope);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]?.id).toBe('dir_legacy_1');
    expect(dirs[0]?.libraryKind).toBe('directory');

    const tbl = tmp.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_post_read_state'",
      )
      .get();
    expect(tbl?.name).toBe('library_post_read_state');
  });

  it('2. POST /library/directories/create-post-library creates standalone post_list library without Sheet URL or Sheets API calls', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const { callRoute, getSheetsApiCallCount, emittedEvents } = createRoutesHarness(
      tmp.dir,
      tmp.db,
    );

    const res = await callRoute<{
      ok: boolean;
      directory: { id: string; name: string; libraryKind: string; spreadsheetId: string };
      directories: Array<{ id: string }>;
    }>('POST', '/library/directories/create-post-library', {
      body: { name: '爆款灵感贴文库', setActive: true },
    });

    expect(res.ok).toBe(true);
    expect(res.directory.name).toBe('爆款灵感贴文库');
    expect(res.directory.libraryKind).toBe('post_list');
    expect(res.directory.spreadsheetId).toBe('');
    expect(res.directories.some((d) => d.id === res.directory.id)).toBe(true);
    expect(getSheetsApiCallCount()).toBe(0);
    expect(emittedEvents).toContain('post-exporter-library-updated');
  });

  it('3 & 4. GET /library/posts?directoryId=all supports libraryIds, readState, unreadCount, unread_first, deterministic randomSeed, and mark-read emits event with 0 Sheets calls', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const {
      libraryStore,
      accountScope,
      callRoute,
      getSheetsApiCallCount,
      resetSheetsApiCallCount,
      emittedEvents,
    } = createRoutesHarness(tmp.dir, tmp.db);

    // Library 1: directory
    const dir1 = libraryStore.upsertDirectory({
      accountScope,
      name: '主目录库',
      libraryKind: 'directory',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_1/edit#gid=0',
      spreadsheetId: 'sheet_1',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });
    libraryStore.replaceDirectoryPages({
      accountScope,
      directoryId: dir1.id,
      spreadsheetId: 'sheet_1',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 2,
          platform: 'facebook',
          pageName: 'Page One',
          pageNameZh: '专页一',
          pageUrl: 'https://www.facebook.com/page1',
          canonicalPageKey: 'facebook:page1',
          avatarUrl: '',
          followersRaw: '10k',
          followersCount: 10_000,
          faction: '',
          pageType: '',
          subSheetUrl: 'https://docs.google.com/spreadsheets/d/sub_1/edit#gid=0',
          subSheetSpreadsheetId: 'sub_1',
          subSheetGid: 0,
          subSheetTitle: '贴文库',
          subBindingSignature: 'sub_1:0',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '',
          masterPostCount: 4,
          masterPostCountRaw: '4',
          reviewNotes: '',
        },
      ],
    });
    const page1 = libraryStore.listPages({ accountScope, directoryId: dir1.id })[0];
    expect(page1).toBeDefined();
    if (!page1) return;
    libraryStore.replacePagePosts({
      guard: {
        pageId: page1.id,
        accountScope,
        directoryId: dir1.id,
        subSheetSpreadsheetId: 'sub_1',
        subSheetGid: 0,
        subBindingSignature: page1.subBindingSignature,
        bindingGeneration: page1.bindingGeneration,
      },
      subSpreadsheetId: 'sub_1',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      syncedAtMs: Date.now(),
      posts: [
        makeSubPost({
          sheetRowNumber: 2,
          postId: 'd1_1',
          canonicalPostKey: 'pid:facebook:d1_1',
          likesCount: 500,
          contentTextZh: '目录贴1',
        }),
        makeSubPost({
          sheetRowNumber: 3,
          postId: 'd1_2',
          canonicalPostKey: 'pid:facebook:d1_2',
          likesCount: 200,
          contentTextZh: '目录贴2',
        }),
        makeSubPost({
          sheetRowNumber: 4,
          postId: 'd1_3',
          canonicalPostKey: 'pid:facebook:d1_3',
          likesCount: 100,
          contentTextZh: '目录贴3',
        }),
        makeSubPost({
          sheetRowNumber: 5,
          postId: 'd1_4',
          canonicalPostKey: 'pid:facebook:d1_4',
          likesCount: 50,
          contentTextZh: '目录贴4',
        }),
      ],
    });

    // Library 2: standalone post_list
    const postlib2 = libraryStore.createPostLibrary({
      accountScope,
      name: '即时灵感库',
      kind: 'post_list',
      setActive: false,
    });
    const saveRes = await callRoute<{ ok: boolean; savedCount: number }>(
      'POST',
      '/library/instant-crawl/save-to-library',
      {
        body: {
          targetDirectoryId: postlib2.id,
          posts: [
            makeUnifiedPost({ postId: 'pl_1', likesCount: 900, contentTextTranslated: '灵感贴1' }),
            makeUnifiedPost({ postId: 'pl_2', likesCount: 800, contentTextTranslated: '灵感贴2' }),
            makeUnifiedPost({ postId: 'pl_3', likesCount: 700, contentTextTranslated: '灵感贴3' }),
            makeUnifiedPost({ postId: 'pl_4', likesCount: 600, contentTextTranslated: '灵感贴4' }),
          ],
        },
      },
    );
    expect(saveRes.ok).toBe(true);
    expect(saveRes.savedCount).toBe(4);

    resetSheetsApiCallCount();

    // Unified cross-library query
    const allRes = await callRoute<{
      total: number;
      unreadCount: number;
      posts: Array<{
        id: string;
        postId: string;
        directoryId: string;
        directoryKind?: string;
        isRead?: boolean;
      }>;
    }>('GET', '/library/posts', {
      query: { directoryId: 'all', limit: '60' },
    });
    expect(allRes.total).toBe(8);
    expect(allRes.unreadCount).toBe(8);
    expect(new Set(allRes.posts.map((p) => p.directoryId))).toEqual(
      new Set([dir1.id, postlib2.id]),
    );

    // libraryIds filtering
    const onlyPostlib = await callRoute<{
      total: number;
      posts: Array<{ directoryId: string }>;
    }>('GET', '/library/posts', {
      query: { directoryId: 'all', libraryIds: postlib2.id },
    });
    expect(onlyPostlib.total).toBe(4);
    expect(onlyPostlib.posts.every((p) => p.directoryId === postlib2.id)).toBe(true);

    // Mark 2 posts read -> 0 Sheets calls & emits 'post-exporter-updated'
    const toMarkRead = [allRes.posts[0]?.id ?? '', allRes.posts[4]?.id ?? ''];
    const eventsBefore = emittedEvents.length;
    const markRes = await callRoute<{ ok: boolean; updatedCount: number }>(
      'POST',
      '/library/posts/mark-read',
      {
        body: { postIds: toMarkRead, read: true },
      },
    );
    expect(markRes.ok).toBe(true);
    expect(markRes.updatedCount).toBe(2);
    expect(getSheetsApiCallCount()).toBe(0);
    expect(emittedEvents.slice(eventsBefore)).toContain('post-exporter-updated');

    // readState filters & unreadCount
    const unreadRes = await callRoute<{
      total: number;
      unreadCount: number;
      posts: Array<{ id: string; isRead?: boolean }>;
    }>('GET', '/library/posts', {
      query: { directoryId: 'all', readState: 'unread' },
    });
    expect(unreadRes.total).toBe(6);
    expect(unreadRes.unreadCount).toBe(6);
    expect(unreadRes.posts.every((p) => p.isRead !== true)).toBe(true);

    const readRes = await callRoute<{
      total: number;
      unreadCount: number;
      posts: Array<{ id: string; isRead?: boolean }>;
    }>('GET', '/library/posts', {
      query: { directoryId: 'all', readState: 'read' },
    });
    expect(readRes.total).toBe(2);
    expect(readRes.unreadCount).toBe(6);
    expect(readRes.posts.every((p) => p.isRead === true)).toBe(true);

    // sort=unread_first places all 6 unread strictly before 2 read posts
    const unreadFirstRes = await callRoute<{
      posts: Array<{ id: string; isRead?: boolean }>;
    }>('GET', '/library/posts', {
      query: { directoryId: 'all', sort: 'unread_first' },
    });
    expect(unreadFirstRes.posts.slice(0, 6).every((p) => p.isRead !== true)).toBe(true);
    expect(unreadFirstRes.posts.slice(6).every((p) => p.isRead === true)).toBe(true);

    // Deterministic seeded random sort
    const randA1 = await callRoute<{ posts: Array<{ id: string }> }>('GET', '/library/posts', {
      query: { directoryId: 'all', sort: 'random', randomSeed: 'seed-alpha' },
    });
    const randA2 = await callRoute<{ posts: Array<{ id: string }> }>('GET', '/library/posts', {
      query: { directoryId: 'all', sort: 'random', randomSeed: 'seed-alpha' },
    });
    const randB = await callRoute<{ posts: Array<{ id: string }> }>('GET', '/library/posts', {
      query: { directoryId: 'all', sort: 'random', randomSeed: 'seed-beta' },
    });
    expect(randA1.posts.map((p) => p.id)).toEqual(randA2.posts.map((p) => p.id));
    expect(randA1.posts.map((p) => p.id)).not.toEqual(randB.posts.map((p) => p.id));
    expect(getSheetsApiCallCount()).toBe(0);
  });

  it('5. GET /library/instant-crawl/posts works without Google Sheets auth and save-to-library writes with 0 Sheets calls', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const {
      libraryStore,
      legacyStore,
      accountScope,
      callRoute,
      setAuth,
      getSheetsApiCallCount,
      resetSheetsApiCallCount,
    } = createRoutesHarness(tmp.dir, tmp.db);

    const makeSeedJob = (
      id: string,
      taskKind: 'quick-export' | 'directory-batch',
    ): ExportJobRecord => ({
      id,
      platform: 'facebook',
      mode: 'single',
      urls: ['https://www.facebook.com/posts/1'],
      dateFrom: null,
      dateTo: null,
      maxCount: 10,
      minLikes: 0,
      taskKind,
      profileIds: [],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
      sheets: null,
      status: 'completed',
      totalTargets: 1,
      completedTargets: 1,
      extractedPosts: 1,
      enrichedPosts: 0,
      warningCount: 0,
      lastError: null,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      finishedAtMs: Date.now(),
    });

    legacyStore.createJob(makeSeedJob('job_quick_1', 'quick-export'), []);
    legacyStore.createJob(makeSeedJob('job_dir_ignored', 'directory-batch'), []);
    legacyStore.upsertPost(
      makeUnifiedPost({ postId: 'ic_keep_1', contentTextTranslated: '即时采集贴1' }),
      'job_quick_1',
    );
    legacyStore.upsertPost(
      makeUnifiedPost({ postId: 'ic_keep_2', contentTextTranslated: '即时采集贴2' }),
      'job_quick_1',
    );
    legacyStore.upsertPost(
      makeUnifiedPost({ postId: 'dir_skip_1', contentTextTranslated: '目录任务贴' }),
      'job_dir_ignored',
    );

    // Revoke Google Sheets auth: GET /library/instant-crawl/posts MUST still succeed!
    setAuth(false);
    const instantRes = await callRoute<{
      ok: boolean;
      jobs: Array<{ id: string }>;
      posts: Array<{ postId: string }>;
      totalCount: number;
    }>('GET', '/library/instant-crawl/posts', {});
    expect(instantRes.ok).toBe(true);
    expect(instantRes.jobs.map((j) => j.id)).toEqual(['job_quick_1']);
    expect(instantRes.posts.map((p) => p.postId).sort()).toEqual(['ic_keep_1', 'ic_keep_2']);

    // Authorize for library scope, create postlib, save selected key -> 0 Sheets calls
    setAuth(true);
    const targetLib = libraryStore.createPostLibrary({
      accountScope,
      name: '即时入库目标',
      kind: 'post_list',
    });
    resetSheetsApiCallCount();

    const saveRes = await callRoute<{ ok: boolean; savedCount: number; directoryId: string }>(
      'POST',
      '/library/instant-crawl/save-to-library',
      {
        body: {
          targetDirectoryId: targetLib.id,
          jobId: 'job_quick_1',
          postKeys: ['facebook:ic_keep_1'],
        },
      },
    );
    expect(saveRes.ok).toBe(true);
    expect(saveRes.savedCount).toBe(1);
    expect(saveRes.directoryId).toBe(targetLib.id);
    expect(getSheetsApiCallCount()).toBe(0);

    const savedQuery = await callRoute<{ total: number; posts: Array<{ postId: string }> }>(
      'GET',
      '/library/posts',
      { query: { directoryId: targetLib.id } },
    );
    expect(savedQuery.total).toBe(1);
    expect(savedQuery.posts[0]?.postId).toBe('ic_keep_1');
  });

  it('6. Global 我的收藏 (directoryId=all) returns Pinterest <=3 distinct coverImages per folder and preserves per-directory isolation', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const { libraryStore, accountScope, callRoute } = createRoutesHarness(tmp.dir, tmp.db);

    const dirA = libraryStore.upsertDirectory({
      accountScope,
      name: '目录A',
      libraryKind: 'directory',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sa/edit#gid=0',
      spreadsheetId: 'sa',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });
    libraryStore.replaceDirectoryPages({
      accountScope,
      directoryId: dirA.id,
      spreadsheetId: 'sa',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 2,
          platform: 'facebook',
          pageName: 'Page A',
          pageNameZh: '专页A',
          pageUrl: 'https://www.facebook.com/pagea',
          canonicalPageKey: 'facebook:pagea',
          avatarUrl: '',
          followersRaw: '',
          followersCount: null,
          faction: '',
          pageType: '',
          subSheetUrl: 'https://docs.google.com/spreadsheets/d/sub_a/edit#gid=0',
          subSheetSpreadsheetId: 'sub_a',
          subSheetGid: 0,
          subSheetTitle: '贴文库',
          subBindingSignature: 'sub_a:0',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '',
          masterPostCount: 5,
          masterPostCountRaw: '5',
          reviewNotes: '',
        },
      ],
    });
    const pageA = libraryStore.listPages({ accountScope, directoryId: dirA.id })[0];
    expect(pageA).toBeDefined();
    if (!pageA) return;
    libraryStore.replacePagePosts({
      guard: {
        pageId: pageA.id,
        accountScope,
        directoryId: dirA.id,
        subSheetSpreadsheetId: 'sub_a',
        subSheetGid: 0,
        subBindingSignature: pageA.subBindingSignature,
        bindingGeneration: pageA.bindingGeneration,
      },
      subSpreadsheetId: 'sub_a',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      syncedAtMs: Date.now(),
      posts: [
        makeSubPost({
          sheetRowNumber: 2,
          postId: 'a1',
          canonicalPostKey: 'pid:facebook:a1',
          imageUrl: 'https://img.example.com/dup.jpg',
        }),
        makeSubPost({
          sheetRowNumber: 3,
          postId: 'a2',
          canonicalPostKey: 'pid:facebook:a2',
          imageUrl: 'https://img.example.com/dup.jpg',
        }),
        makeSubPost({
          sheetRowNumber: 4,
          postId: 'a3',
          canonicalPostKey: 'pid:facebook:a3',
          imageUrl: 'https://img.example.com/u2.jpg',
        }),
        makeSubPost({
          sheetRowNumber: 5,
          postId: 'a4',
          canonicalPostKey: 'pid:facebook:a4',
          imageUrl: 'https://img.example.com/u3.jpg',
        }),
        makeSubPost({
          sheetRowNumber: 6,
          postId: 'a5',
          canonicalPostKey: 'pid:facebook:a5',
          imageUrl: 'https://img.example.com/u4.jpg',
        }),
      ],
    });
    const postsA = libraryStore.queryPosts({ accountScope, directoryId: dirA.id, limit: 10 }).posts;

    const dirB = libraryStore.createPostLibrary({
      accountScope,
      name: '贴文库B',
      kind: 'post_list',
      setActive: false,
    });
    await callRoute('POST', '/library/instant-crawl/save-to-library', {
      body: {
        targetDirectoryId: dirB.id,
        posts: [
          makeUnifiedPost({
            postId: 'b1',
            imageUrls: ['https://img.example.com/b1.jpg'],
            contentTextTranslated: 'B库贴文',
          }),
        ],
      },
    });
    const postsB = libraryStore.queryPosts({ accountScope, directoryId: dirB.id, limit: 10 }).posts;
    const postB1 = postsB[0];
    expect(postB1).toBeDefined();
    if (!postB1) return;

    // Bookmark via directoryId='all' on postB1 & postsA[0..4]
    const savedItemIds: string[] = [];
    for (const p of postsA) {
      const r = await callRoute<{ ok: boolean; item?: { id: string } }>(
        'POST',
        '/library/collections/post',
        { body: { directoryId: 'all', sourceRecordId: p.id, bookmarked: true } },
      );
      expect(r.ok).toBe(true);
      if (r.item?.id) savedItemIds.push(r.item.id);
    }
    const rB = await callRoute<{ ok: boolean; item?: { id: string; directoryId: string } }>(
      'POST',
      '/library/collections/post',
      { body: { directoryId: 'all', sourceRecordId: postB1.id, bookmarked: true } },
    );
    expect(rB.ok).toBe(true);
    expect(rB.item?.directoryId).toBe(dirB.id);

    // Create global board with directoryId='all' and directory-scoped board in dirA
    const globalFolderRes = await callRoute<{
      ok: boolean;
      folder: { id: string; directoryId: string };
    }>('POST', '/library/collections/folders/create', {
      body: { directoryId: 'all', name: '跨库灵感板' },
    });
    expect(globalFolderRes.ok).toBe(true);
    expect(globalFolderRes.folder.directoryId).toBe('all');

    const dirAFolderRes = await callRoute<{
      ok: boolean;
      folder: { id: string; directoryId: string };
    }>('POST', '/library/collections/folders/create', {
      body: { directoryId: dirA.id, name: '目录A专属板' },
    });
    expect(dirAFolderRes.ok).toBe(true);

    for (const itemId of savedItemIds) {
      await callRoute('POST', '/library/collections/folders/membership', {
        body: {
          directoryId: 'all',
          folderId: globalFolderRes.folder.id,
          itemId,
          member: true,
        },
      });
    }

    // Global folders view sees both folders and <=3 distinct coverImages on global board
    const globalFoldersRes = await callRoute<{
      ok: boolean;
      counts: { post: number };
      folders: Array<{ id: string; coverImages?: readonly string[] }>;
    }>('GET', '/library/collections/folders', {
      query: { directoryId: 'all', itemType: 'all' },
    });
    expect(globalFoldersRes.ok).toBe(true);
    expect(globalFoldersRes.counts.post).toBe(6);
    const board = globalFoldersRes.folders.find((f) => f.id === globalFolderRes.folder.id);
    expect(board?.coverImages).toBeDefined();
    expect(board?.coverImages?.length).toBe(3);
    expect(new Set(board?.coverImages).size).toBe(3);

    // Global items query returns items from both dirA and dirB
    const globalItemsRes = await callRoute<{
      ok: boolean;
      total: number;
      items: Array<{ directoryId: string }>;
    }>('GET', '/library/collections/items', {
      query: { directoryId: 'all', itemType: 'all' },
    });
    expect(globalItemsRes.total).toBe(6);
    expect(new Set(globalItemsRes.items.map((i) => i.directoryId))).toEqual(
      new Set([dirA.id, dirB.id]),
    );

    // Per-directory collection isolation preserved when querying dirA or dirB specifically
    const dirAItemsRes = await callRoute<{
      total: number;
      items: Array<{ directoryId: string }>;
    }>('GET', '/library/collections/items', {
      query: { directoryId: dirA.id, itemType: 'all' },
    });
    expect(dirAItemsRes.total).toBe(5);
    expect(dirAItemsRes.items.every((i) => i.directoryId === dirA.id)).toBe(true);

    const dirAFoldersRes = await callRoute<{
      folders: Array<{ id: string }>;
    }>('GET', '/library/collections/folders', {
      query: { directoryId: dirA.id, itemType: 'all' },
    });
    expect(dirAFoldersRes.folders.map((f) => f.id)).toEqual([dirAFolderRes.folder.id]);
  });

  it('7. libraryIds > 200 guard returns 400 INVALID_LIBRARY_IDS on HTTP routes, caps safely in executeLibraryPostsQuery, and whitespace libraryIds returns totalPageCount=0', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const { libraryStore, accountScope, callRoute } = createRoutesHarness(tmp.dir, tmp.db);

    const dir = libraryStore.upsertDirectory({
      accountScope,
      name: '边界测试库',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_v3_guard/edit',
      spreadsheetId: 'sheet_v3_guard',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });
    libraryStore.replaceDirectoryPages({
      accountScope,
      directoryId: dir.id,
      spreadsheetId: 'sheet_v3_guard',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 2,
          platform: 'facebook',
          pageName: 'Guard Page',
          pageNameZh: '守卫专页',
          pageUrl: 'https://www.facebook.com/guard_page',
          canonicalPageKey: 'facebook:guard_page',
          avatarUrl: '',
          followersRaw: '10k',
          followersCount: 10_000,
          faction: '',
          pageType: '',
          subSheetUrl: '',
          subSheetSpreadsheetId: '',
          subSheetGid: null,
          subSheetTitle: '',
          subBindingSignature: '',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '',
          masterPostCount: 0,
          masterPostCountRaw: '',
          reviewNotes: '',
        },
      ],
    });

    const over200Csv = Array.from({ length: 205 }, (_, i) => `dir_${i}`).join(',');
    const postsOverRes = await callRoute<{ status?: number; body?: { code?: string } }>(
      'GET',
      '/library/posts',
      {
        query: { directoryId: 'all', libraryIds: over200Csv },
      },
    );
    expect(postsOverRes.status).toBe(400);
    expect(postsOverRes.body?.code).toBe('INVALID_LIBRARY_IDS');

    const locateOverRes = await callRoute<{ status?: number; body?: { code?: string } }>(
      'GET',
      '/library/posts/locate',
      {
        query: { directoryId: 'all', postRowId: 'row_1', libraryIds: over200Csv },
      },
    );
    expect(locateOverRes.status).toBe(400);
    expect(locateOverRes.body?.code).toBe('INVALID_LIBRARY_IDS');

    // Direct query engine caps > 200 cleanly without hitting SQLite variable limit
    const over1000Ids = [dir.id, ...Array.from({ length: 1100 }, (_, i) => `extra_dir_${i}`)];
    const cappedRes = executeLibraryPostsQuery(tmp.db, {
      accountScope,
      directoryId: 'all',
      libraryIds: over1000Ids,
    });
    expect(cappedRes.totalPageCount).toBe(1);
    expect(cappedRes.total).toBe(0);

    // Empty / whitespace libraryIds returns totalPageCount = 0
    const whitespaceRes = await callRoute<{ total: number; totalPageCount: number }>(
      'GET',
      '/library/posts',
      {
        query: { directoryId: 'all', libraryIds: ' ,  , \t ' },
      },
    );
    expect(whitespaceRes.total).toBe(0);
    expect(whitespaceRes.totalPageCount).toBe(0);
  });

  it('8. POST /library/reader/session accepts unread_first and random sorts without INVALID_READING_SESSION 400', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const { libraryStore, accountScope, callRoute } = createRoutesHarness(tmp.dir, tmp.db);
    const dir = libraryStore.upsertDirectory({
      accountScope,
      name: '阅读现场库',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_reader_sort/edit',
      spreadsheetId: 'sheet_reader_sort',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });

    for (const [idx, sortMode] of (['unread_first', 'random'] as const).entries()) {
      const res = await callRoute<{
        ok?: boolean;
        status?: number;
        body?: { code?: string };
        session?: { query?: { sort?: string } };
      }>('POST', '/library/reader/session', {
        body: {
          directoryId: dir.id,
          scope: 'all',
          viewMode: 'gallery',
          query: {
            scope: 'all',
            sort: sortMode,
          },
          offset: 0,
          clientUpdatedAtMs: Date.now() + idx + 1,
        },
      });
      expect(res.status).toBeUndefined();
      expect(res.body?.code).toBeUndefined();
      expect(res.ok).toBe(true);
      expect(res.session?.query?.sort).toBe(sortMode);
    }
  });

  it('9. POST /library/directories/update edits name & spreadsheetUrl safely with validation and conflict checks', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const { libraryStore, accountScope, callRoute } = createRoutesHarness(tmp.dir, tmp.db);
    const dirA = libraryStore.upsertDirectory({
      accountScope,
      name: '旧目录名称',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_A/edit#gid=0',
      spreadsheetId: 'SHEET_A',
      sheetGid: 0,
      sheetName: '专页汇总',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });
    const dirB = libraryStore.createPostLibrary({
      accountScope,
      name: '自建灵感库',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_B/edit#gid=12',
      spreadsheetId: 'SHEET_B',
      sheetGid: 12,
      kind: 'post_list',
    });

    // Rename only preserves sheetName and reports linkChanged = false
    const renameRes = await callRoute<{
      ok: boolean;
      linkChanged: boolean;
      directory: {
        name: string;
        sheetName: string;
        spreadsheetId: string;
        sheetGid: number | null;
      };
    }>('POST', '/library/directories/update', {
      body: {
        directoryId: dirA.id,
        name: '宗派专页库',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_A/edit#gid=0',
      },
    });
    expect(renameRes.ok).toBe(true);
    expect(renameRes.linkChanged).toBe(false);
    expect(renameRes.directory.name).toBe('宗派专页库');
    expect(renameRes.directory.sheetName).toBe('专页汇总');

    // Empty URL rejected for directory library
    const emptyErr = await callRoute<{ status: number; body: { code: string } }>(
      'POST',
      '/library/directories/update',
      { body: { directoryId: dirA.id, name: '宗派专页库', spreadsheetUrl: '' } },
    );
    expect(emptyErr.status).toBe(400);
    expect(emptyErr.body.code).toBe('SPREADSHEET_URL_REQUIRED');

    // Duplicate target link rejected with 409 conflict
    const conflictErr = await callRoute<{ status: number; body: { code: string } }>(
      'POST',
      '/library/directories/update',
      {
        body: {
          directoryId: dirA.id,
          name: '宗派专页库',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_B/edit#gid=12',
        },
      },
    );
    expect(conflictErr.status).toBe(409);
    expect(conflictErr.body.code).toBe('DIRECTORY_LINK_CONFLICT');

    // Updating URL + gid on directory library updates binding & resets sheetName
    const rebindRes = await callRoute<{
      ok: boolean;
      linkChanged: boolean;
      directory: { spreadsheetId: string; sheetGid: number | null; sheetName: string };
    }>('POST', '/library/directories/update', {
      body: {
        directoryId: dirA.id,
        name: '宗派专页库新版',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_A2/edit#gid=88',
      },
    });
    expect(rebindRes.ok).toBe(true);
    expect(rebindRes.linkChanged).toBe(true);
    expect(rebindRes.directory.spreadsheetId).toBe('SHEET_A2');
    expect(rebindRes.directory.sheetGid).toBe(88);
    expect(rebindRes.directory.sheetName).toBe('');

    // post_list library allows clearing URL to pure local
    const clearPostLib = await callRoute<{
      ok: boolean;
      directory: { name: string; spreadsheetUrl: string; spreadsheetId: string };
    }>('POST', '/library/directories/update', {
      body: { directoryId: dirB.id, name: '纯本地高赞库', spreadsheetUrl: '' },
    });
    expect(clearPostLib.ok).toBe(true);
    expect(clearPostLib.directory.name).toBe('纯本地高赞库');
    expect(clearPostLib.directory.spreadsheetUrl).toBe('');
    expect(clearPostLib.directory.spreadsheetId).toBe('');
  });
});
