// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryPostsView } from '../plugins/post-exporter/ui/library-posts-view.js';
import { LibraryLightbox } from '../plugins/post-exporter/ui/library-lightbox.js';
import { LibraryQuickImportModal } from '../plugins/post-exporter/ui/library-quick-import-modal.js';
import { SinglePageUpdateModal } from '../plugins/post-exporter/ui/library-update-modal.js';
import { RowBackfillModal } from '../plugins/post-exporter/ui/library-backfill-modal.js';
import { LibraryBottomBar } from '../plugins/post-exporter/ui/library-bottom-bar.js';
import { useSettledWritePostsRefresh } from '../plugins/post-exporter/ui/use-library-live-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryDockSummary,
  LibraryPageRecord,
  LibraryPostRecord,
  LibraryPostsPayload,
} from '../plugins/post-exporter/ui/library-api.js';
import type { LibraryImportPresetRecord } from '../plugins/post-exporter/ui/library-group-import-api.js';
import type {
  Stage2ASandboxStatus,
  WriteBatchRecord,
} from '../plugins/post-exporter/ui/library-write-api.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
} from '../plugins/post-exporter/ui/library-reading-api.js';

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

async function flush(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement | null, value: string): void {
  expect(el).toBeTruthy();
  if (!el) return;
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
    if (!(el instanceof HTMLSelectElement)) {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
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
  delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
});

function makePage(overrides: Partial<LibraryPageRecord> = {}): LibraryPageRecord {
  return {
    id: overrides.id ?? 'pg_1',
    accountScope: 'scope_1',
    directoryId: 'dir_1',
    sheetRowNumber: 2,
    platform: 'facebook',
    pageName: '测试小专页',
    pageNameZh: '测试小专页',
    pageUrl: 'https://www.facebook.com/testpage',
    canonicalPageKey: 'facebook:testpage',
    avatarUrl: '',
    hasAvatar: false,
    followersRaw: '12K',
    followersCount: 12000,
    faction: '',
    pageType: '',
    subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=0',
    subSheetSpreadsheetId: 'SUB_1',
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: 'SUB_1:0',
    bindingGeneration: 1,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '',
    masterPostCount: null,
    masterPostCountRaw: '',
    reviewNotes: '',
    lastSheetSyncedAtMs: 1_765_000_000_000,
    lastCrawlSucceededAtMs: 1_765_000_000_000,
    subLastSyncedAtMs: 1_765_000_000_000,
    subLastSyncError: null,
    subIndexedState: 'indexed',
    cachedPostCount: 10,
    cachedUniquePostCount: 10,
    duplicateRowCount: 0,
    latestPostPublishedAtIso: '2026-12-10T00:00:00Z',
    latestPostPublishedAtMs: 1_765_324_800_000,
    missingAudioCount: 2,
    missingZhCount: 1,
    medianLikes: 100,
    medianLikesSampleCount: 10,
    updatedAtMs: 1_765_000_000_000,
    ...overrides,
  };
}

function makePost(overrides: Partial<LibraryPostRecord> = {}): LibraryPostRecord {
  return {
    id: overrides.id ?? 'row_1',
    accountScope: 'scope_1',
    directoryId: 'dir_1',
    pageId: 'pg_1',
    subSpreadsheetId: 'SUB_1',
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: 'SUB_1:0',
    sheetRowNumber: overrides.sheetRowNumber ?? 2,
    platform: 'facebook',
    postId: overrides.postId ?? 'FB_1',
    canonicalPostKey: 'facebook:FB_1',
    identityKind: 'exact_id',
    matchStatus: 'unique',
    postUrl: 'https://www.facebook.com/testpage/posts/1',
    publishedAtText: '2026/12/10 08:00',
    publishedAtEpochMs: 1_765_353_600_000,
    imageUrl: 'https://example.com/1.jpg',
    hasThumb: true,
    likesCount: overrides.likesCount ?? 540,
    commentsCount: 20,
    sharesCount: 5,
    viewsCount: 1000,
    contentText: 'Original text',
    contentTextZh: '中文文案示例',
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: '',
    postType: 'video',
    originType: 'original',
    editedStatus: '',
    authorId: '100',
    topicCategory: '',
    reviewNotes: '',
    audioState: 'missing',
    hasZhCopy: true,
    isDuplicateRow: false,
    duplicateGroupSize: 1,
    rowFingerprint: 'fp_1',
    updatedAtMs: 1_765_353_600_000,
    bookmarked: false,
    pageName: '测试小专页',
    pageNameZh: '测试小专页',
    pageHasAvatar: false,
    pageMedianLikes: overrides.pageMedianLikes ?? 100,
    pageMedianSampleCount: overrides.pageMedianSampleCount ?? 10,
    viralMultiplier: overrides.viralMultiplier ?? 5.4,
    ...overrides,
  };
}

const WRITABLE_SANDBOX: Stage2ASandboxStatus = {
  enabled: true,
  activeDirectoryWritable: true,
  badgeLabel: '测试副本',
  reason: null,
  allowedSubSheetsCount: 1,
  masterSpreadsheetIdMasked: 'MASTER_***',
  masterSheetGid: 0,
};

