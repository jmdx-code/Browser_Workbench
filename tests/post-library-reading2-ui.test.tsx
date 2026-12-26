// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryLightbox } from '../plugins/post-exporter/ui/library-lightbox.js';
import { LibraryCollectionsView } from '../plugins/post-exporter/ui/library-collections-view.js';
import { LibraryCollectionDetailModal } from '../plugins/post-exporter/ui/library-collection-detail-modal.js';
import { LibraryCollectionFolderModal } from '../plugins/post-exporter/ui/library-collection-folder-modal.js';
import { LibraryPostsView } from '../plugins/post-exporter/ui/library-posts-view.js';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import {
  DEFAULT_COLLECTION_QUERY,
  useLibraryCollections,
} from '../plugins/post-exporter/ui/use-library-collections.js';
import type {
  LibraryBootstrapPayload,
  LibraryPageRecord,
  LibraryPostsPayload,
} from '../plugins/post-exporter/ui/library-api.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
} from '../plugins/post-exporter/ui/library-reading-api.js';
import {
  captureScopedFieldSelection,
  sha256HexUtf8,
} from '../plugins/post-exporter/ui/library-selection-utils.js';
import type { LibraryPostRecord } from '../plugins/post-exporter/ui/library-api.js';
import type {
  CollectionFolderRecord,
  CollectionItemDetailRecord,
  CollectionItemSummaryRecord,
} from '../plugins/post-exporter/ui/library-collections-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  activeHost = host;
  activeRoot = root;
  act(() => {
    root.render(element);
  });
  return host;
}

