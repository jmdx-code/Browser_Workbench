import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
  parseHumanCount,
  parsePublishedAtEpochMs,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import {
  buildReadOnlyBackfillPrecheck,
  parseDiscreteRowSpec,
} from '../plugins/post-exporter/server/row-spec-parser.js';

function wrapMemorySqlite(): PluginSqliteDatabase {
  const raw = new DatabaseSync(':memory:');
  return {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: unknown[]) =>
          stmt.run(...(params as Parameters<typeof stmt.run>)) as {
            changes: number | bigint;
            lastInsertRowid: number | bigint;
          },
        get: (...params: unknown[]) =>
          stmt.get(...(params as Parameters<typeof stmt.get>)) as
            Record<string, unknown> | undefined,
        all: (...params: unknown[]) =>
          stmt.all(...(params as Parameters<typeof stmt.all>)) as Array<Record<string, unknown>>,
      };
    },
    close: () => raw.close(),
  };
}

function makeMockHost(overrides: {
  readonly metaById: Record<
    string,
    {
      spreadsheetId: string;
      title: string;
      sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
    }
  >;
  readonly rowsBySheetKey: Record<string, string[][]>;
  readonly formulasBySheetKey?: Record<string, string[][]>;
  readonly failSpreadsheetIds?: ReadonlySet<string>;
}): PluginHostSdk {
  const ac = new AbortController();
  const extractColIdx = (letters: string): number => {
    let n = 0;
    for (let i = 0; i < letters.length; i += 1) {
      n = n * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
    }
    return n - 1;
  };
  const sliceRange = (
    matrix: string[][],
    a1: string,
    majorDimension: 'ROWS' | 'COLUMNS',
  ): string[][] => {
    const bang = a1.indexOf('!');
    const part = bang >= 0 ? a1.slice(bang + 1) : a1;
    const rowOnly = /^(\d+):(\d+)$/.exec(part);
    if (rowOnly?.[1] && rowOnly[2]) {
      const r1 = Number.parseInt(rowOnly[1], 10);
      const r2 = Number.parseInt(rowOnly[2], 10);
      const rows: string[][] = [];
      for (let r = r1; r <= r2; r += 1) {
        rows.push([...(matrix[r - 1] ?? [])]);
      }
      return rows;
    }
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/i.exec(part);
    if (!m?.[1] || !m[2] || !m[3]) return [];
    const c1 = extractColIdx(m[1]);
    const r1 = Number.parseInt(m[2], 10);
    const c2 = extractColIdx(m[3]);
    const r2 = m[4] ? Number.parseInt(m[4], 10) : matrix.length;
    if (majorDimension === 'COLUMNS') {
      const cols: string[][] = [];
      for (let c = c1; c <= c2; c += 1) {
        const colVals: string[] = [];
        for (let r = r1; r <= r2; r += 1) {
          colVals.push(matrix[r - 1]?.[c] ?? '');
        }
        cols.push(colVals);
      }
      return cols;
    }
    const rows: string[][] = [];
    for (let r = r1; r <= r2; r += 1) {
      const rowVals: string[] = [];
      for (let c = c1; c <= c2; c += 1) {
        rowVals.push(matrix[r - 1]?.[c] ?? '');
      }
      rows.push(rowVals);
    }
    return rows;
  };

  return {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: os.tmpdir(),
    signal: ac.signal,
    storage: { openSqlite: () => wrapMemorySqlite() },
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
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'tester@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (spreadsheetId: string) => {
        if (overrides.failSpreadsheetIds?.has(spreadsheetId)) {
          throw Error(`SIMULATED_META_FAILURE:${spreadsheetId}`);
        }
        const meta = overrides.metaById[spreadsheetId];
        if (!meta) throw Error(`UNKNOWN_SPREADSHEET:${spreadsheetId}`);
        return meta;
      },
      readSheetValues: async (spreadsheetId: string, sheetName: string) => {
        const key = `${spreadsheetId}:${sheetName}`;
        return {
          formattedRows: overrides.rowsBySheetKey[key] ?? [],
          formulaRows: overrides.formulasBySheetKey?.[key] ?? overrides.rowsBySheetKey[key] ?? [],
        };
      },
      readHeaderRow: async (spreadsheetId: string, sheetName: string) => {
        if (overrides.failSpreadsheetIds?.has(spreadsheetId)) {
          throw Error(`SIMULATED_READ_FAILURE:${spreadsheetId}`);
        }
        const key = `${spreadsheetId}:${sheetName}`;
        return overrides.rowsBySheetKey[key]?.[0] ?? [];
      },
      readRanges: async (spreadsheetId: string, ranges: readonly string[], options) => {
        if (overrides.failSpreadsheetIds?.has(spreadsheetId)) {
          throw Error(`SIMULATED_READ_FAILURE:${spreadsheetId}`);
        }
        return ranges.map((range) => {
          const bang = range.indexOf('!');
          const sheetRaw =
            bang >= 0 ? range.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'") : '';
          const key = `${spreadsheetId}:${sheetRaw}`;
          const matrix =
            options?.renderOption === 'FORMULA'
              ? (overrides.formulasBySheetKey?.[key] ?? overrides.rowsBySheetKey[key] ?? [])
              : (overrides.rowsBySheetKey[key] ?? []);
          return sliceRange(matrix, range, options?.majorDimension ?? 'ROWS');
        });
      },
      ensureSheetTab: async () => ({ sheetId: 0, created: false }),
      appendRows: async () => {
        throw Error('READ_ONLY_STAGE1_NO_WRITE');
      },
      batchUpdateCells: async () => {
        throw Error('READ_ONLY_STAGE1_NO_WRITE');
      },
    },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    capabilities: {
      register: () => {},
      invoke: async () => null,
      list: () => [],
    },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('post-exporter stage 0 & stage 1 read-only library', () => {
  it('Stage 0: deleteJob() decouples job summary cleanup from stored exported_posts', () => {
    const db = wrapMemorySqlite();
    const store = new PostExporterStore(db);
    const now = Date.now();
    store.createJob(
      {
        id: 'job_test_1',
        platform: 'facebook',
        mode: 'profile',
        urls: ['https://www.facebook.com/demo'],
        dateFrom: null,
        dateTo: null,
        maxCount: 10,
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
        sheets: null,
        status: 'completed',
        totalTargets: 1,
        completedTargets: 1,
        extractedPosts: 1,
        enrichedPosts: 0,
        warningCount: 0,
        lastError: null,
        createdAtMs: now,
        updatedAtMs: now,
        finishedAtMs: now,
      },
      [],
    );
    store.upsertPost(
      {
        platform: 'facebook',
        postId: '#123456789',
        postUrl: 'https://www.facebook.com/demo/posts/123456789',
        publishedAtIso: '2026-12-10T00:00:00.000Z',
        publishedAtEpochMs: Date.UTC(2026, 11, 10),
        imageUrls: [],
        hostedImageUrl: null,
        likesCount: 88,
        commentsCount: 5,
        sharesCount: 1,
        viewsCount: null,
        contentText: 'hello',
        contentTextTranslated: '你好',
        ocrText: '',
        ocrTextTranslated: '',
        audioText: '',
        audioTextTranslated: '',
        postType: '图文',
        originType: '原创贴',
        editedStatus: '未改贴',
        authorId: '1',
        authorName: 'Demo',
        sourceType: 'profile',
        sourceUrl: 'https://www.facebook.com/demo',
        rawPacketSource: 'graphql',
        capturedAtMs: now,
      },
      'job_test_1',
    );

    expect(store.countPosts()).toBe(1);
    expect(store.deleteJob('job_test_1')).toBe(true);
    expect(store.getJob('job_test_1')).toBeNull();
    // Critical Stage 0 invariant: posts remain intact after deleting job summary!
    expect(store.countPosts()).toBe(1);
    db.close();
  });

  it('parses human follower counts, formula errors, and dates accurately', () => {
    expect(parseHumanCount('8.41万')).toBe(84100);
    expect(parseHumanCount('1.5k')).toBe(1500);
    expect(parseHumanCount('6,040')).toBe(6040);
    expect(parseHumanCount('#REF!')).toBeNull();
    expect(parseHumanCount('收集大于1千的')).toBeNull();
    expect(parsePublishedAtEpochMs('2023/02/26 8:00')).toBe(Date.UTC(2023, 1, 26, 8, 0, 0));
    expect(parsePublishedAtEpochMs('#N/A')).toBeNull();
  });

  it('syncs directory + dual-header sub-sheet with blank row, preserves exact row numbers & duplicate IDs, enforces account isolation, and keeps snapshot on sync failure', async () => {
    const db = wrapMemorySqlite();
    const libStore = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const failSet = new Set<string>();

    const dirId = 'DIR_SHEET_01';
    const subId = 'SUB_SHEET_01';
    const host = makeMockHost({
      failSpreadsheetIds: failSet,
      metaById: {
        [dirId]: {
          spreadsheetId: dirId,
          title: '测试目录',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 16 }],
        },
        [subId]: {
          spreadsheetId: subId,
          title: '测试子表',
          sheets: [{ sheetId: 9912, title: '贴文库', rowCount: 30, columnCount: 17 }],
        },
      },
      rowsBySheetKey: {
        [`${dirId}:专页汇总`]: [
          [
            '平台',
            '专页名字',
            '专页链接',
            '专页名字中文翻译',
            '专页头像',
            '粉丝数',
            '派别',
            '类型',
            '话题导出',
            '最后导出贴文日期',
            '贴文数量',
          ],
          ['', '', '', '', '', '收集大于1千的', '', '', '', '', '#REF!'],
          [
            'FB',
            'Kyoto Walk',
            'https://www.facebook.com/kyoto.walk',
            '京都散步',
            '',
            '8.41万',
            '日常',
            '视频',
            `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=9912`,
            '2026-12-08',
            '4',
          ],
          [
            'YT',
            'Slow Brew',
            'https://www.youtube.com/@slowbrew',
            '一杯咖啡',
            '',
            '1.2k',
            '生活',
            '图文',
            '',
            '',
            '',
          ],
        ],
        [`${subId}:贴文库`]: [
          [
            'post_id',
            'link',
            'published_at',
            'pic_url',
            'like',
            'comment',
            'share',
            'post_info',
            'post_info_zh',
            'pic_content',
            'pic_content_zh',
            'audio_content',
            'audio_content_zh',
            'post_type',
          ],
          [
            '贴文ID',
            '贴文链接',
            '贴文时间',
            '图片链接',
            '贴文点赞量',
            '贴文评论量',
            '贴文分享量',
            '贴文信息',
            '贴文信息翻译',
            '贴文OCR',
            '贴文OCR文本翻译',
            '贴文音频文本',
            '贴文音频文本翻译',
            '贴文类型',
          ],
          [], // Blank row 3 MUST NOT shift Row 4!
          [
            '#1001',
            'https://www.facebook.com/reel/1001',
            '2026/12/10 09:00',
            'https://i.gyazo.com/a.png',
            '2500',
            '35',
            '10',
            'Burmese ဘုရား text',
            '京都散步手帖晚霞',
            '',
            '',
            '',
            '',
            '短视频',
          ],
          [
            '#1002',
            'https://www.facebook.com/photo/1002',
            '2026/12/11 10:00',
            'https://i.gyazo.com/b.png',
            '120',
            '4',
            '1',
            'photo orig',
            '湖心漂流记',
            '',
            '',
            '',
            '',
            '图文',
          ],
          [
            '#1003',
            'https://www.facebook.com/reel/1003',
            '2026/12/12 11:00',
            '',
            '3200',
            '88',
            '12',
            'dup first',
            '',
            '',
            '',
            'audio ok',
            '音频已译',
            '短视频',
          ],
          [
            '#1003',
            'https://www.facebook.com/reel/1003',
            '2026/12/12 11:00',
            '',
            '3200',
            '88',
            '12',
            'dup second',
            '',
            '',
            '',
            '',
            '',
            '短视频',
          ],
        ],
      },
    });

    const sync = new PostLibrarySyncService(host, libStore, metrics);
    const scopeA = computeAccountScopeHash('alice@example.com');
    const scopeB = computeAccountScopeHash('bob@example.com');

    const dir = await sync.connectAndOptionallySyncDirectory({
      accountScope: scopeA,
      spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${dirId}/edit#gid=0`,
      syncNow: true,
    });
    expect(dir.pageCount).toBe(2); // Hint Row 2 skipped cleanly!
    expect(dir.linkedPageCount).toBe(1);
    expect(dir.indexedPageCount).toBe(0);

    const pages = libStore.listPages({ accountScope: scopeA, directoryId: dir.id });
    expect(pages[0]?.sheetRowNumber).toBe(3); // Exact 1-based row number preserved!
    expect(pages[0]?.followersCount).toBe(84100);
    expect(pages[0]?.subIndexedState).toBe('unindexed');
    expect(pages[1]?.subIndexedState).toBe('unlinked');

    // Sync page 1 sub-sheet
    const syncedPage = await sync.syncPageSubSheet(scopeA, pages[0]?.id ?? '');
    expect(syncedPage.subIndexedState).toBe('indexed');
    expect(syncedPage.cachedPostCount).toBe(4);
    expect(syncedPage.cachedUniquePostCount).toBe(3); // Duplicate #1003 counted once in unique inventory!
    expect(syncedPage.duplicateRowCount).toBe(2);
    expect(syncedPage.latestPostPublishedAtIso).toBe('2026-12-12');
    expect(syncedPage.missingAudioCount).toBe(2); // Row 4 & Row 7 are短视频 missing audio; Row 5 is 图文 (not_applicable)

    const readsAfterSync = metrics.snapshot().sheetsReadRequests;
    expect(readsAfterSync).toBeGreaterThan(0);
    expect(metrics.snapshot().sheetsWriteRequests).toBe(0);

    // Hot-cache browsing & hybrid search: 0 new Sheets API calls!
    const allQ = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      pageId: syncedPage.id,
      sort: 'row_asc',
    });
    expect(allQ.posts.map((p) => p.sheetRowNumber)).toEqual([4, 5, 6, 7]); // Blank row 3 did NOT shift row 4!
    expect(allQ.posts[0]?.postId).toBe('#1001'); // # prefix strictly preserved
    expect(allQ.posts[1]?.audioState).toBe('not_applicable');
    expect(allQ.posts[2]?.isDuplicateRow).toBe(true);

    // 2-char Chinese search uses LIKE -> 100% recall (unique copy term + page name recall)
    const zh2Copy = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      search: '晚霞',
    });
    expect(zh2Copy.queryMode).toBe('like');
    expect(zh2Copy.total).toBe(1);

    const zh2Page = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      search: '京都',
    });
    expect(zh2Page.queryMode).toBe('like');
    expect(zh2Page.total).toBe(4); // Matches page_name_zh "京都散步"

    // 3-char Chinese search uses FTS5 trigram -> 100% recall
    const zh3 = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      search: '漂流记',
    });
    expect(zh3.queryMode).toBe('fts5');
    expect(zh3.total).toBe(1);

    // 2-char & 5-char Burmese search
    const my2 = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      search: '\u1018\u102F',
    });
    expect(my2.total).toBe(1);
    const my5 = libStore.queryPosts({
      accountScope: scopeA,
      directoryId: dir.id,
      search: '\u1018\u102F\u101B\u102C\u1038',
    });
    expect(my5.queryMode).toBe('fts5');
    expect(my5.total).toBe(1);

    // Account B cannot see ANY of Account A's data or thumb URLs!
    expect(libStore.listDirectories(scopeB)).toHaveLength(0);
    expect(
      libStore.queryPosts({ accountScope: scopeB, directoryId: dir.id, search: '京都' }).total,
    ).toBe(0);
    expect(libStore.resolveThumbSourceUrl(scopeB, 'post', allQ.posts[0]?.id ?? '')).toBeNull();
    expect(libStore.resolveThumbSourceUrl(scopeA, 'post', allQ.posts[0]?.id ?? '')).toBe(
      'https://i.gyazo.com/a.png',
    );

    // Zero additional API calls during all hot-cache queries!
    expect(metrics.snapshot().sheetsReadRequests).toBe(readsAfterSync);

    // Sync failure preserves previous good snapshot!
    failSet.add(subId);
    await expect(sync.syncPageSubSheet(scopeA, syncedPage.id)).rejects.toThrow(/SIMULATED/);
    const afterFail = libStore.getPage(scopeA, syncedPage.id);
    expect(afterFail?.cachedUniquePostCount).toBe(3); // Snapshot NOT zeroed!
    expect(afterFail?.subLastSyncError).toContain('SIMULATED');

    // Rebinding a page's sub-sheet invalidates stale cached posts instead of silently inheriting
    failSet.delete(subId);
    const dirRows = [
      [
        '平台',
        '专页名字',
        '专页链接',
        '专页名字中文翻译',
        '专页头像',
        '粉丝数',
        '派别',
        '类型',
        '话题导出',
        '最后导出贴文日期',
        '贴文数量',
      ],
      ['', '', '', '', '', '收集大于1千的', '', '', '', '', '#REF!'],
      [
        'FB',
        'Kyoto Walk',
        'https://www.facebook.com/kyoto.walk',
        '京都散步',
        '',
        '8.41万',
        '日常',
        '视频',
        `https://docs.google.com/spreadsheets/d/SUB_SHEET_NEW_99/edit#gid=1`,
        '2026-12-08',
        '4',
      ],
      [
        'YT',
        'Slow Brew',
        'https://www.youtube.com/@slowbrew',
        '一杯咖啡',
        '',
        '1.2k',
        '生活',
        '图文',
        '',
        '',
        '',
      ],
    ];
    const rebound = libStore.replaceDirectoryPages({
      accountScope: scopeA,
      directoryId: dir.id,
      sheetName: '专页汇总',
      columnMapping: dir.columnMapping,
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 3,
          platform: 'facebook',
          pageName: dirRows[2]?.[1] ?? '',
          pageNameZh: dirRows[2]?.[3] ?? '',
          pageUrl: dirRows[2]?.[2] ?? '',
          canonicalPageKey: 'facebook:facebook.com/kyoto.walk',
          avatarUrl: '',
          followersRaw: '8.41万',
          followersCount: 84100,
          faction: '日常',
          pageType: '视频',
          subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_SHEET_NEW_99/edit#gid=1',
          subSheetSpreadsheetId: 'SUB_SHEET_NEW_99',
          subSheetGid: 1,
          subSheetTitle: '',
          subBindingSignature: 'SUB_SHEET_NEW_99:gid=1',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '2026-12-08',
          masterPostCount: 4,
          masterPostCountRaw: '4',
          reviewNotes: '',
        },
      ],
    });
    expect(rebound.invalidatedPageIds).toContain(syncedPage.id);
    expect(libStore.getAllPostsForPage(scopeA, syncedPage.id)).toHaveLength(0);

    // Read-only discrete row pre-check (run before rebinding on fresh snapshot)
    const parsedSpec = parseDiscreteRowSpec('1, 4-7, 4, 99, abc');
    expect(parsedSpec.rejectedHeaderRowNumbers).toEqual([1]);
    expect(parsedSpec.rowNumbers).toEqual([4, 5, 6, 7, 99]);
    expect(parsedSpec.invalidTokens).toEqual(['abc']);

    // Re-attach original sub-sheet and verify precheck
    libStore.replaceDirectoryPages({
      accountScope: scopeA,
      directoryId: dir.id,
      sheetName: '专页汇总',
      columnMapping: dir.columnMapping,
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 3,
          platform: 'facebook',
          pageName: 'Kyoto Walk',
          pageNameZh: '京都散步',
          pageUrl: 'https://www.facebook.com/kyoto.walk',
          canonicalPageKey: 'facebook:facebook.com/kyoto.walk',
          avatarUrl: '',
          followersRaw: '8.41万',
          followersCount: 84100,
          faction: '日常',
          pageType: '视频',
          subSheetUrl: `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=9912`,
          subSheetSpreadsheetId: subId,
          subSheetGid: 9912,
          subSheetTitle: '贴文库',
          subBindingSignature: `${subId}:gid=9912`,
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '2026-12-08',
          masterPostCount: 4,
          masterPostCountRaw: '4',
          reviewNotes: '',
        },
      ],
    });
    const reSynced = await sync.syncPageSubSheet(scopeA, syncedPage.id);
    const precheck = buildReadOnlyBackfillPrecheck({
      page: reSynced,
      pagePosts: libStore.getAllPostsForPage(scopeA, reSynced.id),
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '1, 4-7, 99',
      fieldGroup: 'audio',
    });
    expect(precheck.readOnlyPreviewOnly).toBe(true);
    expect(precheck.actionableRowNumbers).toEqual([4]); // Row 4 missing audio
    expect(precheck.skippedNotApplicableRowNumbers).toEqual([5]); // Row 5 is image-only
    expect(precheck.duplicateConflictRowNumbers).toEqual([6, 7]); // Duplicate #1003 intercepted!
    expect(precheck.unloadedRowNumbers).toEqual([99]);

    db.close();
  });

  it('thumb proxy blocks SSRF private hosts, validates image magic, and serves disk cache hits', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-thumb-test-'));
    tempDirs.push(tmp);
    const metrics = new LibraryRequestMetricsTracker();
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    let upstreamCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      upstreamCalls += 1;
      const u = String(input);
      if (u.includes('not-image')) {
        return new Response('<html>login</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(tinyPng, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(tinyPng.byteLength) },
      });
    };

    const proxy = new LibraryThumbProxy(tmp, metrics, mockFetch);
    const scope = 'scope_abc';

    // SSRF blocked without hitting upstream
    const ssrf = await proxy.fetchByTrustedUrl(scope, 'http://127.0.0.1:18767/secret.png');
    expect(ssrf.ok).toBe(false);
    expect(upstreamCalls).toBe(0);

    // Non-image rejected
    const badMime = await proxy.fetchByTrustedUrl(scope, 'https://i.gyazo.com/not-image.png');
    expect(badMime.ok).toBe(false);
    expect(upstreamCalls).toBe(1);

    // Valid PNG fetched once then served from disk cache
    const first = await proxy.fetchByTrustedUrl(scope, 'https://i.gyazo.com/good.png');
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.fromCache).toBe(false);
    expect(upstreamCalls).toBe(2);

    const second = await proxy.fetchByTrustedUrl(scope, 'https://i.gyazo.com/good.png');
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.fromCache).toBe(true);
    expect(upstreamCalls).toBe(2); // Zero upstream calls on cache hit!
    expect(metrics.snapshot().thumbCacheHits).toBe(1);
  });
});
