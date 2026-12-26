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
  extractImageUrlFromSheetCell,
} from '../plugins/post-exporter/server/library-sync.js';
import { buildReadOnlyBackfillPrecheck } from '../plugins/post-exporter/server/row-spec-parser.js';
import {
  buildPostsViewKey,
  buildPrecheckRequestKey,
  classifyPluginSseEvent,
  createViewQueryGuard,
} from '../plugins/post-exporter/ui/library-query-guard.js';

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
  readonly formulasBySheetKey?: Record<string, string[][]>;
  readonly onReadRange?: (spreadsheetId: string) => Promise<void>;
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
        authorizedEmail: 'qa@example.com',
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
        formulaRows:
          config.formulasBySheetKey?.[`${spreadsheetId}:${sheetName}`] ??
          config.rowsBySheetKey[`${spreadsheetId}:${sheetName}`] ??
          [],
      }),
      readHeaderRow: async (spreadsheetId: string, sheetName: string) =>
        config.rowsBySheetKey[`${spreadsheetId}:${sheetName}`]?.[0] ?? [],
      readRanges: async (spreadsheetId: string, ranges: readonly string[], options) => {
        if (config.onReadRange) {
          await config.onReadRange(spreadsheetId);
        }
        return ranges.map((range) => {
          const bang = range.indexOf('!');
          const sheetRaw =
            bang >= 0 ? range.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'") : '';
          const key = `${spreadsheetId}:${sheetRaw}`;
          const matrix =
            options?.renderOption === 'FORMULA'
              ? (config.formulasBySheetKey?.[key] ?? config.rowsBySheetKey[key] ?? [])
              : (config.rowsBySheetKey[key] ?? []);
          return sliceRange(matrix, range, options?.majorDimension ?? 'ROWS');
        });
      },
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