function rerenderMounted(element: React.ReactElement): void {
  if (!activeRoot) throw Error('No mounted root');
  act(() => {
    activeRoot?.render(element);
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function byTestId(host: HTMLElement, id: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${id}"]`);
  if (!el) throw Error(`Missing data-testid="${id}"`);
  return el as HTMLElement;
}

function makePost(overrides: Partial<LibraryPostRecord> = {}): LibraryPostRecord {
  return {
    id: overrides.id ?? 'row_p1',
    directoryId: 'dir_1',
    pageId: 'pg_1',
    pageName: '山野日记',
    pageNameZh: '山野日记',
    pageAvatarUrl: '',
    subSheetTitle: '贴文库',
    subBindingSignature: 'sub1:gid:0',
    sheetRowNumber: overrides.sheetRowNumber ?? 5,
    platform: 'youtube',
    postId: overrides.postId ?? 'YT_1001',
    postUrl: 'https://youtube.com/watch?v=YT_1001',
    publishedAtText: '2026-12-10',
    publishedAtEpochMs: 1_765_324_800_000,
    hasThumb: overrides.hasThumb ?? true,
    likesCount: 520,
    commentsCount: 44,
    sharesCount: null,
    viewsCount: 9800,
    contentText: overrides.contentText ?? 'Original body text line 1\nline 2',
    contentTextZh:
      overrides.contentTextZh ??
      '不要害怕改变。\n第二段补充说明🙏🏻မင်္ဂလာပါ\n再次重复：不要害怕改变。',
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: overrides.audioTextZh ?? '音频译文开场金句',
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
    identityKind: 'exact_id',
    matchStatus: 'unique',
    bookmarked: overrides.bookmarked ?? false,
    ...(overrides.updatedAtMs !== undefined ? { updatedAtMs: overrides.updatedAtMs } : {}),
    ...(overrides.hasAudioText !== undefined ? { hasAudioText: overrides.hasAudioText } : {}),
    ...(overrides.hasOcrText !== undefined ? { hasOcrText: overrides.hasOcrText } : {}),
    ...(overrides.hasFullTextTruncated !== undefined
      ? { hasFullTextTruncated: overrides.hasFullTextTruncated }
      : {}),
  };
}

function makeSummaryItem(
  overrides: Partial<CollectionItemSummaryRecord> = {},
): CollectionItemSummaryRecord {
  return {
    id: overrides.id ?? 'col_copy_1',
    directoryId: 'dir_1',
    directoryNameSnapshot: '母表',
    directoryArchived: false,
    itemType: overrides.itemType ?? 'copy',
    originKind: 'current',
    sourceRecordId: 'row_p1',
    pageId: 'pg_1',
    pageName: '山野日记',
    subBindingSignature: 'sub1:gid:0',
    platform: 'youtube',
    exactPostId: 'YT_1001',
    postUrl: 'https://youtube.com/watch?v=YT_1001',
    publishedAtText: '2026-12-10',
    publishedAtEpochMs: 1_765_324_800_000,
    historicalRowNumber: 5,
    sourceField: 'content_zh',
    sourceFieldLabel: '中文正文',
    isFullField: false,
    contentHash: 'hash_old',
    startOffset: 0,
    endOffset: 7,
    excerptText: '不要害怕改变。',
    hasContext: true,
    visualStorageKind: 'source_ref',
    hasVisualSource: true,
    assetId: null,
    assetAvailable: false,
    legacyStatus: 'active',
    legacyLabel: '',
    note: overrides.note ?? '',
    folderIds: overrides.folderIds ?? [],
    folderNames: overrides.folderNames ?? [],
    collectedAtMs: 1_765_400_000_000,
    updatedAtMs: 1_765_400_000_000,
    sourceStatus: overrides.sourceStatus ?? 'available',
    sourceChanged: overrides.sourceChanged ?? false,
  };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeHost) {
    activeHost.remove();
    activeHost = null;
  }
  window.getSelection()?.removeAllRanges();
  delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
});

describe('Reading Phase 2 UI regressions (C02, C03, C04, C05, C08, C09)', () => {
  it('C03: DOM Range selection captures 2nd duplicate sentence across <mark> nodes, backward selection, Emoji+Burmese, and rejects cross-field without degrading', async () => {
    const fullZh = '不要害怕改变。\n过渡🙏🏻မင်္ဂလာပါ\n再次：不要害怕改变。';
    const post = makePost({ contentTextZh: fullZh, contentText: 'Second field original' });
    const onSaveCopyClip = vi.fn(async () => ({
      ok: true,
      item: makeSummaryItem(),
      alreadyExisted: false,
    }));
    const onNotify = vi.fn();

    const host = mount(
      <LibraryLightbox
        post={post}
        index={0}
        total={1}
        accountScopePrefix="abc12345"
        searchQuery="不要害怕"
        searchField="body"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={onSaveCopyClip}
        onLocateInSubSheet={vi.fn()}
        onNotify={onNotify}
      />,
    );

    const copyPane = byTestId(host, 'pl-lightbox-copy-pane');
    const zhBody = copyPane.querySelector('[data-copy-field-body="content_zh"]') as HTMLElement;
    const origBody = copyPane.querySelector('[data-copy-field-body="content_orig"]') as HTMLElement;
    expect(zhBody).toBeTruthy();
    expect(origBody).toBeTruthy();

    // Verify search highlight created two <mark> nodes
    const marks = zhBody.querySelectorAll('mark');
    expect(marks.length).toBe(2);

    const secondMarkText = marks[1]?.firstChild ?? null;
    const afterSecondMark = marks[1]?.nextSibling ?? null;
    if (!secondMarkText || !afterSecondMark) throw Error('Expected mark text nodes');

    // 1) Select 2nd occurrence across <mark> + trailing text
    const range2 = document.createRange();
    range2.setStart(secondMarkText, 0);
    range2.setEnd(afterSecondMark, 3);
    const sel = window.getSelection();
    act(() => {
      sel?.removeAllRanges();
      sel?.addRange(range2);
      copyPane.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    const captured2 = captureScopedFieldSelection(copyPane, {
      content_zh: fullZh,
      content_orig: 'Second field original',
    });
    expect(captured2.kind).toBe('valid');
    if (captured2.kind === 'valid') {
      expect(captured2.field).toBe('content_zh');
      expect(captured2.selectedText).toBe('不要害怕改变。');
      expect(captured2.startOffset).toBe(fullZh.lastIndexOf('不要害怕改变。'));
      expect(captured2.endOffset).toBe(fullZh.length);
    }

    const clipBtn = byTestId(host, 'pl-clip-btn-content_zh');
    expect(clipBtn.textContent).toContain('收藏选段');
    await click(clipBtn);
    expect(onSaveCopyClip).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceRecordId: 'row_p1',
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: fullZh.lastIndexOf('不要害怕改变。'),
        endOffset: fullZh.length,
        selectedText: '不要害怕改变。',
        expectedContentHash: sha256HexUtf8(fullZh),
      }),
    );

    // 2) Cross-field selection (content_zh -> content_orig) -> warning shown & clip disabled (NEVER degrades!)
    const origFirst = origBody.firstChild;
    if (!origFirst) throw Error('Expected orig text node');
    const crossRange = document.createRange();
    crossRange.setStart(secondMarkText, 0);
    crossRange.setEnd(origFirst, 5);
    act(() => {
      sel?.removeAllRanges();
      sel?.addRange(crossRange);
      copyPane.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(byTestId(host, 'pl-lightbox-cross-field-warn')).toBeTruthy();
    expect((byTestId(host, 'pl-clip-btn-content_zh') as HTMLButtonElement).disabled).toBe(true);
  });

  it('C08 & C09 UI: switching posts clears stale selection; local_copy requires explicit unchecked rights confirmation', async () => {
    const post1 = makePost({ id: 'p_one', contentTextZh: '第一条的选段文本' });
    const post2 = makePost({ id: 'p_two', contentTextZh: '第二条全新文本' });
    const onSaveVisual = vi.fn(async () => ({
      ok: true,
      item: makeSummaryItem({ itemType: 'visual' }),
      alreadyExisted: false,
      localCopySaved: true,
      localCopyError: null,
    }));

    const host = mount(
      <LibraryLightbox
        post={post1}
        index={0}
        total={2}
        accountScopePrefix="abc12345"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={vi.fn(async () => null)}
        onSaveVisualItem={onSaveVisual}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // Select text on post1
    const pane = byTestId(host, 'pl-lightbox-copy-pane');
    const body1 = pane.querySelector('[data-copy-field-body="content_zh"]') as HTMLElement;
    const body1First = body1.firstChild;
    if (!body1First) throw Error('Expected body1 text node');
    const r = document.createRange();
    r.setStart(body1First, 0);
    r.setEnd(body1First, 4);
    act(() => {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(r);
      pane.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(byTestId(host, 'pl-clip-btn-content_zh').textContent).toContain('收藏选段');

    // Open local_copy confirmation: button disabled until rights checkbox checked
    await click(byTestId(host, 'pl-lightbox-save-visual-local-toggle'));
    const confirmBtn = byTestId(host, 'pl-lightbox-save-visual-local-confirm') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    await click(byTestId(host, 'pl-lightbox-rights-checkbox'));
    expect(confirmBtn.disabled).toBe(false);
    await click(confirmBtn);
    expect(onSaveVisual).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceRecordId: 'p_one',
        saveLocalCopy: true,
        rightsConfirmed: true,
      }),
    );

    // Switch to post2 -> stale selection MUST clear back to "收藏全文"
    rerenderMounted(
      <LibraryLightbox
        post={post2}
        index={1}
        total={2}
        accountScopePrefix="abc12345"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={vi.fn(async () => null)}
        onSaveVisualItem={onSaveVisual}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(byTestId(host, 'pl-clip-btn-content_zh').textContent).toBe('收藏全文');
  });

  it('C04 & C05 UI: DetailModal displays old vs new diff, disables jump on needs_check, confirms delete when noted; FolderModal assigns safely', async () => {
    const detail: CollectionItemDetailRecord = {
      ...makeSummaryItem({
        note: '重要备注',
        sourceChanged: true,
        sourceStatus: 'needs_check',
        folderIds: ['f1', 'f2'],
        folderNames: ['夹1', '夹2'],
      }),
      snapshotFullText: '前缀上下文。不要害怕改变。后缀上下文。',
      startOffset: 6,
      endOffset: 13,
      contextBefore: '前缀上下文。',
      contextAfter: '后缀上下文。',
      postSnapshot: null,
      currentFieldText: '重译后的最新正文内容',
      currentFieldHash: 'new_hash',
      currentLivePostExists: true,
      currentLiveRowNumber: 12,
      currentLivePageName: '山野日记',
      currentLiveHasThumb: false,
      currentLiveThumbAvailableInCache: false,
      sourceStatusMessage: '原专页子表已改绑，来源待核对，已禁用按旧行号跳转',
      canLocateInLibrary: false,
      canLocateExactTextInCurrent: false,
    };

    const onDeleteItem = vi.fn(async () => ({ deleted: true }));
    const host1 = mount(
      <LibraryCollectionDetailModal
        item={detail}
        accountScopePrefix="abc12345"
        onClose={vi.fn()}
        onUpdateNote={vi.fn(async () => makeSummaryItem())}
        onDeleteItem={onDeleteItem}
        onOpenFolders={vi.fn()}
        onLocateSource={vi.fn()}
        onSaveCopyClip={vi.fn(async () => null)}
        onSaveVisualItem={vi.fn(async () => null)}
        onNotify={vi.fn()}
      />,
    );

    expect(byTestId(host1, 'plc-detail-saved-text').textContent).toBe('不要害怕改变。');
    expect(byTestId(host1, 'plc-detail-diff-badge').textContent).toContain('与收藏时不同');
    expect((byTestId(host1, 'plc-detail-locate-btn') as HTMLButtonElement).disabled).toBe(true);

    // First click on delete opens impact confirmation because note & >1 folders exist
    await click(byTestId(host1, 'plc-detail-delete-btn'));
    expect(byTestId(host1, 'plc-detail-delete-confirm')).toBeTruthy();
    expect(onDeleteItem).not.toHaveBeenCalled();
    await click(byTestId(host1, 'plc-detail-delete-confirm-btn'));
    expect(onDeleteItem).toHaveBeenCalledWith('col_copy_1');

    // Unmount and test FolderModal
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
    activeHost?.remove();
    activeHost = null;

    const folders: CollectionFolderRecord[] = [
      {
        id: 'f1',
        directoryId: 'dir_1',
        directoryArchived: false,
        name: '开场钩子',
        itemCount: 2,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ];
    const onSetMembership = vi.fn(async () => makeSummaryItem({ folderIds: ['f1'] }));
    const host2 = mount(
      <LibraryCollectionFolderModal
        mode="assign"
        item={makeSummaryItem({ folderIds: [] })}
        folders={folders}
        onClose={vi.fn()}
        onCreateFolder={vi.fn(async () => null)}
        onRenameFolder={vi.fn(async () => null)}
        onDeleteFolder={vi.fn(async () => true)}
        onSetMembership={onSetMembership}
        onNotify={vi.fn()}
      />,
    );
    await click(byTestId(host2, 'plc-folder-check-f1'));
    expect(onSetMembership).toHaveBeenCalledWith('f1', 'col_copy_1', true);
  });

  it('C10 full LibraryApp round-trip: mid-scroll collection -> 查看库内原贴 -> 返回我的收藏 restores tab, folder, search, sort & scrollTop with 0 sheet syncs', async () => {
    const page1: LibraryPageRecord = {
      id: 'pg_1',
      accountScope: 'scope_c10',
      directoryId: 'dir_1',
      sheetRowNumber: 2,
      platform: 'youtube',
      pageName: '山野日记',
      pageNameZh: '山野日记',
      pageUrl: 'https://youtube.com/@mountain',
      canonicalPageKey: 'youtube:mountain',
      avatarUrl: '',
      hasAvatar: false,
      followersRaw: '12万',
      followersCount: 120000,
      faction: '',
      pageType: 'KOL',
      subSheetUrl: 'https://docs.google.com/spreadsheets/d/sub1/edit#gid=0',
      subSheetSpreadsheetId: 'sub1',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      subBindingSignature: 'sub1:gid:0',
      bindingGeneration: 1,
      rating: '',
      notes: '',
      collector: '',
      masterLastExportDate: '',
      masterPostCount: 1,
      masterPostCountRaw: '1',
      reviewNotes: '',
      lastSheetSyncedAtMs: 1000,
      lastCrawlSucceededAtMs: null,
      subLastSyncedAtMs: 1000,
      subLastSyncError: null,
      subIndexedState: 'indexed',
      cachedPostCount: 1,
      cachedUniquePostCount: 1,
      duplicateRowCount: 0,
      latestPostPublishedAtIso: '2026-12-10',
      latestPostPublishedAtMs: 1_765_324_800_000,
      missingAudioCount: 0,
      missingZhCount: 0,
      updatedAtMs: 1000,
    };
    const post1 = makePost({
      id: 'row_p1',
      hasThumb: false,
      contentTextZh: '不要害怕改变。这是库内原文。',
    });
    const folder1: CollectionFolderRecord = {
      id: 'f_hook',
      directoryId: 'dir_1',
      directoryArchived: false,
      name: '开场钩子',
      itemCount: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const copySummary = makeSummaryItem({
      id: 'ccopy_1',
      folderIds: ['f_hook'],
      folderNames: ['开场钩子'],
      excerptText: '不要害怕改变。',
    });
    const copyDetail: CollectionItemDetailRecord = {
      ...copySummary,
      snapshotFullText: '不要害怕改变。这是库内原文。',
      startOffset: 0,
      endOffset: 7,
      contextBefore: '',
      contextAfter: '这是库内原文。',
      postSnapshot: null,
      currentFieldText: '不要害怕改变。这是库内原文。',
      currentFieldHash: sha256HexUtf8('不要害怕改变。这是库内原文。'),
      currentLivePostExists: true,
      currentLiveRowNumber: 5,
      currentLivePageName: '山野日记',
      currentLiveHasThumb: true,
      currentLiveThumbAvailableInCache: false,
      sourceStatusMessage: '库内原贴可定位',
      canLocateInLibrary: true,
      canLocateExactTextInCurrent: true,
    };

    const bootstrapPayload: LibraryBootstrapPayload = {
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 'te***@example.com',
      accountScopePrefix: 'abc12345',
      authError: null,
      directories: [
        {
          id: 'dir_1',
          accountScope: 'scope_c10',
          name: '测试母表',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/m1/edit',
          spreadsheetId: 'm1',
          sheetGid: 0,
          sheetName: '目录',
          columnMapping: {
            platform: 'A',
            pageName: 'B',
            pageNameZh: '',
            pageUrl: 'C',
            avatarUrl: '',
            followers: '',
            faction: '',
            pageType: '',
            subSheetUrl: 'D',
            rating: '',
            notes: '',
            collector: '',
            lastExportDate: '',
            postCount: '',
            reviewNotes: '',
          },
          lastSyncedAtMs: 1000,
          lastSyncError: null,
          pageCount: 1,
          linkedPageCount: 1,
          pendingReadPageCount: 0,
          unlinkedPageCount: 0,
          indexedPageCount: 1,
          totalCachedPosts: 1,
          unresolvedBookmarkCount: 0,
          isActive: true,
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
      ],
      activeDirectoryId: 'dir_1',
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
        sessionStartedAtMs: 1000,
        sheetsReadRequests: 0,
        sheetsWriteRequests: 0,
        driveRequests: 0,
        exportRequests: 0,
        thumbUpstreamFetches: 0,
        thumbCacheHits: 0,
        recentEvents: [],
      },
    };

    const postsPayload: LibraryPostsPayload = {
      ok: true,
      page: page1,
      posts: [post1],
      total: 1,
      offset: 0,
      limit: 60,
      facets: {
        all: 1,
        missingAudio: 0,
        missingZh: 0,
        highLikesZh: 0,
        bookmarked: 0,
        duplicate: 0,
      },
      searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
      followCoverage: EMPTY_FOLLOW_COVERAGE,
    };

    const requestedUrls: string[] = [];
    const mockClient = {
      get: vi.fn(async (_pluginId: string, url: string) => {
        requestedUrls.push(url);
        if (url.startsWith('/library/bootstrap')) return bootstrapPayload;
        if (url.startsWith('/library/pages')) return { ok: true, pages: [page1] };
        if (url.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: bootstrapPayload.preIndexStatus,
            writeBatches: [],
            quarantineRecords: [],
            unsettledIntentCount: 0,
          };
        }
        if (url.startsWith('/library/posts/locate')) {
          return { ok: true, found: true, offset: 0, index: 0, sheetRowNumber: 5 };
        }
        if (url.startsWith('/library/posts')) return postsPayload;
        if (url.startsWith('/library/collections/summary')) {
          return {
            ok: true,
            directoryId: 'dir_1',
            counts: { post: 0, copy: 1, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [folder1],
            unfiledCount: 0,
            archivedDirectories: [],
          };
        }
        if (url.startsWith('/library/collections/items')) {
          return {
            ok: true,
            items: [copySummary],
            total: 1,
            offset: 0,
            limit: 60,
            queryMs: 2,
            counts: { post: 0, copy: 1, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [folder1],
            unfiledCount: 0,
            archivedDirectories: [],
          };
        }
        if (url.startsWith('/library/collections/item')) {
          return { ok: true, item: copyDetail };
        }
        return { ok: true };
      }),
      post: vi.fn(async () => ({ ok: true })),
      copyText: vi.fn(async () => true),
      subscribeEvents: vi.fn(() => () => {}),
      onEvent: vi.fn(() => () => {}),
      getServiceMatrix: vi.fn(async () => ({ profiles: [], checkedAtMs: 0 })),
    };
    (window as unknown as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = mockClient;

    const host = mount(<LibraryApp onSwitchToLegacy={vi.fn()} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Navigate to "我的收藏" -> switch to "文案" tab -> select folder "开场钩子" -> scroll mid-page
    await click(byTestId(host, 'pl-nav-bookmarks'));
    await click(byTestId(host, 'plc-tab-copy'));
    await click(byTestId(host, 'plc-folder-chip-f_hook'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const scrollEl = byTestId(host, 'plc-cards-scroll');
    scrollEl.scrollTop = 360;

    // Open card detail -> click "查看库内原贴"
    await click(byTestId(host, 'plc-card-ccopy_1'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await click(byTestId(host, 'plc-detail-locate-btn'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Verify we landed on page view with return banner and Lightbox open, and ZERO sub-sheet sync calls!
    expect(byTestId(host, 'plc-return-bar')).toBeTruthy();
    expect(requestedUrls.some((u) => u.includes('/sync'))).toBe(false);

    // Click "返回我的收藏" -> MUST restore 文案 tab, folder f_hook, and scrollTop 360!
    await click(byTestId(host, 'plc-return-btn'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(byTestId(host, 'plc-tab-copy').className).toContain('is-active');
    expect(byTestId(host, 'plc-folder-chip-f_hook').className).toContain('is-active');
    expect(byTestId(host, 'plc-cards-scroll').scrollTop).toBe(360);
  });

  it('Patch1 Group D (Cases 15/16 + long tail + post-switch guard): exact offset highlight on 2nd/3rd occurrence, postRowId isolation & whitespace-only rejection', async () => {
    const repeated = `${'前导长文案铺垫。'.repeat(700)}湖面起雾。中间过渡段。湖面起雾。再隔一段。湖面起雾。`;
    const secondStart = repeated.indexOf('湖面起雾', repeated.indexOf('湖面起雾') + 4);
    const secondEnd = secondStart + 4;
    const postA = makePost({ id: 'row_dup_a', contentTextZh: repeated, hasThumb: false });
    const postB = makePost({ id: 'row_dup_b', contentTextZh: repeated, hasThumb: false });
    const onSaveCopyClip = vi.fn(async () => null);

    // Case 15: exact 2nd occurrence at ~5,600 chars highlighted precisely, NOT 1st occurrence!
    const host = mount(
      <LibraryLightbox
        post={postA}
        index={0}
        total={2}
        accountScopePrefix="acc_p1"
        collectionLocate={{
          postRowId: postA.id,
          field: 'content_zh',
          startOffset: secondStart,
          endOffset: secondEnd,
          exactText: '湖面起雾',
          notice: null,
        }}
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={onSaveCopyClip}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    const bodyEl = host.querySelector('[data-copy-field-body="content_zh"]');
    const activeMark = bodyEl?.querySelector('mark.is-active');
    expect(activeMark?.textContent).toBe('湖面起雾');
    const prefixRange = document.createRange();
    if (bodyEl && activeMark) {
      prefixRange.selectNodeContents(bodyEl);
      prefixRange.setEndBefore(activeMark);
    }
    expect(prefixRange.toString().length).toBe(secondStart);

    // Switching to an unrelated post B MUST NOT inherit postA's collection highlight!
    rerenderMounted(
      <LibraryLightbox
        post={postB}
        index={1}
        total={2}
        accountScopePrefix="acc_p1"
        collectionLocate={{
          postRowId: postA.id,
          field: 'content_zh',
          startOffset: secondStart,
          endOffset: secondEnd,
          exactText: '湖面起雾',
          notice: '旧贴提示',
        }}
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={onSaveCopyClip}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(host.querySelector('[data-testid="pl-collection-locate-mark"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-lightbox-collection-notice"]')).toBeNull();

    // Case 16: non-collapsed whitespace-only selection "   " rejected with 0 calls (NEVER degrades to full-field!)
    const wsPost = makePost({ id: 'row_ws', contentTextZh: '左   右', hasThumb: false });
    rerenderMounted(
      <LibraryLightbox
        post={wsPost}
        index={0}
        total={1}
        accountScopePrefix="acc_p1"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onSaveCopyClip={onSaveCopyClip}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    const wsBody = host.querySelector('[data-copy-field-body="content_zh"]');
    const wsTextNode = wsBody?.firstChild;
    expect(wsTextNode).toBeTruthy();
    if (wsTextNode) {
      const range = document.createRange();
      range.setStart(wsTextNode, 1);
      range.setEnd(wsTextNode, 4);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'));
      });
    }
    expect(
      host.querySelector('[data-testid="pl-lightbox-cross-field-warn"]')?.textContent,
    ).toContain('空白');
    await click(byTestId(host, 'pl-clip-btn-content_zh'));
    expect(onSaveCopyClip).not.toHaveBeenCalled();
  });

  it('Patch1 Group A/C UI (Cases 11/12/13 + A->B->A late-fail + whole-post studio & empty state)', async () => {
    // 1. Unfiltered empty bookmarks state renders "还没有整贴收藏" WITHOUT dead "清空筛选条件" button
    const emptyHost = mount(
      <LibraryPostsView
        scopeMode="bookmarks"
        page={null}
        payload={{
          ok: true,
          page: null,
          posts: [],
          total: 0,
          offset: 0,
          limit: 60,
          indexedPageCount: 2,
          totalLinkedPageCount: 2,
          totalPageCount: 2,
          queryMode: 'sql',
          queryMs: 1,
          facets: {
            totalAll: 0,
            missingAudio: 0,
            missingZh: 0,
            highLikesZh: 0,
            bookmarked: 0,
            duplicate: 0,
          },
          searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
          followCoverage: EMPTY_FOLLOW_COVERAGE,
        }}
        viewAligned
        loading={false}
        syncingSubSheet={false}
        accountScopePrefix="acc_p1"
        viewMode="list"
        filter="bookmarked"
        sort="published_desc"
        platformFilter=""
        search=""
        selectedIds={new Set()}
        locatedPostId={null}
        locateRequestNonce={0}
        searchInputRef={{ current: null }}
        scrollContainerRef={{ current: null }}
        onBackToDirectory={vi.fn()}
        onSyncPageSubSheet={vi.fn()}
        onChangeViewMode={vi.fn()}
        onChangeFilter={vi.fn()}
        onChangeSort={vi.fn()}
        onChangePlatform={vi.fn()}
        onChangeSearch={vi.fn()}
        onClearAllFilters={vi.fn()}
        onToggleSelect={vi.fn()}
        onToggleSelectAllVisible={vi.fn()}
        onClearSelection={vi.fn()}
        onKeepVisibleSelectionOnly={vi.fn()}
        onToggleBookmark={vi.fn()}
        onBatchBookmark={vi.fn()}
        onOpenPreview={vi.fn()}
        onOpenRowPrecheck={vi.fn()}
        onShowReadOnlyUpdateTip={vi.fn()}
        onChangeOffset={vi.fn()}
        onLocateRendered={vi.fn()}
      />,
    );
    expect(byTestId(emptyHost, 'pl-empty-bookmarks').textContent).toContain('还没有整贴收藏');
    expect(emptyHost.querySelector('[data-testid="pl-empty-clear-filters-btn"]')).toBeNull();
    act(() => {
      activeRoot?.unmount();
    });
    emptyHost.remove();

    // 2. Whole-post "按收藏管理" studio view + Detail Modal live diff ("收藏时" vs "当前正文")
    const wholePostItem = makeSummaryItem({
      id: 'col_post_1',
      itemType: 'post',
      sourceField: '',
      sourceFieldLabel: '',
      excerptText: '旧版整贴快照文案',
      sourceChanged: true,
      folderIds: ['f1', 'f2'],
      folderNames: ['爆款选题', '开场钩子'],
    });
    const wholePostDetail: CollectionItemDetailRecord = {
      ...wholePostItem,
      snapshotFullText: null,
      startOffset: 0,
      endOffset: 0,
      contextBefore: '',
      contextAfter: '',
      postSnapshot: {
        contentTextZh: '旧版整贴快照文案',
        contentText: 'Old body',
        audioTextZh: '',
        ocrTextZh: '',
      },
      currentFieldText: '重译后的最新正文内容',
      currentFieldHash: sha256HexUtf8('重译后的最新正文内容'),
      currentLivePostExists: true,
      currentLiveRowNumber: 5,
      currentLivePageName: '山野日记',
      currentLiveHasThumb: false,
      currentLiveThumbAvailableInCache: false,
      sourceStatusMessage: '库内原贴可定位',
      canLocateInLibrary: true,
      canLocateExactTextInCurrent: false,
    };
    const onUpdateQuery = vi.fn();
    const studioHost = mount(
      <LibraryCollectionsView
        query={{ ...DEFAULT_COLLECTION_QUERY, itemType: 'post', postViewMode: 'studio' }}
        counts={{ post: 1, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 }}
        folders={[
          {
            id: 'f1',
            directoryId: 'dir_1',
            directoryArchived: false,
            name: '爆款选题',
            itemCount: 1,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        ]}
        unfiledCount={0}
        archivedDirectories={[]}
        items={[wholePostItem]}
        total={1}
        pageLimit={60}
        loading={false}
        errorMsg={null}
        accountScopePrefix="acc_p1"
        unresolvedBookmarks={[]}
        scrollBodyRef={{ current: null }}
        hasActiveDirectory
        onUpdateQuery={onUpdateQuery}
        onOpenDetail={vi.fn()}
        onOpenFolderAssign={vi.fn()}
        onOpenFolderManager={vi.fn()}
        onNotify={vi.fn()}
        wholePostChildren={<div>legacy</div>}
      />,
    );
    expect(byTestId(studioHost, 'plc-post-mode-studio').className).toContain('is-active');
    expect(byTestId(studioHost, 'plc-folder-shelf')).toBeTruthy();
    expect(byTestId(studioHost, 'plc-card-col_post_1').textContent).toContain('爆款选题');
    act(() => {
      activeRoot?.unmount();
    });
    studioHost.remove();

    const detailHost = mount(
      <LibraryCollectionDetailModal
        item={wholePostDetail}
        accountScopePrefix="acc_p1"
        onClose={vi.fn()}
        onUpdateNote={vi.fn(async () => wholePostItem)}
        onDeleteItem={vi.fn(async () => ({}))}
        onOpenFolders={vi.fn()}
        onLocateSource={vi.fn()}
        onSaveCopyClip={vi.fn(async () => null)}
        onSaveVisualItem={vi.fn(async () => null)}
        onNotify={vi.fn()}
      />,
    );
    expect(byTestId(detailHost, 'plc-detail-saved-text').textContent).toContain('旧版整贴快照文案');
    expect(byTestId(detailHost, 'plc-detail-diff-badge').textContent).toContain('与收藏时不同');
    expect(byTestId(detailHost, 'plc-detail-live-compare').textContent).toContain(
      '重译后的最新正文内容',
    );
    act(() => {
      activeRoot?.unmount();
    });
    detailHost.remove();

    // 3. A -> B -> A + first-request late failure MUST NOT overwrite newer A state (Case 12/13 extension)
    let rejectFirst: ((err: Error) => void) | null = null;
    let callNum = 0;
    const mockClient = {
      get: vi.fn(async (_pid: string, url: string) => {
        callNum += 1;
        if (callNum === 1) {
          return await new Promise((_res, rej) => {
            rejectFirst = rej;
          });
        }
        return {
          ok: true,
          directoryId: url.includes('directoryId=dir_B') ? 'dir_B' : 'dir_A',
          items: [makeSummaryItem({ id: `it_${callNum}`, excerptText: `ok_${callNum}` })],
          total: 1,
          counts: { post: 0, copy: 1, visual: 0, unresolvedPost: 0, archivedTotal: 1 },
          folders: [],
          unfiledCount: 1,
          archivedDirectories: [
            {
              directoryId: 'dir_arch',
              directoryName: '已移除旧目录',
              totalCount: 1,
              postCount: 0,
              copyCount: 1,
              visualCount: 0,
              latestCollectedAtMs: 1000,
            },
          ],
        };
      }),
      post: vi.fn(async () => ({ ok: true })),
    };
    (window as unknown as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = mockClient;

    let latestHook: ReturnType<typeof useLibraryCollections> | null = null;
    function HookProbe({ dirId }: { readonly dirId: string | null }) {
      latestHook = useLibraryCollections({
        activeDirectoryId: dirId,
        accountScopePrefix: 'acc_p1',
        isBookmarksRoute: true,
        onNotify: vi.fn(),
      });
      return null;
    }
    const probeHost = mount(<HookProbe dirId="dir_A" />);
    rerenderMounted(<HookProbe dirId="dir_B" />);
    rerenderMounted(<HookProbe dirId="dir_A" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      rejectFirst?.(new Error('LATE_FIRST_FAIL'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestHook?.errorMsg).toBeNull();

    // Case 11: deleting last directory (dirId = null) STILL loads archivedDirectories!
    rerenderMounted(<HookProbe dirId={null} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestHook?.archivedDirectories.length).toBe(1);
    expect(latestHook?.counts.archivedTotal).toBe(1);
    act(() => {
      activeRoot?.unmount();
    });
    probeHost.remove();
  });

  it('WrapUp Group A & C UI (Cases 02/03/06/07/08): upgrade conflict clears checkbox; live-compare blocks spaces & lost selection without degrading to full-field while preserving explicit full save', async () => {
    // 1. Group A UI: failed visual upgrade clears rightsChecked & closes confirmation panel!
    const visSummary = makeSummaryItem({
      id: 'cvis_wrap_1',
      itemType: 'visual',
      visualStorageKind: 'source_ref',
      visualIdentity: 'cover:aaa111',
      hasVisualSource: true,
      visualSourceChanged: false,
      collectedAtMs: 1_762_000_000_000,
    });
    const visDetail: CollectionItemDetailRecord = {
      ...visSummary,
      visualIdentity: 'cover:aaa111',
      collectedAtMs: 1_762_000_000_000,
      snapshotFullText: null,
      contextBefore: '',
      contextAfter: '',
      postSnapshot: null,
      currentFieldText: null,
      currentFieldHash: null,
      currentLivePostExists: true,
      currentLiveRowNumber: 2,
      currentLivePageName: '山野日记',
      currentLiveHasThumb: true,
      currentLiveThumbAvailableInCache: true,
      sourceStatusMessage: '库内原贴可定位',
      canLocateInLibrary: true,
      canLocateExactTextInCurrent: false,
    };
    const onSaveVisualItem = vi.fn(async () => {
      throw new Error('VISUAL_VERSION_CHANGED');
    });
    const onNotifyVis = vi.fn();
    const visHost = mount(
      <LibraryCollectionDetailModal
        item={visDetail}
        accountScopePrefix="acc_wrap"
        onClose={vi.fn()}
        onUpdateNote={vi.fn(async () => visSummary)}
        onDeleteItem={vi.fn(async () => ({}))}
        onOpenFolders={vi.fn()}
        onLocateSource={vi.fn()}
        onSaveCopyClip={vi.fn(async () => null)}
        onSaveVisualItem={onSaveVisualItem}
        onNotify={onNotifyVis}
      />,
    );
    await click(byTestId(visHost, 'plc-detail-upgrade-local-btn'));
    await click(byTestId(visHost, 'plc-detail-rights-checkbox'));
    await click(byTestId(visHost, 'plc-detail-upgrade-local-confirm'));
    expect(onSaveVisualItem).toHaveBeenCalledWith(
      expect.objectContaining({
        upgradeItemId: 'cvis_wrap_1',
        expectedVisualIdentity: 'cover:aaa111',
        expectedCollectedAtMs: 1_762_000_000_000,
        saveLocalCopy: true,
        rightsConfirmed: true,
      }),
    );
    expect(onNotifyVis).toHaveBeenCalledWith('VISUAL_VERSION_CHANGED');
    // Confirmation panel closed & checkbox reset so stale confirmation cannot be reused!
    expect(visHost.querySelector('[data-testid="plc-detail-rights-checkbox"]')).toBeNull();
    act(() => {
      activeRoot?.unmount();
    });
    visHost.remove();

    // 2. Group C UI: spaces rejected, lost selection rejected (0 submit), explicit full save works!
    const copySummary = makeSummaryItem({
      id: 'ccopy_wrap_1',
      itemType: 'copy',
      sourceField: 'content_zh',
      sourceFieldLabel: '中文正文',
      excerptText: '旧版收藏句',
      sourceChanged: true,
    });
    const copyDetail: CollectionItemDetailRecord = {
      ...copySummary,
      snapshotFullText: '旧版收藏句完整原文',
      startOffset: 0,
      endOffset: 5,
      contextBefore: '',
      contextAfter: '完整原文',
      postSnapshot: null,
      currentFieldText: '左   右侧正文',
      currentFieldHash: sha256HexUtf8('左   右侧正文'),
      currentLivePostExists: true,
      currentLiveRowNumber: 2,
      currentLivePageName: '山野日记',
      currentLiveHasThumb: false,
      currentLiveThumbAvailableInCache: false,
      sourceStatusMessage: '库内原贴可定位',
      canLocateInLibrary: true,
      canLocateExactTextInCurrent: false,
    };
    const clipCalls: unknown[] = [];
    const copyHost = mount(
      <LibraryCollectionDetailModal
        item={copyDetail}
        accountScopePrefix="acc_wrap"
        onClose={vi.fn()}
        onUpdateNote={vi.fn(async () => copySummary)}
        onDeleteItem={vi.fn(async () => ({}))}
        onOpenFolders={vi.fn()}
        onLocateSource={vi.fn()}
        onSaveCopyClip={async (arg) => {
          clipCalls.push(arg);
          return null;
        }}
        onSaveVisualItem={vi.fn(async () => null)}
        onNotify={vi.fn()}
      />,
    );
    const liveBody = copyHost.querySelector(
      '[data-testid="plc-detail-live-compare"] [data-copy-field-body]',
    );
    expect(liveBody?.firstChild).toBeTruthy();

    // 2a. Spaces-only selection -> warning shown, button disabled, 0 submissions
    const rSpaces = document.createRange();
    if (liveBody?.firstChild) {
      rSpaces.setStart(liveBody.firstChild, 1);
      rSpaces.setEnd(liveBody.firstChild, 4);
    }
    await act(async () => {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(rSpaces);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(byTestId(copyHost, 'plc-detail-live-sel-warn').textContent).toContain('空白');
    await click(byTestId(copyHost, 'plc-detail-save-live-btn'));
    expect(clipCalls.length).toBe(0);

    // 2b. Valid selection -> lost selection (even with duplicate selectionchange!) -> 0 submissions!
    const rValid = document.createRange();
    if (liveBody?.firstChild) {
      rValid.setStart(liveBody.firstChild, 4);
      rValid.setEnd(liveBody.firstChild, 6);
    }
    await act(async () => {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(rValid);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(byTestId(copyHost, 'plc-detail-save-live-btn').textContent).toContain('选段 (2字)');
    await act(async () => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(byTestId(copyHost, 'plc-detail-save-live-btn').textContent).toBe('选区无效');
    await click(byTestId(copyHost, 'plc-detail-save-live-btn'));
    expect(clipCalls.length).toBe(0);

    // 2c. Explicit "另存当前全文" button saves full field intentionally while old snapshot stays intact!
    await click(byTestId(copyHost, 'plc-detail-save-live-full-btn'));
    expect(clipCalls.length).toBe(1);
    expect(clipCalls[0]).toMatchObject({ isFullField: true, sourceField: 'content_zh' });
    expect(byTestId(copyHost, 'plc-detail-saved-text').textContent).toBe('旧版收藏句');
    act(() => {
      activeRoot?.unmount();
    });
    copyHost.remove();
  });

  it('M4 Lightbox UI: renders compact preview immediately, hydrates full text/OCR/audio via /library/post-detail, caches hits, and isolates post switch & close abort', async () => {
    const compactPost1 = makePost({
      id: 'm4_lb_1',
      contentTextZh: '第一条预览前缀内容...',
      contentText: 'Preview orig 1...',
      ocrText: '',
      ocrTextZh: '',
      audioText: '',
      audioTextZh: '音频前导摘要...',
      hasFullTextTruncated: true,
      hasAudioText: true,
      hasOcrText: true,
      updatedAtMs: 5001,
    });
    const fullPost1: LibraryPostRecord = {
      ...compactPost1,
      contentTextZh: '第一条完整中文正文内容，含尾部关键词 DETAIL_TAIL_1。',
      contentText: 'Full original body 1 with tail.',
      ocrText: 'RAW_OCR_FULL_1',
      ocrTextZh: '完整画面文字识别内容 1',
      audioText: 'RAW_AUDIO_FULL_1',
      audioTextZh: '完整音频转写译文 1，包含 DETAIL_TAIL_1。',
      hasFullTextTruncated: false,
    };
    const compactPost2 = makePost({
      id: 'm4_lb_2',
      contentTextZh: '第二条预览前缀内容...',
      ocrTextZh: '',
      audioTextZh: '',
      hasFullTextTruncated: true,
      updatedAtMs: 5002,
    });
    const fullPost2: LibraryPostRecord = {
      ...compactPost2,
      contentTextZh: '第二条完整中文正文，绝不能被第一条迟到响应覆盖。',
      ocrTextZh: '第二条完整画面文字',
      audioTextZh: '第二条完整音频译文',
      hasFullTextTruncated: false,
    };
    const shortPost3 = makePost({
      id: 'm4_lb_3',
      contentTextZh: '短贴文无需再次请求详情',
      hasFullTextTruncated: false,
      updatedAtMs: 5003,
    });

    const detailCalls: string[] = [];
    const resolvers: {
      post1: ((val: unknown) => void) | null;
      post2: ((val: unknown) => void) | null;
      post4: ((val: unknown) => void) | null;
    } = { post1: null, post2: null, post4: null };
    const mockClient = {
      get: vi.fn(async (_pid: string, subPath: string) => {
        detailCalls.push(subPath);
        if (subPath.includes('postRowId=m4_lb_1')) {
          return await new Promise((resolve) => {
            resolvers.post1 = resolve;
          });
        }
        if (subPath.includes('postRowId=m4_lb_2')) {
          return await new Promise((resolve) => {
            resolvers.post2 = resolve;
          });
        }
        if (subPath.includes('postRowId=m4_lb_4')) {
          return await new Promise((resolve) => {
            resolvers.post4 = resolve;
          });
        }
        return { ok: true, post: fullPost2 };
      }),
      post: vi.fn(async () => ({ ok: true })),
      copyText: vi.fn(async () => true),
      subscribeEvents: vi.fn(() => () => {}),
      onHostContext: vi.fn(() => () => {}),
      toast: vi.fn(),
    };
    (window as unknown as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = mockClient;

    // 1. Open on compactPost1 -> renders preview immediately and starts fetching detail
    const host = mount(
      <LibraryLightbox
        post={compactPost1}
        index={0}
        total={3}
        accountScopePrefix="acc_m4"
        searchQuery="DETAIL_TAIL_1"
        searchField="all"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(byTestId(host, 'pl-lightbox-detail-loading')).toBeTruthy();
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '第一条预览前缀内容',
    );
    expect(detailCalls).toEqual(['/library/post-detail?directoryId=dir_1&postRowId=m4_lb_1']);

    // 2. Switch to compactPost2 BEFORE post1 resolves -> aborts/ignores post1, fetches post2
    rerenderMounted(
      <LibraryLightbox
        post={compactPost2}
        index={1}
        total={3}
        accountScopePrefix="acc_m4"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toEqual([
      '/library/post-detail?directoryId=dir_1&postRowId=m4_lb_1',
      '/library/post-detail?directoryId=dir_1&postRowId=m4_lb_2',
    ]);

    // Late resolution of post1 MUST NOT overwrite post2!
    await act(async () => {
      resolvers.post1?.({ ok: true, post: fullPost1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '第二条预览前缀内容',
    );
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).not.toContain('DETAIL_TAIL_1');

    // Resolve post2 -> full text/OCR/audio transcripts appear
    await act(async () => {
      resolvers.post2?.({ ok: true, post: fullPost2 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="pl-lightbox-detail-loading"]')).toBeNull();
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '第二条完整中文正文',
    );
    expect(byTestId(host, 'pl-lightbox-sec-ocr').textContent).toContain('第二条完整画面文字');
    expect(byTestId(host, 'pl-lightbox-sec-audio').textContent).toContain('第二条完整音频译文');

    // 3. Switch to shortPost3 (hasFullTextTruncated: false) -> 0 detail requests
    rerenderMounted(
      <LibraryLightbox
        post={shortPost3}
        index={2}
        total={3}
        accountScopePrefix="acc_m4"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toHaveLength(2);
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '短贴文无需再次请求详情',
    );

    // 4. Switch back to compactPost2 -> cache hit, 0 new requests!
    rerenderMounted(
      <LibraryLightbox
        post={compactPost2}
        index={1}
        total={3}
        accountScopePrefix="acc_m4"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toHaveLength(2);
    expect(byTestId(host, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '第二条完整中文正文',
    );

    // 5. Switch to compactPost1 (previously aborted before resolving, so NOT cached) -> fetches cleanly and highlights tail query
    rerenderMounted(
      <LibraryLightbox
        post={compactPost1}
        index={0}
        total={3}
        accountScopePrefix="acc_m4"
        searchQuery="DETAIL_TAIL_1"
        searchField="all"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toHaveLength(3);
    await act(async () => {
      resolvers.post1?.({ ok: true, post: fullPost1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byTestId(host, 'pl-lightbox-hit-counter').textContent).toContain('共 2 处');
    expect(byTestId(host, 'pl-lightbox-sec-ocr').textContent).toContain('RAW_OCR_FULL_1');
    expect(byTestId(host, 'pl-lightbox-sec-audio').textContent).toContain('RAW_AUDIO_FULL_1');

    // 6. Unmount/close aborts in-flight fetch; re-opening post4 fetches again (not cached by aborted response)
    const compactPost4 = makePost({
      id: 'm4_lb_4',
      contentTextZh: '第四条预览...',
      hasFullTextTruncated: true,
      updatedAtMs: 5004,
    });
    rerenderMounted(
      <LibraryLightbox
        post={compactPost4}
        index={0}
        total={1}
        accountScopePrefix="acc_m4"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toHaveLength(4);
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
    await act(async () => {
      resolvers.post4?.({ ok: true, post: { ...compactPost4, contentTextZh: '第四条完整文本' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    const reopenHost = mount(
      <LibraryLightbox
        post={compactPost4}
        index={0}
        total={1}
        accountScopePrefix="acc_m4"
        onClose={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onToggleBookmark={vi.fn()}
        onLocateInSubSheet={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(detailCalls).toHaveLength(5);
    await act(async () => {
      resolvers.post4?.({ ok: true, post: { ...compactPost4, contentTextZh: '第四条完整文本' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(byTestId(reopenHost, 'pl-lightbox-sec-content-zh').textContent).toContain(
      '第四条完整文本',
    );
  });
});
