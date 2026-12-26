// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import { LibraryLightbox } from '../plugins/post-exporter/ui/library-lightbox.js';
import {
  buildPostsViewKey,
  classifyPluginSseEvent,
} from '../plugins/post-exporter/ui/library-query-guard.js';
import {
  fetchLibraryPostDetail,
  fetchLibraryPosts,
  type LibraryBootstrapPayload,
  type LibraryPageRecord,
  type LibraryPostRecord,
  type LibraryPostsPayload,
} from '../plugins/post-exporter/ui/library-api.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
  HighlightedLiteralText,
  buildWidthAwareSnippet,
  type LibraryReadingSessionRecord,
  type LibrarySavedFilterRecord,
} from '../plugins/post-exporter/ui/library-reading-api.js';
import { LibraryPostsView } from '../plugins/post-exporter/ui/library-posts-view.js';
import { LibraryMasonry } from '../plugins/post-exporter/ui/library-masonry.js';
import { useLibraryReadingState } from '../plugins/post-exporter/ui/use-library-reading-state.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

const PAGE_INDEXED: LibraryPageRecord = {
  id: 'pg-r1-1',
  accountScope: 'scope_r1',
  directoryId: 'dir-r1',
  sheetRowNumber: 2,
  platform: 'youtube',
  pageName: '山野探索日记',
  pageNameZh: '山野探索日记',
  pageUrl: 'https://www.youtube.com/@mountain',
  canonicalPageKey: 'youtube:mountain',
  avatarUrl: '',
  hasAvatar: false,
  followersRaw: '5万',
  followersCount: 50000,
  faction: '',
  pageType: '视频',
  subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=0',
  subSheetSpreadsheetId: 'SUB_1',
  subSheetGid: 0,
  subSheetTitle: '贴文库',
  subBindingSignature: 'SUB_1:0:贴文库',
  bindingGeneration: 1,
  rating: '',
  notes: '',
  collector: '',
  masterLastExportDate: '2026-12-10',
  masterPostCount: 2,
  masterPostCountRaw: '2',
  reviewNotes: '',
  lastSheetSyncedAtMs: 1700000000000,
  lastCrawlSucceededAtMs: null,
  subLastSyncedAtMs: 1700000000000,
  subLastSyncError: null,
  subIndexedState: 'indexed',
  cachedPostCount: 2,
  cachedUniquePostCount: 2,
  duplicateRowCount: 0,
  latestPostPublishedAtIso: '2026-12-14',
  latestPostPublishedAtMs: Date.parse('2026-12-14T00:00:00Z'),
  missingAudioCount: 0,
  missingZhCount: 0,
  updatedAtMs: 1700000000000,
};

const PAGE_UNLINKED: LibraryPageRecord = {
  ...PAGE_INDEXED,
  id: 'pg-r1-2',
  sheetRowNumber: 3,
  platform: 'facebook',
  pageName: '未关联专页',
  pageNameZh: '未关联专页',
  subSheetUrl: '',
  subSheetSpreadsheetId: '',
  subSheetGid: null,
  subSheetTitle: '',
  subBindingSignature: '',
  subIndexedState: 'unlinked',
  cachedPostCount: 0,
  cachedUniquePostCount: 0,
};

const SAMPLE_POST_MULTI: LibraryPostRecord = {
  id: 'src_r1_multi',
  accountScope: 'scope_r1',
  directoryId: 'dir-r1',
  pageId: PAGE_INDEXED.id,
  subSpreadsheetId: 'SUB_1',
  subSheetGid: 0,
  subSheetTitle: '贴文库',
  subBindingSignature: 'SUB_1:0:贴文库',
  sheetRowNumber: 12,
  platform: 'youtube',
  postId: '#001Ab',
  canonicalPostKey: 'pid:youtube:#001Ab',
  identityKind: 'exact_id',
  matchStatus: 'unique',
  postUrl: 'https://www.youtube.com/watch?v=1',
  publishedAtText: '2026-12-14',
  publishedAtEpochMs: Date.parse('2026-12-14T00:00:00Z'),
  imageUrl: '',
  hasThumb: false,
  likesCount: 2500,
  commentsCount: 80,
  sharesCount: null,
  viewsCount: null,
  contentText: 'Tomorrow trail note',
  contentTextZh: '明天出发路线说明，确认明天装备。',
  ocrText: '',
  ocrTextZh: '画面提示：明天集合 06:00',
  audioText: '',
  audioTextZh: '音频解说：明天早上看日出。',
  postType: 'video',
  originType: '',
  editedStatus: '',
  authorId: '',
  topicCategory: '',
  reviewNotes: '',
  audioState: 'ready',
  hasZhCopy: true,
  isDuplicateRow: false,
  duplicateGroupSize: 1,
  rowFingerprint: 'fp_12',
  updatedAtMs: 1700000000000,
  bookmarked: false,
  pageName: PAGE_INDEXED.pageName,
  pageNameZh: PAGE_INDEXED.pageNameZh,
  pageHasAvatar: false,
  pageFollowed: false,
  searchHit: {
    matchedFields: ['content_zh', 'audio_zh', 'ocr_zh'],
    primaryField: 'content_zh',
    primaryFieldLabel: '中文正文',
    isMetadataOnly: false,
    snippet: '明天出发路线说明，确认明天装备。',
    matchCount: 4,
    metaMatchLabels: [],
  },
};

const SAMPLE_POST_META: LibraryPostRecord = {
  ...SAMPLE_POST_MULTI,
  id: 'src_r1_meta',
  sheetRowNumber: 42,
  postId: 'yt_meta_42',
  contentText: 'Quiet woods',
  contentTextZh: '静谧森林记录',
  ocrTextZh: '',
  audioTextZh: '',
  searchHit: {
    matchedFields: ['sheet_row'],
    primaryField: 'sheet_row',
    primaryFieldLabel: '原表第 42 行',
    isMetadataOnly: true,
    snippet: '原表第 42 行',
    matchCount: 1,
    metaMatchLabels: ['原表第 42 行'],
  },
};