describe('Stage 1.1 P0 & P1 regressions', () => {
  it('P0 #1: bookmarks and selected precheck follow post B across row insert, delete, reverse, case-sensitive IDs, and never attach to A or rebound sheet', async () => {
    const db = wrapMemorySqlite();
    const store = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const scope = computeAccountScopeHash('qa@example.com');
    const dirId = 'DIR_P0_1';
    const subA = 'SUB_P0_1A';
    const subB = 'SUB_P0_1B';

    const header = [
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
    ];
    const rowsBySheetKey: Record<string, string[][]> = {
      [`${dirId}:专页汇总`]: [
        ['平台', '专页名字', '专页链接', '话题导出'],
        [
          'YT',
          'Test Page',
          'https://www.youtube.com/@testpage',
          `https://docs.google.com/spreadsheets/d/${subA}/edit#gid=11`,
        ],
      ],
      [`${subA}:贴文库`]: [
        header,
        [],
        [],
        [],
        [
          '#00AbC',
          'https://www.youtube.com/watch?v=00AbC',
          '2026/12/10 08:00',
          '',
          '100',
          '2',
          '0',
          'orig A',
          '文案 A',
          '',
          '',
          '',
          '',
          '视频',
        ],
        [
          '#00abc',
          'https://www.youtube.com/watch?v=00abc',
          '2026/12/11 08:00',
          '',
          '200',
          '5',
          '0',
          'orig B',
          '文案 B',
          '',
          '',
          '',
          '',
          '视频',
        ],
      ],
      [`${subB}:贴文库`]: [
        header,
        [],
        [],
        [],
        [
          '#99999',
          'https://www.youtube.com/watch?v=99999',
          '2026/12/12 08:00',
          '',
          '50',
          '1',
          '0',
          'new sub row 5',
          '新表第5行',
          '',
          '',
          '',
          '',
          '视频',
        ],
        [
          '#88888',
          'https://www.youtube.com/watch?v=88888',
          '2026/12/12 09:00',
          '',
          '60',
          '1',
          '0',
          'new sub row 6',
          '新表第6行',
          '',
          '',
          '',
          '',
          '视频',
        ],
      ],
    };

    const host = makeControlledHost({
      metaById: {
        [dirId]: {
          spreadsheetId: dirId,
          title: '目录',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 8 }],
        },
        [subA]: {
          spreadsheetId: subA,
          title: '子表A',
          sheets: [{ sheetId: 11, title: '贴文库', rowCount: 30, columnCount: 16 }],
        },
        [subB]: {
          spreadsheetId: subB,
          title: '子表B',
          sheets: [{ sheetId: 22, title: '贴文库', rowCount: 30, columnCount: 16 }],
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
    const before = store.getAllPostsForPage(scope, page.id);
    const postA = before.find((p) => p.postId === '#00AbC');
    const postB = before.find((p) => p.postId === '#00abc');
    expect(postA?.sheetRowNumber).toBe(5);
    expect(postB?.sheetRowNumber).toBe(6);
    expect(postA?.id).not.toBe(postB?.id); // Case-sensitive exact ID (#00AbC vs #00abc)!

    // Bookmark and select B (originally at row 6)
    store.setBookmark({
      accountScope: scope,
      directoryId: dir.id,
      postRowId: postB?.id ?? '',
      bookmarked: true,
    });
    const selectedIds = [postB?.id ?? ''];

    // Insert row X at row 5 -> A shifts to row 6, B shifts to row 7!
    rowsBySheetKey[`${subA}:贴文库`] = [
      header,
      [],
      [],
      [],
      [
        '#X0001',
        'https://www.youtube.com/watch?v=X0001',
        '2026/12/12 08:00',
        '',
        '10',
        '0',
        '0',
        'orig X',
        '文案 X',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '#00AbC',
        'https://www.youtube.com/watch?v=00AbC',
        '2026/12/10 08:00',
        '',
        '100',
        '2',
        '0',
        'orig A',
        '文案 A',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '#00abc',
        'https://www.youtube.com/watch?v=00abc',
        '2026/12/11 08:00',
        '',
        '200',
        '5',
        '0',
        'orig B',
        '文案 B',
        '',
        '',
        '',
        '',
        '视频',
      ],
    ];
    await sync.syncPageSubSheet(scope, page.id);

    const afterInsert = store.getAllPostsForPage(scope, page.id);
    const newA = afterInsert.find((p) => p.postId === '#00AbC');
    const newB = afterInsert.find((p) => p.postId === '#00abc');
    expect(newA?.sheetRowNumber).toBe(6);
    expect(newB?.sheetRowNumber).toBe(7);

    // CRITICAL P0 #1 ASSERTIONS:
    expect(newA?.bookmarked).toBe(false); // A at row 6 MUST NOT inherit B's bookmark!
    expect(newB?.bookmarked).toBe(true); // B at row 7 MUST KEEP its bookmark!
    expect(newB?.id).toBe(postB?.id); // Stable source record ID preserved!

    // Selected-mode precheck using old selectedIds MUST hit Row 7 (B), NEVER Row 6 (A)!
    const pageAfter = store.getPage(scope, page.id);
    const pre = buildReadOnlyBackfillPrecheck({
      page: pageAfter ?? page,
      pagePosts: afterInsert,
      mode: 'selected',
      selectedPostRowIds: selectedIds,
      rowSpec: '',
      fieldGroup: 'audio',
    });
    expect(pre.actionableRowNumbers).toEqual([7]);

    // Spec-mode precheck: capture snapshot before shift, then detect identity change after row delete/reverse!
    const specBefore = buildReadOnlyBackfillPrecheck({
      page: pageAfter ?? page,
      pagePosts: afterInsert,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '6,7',
      fieldGroup: 'audio',
    });
    expect(specBefore.requiresReconfirmation).toBe(false);
    expect(specBefore.rowIdentitySnapshots.map((s) => `${s.rowNumber}:${s.postId}`)).toEqual([
      '6:#00AbC',
      '7:#00abc',
    ]);

    // Delete Row X and reverse A & B (now B is at Row 5, A is at Row 6, plus duplicate #DUP & no-ID URL candidate!)
    rowsBySheetKey[`${subA}:贴文库`] = [
      header,
      [],
      [],
      [],
      [
        '#00abc',
        'https://www.youtube.com/watch?v=00abc',
        '2026/12/11 08:00',
        '',
        '200',
        '5',
        '0',
        'orig B',
        '文案 B',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '#00AbC',
        'https://www.youtube.com/watch?v=00AbC',
        '2026/12/10 08:00',
        '',
        '100',
        '2',
        '0',
        'orig A',
        '文案 A',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '#DUP1',
        'https://www.youtube.com/watch?v=dup1',
        '2026/12/12 08:00',
        '',
        '10',
        '0',
        '0',
        'dup1a',
        '',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '#DUP1',
        'https://www.youtube.com/watch?v=dup1',
        '2026/12/12 08:01',
        '',
        '10',
        '0',
        '0',
        'dup1b',
        '',
        '',
        '',
        '',
        '',
        '视频',
      ],
      [
        '',
        'https://www.youtube.com/watch?v=noid99',
        '2026/12/12 08:02',
        '',
        '10',
        '0',
        '0',
        'no id url',
        '',
        '',
        '',
        '',
        '',
        '视频',
      ],
    ];
    await sync.syncPageSubSheet(scope, page.id);

    const afterReverse = store.getAllPostsForPage(scope, page.id);
    const revB = afterReverse.find((p) => p.postId === '#00abc');
    const revA = afterReverse.find((p) => p.postId === '#00AbC');
    const dupRows = afterReverse.filter((p) => p.postId === '#DUP1');
    const noIdRow = afterReverse.find((p) => p.postId === '');
    expect(revB?.sheetRowNumber).toBe(5);
    expect(revB?.bookmarked).toBe(true); // B followed delete + reverse to Row 5!
    expect(revA?.sheetRowNumber).toBe(6);
    expect(revA?.bookmarked).toBe(false); // A STILL not bookmarked!
    expect(dupRows.every((d) => d.matchStatus === 'ambiguous_duplicate')).toBe(true);
    expect(noIdRow?.identityKind).toBe('url_candidate');
    expect(noIdRow?.matchStatus).toBe('unreliable_no_id');

    // Selected-mode precheck follows B to Row 5!
    const preSelectedAfterRev = buildReadOnlyBackfillPrecheck({
      page: store.getPage(scope, page.id) ?? page,
      pagePosts: afterReverse,
      mode: 'selected',
      selectedPostRowIds: selectedIds,
      rowSpec: '',
      fieldGroup: 'audio',
    });
    expect(preSelectedAfterRev.actionableRowNumbers).toEqual([5]);

    // Spec-mode precheck with prior snapshots MUST detect identity drift & block duplicates/no-ID!
    const specAfterRev = buildReadOnlyBackfillPrecheck({
      page: store.getPage(scope, page.id) ?? page,
      pagePosts: afterReverse,
      mode: 'spec',
      selectedPostRowIds: [],
      rowSpec: '6,7,8,9',
      fieldGroup: 'audio',
      expectedRowIdentities: specBefore.rowIdentitySnapshots,
    });
    expect(specAfterRev.requiresReconfirmation).toBe(true);
    expect(specAfterRev.identityChangedRows.some((c) => c.rowNumber === 7)).toBe(true);
    expect(specAfterRev.duplicateConflictRowNumbers).toEqual([7, 8]);
    expect(specAfterRev.unreliableIdentityRowNumbers).toEqual([9]);

    // Rebind page to SubSheet B -> old bookmark MUST NOT attach to SubSheet B's row 5/6/7!
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'YT',
        'Test Page',
        'https://www.youtube.com/@testpage',
        `https://docs.google.com/spreadsheets/d/${subB}/edit#gid=22`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);
    const pageRebound = store.listPages({ accountScope: scope, directoryId: dir.id })[0];
    expect(pageRebound).toBeDefined();
    if (!pageRebound) return;
    await sync.syncPageSubSheet(scope, pageRebound.id);
    const subBPosts = store.getAllPostsForPage(scope, pageRebound.id);
    expect(subBPosts.every((p) => !p.bookmarked)).toBe(true);
    // Detached bookmark is preserved for review, never silently attached to new sub-sheet
    const unresolved = store.listUnresolvedBookmarks(scope, dir.id);
    expect(unresolved.some((u) => u.status === 'detached_rebind')).toBe(true);

    db.close();
  });

  it('P0 #1 migration: upgrades legacy *:r:* bookmarks safely and isolates ambiguous/unresolvable ones for review', () => {
    const db = wrapMemorySqlite();
    // Bootstrap schema first, then inject legacy *:r:* rows to simulate Stage 1 -> Stage 1.1 upgrade
    const initStore = new PostLibraryStore(db);
    const scope = computeAccountScopeHash('legacy@example.com');
    const dir = initStore.upsertDirectory({
      accountScope: scope,
      name: 'Legacy Dir',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/LEGDIR/edit#gid=0',
      spreadsheetId: 'LEGDIR',
      sheetGid: 0,
      sheetName: '专页汇总',
      columnMapping: {
        targetUrlHeader: '专页链接',
        targetNameHeader: '专页名字',
        targetNameZhHeader: '',
        platformHeader: '平台',
        avatarHeader: '',
        followersHeader: '',
        factionHeader: '',
        pageTypeHeader: '',
        subSheetLinkHeader: '话题导出',
        ratingHeader: '',
        notesHeader: '',
        collectorHeader: '',
        lastExportDateHeader: '',
        postCountHeader: '',
        reviewNotesHeader: '',
      },
      setActive: true,
    });
    initStore.replaceDirectoryPages({
      accountScope: scope,
      directoryId: dir.id,
      sheetName: '专页汇总',
      columnMapping: dir.columnMapping,
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 3,
          platform: 'youtube',
          pageName: 'Legacy YT',
          pageNameZh: '',
          pageUrl: 'https://www.youtube.com/@legacyyt',
          canonicalPageKey: 'youtube:youtube.com/@legacyyt',
          avatarUrl: '',
          followersRaw: '',
          followersCount: null,
          faction: '',
          pageType: '',
          subSheetUrl: 'https://docs.google.com/spreadsheets/d/LEGSUB/edit#gid=1',
          subSheetSpreadsheetId: 'LEGSUB',
          subSheetGid: 1,
          subSheetTitle: '贴文库',
          subBindingSignature: 'LEGSUB:gid=1',
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '',
          masterPostCount: null,
          masterPostCountRaw: '',
          reviewNotes: '',
        },
      ],
    });
    const page = initStore.listPages({ accountScope: scope, directoryId: dir.id })[0];
    expect(page).toBeDefined();
    if (!page) return;

    const now = Date.now();
    // Insert legacy row-keyed posts: unique #OK1 at row 5, no-ID row at row 6, duplicate #DUP at rows 7 & 8
    const insLegacyPost = db.prepare(
      `INSERT INTO library_posts (
        id, account_scope, directory_id, page_id, sub_spreadsheet_id, sub_sheet_gid, sub_sheet_title,
        sub_binding_signature, sheet_row_number, platform, post_id, canonical_post_key,
        identity_kind, match_status, post_url, published_at_text, published_at_epoch_ms, image_url,
        content_text, content_text_zh, audio_state, has_zh_copy, is_duplicate_row, duplicate_group_size,
        row_fingerprint, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'LEGSUB', 1, '贴文库', '', ?, 'youtube', ?, ?, 'exact_id', 'unique', ?, '', NULL, '', '', ?, 'unknown', 1, ?, ?, 'fp', ?)`,
    );
    insLegacyPost.run(
      `${page.id}:r:5`,
      scope,
      dir.id,
      page.id,
      5,
      '#OK1',
      'id:#ok1',
      'https://yt/ok1',
      '唯一贴文',
      0,
      1,
      now,
    );
    insLegacyPost.run(
      `${page.id}:r:6`,
      scope,
      dir.id,
      page.id,
      6,
      '',
      'url:https://yt/noid',
      'https://yt/noid',
      '无ID贴文',
      0,
      1,
      now,
    );
    insLegacyPost.run(
      `${page.id}:r:7`,
      scope,
      dir.id,
      page.id,
      7,
      '#DUP',
      'id:#dup',
      'https://yt/dup',
      '重复1',
      1,
      2,
      now,
    );
    insLegacyPost.run(
      `${page.id}:r:8`,
      scope,
      dir.id,
      page.id,
      8,
      '#DUP',
      'id:#dup',
      'https://yt/dup',
      '重复2',
      1,
      2,
      now,
    );

    const insLegacyBm = db.prepare(
      `INSERT INTO library_bookmarks (account_scope, directory_id, post_row_id, note, created_at_ms)
       VALUES (?, ?, ?, '', ?)`,
    );
    insLegacyBm.run(scope, dir.id, `${page.id}:r:5`, now);
    insLegacyBm.run(scope, dir.id, `${page.id}:r:6`, now);
    insLegacyBm.run(scope, dir.id, `${page.id}:r:7`, now);
    insLegacyBm.run(scope, dir.id, `${page.id}:r:999`, now);

    // Re-open store -> triggers migrateLegacyRowIdBookmarks()
    const upgradedStore = new PostLibraryStore(db);
    const postsAfter = upgradedStore.getAllPostsForPage(scope, page.id);
    const okPost = postsAfter.find((p) => p.postId === '#OK1');
    expect(okPost?.id.startsWith('src_')).toBe(true);
    expect(okPost?.bookmarked).toBe(true); // Unique legacy bookmark upgraded cleanly!

    // Ambiguous / no-ID / orphan legacy bookmarks preserved as 'unresolved' for manual review
    const unresolved = upgradedStore.listUnresolvedBookmarks(scope, dir.id);
    expect(unresolved.length).toBe(3);
    expect(unresolved.every((u) => u.status === 'unresolved')).toBe(true);
    expect(postsAfter.find((p) => p.sheetRowNumber === 6)?.bookmarked).toBe(false);
    expect(postsAfter.find((p) => p.sheetRowNumber === 7)?.bookmarked).toBe(false);

    db.close();
  });

  it('P0 #2: delayed sync of File A (gid 11) MUST NOT commit or pollute after page rebinds A->B (gid 22) or A->B->A or delete or late failure', async () => {
    const db = wrapMemorySqlite();
    const store = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const scope = computeAccountScopeHash('qa@example.com');
    const dirId = 'DIR_P0_2';
    const fileA = 'FILE_A_11';
    const fileB = 'FILE_B_22';

    const header = ['post_id', 'link', 'published_at', 'post_info_zh', 'post_type'];
    const rowsBySheetKey: Record<string, string[][]> = {
      [`${dirId}:专页汇总`]: [
        ['平台', '专页名字', '专页链接', '话题导出'],
        [
          'FB',
          'Race Page',
          'https://www.facebook.com/racepage',
          `https://docs.google.com/spreadsheets/d/${fileA}/edit#gid=11`,
        ],
      ],
      [`${fileA}:贴文库`]: [
        header,
        ['#A1', 'https://www.facebook.com/p/A1', '2026/12/01 10:00', '来自文件A的帖子', '图文'],
      ],
      [`${fileB}:贴文库`]: [
        header,
        ['#B1', 'https://www.facebook.com/p/B1', '2026/12/12 10:00', '来自文件B的帖子', '图文'],
        ['#B2', 'https://www.facebook.com/p/B2', '2026/12/12 11:00', '文件B第二条', '图文'],
      ],
    };

    let releaseFileA: (() => void) | null = null;
    let fileAGateActive = false;
    let fileAShouldFail = false;

    const host = makeControlledHost({
      metaById: {
        [dirId]: {
          spreadsheetId: dirId,
          title: '目录',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 8 }],
        },
        [fileA]: {
          spreadsheetId: fileA,
          title: '文件A',
          sheets: [{ sheetId: 11, title: '贴文库', rowCount: 20, columnCount: 10 }],
        },
        [fileB]: {
          spreadsheetId: fileB,
          title: '文件B',
          sheets: [{ sheetId: 22, title: '贴文库', rowCount: 20, columnCount: 10 }],
        },
      },
      rowsBySheetKey,
      onReadRange: async (sid) => {
        if (sid === fileA && fileAGateActive) {
          await new Promise<void>((resolve) => {
            releaseFileA = resolve;
          });
          if (fileAShouldFail) throw Error('OLD_FILE_A_LATE_NETWORK_ERROR');
        }
      },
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

    // 1) A -> B while sync(A) is paused mid-flight
    fileAGateActive = true;
    const staleSyncPromise = sync.syncPageSubSheet(scope, page.id);
    // Wait until gate is hit
    for (let i = 0; i < 40 && !releaseFileA; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(releaseFileA).not.toBeNull();

    // Rebind directory row to File B (gid 22)
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileB}/edit#gid=22`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);

    // Release delayed File A response
    fileAGateActive = false;
    const unblock1 = releaseFileA;
    releaseFileA = null;
    if (unblock1) unblock1();
    await staleSyncPromise.catch(() => {});

    // CRITICAL P0 #2 ASSERTIONS: page MUST stay bound to File B, gid 22, unindexed, 0 posts from A!
    const afterAB = store.getPage(scope, page.id);
    expect(afterAB?.subSheetSpreadsheetId).toBe(fileB);
    expect(afterAB?.subSheetGid).toBe(22);
    expect(afterAB?.subIndexedState).toBe('unindexed');
    expect(afterAB?.cachedPostCount).toBe(0);
    expect(
      store.queryPosts({ accountScope: scope, directoryId: dir.id, search: '来自文件A' }).total,
    ).toBe(0);

    // Sync File B cleanly -> 2 posts
    await sync.syncPageSubSheet(scope, page.id);
    expect(store.getPage(scope, page.id)?.cachedUniquePostCount).toBe(2);

    // 2) Old request fails late after rebinding -> MUST NOT stamp subLastSyncError onto new binding!
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileA}/edit#gid=11`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);
    fileAGateActive = true;
    fileAShouldFail = true;
    const failingOldPromise = sync.syncPageSubSheet(scope, page.id);
    for (let i = 0; i < 40 && !releaseFileA; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Rebind back to File B & sync File B cleanly BEFORE File A fails
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileB}/edit#gid=22`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);
    await sync.syncPageSubSheet(scope, page.id);

    fileAGateActive = false;
    const unblock2 = releaseFileA;
    releaseFileA = null;
    if (unblock2) unblock2();
    await failingOldPromise.catch(() => {});

    const afterLateFail = store.getPage(scope, page.id);
    expect(afterLateFail?.subSheetSpreadsheetId).toBe(fileB);
    expect(afterLateFail?.subSheetGid).toBe(22);
    expect(afterLateFail?.subLastSyncError).toBeNull();
    expect(afterLateFail?.cachedUniquePostCount).toBe(2);

    // 3) A -> B -> A ABA rebind while first A is in flight!
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileA}/edit#gid=11`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);
    fileAGateActive = true;
    fileAShouldFail = false;
    const abaStalePromise = sync.syncPageSubSheet(scope, page.id);
    for (let i = 0; i < 40 && !releaseFileA; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Rebind A -> B -> A
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileB}/edit#gid=22`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);
    rowsBySheetKey[`${dirId}:专页汇总`] = [
      ['平台', '专页名字', '专页链接', '话题导出'],
      [
        'FB',
        'Race Page',
        'https://www.facebook.com/racepage',
        `https://docs.google.com/spreadsheets/d/${fileA}/edit#gid=11`,
      ],
    ];
    await sync.syncDirectory(scope, dir.id);

    fileAGateActive = false;
    const unblock3 = releaseFileA;
    releaseFileA = null;
    if (unblock3) unblock3();
    await abaStalePromise.catch(() => {});

    // Stale gen-1 sync MUST be discarded even though current binding is A again (gen+2)!
    const afterAba = store.getPage(scope, page.id);
    expect(afterAba?.subIndexedState).toBe('unindexed');
    expect(afterAba?.cachedPostCount).toBe(0);

    // 4) Delete page from directory while sync(A) is in-flight -> MUST NOT resurrect page or leave orphan posts/FTS!
    fileAGateActive = true;
    fileAShouldFail = false;
    const deleteRacePromise = sync.syncPageSubSheet(scope, page.id);
    for (let i = 0; i < 40 && !releaseFileA; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    rowsBySheetKey[`${dirId}:专页汇总`] = [['平台', '专页名字', '专页链接', '话题导出']];
    await sync.syncDirectory(scope, dir.id);

    fileAGateActive = false;
    const unblock4 = releaseFileA;
    releaseFileA = null;
    if (unblock4) unblock4();
    await deleteRacePromise.catch(() => {});

    expect(store.getPage(scope, page.id)).toBeNull();
    expect(store.queryPosts({ accountScope: scope, directoryId: dir.id }).total).toBe(0);
    expect(
      store.queryPosts({ accountScope: scope, directoryId: dir.id, search: '来自文件A' }).total,
    ).toBe(0);

    db.close();
  });

  it('P0 #3 & P1-3: view query guard rejects delayed Page A after Page B renders, and SSE classifier blocks idle storms', () => {
    const guard = createViewQueryGuard('');
    const keyA = buildPostsViewKey({
      accountScopePrefix: 'acct1',
      directoryId: 'dir1',
      route: 'page',
      pageId: 'pageA',
      filter: 'all',
      sort: 'published_desc',
      platform: '',
      search: '',
      offset: 0,
    });
    const keyDir = buildPostsViewKey({
      accountScopePrefix: 'acct1',
      directoryId: 'dir1',
      route: 'directory',
      pageId: null,
      filter: 'all',
      sort: 'published_desc',
      platform: '',
      search: '',
      offset: 0,
    });
    const keyB = buildPostsViewKey({
      accountScopePrefix: 'acct1',
      directoryId: 'dir1',
      route: 'page',
      pageId: 'pageB',
      filter: 'all',
      sort: 'published_desc',
      platform: '',
      search: '',
      offset: 0,
    });

    // Request Page A -> user returns to directory -> opens Page B -> Page B completes -> delayed Page A completes!
    const tokenA = guard.beginRequest(keyA);
    guard.setActiveView(keyDir);
    expect(guard.isCurrent(tokenA)).toBe(false);

    const tokenB = guard.beginRequest(keyB);
    expect(guard.isCurrent(tokenB)).toBe(true);
    expect(guard.isCurrent(tokenA)).toBe(false); // Delayed Page A MUST be rejected!

    // Rapid search / pagination / directory switching
    const tokenSearch1 = guard.beginRequest(
      buildPostsViewKey({
        accountScopePrefix: 'acct1',
        directoryId: 'dir1',
        route: 'page',
        pageId: 'pageB',
        filter: 'all',
        sort: 'published_desc',
        platform: '',
        search: '缅',
        offset: 0,
      }),
    );
    const tokenSearch2 = guard.beginRequest(
      buildPostsViewKey({
        accountScopePrefix: 'acct1',
        directoryId: 'dir1',
        route: 'page',
        pageId: 'pageB',
        filter: 'all',
        sort: 'published_desc',
        platform: '',
        search: '缅甸',
        offset: 0,
      }),
    );
    expect(guard.isCurrent(tokenSearch1)).toBe(false);
    expect(guard.isCurrent(tokenSearch2)).toBe(true);

    // SSE classification: workspace heartbeats & read-only library POSTs are ignored
    expect(
      classifyPluginSseEvent({ topics: ['workspace'], reason: 'heartbeat' }, 'post-exporter'),
    ).toBe('ignore');
    expect(
      classifyPluginSseEvent(
        {
          topics: ['plugins', 'runtime-summary'],
          reason: '/api/plugins/post-exporter/library/precheck',
        },
        'post-exporter',
      ),
    ).toBe('ignore');
    expect(
      classifyPluginSseEvent(
        { topics: ['plugins'], reason: '/api/plugins/post-exporter/library/pages/visit' },
        'post-exporter',
      ),
    ).toBe('ignore');
    expect(
      classifyPluginSseEvent(
        { topics: ['plugins'], reason: 'plugin:notebooklm-transcriber:updated' },
        'post-exporter',
      ),
    ).toBe('ignore');
    expect(
      classifyPluginSseEvent(
        { topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-updated' },
        'post-exporter',
      ),
    ).toBe('tasks');
    expect(
      classifyPluginSseEvent(
        { topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-preindex-updated' },
        'post-exporter',
      ),
    ).toBe('preindex');
    expect(
      classifyPluginSseEvent(
        { topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-library-updated' },
        'post-exporter',
      ),
    ).toBe('library');

    // Precheck dedupe key stays identical across fresh array instances and ignores selection in spec mode
    expect(
      buildPrecheckRequestKey({
        pageId: 'p1',
        mode: 'selected',
        selectedPostRowIds: ['b', 'a'],
        rowSpec: '5,10',
        fieldGroup: 'both',
      }),
    ).toBe(
      buildPrecheckRequestKey({
        pageId: 'p1',
        mode: 'selected',
        selectedPostRowIds: ['a', 'b'],
        rowSpec: '99',
        fieldGroup: 'both',
      }),
    );
    expect(
      buildPrecheckRequestKey({
        pageId: 'p1',
        mode: 'spec',
        selectedPostRowIds: ['x'],
        rowSpec: '5,10',
        fieldGroup: 'both',
      }),
    ).toBe(
      buildPrecheckRequestKey({
        pageId: 'p1',
        mode: 'spec',
        selectedPostRowIds: ['y', 'z'],
        rowSpec: ' 5,10 ',
        fieldGroup: 'both',
      }),
    );
  });

  it('P1-1, P1-4 & P1-5: cross-page locate computes exact 60/61 offsets with blanks/duplicates, and counts separate linked/unindexed/indexed/unlinked/stale_3d', async () => {
    const db = wrapMemorySqlite();
    const store = new PostLibraryStore(db);
    const metrics = new LibraryRequestMetricsTracker();
    const scope = computeAccountScopeHash('ux@example.com');
    const dirId = 'DIR_UX_1';
    const sub90 = 'SUB_UX_90';
    const subRecent = 'SUB_UX_RECENT';
    const subUnknownDate = 'SUB_UX_NODATE';

    const header = ['post_id', 'link', 'published_at', 'like', 'post_info_zh', 'post_type'];
    const sub90Rows: string[][] = [header, [], [], []]; // Rows 2-4 blank!
    const oldDate = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
    const todayDate = new Date().toISOString().slice(0, 10);
    // Insert 90 posts at sheet rows 5..94 (including one duplicate pair at rows 50 & 51)
    for (let i = 0; i < 90; i += 1) {
      const pid = i === 45 || i === 46 ? '#DUP90' : `#P${String(i + 1).padStart(3, '0')}`;
      sub90Rows.push([
        pid,
        `https://yt/v/${i + 1}`,
        `${oldDate} 08:00`,
        String(i * 10),
        `文案 ${i + 1}`,
        '视频',
      ]);
    }

    const rowsBySheetKey: Record<string, string[][]> = {
      [`${dirId}:专页汇总`]: [
        ['平台', '专页名字', '专页链接', '话题导出'],
        [
          'YT',
          'Stale 90',
          'https://youtube.com/@stale90',
          `https://docs.google.com/spreadsheets/d/${sub90}/edit#gid=1`,
        ],
        [
          'YT',
          'Fresh Page',
          'https://youtube.com/@fresh',
          `https://docs.google.com/spreadsheets/d/${subRecent}/edit#gid=2`,
        ],
        [
          'YT',
          'NoDate Page',
          'https://youtube.com/@nodate',
          `https://docs.google.com/spreadsheets/d/${subUnknownDate}/edit#gid=3`,
        ],
        [
          'FB',
          'Pending 1',
          'https://facebook.com/p1',
          'https://docs.google.com/spreadsheets/d/PENDING_1/edit#gid=4',
        ],
        [
          'FB',
          'Pending 2',
          'https://facebook.com/p2',
          'https://docs.google.com/spreadsheets/d/PENDING_2/edit#gid=5',
        ],
        ['IG', 'Unlinked 1', 'https://instagram.com/u1', ''],
        ['IG', 'Unlinked 2', 'https://instagram.com/u2', ''],
        ['TT', 'Unlinked 3', 'https://tiktok.com/@u3', ''],
      ],
      [`${sub90}:贴文库`]: sub90Rows,
      [`${subRecent}:贴文库`]: [
        header,
        ['#F1', 'https://yt/f1', `${todayDate} 09:00`, '100', '今日新帖', '视频'],
      ],
      [`${subUnknownDate}:贴文库`]: [
        header,
        ['#ND1', 'https://yt/nd1', '', '50', '无日期贴', '视频'],
      ],
    };

    const host = makeControlledHost({
      metaById: {
        [dirId]: {
          spreadsheetId: dirId,
          title: '目录',
          sheets: [{ sheetId: 0, title: '专页汇总', rowCount: 20, columnCount: 8 }],
        },
        [sub90]: {
          spreadsheetId: sub90,
          title: '90条子表',
          sheets: [{ sheetId: 1, title: '贴文库', rowCount: 120, columnCount: 10 }],
        },
        [subRecent]: {
          spreadsheetId: subRecent,
          title: '新鲜子表',
          sheets: [{ sheetId: 2, title: '贴文库', rowCount: 20, columnCount: 10 }],
        },
        [subUnknownDate]: {
          spreadsheetId: subUnknownDate,
          title: '无日期子表',
          sheets: [{ sheetId: 3, title: '贴文库', rowCount: 20, columnCount: 10 }],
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

    const pages = store.listPages({ accountScope: scope, directoryId: dir.id });
    await sync.syncPageSubSheet(scope, pages[0]?.id ?? '');
    await sync.syncPageSubSheet(scope, pages[1]?.id ?? '');
    await sync.syncPageSubSheet(scope, pages[2]?.id ?? '');

    // P1-4 & P1-5 exact counts
    const refreshedDir = store.getDirectory(scope, dir.id);
    expect(refreshedDir?.pageCount).toBe(8);
    expect(refreshedDir?.linkedPageCount).toBe(5);
    expect(refreshedDir?.pendingReadPageCount).toBe(2);
    expect(refreshedDir?.indexedPageCount).toBe(3);
    expect(refreshedDir?.unlinkedPageCount).toBe(3);

    expect(
      store.listPages({ accountScope: scope, directoryId: dir.id, statusFilter: 'linked' }).length,
    ).toBe(5);
    expect(
      store.listPages({ accountScope: scope, directoryId: dir.id, statusFilter: 'unindexed' })
        .length,
    ).toBe(2);
    expect(
      store.listPages({ accountScope: scope, directoryId: dir.id, statusFilter: 'indexed' }).length,
    ).toBe(3);
    expect(
      store.listPages({ accountScope: scope, directoryId: dir.id, statusFilter: 'unlinked' })
        .length,
    ).toBe(3);
    // Only Stale 90 is counted in stale_3d; NoDate Page and Pending/Unlinked pages MUST NOT be counted!
    const stalePages = store.listPages({
      accountScope: scope,
      directoryId: dir.id,
      statusFilter: 'stale_3d',
    });
    expect(stalePages.map((p) => p.pageName)).toEqual(['Stale 90']);

    // P1-1 Cross-page locate across 60/61 boundary & first/last with blank rows (rows 5..94)
    const p90 = pages[0];
    expect(p90).toBeDefined();
    if (!p90) return;
    const all90 = store.getAllPostsForPage(scope, p90.id); // Ordered row_desc: index 0 = row 94, index 59 = row 35, index 60 = row 34, index 89 = row 5
    const row94 = all90.find((p) => p.sheetRowNumber === 94);
    const row35 = all90.find((p) => p.sheetRowNumber === 35);
    const row34 = all90.find((p) => p.sheetRowNumber === 34);
    const row5 = all90.find((p) => p.sheetRowNumber === 5);

    expect(
      store.locatePostInPage({
        accountScope: scope,
        directoryId: dir.id,
        pageId: p90.id,
        postRowId: row94?.id ?? '',
        sort: 'row_desc',
        limit: 60,
      }),
    ).toMatchObject({ found: true, index: 0, offset: 0, sheetRowNumber: 94 });
    expect(
      store.locatePostInPage({
        accountScope: scope,
        directoryId: dir.id,
        pageId: p90.id,
        postRowId: row35?.id ?? '',
        sort: 'row_desc',
        limit: 60,
      }),
    ).toMatchObject({ found: true, index: 59, offset: 0, sheetRowNumber: 35 });
    expect(
      store.locatePostInPage({
        accountScope: scope,
        directoryId: dir.id,
        pageId: p90.id,
        postRowId: row34?.id ?? '',
        sort: 'row_desc',
        limit: 60,
      }),
    ).toMatchObject({ found: true, index: 60, offset: 60, sheetRowNumber: 34 });
    expect(
      store.locatePostInPage({
        accountScope: scope,
        directoryId: dir.id,
        pageId: p90.id,
        postRowId: row5?.id ?? '',
        sort: 'row_desc',
        limit: 60,
      }),
    ).toMatchObject({ found: true, index: 89, offset: 60, sheetRowNumber: 5 });
    expect(
      store.locatePostInPage({
        accountScope: scope,
        directoryId: dir.id,
        pageId: p90.id,
        postRowId: 'nonexistent',
        sort: 'row_desc',
        limit: 60,
      }),
    ).toMatchObject({ found: false, index: -1 });

    db.close();
  });

  it('P1 avatar parser: handles plain URL, IMAGE formulas, HYPERLINK formulas, and empty cells cleanly', () => {
    expect(extractImageUrlFromSheetCell('https://i.gyazo.com/avatar1.png', '')).toBe(
      'https://i.gyazo.com/avatar1.png',
    );
    expect(
      extractImageUrlFromSheetCell('', '=IMAGE("https://lh3.googleusercontent.com/abc=s200", 1)'),
    ).toBe('https://lh3.googleusercontent.com/abc=s200');
    expect(
      extractImageUrlFromSheetCell(
        '',
        "=IMAGE('https://lh3.googleusercontent.com/single=s200', 2)",
      ),
    ).toBe('https://lh3.googleusercontent.com/single=s200');
    expect(
      extractImageUrlFromSheetCell('头像', '=HYPERLINK("https://i.gyazo.com/avatar2.jpg", "头像")'),
    ).toBe('https://i.gyazo.com/avatar2.jpg');
    expect(extractImageUrlFromSheetCell('', '')).toBe('');
    expect(extractImageUrlFromSheetCell('#REF!', '')).toBe('');
  });
});