function installMockClient(opts: {
  readonly get?: (subPath: string) => Promise<unknown>;
  readonly post?: (subPath: string, body?: unknown) => Promise<unknown>;
  readonly subscribeEvents?: (cb: (ev: unknown) => void, options?: unknown) => () => void;
}) {
  const toast = vi.fn();
  (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
    get: async (_pid: string, subPath: string) => (opts.get ? opts.get(subPath) : { ok: true }),
    post: async (_pid: string, subPath: string, body?: unknown) =>
      opts.post ? opts.post(subPath, body) : { ok: true },
    onHostContext: () => () => {},
    toast,
    subscribeEvents: (cb: (ev: unknown) => void, options?: unknown) =>
      opts.subscribeEvents ? opts.subscribeEvents(cb, options) : () => {},
    copyText: async () => {},
  };
  return { toast };
}

describe('Post Library P5 Upgrade UI', () => {
  it('1. Viral multiplier badges (>=2x warm, >=5x hot, <2x hidden) and viral_desc sort option across List, Gallery, and Lightbox', async () => {
    const hotPost = makePost({
      id: 'p_hot',
      sheetRowNumber: 2,
      likesCount: 540,
      pageMedianLikes: 100,
      viralMultiplier: 5.4,
    });
    const warmPost = makePost({
      id: 'p_warm',
      sheetRowNumber: 3,
      likesCount: 260,
      pageMedianLikes: 100,
      viralMultiplier: 2.6,
    });
    const normalPost = makePost({
      id: 'p_normal',
      sheetRowNumber: 4,
      likesCount: 150,
      pageMedianLikes: 100,
      viralMultiplier: 1.5,
    });

    const payload: LibraryPostsPayload = {
      posts: [hotPost, warmPost, normalPost],
      total: 3,
      offset: 0,
      limit: 60,
      queryMode: 'none',
      queryMs: 2,
      indexedPageCount: 1,
      totalLinkedPageCount: 1,
      totalPageCount: 1,
      facets: {
        totalAll: 3,
        missingAudio: 3,
        missingZh: 0,
        highLikesZh: 1,
        bookmarked: 0,
        duplicate: 0,
      },
      searchFieldCounts: EMPTY_SEARCH_FIELD_COUNTS,
      followCoverage: EMPTY_FOLLOW_COVERAGE,
      page: makePage(),
    };

    const onChangeSort = vi.fn();
    const onChangeViewMode = vi.fn();

    const listHost = mount(
      <LibraryPostsView
        scopeMode="all"
        page={null}
        payload={payload}
        viewAligned={true}
        loading={false}
        syncingSubSheet={false}
        accountScopePrefix="scope1"
        viewMode="list"
        filter="all"
        sort="published_desc"
        platformFilter=""
        search=""
        selectedIds={new Set()}
        locatedPostId={null}
        locateRequestNonce={0}
        searchInputRef={{ current: null }}
        scrollContainerRef={{ current: null }}
        onBackToDirectory={() => {}}
        onSyncPageSubSheet={() => {}}
        onChangeViewMode={onChangeViewMode}
        onChangeFilter={() => {}}
        onChangeSort={onChangeSort}
        onChangePlatform={() => {}}
        onChangeSearch={() => {}}
        onToggleSelect={() => {}}
        onToggleSelectAllVisible={() => {}}
        onClearSelection={() => {}}
        onKeepVisibleSelectionOnly={() => {}}
        onToggleBookmark={() => {}}
        onBatchBookmark={() => {}}
        onOpenPreview={() => {}}
        onOpenRowPrecheck={() => {}}
        onShowReadOnlyUpdateTip={() => {}}
        onChangeOffset={() => {}}
        onLocateRendered={() => {}}
      />,
    );

    const sortSel = listHost.querySelector(
      '[data-testid="pl-posts-sort-select"]',
    ) as HTMLSelectElement | null;
    expect(sortSel).toBeTruthy();
    expect(sortSel?.innerHTML).toContain('viral_desc');
    expect(sortSel?.textContent).toContain('爆款倍率 × 中位');

    setInputValue(sortSel, 'viral_desc');
    expect(onChangeSort).toHaveBeenCalledWith('viral_desc');

    const hotBadge = listHost.querySelector('[data-testid="pl-post-viral-2"]');
    const warmBadge = listHost.querySelector('[data-testid="pl-post-viral-3"]');
    const normalBadge = listHost.querySelector('[data-testid="pl-post-viral-4"]');
    expect(hotBadge?.textContent).toBe('5.4×');
    expect(hotBadge?.className).toContain('is-hot');
    expect(hotBadge?.getAttribute('title')).toBe('专页中位数 100 赞，本帖 540 赞');
    expect(warmBadge?.textContent).toBe('2.6×');
    expect(warmBadge?.className).toContain('is-warm');
    expect(normalBadge).toBeNull();

    // Gallery view checks
    act(() => {
      activeRoot?.render(
        <LibraryPostsView
          scopeMode="all"
          page={null}
          payload={payload}
          viewAligned={true}
          loading={false}
          syncingSubSheet={false}
          accountScopePrefix="scope1"
          viewMode="gallery"
          filter="all"
          sort="viral_desc"
          platformFilter=""
          search=""
          selectedIds={new Set()}
          locatedPostId={null}
          locateRequestNonce={0}
          searchInputRef={{ current: null }}
          scrollContainerRef={{ current: null }}
          onBackToDirectory={() => {}}
          onSyncPageSubSheet={() => {}}
          onChangeViewMode={onChangeViewMode}
          onChangeFilter={() => {}}
          onChangeSort={onChangeSort}
          onChangePlatform={() => {}}
          onChangeSearch={() => {}}
          onToggleSelect={() => {}}
          onToggleSelectAllVisible={() => {}}
          onClearSelection={() => {}}
          onKeepVisibleSelectionOnly={() => {}}
          onToggleBookmark={() => {}}
          onBatchBookmark={() => {}}
          onOpenPreview={() => {}}
          onOpenRowPrecheck={() => {}}
          onShowReadOnlyUpdateTip={() => {}}
          onChangeOffset={() => {}}
          onLocateRendered={() => {}}
        />,
      );
    });
    const galHot = listHost.querySelector('[data-testid="pl-gallery-viral-2"]');
    expect(galHot?.textContent).toBe('5.4×');
    expect(galHot?.className).toContain('is-hot');
    expect(listHost.querySelector('[data-testid="pl-gallery-viral-4"]')).toBeNull();

    // Lightbox check
    installMockClient({});
    act(() => {
      activeRoot?.render(
        <LibraryLightbox
          post={{ ...hotPost, hasFullTextTruncated: false }}
          index={0}
          total={1}
          accountScopePrefix="scope1"
          onClose={() => {}}
          onPrev={() => {}}
          onNext={() => {}}
          onToggleBookmark={() => {}}
          onLocateInSubSheet={() => {}}
          onNotify={() => {}}
        />,
      );
    });
    const lbBadge = listHost.querySelector('[data-testid="pl-lightbox-viral-badge"]');
    expect(lbBadge?.textContent).toBe('5.4×');
    expect(lbBadge?.getAttribute('title')).toBe('专页中位数 100 赞，本帖 540 赞');
  });

  it('2. Quick Import preset pill bar syncs Stage A/B, minLikesForAudio, and preserves/applies AI Studio model & save/reset', async () => {
    const presets: LibraryImportPresetRecord[] = [
      {
        id: 'p_daily',
        accountScope: 's1',
        directoryId: 'dir_1',
        name: '日常极速增量',
        presetKind: 'daily_fast',
        isBuiltin: true,
        config: {
          recentDays: 7,
          maxCount: 30,
          minLikes: 0,
          historyBackfillMode: false,
          translateWithAiOnly: false,
          autoTriggerBackfill: false,
          minLikesForAudio: 0,
          fieldGroup: 'zh',
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: '',
          aiStudioThinkingLevel: 'Low',
          skipVideoCoverOcrWhenAudioEnabled: true,
          autoCreateUnlinked: true,
        },
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      {
        id: 'p_high',
        accountScope: 's1',
        directoryId: 'dir_1',
        name: '高赞精采补音频',
        presetKind: 'high_likes_audio',
        isBuiltin: true,
        config: {
          recentDays: 7,
          maxCount: 30,
          minLikes: 0,
          historyBackfillMode: false,
          translateWithAiOnly: false,
          autoTriggerBackfill: true,
          minLikesForAudio: 500,
          fieldGroup: 'all',
          audioProvider: 'prod_colab_notebooklm',
          translationProvider: 'prod_ai_studio',
          ocrProvider: 'prod_google_lens',
          aiStudioModelId: '',
          aiStudioThinkingLevel: 'Medium',
          skipVideoCoverOcrWhenAudioEnabled: true,
          autoCreateUnlinked: true,
        },
        createdAtMs: 2,
        updatedAtMs: 2,
      },
    ];

    const savedBodies: unknown[] = [];
    let resetCalled = 0;

    installMockClient({
      get: async (subPath) => {
        if (subPath.startsWith('/library/import-presets')) {
          return { ok: true, presets };
        }
        if (subPath === '/ai-studio/models') {
          return {
            ok: true,
            defaultModelId: 'gemini-3.8-flash',
            models: [
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
              { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
            ],
          };
        }
        return { ok: true };
      },
      post: async (subPath, body) => {
        if (subPath === '/library/import-presets/save') {
          savedBodies.push(body);
          const nextCustom: LibraryImportPresetRecord = {
            ...presets[1]!,
            id: 'p_custom_1',
            name: '我的精选',
            presetKind: 'custom',
            isBuiltin: false,
          };
          return { ok: true, preset: nextCustom, presets: [...presets, nextCustom] };
        }
        if (subPath === '/library/import-presets/reset') {
          resetCalled += 1;
          return { ok: true, presets };
        }
        return { ok: true };
      },
    });

    const onChangeHistoryOptions = vi.fn();
    const onChangeScope = vi.fn();

    const host = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="group_unchecked"
        title="快速导新"
        targetCountHint={3}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={30}
        aiStudioModelId="gemini-2.5-pro"
        aiStudioThinkingLevel="Low"
        autoTriggerBackfill={false}
        backfillFieldGroup="both"
        minLikesForAudio={0}
        job={null}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={onChangeScope}
        onChangeHistoryOptions={onChangeHistoryOptions}
        onGeneratePlan={async () => {}}
        onStopPreview={async () => {}}
        onConfirmImport={async () => {}}
        onOpenGroupResults={() => {}}
        onOpenTasks={() => {}}
        onClose={() => {}}
      />,
    );

    await flush(5);

    const highPill = host.querySelector('[data-testid="pl-qi-preset-pill-high_likes_audio"]');
    expect(highPill?.textContent).toContain('高赞精采补音频');
    await click(highPill);

    expect(onChangeHistoryOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        autoTriggerBackfill: true,
        minLikesForAudio: 500,
        backfillFieldGroup: 'all',
        recentDays: 7,
        maxCount: 30,
        aiStudioModelId: 'gemini-2.5-pro',
        aiStudioThinkingLevel: 'Medium',
      }),
    );

    const autoToggle = host.querySelector(
      '[data-testid="pl-qi-auto-backfill-toggle"]',
    ) as HTMLInputElement | null;
    expect(autoToggle?.checked).toBe(true);
    const minAudioInput = host.querySelector(
      '[data-testid="pl-qi-min-likes-audio"]',
    ) as HTMLInputElement | null;
    expect(minAudioInput?.value).toBe('500');
    const modelSel = host.querySelector(
      '[data-testid="pl-qi-ai-model"]',
    ) as HTMLSelectElement | null;
    expect(modelSel?.value).toBe('gemini-2.5-pro');

    // Save custom preset
    await click(host.querySelector('[data-testid="pl-qi-preset-save-toggle"]'));
    setInputValue(
      host.querySelector('[data-testid="pl-qi-preset-name-input"]') as HTMLInputElement | null,
      '我的精选',
    );
    await click(host.querySelector('[data-testid="pl-qi-preset-save-new-btn"]'));
    await flush(4);
    expect(savedBodies.length).toBe(1);
    expect(host.textContent).toContain('我的精选');

    // Reset presets
    await click(host.querySelector('[data-testid="pl-qi-preset-reset-btn"]'));
    await flush(4);
    expect(resetCalled).toBe(1);

    // SinglePageUpdateModal preset pill bar also works cleanly
    installMockClient({
      get: async (subPath) => {
        if (subPath.startsWith('/library/import-presets')) return { ok: true, presets };
        return { ok: true };
      },
      post: async () => ({
        ok: true,
        batch: { id: 'b1' },
        preview: {
          target: {
            directoryId: 'dir_1',
            directoryName: '目录',
            masterSpreadsheetId: 'M1',
            masterSheetGid: 0,
            masterSheetName: '目录',
            masterRowNumber: 2,
            pageId: 'pg_1',
            pageName: '测试小专页',
            platform: 'facebook',
            subSpreadsheetId: 'SUB_1',
            subSheetGid: 0,
            subSheetTitle: '贴文库',
            headerSignature: 'sig',
            matchedColumns: ['postId'],
          },
          filterScope: {
            recentDays: 7,
            maxCount: 50,
            minLikes: 0,
            onlyReels: false,
            duplicatePolicy: 'skip',
            isPartialScope: false,
          },
          incomingCount: 0,
          newAppendCount: 0,
          updateRowCount: 0,
          updateCellCount: 0,
          skippedUnchangedCount: 0,
          conflictCount: 0,
          oversizeCount: 0,
          conflicts: [],
          oversizePreview: [],
          hasCandidatePayload: false,
          previewedAtMs: Date.now(),
        },
      }),
    });

    act(() => {
      activeRoot?.render(
        <SinglePageUpdateModal
          page={makePage()}
          sandbox={WRITABLE_SANDBOX}
          onClose={() => {}}
          onStarted={() => {}}
        />,
      );
    });
    await flush(5);
    await click(host.querySelector('[data-testid="pl-update-preset-pill-high_likes_audio"]'));
    expect(
      (host.querySelector('[data-testid="pl-update-auto-backfill-toggle"]') as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (host.querySelector('[data-testid="pl-update-min-likes-audio"]') as HTMLInputElement).value,
    ).toBe('500');
  });

  it('3. RowBackfillModal supports ocr/all fieldGroup, 2B prod providers, minLikesForAudio, and displays skippedBelowMinLikesCount', async () => {
    const precheckPayloads: unknown[] = [];
    const backfillPreviewPayloads: unknown[] = [];

    installMockClient({
      get: async (subPath) => {
        if (subPath === '/ai-studio/models') {
          return {
            ok: true,
            defaultModelId: 'gemini-3.8-flash',
            models: [
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
              { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
            ],
          };
        }
        return { ok: true };
      },
      post: async (subPath, body) => {
        if (subPath === '/library/precheck') {
          precheckPayloads.push(body);
          return {
            ok: true,
            summary: {
              readOnlyPreviewOnly: true,
              pageId: 'pg_1',
              pageName: '测试小专页',
              subSheetTitle: '贴文库',
              fieldGroup: 'both',
              requestedCount: 2,
              matchedCount: 2,
              actionableRowNumbers: [2, 3],
              skippedCompleteRowNumbers: [],
              skippedNotApplicableRowNumbers: [],
              duplicateConflictRowNumbers: [],
              unreliableIdentityRowNumbers: [],
              missingUrlOrIdRowNumbers: [],
              missingOrStaleSelectedIds: [],
              unloadedRowNumbers: [],
              rejectedHeaderRowNumbers: [],
              invalidTokens: [],
              rowIdentitySnapshots: [],
              identityChangedRows: [],
              requiresReconfirmation: false,
              audioActionableCount: 1,
              zhActionableCount: 2,
            },
          };
        }
        if (subPath === '/library/write/backfill/preview') {
          backfillPreviewPayloads.push(body);
          return {
            ok: true,
            batch: { id: 'bf_1' },
            preview: {
              batchId: 'bf_1',
              pageId: 'pg_1',
              pageName: '测试小专页',
              mode: 'selected',
              fieldGroup: 'all',
              serviceOptions: {
                audioProvider: 'prod_colab_notebooklm',
                translationProvider: 'prod_ai_studio',
                ocrProvider: 'prod_google_lens',
                minLikesForAudio: 500,
              },
              optionsFingerprint: 'fp_bf_1',
              target: {
                directoryId: 'dir_1',
                directoryName: '目录',
                masterSpreadsheetId: 'M1',
                masterSheetGid: 0,
                masterSheetName: '目录',
                masterRowNumber: 2,
                pageId: 'pg_1',
                pageName: '测试小专页',
                platform: 'facebook',
                subSpreadsheetId: 'SUB_1',
                subSheetGid: 0,
                subSheetTitle: '贴文库',
                headerSignature: 'sig',
                matchedColumns: ['postId'],
              },
              selectedCount: 3,
              matchedCount: 3,
              actionablePostCount: 2,
              audioProcessCount: 1,
              audioTranscribeCount: 1,
              audioTranslateCount: 1,
              zhTranslateCount: 1,
              ocrProcessCount: 2,
              ocrExtractCount: 2,
              ocrTranslateCount: 2,
              skippedBelowMinLikesCount: 1,
              plannedCellCount: 5,
              skippedCompleteCount: 0,
              skippedNotApplicableCount: 0,
              rejectedCount: 0,
              actionableRowNumbers: [2, 3],
              rejectedHeaderRowNumbers: [],
              invalidTokens: [],
              unloadedRowNumbers: [],
              missingOrStaleSelectedIds: [],
              columnDriftReason: null,
              confirmationSummaryText: '将处理 2 条贴文，已跳过 1 条低赞音频。',
              rows: [],
              previewSheetsReadCount: 2,
              metricsSource: 'http_actual',
              previewedAtMs: Date.now(),
              previewExpiresAtMs: Date.now() + 600_000,
            },
          };
        }
        return { ok: true };
      },
    });

    const host = mount(
      <RowBackfillModal
        page={makePage()}
        initialMode="selected"
        initialFieldGroup="both"
        selectedPostRowIds={['r1', 'r2', 'r3']}
        sandbox={WRITABLE_SANDBOX}
        onClose={() => {}}
        onSwitchToLegacy={() => {}}
      />,
    );

    expect(host.querySelector('[data-testid="pl-backfill-audio-provider"]')?.textContent).toContain(
      'Colab + NLM（生产）',
    );
    expect(host.querySelector('[data-testid="pl-backfill-ocr-provider"]')?.textContent).toContain(
      'Lens 0-CDP（生产）',
    );

    await click(host.querySelector('[data-testid="pl-backfill-field-all"]'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    await flush(4);

    // `/library/precheck` receives exact fieldGroup ('all') without lossy remapping
    expect(precheckPayloads.length).toBeGreaterThanOrEqual(1);
    expect((precheckPayloads.at(-1) as { fieldGroup: string }).fieldGroup).toBe('all');

    setInputValue(
      host.querySelector('[data-testid="pl-backfill-min-likes-audio"]') as HTMLInputElement | null,
      '500',
    );
    setInputValue(
      host.querySelector('[data-testid="pl-backfill-ai-model"]') as HTMLSelectElement | null,
      'gemini-2.5-pro',
    );

    await click(host.querySelector('[data-testid="pl-backfill-live-check-btn"]'));
    await flush(4);

    expect(backfillPreviewPayloads.length).toBe(1);
    expect(backfillPreviewPayloads[0]).toMatchObject({
      fieldGroup: 'all',
      minLikesForAudio: 500,
      serviceOptions: {
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
        minLikesForAudio: 500,
        aiStudioModelId: 'gemini-2.5-pro',
      },
    });
    expect(host.querySelector('[data-testid="pl-backfill-counts"]')?.textContent).toContain(
      'OCR 处理 2 条',
    );
    expect(
      host.querySelector('[data-testid="pl-backfill-skipped-min-likes"]')?.textContent,
    ).toContain('低于点赞阈值跳过音频 1 条');
  });

  it('4. LibraryBottomBar displays dock-summary counters/waiting/carriers via SSE, invokes stop & opens drawer', async () => {
    let sseCb: ((ev: unknown) => void) | null = null;
    let sseTopics: unknown = null;
    let dockCalls = 0;

    const makeDock = (overrides: Partial<LibraryDockSummary> = {}): LibraryDockSummary => ({
      ok: true,
      running: true,
      activeKind: 'backfill',
      activeStages: ['ocr', 'audio'],
      activeTaskLabel: '测试小专页 补齐',
      activeGroupJobId: null,
      activeWriteBatchId: null,
      activeBackfillBatchId: 'bf_running_1',
      activeLegacyJobId: null,
      crawl: { pagesDone: 2, pagesTotal: 5, postsCaptured: 18 },
      ocr: { done: 4, total: 10 },
      audio: { done: 1, total: 3 },
      translation: { done: 2, total: 5 },
      write: { done: 0, total: 6, chunksDone: 0, chunksTotal: 2 },
      waitingReason: null,
      waitingService: 'colab',
      waitingSinceMs: Date.now() - 4000,
      nextRetryAtMs: Date.now() + 12_000,
      cooldownRemainingSec: 12,
      carriers: { googleLens: 2, colab: 1, notebooklm: 1, aiStudio: 3 },
      updatedAtMs: Date.now(),
      ...overrides,
    });

    installMockClient({
      get: async (subPath) => {
        if (subPath.startsWith('/library/dock-summary')) {
          dockCalls += 1;
          if (dockCalls === 1) return makeDock();
          if (dockCalls === 2) {
            return makeDock({
              ocr: { done: 8, total: 10 },
              carriers: { googleLens: 3, colab: 2, notebooklm: 1, aiStudio: 3 },
            });
          }
          return makeDock({
            waitingService: null,
            nextRetryAtMs: null,
            cooldownRemainingSec: null,
            waitingReason: '等待浏览器节点上线',
            carriers: { googleLens: 4, colab: 3, notebooklm: 2, aiStudio: 5 },
          });
        }
        return { ok: true };
      },
      subscribeEvents: (cb, options) => {
        sseCb = cb;
        sseTopics = (options as { topics?: unknown } | undefined)?.topics ?? null;
        return () => {
          sseCb = null;
        };
      },
    });

    const onOpenTasks = vi.fn();
    const onStopWriteBatch = vi.fn();
    const dir: LibraryDirectoryRecord = {
      id: 'dir_1',
      accountScope: 's1',
      name: '主目录',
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
      lastSyncedAtMs: null,
      lastSyncError: null,
      pageCount: 5,
      linkedPageCount: 5,
      pendingReadPageCount: 0,
      unlinkedPageCount: 0,
      indexedPageCount: 4,
      totalCachedPosts: 120,
      unresolvedBookmarkCount: 0,
      isActive: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    };

    const dummyBatch: WriteBatchRecord = {
      id: 'bf_running_1',
      accountScope: 's1',
      directoryId: 'dir_1',
      pageId: 'pg_1',
      pageName: '测试小专页',
      platform: 'facebook',
      mode: 'targeted_backfill',
      status: 'running',
      currentStage: 'enrich',
      subsheetStatus: 'pending',
      masterStatus: 'skipped',
      target: {
        directoryId: 'dir_1',
        directoryName: '主目录',
        masterSpreadsheetId: 'M1',
        masterSheetGid: 0,
        masterSheetName: '目录',
        masterRowNumber: 2,
        pageId: 'pg_1',
        pageName: '测试小专页',
        platform: 'facebook',
        subSpreadsheetId: 'SUB_1',
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        headerSignature: 'sig',
        matchedColumns: [],
      },
      filterScope: {
        recentDays: null,
        maxCount: 0,
        minLikes: 0,
        onlyReels: false,
        duplicatePolicy: 'skip',
        isPartialScope: true,
      },
      preview: null,
      telemetry: {
        stages: [],
        totalSteps: 5,
        currentStepNumber: 3,
        foundPostsCount: null,
        newestFoundPublishedAtIso: null,
        skippedDuplicateCount: 0,
        enrich: {
          translateDone: 2,
          translateTotal: 5,
          ocrDone: 4,
          ocrTotal: 10,
          audioDone: 1,
          audioTotal: 3,
          waitingService: 'colab',
          waitingSinceMs: Date.now() - 4000,
        },
        plannedUpdateCells: 6,
        plannedAppendRows: 0,
        submittedChunks: 0,
        confirmedChunks: 0,
        totalChunks: 2,
        submittedRows: 0,
        confirmedRows: 0,
        conflictCount: 0,
        quarantineCount: 0,
        sheetsReadCount: 1,
        sheetsWriteCount: 0,
        backoffRetryCount: 0,
        waitingReason: null,
        waitingSinceMs: null,
        pauseRequested: false,
        isPartialFilterScope: true,
      },
      newlyAddedPostIds: [],
      lastError: null,
      summaryDismissed: false,
      createdAtMs: 1,
      updatedAtMs: 1,
      finishedAtMs: null,
    };

    const host = mount(
      <LibraryBottomBar
        activeDirectory={dir}
        preIndex={null}
        activeWriteBatch={dummyBatch}
        latestNewlyAddedBatch={null}
        activeLegacyTaskCount={0}
        activeLegacyStageSummary={null}
        pendingIssueCount={0}
        metrics={null}
        toastMsg={null}
        onPauseWriteBatch={() => {}}
        onStopWriteBatch={onStopWriteBatch}
        onOpenNewlyAdded={() => {}}
        onOpenTasks={onOpenTasks}
      />,
    );

    await flush(5);
    expect(dockCalls).toBe(1);
    expect(sseTopics).toEqual(['plugins', 'runtime-summary']);
    expect(host.querySelector('[data-testid="pl-footer-dock-counters"]')?.textContent).toContain(
      'OCR 4/10 · 音频 1/3 · 翻译 2/5',
    );
    expect(host.querySelector('[data-testid="pl-footer-waiting"]')?.textContent).toContain(
      '等待 colab · 冷却 12s',
    );
    expect(host.querySelector('[data-testid="pl-footer-carriers"]')?.textContent).toBe(
      '载体：Lens 2 · Colab 1 · AI 3',
    );

    // Emit SSE event -> refreshes dock-summary without polling!
    act(() => {
      sseCb?.({
        topics: ['plugins', 'runtime-summary'],
        reason: 'plugin:post-exporter:post-exporter-write-updated',
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await flush(4);
    expect(dockCalls).toBe(2);
    expect(host.querySelector('[data-testid="pl-footer-dock-counters"]')?.textContent).toContain(
      'OCR 8/10',
    );
    expect(host.querySelector('[data-testid="pl-footer-carriers"]')?.textContent).toBe(
      '载体：Lens 3 · Colab 2 · AI 3',
    );

    // Emit browser-services hot-join SSE event -> carrier counts live-update!
    act(() => {
      sseCb?.({ topics: ['plugins', 'runtime-summary'], reason: 'browser-services' });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await flush(4);
    expect(dockCalls).toBe(3);
    expect(host.querySelector('[data-testid="pl-footer-carriers"]')?.textContent).toBe(
      '载体：Lens 4 · Colab 3 · AI 5',
    );

    // When activeWriteBatch has waitingReason with waitingService=null & retrySec=null, waitingReason still renders
    const batchWaitingReasonOnly: WriteBatchRecord = {
      ...dummyBatch,
      telemetry: {
        ...dummyBatch.telemetry,
        enrich: { ...dummyBatch.telemetry.enrich, waitingService: null },
        waitingReason: '等待浏览器节点上线',
      },
    };
    act(() => {
      activeRoot?.render(
        <LibraryBottomBar
          activeDirectory={dir}
          preIndex={null}
          activeWriteBatch={batchWaitingReasonOnly}
          latestNewlyAddedBatch={null}
          activeLegacyTaskCount={0}
          activeLegacyStageSummary={null}
          pendingIssueCount={0}
          metrics={null}
          toastMsg={null}
          onPauseWriteBatch={() => {}}
          onStopWriteBatch={onStopWriteBatch}
          onOpenNewlyAdded={() => {}}
          onOpenTasks={onOpenTasks}
        />,
      );
    });
    await flush(3);
    expect(host.querySelector('[data-testid="pl-footer-waiting"]')?.textContent).toContain(
      '等待浏览器节点上线',
    );

    await click(host.querySelector('[data-testid="pl-footer-stop-btn"]'));
    expect(onStopWriteBatch).toHaveBeenCalledWith('bf_running_1');

    await click(host.querySelector('[data-testid="pl-footer-task-detail-btn"]'));
    expect(onOpenTasks).toHaveBeenCalledTimes(1);
  });

  it('5. SinglePageUpdateModal preset switch before plan generation shows no stale alert, and useSettledWritePostsRefresh refreshes on settled backfill', async () => {
    installMockClient({
      get: async (subPath) => {
        if (subPath.startsWith('/library/import-presets')) {
          return {
            ok: true,
            presets: [
              {
                id: 'p_high',
                accountScope: 's1',
                directoryId: 'dir_1',
                name: '高赞精采补音频',
                presetKind: 'high_likes_audio',
                isBuiltin: true,
                config: {
                  recentDays: 14,
                  maxCount: 80,
                  minLikes: 300,
                  historyBackfillMode: false,
                  translateWithAiOnly: true,
                  autoTriggerBackfill: true,
                  minLikesForAudio: 500,
                  fieldGroup: 'all',
                  audioProvider: 'prod_colab_notebooklm',
                  translationProvider: 'prod_ai_studio',
                  ocrProvider: 'prod_google_lens',
                  aiStudioModelId: '',
                  aiStudioThinkingLevel: 'Low',
                  skipVideoCoverOcrWhenAudioEnabled: true,
                  autoCreateUnlinked: true,
                },
                createdAtMs: 1,
                updatedAtMs: 1,
              },
            ],
          };
        }
        return { ok: true };
      },
      post: async (_subPath) => ({
        ok: true,
        batch: {
          id: 'b_check',
          accountScope: 's1',
          directoryId: 'dir_1',
          pageId: 'pg_1',
          pageName: '测试小专页',
          platform: 'facebook',
          mode: 'single_page_update',
          status: 'previewed',
          currentStage: 'check_sheet',
          subsheetStatus: 'pending',
          masterStatus: 'skipped',
          target: {
            directoryId: 'dir_1',
            directoryName: '主目录',
            masterSpreadsheetId: 'M1',
            masterSheetGid: 0,
            masterSheetName: '目录',
            masterRowNumber: 2,
            pageId: 'pg_1',
            pageName: '测试小专页',
            platform: 'facebook',
            subSpreadsheetId: 'SUB_1',
            subSheetGid: 0,
            subSheetTitle: '贴文库',
            headerSignature: 'sig',
            matchedColumns: ['postId'],
          },
          filterScope: {
            recentDays: 7,
            maxCount: 30,
            minLikes: 0,
            onlyReels: false,
            duplicatePolicy: 'skip',
            isPartialScope: true,
          },
          preview: null,
          telemetry: {
            stages: [],
            totalSteps: 5,
            currentStepNumber: 1,
            foundPostsCount: null,
            newestFoundPublishedAtIso: null,
            skippedDuplicateCount: 0,
            enrich: {
              translateDone: 0,
              translateTotal: 0,
              ocrDone: 0,
              ocrTotal: 0,
              audioDone: 0,
              audioTotal: 0,
              waitingService: null,
              waitingSinceMs: null,
            },
            plannedUpdateCells: 0,
            plannedAppendRows: 0,
            submittedChunks: 0,
            confirmedChunks: 0,
            totalChunks: 0,
            submittedRows: 0,
            confirmedRows: 0,
            conflictCount: 0,
            quarantineCount: 0,
            sheetsReadCount: 1,
            sheetsWriteCount: 0,
            backoffRetryCount: 0,
            waitingReason: null,
            waitingSinceMs: null,
            pauseRequested: false,
            isPartialFilterScope: true,
          },
          newlyAddedPostIds: [],
          lastError: null,
          summaryDismissed: false,
          createdAtMs: 1,
          updatedAtMs: 1,
          finishedAtMs: null,
        },
        preview: {
          target: {
            directoryId: 'dir_1',
            directoryName: '主目录',
            masterSpreadsheetId: 'M1',
            masterSheetGid: 0,
            masterSheetName: '目录',
            masterRowNumber: 2,
            pageId: 'pg_1',
            pageName: '测试小专页',
            platform: 'facebook',
            subSpreadsheetId: 'SUB_1',
            subSheetGid: 0,
            subSheetTitle: '贴文库',
            headerSignature: 'sig',
            matchedColumns: ['postId'],
          },
          hasCandidatePayload: false,
          incomingCount: 0,
          newAppendCount: 0,
          updateRowCount: 0,
          updateCellCount: 0,
          skippedUnchangedCount: 0,
          conflictCount: 0,
          oversizeCount: 0,
          conflicts: [],
          oversizePreview: [],
          masterFollowupPlanned: false,
          masterFollowupReason: '',
          previewedAtMs: 1,
          previewExpiresAtMs: 999999,
        },
      }),
    });

    const host = mount(
      <SinglePageUpdateModal
        page={makePage()}
        sandbox={WRITABLE_SANDBOX}
        onClose={() => {}}
        onSwitchToLegacy={() => {}}
        onStarted={() => {}}
      />,
    );
    await flush(5);

    expect(host.querySelector('[data-testid="pl-update-preview-stale"]')).toBeNull();
    await click(host.querySelector('[data-testid="pl-update-preset-pill-high_likes_audio"]'));
    await flush(4);
    expect(host.querySelector('[data-testid="pl-update-preview-stale"]')).toBeNull();

    // Verify useSettledWritePostsRefresh refreshes on targeted_backfill or running -> completed transition
    const onRefreshPosts = vi.fn();
    function SettledHarness(props: {
      readonly batches: readonly {
        readonly id: string;
        readonly mode: string;
        readonly status: string;
      }[];
    }) {
      useSettledWritePostsRefresh(true, false, true, props.batches, onRefreshPosts);
      return <div />;
    }
    act(() => {
      activeRoot?.render(
        <SettledHarness
          batches={[{ id: 'b_run', mode: 'single_page_update', status: 'running' }]}
        />,
      );
    });
    expect(onRefreshPosts).toHaveBeenCalledTimes(0);

    act(() => {
      activeRoot?.render(
        <SettledHarness
          batches={[{ id: 'b_run', mode: 'single_page_update', status: 'completed' }]}
        />,
      );
    });
    expect(onRefreshPosts).toHaveBeenCalledTimes(1);

    act(() => {
      activeRoot?.render(
        <SettledHarness
          batches={[
            { id: 'b_run', mode: 'single_page_update', status: 'completed' },
            { id: 'b_bf', mode: 'targeted_backfill', status: 'partial_failed' },
          ]}
        />,
      );
    });
    expect(onRefreshPosts).toHaveBeenCalledTimes(2);
  });
});