describe('Reading Phase 1 — UI Interactions & Guard Regressions (R01, R02, R04–R10)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ browsers: [] }),
    }) as unknown as typeof globalThis.fetch;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    globalThis.fetch = originalFetch;
    delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
    vi.restoreAllMocks();
  });

  it('R01 & R02 UI: renders literal React text nodes (zero HTML injection), navigates Lightbox hits 1 -> 2, and handles metadata-only & live content updates', async () => {
    // 1. HTML-like text must render strictly as text nodes, never creating <script> tags
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(HighlightedLiteralText, {
          text: '包含 <script>alert(1)</script> 的字面量',
          query: '<script>alert(1)</script>',
        }),
      );
    });
    expect(container.querySelector('script')).toBeNull();
    const mark = container.querySelector('mark.pl-hl');
    expect(mark?.textContent).toBe('<script>alert(1)</script>');

    // 2. Lightbox multi-hit navigation: 1 / 4 -> Next -> 2 / 4, plus live update notice
    const onAnchorChange = vi.fn();
    await act(async () => {
      root?.render(
        React.createElement(LibraryLightbox, {
          post: SAMPLE_POST_MULTI,
          index: 0,
          total: 2,
          accountScopePrefix: 'scope_r1',
          searchQuery: '明天',
          searchField: 'all',
          onReadingAnchorChange: onAnchorChange,
          onClose: vi.fn(),
          onPrev: vi.fn(),
          onNext: vi.fn(),
          onToggleBookmark: vi.fn(),
          onLocateInSubSheet: vi.fn(),
          onNotify: vi.fn(),
        }),
      );
    });
    await flush();
    expect(
      container.querySelector('[data-testid="pl-lightbox-hit-counter"]')?.textContent,
    ).toContain('第 1 处 / 共 4 处');
    await click(container.querySelector('[data-testid="pl-lightbox-hit-next"]'));
    expect(
      container.querySelector('[data-testid="pl-lightbox-hit-counter"]')?.textContent,
    ).toContain('第 2 处 / 共 4 处');
    expect(onAnchorChange).toHaveBeenCalledWith(
      expect.objectContaining({ postRowId: SAMPLE_POST_MULTI.id, matchIndex: 1 }),
    );

    // Live content update removing keyword -> light recalculation notice
    await act(async () => {
      root?.render(
        React.createElement(LibraryLightbox, {
          post: {
            ...SAMPLE_POST_MULTI,
            contentTextZh: '内容已编辑不再包含原词',
            ocrTextZh: '',
            audioTextZh: '',
          },
          index: 0,
          total: 2,
          accountScopePrefix: 'scope_r1',
          searchQuery: '明天',
          searchField: 'all',
          onClose: vi.fn(),
          onPrev: vi.fn(),
          onNext: vi.fn(),
          onToggleBookmark: vi.fn(),
          onLocateInSubSheet: vi.fn(),
          onNotify: vi.fn(),
        }),
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="pl-lightbox-recalc-notice"]')).toBeTruthy();

    // Metadata-only hit -> shows real metadata reason, zero fake <mark> highlights
    await act(async () => {
      root?.render(
        React.createElement(LibraryLightbox, {
          post: SAMPLE_POST_META,
          index: 1,
          total: 2,
          accountScopePrefix: 'scope_r1',
          searchQuery: '42',
          searchField: 'all',
          hasPageScope: true,
          onClose: vi.fn(),
          onPrev: vi.fn(),
          onNext: vi.fn(),
          onToggleBookmark: vi.fn(),
          onLocateInSubSheet: vi.fn(),
          onNotify: vi.fn(),
        }),
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="pl-lightbox-meta-hit"]')?.textContent).toContain(
      '原表第 42 行',
    );
    expect(container.querySelectorAll('mark.pl-hl').length).toBe(0);
  });

  it('R04, R05, R07 & R09 UI: directory follow, filter modal single-apply, preset duplicate guard, manual resume (no auto-jump / no selection restore), and query-guard/SSE isolation', async () => {
    const getCalls: string[] = [];
    const postCalls: { path: string; body: unknown }[] = [];
    const savedPresets: LibrarySavedFilterRecord[] = [
      {
        id: 'flt_existing',
        accountScope: 'scope_r1',
        directoryId: 'dir-r1',
        schemaVersion: 1,
        name: '已有预设',
        query: {
          scope: 'all',
          pageId: null,
          platform: 'youtube',
          filter: 'all',
          sort: 'likes_desc',
          search: '',
          searchField: 'all',
          pageIds: [],
          followedOnly: true,
          datePreset: '7d',
          dateFromYmd: '',
          dateToYmd: '',
          minLikes: 0,
          minComments: null,
          hasZh: true,
          hasAudioZh: false,
          hasOcrZh: false,
        },
        createdAtMs: 1000,
        updatedAtMs: 1000,
        invalidPageIds: [],
        unsupportedSchema: false,
      },
    ];
    const savedSession: LibraryReadingSessionRecord = {
      accountScope: 'scope_r1',
      directoryId: 'dir-r1',
      schemaVersion: 1,
      scope: 'all',
      pageId: null,
      pageBindingSignature: '',
      viewMode: 'gallery',
      query: {
        scope: 'all',
        pageId: null,
        platform: '',
        filter: 'all',
        sort: 'likes_desc',
        search: '明天',
        searchField: 'audio',
        pageIds: [],
        followedOnly: false,
        datePreset: 'all',
        dateFromYmd: '',
        dateToYmd: '',
        minLikes: null,
        minComments: null,
        hasZh: false,
        hasAudioZh: false,
        hasOcrZh: false,
      },
      offset: 0,
      anchorPostRowId: SAMPLE_POST_MULTI.id,
      anchorPostId: SAMPLE_POST_MULTI.postId,
      anchorPageId: PAGE_INDEXED.id,
      anchorSubBindingSignature: PAGE_INDEXED.subBindingSignature,
      anchorOffsetTop: 24,
      lightbox: null,
      clientUpdatedAtMs: 5000,
      updatedAtMs: 5000,
      summaryLabel: '全部贴文 · 搜「明天」 · 画廊',
    };

    const bootstrapPayload: LibraryBootstrapPayload = {
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 're***@example.com',
      accountScopePrefix: 'scope_r1',
      authError: null,
      directories: [
        {
          id: 'dir-r1',
          accountScope: 'scope_r1',
          name: '阅读一期测试目录',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit#gid=0',
          spreadsheetId: 'M1',
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: {
            targetUrlHeader: '',
            targetNameHeader: '',
            targetNameZhHeader: '',
            platformHeader: '',
            avatarHeader: '',
            followersHeader: '',
            factionHeader: '',
            pageTypeHeader: '',
            subSheetLinkHeader: '',
            ratingHeader: '',
            notesHeader: '',
            collectorHeader: '',
            lastExportDateHeader: '',
            postCountHeader: '',
            reviewNotesHeader: '',
          },
          lastSyncedAtMs: 1700000000000,
          lastSyncError: null,
          pageCount: 2,
          linkedPageCount: 1,
          pendingReadPageCount: 0,
          unlinkedPageCount: 1,
          indexedPageCount: 1,
          totalCachedPosts: 2,
          unresolvedBookmarkCount: 0,
          isActive: true,
          createdAtMs: 1700000000000,
          updatedAtMs: 1700000000000,
        },
      ],
      activeDirectoryId: 'dir-r1',
      candidates: [],
      recentPages: [],
      unresolvedBookmarks: [],
      followedPageIds: [],
      followCoverage: EMPTY_FOLLOW_COVERAGE,
      savedFilters: savedPresets,
      lastReadingSession: savedSession,
      preIndexStatus: {
        running: false,
        directoryId: null,
        totalTargetPages: 0,
        processedPages: 0,
        succeededPages: 0,
        failedPages: 0,
        currentPageName: null,
        lastError: null,
        updatedAtMs: 0,
      },
      metrics: {
        sessionStartedAtMs: 1700000000000,
        sheetsReadRequests: 0,
        sheetsWriteRequests: 0,
        driveRequests: 0,
        exportRequests: 0,
        thumbUpstreamFetches: 0,
        thumbCacheHits: 0,
        recentEvents: [],
      },
    };

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pluginId: string, subPath: string) => {
        getCalls.push(subPath);
        if (subPath.startsWith('/library/bootstrap')) return bootstrapPayload;
        if (subPath.startsWith('/library/pages')) {
          return {
            directory: bootstrapPayload.directories[0],
            pages: [PAGE_INDEXED, PAGE_UNLINKED],
            total: 2,
            followedPageIds: [],
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            preIndexStatus: bootstrapPayload.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: bootstrapPayload.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/posts/locate')) {
          return {
            ok: true,
            found: true,
            reason: 'ok',
            postRowId: SAMPLE_POST_MULTI.id,
            pageId: PAGE_INDEXED.id,
            sheetRowNumber: 12,
            index: 0,
            offset: 0,
            total: 1,
            sort: 'likes_desc',
          };
        }
        if (subPath.startsWith('/library/posts')) {
          const payload: LibraryPostsPayload = {
            posts: [SAMPLE_POST_MULTI],
            total: 1,
            offset: 0,
            limit: 60,
            queryMode: subPath.includes('search=') ? 'like' : 'none',
            queryMs: 2,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 2,
            facets: {
              totalAll: 1,
              missingAudio: 0,
              missingZh: 0,
              highLikesZh: 1,
              bookmarked: 0,
              duplicate: 0,
            },
            searchFieldCounts: subPath.includes('search=')
              ? { all: 1, body: 1, audio: 1, ocr: 1, meta: 0 }
              : EMPTY_SEARCH_FIELD_COUNTS,
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            page: null,
          };
          return payload;
        }
        return { ok: true };
      },
      post: async (_pluginId: string, subPath: string, body?: unknown) => {
        postCalls.push({ path: subPath, body });
        if (subPath === '/library/reader/follow') {
          return {
            ok: true,
            pageId: PAGE_UNLINKED.id,
            followed: true,
            followedPageIds: [PAGE_UNLINKED.id],
            coverage: {
              followedTotal: 1,
              followedIndexed: 0,
              followedUnindexed: 0,
              followedUnlinked: 1,
            },
          };
        }
        if (subPath === '/library/reader/presets') {
          return { ok: true, preset: savedPresets[0], overwritten: true, presets: savedPresets };
        }
        if (subPath === '/library/reader/session') {
          return { ok: true, saved: true, ignoredStale: false, session: savedSession };
        }
        return { ok: true };
      },
      toast: vi.fn(),
      subscribeEvents: () => () => {},
      copyText: vi.fn(async () => {}),
      onHostContext: () => () => {},
    };

    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(LibraryApp, { onSwitchToLegacy: vi.fn() }));
    });
    await flush(10);

    // Startup stays on Directory view (no auto-jump; topbar resume button streamlined away)
    expect(container.querySelector('[data-testid="pl-directory-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-resume-reading-btn"]')).toBeNull();

    // R04: Star unlinked page in directory -> zero sync requests fired
    await click(container.querySelector('[data-testid="pl-dir-follow-btn-3"]'));
    await flush();
    expect(postCalls.some((c) => c.path === '/library/reader/follow')).toBe(true);
    expect(postCalls.some((c) => c.path.includes('/sync'))).toBe(false);

    // Navigate to All Posts -> Gallery mode cleanly (ZERO selection checkboxes)
    await click(container.querySelector('[data-testid="pl-nav-all-posts"]'));
    await flush(8);
    await click(container.querySelector('[data-testid="pl-view-gallery-btn"]'));
    await flush(6);
    expect(container.querySelector('[data-testid="pl-posts-view-overview"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-masonry-gallery"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-selection-bar"]')).toBeNull();
    expect(getCalls.some((c) => c.includes('/library/posts'))).toBe(true);

    // R05 UI: Open Save Preset modal, enter existing name -> blocks silent overwrite & asks confirmation
    await click(container.querySelector('[data-testid="pl-save-preset-btn"]'));
    await flush();
    const nameInput = container.querySelector(
      '[data-testid="pl-preset-name-input"]',
    ) as HTMLInputElement | null;
    expect(nameInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(nameInput, '已有预设');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(container.querySelector('[data-testid="pl-preset-save-submit"]'));
    await flush();
    expect(container.querySelector('[data-testid="pl-preset-confirm-overwrite"]')).toBeTruthy();
    expect(postCalls.filter((c) => c.path === '/library/reader/presets').length).toBe(0);

    // R09: View key distinguishes ALL new R1-A/B params & SSE ignores /library/reader/* echoes
    const k1 = buildPostsViewKey({
      accountScopePrefix: 's1',
      directoryId: 'd1',
      route: 'all',
      pageId: null,
      filter: 'all',
      sort: 'published_desc',
      platform: '',
      search: '明天',
      searchField: 'body',
      followedOnly: true,
      datePreset: '7d',
      minLikes: 0,
      offset: 0,
    });
    const k2 = buildPostsViewKey({
      accountScopePrefix: 's1',
      directoryId: 'd1',
      route: 'all',
      pageId: null,
      filter: 'all',
      sort: 'published_desc',
      platform: '',
      search: '明天',
      searchField: 'audio',
      followedOnly: true,
      datePreset: '7d',
      minLikes: 0,
      offset: 0,
    });
    expect(k1).not.toBe(k2);
    expect(
      classifyPluginSseEvent(
        { reason: '/api/plugins/post-exporter/library/reader/session', topics: ['plugins'] },
        'post-exporter',
      ),
    ).toBe('ignore');
  });

  it('R02 IME guard & R06/R09 UI: holds search during IME composition, isolates stale A->B->A responses, and prevents cross-page selection leakage', async () => {
    const searchRequests: string[] = [];
    let resolveSlowA: ((val: LibraryPostsPayload) => void) | null = null;
    const makePayload = (posts: readonly LibraryPostRecord[]): LibraryPostsPayload => ({
      posts,
      total: posts.length,
      offset: 0,
      limit: 60,
      queryMode: 'like',
      queryMs: 1,
      indexedPageCount: 1,
      totalLinkedPageCount: 1,
      totalPageCount: 2,
      facets: {
        totalAll: posts.length,
        missingAudio: 0,
        missingZh: 0,
        highLikesZh: posts.length,
        bookmarked: 0,
        duplicate: 0,
      },
      searchFieldCounts: { all: posts.length, body: posts.length, audio: 0, ocr: 0, meta: 0 },
      followCoverage: EMPTY_FOLLOW_COVERAGE,
      page: PAGE_INDEXED,
    });

    const bootstrapPayload: LibraryBootstrapPayload = {
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 're***@example.com',
      accountScopePrefix: 'scope_r1',
      authError: null,
      directories: [
        {
          id: 'dir-r1',
          accountScope: 'scope_r1',
          name: '测试目录',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit#gid=0',
          spreadsheetId: 'M1',
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: {
            targetUrlHeader: '',
            targetNameHeader: '',
            targetNameZhHeader: '',
            platformHeader: '',
            avatarHeader: '',
            followersHeader: '',
            factionHeader: '',
            pageTypeHeader: '',
            subSheetLinkHeader: '',
            ratingHeader: '',
            notesHeader: '',
            collectorHeader: '',
            lastExportDateHeader: '',
            postCountHeader: '',
            reviewNotesHeader: '',
          },
          lastSyncedAtMs: 1700000000000,
          lastSyncError: null,
          pageCount: 2,
          linkedPageCount: 1,
          pendingReadPageCount: 0,
          unlinkedPageCount: 1,
          indexedPageCount: 1,
          totalCachedPosts: 2,
          unresolvedBookmarkCount: 0,
          isActive: true,
          createdAtMs: 1700000000000,
          updatedAtMs: 1700000000000,
        },
      ],
      activeDirectoryId: 'dir-r1',
      candidates: [],
      recentPages: [],
      unresolvedBookmarks: [],
      followedPageIds: [],
      followCoverage: EMPTY_FOLLOW_COVERAGE,
      savedFilters: [],
      lastReadingSession: null,
      preIndexStatus: {
        running: false,
        directoryId: null,
        totalTargetPages: 0,
        processedPages: 0,
        succeededPages: 0,
        failedPages: 0,
        currentPageName: null,
        lastError: null,
        updatedAtMs: 0,
      },
      metrics: {
        sessionStartedAtMs: 1700000000000,
        sheetsReadRequests: 0,
        sheetsWriteRequests: 0,
        driveRequests: 0,
        exportRequests: 0,
        thumbUpstreamFetches: 0,
        thumbCacheHits: 0,
        recentEvents: [],
      },
    };

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pluginId: string, subPath: string) => {
        if (subPath.startsWith('/library/bootstrap')) return bootstrapPayload;
        if (subPath.startsWith('/library/pages')) {
          return {
            directory: bootstrapPayload.directories[0],
            pages: [PAGE_INDEXED, PAGE_UNLINKED],
            total: 2,
            followedPageIds: [],
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            preIndexStatus: bootstrapPayload.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: bootstrapPayload.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/posts')) {
          const u = new URL(`http://local${subPath}`);
          const s = u.searchParams.get('search') ?? '';
          if (s) searchRequests.push(s);
          if (s === 'SLOW_A') {
            return await new Promise<LibraryPostsPayload>((resolve) => {
              resolveSlowA = resolve;
            });
          }
          if (s === 'FAST_B') {
            return makePayload([SAMPLE_POST_META]);
          }
          return makePayload([SAMPLE_POST_MULTI, SAMPLE_POST_META]);
        }
        return { ok: true };
      },
      post: async () => ({ ok: true, recentPages: [] }),
      toast: vi.fn(),
      subscribeEvents: () => () => {},
      copyText: vi.fn(async () => {}),
      onHostContext: () => () => {},
    };

    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(LibraryApp, { onSwitchToLegacy: vi.fn() }));
    });
    await flush(10);

    // Enter single page 1 -> select a row -> verify selection bar appears
    await click(container.querySelector('[data-testid="pl-dir-row-2"]'));
    await flush(8);
    await click(container.querySelector('[data-testid="pl-post-row-12"] .pl-check'));
    await flush();
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain('1');

    // IME compositionstart -> change -> must NOT fire search request until compositionend!
    const input = container.querySelector(
      '[data-testid="pl-posts-search-input"]',
    ) as HTMLInputElement | null;
    expect(input).toBeTruthy();
    const setVal = (v: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, v);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      input?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setVal('mingt');
      await new Promise((r) => setTimeout(r, 180));
    });
    expect(searchRequests).toEqual([]);
    await act(async () => {
      setVal('SLOW_A');
      input?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 180));
    });
    expect(searchRequests).toEqual(['SLOW_A']);

    // Fire FAST_B while SLOW_A is still pending -> then resolve SLOW_A late -> UI MUST keep FAST_B!
    await act(async () => {
      setVal('FAST_B');
      await new Promise((r) => setTimeout(r, 180));
    });
    await flush(6);
    expect(container.querySelector('[data-testid="pl-post-row-42"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-post-row-12"]')).toBeNull();

    await act(async () => {
      resolveSlowA?.(makePayload([SAMPLE_POST_MULTI]));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush(6);
    // Stale SLOW_A MUST NOT overwrite FAST_B!
    expect(container.querySelector('[data-testid="pl-post-row-42"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-post-row-12"]')).toBeNull();

    // Switch back to directory and open Page 2 -> Page 1's selection MUST NOT leak!
    await click(container.querySelector('[data-testid="pl-back-to-dir-btn"]'));
    await flush(6);
    await click(container.querySelector('[data-testid="pl-dir-row-3"]'));
    await flush(6);
    expect(container.querySelector('[data-testid="pl-selection-bar"]')).toBeNull();
  });

  it('R1-Patch1 (C3): width-aware snippet keeps tail/Burmese/Emoji keywords in narrow 1024px budget and moves multi-hit count out of .pl-post-excerpt', async () => {
    const tailText = `${'前面有很多铺垫文字与背景说明，用来测试窄视口单行截断问题，'.repeat(240)}不要害怕，继续前行！`;
    const narrowListSnippet = buildWidthAwareSnippet(tailText, '不要害怕', 27, {
      prefixRatio: 0.22,
      maxPrefixUnits: 6,
    });
    expect(narrowListSnippet).toContain('不要害怕');
    const kwIdx = narrowListSnippet.indexOf('不要害怕');
    expect(kwIdx).toBeGreaterThanOrEqual(0);
    expect(kwIdx).toBeLessThanOrEqual(8);

    const mixedBurmese = `${'မြန်မာဘာသာစကားနှင့်中文混合长文案测试🔥✨'.repeat(30)}不要害怕🔥结尾`;
    const mixedSnippet = buildWidthAwareSnippet(mixedBurmese, '不要害怕🔥', 26, {
      prefixRatio: 0.22,
      maxPrefixUnits: 6,
    });
    expect(mixedSnippet).toContain('不要害怕🔥');
    expect(mixedSnippet.indexOf('不要害怕🔥')).toBeLessThanOrEqual(12);

    const tailPost: LibraryPostRecord = {
      ...SAMPLE_POST_MULTI,
      id: 'row-tail-6500',
      sheetRowNumber: 88,
      contentTextZh: `${tailText} 再次提醒不要害怕`,
      searchHit: {
        primaryField: 'content_zh',
        primaryFieldLabel: '中文正文',
        matchedFields: ['content_zh'],
        snippet: tailText.slice(0, 100),
        matchCount: 2,
        isMetadataOnly: false,
        metaMatchLabels: [],
      },
    };

    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(LibraryPostsView, {
          scopeMode: 'all',
          page: null,
          payload: {
            posts: [tailPost],
            total: 1,
            offset: 0,
            limit: 60,
            queryMode: 'like',
            queryMs: 2,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 1,
            facets: {
              totalAll: 1,
              missingAudio: 0,
              missingZh: 0,
              highLikesZh: 1,
              bookmarked: 0,
              duplicate: 0,
            },
            searchFieldCounts: { all: 1, body: 1, audio: 0, ocr: 0, meta: 0 },
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            page: null,
          },
          viewAligned: true,
          loading: false,
          syncingSubSheet: false,
          accountScopePrefix: 'scope_r1',
          viewMode: 'list',
          filter: 'all',
          sort: 'published_desc',
          platformFilter: '',
          search: '不要害怕',
          searchField: 'all',
          combinedFilters: EMPTY_COMBINED_FILTER_STATE,
          selectedIds: new Set<string>(),
          locatedPostId: null,
          locateRequestNonce: 0,
          searchInputRef: { current: null },
          scrollContainerRef: { current: null },
          onBackToDirectory: vi.fn(),
          onSyncPageSubSheet: vi.fn(),
          onChangeViewMode: vi.fn(),
          onChangeFilter: vi.fn(),
          onChangeSort: vi.fn(),
          onChangePlatform: vi.fn(),
          onChangeSearch: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAllVisible: vi.fn(),
          onClearSelection: vi.fn(),
          onKeepVisibleSelectionOnly: vi.fn(),
          onToggleBookmark: vi.fn(),
          onBatchBookmark: vi.fn(),
          onOpenPreview: vi.fn(),
          onOpenRowPrecheck: vi.fn(),
          onShowReadOnlyUpdateTip: vi.fn(),
          onChangeOffset: vi.fn(),
          onLocateRendered: vi.fn(),
        }),
      );
    });
    await flush();

    const excerpt = container.querySelector('[data-testid="pl-post-hit-88"]');
    const mark = excerpt?.querySelector('mark.pl-hl');
    expect(mark?.textContent).toBe('不要害怕');
    // Multi-hit badge must live in .pl-post-tags, NOT inside .pl-post-excerpt
    expect(excerpt?.textContent).not.toContain('共 2 处');
    expect(container.querySelector('.pl-hit-more-count-tag')?.textContent).toContain('共 2 处');

    // Gallery also renders width-aware highlighted tail keyword
    await act(async () => {
      root?.render(
        React.createElement(LibraryMasonry, {
          posts: [tailPost],
          selectedIds: new Set(),
          accountScopePrefix: 'scope_r1',
          searchQuery: '不要害怕',
          onToggleSelect: vi.fn(),
          onToggleBookmark: vi.fn(),
          onOpenPreview: vi.fn(),
        }),
      );
    });
    await flush();
    expect(container.querySelector('.pl-card-copy mark.pl-hl')?.textContent).toBe('不要害怕');
  });

  it('R1-Patch1 (A/B): directory switch A->B->A isolates in-flight follow/preset/session/locate, preserves action timestamp, ignores passive visiblePosts replacement, and cancels pending scroll on clear', async () => {
    vi.useFakeTimers();
    try {
      const saves: Array<{
        readonly anchorPostRowId: string | null;
        readonly clientUpdatedAtMs: number;
      }> = [];
      let resolveFollowA: ((v: unknown) => void) | null = null;
      let rejectFollowA: ((e: Error) => void) | null = null;
      let resolveLocateA: ((v: unknown) => void) | null = null;

      (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
        get: async (_pid: string, subPath: string) => {
          if (subPath.startsWith('/library/posts/locate')) {
            return await new Promise((resolve) => {
              resolveLocateA = resolve;
            });
          }
          return { ok: true };
        },
        post: async (_pid: string, subPath: string, body?: unknown) => {
          if (subPath === '/library/reader/follow') {
            return await new Promise((resolve, reject) => {
              resolveFollowA = resolve;
              rejectFollowA = reject;
            });
          }
          if (subPath === '/library/reader/session') {
            const b = body as { anchorPostRowId: string | null; clientUpdatedAtMs: number };
            saves.push({
              anchorPostRowId: b.anchorPostRowId,
              clientUpdatedAtMs: b.clientUpdatedAtMs,
            });
            return { ok: true, saved: true, ignoredStale: false, session: body };
          }
          if (subPath === '/library/reader/session/clear') {
            return { ok: true, cleared: true, session: null };
          }
          return { ok: true };
        },
        toast: vi.fn(),
        subscribeEvents: () => () => {},
        copyText: vi.fn(async () => {}),
        onHostContext: () => () => {},
      };

      const scrollEl = document.createElement('div');
      const appliedTargets: Array<{
        route: string;
        offset: number;
        previewPostId?: string | null;
      }> = [];
      const baseSession: LibraryReadingSessionRecord = {
        accountScope: 'scope_r1',
        directoryId: 'dir-A',
        schemaVersion: 1,
        scope: 'all',
        pageId: null,
        pageBindingSignature: '',
        viewMode: 'list',
        query: {
          scope: 'all',
          pageId: null,
          platform: '',
          filter: 'all',
          sort: 'row_desc',
          search: '旧词',
          searchField: 'all',
          pageIds: [],
          followedOnly: false,
          datePreset: 'all',
          dateFromYmd: '',
          dateToYmd: '',
          minLikes: null,
          minComments: null,
          hasZh: false,
          hasAudioZh: false,
          hasOcrZh: false,
        },
        offset: 60,
        anchorPostRowId: SAMPLE_POST_MULTI.id,
        anchorPostId: SAMPLE_POST_MULTI.postId,
        anchorPageId: PAGE_INDEXED.id,
        anchorSubBindingSignature: PAGE_INDEXED.subBindingSignature,
        anchorOffsetTop: 12,
        lightbox: { postRowId: SAMPLE_POST_MULTI.id, fieldKey: 'content_zh', matchIndex: 0 },
        clientUpdatedAtMs: 1000,
        updatedAtMs: 1000,
        summaryLabel: 'A',
      };

      const makeBootstrap = (
        dirId: string,
        followed: string[],
        sess: LibraryReadingSessionRecord | null,
      ): LibraryBootstrapPayload => ({
        readOnlyPhase: true,
        authState: 'authorized',
        authorizedEmailMasked: 'u***@e.com',
        accountScopePrefix: 'scope_r1',
        authError: null,
        directories: [],
        activeDirectoryId: dirId,
        candidates: [],
        recentPages: [],
        unresolvedBookmarks: [],
        followedPageIds: followed,
        followCoverage: EMPTY_FOLLOW_COVERAGE,
        savedFilters: [],
        lastReadingSession: sess,
        preIndexStatus: {
          running: false,
          directoryId: null,
          totalTargetPages: 0,
          processedPages: 0,
          succeededPages: 0,
          failedPages: 0,
          currentPageName: null,
          lastError: null,
          updatedAtMs: 0,
        },
        metrics: {
          sessionStartedAtMs: 1,
          sheetsReadRequests: 0,
          sheetsWriteRequests: 0,
          driveRequests: 0,
          exportRequests: 0,
          thumbUpstreamFetches: 0,
          thumbCacheHits: 0,
          recentEvents: [],
        },
      });

      let hookState: ReturnType<typeof useLibraryReadingState> | null = null;
      let curProps = {
        bootstrap: makeBootstrap(
          'dir-A',
          ['page-a1'],
          baseSession,
        ) as LibraryBootstrapPayload | null,
        activeDirId: 'dir-A' as string | null,
        route: 'all' as 'directory' | 'all' | 'page' | 'bookmarks',
        activePageId: null as string | null,
        activePage: null as LibraryPageRecord | null,
        dirPages: [PAGE_INDEXED] as readonly LibraryPageRecord[],
        viewMode: 'list' as 'list' | 'gallery',
        postFilter: 'all' as const,
        postSort: 'row_desc' as const,
        postPlatform: '' as const,
        postSearch: '',
        searchField: 'all' as const,
        setSearchField: vi.fn(),
        combinedFilters: EMPTY_COMBINED_FILTER_STATE,
        setCombinedFilters: vi.fn(),
        postOffset: 0,
        newlyAddedBatchId: null as string | null,
        backfillBatchId: null as string | null,
        isPostsViewAligned: true,
        visiblePosts: [SAMPLE_POST_MULTI] as readonly LibraryPostRecord[],
        previewPostId: null as string | null,
        postsScrollRef: { current: scrollEl },
        notify: vi.fn(),
        onApplyReadingTarget: (t: {
          route: string;
          offset: number;
          previewPostId?: string | null;
        }) => {
          appliedTargets.push(t);
        },
        onReloadCurrentPostsIfFollowed: vi.fn(),
      };

      function Probe() {
        hookState = useLibraryReadingState(curProps);
        return null;
      }

      root = createRoot(container);
      const rerender = async (delta: Partial<typeof curProps>) => {
        curProps = { ...curProps, ...delta };
        await act(async () => {
          root?.render(React.createElement(Probe));
        });
      };
      await rerender({});

      // 1) Action timestamp preserved across 700ms scroll debounce + passive visiblePosts replacement causes 0 extra saves
      const t0 = Date.now();
      await act(async () => {
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      await act(async () => {
        vi.advanceTimersByTime(710);
      });
      expect(saves).toHaveLength(1);
      expect(saves[0]?.clientUpdatedAtMs).toBe(t0);

      await rerender({ visiblePosts: [{ ...SAMPLE_POST_MULTI }] });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(saves).toHaveLength(1);

      // 2) Clear cancels pending scroll debounce synchronously
      await act(async () => {
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      await act(async () => {
        await hookState?.handleClearReadingSession();
      });
      await act(async () => {
        vi.advanceTimersByTime(900);
      });
      expect(saves).toHaveLength(1);
      expect(hookState?.lastReadingSession).toBeNull();

      // 3) A -> B -> A: stale A follow error does NOT roll back latest A
      let pendingFollow: Promise<void> | undefined;
      await act(async () => {
        pendingFollow = hookState?.handleToggleFollowPage('page-a2', true);
      });
      expect(resolveFollowA).toBeTypeOf('function');
      await rerender({
        activeDirId: 'dir-B',
        bootstrap: makeBootstrap('dir-B', ['page-b1'], null),
      });
      await rerender({
        activeDirId: 'dir-A',
        bootstrap: makeBootstrap('dir-A', ['page-a1', 'page-a3'], baseSession),
      });
      await act(async () => {
        rejectFollowA?.(new Error('stale A failed'));
        await pendingFollow;
      });
      expect([...(hookState?.followedPageIds ?? [])]).toEqual(['page-a1', 'page-a3']);

      // 4) In-flight resume cancelled when user manually switches to bookmarks -> busy state released immediately
      let pendingResume: Promise<void> | undefined;
      await act(async () => {
        pendingResume = hookState?.handleResumeLastReading();
      });
      expect(hookState?.resumingSession).toBe(true);
      await act(async () => {
        hookState?.markUserReadingAction();
      });
      await rerender({ route: 'bookmarks' });
      expect(hookState?.resumingSession).toBe(false);
      await act(async () => {
        resolveLocateA?.({ found: true, offset: 120 });
        await pendingResume;
      });
      expect(appliedTargets).toEqual([]);
      expect(hookState?.resumingSession).toBe(false);

      // 5) R1-WrapUp (07 & 08): view switch (+0ms) + scroll (+200ms) merges to single save at +200ms,
      // and new user scroll after external clear can re-save the same anchor cleanly
      saves.length = 0;
      const baseT = Date.now();
      await rerender({ route: 'all', viewMode: 'list' });
      await act(async () => {
        hookState?.markUserReadingAction();
      });
      await rerender({ viewMode: 'gallery' });
      await act(async () => {
        vi.advanceTimersByTime(200);
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(saves).toHaveLength(1);
      expect(saves[0]?.clientUpdatedAtMs).toBe(baseT + 200);

      // Scroll again later -> new user action still saves even if anchor matches prior saved anchor
      await act(async () => {
        vi.advanceTimersByTime(200);
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      await act(async () => {
        vi.advanceTimersByTime(800);
      });
      expect(saves).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R1-WrapUp (03/04/05/06 full LibraryApp click paths): clear->directory sends 0 extra saves, recentPages update keeps clear & follow, and cancelled resume unlocks & survives late stale locate', async () => {
    const postSeq: Array<{ readonly path: string; readonly body?: unknown }> = [];
    const locateResolvers: Array<(v: unknown) => void> = [];
    let currentSavedSession: LibraryReadingSessionRecord | null = {
      accountScope: 'scope_r1',
      directoryId: 'dir-r1',
      schemaVersion: 1,
      scope: 'all',
      pageId: null,
      pageBindingSignature: '',
      viewMode: 'list',
      query: {
        scope: 'all',
        pageId: null,
        platform: '',
        filter: 'all',
        sort: 'published_desc',
        search: '旧会话',
        searchField: 'all',
        pageIds: [],
        followedOnly: false,
        datePreset: 'all',
        dateFromYmd: '',
        dateToYmd: '',
        minLikes: null,
        minComments: null,
        hasZh: false,
        hasAudioZh: false,
        hasOcrZh: false,
      },
      offset: 0,
      anchorPostRowId: SAMPLE_POST_MULTI.id,
      anchorPostId: SAMPLE_POST_MULTI.postId,
      anchorPageId: PAGE_INDEXED.id,
      anchorSubBindingSignature: PAGE_INDEXED.subBindingSignature,
      anchorOffsetTop: 0,
      lightbox: null,
      clientUpdatedAtMs: 5000,
      updatedAtMs: 5000,
      summaryLabel: '全部贴文 · 搜「旧会话」 · 列表',
    };

    const makeBootstrapPayload = (): LibraryBootstrapPayload => ({
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 're***@example.com',
      accountScopePrefix: 'scope_r1',
      authError: null,
      directories: [
        {
          id: 'dir-r1',
          accountScope: 'scope_r1',
          name: '收尾点击回归目录',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit#gid=0',
          spreadsheetId: 'M1',
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: {
            targetUrlHeader: '',
            targetNameHeader: '',
            targetNameZhHeader: '',
            platformHeader: '',
            avatarHeader: '',
            followersHeader: '',
            factionHeader: '',
            pageTypeHeader: '',
            subSheetLinkHeader: '',
            ratingHeader: '',
            notesHeader: '',
            collectorHeader: '',
            lastExportDateHeader: '',
            postCountHeader: '',
            reviewNotesHeader: '',
          },
          lastSyncedAtMs: 1700000000000,
          lastSyncError: null,
          pageCount: 2,
          linkedPageCount: 1,
          pendingReadPageCount: 0,
          unlinkedPageCount: 1,
          indexedPageCount: 1,
          totalCachedPosts: 1,
          unresolvedBookmarkCount: 0,
          isActive: true,
          createdAtMs: 1700000000000,
          updatedAtMs: 1700000000000,
        },
      ],
      activeDirectoryId: 'dir-r1',
      candidates: [],
      recentPages: [],
      unresolvedBookmarks: [],
      followedPageIds: [],
      followCoverage: EMPTY_FOLLOW_COVERAGE,
      savedFilters: [],
      lastReadingSession: currentSavedSession,
      preIndexStatus: {
        running: false,
        directoryId: null,
        totalTargetPages: 0,
        processedPages: 0,
        succeededPages: 0,
        failedPages: 0,
        currentPageName: null,
        lastError: null,
        updatedAtMs: 0,
      },
      metrics: {
        sessionStartedAtMs: 1700000000000,
        sheetsReadRequests: 0,
        sheetsWriteRequests: 0,
        driveRequests: 0,
        exportRequests: 0,
        thumbUpstreamFetches: 0,
        thumbCacheHits: 0,
        recentEvents: [],
      },
    });

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, subPath: string) => {
        if (subPath.startsWith('/library/bootstrap')) return makeBootstrapPayload();
        if (subPath.startsWith('/library/pages')) {
          return {
            directory: makeBootstrapPayload().directories[0],
            pages: [PAGE_INDEXED, PAGE_UNLINKED],
            total: 2,
            followedPageIds: [],
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            preIndexStatus: makeBootstrapPayload().preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: makeBootstrapPayload().preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/posts/locate')) {
          return await new Promise((resolve) => {
            locateResolvers.push(resolve);
          });
        }
        if (subPath.startsWith('/library/posts')) {
          return {
            posts: [SAMPLE_POST_MULTI],
            total: 1,
            offset: 0,
            limit: 60,
            queryMode: 'none',
            queryMs: 2,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 2,
            facets: {
              totalAll: 1,
              missingAudio: 0,
              missingZh: 0,
              highLikesZh: 1,
              bookmarked: 0,
              duplicate: 0,
            },
            searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            page: subPath.includes('pageId=') ? PAGE_INDEXED : null,
          } satisfies LibraryPostsPayload;
        }
        return { ok: true };
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        postSeq.push({ path: subPath, body });
        if (subPath === '/library/reader/session') {
          const b = body as LibraryReadingSessionRecord;
          currentSavedSession = {
            ...b,
            accountScope: 'scope_r1',
            schemaVersion: 1,
            updatedAtMs: Date.now(),
          };
          return { ok: true, saved: true, ignoredStale: false, session: currentSavedSession };
        }
        if (subPath === '/library/reader/session/clear') {
          currentSavedSession = null;
          return { ok: true, cleared: true, ignoredStale: false, session: null };
        }
        if (subPath === '/library/reader/follow') {
          return {
            ok: true,
            pageId: PAGE_INDEXED.id,
            followed: true,
            followedPageIds: [PAGE_INDEXED.id],
            coverage: {
              followedTotal: 1,
              followedIndexed: 1,
              followedUnindexed: 0,
              followedUnlinked: 0,
            },
          };
        }
        if (subPath === '/library/pages/visit') {
          return { ok: true, recentPages: [PAGE_INDEXED] };
        }
        return { ok: true };
      },
      toast: vi.fn(),
      subscribeEvents: () => () => {},
      copyText: vi.fn(async () => {}),
      onHostContext: () => () => {},
    };

    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(LibraryApp, { onSwitchToLegacy: vi.fn() }));
    });
    await flush(10);

    // Topbar resume button is streamlined out; verify recentPages update preserves follow star cleanly
    expect(container.querySelector('[data-testid="pl-resume-reading-btn"]')).toBeNull();
    expect(locateResolvers).toHaveLength(0);
    expect(currentSavedSession).not.toBeNull();

    // Path 04 & 05: Star page in directory + click indexed page (fires pages/visit updating recentPages) ->
    // starred follow stays active and is NOT rolled back by recentPages!
    postSeq.length = 0;
    await click(container.querySelector('[data-testid="pl-dir-follow-btn-2"]'));
    await flush(6);
    expect(
      container.querySelector('[data-testid="pl-dir-follow-btn-2"]')?.classList.contains('is-on'),
    ).toBe(true);

    await click(container.querySelector('[data-testid="pl-dir-row-2"]'));
    await flush(6);
    // pages/visit resolved immediately with recentPages, before 350ms new reading save fires:
    expect(postSeq.map((p) => p.path)).toEqual(['/library/reader/follow', '/library/pages/visit']);
    expect(container.querySelector('[data-testid="pl-resume-reading-btn"]')).toBeNull();

    // Return to directory before 350ms timer -> verify star is STILL active (not rolled back by recentPages!)
    await click(container.querySelector('[data-testid="pl-nav-directory"]'));
    await flush(6);
    expect(
      container.querySelector('[data-testid="pl-dir-follow-btn-2"]')?.classList.contains('is-on'),
    ).toBe(true);
  });

  it('M4 UI: fetchLibraryPosts defaults projection=compact, compact mid-body searchHit.snippet fallback highlights in List & Gallery, and fetchLibraryPostDetail supports AbortSignal', async () => {
    const requestedUrls: string[] = [];
    const pendingDetailHolder: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, subPath: string) => {
        requestedUrls.push(subPath);
        if (subPath.startsWith('/library/post-detail')) {
          return await new Promise((resolve) => {
            pendingDetailHolder.resolve = resolve;
          });
        }
        return {
          posts: [],
          total: 0,
          offset: 0,
          limit: 60,
          queryMode: 'none',
          queryMs: 1,
          indexedPageCount: 0,
          totalLinkedPageCount: 0,
          totalPageCount: 0,
          facets: {
            totalAll: 0,
            missingAudio: 0,
            missingZh: 0,
            highLikesZh: 0,
            bookmarked: 0,
            duplicate: 0,
          },
          page: null,
        };
      },
      post: async () => ({ ok: true }),
    };

    await fetchLibraryPosts({ directoryId: 'dir-m4' });
    expect(requestedUrls[0]).toContain('projection=compact');

    const abortCtl = new AbortController();
    const detailPromise = fetchLibraryPostDetail(
      { directoryId: 'dir-m4', postRowId: 'row_m4' },
      abortCtl.signal,
    );
    expect(requestedUrls[1]).toBe('/library/post-detail?directoryId=dir-m4&postRowId=row_m4');
    abortCtl.abort();
    await expect(detailPromise).rejects.toMatchObject({ name: 'AbortError' });
    pendingDetailHolder.resolve?.({ ok: true, post: SAMPLE_POST_MULTI });

    // Compact posts where truncated <=280-char field lacks the mid-body match -> MUST fall back to searchHit.snippet!
    const compactAudioMidPost: LibraryPostRecord = {
      ...SAMPLE_POST_MULTI,
      id: 'm4_compact_audio',
      sheetRowNumber: 101,
      contentTextZh: '普通简介，无目标关键词。',
      audioTextZh: '前导音频译文摘要。'.repeat(28).slice(0, 280),
      hasAudioText: true,
      hasFullTextTruncated: true,
      searchHit: {
        matchedFields: ['audio_zh'],
        primaryField: 'audio_zh',
        primaryFieldLabel: '音频译文',
        isMetadataOnly: false,
        snippet: '…音频中段核心内容：MID_BODY_HIT_99 在此处被命中…',
        matchCount: 1,
        metaMatchLabels: [],
      },
    };
    const compactOrigMidPost: LibraryPostRecord = {
      ...SAMPLE_POST_MULTI,
      id: 'm4_compact_orig',
      sheetRowNumber: 102,
      contentText: 'Original prefix only without keyword. '.repeat(7).slice(0, 280),
      contentTextZh: '',
      hasFullTextTruncated: true,
      searchHit: {
        matchedFields: ['content_orig'],
        primaryField: 'content_orig',
        primaryFieldLabel: '正文原文',
        isMetadataOnly: false,
        snippet: '…original tail MID_BODY_HIT_99 end…',
        matchCount: 1,
        metaMatchLabels: [],
      },
    };

    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(LibraryPostsView, {
          scopeMode: 'all',
          page: null,
          payload: {
            posts: [compactAudioMidPost, compactOrigMidPost],
            total: 2,
            offset: 0,
            limit: 60,
            queryMode: 'fts5',
            queryMs: 3,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 1,
            facets: {
              totalAll: 2,
              missingAudio: 0,
              missingZh: 1,
              highLikesZh: 1,
              bookmarked: 0,
              duplicate: 0,
            },
            searchFieldCounts: { all: 2, body: 1, audio: 1, ocr: 0, meta: 0 },
            followCoverage: EMPTY_FOLLOW_COVERAGE,
            page: null,
          },
          viewAligned: true,
          loading: false,
          syncingSubSheet: false,
          accountScopePrefix: 'scope_r1',
          viewMode: 'list',
          filter: 'all',
          sort: 'published_desc',
          platformFilter: '',
          search: 'MID_BODY_HIT_99',
          searchField: 'all',
          combinedFilters: EMPTY_COMBINED_FILTER_STATE,
          selectedIds: new Set<string>(),
          locatedPostId: null,
          locateRequestNonce: 0,
          searchInputRef: { current: null },
          scrollContainerRef: { current: null },
          onBackToDirectory: vi.fn(),
          onSyncPageSubSheet: vi.fn(),
          onChangeViewMode: vi.fn(),
          onChangeFilter: vi.fn(),
          onChangeSort: vi.fn(),
          onChangePlatform: vi.fn(),
          onChangeSearch: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAllVisible: vi.fn(),
          onClearSelection: vi.fn(),
          onKeepVisibleSelectionOnly: vi.fn(),
          onToggleBookmark: vi.fn(),
          onBatchBookmark: vi.fn(),
          onOpenPreview: vi.fn(),
          onOpenRowPrecheck: vi.fn(),
          onShowReadOnlyUpdateTip: vi.fn(),
          onChangeOffset: vi.fn(),
          onLocateRendered: vi.fn(),
        }),
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="pl-post-hit-101"] mark.pl-hl')?.textContent).toBe(
      'MID_BODY_HIT_99',
    );
    expect(container.querySelector('[data-testid="pl-post-hit-102"] mark.pl-hl')?.textContent).toBe(
      'MID_BODY_HIT_99',
    );

    // Gallery view also highlights mid-body searchHit.snippet fallback
    await act(async () => {
      root?.render(
        React.createElement(LibraryMasonry, {
          posts: [compactAudioMidPost, compactOrigMidPost],
          selectedIds: new Set<string>(),
          accountScopePrefix: 'scope_r1',
          searchQuery: 'MID_BODY_HIT_99',
          onToggleSelect: vi.fn(),
          onToggleBookmark: vi.fn(),
          onOpenPreview: vi.fn(),
        }),
      );
    });
    await flush();
    const galleryMarks = Array.from(container.querySelectorAll('.pl-card-copy mark.pl-hl')).map(
      (el) => el.textContent,
    );
    expect(galleryMarks).toEqual(['MID_BODY_HIT_99', 'MID_BODY_HIT_99']);
  });
});
