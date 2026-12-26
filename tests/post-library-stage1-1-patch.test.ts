import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { applyBookmarkStateToPayload } from '../plugins/post-exporter/ui/library-query-guard.js';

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

function makeControlledHost(config: {
  readonly metaById: Record<
    string,
    {
      spreadsheetId: string;
      title: string;
      sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
    }
  >;
  readonly rowsBySheetKey: Record<string, string[][]>;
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
      for (let r = r1; r <= r2; r += 1) rows.push([...(matrix[r - 1] ?? [])]);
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
        authorizedEmail: 'qa-patch@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw: string) => {
        const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (spreadsheetId: string) => {
        const meta = config.metaById[spreadsheetId];
        if (!meta) throw Error(`UNKNOWN_SPREADSHEET:${spreadsheetId}`);
        return meta;
      },
      readSheetValues: async (spreadsheetId: string, sheetName: string) => ({
        formattedRows: config.rowsBySheetKey[`${spreadsheetId}:${sheetName}`] ?? [],
        formulaRows: config.rowsBySheetKey[`${spreadsheetId}:${sheetName}`] ?? [],
      }),
      readHeaderRow: async (spreadsheetId: string, sheetName: string) =>
        config.rowsBySheetKey[`${spreadsheetId}:${sheetName}`]?.[0] ?? [],
      readRanges: async (spreadsheetId: string, ranges: readonly string[], options) =>
        ranges.map((range) => {
          const bang = range.indexOf('!');
          const sheetRaw =
            bang >= 0 ? range.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'") : '';
          const matrix = config.rowsBySheetKey[`${spreadsheetId}:${sheetRaw}`] ?? [];
          return sliceRange(matrix, range, options?.majorDimension ?? 'ROWS');
        }),
      ensureSheetTab: async () => ({ sheetId: 0, created: false }),
      appendRows: async () => {
        throw Error('READ_ONLY');
      },
      batchUpdateCells: async () => {
        throw Error('READ_ONLY');
      },
    },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    capabilities: { register: () => {}, invoke: async () => null, list: () => [] },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
  };
}

const POST_HEADER = ['post_id', 'link', 'published_at', 'post_info_zh', 'post_type'];

