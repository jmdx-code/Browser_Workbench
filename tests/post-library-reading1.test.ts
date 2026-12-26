import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import {
  buildCenteredSnippet,
  findLiteralMatchRanges,
  resolveLocalCalendarDateRangeMs,
} from '../plugins/post-exporter/shared/library-reading-shared.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import { LIBRARY_SCHEMA_SQL } from '../plugins/post-exporter/server/library-store-schema.js';
import {
  LibraryColumnMappingSchema,
  type LibraryPageRecord,
  type LibraryPostRecord,
  type LibraryPostsQueryResult,
} from '../plugins/post-exporter/server/library-types.js';
import { ReaderStoreError } from '../plugins/post-exporter/server/library-reader-store.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';

function createMemDb(): PluginSqliteDatabase {
  return new DatabaseSync(':memory:') as unknown as PluginSqliteDatabase;
}

function makePostInput(
  overrides: Partial<UpsertSubSheetPostInput> & {
    readonly sheetRowNumber: number;
    readonly postId: string;
  },
): UpsertSubSheetPostInput {
  const zh = overrides.contentTextZh ?? '';
  return {
    sheetRowNumber: overrides.sheetRowNumber,
    platform: overrides.platform ?? 'youtube',
    postId: overrides.postId,
    canonicalPostKey: `pid:${overrides.platform ?? 'youtube'}:${overrides.postId}`,
    postUrl: overrides.postUrl ?? `https://example.com/p/${overrides.postId}`,
    publishedAtText: overrides.publishedAtText ?? '2026-12-10',
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : new Date(2026, 11, 10, 12, 0, 0, 0).getTime(),
    imageUrl: overrides.imageUrl ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 100,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 10,
    sharesCount: overrides.sharesCount ?? null,
    viewsCount: overrides.viewsCount ?? null,
    contentText: overrides.contentText ?? '',
    contentTextZh: zh,
    ocrText: overrides.ocrText ?? '',
    ocrTextZh: overrides.ocrTextZh ?? '',
    audioText: overrides.audioText ?? '',
    audioTextZh: overrides.audioTextZh ?? '',
    postType: overrides.postType ?? 'video',
    originType: overrides.originType ?? '',
    editedStatus: overrides.editedStatus ?? '',
    authorId: overrides.authorId ?? '',
    topicCategory: overrides.topicCategory ?? '',
    reviewNotes: overrides.reviewNotes ?? '',
    audioState: overrides.audioState ?? (overrides.audioTextZh ? 'ready' : 'missing'),
    hasZhCopy: overrides.hasZhCopy !== undefined ? overrides.hasZhCopy : zh.trim().length > 0,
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

function seedDirectoryWithPages(
  store: PostLibraryStore,
  accountScope: string,
  dirName = '测试目录',
) {
  const colMap = LibraryColumnMappingSchema.parse({});
  const dir = store.upsertDirectory({
    accountScope,
    name: dirName,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/MASTER_${dirName}/edit#gid=0`,
    spreadsheetId: `MASTER_${dirName}`,
    sheetGid: 0,
    sheetName: '目录',
    columnMapping: colMap,
  });
  store.replaceDirectoryPages({
    accountScope,
    directoryId: dir.id,
    spreadsheetId: dir.spreadsheetId,
    sheetGid: 0,
    sheetName: '目录',
    columnMapping: colMap,
    syncedAtMs: Date.now(),
    pages: [
      {
        sheetRowNumber: 2,
        platform: 'youtube',
        pageName: '山野探索日记',
        pageNameZh: '山野探索日记',
        pageUrl: 'https://www.youtube.com/@mountain_diary',
        canonicalPageKey: 'youtube:mountain_diary',
        avatarUrl: '',
        followersRaw: '5万',
        followersCount: 50000,
        faction: '',
        pageType: '视频',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_P1/edit#gid=0',
        subSheetSpreadsheetId: 'SUB_P1',
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_P1:0:贴文库',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '',
        masterPostCount: 10,
        masterPostCountRaw: '10',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 3,
        platform: 'facebook',
        pageName: 'CityFoodReview',
        pageNameZh: '城市美食评鉴',
        pageUrl: 'https://www.facebook.com/cityfood',
        canonicalPageKey: 'facebook:cityfood',
        avatarUrl: '',
        followersRaw: '2万',
        followersCount: 20000,
        faction: '',
        pageType: '图文',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_P2/edit#gid=0',
        subSheetSpreadsheetId: 'SUB_P2',
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_P2:0:贴文库',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '',
        masterPostCount: 10,
        masterPostCountRaw: '10',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 4,
        platform: 'youtube',
        pageName: '待索引专页',
        pageNameZh: '待索引专页',
        pageUrl: 'https://www.youtube.com/@unindexed_page',
        canonicalPageKey: 'youtube:unindexed_page',
        avatarUrl: '',
        followersRaw: '',
        followersCount: null,
        faction: '',
        pageType: '',
        subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_P3/edit#gid=0',
        subSheetSpreadsheetId: 'SUB_P3',
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        subBindingSignature: 'SUB_P3:0:贴文库',
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '',
        masterPostCount: 5,
        masterPostCountRaw: '5',
        reviewNotes: '',
      },
      {
        sheetRowNumber: 5,
        platform: 'facebook',
        pageName: '未关联子表专页',
        pageNameZh: '未关联子表专页',
        pageUrl: 'https://www.facebook.com/unlinked_page',
        canonicalPageKey: 'facebook:unlinked_page',
        avatarUrl: '',
        followersRaw: '',
        followersCount: null,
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
        masterPostCount: null,
        masterPostCountRaw: '',
        reviewNotes: '',
      },
    ],
  });
  const pages = store.listPages({ accountScope, directoryId: dir.id });
  return { dir, pages };
}

describe('Reading Phase 1 — Server & Storage Regressions (R01–R08)', () => {
  it('R01: attributes body/audio/OCR/metadata hits accurately, deduplicates posts, preserves exact #001Ab ID & row number', () => {
    const store = new PostLibraryStore(createMemDb());
    const scope = computeAccountScopeHash('reader-r01@example.com');
    const { dir, pages } = seedDirectoryWithPages(store, scope);
    const p1 = pages[0];
    const p2 = pages[1];
    expect(p1).toBeTruthy();
    expect(p2).toBeTruthy();
    if (!p1 || !p2) return;

    seedPagePosts(store, p1, [
      // Audio-only hit (body does NOT contain "明天")
      makePostInput({
        sheetRowNumber: 10,
        postId: '#001Ab',
        contentTextZh: '今日营地搭设记录，天气晴朗。',
        audioTextZh: '各位朋友，明天早上五点出发看日出，记得带头灯。',
      }),
      // OCR-only hit
      makePostInput({
        sheetRowNumber: 11,
        postId: '#001ab',
        contentTextZh: '徒步装备清单分享。',
        ocrTextZh: '字幕提示：明天山顶有大风预警。',
      }),
      // Multi-field multi-hit (body + audio + OCR on same post -> must occupy ONE item)
      makePostInput({
        sheetRowNumber: 12,
        postId: '001Ab',
        contentTextZh: '明天行程路线图已更新，明天下午返程。',
        contentText: 'Tomorrow trail map updated.',
        audioTextZh: '我们明天会经过垭口。',
        ocrTextZh: '明天集合时间 06:00',
      }),
      // Pure row 42 post (body does NOT contain "42")
      makePostInput({
        sheetRowNumber: 42,
        postId: '#1Ab',
        contentTextZh: '静谧森林午后阳光记录。',
      }),
      // Row 43 whose audio literally contains "42"
      makePostInput({
        sheetRowNumber: 43,
        postId: 'yt_43',
        contentTextZh: '营地炉头评测。',
        audioTextZh: '这款炉头重量只有 42 克，非常轻便。',
      }),
    ]);

    seedPagePosts(store, p2, [
      makePostInput({
        sheetRowNumber: 2,
        platform: 'facebook',
        postId: 'fb_meta_only',
        contentTextZh: '这家面馆的牛肉汤非常地道。',
      }),
    ]);

    // 1. Search "明天" across all: 3 deduplicated posts, body=1, audio=2, ocr=2
    const allHit = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: '明天',
      searchField: 'all',
    });
    expect(allHit.total).toBe(3);
    expect(allHit.searchFieldCounts).toEqual({
      all: 3,
      body: 1,
      audio: 2,
      ocr: 2,
      meta: 0,
    });
    const audioOnlyPost = allHit.posts.find((p) => p.postId === '#001Ab');
    expect(audioOnlyPost?.searchHit?.primaryField).toBe('audio_zh');
    expect(audioOnlyPost?.searchHit?.primaryFieldLabel).toBe('音频译文');
    expect(audioOnlyPost?.searchHit?.isMetadataOnly).toBe(false);
    expect(audioOnlyPost?.searchHit?.snippet).toContain('明天');

    const ocrOnlyPost = allHit.posts.find((p) => p.postId === '#001ab');
    expect(ocrOnlyPost?.searchHit?.primaryField).toBe('ocr_zh');
    expect(ocrOnlyPost?.searchHit?.primaryFieldLabel).toBe('画面文字');

    const multiPost = allHit.posts.find((p) => p.postId === '001Ab');
    expect(multiPost?.searchHit?.matchedFields).toEqual(['content_zh', 'audio_zh', 'ocr_zh']);
    expect(multiPost?.searchHit?.matchCount).toBe(4);

    // Narrow to audio -> 2 posts, field counts remain intact for switching
    const audioOnlyRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: '明天',
      searchField: 'audio',
    });
    expect(audioOnlyRes.total).toBe(2);
    expect(audioOnlyRes.searchFieldCounts?.body).toBe(1);
    expect(audioOnlyRes.searchFieldCounts?.audio).toBe(2);

    // 2. Exact post ID #001Ab preserves #, leading zeros, and case (must NOT match #001ab, 001Ab, #1Ab)
    const exactIdRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: '#001Ab',
      searchField: 'all',
    });
    expect(exactIdRes.total).toBe(1);
    expect(exactIdRes.posts[0]?.postId).toBe('#001Ab');
    expect(exactIdRes.posts[0]?.searchHit?.isMetadataOnly).toBe(true);
    expect(exactIdRes.posts[0]?.searchHit?.metaMatchLabels).toContain('贴文 ID');

    // 3. Page-name-only hit (never masquerades as body)
    const pageNameRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: '城市美食评鉴',
      searchField: 'all',
    });
    expect(pageNameRes.total).toBe(1);
    expect(pageNameRes.posts[0]?.postId).toBe('fb_meta_only');
    expect(pageNameRes.posts[0]?.searchHit?.isMetadataOnly).toBe(true);
    expect(pageNameRes.posts[0]?.searchHit?.metaMatchLabels).toContain('专页名');

    // 4. Single-page numeric row 42: all scope -> row 42 direct hit + audio "42" hit; audio scope -> ONLY row 43!
    const rowAllRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      pageId: p1.id,
      search: '42',
      searchField: 'all',
    });
    expect(rowAllRes.queryMode).toBe('row_exact');
    const row42Hit = rowAllRes.posts.find((p) => p.sheetRowNumber === 42);
    expect(row42Hit?.searchHit?.isMetadataOnly).toBe(true);
    expect(row42Hit?.searchHit?.metaMatchLabels).toContain('原表第 42 行');

    const rowAudioRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      pageId: p1.id,
      search: '42',
      searchField: 'audio',
    });
    expect(rowAudioRes.total).toBe(1);
    expect(rowAudioRes.posts[0]?.sheetRowNumber).toBe(43);
    expect(rowAudioRes.posts[0]?.searchHit?.primaryField).toBe('audio_zh');
  });

  it('R02: handles 1/2/3 chars, Emoji, Burmese, % _ quotes backslash HTML literals, and >6500-char tail hits', () => {
    const store = new PostLibraryStore(createMemDb());
    const scope = computeAccountScopeHash('reader-r02@example.com');
    const { dir, pages } = seedDirectoryWithPages(store, scope);
    const p1 = pages[0];
    expect(p1).toBeTruthy();
    if (!p1) return;

    const longPadding = '这是一段很长的背景解说段落用于测试超长译文末尾定位表现。'.repeat(280);
    expect(longPadding.length).toBeGreaterThan(6500);
    const tailTranscript = `${longPadding}最终核心结论：尾部锚点词组ALPHA_TAIL在此出现。`;

    seedPagePosts(store, p1, [
      makePostInput({
        sheetRowNumber: 2,
        postId: 'lit1',
        contentTextZh: '普通百分比文本一百，没有特殊符号。',
      }),
      makePostInput({
        sheetRowNumber: 3,
        postId: 'lit2',
        contentTextZh:
          '折扣 100%_deal 含 "quoted" 与 C:\\path 以及 <script>alert(1)</script> 还有 🔥 和 မင်္ဂလာပါ 与 AND OR NEAR * 测试。',
      }),
      makePostInput({
        sheetRowNumber: 4,
        postId: 'litlong',
        contentTextZh: '常规简介无关键词。',
        audioTextZh: tailTranscript,
      }),
    ]);

    const cases: readonly {
      query: string;
      expectedPostId: string;
      searchField?: 'all' | 'body' | 'audio';
    }[] = [
      { query: '折', expectedPostId: 'lit2' },
      { query: '折扣', expectedPostId: 'lit2' },
      { query: '折扣 ', expectedPostId: 'lit2' },
      { query: '🔥', expectedPostId: 'lit2' },
      { query: 'မင်္ဂလာပါ', expectedPostId: 'lit2' },
      { query: '100%_deal', expectedPostId: 'lit2' },
      { query: '%', expectedPostId: 'lit2' },
      { query: '_', expectedPostId: 'lit2', searchField: 'body' },
      { query: '"quoted"', expectedPostId: 'lit2' },
      { query: 'C:\\path', expectedPostId: 'lit2' },
      { query: 'AND OR NEAR *', expectedPostId: 'lit2' },
      { query: '<script>alert(1)</script>', expectedPostId: 'lit2' },
      { query: 'ALPHA_TAIL', expectedPostId: 'litlong', searchField: 'audio' },
    ];

    for (const tc of cases) {
      const res = store.queryPosts({
        accountScope: scope,
        directoryId: dir.id,
        search: tc.query,
        ...(tc.searchField ? { searchField: tc.searchField } : {}),
      });
      expect(res.total, `query=${tc.query}`).toBe(1);
      expect(res.posts[0]?.postId, `query=${tc.query}`).toBe(tc.expectedPostId);
    }

    // Verify centered snippet on >6500-char tail hit contains keyword and starts with ellipsis
    const tailRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: 'ALPHA_TAIL',
    });
    const snippet = tailRes.posts[0]?.searchHit?.snippet ?? '';
    expect(snippet).toContain('ALPHA_TAIL');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThan(200);
    expect(findLiteralMatchRanges(snippet, 'ALPHA_TAIL').length).toBe(1);
    expect(buildCenteredSnippet(tailTranscript, 'ALPHA_TAIL')).toContain('ALPHA_TAIL');
  });

  it('R03: matches independent oracle across 2 platforms, 3 pages, 68 posts across 60/61 boundary, inclusive dates, 0 vs NULL, and deterministic tie-breaking', () => {
    const store = new PostLibraryStore(createMemDb());
    const scope = computeAccountScopeHash('reader-r03@example.com');
    const { dir, pages } = seedDirectoryWithPages(store, scope);
    const p1 = pages[0];
    const p2 = pages[1];
    const p3 = pages[2];
    expect(p1 && p2 && p3).toBeTruthy();
    if (!p1 || !p2 || !p3) return;

    interface SynthRow {
      readonly pageId: string;
      readonly platform: 'youtube' | 'facebook';
      readonly postId: string;
      readonly row: number;
      readonly pubMs: number | null;
      readonly likes: number | null;
      readonly comments: number | null;
      readonly hasZh: boolean;
      readonly hasAudioZh: boolean;
      readonly hasOcrZh: boolean;
    }

    const synth: SynthRow[] = [];
    const dayStart = new Date(2026, 11, 1, 0, 0, 0, 0).getTime();
    const dayMid = new Date(2026, 11, 5, 12, 0, 0, 0).getTime();
    const dayEnd = new Date(2026, 11, 10, 23, 59, 59, 999).getTime();
    const dayAfter = new Date(2026, 11, 11, 0, 0, 0, 0).getTime();

    const byPage: Record<string, UpsertSubSheetPostInput[]> = {
      [p1.id]: [],
      [p2.id]: [],
      [p3.id]: [],
    };

    for (let i = 0; i < 68; i += 1) {
      const targetPage = i < 24 ? p1 : i < 48 ? p2 : p3;
      const platform = targetPage.platform as 'youtube' | 'facebook';
      const pubMs =
        i % 10 === 0
          ? null
          : i % 4 === 0
            ? dayStart
            : i % 4 === 1
              ? dayMid
              : i % 4 === 2
                ? dayEnd
                : dayAfter;
      // Deliberate ties (likes = 500), known 0, and NULL
      const likes = i % 7 === 0 ? null : i % 5 === 0 ? 0 : i % 3 === 0 ? 500 : 1200 + (i % 4) * 10;
      const comments = i % 6 === 0 ? null : i % 4 === 0 ? 0 : 15;
      const hasZh = i % 3 !== 0;
      const hasAudioZh = i % 2 === 0;
      const hasOcrZh = i % 4 === 1;
      const postId = `r03_${String(i).padStart(3, '0')}`;
      const row = 2 + (byPage[targetPage.id]?.length ?? 0);

      synth.push({
        pageId: targetPage.id,
        platform,
        postId,
        row,
        pubMs,
        likes,
        comments,
        hasZh,
        hasAudioZh,
        hasOcrZh,
      });

      byPage[targetPage.id]?.push(
        makePostInput({
          sheetRowNumber: row,
          platform,
          postId,
          publishedAtEpochMs: pubMs,
          publishedAtText: pubMs ? '2026-12-05' : '',
          likesCount: likes,
          commentsCount: comments,
          contentTextZh: hasZh ? `中文文案 ${postId}` : '',
          audioTextZh: hasAudioZh ? `音频译文 ${postId}` : '',
          ocrTextZh: hasOcrZh ? `画面文字 ${postId}` : '',
          audioState: hasAudioZh ? 'ready' : 'missing',
        }),
      );
    }

    for (const pg of [p1, p2, p3]) {
      seedPagePosts(store, pg, byPage[pg.id] ?? []);
    }

    // 1. Cross 60/61 boundary pagination under likes_desc (with tied likes & NULLs) -> 0 duplicates, 0 drops
    const pg1 = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      sort: 'likes_desc',
      offset: 0,
      limit: 60,
    });
    const pg2 = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      sort: 'likes_desc',
      offset: 60,
      limit: 60,
    });
    expect(pg1.total).toBe(68);
    expect(pg1.posts.length).toBe(60);
    expect(pg2.posts.length).toBe(8);
    const unionIds = new Set([...pg1.posts, ...pg2.posts].map((p) => p.id));
    expect(unionIds.size).toBe(68);

    // 2. minLikes = 0 MUST include known 0 and strictly exclude NULL
    const minLikesZero = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      minLikes: 0,
      limit: 200,
    });
    const expectedMinLikesZero = synth.filter((r) => r.likes !== null && r.likes >= 0);
    expect(minLikesZero.total).toBe(expectedMinLikesZero.length);
    expect(minLikesZero.posts.some((p) => p.likesCount === 0)).toBe(true);
    expect(minLikesZero.posts.every((p) => p.likesCount !== null)).toBe(true);

    // 3. Combined filter: pageIds OR union (p1 + p2), inclusive custom date [2026-12-01, 2026-12-10], minComments=0, hasAudioZh=true
    const dateRange = resolveLocalCalendarDateRangeMs('custom', '2026-12-01', '2026-12-10');
    const expectedCombined = synth.filter(
      (r) =>
        (r.pageId === p1.id || r.pageId === p2.id) &&
        r.pubMs !== null &&
        dateRange.startMs !== null &&
        dateRange.endMs !== null &&
        r.pubMs >= dateRange.startMs &&
        r.pubMs <= dateRange.endMs &&
        r.comments !== null &&
        r.comments >= 0 &&
        r.hasAudioZh,
    );
    const combinedRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      pageIds: [p1.id, p2.id],
      datePreset: 'custom',
      dateFromYmd: '2026-12-01',
      dateToYmd: '2026-12-10',
      minComments: 0,
      hasAudioZh: true,
      limit: 200,
    });
    expect(combinedRes.total).toBe(expectedCombined.length);
    expect(new Set(combinedRes.posts.map((p) => p.postId))).toEqual(
      new Set(expectedCombined.map((r) => r.postId)),
    );
    // Boundary inclusive verification: start day & end day both included, dayAfter & NULL excluded
    expect(combinedRes.posts.some((p) => p.publishedAtEpochMs === dayStart)).toBe(true);
    expect(combinedRes.posts.some((p) => p.publishedAtEpochMs === dayEnd)).toBe(true);
    expect(combinedRes.posts.every((p) => p.publishedAtEpochMs !== dayAfter)).toBe(true);
  });

  it('R04 & R05: follow coverage, unindexed/unlinked follows, preset duplicate/rename/delete/batch-forbid, dynamic next-day 7d, invalid sources', () => {
    const store = new PostLibraryStore(createMemDb());
    const reader = store.getReaderStore();
    const scope = computeAccountScopeHash('reader-r0405@example.com');
    const { dir, pages } = seedDirectoryWithPages(store, scope);
    const indexedPage = pages[0];
    const unindexedPage = pages[2];
    const unlinkedPage = pages[3];
    expect(indexedPage && unindexedPage && unlinkedPage).toBeTruthy();
    if (!indexedPage || !unindexedPage || !unlinkedPage) return;

    const nowDay1 = new Date(2026, 11, 14, 10, 0, 0, 0).getTime();
    const sixDaysAgo = new Date(2026, 11, 8, 9, 0, 0, 0).getTime();
    const todayPost = new Date(2026, 11, 14, 8, 0, 0, 0).getTime();

    seedPagePosts(store, indexedPage, [
      makePostInput({
        sheetRowNumber: 2,
        postId: 'p_6d',
        publishedAtEpochMs: sixDaysAgo,
        contentTextZh: '六天前的视频',
      }),
      makePostInput({
        sheetRowNumber: 3,
        postId: 'p_today',
        publishedAtEpochMs: todayPost,
        contentTextZh: '今天的视频',
      }),
    ]);
    const bmPost = store.queryPosts({ accountScope: scope, directoryId: dir.id }).posts[0];
    expect(bmPost).toBeTruthy();
    if (bmPost) {
      store.setBookmark({
        accountScope: scope,
        directoryId: dir.id,
        postRowId: bmPost.id,
        bookmarked: true,
      });
    }

    // Follow only unindexed + unlinked pages -> followedOnly returns 0 posts with accurate coverage
    reader.setPageFollow({
      accountScope: scope,
      directoryId: dir.id,
      pageId: unindexedPage.id,
      followed: true,
    });
    reader.setPageFollow({
      accountScope: scope,
      directoryId: dir.id,
      pageId: unlinkedPage.id,
      followed: true,
    });
    const unindexedFollowRes = store.queryPosts(
      { accountScope: scope, directoryId: dir.id, followedOnly: true },
      nowDay1,
    );
    expect(unindexedFollowRes.total).toBe(0);
    expect(unindexedFollowRes.followCoverage).toEqual({
      followedTotal: 2,
      followedIndexed: 0,
      followedUnindexed: 1,
      followedUnlinked: 1,
    });

    // Add indexed page -> 2 posts appear; bookmark remains intact
    reader.setPageFollow({
      accountScope: scope,
      directoryId: dir.id,
      pageId: indexedPage.id,
      followed: true,
    });
    const withIndexedRes = store.queryPosts(
      { accountScope: scope, directoryId: dir.id, followedOnly: true },
      nowDay1,
    );
    expect(withIndexedRes.total).toBe(2);
    expect(withIndexedRes.followCoverage?.followedIndexed).toBe(1);
    expect(withIndexedRes.facets.bookmarked).toBe(1);

    // Preset: reject batch views
    expect(() =>
      reader.saveFilterPreset({
        accountScope: scope,
        directoryId: dir.id,
        name: '批次视图',
        query: { scope: 'all' },
        batchId: 'wb_123',
      }),
    ).toThrow(ReaderStoreError);

    // Preset: save relative 7d + duplicate name rejection + explicit overwrite + rename
    const saved1 = reader.saveFilterPreset({
      accountScope: scope,
      directoryId: dir.id,
      name: '近7天关注',
      query: { scope: 'all', followedOnly: true, datePreset: '7d', sort: 'published_desc' },
    });
    expect(saved1.overwritten).toBe(false);

    expect(() =>
      reader.saveFilterPreset({
        accountScope: scope,
        directoryId: dir.id,
        name: '近7天关注',
        query: { scope: 'all' },
      }),
    ).toThrow(/同名/);

    const saved2 = reader.saveFilterPreset({
      accountScope: scope,
      directoryId: dir.id,
      name: '近7天关注',
      query: {
        scope: 'all',
        followedOnly: true,
        datePreset: '7d',
        pageIds: [indexedPage.id],
      },
      overwrite: true,
    });
    expect(saved2.overwritten).toBe(true);

    // Relative 7d on Day 1 includes both 12-08 and 12-14; on Day 2 (12-15), 12-08 falls out!
    const day1Run = store.queryPosts(
      {
        accountScope: scope,
        directoryId: dir.id,
        followedOnly: saved2.preset.query.followedOnly,
        datePreset: saved2.preset.query.datePreset,
        pageIds: saved2.preset.query.pageIds,
      },
      nowDay1,
    );
    expect(day1Run.total).toBe(2);
    const nowDay2 = new Date(2026, 11, 15, 10, 0, 0, 0).getTime();
    const day2Run = store.queryPosts(
      {
        accountScope: scope,
        directoryId: dir.id,
        followedOnly: saved2.preset.query.followedOnly,
        datePreset: saved2.preset.query.datePreset,
        pageIds: saved2.preset.query.pageIds,
      },
      nowDay2,
    );
    expect(day2Run.total).toBe(1);
    expect(day2Run.posts[0]?.postId).toBe('p_today');

    // Newly indexed local record automatically enters saved preset
    seedPagePosts(store, indexedPage, [
      makePostInput({
        sheetRowNumber: 2,
        postId: 'p_6d',
        publishedAtEpochMs: sixDaysAgo,
        contentTextZh: '六天前',
      }),
      makePostInput({
        sheetRowNumber: 3,
        postId: 'p_today',
        publishedAtEpochMs: todayPost,
        contentTextZh: '今天',
      }),
      makePostInput({
        sheetRowNumber: 4,
        postId: 'p_new',
        publishedAtEpochMs: nowDay2,
        contentTextZh: '新入库',
      }),
    ]);
    const afterNewLocal = store.queryPosts(
      {
        accountScope: scope,
        directoryId: dir.id,
        followedOnly: true,
        datePreset: '7d',
        pageIds: [indexedPage.id],
      },
      nowDay2,
    );
    expect(afterNewLocal.total).toBe(2);

    // Invalid source detection when a referenced page disappears from directory (NEVER widens to all!)
    const presetForP2 = reader.saveFilterPreset({
      accountScope: scope,
      directoryId: dir.id,
      name: '仅未索引页',
      query: { scope: 'all', pageIds: [unindexedPage.id] },
    });
    // Rename & delete do not touch posts/bookmarks
    const renamed = reader.updateSavedFilterPreset({
      accountScope: scope,
      directoryId: dir.id,
      id: saved2.preset.id,
      name: '近7天关注_改名',
    });
    expect(renamed.name).toBe('近7天关注_改名');

    // Remove unindexedPage from directory -> presetForP2 reports invalidPageIds
    store.replaceDirectoryPages({
      accountScope: scope,
      directoryId: dir.id,
      spreadsheetId: dir.spreadsheetId,
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({}),
      syncedAtMs: Date.now(),
      pages: [
        {
          sheetRowNumber: 2,
          platform: 'youtube',
          pageName: indexedPage.pageName,
          pageNameZh: indexedPage.pageNameZh,
          pageUrl: indexedPage.pageUrl,
          canonicalPageKey: indexedPage.canonicalPageKey,
          avatarUrl: '',
          followersRaw: '',
          followersCount: 50000,
          faction: '',
          pageType: '视频',
          subSheetUrl: indexedPage.subSheetUrl,
          subSheetSpreadsheetId: indexedPage.subSheetSpreadsheetId,
          subSheetGid: indexedPage.subSheetGid,
          subSheetTitle: indexedPage.subSheetTitle,
          subBindingSignature: indexedPage.subBindingSignature,
          rating: '',
          notes: '',
          collector: '',
          masterLastExportDate: '',
          masterPostCount: 10,
          masterPostCountRaw: '10',
          reviewNotes: '',
        },
      ],
    });
    const listedAfterRemove = reader.listSavedFilters(scope, dir.id);
    const flagged = listedAfterRemove.find((p) => p.id === presetForP2.preset.id);
    expect(flagged?.invalidPageIds).toContain(unindexedPage.id);

    expect(reader.deleteSavedFilterPreset(scope, dir.id, renamed.id)).toBe(true);
    const postsAfterPresetDelete = store.queryPosts({ accountScope: scope, directoryId: dir.id });
    expect(postsAfterPresetDelete.total).toBe(3);
    expect(postsAfterPresetDelete.facets.bookmarked).toBe(1);
  });

  it('R07 & R08: disk SQLite legacy upgrade/rollback, close/reopen resume, row insert/delete/rebind locate safety, and dual-directory/account isolation', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'wb-reading1-test-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    const scopeA = computeAccountScopeHash('acct-a@example.com');
    const scopeB = computeAccountScopeHash('acct-b@example.com');

    let activeRawDb: DatabaseSync | null = null;
    try {
      // 1. Seed a legacy DB (schema BEFORE Reading Phase 1 tables exist)
      const legacyRaw = new DatabaseSync(dbPath);
      legacyRaw.exec(LIBRARY_SCHEMA_SQL);
      legacyRaw.close();

      // 2. Open with PostLibraryStore -> additive reader tables created cleanly without touching legacy tables
      let rawDb = new DatabaseSync(dbPath);
      activeRawDb = rawDb;
      let store = new PostLibraryStore(rawDb as unknown as PluginSqliteDatabase);
      let reader = store.getReaderStore();
      expect(reader.getReaderSchemaVersion()).toBe(1);

      const { dir: dirA1, pages: pagesA1 } = seedDirectoryWithPages(store, scopeA, 'DIR_A1');
      const { dir: dirA2 } = seedDirectoryWithPages(store, scopeA, 'DIR_A2');
      const { dir: dirB1 } = seedDirectoryWithPages(store, scopeB, 'DIR_B1');
      const pageA1 = pagesA1[0];
      expect(pageA1).toBeTruthy();
      if (!pageA1) return;

      seedPagePosts(store, pageA1, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'stable_target',
          likesCount: 300,
          contentTextZh: '目标贴文',
        }),
        makePostInput({
          sheetRowNumber: 3,
          postId: 'other_1',
          likesCount: 200,
          contentTextZh: '其他贴文',
        }),
      ]);
      const initialPosts = store.queryPosts({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
      }).posts;
      const targetPost = initialPosts.find((p) => p.postId === 'stable_target');
      expect(targetPost).toBeTruthy();
      if (!targetPost) return;

      // Bookmark & save personal reader state in dirA1
      store.setBookmark({
        accountScope: scopeA,
        directoryId: dirA1.id,
        postRowId: targetPost.id,
        bookmarked: true,
      });
      reader.setPageFollow({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
        followed: true,
      });
      reader.saveFilterPreset({
        accountScope: scopeA,
        directoryId: dirA1.id,
        name: 'A1专属筛选',
        query: { scope: 'page', pageId: pageA1.id, minLikes: 100 },
      });
      const savedSess = reader.saveReadingSession({
        accountScope: scopeA,
        directoryId: dirA1.id,
        scope: 'page',
        pageId: pageA1.id,
        pageBindingSignature: pageA1.subBindingSignature,
        viewMode: 'gallery',
        query: { scope: 'page', pageId: pageA1.id, minLikes: 100, sort: 'likes_desc' },
        offset: 0,
        anchorPostRowId: targetPost.id,
        anchorPostId: targetPost.postId,
        anchorPageId: pageA1.id,
        anchorSubBindingSignature: targetPost.subBindingSignature,
        anchorOffsetTop: 140,
        lightbox: { postRowId: targetPost.id, fieldKey: 'content_zh', matchIndex: 0 },
        clientUpdatedAtMs: 2000,
        summaryLabel: '山野探索日记 · 画廊',
      });
      expect(savedSess.saved).toBe(true);

      // Monotonic guard: stale older timestamp (1500 < 2000) MUST NOT overwrite newer session!
      const staleAttempt = reader.saveReadingSession({
        accountScope: scopeA,
        directoryId: dirA1.id,
        scope: 'all',
        pageId: null,
        viewMode: 'list',
        query: { scope: 'all' },
        offset: 0,
        anchorPostRowId: null,
        clientUpdatedAtMs: 1500,
      });
      expect(staleAttempt.saved).toBe(false);
      expect(staleAttempt.ignoredStale).toBe(true);

      // R08: Isolation across dirA2 and scopeB
      expect(reader.listFollowedPageIds(scopeA, dirA2.id)).toEqual([]);
      expect(reader.listSavedFilters(scopeA, dirA2.id)).toEqual([]);
      expect(reader.getReadingSession(scopeA, dirA2.id)).toBeNull();
      expect(reader.listFollowedPageIds(scopeB, dirB1.id)).toEqual([]);
      expect(reader.listSavedFilters(scopeB, dirB1.id)).toEqual([]);
      expect(reader.getReadingSession(scopeB, dirB1.id)).toBeNull();

      // Close & reopen disk SQLite to verify real restart persistence + integrity
      rawDb.close();
      rawDb = new DatabaseSync(dbPath);
      activeRawDb = rawDb;
      const qc = rawDb.prepare('PRAGMA quick_check').get() as { quick_check?: string };
      expect(qc.quick_check).toBe('ok');
      store = new PostLibraryStore(rawDb as unknown as PluginSqliteDatabase);
      reader = store.getReaderStore();

      const restoredSess = reader.getReadingSession(scopeA, dirA1.id);
      expect(restoredSess?.anchorPostRowId).toBe(targetPost.id);
      expect(restoredSess?.anchorOffsetTop).toBe(140);
      expect(restoredSess?.lightbox?.fieldKey).toBe('content_zh');
      expect(reader.listFollowedPageIds(scopeA, dirA1.id)).toEqual([pageA1.id]);

      // R07: Insert rows above targetPost (row 2 -> row 5) and re-sort -> locate finds exact stable ID!
      seedPagePosts(store, pageA1, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'inserted_1',
          likesCount: 999,
          contentTextZh: '新插行1',
        }),
        makePostInput({
          sheetRowNumber: 3,
          postId: 'inserted_2',
          likesCount: 888,
          contentTextZh: '新插行2',
        }),
        makePostInput({
          sheetRowNumber: 4,
          postId: 'inserted_3',
          likesCount: 777,
          contentTextZh: '新插行3',
        }),
        makePostInput({
          sheetRowNumber: 5,
          postId: 'stable_target',
          likesCount: 300,
          contentTextZh: '目标贴文',
        }),
        makePostInput({
          sheetRowNumber: 6,
          postId: 'other_1',
          likesCount: 200,
          contentTextZh: '其他贴文',
        }),
      ]);
      // Personal follows/presets/session and bookmark survived re-indexing!
      expect(reader.listFollowedPageIds(scopeA, dirA1.id)).toEqual([pageA1.id]);
      expect(reader.listSavedFilters(scopeA, dirA1.id).length).toBe(1);

      const locAfterInsert = store.locatePostInQuery({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
        postRowId: targetPost.id,
        expectedSubBindingSignature: targetPost.subBindingSignature,
        minLikes: 100,
        sort: 'likes_desc',
      });
      expect(locAfterInsert.found).toBe(true);
      expect(locAfterInsert.sheetRowNumber).toBe(5);
      expect(locAfterInsert.index).toBe(3);

      // Filtered out by stricter minLikes -> reason = 'filtered_out'
      const locFiltered = store.locatePostInQuery({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
        postRowId: targetPost.id,
        minLikes: 500,
        sort: 'likes_desc',
      });
      expect(locFiltered.found).toBe(false);
      expect(locFiltered.reason).toBe('filtered_out');

      // Rebound sub-sheet -> reason = 'rebound_stale' (NEVER jumps to whatever occupies row 2/5!)
      const locRebound = store.locatePostInQuery({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
        postRowId: targetPost.id,
        expectedSubBindingSignature: 'DIFFERENT_SHEET:0:贴文库',
      });
      expect(locRebound.found).toBe(false);
      expect(locRebound.reason).toBe('rebound_stale');

      // Delete targetPost -> reason = 'deleted'
      seedPagePosts(store, pageA1, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'inserted_1',
          likesCount: 999,
          contentTextZh: '新插行1',
        }),
      ]);
      const locDeleted = store.locatePostInQuery({
        accountScope: scopeA,
        directoryId: dirA1.id,
        pageId: pageA1.id,
        postRowId: targetPost.id,
      });
      expect(locDeleted.found).toBe(false);
      expect(locDeleted.reason).toBe('deleted');

      rawDb.close();
      activeRawDb = null;
    } finally {
      try {
        activeRawDb?.close();
      } catch {
        // already closed
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('R1-Patch1 (C1/C2/B3): exact #ID full-value match, bounded 60-row chunked query/locate on 361 long rows, and durable content-free clear tombstone across SQLite restart', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'wb-reading1-patch1-'));
    const dbPath = path.join(tmpDir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('patch1-verify@example.com');
    let activeRawDb: DatabaseSync | null = null;
    try {
      let rawDb = new DatabaseSync(dbPath);
      activeRawDb = rawDb;
      let store = new PostLibraryStore(rawDb as unknown as PluginSqliteDatabase);
      const { dir, pages } = seedDirectoryWithPages(store, scope, 'M_PATCH1');
      const page = pages[0];
      expect(page).toBeTruthy();
      if (!page) return;

      // 1) Explicit #ID exact full-value case-sensitive match (must NOT prefix-match #001Ab0 / #001AbC)
      seedPagePosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: '#001Ab', contentTextZh: '精确命中' }),
        makePostInput({ sheetRowNumber: 3, postId: '#001Ab0', contentTextZh: '前缀更长0' }),
        makePostInput({ sheetRowNumber: 4, postId: '#001AbC', contentTextZh: '前缀更长C' }),
        makePostInput({ sheetRowNumber: 5, postId: '#001ab', contentTextZh: '大小写不同' }),
        makePostInput({
          sheetRowNumber: 6,
          postId: '#BODY_REF',
          contentTextZh: '正文提到 #001Ab 编号',
        }),
      ]);
      const idRes = store.queryPosts({
        accountScope: scope,
        directoryId: dir.id,
        search: '#001Ab',
      });
      expect(idRes.posts.map((p) => p.postId).sort()).toEqual(['#001Ab', '#BODY_REF']);

      // 2) Bounded chunked query/locate on 361 long 6,502-char rows: .all() never returns > 60 full-text rows
      const longText = '背景铺垫'.repeat(1625) + '山野';
      seedPagePosts(
        store,
        page,
        Array.from({ length: 361 }, (_, i) =>
          makePostInput({
            sheetRowNumber: i + 2,
            postId: `#LONG_${i}`,
            likesCount: 500,
            contentTextZh: longText,
          }),
        ),
      );
      let maxFullTextRows = 0;
      const origPrepare = rawDb.prepare.bind(rawDb);
      (rawDb as unknown as { prepare: typeof rawDb.prepare }).prepare = ((
        ...args: Parameters<typeof rawDb.prepare>
      ) => {
        const stmt = origPrepare(...args);
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...a: Parameters<typeof stmt.all>) => {
          const rows = origAll(...a);
          if (
            rows.length > 0 &&
            Object.values(rows[0] as Record<string, unknown>).includes(longText)
          ) {
            maxFullTextRows = Math.max(maxFullTextRows, rows.length);
          }
          return rows;
        }) as typeof stmt.all;
        return stmt;
      }) as typeof rawDb.prepare;

      const seenIds: string[] = [];
      for (let off = 0; off <= 360; off += 60) {
        const pageRes = store.queryPosts({
          accountScope: scope,
          directoryId: dir.id,
          sort: 'likes_desc',
          search: '山野',
          limit: 60,
          offset: off,
        });
        expect(pageRes.total).toBe(361);
        seenIds.push(...pageRes.posts.map((p) => p.id));
      }
      expect(seenIds.length).toBe(361);
      expect(new Set(seenIds).size).toBe(361);
      expect(maxFullTextRows).toBeLessThanOrEqual(60);

      maxFullTextRows = 0;
      const tailId = seenIds[seenIds.length - 1];
      expect(tailId).toBeTruthy();
      const locTail = store.locatePostInQuery({
        accountScope: scope,
        directoryId: dir.id,
        sort: 'likes_desc',
        search: '山野',
        limit: 60,
        postRowId: tailId ?? '',
      });
      expect(locTail.found).toBe(true);
      expect(locTail.index).toBe(360);
      expect(locTail.offset).toBe(360);
      expect(maxFullTextRows).toBeLessThanOrEqual(60);

      // 3) Durable content-free clear tombstone across disk SQLite restart
      const reader = store.getReaderStore();
      const baseTs = Date.now() - 3000;
      expect(
        reader.saveReadingSession({
          accountScope: scope,
          directoryId: dir.id,
          scope: 'all',
          pageId: null,
          viewMode: 'list',
          query: { scope: 'all', search: '绝不能残留的关键词' },
          offset: 60,
          anchorPostRowId: tailId ?? 'src_a',
          clientUpdatedAtMs: baseTs,
        }).saved,
      ).toBe(true);

      expect(reader.clearReadingSession(scope, dir.id)).toBe(true);
      // Verify tombstone row contains zero old reading content
      const rawRow = origPrepare(
        `SELECT session_json, client_updated_at_ms FROM library_reading_sessions WHERE account_scope = ? AND directory_id = ?`,
      ).get(scope, dir.id) as { session_json?: string } | undefined;
      expect(rawRow?.session_json).toBe('{"cleared":true}');
      expect(reader.getReadingSession(scope, dir.id)).toBeNull();

      // Close & reopen SQLite from disk
      rawDb.close();
      activeRawDb = null;
      rawDb = new DatabaseSync(dbPath);
      activeRawDb = rawDb;
      store = new PostLibraryStore(rawDb as unknown as PluginSqliteDatabase);
      const reopenedReader = store.getReaderStore();
      expect(reopenedReader.getReadingSession(scope, dir.id)).toBeNull();

      // Pre-clear delayed save MUST be rejected after restart
      const staleAfterRestart = reopenedReader.saveReadingSession({
        accountScope: scope,
        directoryId: dir.id,
        scope: 'all',
        pageId: null,
        viewMode: 'list',
        query: { scope: 'all', search: '延迟旧词' },
        offset: 60,
        anchorPostRowId: 'src_stale',
        clientUpdatedAtMs: baseTs - 1000,
      });
      expect(staleAfterRestart.saved).toBe(false);
      expect(staleAfterRestart.ignoredStale).toBe(true);
      expect(reopenedReader.getReadingSession(scope, dir.id)).toBeNull();

      // Strictly newer active reading after clear MUST succeed
      const freshTs = Date.now() + 10;
      const freshAfterClear = reopenedReader.saveReadingSession({
        accountScope: scope,
        directoryId: dir.id,
        scope: 'all',
        pageId: null,
        viewMode: 'gallery',
        query: { scope: 'all', search: '新阅读' },
        offset: 0,
        anchorPostRowId: 'src_fresh',
        clientUpdatedAtMs: freshTs,
      });
      expect(freshAfterClear.saved).toBe(true);
      expect(reopenedReader.getReadingSession(scope, dir.id)?.anchorPostRowId).toBe('src_fresh');

      // R1-WrapUp (02): stale clear arriving AFTER a newer save MUST be rejected and preserve src_fresh across restart
      const staleClearOk = reopenedReader.clearReadingSession(scope, dir.id, freshTs - 50);
      expect(staleClearOk).toBe(false);
      rawDb.close();
      activeRawDb = null;
      rawDb = new DatabaseSync(dbPath);
      activeRawDb = rawDb;
      store = new PostLibraryStore(rawDb as unknown as PluginSqliteDatabase);
      const afterStaleClear = store.getReaderStore();
      expect(afterStaleClear.getReadingSession(scope, dir.id)?.anchorPostRowId).toBe('src_fresh');

      // Same-millisecond tie: clear at exact same timestamp wins over save, and rejects same-ms delayed save
      expect(afterStaleClear.clearReadingSession(scope, dir.id, freshTs)).toBe(true);
      expect(afterStaleClear.getReadingSession(scope, dir.id)).toBeNull();
      expect(
        afterStaleClear.saveReadingSession({
          accountScope: scope,
          directoryId: dir.id,
          scope: 'all',
          pageId: null,
          viewMode: 'list',
          query: { scope: 'all' },
          offset: 0,
          anchorPostRowId: 'src_same_ms',
          clientUpdatedAtMs: freshTs,
        }).saved,
      ).toBe(false);

      rawDb.close();
      activeRawDb = null;
    } finally {
      try {
        activeRawDb?.close();
      } catch {
        // already closed
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('M4 (R3): compact projection truncates card fields <= 280 chars AFTER search evaluation, preserves searchHit.snippet/counts, and serves GET /library/post-detail', async () => {
    const db = createMemDb();
    const store = new PostLibraryStore(db);
    const email = 'm4-compact@example.com';
    const scope = computeAccountScopeHash(email);
    const { dir, pages } = seedDirectoryWithPages(store, scope, 'M4_DIR');
    const p1 = pages[0];
    expect(p1).toBeTruthy();
    if (!p1) return;

    // 279 ASCII chars + 2-code-unit emoji puts surrogate pair right across index 280
    const emojiBoundaryPrefix = `${'A'.repeat(279)}🔥${'尾部补充'.repeat(20)}`;
    const longBody = `${'前置正文内容用于测试紧凑列表投影截断。'.repeat(25)}BODY_TAIL_TOKEN`;
    const longBodyZh = `${'中文翻译长文案铺垫段。'.repeat(30)}ZH_MID_MATCH 继续后续翻译。`;
    const longOcr = `${'OCR_RAW_SEGMENT '.repeat(25)}OCR_TAIL`;
    const longOcrZh = `${'画面中文识别长段落。'.repeat(25)}OCR_ZH_TAIL`;
    const longAudio = `${'AUDIO_RAW_SEG '.repeat(35)}AUDIO_RAW_TAIL`;
    const longAudioZh = `${'这是一段很长的音频转写中文译文，用来验证截断后仍可命中尾部词。'.repeat(160)}ALPHA_TAIL 结束。`;

    seedPagePosts(store, p1, [
      makePostInput({
        sheetRowNumber: 2,
        postId: 'm4_long_1',
        contentText: longBody,
        contentTextZh: longBodyZh,
        ocrText: longOcr,
        ocrTextZh: longOcrZh,
        audioText: longAudio,
        audioTextZh: longAudioZh,
      }),
      makePostInput({
        sheetRowNumber: 3,
        postId: 'm4_emoji_2',
        contentText: emojiBoundaryPrefix,
        contentTextZh: '短中文',
        ocrText: '/',
        ocrTextZh: '',
        audioText: '',
        audioTextZh: '',
        audioState: 'not_applicable',
      }),
    ]);

    // 1. Default store.queryPosts() stays 'full' (untruncated)
    const defaultFull = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      sort: 'row_asc',
    });
    expect(defaultFull.posts).toHaveLength(2);
    expect(defaultFull.posts[0]?.contentTextZh).toBe(longBodyZh);
    expect(defaultFull.posts[0]?.audioTextZh).toBe(longAudioZh);
    expect(defaultFull.posts[0]?.hasFullTextTruncated).toBeUndefined();

    // 2. Compact projection without search truncates <= 280 chars cleanly without splitting surrogate pairs
    const compactNoSearch = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      sort: 'row_asc',
      projection: 'compact',
    });
    const compactLong = compactNoSearch.posts[0];
    const compactEmoji = compactNoSearch.posts[1];
    expect(compactLong).toBeTruthy();
    expect(compactEmoji).toBeTruthy();
    if (!compactLong || !compactEmoji) return;

    for (const val of [
      compactLong.contentText,
      compactLong.contentTextZh,
      compactLong.ocrText,
      compactLong.ocrTextZh,
      compactLong.audioText,
      compactLong.audioTextZh,
    ]) {
      expect(val.length).toBeLessThanOrEqual(280);
    }
    expect(compactLong.hasAudioText).toBe(true);
    expect(compactLong.hasOcrText).toBe(true);
    expect(compactLong.hasFullTextTruncated).toBe(true);

    // Surrogate boundary at index 279..280 must drop the split high surrogate instead of leaving lone U+D83D
    expect(compactEmoji.contentText.length).toBe(279);
    expect(compactEmoji.hasAudioText).toBe(false);
    expect(compactEmoji.hasOcrText).toBe(false);
    expect(compactEmoji.hasFullTextTruncated).toBe(true);

    // 3. Compact projection WITH tail search hit keeps 100% accurate searchHit.snippet & searchFieldCounts
    const fullTailRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: 'ALPHA_TAIL',
      projection: 'full',
    });
    const compactTailRes = store.queryPosts({
      accountScope: scope,
      directoryId: dir.id,
      search: 'ALPHA_TAIL',
      projection: 'compact',
    });
    expect(compactTailRes.total).toBe(1);
    expect(compactTailRes.searchFieldCounts).toEqual(fullTailRes.searchFieldCounts);
    expect(compactTailRes.posts[0]?.searchHit).toEqual(fullTailRes.posts[0]?.searchHit);
    expect(compactTailRes.posts[0]?.searchHit?.primaryField).toBe('audio_zh');
    expect(compactTailRes.posts[0]?.searchHit?.snippet).toContain('ALPHA_TAIL');
    expect(compactTailRes.posts[0]?.audioTextZh.length).toBeLessThanOrEqual(280);
    expect(compactTailRes.posts[0]?.audioTextZh).not.toContain('ALPHA_TAIL');
    expect(compactTailRes.posts[0]?.hasFullTextTruncated).toBe(true);

    // 4. Route integration: GET /library/posts?projection=compact vs default & GET /library/post-detail
    const routes = new Map<
      string,
      (req: {
        readonly method: string;
        readonly path: string;
        readonly query: Record<string, string | undefined>;
        readonly body: unknown;
      }) => Promise<unknown> | unknown
    >();
    const host = {
      pluginId: 'post-exporter',
      pluginVersion: '1.3.0',
      dataDir: tmpdir(),
      signal: new AbortController().signal,
      log: () => {},
      events: { emit: () => {} },
      http: {
        registerRoute: (method: string, routePath: string, handler: (req: never) => unknown) => {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler as never);
        },
      },
      storage: { openSqlite: () => db },
      googleSheets: {
        status: async () => ({
          authorized: true,
          authorizedEmail: email,
          lastError: null,
        }),
      },
    } as unknown as PluginHostSdk;

    const metrics = new LibraryRequestMetricsTracker();
    registerLibraryRoutes({
      host,
      libraryStore: store,
      syncService: new PostLibrarySyncService(host, store, metrics),
      thumbProxy: new LibraryThumbProxy(tmpdir(), metrics),
      metrics,
      legacyStore: new PostExporterStore(db),
      isLegacyRunning: () => false,
    });

    const postsRoute = routes.get('GET /library/posts');
    const detailRoute = routes.get('GET /library/post-detail');
    expect(postsRoute).toBeTypeOf('function');
    expect(detailRoute).toBeTypeOf('function');
    if (!postsRoute || !detailRoute) return;

    const httpCompact = (await postsRoute({
      method: 'GET',
      path: '/library/posts',
      query: { directoryId: dir.id, search: 'ALPHA_TAIL', projection: 'compact' },
      body: null,
    })) as LibraryPostsQueryResult;
    expect(httpCompact.posts[0]?.audioTextZh.length).toBeLessThanOrEqual(280);
    expect(httpCompact.posts[0]?.searchHit?.snippet).toContain('ALPHA_TAIL');

    const httpDefault = (await postsRoute({
      method: 'GET',
      path: '/library/posts',
      query: { directoryId: dir.id, search: 'ALPHA_TAIL' },
      body: null,
    })) as LibraryPostsQueryResult;
    expect(httpDefault.posts[0]?.audioTextZh).toBe(longAudioZh);

    const detailRes = (await detailRoute({
      method: 'GET',
      path: '/library/post-detail',
      query: { directoryId: dir.id, postRowId: compactLong.id },
      body: null,
    })) as { readonly ok: boolean; readonly post: LibraryPostRecord };
    expect(detailRes.ok).toBe(true);
    expect(detailRes.post.id).toBe(compactLong.id);
    expect(detailRes.post.contentText).toBe(longBody);
    expect(detailRes.post.contentTextZh).toBe(longBodyZh);
    expect(detailRes.post.ocrText).toBe(longOcr);
    expect(detailRes.post.ocrTextZh).toBe(longOcrZh);
    expect(detailRes.post.audioText).toBe(longAudio);
    expect(detailRes.post.audioTextZh).toBe(longAudioZh);

    const missingIdResp = (await detailRoute({
      method: 'GET',
      path: '/library/post-detail',
      query: { directoryId: dir.id },
      body: null,
    })) as { readonly status: number; readonly body: { readonly code: string } };
    expect(missingIdResp.status).toBe(400);
    expect(missingIdResp.body.code).toBe('INVALID_POST_DETAIL_REQUEST');

    const wrongDirResp = (await detailRoute({
      method: 'GET',
      path: '/library/post-detail',
      query: { directoryId: 'other_dir', postRowId: compactLong.id },
      body: null,
    })) as { readonly status: number; readonly body: { readonly code: string } };
    expect(wrongDirResp.status).toBe(404);
    expect(wrongDirResp.body.code).toBe('POST_NOT_FOUND');
  });
});