describe('Stage 1.1 Patch A & Patch B boundary regressions', () => {
  it('Patch A: stops cleanly when explicit gid (11 or 0) disappears (same-name or first-tab), allows same-gid rename, pins initial no-gid target, and blocks direct store wrong-gid bypass', async () => {
    const db = wrapMemorySqlite();
    const store = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const scope = computeAccountScopeHash('qa-patch@example.com');

    const dirId = 'DIR_PATCH_A';
    const subExplicit = 'SUB_EXP_11';
    const subZero = 'SUB_ZERO_0';
    const subNoGid = 'SUB_NOGID';

    const metaById: Record<
      string,
      {
        spreadsheetId: string;
        title: string;
        sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
      }
    > = {
      [dirId]: {
        spreadsheetId: dirId,
        title: '目录A',
        sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 8 }],
      },
      [subExplicit]: {
        spreadsheetId: subExplicit,
        title: '明确Gid子表',
        sheets: [{ sheetId: 11, title: 'T', rowCount: 20, columnCount: 8 }],
      },
      [subZero]: {
        spreadsheetId: subZero,
        title: '零Gid子表',
        sheets: [{ sheetId: 0, title: '贴文库', rowCount: 20, columnCount: 8 }],
      },
      [subNoGid]: {
        spreadsheetId: subNoGid,
        title: '无Gid子表',
        sheets: [
          { sheetId: 5, title: '说明页', rowCount: 20, columnCount: 8 },
          { sheetId: 15, title: '贴文库', rowCount: 20, columnCount: 8 },
        ],
      },
    };

    const rowsBySheetKey: Record<string, string[][]> = {
      [`${dirId}:专页汇总`]: [
        ['平台', '专页名字', '专页链接', '话题导出'],
        [
          'YT',
          'Explicit 11',
          'https://youtube.com/@exp11',
          `https://docs.google.com/spreadsheets/d/${subExplicit}/edit#gid=11`,
        ],
        [
          'YT',
          'Explicit 0',
          'https://youtube.com/@exp0',
          `https://docs.google.com/spreadsheets/d/${subZero}/edit#gid=0`,
        ],
        [
          'YT',
          'Initial NoGid',
          'https://youtube.com/@nogid',
          `https://docs.google.com/spreadsheets/d/${subNoGid}/edit`,
        ],
      ],
      [`${subExplicit}:T`]: [
        POST_HEADER,
        ['#OLD11', 'https://yt/old11', '2026/12/01 10:00', '旧快照十一', '视频'],
      ],
      [`${subZero}:贴文库`]: [
        POST_HEADER,
        ['#OLD0', 'https://yt/old0', '2026/12/01 10:00', '旧快照零号', '视频'],
      ],
      [`${subNoGid}:贴文库`]: [
        POST_HEADER,
        ['#PIN15', 'https://yt/pin15', '2026/12/01 10:00', '初次固定十五', '视频'],
      ],
    };

    const host = makeControlledHost({ metaById, rowsBySheetKey });
    const sync = new PostLibrarySyncService(host, store, metrics);

    // 1) Initial connect with non-existent explicit gid=999 MUST fail immediately
    await expect(
      sync.connectAndOptionallySyncDirectory({
        accountScope: scope,
        spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${dirId}/edit#gid=999`,
        syncNow: true,
      }),
    ).rejects.toThrow(/999|不存在|未找到/);
    expect(store.listDirectories(scope).length).toBe(0);

    // 2) Valid connect with explicit gid=0
    const dir = await sync.connectAndOptionallySyncDirectory({
      accountScope: scope,
      spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${dirId}/edit#gid=0`,
      syncNow: true,
    });
    expect(dir.sheetGid).toBe(0);

    const pages = store.listPages({ accountScope: scope, directoryId: dir.id });
    const p11 = pages.find((p) => p.pageName === 'Explicit 11');
    const p0 = pages.find((p) => p.pageName === 'Explicit 0');
    const pNoGid = pages.find((p) => p.pageName === 'Initial NoGid');
    expect(p11 && p0 && pNoGid).toBeTruthy();
    if (!p11 || !p0 || !pNoGid) return;

    // Initial sync for all 3 pages + bookmark on #OLD11 and #OLD0
    const s11 = await sync.syncPageSubSheet(scope, p11.id);
    const s0 = await sync.syncPageSubSheet(scope, p0.id);
    const sNoGid = await sync.syncPageSubSheet(scope, pNoGid.id);
    expect(s11.subSheetGid).toBe(11);
    expect(s0.subSheetGid).toBe(0);
    expect(sNoGid.subSheetGid).toBe(15); // Pinned on first sync!

    const old11Post = store.getAllPostsForPage(scope, p11.id)[0];
    const old0Post = store.getAllPostsForPage(scope, p0.id)[0];
    expect(old11Post && old0Post).toBeTruthy();
    if (!old11Post || !old0Post) return;
    expect(
      store.setBookmark({
        accountScope: scope,
        directoryId: dir.id,
        postRowId: old11Post.id,
        bookmarked: true,
      }),
    ).toBe(true);
    expect(
      store.setBookmark({
        accountScope: scope,
        directoryId: dir.id,
        postRowId: old0Post.id,
        bookmarked: true,
      }),
    ).toBe(true);
    const old11SyncedAt = s11.subLastSyncedAtMs;
    const old0SyncedAt = s0.subLastSyncedAtMs;

    // 3) Explicit gid 11 deleted -> replaced by gid 22 with SAME name 'T' AND with DIFFERENT name 'Other'
    for (const replacementTitle of ['T', 'Other']) {
      metaById[subExplicit] = {
        spreadsheetId: subExplicit,
        title: '明确Gid子表',
        sheets: [{ sheetId: 22, title: replacementTitle, rowCount: 20, columnCount: 8 }],
      };
      rowsBySheetKey[`${subExplicit}:${replacementTitle}`] = [
        POST_HEADER,
        ['#NEW22', 'https://yt/new22', '2026/12/12 10:00', '错误新表内容', '视频'],
      ];
      await expect(sync.syncPageSubSheet(scope, p11.id)).rejects.toThrow(/11|不存在|未找到/);

      const after11 = store.getPage(scope, p11.id);
      const cached11 = store.getAllPostsForPage(scope, p11.id);
      expect(after11?.subSheetGid).toBe(11);
      expect(after11?.subLastSyncedAtMs).toBe(old11SyncedAt);
      expect(after11?.subLastSyncError).toBeTruthy();
      expect(cached11.map((x) => [x.postId, x.subSheetGid, x.bookmarked])).toEqual([
        ['#OLD11', 11, true],
      ]);
      expect(
        store.queryPosts({ accountScope: scope, directoryId: dir.id, search: '旧快照十一' }).total,
      ).toBe(1);
      expect(
        store.queryPosts({ accountScope: scope, directoryId: dir.id, search: '错误新表内容' })
          .total,
      ).toBe(0);
    }

    // 4) Same gid 11 renamed ('T' -> 'T_改名') MUST succeed while preserving bookmark & gid=11!
    metaById[subExplicit] = {
      spreadsheetId: subExplicit,
      title: '明确Gid子表',
      sheets: [{ sheetId: 11, title: 'T_改名', rowCount: 20, columnCount: 8 }],
    };
    rowsBySheetKey[`${subExplicit}:T_改名`] = [
      POST_HEADER,
      ['#OLD11', 'https://yt/old11', '2026/12/01 10:00', '旧快照十一改名后', '视频'],
    ];
    const renamed11 = await sync.syncPageSubSheet(scope, p11.id);
    expect(renamed11.subSheetGid).toBe(11);
    expect(renamed11.subSheetTitle).toBe('T_改名');
    expect(renamed11.subLastSyncError).toBeNull();
    expect(store.getAllPostsForPage(scope, p11.id)[0]?.bookmarked).toBe(true);

    // 5) Explicit gid=0 deleted and replaced by gid=99 (even same title '贴文库') MUST fail!
    metaById[subZero] = {
      spreadsheetId: subZero,
      title: '零Gid子表',
      sheets: [{ sheetId: 99, title: '贴文库', rowCount: 20, columnCount: 8 }],
    };
    rowsBySheetKey[`${subZero}:贴文库`] = [
      POST_HEADER,
      ['#NEW99', 'https://yt/new99', '2026/12/12 10:00', '冒充零号表', '视频'],
    ];
    await expect(sync.syncPageSubSheet(scope, p0.id)).rejects.toThrow(/0|不存在|未找到/);
    const after0 = store.getPage(scope, p0.id);
    expect(after0?.subSheetGid).toBe(0);
    expect(after0?.subLastSyncedAtMs).toBe(old0SyncedAt);
    expect(store.getAllPostsForPage(scope, p0.id).map((x) => [x.postId, x.bookmarked])).toEqual([
      ['#OLD0', true],
    ]);

    // 6) Initial no-gid page pinned to gid=15: stays pinned across directory refresh, then rejects gid=22 replacement!
    await sync.syncDirectory(scope, dir.id);
    expect(store.getPage(scope, pNoGid.id)?.subSheetGid).toBe(15);
    const pinnedSyncedAt = store.getPage(scope, pNoGid.id)?.subLastSyncedAtMs;
    metaById[subNoGid] = {
      spreadsheetId: subNoGid,
      title: '无Gid子表',
      sheets: [{ sheetId: 22, title: '贴文库', rowCount: 20, columnCount: 8 }],
    };
    rowsBySheetKey[`${subNoGid}:贴文库`] = [
      POST_HEADER,
      ['#FAKE22', 'https://yt/fake22', '2026/12/12 10:00', '伪造新表十五', '视频'],
    ];
    await expect(sync.syncPageSubSheet(scope, pNoGid.id)).rejects.toThrow(/15|不存在|未找到/);
    expect(store.getPage(scope, pNoGid.id)?.subSheetGid).toBe(15);
    expect(store.getPage(scope, pNoGid.id)?.subLastSyncedAtMs).toBe(pinnedSyncedAt);
    expect(store.getAllPostsForPage(scope, pNoGid.id)[0]?.postId).toBe('#PIN15');

    // 7) Bypassing resolver and submitting wrong gid (22) or null gid directly to store.replacePagePosts MUST be rejected!
    const live11 = store.getPage(scope, p11.id);
    expect(live11).toBeTruthy();
    if (!live11) return;
    const guard11 = {
      accountScope: scope,
      directoryId: dir.id,
      pageId: live11.id,
      subSheetSpreadsheetId: live11.subSheetSpreadsheetId,
      subSheetGid: live11.subSheetGid,
      subBindingSignature: live11.subBindingSignature,
      bindingGeneration: live11.bindingGeneration,
    };
    const fakePostInput = {
      sheetRowNumber: 2,
      platform: 'youtube' as const,
      postId: '#BYPASS22',
      canonicalPostKey: 'pid:youtube:#BYPASS22',
      postUrl: 'https://yt/bypass22',
      publishedAtText: '2026/12/12 10:00',
      publishedAtEpochMs: Date.UTC(2026, 11, 12, 10, 0),
      imageUrl: '',
      likesCount: 1,
      commentsCount: 0,
      sharesCount: 0,
      viewsCount: 0,
      contentText: '',
      contentTextZh: '绕过解析器写入',
      ocrText: '',
      ocrTextZh: '',
      audioText: '',
      audioTextZh: '',
      postType: '视频',
      originType: '',
      editedStatus: '',
      authorId: '',
      topicCategory: '',
      reviewNotes: '',
      audioState: 'missing' as const,
      hasZhCopy: true,
      rowFingerprint: 'bypass_fp',
    };
    const bypassWrongGid = store.replacePagePosts({
      guard: guard11,
      subSpreadsheetId: subExplicit,
      subSheetGid: 22,
      subSheetTitle: 'T_改名',
      posts: [fakePostInput],
      syncedAtMs: Date.now() + 5000,
    });
    expect(bypassWrongGid).toMatchObject({ committed: false, reason: 'SHEET_GID_MISMATCH' });

    const bypassNullGid = store.replacePagePosts({
      guard: guard11,
      subSpreadsheetId: subExplicit,
      subSheetGid: null,
      subSheetTitle: 'T_改名',
      posts: [fakePostInput],
      syncedAtMs: Date.now() + 5000,
    });
    expect(bypassNullGid).toMatchObject({ committed: false, reason: 'SHEET_GID_MISMATCH' });
    expect(store.getAllPostsForPage(scope, p11.id).map((x) => x.postId)).toEqual(['#OLD11']);

    // 8) Directory refresh when directory gid=0 disappears MUST preserve previous directory pages!
    metaById[dirId] = {
      spreadsheetId: dirId,
      title: '目录A',
      sheets: [{ sheetId: 77, title: '专页汇总', rowCount: 20, columnCount: 8 }],
    };
    rowsBySheetKey[`${dirId}:专页汇总`] = [['平台', '专页名字', '专页链接', '话题导出']];
    await expect(sync.syncDirectory(scope, dir.id)).rejects.toThrow(/0|不存在|未找到/);
    expect(store.listPages({ accountScope: scope, directoryId: dir.id }).length).toBe(3);
    expect(store.getDirectory(scope, dir.id)?.lastSyncError).toBeTruthy();

    db.close();
  });

  it('Patch B: guards unreliable/duplicate bookmarks across URL swaps, duplicate IDs, disappearing posts, and mixed single/batch selections without losing notes', async () => {
    const db = wrapMemorySqlite();
    const store = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const scope = computeAccountScopeHash('qa-patch@example.com');

    const dirId = 'DIR_PATCH_B';
    const subId = 'SUB_PATCH_B';
    const rowsBySheetKey: Record<string, string[][]> = {
      [`${dirId}:专页汇总`]: [
        ['平台', '专页名字', '专页链接', '话题导出'],
        [
          'YT',
          'Bookmark Safety',
          'https://youtube.com/@bmsafe',
          `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=11`,
        ],
      ],
      [`${subId}:T`]: [
        POST_HEADER,
        ['#U1', 'https://example.org/u1', '2026/12/01 10:00', '唯一一', '视频'],
        ['#U2', 'https://example.org/u2', '2026/12/01 11:00', '唯一二', '视频'],
        ['#VANISH', 'https://example.org/vanish', '2026/12/01 12:00', '即将消失', '视频'],
        ['#TURNDUP', 'https://example.org/turndup', '2026/12/01 13:00', '稍后重复', '视频'],
        ['#DUP', 'https://example.org/dup', '2026/12/01 14:00', '重复备注A', '视频'],
        ['#DUP', 'https://example.org/dup', '2026/12/01 14:01', '重复备注B', '视频'],
        ['', 'https://example.org/same-url', '2026/12/01 15:00', 'Alpha', '视频'],
        ['', 'https://example.org/same-url', '2026/12/01 15:01', 'Beta', '视频'],
      ],
    };

    const host = makeControlledHost({
      metaById: {
        [dirId]: {
          spreadsheetId: dirId,
          title: '目录B',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 8 }],
        },
        [subId]: {
          spreadsheetId: subId,
          title: '子表B',
          sheets: [{ sheetId: 11, title: 'T', rowCount: 30, columnCount: 8 }],
        },
      },
      rowsBySheetKey,
    });
    const sync = new PostLibrarySyncService(host, store, metrics);
    const dir = await sync.connectAndOptionallySyncDirectory({
      accountScope: scope,
      spreadsheetUrlOrId: `https://docs.google.com/spreadsheets/d/${dirId}/edit#gid=0`,
      syncNow: true,
    });
    const page = store.listPages({ accountScope: scope, directoryId: dir.id })[0];
    expect(page).toBeDefined();
    if (!page) return;
    await sync.syncPageSubSheet(scope, page.id);

    const posts = store.getAllPostsForPage(scope, page.id);
    const u1 = posts.find((p) => p.postId === '#U1');
    const u2 = posts.find((p) => p.postId === '#U2');
    const vanish = posts.find((p) => p.postId === '#VANISH');
    const turnDup = posts.find((p) => p.postId === '#TURNDUP');
    const dupA = posts.find((p) => p.contentTextZh === '重复备注A');
    const dupB = posts.find((p) => p.contentTextZh === '重复备注B');
    const alpha = posts.find((p) => p.contentTextZh === 'Alpha');
    const beta = posts.find((p) => p.contentTextZh === 'Beta');
    expect(u1 && u2 && vanish && turnDup && dupA && dupB && alpha && beta).toBeTruthy();
    if (!u1 || !u2 || !vanish || !turnDup || !dupA || !dupB || !alpha || !beta) return;

    // 1) Single bookmark rejects no-ID URL rows and duplicate ID rows explicitly
    const rejNoId = store.setBookmarkDetailed({
      accountScope: scope,
      directoryId: dir.id,
      postRowId: alpha.id,
      bookmarked: true,
      note: 'alpha note',
    });
    expect(rejNoId).toMatchObject({
      ok: false,
      bookmarked: false,
      reason: 'UNRELIABLE_IDENTITY',
    });

    const rejDup = store.setBookmarkDetailed({
      accountScope: scope,
      directoryId: dir.id,
      postRowId: dupA.id,
      bookmarked: true,
      note: 'dup note',
    });
    expect(rejDup).toMatchObject({
      ok: false,
      bookmarked: false,
      reason: 'AMBIGUOUS_DUPLICATE',
    });

    // 2) Mixed batch selection bookmarks ONLY unique exact-ID posts, skipping unreliable/duplicate/missing
    const batchMixed = store.batchSetBookmarkDetailed({
      accountScope: scope,
      directoryId: dir.id,
      postRowIds: [u1.id, u2.id, alpha.id, dupA.id, 'nonexistent_post'],
      bookmarked: true,
    });
    expect(batchMixed).toMatchObject({
      affected: 2,
      skippedUnreliableCount: 1,
      skippedDuplicateCount: 1,
      skippedMissingCount: 1,
    });

    const batchOnlyInvalid = store.batchSetBookmarkDetailed({
      accountScope: scope,
      directoryId: dir.id,
      postRowIds: [alpha.id, beta.id, dupB.id],
      bookmarked: true,
    });
    expect(batchOnlyInvalid.affected).toBe(0);

    // 3) Bookmark unique #VANISH and #TURNDUP with distinct user notes, PLUS simulate a pre-existing
    //    legacy/unreliable active bookmark on Alpha (with note) before swapping Alpha & Beta!
    expect(
      store.setBookmark({
        accountScope: scope,
        directoryId: dir.id,
        postRowId: vanish.id,
        bookmarked: true,
        note: '消失帖备注',
      }),
    ).toBe(true);
    expect(
      store.setBookmark({
        accountScope: scope,
        directoryId: dir.id,
        postRowId: turnDup.id,
        bookmarked: true,
        note: '重复前专属备注',
      }),
    ).toBe(true);
    db.prepare(
      `INSERT INTO library_bookmarks (
        account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
        resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      scope,
      dir.id,
      alpha.id,
      page.id,
      page.subBindingSignature,
      alpha.canonicalPostKey,
      alpha.sheetRowNumber,
      'Alpha 历史收藏',
      '历史Alpha备注',
      Date.now(),
    );

    // Mutate sheet: remove #VANISH, duplicate #TURNDUP, swap Alpha & Beta, reverse #U1 & #U2
    rowsBySheetKey[`${subId}:T`] = [
      POST_HEADER,
      ['#U2', 'https://example.org/u2', '2026/12/01 11:00', '唯一二', '视频'],
      ['#U1', 'https://example.org/u1', '2026/12/01 10:00', '唯一一', '视频'],
      ['#TURNDUP', 'https://example.org/turndup', '2026/12/01 13:00', '稍后重复', '视频'],
      ['#TURNDUP', 'https://example.org/turndup', '2026/12/01 13:05', '稍后重复副本', '视频'],
      ['#DUP', 'https://example.org/dup', '2026/12/01 14:01', '重复备注B', '视频'],
      ['#DUP', 'https://example.org/dup', '2026/12/01 14:00', '重复备注A', '视频'],
      ['', 'https://example.org/same-url', '2026/12/01 15:01', 'Beta', '视频'],
      ['', 'https://example.org/same-url', '2026/12/01 15:00', 'Alpha', '视频'],
    ];
    await sync.syncPageSubSheet(scope, page.id);

    const after = store.getAllPostsForPage(scope, page.id);
    const activeLabels = after.filter((p) => p.bookmarked).map((p) => p.contentTextZh);
    // ONLY #U1 and #U2 remain active; Beta, Alpha, and duplicates are NEVER wrongly starred!
    expect(activeLabels.sort()).toEqual(['唯一一', '唯一二']);

    // All 3 affected bookmarks (#VANISH, #TURNDUP, pre-existing Alpha) preserved in unresolved with notes intact!
    const unresolved = store.listUnresolvedBookmarks(scope, dir.id);
    expect(unresolved.length).toBe(3);
    expect(unresolved.every((u) => u.status === 'unresolved')).toBe(true);
    expect(unresolved.find((u) => u.note === '消失帖备注')?.snapshotLabel).toContain('#VANISH');
    expect(unresolved.find((u) => u.note === '重复前专属备注')?.snapshotLabel).toContain(
      '#TURNDUP',
    );
    expect(unresolved.find((u) => u.note === '历史Alpha备注')?.snapshotLabel).toContain('Alpha');

    // 4) Frontend optimistic toggle + rollback restores exact bookmark flag & facet count on rejection
    const basePayload = {
      posts: [
        { id: u1.id, bookmarked: true },
        { id: alpha.id, bookmarked: false },
      ],
      facets: { bookmarked: 1 },
    };
    const optimistic = applyBookmarkStateToPayload(basePayload, alpha.id, true);
    expect(optimistic.facets.bookmarked).toBe(2);
    expect(optimistic.posts[1]?.bookmarked).toBe(true);
    const rolledBack = applyBookmarkStateToPayload(optimistic, alpha.id, false);
    expect(rolledBack.facets.bookmarked).toBe(1);
    expect(rolledBack.posts[1]?.bookmarked).toBe(false);

    db.close();
  });
});
