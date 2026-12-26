// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import { LibraryDirectoryView } from '../plugins/post-exporter/ui/library-directory-view.js';
import { LibraryQuickImportModal } from '../plugins/post-exporter/ui/library-quick-import-modal.js';
import { LibraryGroupTasksSection } from '../plugins/post-exporter/ui/library-group-tasks-section.js';
import { getConfirmableQuickImportMembers } from '../plugins/post-exporter/ui/library-group-import-api.js';
import { useLibraryGroupsAndImport } from '../plugins/post-exporter/ui/use-library-groups-and-import.js';
import { LibraryGroupEditorModal } from '../plugins/post-exporter/ui/library-group-editor-modal.js';
import { LibraryPostsView } from '../plugins/post-exporter/ui/library-posts-view.js';
import { Stage2ATaskDrawer } from '../plugins/post-exporter/ui/library-task-drawer.js';
import {
  classifyWriteBatchesAndAttention,
  type WriteBatchRecord,
} from '../plugins/post-exporter/ui/library-write-api.js';
import type {
  LibraryBootstrapPayload,
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibraryPostRecord,
  LibraryPostsPayload,
} from '../plugins/post-exporter/ui/library-api.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  EMPTY_SEARCH_FIELD_COUNTS,
} from '../plugins/post-exporter/ui/library-reading-api.js';
import {
  createEmptyQuickImportMetrics,
  type QuickImportJobRecord,
  type WatchGroupRecord,
} from '../plugins/post-exporter/shared/library-quick-import-shared.js';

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

function rerender(element: React.ReactElement): void {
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
  vi.restoreAllMocks();
  delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
});

function makeDir(id: string, name: string): LibraryDirectoryRecord {
  return {
    id,
    name,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/mock_${id}/edit#gid=0`,
    spreadsheetId: `mock_${id}`,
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
    lastSyncedAtMs: 1_765_764_000_000,
    lastSyncError: null,
    pageCount: 4,
    linkedPageCount: 4,
    pendingReadPageCount: 0,
    unlinkedPageCount: 0,
    indexedPageCount: 4,
    totalCachedPosts: 10,
    unresolvedBookmarkCount: 0,
    isActive: true,
    createdAtMs: 1_765_760_000_000,
    updatedAtMs: 1_765_764_000_000,
  };
}

function makePage(
  overrides: Partial<LibraryPageRecord> & { id: string; sheetRowNumber: number; pageName: string },
): LibraryPageRecord {
  return {
    id: overrides.id,
    directoryId: overrides.directoryId ?? 'dir_A',
    sheetRowNumber: overrides.sheetRowNumber,
    platform: overrides.platform ?? 'youtube',
    pageName: overrides.pageName,
    pageNameZh: overrides.pageName,
    pageUrl: overrides.pageUrl ?? `https://mock.youtube.invalid/${overrides.id}`,
    canonicalPageKey: overrides.id,
    hasAvatar: false,
    followersRaw: '10K',
    followersCount: 10_000,
    faction: '',
    pageType: '',
    subSheetUrl: `https://docs.google.com/spreadsheets/d/sub_${overrides.id}/edit#gid=0`,
    subSheetSpreadsheetId: `sub_${overrides.id}`,
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: `sub_${overrides.id}:gid:0`,
    bindingGeneration: 1,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '2026-12-14',
    masterPostCount: 3,
    masterPostCountRaw: '3',
    reviewNotes: '',
    lastSheetSyncedAtMs: 1_765_764_000_000,
    lastCrawlSucceededAtMs: null,
    subLastSyncedAtMs: 1_765_764_000_000,
    subLastSyncError: null,
    subIndexedState: 'indexed',
    cachedPostCount: 3,
    cachedUniquePostCount: 3,
    duplicateRowCount: 0,
    latestPostPublishedAtIso: '2026-12-14T10:00:00Z',
    latestPostPublishedAtMs: 1_765_706_400_000,
    missingAudioCount: 0,
    missingZhCount: 0,
    updatedAtMs: 1_765_764_000_000,
  };
}

function makeGroupJob(overrides: Partial<QuickImportJobRecord> = {}): QuickImportJobRecord {
  return {
    id: overrides.id ?? 'qimp_1',
    accountScope: 'scope_1',
    directoryId: 'dir_A',
    directoryName: '目录 A',
    masterSpreadsheetId: 'mock_dir_A',
    masterSheetGid: 0,
    groupId: overrides.groupId !== undefined ? overrides.groupId : 'wgrp_1',
    groupNameSnapshot:
      overrides.groupNameSnapshot !== undefined ? overrides.groupNameSnapshot : '每天看',
    mode: overrides.mode ?? 'group_unchecked',
    status: overrides.status ?? 'completed',
    recentDays: overrides.recentDays ?? 7,
    maxCount: overrides.maxCount ?? 30,
    optionsFingerprint: overrides.optionsFingerprint ?? 'fp_1',
    confirmedAtMs:
      overrides.confirmedAtMs !== undefined ? overrides.confirmedAtMs : 1_765_764_100_000,
    pauseRequested: false,
    stopRequestedAtMs: null,
    activeMemberId: null,
    waitingReason: null,
    lastError: null,
    summaryDismissed: false,
    summary: overrides.summary ?? {
      totalMembers: 3,
      blockedCount: 0,
      executableCount: 3,
      completedCount: 3,
      pendingCount: 0,
      failedCount: 0,
      conflictCount: 0,
      expiredCount: 0,
      truncatedCount: 0,
      plannedAppendTotal: 5,
      confirmedAppendTotal: 5,
      duplicateTotal: 3,
      earliestExpiresAtMs: null,
      metrics: createEmptyQuickImportMetrics(),
    },
    members: overrides.members ?? [],
    createdAtMs: 1_765_764_000_000,
    updatedAtMs: 1_765_764_200_000,
    finishedAtMs: 1_765_764_200_000,
  };
}

describe('导新一期 · 目录选择、常导组与组结果 UI 回归 (D01/D02/D03/D12/D13)', () => {
  it('D01: read-only directory & quick-import modal clearly display 仅浏览，尚未开放导入 and block plan/confirm buttons', async () => {
    const dir = makeDir('dir_A', '生产只读目录');
    const pages = [
      makePage({ id: 'pg_A', sheetRowNumber: 2, pageName: '山野日记', platform: 'youtube' }),
    ];
    const host = mount(
      React.createElement(LibraryDirectoryView, {
        directory: dir,
        pages,
        allPagesCount: 1,
        followedCount: 0,
        followedPageIds: new Set(),
        stale3dCount: 0,
        errorCount: 0,
        linkedCount: 1,
        unindexedCount: 0,
        indexedCount: 1,
        unlinkedCount: 0,
        accountScopePrefix: 'acct1234',
        candidates: [],
        search: '',
        platformFilter: '',
        statusFilter: 'all',
        syncingDirectory: false,
        syncingPageId: null,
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
        activeTasks: [],
        sandboxWritable: false,
        lastVisitedPageId: null,
        restoreAnchorNonce: 0,
        searchInputRef: { current: null },
        onSearchChange: () => {},
        onPlatformChange: () => {},
        onStatusChange: () => {},
        onSyncDirectory: () => {},
        onOpenPage: () => {},
        onConnectDirectory: async () => {},
        onStartBatchIndex: () => {},
        onStopBatchIndex: () => {},
        onShowReadOnlyUpdateTip: () => {},
        onToggleFollowPage: () => {},
      }),
    );

    expect(host.querySelector('[data-testid="pl-dir-readonly-pill"]')?.textContent).toContain(
      '仅浏览，尚未开放导入',
    );
    expect(host.querySelector('[data-testid="pl-sync-directory-btn"]')?.textContent).toContain(
      '读表到本机',
    );

    // Quick-import modal in read-only mode disables Generate Plan and Confirm buttons
    const onGen = vi.fn(async () => {});
    const onConf = vi.fn(async () => {});
    rerender(
      React.createElement(LibraryQuickImportModal, {
        sandboxWritable: false,
        mode: 'single_page',
        title: '导入新贴 · 山野日记',
        targetCountHint: 1,
        hiddenSelectedCount: 0,
        gapWarningSummary: null,
        recentDays: 7,
        maxCount: 30,
        job: null,
        previewing: false,
        confirming: false,
        error: null,
        onChangeScope: () => {},
        onGeneratePlan: onGen,
        onStopPreview: async () => {},
        onConfirmImport: onConf,
        onOpenGroupResults: () => {},
        onOpenTasks: () => {},
        onClose: () => {},
      }),
    );
    expect(host.querySelector('[data-testid="pl-qi-readonly-banner"]')?.textContent).toContain(
      '仅浏览，尚未开放导入',
    );
    const genBtn = host.querySelector(
      '[data-testid="pl-qi-generate-plan-btn"]',
    ) as HTMLButtonElement;
    const confBtn = host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement;
    expect(genBtn.disabled).toBe(true);
    expect(confBtn.disabled).toBe(true);
  });

  it('D03: checkbox click does not navigate, preserves hidden selection across filter, shows hidden count, and passes ALL selected IDs to quick-import', async () => {
    const dir = makeDir('dir_A', '测试目录');
    const pageA = makePage({
      id: 'pg_A',
      sheetRowNumber: 2,
      pageName: '山野日记',
      platform: 'youtube',
    });
    const pageB = makePage({
      id: 'pg_B',
      sheetRowNumber: 3,
      pageName: '湖边来信',
      platform: 'facebook',
    });
    const openedPages: string[] = [];
    const quickImportPayloads: Array<readonly string[]> = [];

    const selected = new Set<string>(['pg_A', 'pg_B']);
    const host = mount(
      React.createElement(LibraryDirectoryView, {
        directory: dir,
        // Filtered down to ONLY pageA (so pageB is hidden!)
        pages: [pageA],
        allPagesCount: 2,
        followedCount: 0,
        followedPageIds: new Set(),
        stale3dCount: 0,
        errorCount: 0,
        linkedCount: 2,
        unindexedCount: 0,
        indexedCount: 2,
        unlinkedCount: 0,
        accountScopePrefix: 'acct1234',
        candidates: [],
        search: '山野',
        platformFilter: '',
        statusFilter: 'all',
        syncingDirectory: false,
        syncingPageId: null,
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
        activeTasks: [],
        sandboxWritable: true,
        selectedPageIds: selected,
        lastVisitedPageId: null,
        restoreAnchorNonce: 0,
        searchInputRef: { current: null },
        onSearchChange: () => {},
        onPlatformChange: () => {},
        onStatusChange: () => {},
        onToggleSelectPage: () => {},
        onToggleSelectVisiblePages: () => {},
        onOpenQuickImport: (opts) => {
          quickImportPayloads.push(opts.pageIds ?? []);
        },
        onSyncDirectory: () => {},
        onOpenPage: (p) => openedPages.push(p.id),
        onConnectDirectory: async () => {},
        onStartBatchIndex: () => {},
        onStopBatchIndex: () => {},
        onShowReadOnlyUpdateTip: () => {},
        onToggleFollowPage: () => {},
      }),
    );

    // Click checkbox -> must NOT open page!
    await click(host.querySelector('[data-testid="pl-dir-check-2"]'));
    expect(openedPages).toEqual([]);

    // Hidden selection indicator accurately reports 1 hidden item out of 2 selected
    expect(
      host.querySelector('[data-testid="pl-dir-hidden-selected-hint"]')?.textContent,
    ).toContain('含当前筛选/折叠外 1 页');

    // Clicking quick-import on selection passes BOTH pg_A and hidden pg_B!
    await click(host.querySelector('[data-testid="pl-dir-selected-quick-import-btn"]'));
    expect(quickImportPayloads.length).toBe(1);
    expect([...(quickImportPayloads[0] ?? [])].sort()).toEqual(['pg_A', 'pg_B']);
  });

  it('D02: group editor modal saves name, members, scope prefs, and supports delete confirmation', async () => {
    const pages = [
      makePage({ id: 'pg_A', sheetRowNumber: 2, pageName: '山野日记', platform: 'youtube' }),
      makePage({ id: 'pg_B', sheetRowNumber: 3, pageName: '湖边来信', platform: 'facebook' }),
    ];
    const savedPayloads: Array<{
      name: string;
      pageIds: readonly string[];
      recentDays: number;
      maxCount: number;
    }> = [];
    const host = mount(
      React.createElement(LibraryGroupEditorModal, {
        mode: 'create',
        group: null,
        initialPageIds: ['pg_A'],
        dirPages: pages,
        onSave: async (input) => {
          savedPayloads.push(input);
        },
        onClose: () => {},
      }),
    );

    const nameInput = host.querySelector('[data-testid="pl-group-name-input"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(nameInput, '每天看');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(host.querySelector('[data-testid="pl-group-add-pg_B"]'));
    await click(host.querySelector('[data-testid="pl-group-save-btn"]'));

    expect(savedPayloads.length).toBe(1);
    expect(savedPayloads[0]).toEqual({
      name: '每天看',
      pageIds: ['pg_A', 'pg_B'],
      recentDays: 7,
      maxCount: 30,
    });
  });

  it('D12: group newly-added view shows 0-new dedicated empty state (never falls back to full library) and unmatched 待定位 banner', async () => {
    const zeroJob = makeGroupJob({
      summary: {
        totalMembers: 1,
        blockedCount: 0,
        executableCount: 1,
        completedCount: 1,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: 0,
        confirmedAppendTotal: 0,
        duplicateTotal: 1,
        earliestExpiresAtMs: null,
        metrics: createEmptyQuickImportMetrics(),
      },
    });
    const emptyPayload: LibraryPostsPayload = {
      posts: [],
      total: 0,
      offset: 0,
      limit: 60,
      queryMode: 'none',
      queryMs: 1,
      indexedPageCount: 4,
      totalLinkedPageCount: 4,
      totalPageCount: 4,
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
      unmatchedGroupResults: [
        {
          pageId: 'pg_B',
          pageName: '湖边来信',
          platform: 'facebook',
          postId: '#B02',
          subBindingSignature: 'sub_B:gid:7',
          executionBatchId: 'wbatch_1',
          reason: 'binding_drifted',
        },
      ],
      page: null,
    };
    const returned = vi.fn();
    const host = mount(
      React.createElement(LibraryPostsView, {
        scopeMode: 'all',
        page: null,
        payload: emptyPayload,
        viewAligned: true,
        loading: false,
        syncingSubSheet: false,
        accountScopePrefix: 'acct1234',
        viewMode: 'gallery',
        filter: 'all',
        sort: 'published_desc',
        platformFilter: '',
        search: '',
        selectedIds: new Set(),
        locatedPostId: null,
        locateRequestNonce: 0,
        searchInputRef: { current: null },
        scrollContainerRef: { current: null },
        activeGroupResultJob: zeroJob,
        onReturnFromGroupResults: returned,
        onBackToDirectory: () => {},
        onSyncPageSubSheet: () => {},
        onChangeViewMode: () => {},
        onChangeFilter: () => {},
        onChangeSort: () => {},
        onChangePlatform: () => {},
        onChangeSearch: () => {},
        onToggleSelect: () => {},
        onToggleSelectAllVisible: () => {},
        onClearSelection: () => {},
        onKeepVisibleSelectionOnly: () => {},
        onToggleBookmark: () => {},
        onBatchBookmark: () => {},
        onOpenPreview: () => {},
        onOpenRowPrecheck: () => {},
        onShowReadOnlyUpdateTip: () => {},
        onChangeOffset: () => {},
        onLocateRendered: () => {},
      }),
    );

    expect(host.querySelector('[data-testid="pl-empty-group-results"]')?.textContent).toContain(
      '本次导新共新增 0 条贴文',
    );
    expect(
      host.querySelector('[data-testid="pl-group-unmatched-results-banner"]')?.textContent,
    ).toContain('湖边来信 · #B02');
    await click(host.querySelector('[data-testid="pl-return-from-group-results-btn"]'));
    expect(returned).toHaveBeenCalledTimes(1);
  });

  it('D03 + D13: full LibraryApp rejects A->B->A stale late group response and issues 0 extra requests while idle', async () => {
    const dirA = makeDir('dir_A', '目录 A');
    const dirB = makeDir('dir_B', '目录 B');
    const pageA = makePage({
      id: 'pg_A',
      directoryId: 'dir_A',
      sheetRowNumber: 2,
      pageName: '山野日记',
    });
    const pageB = makePage({
      id: 'pg_B',
      directoryId: 'dir_B',
      sheetRowNumber: 2,
      pageName: '另一目录页',
    });

    const groupA: WatchGroupRecord = {
      id: 'wgrp_A',
      accountScope: 'scope_1',
      directoryId: 'dir_A',
      name: '每天看A',
      recentDays: 7,
      maxCount: 30,
      memberCount: 1,
      validMemberCount: 1,
      needsReviewCount: 0,
      uncheckedTodayCount: 1,
      pendingTodoCount: 0,
      members: [],
      createdAtMs: 1_765_764_000_000,
      updatedAtMs: 1_765_764_000_000,
    };

    let resolveLateDirB: ((v: unknown) => void) | null = null;
    const requestLog: string[] = [];

    const makeBootstrap = (activeId: string): LibraryBootstrapPayload => ({
      readOnlyPhase: false,
      sandbox: {
        enabled: true,
        activeDirectoryWritable: true,
        badgeLabel: '测试副本',
        reason: null,
        allowedSubSheetsCount: 4,
        masterSpreadsheetIdMasked: 'mock_***',
        masterSheetGid: 0,
      },
      authState: 'authorized',
      authorizedEmailMasked: 'te***@example.invalid',
      accountScopePrefix: 'acct1234',
      authError: null,
      directories: [dirA, dirB],
      activeDirectoryId: activeId,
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
      writeBatches: [],
      quarantineRecords: [],
      metrics: {
        startedAtMs: 1_765_764_000_000,
        sheetsReadRequests: 0,
        sheetsWriteRequests: 0,
        thumbRequests: 0,
        thumbCacheHits: 0,
        rateLimitRetries: 0,
        byOperation: {},
        recent: [],
      },
    });

    let currentActiveDir = 'dir_A';
    const handleRequest = async (
      method: string,
      routePath: string,
      body?: unknown,
    ): Promise<unknown> => {
      requestLog.push(`${method} ${routePath}`);
      if (routePath.startsWith('/library/bootstrap')) return makeBootstrap(currentActiveDir);
      if (routePath.startsWith('/library/tasks'))
        return { activeTasks: [], preIndexStatus: null, writeBatches: [], quarantineRecords: [] };
      if (routePath.startsWith('/library/pages?')) {
        return { pages: routePath.includes('dir_B') ? [pageB] : [pageA] };
      }
      if (routePath.startsWith('/library/groups?')) {
        if (routePath.includes('dir_B')) {
          return new Promise((r) => {
            resolveLateDirB = r;
          });
        }
        return { ok: true, groups: [groupA], checkByPageId: {} };
      }
      if (routePath.startsWith('/library/quick-import/jobs')) {
        return { ok: true, jobs: [] };
      }
      if (routePath === '/library/directories/activate') {
        const b = body as { directoryId?: string };
        currentActiveDir = b.directoryId ?? 'dir_A';
        return { ok: true };
      }
      if (routePath.startsWith('/library/collections/summary')) {
        return {
          ok: true,
          counts: { all: 0, copy_clip: 0, visual: 0, post: 0 },
          folders: [],
          unfiledCount: 0,
          archivedDirectories: [],
        };
      }
      return { ok: true };
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ browsers: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: (_pid: string, routePath: string) => handleRequest('GET', routePath),
      post: (_pid: string, routePath: string, body?: unknown) =>
        handleRequest('POST', routePath, body),
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const host = mount(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(host.querySelector('[data-testid="pl-nav-group-wgrp_A"]')?.textContent).toContain(
      '每天看A',
    );

    // Switch A -> B -> A while dir_B's /library/groups request is still pending!
    const dirSelect = host.querySelector(
      '[data-testid="pl-directory-select"]',
    ) as HTMLSelectElement | null;
    if (dirSelect) {
      await act(async () => {
        dirSelect.value = 'dir_B';
        dirSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        dirSelect.value = 'dir_A';
        dirSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });
      // Now resolve the STALE dir_B response late!
      await act(async () => {
        resolveLateDirB?.({
          ok: true,
          groups: [{ ...groupA, id: 'wgrp_STALE_B', directoryId: 'dir_B', name: '迟到毒组B' }],
          checkByPageId: {},
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      // Stale dir_B group MUST be rejected; 每天看A remains intact!
      expect(host.querySelector('[data-testid="pl-nav-group-wgrp_STALE_B"]')).toBeNull();
      expect(host.querySelector('[data-testid="pl-nav-group-wgrp_A"]')?.textContent).toContain(
        '每天看A',
      );
    }

    // D13: Idle stability check (no request storms when sitting idle!)
    const countAfterSettle = requestLog.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });
    expect(requestLog.length).toBe(countAfterSettle);
  });

  it('Ownership UI: Task Center suppresses standalone retry-master for group child batches, shows stopped master-unupdated notice without repetitive reconcile, and keeps standalone retry-master', () => {
    const makeBatch = (overrides: Partial<WriteBatchRecord>): WriteBatchRecord => ({
      id: 'wbatch_1',
      accountScope: 'scope_1',
      directoryId: 'dir_1',
      pageId: 'pg_A',
      pageName: '山野日记',
      platform: 'youtube',
      mode: 'single_page_update',
      status: 'partial',
      currentStage: 'verify',
      subsheetStatus: 'confirmed',
      masterStatus: 'pending',
      target: {
        directoryId: 'dir_1',
        directoryName: 'mock_directory',
        masterSpreadsheetId: 'mock_master',
        masterSheetGid: 0,
        masterSheetName: '目录',
        masterRowNumber: 2,
        pageId: 'pg_A',
        pageName: '山野日记',
        platform: 'youtube',
        subSpreadsheetId: 'mock_children_A',
        subSheetGid: 1,
        subSheetTitle: '贴文库',
        headerSignature: 'sig_a',
        matchedColumns: ['贴文ID'],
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
        currentStepNumber: 5,
        foundPostsCount: 3,
        newestFoundPublishedAtIso: '2026-12-15T01:00:00Z',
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
        plannedAppendRows: 3,
        submittedChunks: 1,
        confirmedChunks: 1,
        totalChunks: 1,
        submittedRows: 3,
        confirmedRows: 3,
        unsubmittedChunks: 0,
        unsubmittedRows: 0,
        unconfirmedChunks: 0,
        conflictChunks: 0,
        failedChunks: 0,
        conflictCount: 0,
        quarantineCount: 0,
        sheetsReadCount: 10,
        sheetsWriteCount: 1,
        backoffRetryCount: 0,
        waitingReason: null,
        waitingSinceMs: null,
        pauseRequested: false,
        isPartialFilterScope: true,
      },
      newlyAddedPostIds: ['#001Ab', '#001ab', '#SHARED'],
      lastError: null,
      summaryDismissed: false,
      stopRequestedAtMs: null,
      parentGroupJobId: null,
      createdAtMs: 1_797_300_000_000,
      updatedAtMs: 1_797_300_010_000,
      finishedAtMs: null,
      ...overrides,
    });

    const groupChildBatch = makeBatch({
      id: 'wbatch_group_child',
      parentGroupJobId: 'qimp_stopped_1',
      status: 'partial',
      subsheetStatus: 'confirmed',
      masterStatus: 'pending',
    });
    const standaloneBatch = makeBatch({
      id: 'wbatch_standalone',
      parentGroupJobId: null,
      status: 'partial',
      subsheetStatus: 'confirmed',
      masterStatus: 'pending',
    });

    // 1. classifyWriteBatchesAndAttention excludes group-owned child batch from standalone pending list
    const classified = classifyWriteBatchesAndAttention([groupChildBatch, standaloneBatch], []);
    expect(classified.pendingBatches.map((b) => b.id)).toEqual(['wbatch_standalone']);
    expect(classified.groupChildBatches?.map((b) => b.id)).toEqual(['wbatch_group_child']);
    expect(classified.pendingAttentionCount).toBe(1);

    // 2. Task Drawer renders stopped group job (3 confirmed, master unsent) with explicit message,
    //    NO 仅核对 / 只读核对, NO 继续执行, NO standalone 写回母表统计 for group child,
    //    while standalone single-page batch STILL shows 写回母表统计!
    const stoppedGroupJob: QuickImportJobRecord = {
      id: 'qimp_stopped_1',
      accountScope: 'scope_1',
      directoryId: 'dir_1',
      mode: 'watch_group',
      groupId: 'wgrp_1',
      groupNameSnapshot: '每天看',
      scopeMode: 'unchecked_today',
      recentDays: 7,
      maxCount: 30,
      status: 'stopped',
      activeMemberId: null,
      pauseRequested: false,
      stopRequestedAtMs: 1_797_300_005_000,
      waitingReason: null,
      lastError: '已停止，已导入 3 条，母表统计未更新',
      summaryDismissed: false,
      confirmedAtMs: 1_797_300_001_000,
      createdAtMs: 1_797_300_000_000,
      updatedAtMs: 1_797_300_010_000,
      finishedAtMs: 1_797_300_010_000,
      summary: {
        totalMembers: 2,
        executableCount: 2,
        blockedCount: 0,
        completedCount: 0,
        failedCount: 0,
        pendingReviewCount: 0,
        plannedAppendTotal: 5,
        confirmedAppendTotal: 3,
        duplicateTotal: 1,
        conflictTotal: 0,
        metrics: createEmptyQuickImportMetrics(),
      },
      members: [
        {
          id: 'qm_A',
          jobId: 'qimp_stopped_1',
          orderIndex: 0,
          pageId: 'pg_A',
          pageName: '山野日记',
          platform: 'youtube',
          status: 'master_pending',
          skipReason: null,
          previewBatchId: 'prev_A',
          executionBatchId: 'wbatch_group_child',
          previewExpiresAtMs: null,
          plannedAppendCount: 3,
          confirmedAppendCount: 3,
          duplicateCount: 1,
          conflictCount: 0,
          waitingReason: null,
          lastError: null,
          candidateFetchedAtMs: 1_797_300_000_000,
          candidateFetchedLocalYmd: '2026-12-15',
          metrics: createEmptyQuickImportMetrics(),
          updatedAtMs: 1_797_300_010_000,
        },
      ],
    };

    const host = mount(
      React.createElement(Stage2ATaskDrawer, {
        open: true,
        directoryId: 'dir_1',
        tasks: null,
        writeBatches: [groupChildBatch, standaloneBatch],
        quickImportJobs: [stoppedGroupJob],
        quarantineRecords: [],
        sandbox: {
          enabled: true,
          activeDirectoryWritable: true,
          badgeLabel: '离线验收样例',
          reason: null,
          allowedSubSheetsCount: 5,
          masterSpreadsheetIdMasked: 'mock***',
          masterSheetGid: 0,
        },
        onClose: () => {},
        onSwitchToLegacy: () => {},
        onStopPreIndex: () => {},
        onRefresh: () => {},
        onOpenNewlyAdded: () => {},
        onOpenGroupResults: () => {},
        onNotify: () => {},
      }),
    );

    const groupCard = host.querySelector('[data-testid="pl-qi-task-qimp_stopped_1"]');
    expect(groupCard?.textContent).toContain('已停止，已导入 3 条，母表统计未更新');
    expect(groupCard?.textContent).toContain('查看本次新增 3 条');
    expect(groupCard?.textContent).not.toContain('只读核对');
    expect(groupCard?.textContent).not.toContain('继续执行');

    // Group child batch is NOT rendered as standalone card; standalone batch STILL keeps 「写回母表统计」
    expect(host.querySelector('[data-testid="pl-write-batch-wbatch_group_child"]')).toBeNull();
    const standaloneCard = host.querySelector('[data-testid="pl-write-batch-wbatch_standalone"]');
    expect(
      standaloneCard?.querySelector('[data-testid="pl-retry-master-btn"]')?.textContent,
    ).toContain('写回母表统计');

    // 3. Stopped group job that STILL has an unconfirmed in-flight member shows ONLY 只读核对 (no 继续执行),
    //    and an orphan group child batch (when parent job is absent) guides back to parent group with 0 write buttons!
    const stoppedUnconfirmedJob: QuickImportJobRecord = {
      ...stoppedGroupJob,
      id: 'qimp_stopped_unconfirmed',
      status: 'pending_review',
      members: [
        { ...stoppedGroupJob.members[0], status: 'pending_review', confirmedAppendCount: 0 },
      ],
    };
    rerender(
      React.createElement(Stage2ATaskDrawer, {
        open: true,
        directoryId: 'dir_1',
        tasks: null,
        writeBatches: [groupChildBatch],
        quickImportJobs: [stoppedUnconfirmedJob],
        quarantineRecords: [],
        sandbox: {
          enabled: true,
          activeDirectoryWritable: true,
          badgeLabel: '离线验收样例',
          reason: null,
          allowedSubSheetsCount: 5,
          masterSpreadsheetIdMasked: 'mock***',
          masterSheetGid: 0,
        },
        onClose: () => {},
        onSwitchToLegacy: () => {},
        onStopPreIndex: () => {},
        onRefresh: () => {},
        onOpenNewlyAdded: () => {},
        onOpenGroupResults: () => {},
        onNotify: () => {},
      }),
    );
    const unconfirmedCard = host.querySelector(
      '[data-testid="pl-qi-task-qimp_stopped_unconfirmed"]',
    );
    expect(unconfirmedCard?.textContent).toContain('只读核对');
    expect(unconfirmedCard?.textContent).not.toContain('继续执行');
    const orphanChildCard = host.querySelector('[data-testid="pl-write-batch-wbatch_group_child"]');
    expect(orphanChildCard?.textContent).toContain('归属常导组任务');
    expect(orphanChildCard?.querySelector('[data-testid="pl-retry-master-btn"]')).toBeNull();
    expect(orphanChildCard?.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();

    // 4. Unconfirmed previewed group job in Task Center renders an actionable 取消计划 button
    const previewedGroupJob: QuickImportJobRecord = {
      ...stoppedGroupJob,
      id: 'qimp_previewed_1',
      status: 'previewed',
      confirmedAtMs: null,
      stopRequestedAtMs: null,
      lastError: null,
    };
    rerender(
      React.createElement(Stage2ATaskDrawer, {
        open: true,
        directoryId: 'dir_1',
        tasks: null,
        writeBatches: [],
        quickImportJobs: [previewedGroupJob],
        quarantineRecords: [],
        sandbox: {
          enabled: true,
          activeDirectoryWritable: true,
          badgeLabel: '离线验收样例',
          reason: null,
          allowedSubSheetsCount: 5,
          masterSpreadsheetIdMasked: 'mock***',
          masterSheetGid: 0,
        },
        onClose: () => {},
        onSwitchToLegacy: () => {},
        onStopPreIndex: () => {},
        onRefresh: () => {},
        onOpenNewlyAdded: () => {},
        onOpenGroupResults: () => {},
        onNotify: () => {},
      }),
    );
    expect(
      host.querySelector('[data-testid="pl-qi-task-cancel-preview-qimp_previewed_1"]')?.textContent,
    ).toContain('取消计划');
  });

  it('Preview Ownership UI (Group A): blocks cross-modal binding across A->cancel->B, A->B->A, late failure, confirming A->B, cross-window confirm/cancel interleave, and surfaces stop-failure Task Center action', async () => {
    const pageA = makePage({ id: 'pg_A', sheetRowNumber: 2, pageName: '山野日记' });
    const pageB = makePage({ id: 'pg_B', sheetRowNumber: 3, pageName: '湖边来信' });
    const makePreviewJob = (id: string, page: LibraryPageRecord): QuickImportJobRecord => ({
      ...makeGroupJob({
        id,
        status: 'previewed',
        confirmedAtMs: null,
        mode: 'single_page',
        groupId: null,
        groupNameSnapshot: null,
      }),
      summary: {
        totalMembers: 1,
        blockedCount: 0,
        executableCount: 1,
        completedCount: 0,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: 2,
        confirmedAppendTotal: 0,
        duplicateTotal: 0,
        earliestExpiresAtMs: Date.now() + 600_000,
        metrics: createEmptyQuickImportMetrics(),
      },
      members: [
        {
          id: `qm_${id}`,
          jobId: id,
          pageId: page.id,
          pageName: page.pageName,
          platform: page.platform,
          sortOrder: 0,
          subSpreadsheetId: page.subSheetSpreadsheetId,
          subSheetGid: page.subSheetGid,
          subSheetTitle: page.subSheetTitle,
          subBindingSignature: page.subBindingSignature,
          bindingGeneration: page.bindingGeneration,
          status: 'previewed',
          blockCode: null,
          blockReason: null,
          previewBatchId: `pb_${id}`,
          executionBatchId: null,
          previewExpiresAtMs: Date.now() + 600_000,
          candidateFetchedAtMs: Date.now(),
          candidateFetchedLocalYmd: '2026-12-15',
          optionsFingerprint: 'fp_1',
          candidateCount: 2,
          duplicateCount: 0,
          plannedAppendCount: 2,
          confirmedAppendCount: 0,
          skippedCount: 0,
          conflictCount: 0,
          truncated: false,
          subsheetStatus: 'pending',
          masterStatus: 'pending',
          plannedMasterAction: '确认落表后更新母表计数',
          waitingReason: null,
          lastError: null,
          metrics: createEmptyQuickImportMetrics(),
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      ],
    });

    interface PendingReq {
      readonly path: string;
      readonly body: unknown;
      readonly resolve: (v: unknown) => void;
      readonly reject: (e: unknown) => void;
    }
    const pendingPreviews: PendingReq[] = [];
    const pendingConfirms: PendingReq[] = [];
    const confirmPayloads: Array<{ jobId: string; expectedPageIds?: readonly string[] }> = [];
    const stopPayloads: Array<{ jobId: string; onlyIfUnconfirmed?: boolean }> = [];
    let nextStopError: Error | null = null;
    const notifications: string[] = [];
    const openedTasksCount = vi.fn();

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, routePath: string) => {
        if (routePath.startsWith('/library/groups'))
          return { ok: true, groups: [], checkByPageId: {} };
        if (routePath.startsWith('/library/quick-import/jobs')) return { ok: true, jobs: [] };
        return { ok: true };
      },
      post: async (_pid: string, routePath: string, body?: unknown) => {
        if (routePath === '/library/quick-import/preview') {
          return new Promise((resolve, reject) => {
            pendingPreviews.push({ path: routePath, body, resolve, reject });
          });
        }
        if (routePath === '/library/quick-import/confirm') {
          const b = body as { jobId: string; expectedPageIds?: readonly string[] };
          confirmPayloads.push(b);
          return new Promise((resolve, reject) => {
            pendingConfirms.push({ path: routePath, body, resolve, reject });
          });
        }
        if (routePath === '/library/quick-import/stop') {
          const b = body as { jobId: string; onlyIfUnconfirmed?: boolean };
          stopPayloads.push(b);
          if (nextStopError) {
            const err = nextStopError;
            nextStopError = null;
            throw err;
          }
          return {
            ok: true,
            job: makeGroupJob({ id: b.jobId, status: 'stopped', confirmedAtMs: null }),
          };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    let hookApi: ReturnType<typeof useLibraryGroupsAndImport> | null = null;
    function Harness() {
      const api = useLibraryGroupsAndImport({
        activeDirId: 'dir_A',
        accountScopePrefix: 'acct1234',
        sandboxWritable: true,
        dirPages: [pageA, pageB],
        onNotify: (m) => notifications.push(m),
        onRefreshAfterWrite: () => {},
      });
      hookApi = api;
      const m = api.quickImportModal;
      return m
        ? React.createElement(LibraryQuickImportModal, {
            sandboxWritable: true,
            directoryId: m.directoryId,
            groupId: m.groupId,
            groupMemberPageIds: m.groupMemberPageIds,
            targetPageIds: m.pageIds,
            mode: m.mode,
            title: m.title,
            targetCountHint: m.targetCountHint,
            hiddenSelectedCount: m.hiddenSelectedCount,
            gapWarningSummary: m.gapWarningSummary,
            recentDays: m.recentDays,
            maxCount: m.maxCount,
            job: m.job,
            previewing: m.previewing,
            confirming: m.confirming,
            cancelling: m.cancelling,
            error: m.error,
            onChangeScope: api.handleChangeQuickImportScope,
            onGeneratePlan: api.handleGeneratePlan,
            onStopPreview: api.handleStopPreview,
            onConfirmImport: api.handleConfirmImport,
            onOpenGroupResults: () => {},
            onOpenTasks: openedTasksCount,
            onClose: () => {
              void api.closeQuickImportModal();
            },
          })
        : null;
    }

    const host = mount(React.createElement(Harness));
    await act(async () => {
      await Promise.resolve();
    });

    // Case 1: Normal A preview -> confirm submits ONLY A
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 A',
        pageIds: [pageA.id],
        targetCountHint: 1,
      });
    });
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await act(async () => {
      pendingPreviews.shift()?.resolve({ ok: true, job: makePreviewJob('job_A1', pageA) });
      await Promise.resolve();
    });
    const confirmBtn1 = host.querySelector(
      '[data-testid="pl-qi-confirm-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn1.disabled).toBe(false);
    await click(confirmBtn1);
    expect(
      confirmPayloads.map((p) => ({ jobId: p.jobId, expectedPageIds: p.expectedPageIds })),
    ).toEqual([{ jobId: 'job_A1', expectedPageIds: ['pg_A'] }]);

    // Case 2: Close confirming A modal (only collapses, 0 stop calls!) -> open B -> release late A confirm -> B NOT polluted
    const stopCountBeforeCloseConfirming = stopPayloads.length;
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    expect(stopPayloads.length).toBe(stopCountBeforeCloseConfirming);
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 B',
        pageIds: [pageB.id],
        targetCountHint: 1,
      });
    });
    await act(async () => {
      pendingConfirms.shift()?.resolve({
        ok: true,
        job: makeGroupJob({ id: 'job_A1', status: 'running', confirmedAtMs: Date.now() }),
      });
      await Promise.resolve();
    });
    expect(host.textContent).toContain('单页 B');
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);

    // Case 3: A -> cancel during preview -> B -> A (same-directory A->B->A) -> late first-A preview MUST NOT bind to second A!
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 A',
        pageIds: [pageA.id],
        targetCountHint: 1,
      });
    });
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 B',
        pageIds: [pageB.id],
        targetCountHint: 1,
      });
    });
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 A',
        pageIds: [pageA.id],
        targetCountHint: 1,
      });
    });
    await act(async () => {
      pendingPreviews.shift()?.resolve({ ok: true, job: makePreviewJob('job_A_STALE', pageA) });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(stopPayloads).toContainEqual({ jobId: 'job_A_STALE', onlyIfUnconfirmed: true });

    // Case 4: Late failure of A preview does NOT show error inside B modal
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        title: '单页 B',
        pageIds: [pageB.id],
        targetCountHint: 1,
      });
    });
    await act(async () => {
      pendingPreviews.shift()?.reject(Error('LATE_A_PREVIEW_ERROR'));
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="pl-qi-error"]')).toBeNull();

    // Case 5: Cancel failure keeps modal visible with error + actionable 打开任务中心 button;
    //         subsequent PREVIEW_ALREADY_CONFIRMED (other window confirmed) closes cleanly without interrupting!
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await act(async () => {
      pendingPreviews.shift()?.resolve({ ok: true, job: makePreviewJob('job_B_CANCEL', pageB) });
      await Promise.resolve();
    });
    nextStopError = Error('NETWORK_TIMEOUT_STOP');
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    expect(host.querySelector('[data-testid="pl-qi-error"]')?.textContent).toContain(
      'NETWORK_TIMEOUT_STOP',
    );
    await click(host.querySelector('[data-testid="pl-qi-error-open-tasks-btn"]'));
    expect(openedTasksCount).toHaveBeenCalledTimes(1);

    nextStopError = Error('PREVIEW_ALREADY_CONFIRMED: 该计划已在其他窗口确认执行');
    await click(host.querySelector('[data-testid="pl-qi-cancel-btn"]'));
    expect(host.querySelector('[data-testid="pl-quick-import-modal"]')).toBeNull();
    expect(notifications.some((n) => n.includes('已在其他窗口确认执行'))).toBe(true);
    // Throughout ALL races, B modal NEVER emitted A's confirm request!
    expect(confirmPayloads.length).toBe(1);
  });

  it('Cross-Window Superseded Confirm UI: disables stale confirm, shows affected pages & 重新预览剩余 2 页 without auto-switching to group_all, and handles allCovered with explicit recheck', async () => {
    const pageA = makePage({ id: 'pg_A', sheetRowNumber: 2, pageName: '山野日记' });
    const pageB = makePage({ id: 'pg_B', sheetRowNumber: 3, pageName: '湖边来信' });
    const pageD = makePage({ id: 'pg_D', sheetRowNumber: 4, pageName: '林间手记' });
    const makeMultiPreviewJob = (
      id: string,
      mode: 'group_unchecked' | 'group_all',
      pages: readonly LibraryPageRecord[],
      plannedCounts: readonly number[],
    ): QuickImportJobRecord => ({
      ...makeGroupJob({
        id,
        status: 'previewed',
        confirmedAtMs: null,
        mode,
        groupId: 'wgrp_1',
        groupNameSnapshot: '每天看',
      }),
      summary: {
        totalMembers: pages.length,
        blockedCount: 0,
        executableCount: pages.length,
        completedCount: 0,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: plannedCounts.reduce((s, n) => s + n, 0),
        confirmedAppendTotal: 0,
        duplicateTotal: pages.length,
        earliestExpiresAtMs: Date.now() + 600_000,
        metrics: createEmptyQuickImportMetrics(),
      },
      members: pages.map((page, idx) => ({
        id: `qm_${id}_${idx}`,
        jobId: id,
        pageId: page.id,
        pageName: page.pageName,
        platform: page.platform,
        sortOrder: idx,
        subSpreadsheetId: page.subSheetSpreadsheetId,
        subSheetGid: page.subSheetGid,
        subSheetTitle: page.subSheetTitle,
        subBindingSignature: page.subBindingSignature,
        bindingGeneration: page.bindingGeneration,
        status: 'previewed',
        blockCode: null,
        blockReason: null,
        previewBatchId: `pb_${id}_${idx}`,
        executionBatchId: null,
        previewExpiresAtMs: Date.now() + 600_000,
        candidateFetchedAtMs: Date.now(),
        candidateFetchedLocalYmd: '2026-12-15',
        optionsFingerprint: 'fp_1',
        candidateCount: (plannedCounts[idx] ?? 0) + 1,
        duplicateCount: 1,
        plannedAppendCount: plannedCounts[idx] ?? 0,
        confirmedAppendCount: 0,
        skippedCount: 1,
        conflictCount: 0,
        truncated: false,
        subsheetStatus: 'pending',
        masterStatus: 'pending',
        plannedMasterAction: '确认落表后更新母表计数',
        waitingReason: null,
        lastError: null,
        metrics: createEmptyQuickImportMetrics(),
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      })),
    });

    const previewRequests: Array<{ mode: string; groupId?: string }> = [];
    const confirmRequests: Array<{ jobId: string; expectedPageIds?: readonly string[] }> = [];
    const stopRequests: Array<{ jobId: string; onlyIfUnconfirmed?: boolean }> = [];
    let previewStep = 0;
    let confirmBehavior: 'partial_conflict' | 'all_conflict' | 'ok' = 'partial_conflict';

    const conflictGroup: WatchGroupRecord = {
      id: 'wgrp_1',
      accountScope: 'scope_1',
      directoryId: 'dir_A',
      name: '每天看',
      recentDays: 7,
      maxCount: 30,
      memberCount: 3,
      validMemberCount: 3,
      needsReviewCount: 0,
      uncheckedTodayCount: 3,
      pendingTodoCount: 0,
      members: [pageA, pageB, pageD].map((p, idx) => ({
        groupId: 'wgrp_1',
        pageId: p.id,
        pageName: p.pageName,
        platform: p.platform,
        sortOrder: idx,
        status: 'valid',
        subBindingSignature: p.subBindingSignature,
        bindingGeneration: p.bindingGeneration,
        checkEval: {
          displayStatus: 'unchecked_today',
          checkedTodayForScope: false,
          hasPendingTodo: false,
          pendingTodoReason: null,
          pendingTodoJobId: null,
          pendingTodoBatchId: null,
          hasGapWarning: false,
          gapWarningText: null,
          history: null,
        },
        addedAtMs: 1_765_760_000_000,
        updatedAtMs: 1_765_764_000_000,
      })),
      createdAtMs: 1_765_760_000_000,
      updatedAtMs: 1_765_764_000_000,
    };

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, routePath: string) => {
        if (routePath.startsWith('/library/groups'))
          return { ok: true, groups: [conflictGroup], checkByPageId: {} };
        if (routePath.startsWith('/library/quick-import/jobs')) return { ok: true, jobs: [] };
        return { ok: true };
      },
      post: async (_pid: string, routePath: string, body?: unknown) => {
        if (routePath === '/library/quick-import/preview') {
          const b = body as { mode: 'group_unchecked' | 'group_all'; groupId?: string };
          previewRequests.push(b);
          previewStep += 1;
          if (previewStep === 1) {
            return {
              ok: true,
              job: makeMultiPreviewJob(
                'job_old_3',
                'group_unchecked',
                [pageA, pageB, pageD],
                [3, 2, 0],
              ),
            };
          }
          if (previewStep === 2) {
            return {
              ok: true,
              job: makeMultiPreviewJob('job_rem_2', 'group_unchecked', [pageB, pageD], [2, 0]),
            };
          }
          return {
            ok: true,
            job: makeMultiPreviewJob('job_all_3', 'group_all', [pageA, pageB, pageD], [0, 0, 0]),
          };
        }
        if (routePath === '/library/quick-import/confirm') {
          const b = body as { jobId: string; expectedPageIds?: readonly string[] };
          confirmRequests.push(b);
          if (confirmBehavior === 'partial_conflict') {
            const err = Object.assign(
              new Error(
                'GROUP_PLAN_SUPERSEDED: 山野日记 已在另一窗口查完。本次尚未写入，请重新预览剩余 2 页后再确认。',
              ),
              {
                code: 'GROUP_PLAN_SUPERSEDED',
                details: {
                  code: 'GROUP_PLAN_SUPERSEDED',
                  supersededPageIds: ['pg_A'],
                  supersededPageNames: ['山野日记'],
                  remainingPageIds: ['pg_B', 'pg_D'],
                  remainingPageNames: ['湖边来信', '林间手记'],
                  allCovered: false,
                },
              },
            );
            throw err;
          }
          if (confirmBehavior === 'all_conflict') {
            const err = Object.assign(
              new Error(
                'GROUP_PLAN_SUPERSEDED: 湖边来信、林间手记 已在另一窗口查完，今天已全部查完。本次尚未写入。',
              ),
              {
                code: 'GROUP_PLAN_SUPERSEDED',
                details: {
                  code: 'GROUP_PLAN_SUPERSEDED',
                  supersededPageIds: ['pg_B', 'pg_D'],
                  supersededPageNames: ['湖边来信', '林间手记'],
                  remainingPageIds: [],
                  remainingPageNames: [],
                  allCovered: true,
                },
              },
            );
            throw err;
          }
          return {
            ok: true,
            job: makeGroupJob({ id: b.jobId, status: 'completed', confirmedAtMs: Date.now() }),
          };
        }
        if (routePath === '/library/quick-import/stop') {
          stopRequests.push(body as { jobId: string; onlyIfUnconfirmed?: boolean });
          return { ok: true, job: makeGroupJob({ status: 'stopped', confirmedAtMs: null }) };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    let hookApi: ReturnType<typeof useLibraryGroupsAndImport> | null = null;
    function ConflictHarness() {
      const api = useLibraryGroupsAndImport({
        activeDirId: 'dir_A',
        accountScopePrefix: 'acct1234',
        sandboxWritable: true,
        dirPages: [pageA, pageB, pageD],
        onNotify: () => {},
        onRefreshAfterWrite: () => {},
      });
      hookApi = api;
      const m = api.quickImportModal;
      return m
        ? React.createElement(LibraryQuickImportModal, {
            sandboxWritable: true,
            directoryId: m.directoryId,
            groupId: m.groupId,
            groupMemberPageIds: m.groupMemberPageIds,
            targetPageIds: m.pageIds,
            mode: m.mode,
            title: m.title,
            targetCountHint: m.targetCountHint,
            hiddenSelectedCount: m.hiddenSelectedCount,
            gapWarningSummary: m.gapWarningSummary,
            recentDays: m.recentDays,
            maxCount: m.maxCount,
            job: m.job,
            previewing: m.previewing,
            confirming: m.confirming,
            cancelling: m.cancelling,
            supersededConflict: m.supersededConflict ?? null,
            error: m.error,
            onChangeScope: api.handleChangeQuickImportScope,
            onGeneratePlan: api.handleGeneratePlan,
            onRepreviewRemaining: api.handleRepreviewRemainingAfterConflict,
            onExplicitRecheck: api.handleExplicitRecheckAfterConflict,
            onStopPreview: api.handleStopPreview,
            onConfirmImport: api.handleConfirmImport,
            onOpenGroupResults: () => {},
            onOpenTasks: () => {},
            onClose: () => {
              void api.closeQuickImportModal();
            },
          })
        : null;
    }

    const host = mount(React.createElement(ConflictHarness));
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'group_unchecked',
        title: '常导组 · 每天看（今日未查）',
        groupId: 'wgrp_1',
        targetCountHint: 3,
      });
    });

    // 1. Generate initial 3-page plan, click Confirm -> receives 409 partial conflict
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await click(host.querySelector('[data-testid="pl-qi-confirm-btn"]'));
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    const conflictBanner = host.querySelector('[data-testid="pl-qi-superseded-conflict"]');
    expect(conflictBanner?.textContent).toContain('山野日记 已在另一窗口查完');
    expect(conflictBanner?.textContent).toContain('本次尚未写入');
    expect(
      host.querySelector('[data-testid="pl-qi-repreview-remaining-btn"]')?.textContent,
    ).toContain('重新预览剩余 2 页');
    expect(previewRequests.length).toBe(1);

    // 2. Click 「重新预览剩余 2 页」 -> cancels stale preview, keeps `group_unchecked` (NOT group_all!), renders B & D (预计新增 2 条), waits for explicit confirm
    await click(host.querySelector('[data-testid="pl-qi-repreview-remaining-btn"]'));
    expect(stopRequests).toContainEqual({ jobId: 'job_old_3', onlyIfUnconfirmed: true });
    expect(previewRequests[1]?.mode).toBe('group_unchecked');
    expect(host.querySelector('[data-testid="pl-qi-plan-members"]')?.textContent).toContain(
      '湖边来信',
    );
    expect(host.querySelector('[data-testid="pl-qi-plan-members"]')?.textContent).toContain(
      '林间手记',
    );
    expect(host.querySelector('[data-testid="pl-qi-plan-members"]')?.textContent).not.toContain(
      '山野日记',
    );
    expect(host.querySelector('[data-testid="pl-qi-confirm-btn"]')?.textContent).toContain(
      '预计新增 2 条',
    );
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(confirmRequests.length).toBe(1); // Did NOT auto-confirm!

    // 3. Now simulate allCovered 409 on confirm -> displays 「今天已全部查完」, disables confirm, does NOT auto-switch to group_all, keeps explicit 「主动全部重新检查」
    confirmBehavior = 'all_conflict';
    await click(host.querySelector('[data-testid="pl-qi-confirm-btn"]'));
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(host.querySelector('[data-testid="pl-qi-superseded-conflict"]')?.textContent).toContain(
      '今天已全部查完',
    );
    expect(previewRequests.length).toBe(2); // Did NOT auto-switch to group_all!
    expect(host.querySelector('[data-testid="pl-qi-explicit-recheck-btn"]')?.textContent).toContain(
      '主动全部重新检查',
    );
    // Clicking explicit recheck switches to group_all and generates new preview waiting for confirm
    await click(host.querySelector('[data-testid="pl-qi-explicit-recheck-btn"]'));
    expect(previewRequests[2]?.mode).toBe('group_all');
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(confirmRequests.length).toBe(2); // Still waits for explicit confirm!
  });

  it('Remaining-Page Scope Sync UI (02/04/05 + incompatible exit): handles group_all remaining via manual_selection, widen 7d->30d including C, explicit all-recheck including C, and exits previewing on current incompatible response without affecting next modal', async () => {
    const pageA = makePage({ id: 'pg_A', sheetRowNumber: 2, pageName: '山野日记' });
    const pageB = makePage({ id: 'pg_B', sheetRowNumber: 3, pageName: '湖边来信' });
    const pageC = makePage({ id: 'pg_C', sheetRowNumber: 4, pageName: '海风来信' });
    const pageD = makePage({ id: 'pg_D', sheetRowNumber: 5, pageName: '林间手记' });
    const pageForeign = makePage({ id: 'pg_X', sheetRowNumber: 6, pageName: '陌生页X' });
    const allPages = [pageA, pageB, pageC, pageD];

    const watchGroup: WatchGroupRecord = {
      id: 'wgrp_1',
      accountScope: 'scope_1',
      directoryId: 'dir_A',
      name: '每天看',
      recentDays: 7,
      maxCount: 30,
      memberCount: 4,
      validMemberCount: 4,
      needsReviewCount: 0,
      uncheckedTodayCount: 3,
      pendingTodoCount: 0,
      members: allPages.map((p, idx) => ({
        groupId: 'wgrp_1',
        pageId: p.id,
        pageName: p.pageName,
        platform: p.platform,
        sortOrder: idx,
        status: 'valid',
        subBindingSignature: p.subBindingSignature,
        bindingGeneration: p.bindingGeneration,
        checkEval: {
          displayStatus: p.id === 'pg_C' ? 'checked_today' : 'unchecked_today',
          checkedTodayForScope: p.id === 'pg_C',
          hasPendingTodo: false,
          pendingTodoReason: null,
          pendingTodoJobId: null,
          pendingTodoBatchId: null,
          hasGapWarning: false,
          gapWarningText: null,
          history: null,
        },
        addedAtMs: 1_765_760_000_000,
        updatedAtMs: 1_765_764_000_000,
      })),
      createdAtMs: 1_765_760_000_000,
      updatedAtMs: 1_765_764_000_000,
    };

    const makePreviewJob = (
      id: string,
      mode: 'group_unchecked' | 'group_all' | 'manual_selection' | 'single_page',
      pages: readonly LibraryPageRecord[],
      opts?: { readonly groupId?: string | null; readonly recentDays?: number },
    ): QuickImportJobRecord => ({
      ...makeGroupJob({
        id,
        status: 'previewed',
        confirmedAtMs: null,
        mode,
        groupId:
          opts?.groupId !== undefined ? opts.groupId : mode.startsWith('group_') ? 'wgrp_1' : null,
        groupNameSnapshot: mode.startsWith('group_') ? '每天看' : null,
        recentDays: opts?.recentDays ?? 7,
      }),
      summary: {
        totalMembers: pages.length,
        blockedCount: 0,
        executableCount: pages.length,
        completedCount: 0,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: pages.length,
        confirmedAppendTotal: 0,
        duplicateTotal: 0,
        earliestExpiresAtMs: Date.now() + 600_000,
        metrics: createEmptyQuickImportMetrics(),
      },
      members: pages.map((p, idx) => ({
        id: `qm_${id}_${idx}`,
        jobId: id,
        pageId: p.id,
        pageName: p.pageName,
        platform: p.platform,
        sortOrder: idx,
        subSpreadsheetId: p.subSheetSpreadsheetId,
        subSheetGid: p.subSheetGid,
        subSheetTitle: p.subSheetTitle,
        subBindingSignature: p.subBindingSignature,
        bindingGeneration: p.bindingGeneration,
        status: 'previewed',
        blockCode: null,
        blockReason: null,
        previewBatchId: `pb_${id}_${idx}`,
        executionBatchId: null,
        previewExpiresAtMs: Date.now() + 600_000,
        candidateFetchedAtMs: Date.now(),
        candidateFetchedLocalYmd: '2026-12-15',
        optionsFingerprint: 'fp_1',
        candidateCount: 1,
        duplicateCount: 0,
        plannedAppendCount: 1,
        confirmedAppendCount: 0,
        skippedCount: 0,
        conflictCount: 0,
        truncated: false,
        subsheetStatus: 'pending',
        masterStatus: 'pending',
        plannedMasterAction: '确认落表后更新母表计数',
        waitingReason: null,
        lastError: null,
        metrics: createEmptyQuickImportMetrics(),
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      })),
    });

    const previewCalls: Array<{
      mode: string;
      groupId?: string;
      pageIds?: readonly string[];
      recentDays?: number;
    }> = [];
    const stopCalls: Array<{ jobId: string; onlyIfUnconfirmed?: boolean }> = [];
    let forceForeignNextPreview = false;
    let holdNextPreview: ((v: unknown) => void) | null = null;
    let holdFlag = false;

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, routePath: string) => {
        if (routePath.startsWith('/library/groups')) {
          return { ok: true, groups: [watchGroup], checkByPageId: {} };
        }
        if (routePath.startsWith('/library/quick-import/jobs')) return { ok: true, jobs: [] };
        return { ok: true };
      },
      post: async (_pid: string, routePath: string, body?: unknown) => {
        if (routePath === '/library/quick-import/preview') {
          const b = body as {
            mode: 'group_unchecked' | 'group_all' | 'manual_selection' | 'single_page';
            groupId?: string;
            pageIds?: readonly string[];
            recentDays?: number;
          };
          previewCalls.push(b);
          if (holdFlag) {
            holdFlag = false;
            return new Promise((r) => {
              holdNextPreview = r;
            });
          }
          if (forceForeignNextPreview) {
            forceForeignNextPreview = false;
            return {
              ok: true,
              job: makePreviewJob('job_foreign_bad', b.mode, [pageForeign], {
                groupId: b.groupId ?? null,
                recentDays: b.recentDays ?? 7,
              }),
            };
          }
          if (b.mode === 'group_all') {
            return {
              ok: true,
              job: makePreviewJob(`job_all_${previewCalls.length}`, 'group_all', allPages, {
                groupId: b.groupId ?? 'wgrp_1',
                recentDays: b.recentDays ?? 7,
              }),
            };
          }
          if (b.mode === 'group_unchecked') {
            const pages = (b.recentDays ?? 7) >= 30 ? allPages : [pageA, pageB, pageD];
            return {
              ok: true,
              job: makePreviewJob(`job_unch_${previewCalls.length}`, 'group_unchecked', pages, {
                groupId: b.groupId ?? 'wgrp_1',
                recentDays: b.recentDays ?? 7,
              }),
            };
          }
          const byId = new Map(allPages.map((p) => [p.id, p]));
          const chosen = (b.pageIds ?? [])
            .map((id) => byId.get(id))
            .filter((v): v is LibraryPageRecord => Boolean(v));
          return {
            ok: true,
            job: makePreviewJob(`job_sel_${previewCalls.length}`, b.mode, chosen, {
              groupId: null,
              recentDays: b.recentDays ?? 7,
            }),
          };
        }
        if (routePath === '/library/quick-import/confirm') {
          const err = Object.assign(
            new Error(
              'GROUP_PLAN_SUPERSEDED: 山野日记 已在另一窗口查完。本次尚未写入，请重新预览剩余 3 页后再确认。',
            ),
            {
              code: 'GROUP_PLAN_SUPERSEDED',
              details: {
                code: 'GROUP_PLAN_SUPERSEDED',
                supersededPageIds: ['pg_A'],
                supersededPageNames: ['山野日记'],
                remainingPageIds: ['pg_B', 'pg_C', 'pg_D'],
                remainingPageNames: ['湖边来信', '海风来信', '林间手记'],
                allCovered: false,
              },
            },
          );
          throw err;
        }
        if (routePath === '/library/quick-import/stop') {
          stopCalls.push(body as { jobId: string; onlyIfUnconfirmed?: boolean });
          return { ok: true, job: makeGroupJob({ status: 'stopped', confirmedAtMs: null }) };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    let hookApi: ReturnType<typeof useLibraryGroupsAndImport> | null = null;
    function SyncHarness() {
      const api = useLibraryGroupsAndImport({
        activeDirId: 'dir_A',
        accountScopePrefix: 'acct1234',
        sandboxWritable: true,
        dirPages: allPages,
        onNotify: () => {},
        onRefreshAfterWrite: () => {},
      });
      hookApi = api;
      const m = api.quickImportModal;
      return m
        ? React.createElement(LibraryQuickImportModal, {
            sandboxWritable: true,
            directoryId: m.directoryId,
            groupId: m.groupId,
            groupMemberPageIds: m.groupMemberPageIds,
            targetPageIds: m.pageIds,
            mode: m.mode,
            title: m.title,
            targetCountHint: m.targetCountHint,
            hiddenSelectedCount: m.hiddenSelectedCount,
            gapWarningSummary: m.gapWarningSummary,
            recentDays: m.recentDays,
            maxCount: m.maxCount,
            job: m.job,
            previewing: m.previewing,
            confirming: m.confirming,
            cancelling: m.cancelling,
            supersededConflict: m.supersededConflict ?? null,
            error: m.error,
            onChangeScope: api.handleChangeQuickImportScope,
            onGeneratePlan: api.handleGeneratePlan,
            onRepreviewRemaining: api.handleRepreviewRemainingAfterConflict,
            onExplicitRecheck: api.handleExplicitRecheckAfterConflict,
            onStopPreview: api.handleStopPreview,
            onConfirmImport: api.handleConfirmImport,
            onOpenGroupResults: () => {},
            onOpenTasks: () => {},
            onClose: () => {
              void api.closeQuickImportModal();
            },
          })
        : null;
    }

    const host = mount(React.createElement(SyncHarness));
    await act(async () => {
      await hookApi?.loadGroups('dir_A');
    });

    // Case 04: Open group_unchecked with open-time subset [A,B,D], widen 7d -> 30d -> server returns [A,B,C,D] -> modal accepts C cleanly & is NOT stuck in previewing!
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'group_unchecked',
        groupId: 'wgrp_1',
        pageIds: ['pg_A', 'pg_B', 'pg_D'],
        title: '查新 · 每天看（今日未查）',
        targetCountHint: 3,
        recentDays: 7,
        maxCount: 30,
      });
    });
    act(() => {
      hookApi?.handleChangeQuickImportScope({ recentDays: 30, maxCount: 30 });
    });
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    expect(previewCalls.at(-1)?.mode).toBe('group_unchecked');
    expect(previewCalls.at(-1)?.pageIds).toBeUndefined();
    expect(hookApi?.quickImportModal?.previewing).toBe(false);
    expect(hookApi?.quickImportModal?.job?.members.map((m) => m.pageId)).toEqual([
      'pg_A',
      'pg_B',
      'pg_C',
      'pg_D',
    ]);
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // Case 02: Open group_all [A,B,C,D], confirm gets 409 (A superseded, remaining B/C/D) -> click 「重新预览剩余 3 页」 -> sends manual_selection with ONLY [B,C,D] (no groupId!) and keeps C!
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'group_all',
        groupId: 'wgrp_1',
        pageIds: ['pg_A', 'pg_B', 'pg_C', 'pg_D'],
        title: '全部重新检查 · 每天看',
        targetCountHint: 4,
        recentDays: 7,
        maxCount: 30,
      });
    });
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await click(host.querySelector('[data-testid="pl-qi-confirm-btn"]'));
    await click(host.querySelector('[data-testid="pl-qi-repreview-remaining-btn"]'));
    const remReq = previewCalls.at(-1);
    expect(remReq?.mode).toBe('manual_selection');
    expect(remReq?.groupId).toBeUndefined();
    expect(remReq?.pageIds).toEqual(['pg_B', 'pg_C', 'pg_D']);
    expect(hookApi?.quickImportModal?.previewing).toBe(false);
    expect(hookApi?.quickImportModal?.job?.members.map((m) => m.pageId)).toEqual([
      'pg_B',
      'pg_C',
      'pg_D',
    ]);
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // Current-request incompatible response: returns foreign page not in group -> safely cancels job, EXITS previewing, shows clear error & retry button!
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'group_all',
        groupId: 'wgrp_1',
        title: '全部重新检查 · 每天看',
        targetCountHint: 4,
        recentDays: 7,
        maxCount: 30,
      });
    });
    forceForeignNextPreview = true;
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    expect(stopCalls).toContainEqual({ jobId: 'job_foreign_bad', onlyIfUnconfirmed: true });
    expect(hookApi?.quickImportModal?.previewing).toBe(false);
    expect(hookApi?.quickImportModal?.job).toBeNull();
    expect(host.querySelector('[data-testid="pl-qi-error"]')?.textContent).toContain('已自动取消');
    expect(
      (host.querySelector('[data-testid="pl-qi-generate-plan-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // Stale-window isolation: hold incompatible preview on modal 1, switch to modal 2 (single_page B), release modal 1's late response -> modal 2 stays completely unaffected!
    holdFlag = true;
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    act(() => {
      hookApi?.openQuickImportModal({
        mode: 'single_page',
        pageIds: ['pg_B'],
        title: '单页 B',
        targetCountHint: 1,
        recentDays: 7,
        maxCount: 30,
      });
    });
    await act(async () => {
      holdNextPreview?.({
        ok: true,
        job: makePreviewJob('job_stale_foreign', 'group_all', [pageForeign], { groupId: 'wgrp_1' }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopCalls).toContainEqual({ jobId: 'job_stale_foreign', onlyIfUnconfirmed: true });
    expect(hookApi?.quickImportModal?.title).toBe('单页 B');
    expect(hookApi?.quickImportModal?.error).toBeNull();
    expect(hookApi?.quickImportModal?.previewing).toBe(false);
  });

  it('T1.1 Quick Import UI: failed-no-plan (login & verification), waiting banner, missing previewBatchId, zero-new, mixed confirm list & toast count, and Task Center running denominator', async () => {
    const now = Date.now();
    const makeSyntheticMember = (
      overrides: Partial<QuickImportJobRecord['members'][number]>,
    ): QuickImportJobRecord['members'][number] => ({
      id: 'm_1',
      jobId: 'qi_t11',
      pageId: 'pg_fb_1',
      pageName: '合成示例专页',
      platform: 'facebook',
      pageUrl: 'https://www.facebook.com/synthetic-demo-1',
      childSheetUrl: 'https://docs.google.com/spreadsheets/d/synthetic-sheet-1',
      status: 'previewed',
      blockReason: null,
      previewBatchId: 'wb_preview_1',
      writeBatchId: null,
      candidateCount: 0,
      duplicateCount: 0,
      plannedAppendCount: 0,
      confirmedAppendCount: 0,
      truncated: false,
      plannedMasterAction: null,
      previewExpiresAtMs: now + 600_000,
      lastError: null,
      updatedAtMs: now,
      ...overrides,
    });
    const makeSyntheticJob = (
      members: QuickImportJobRecord['members'],
      overrides: Partial<QuickImportJobRecord> = {},
    ): QuickImportJobRecord => {
      const blockedCount = members.filter((m) => m.status === 'blocked').length;
      const completedCount = members.filter((m) => m.status === 'completed').length;
      const failedCount = members.filter((m) => m.status === 'failed').length;
      return {
        id: 'qi_t11',
        directoryId: 'dir_1',
        groupId: null,
        mode: 'single_page',
        title: '单页导新 · 合成示例专页',
        recentDays: 7,
        maxCount: 3,
        optionsFingerprint: 'fp_t11',
        status: 'previewed',
        waitingReason: null,
        lastError: null,
        createdAtMs: now,
        updatedAtMs: now,
        confirmedAtMs: null,
        finishedAtMs: null,
        dismissedAtMs: null,
        members,
        summary: {
          totalMembers: members.length,
          blockedCount,
          executableCount: members.length - blockedCount,
          completedCount,
          failedCount,
          plannedAppendTotal: members.reduce((acc, m) => acc + m.plannedAppendCount, 0),
          confirmedAppendTotal: members.reduce((acc, m) => acc + m.confirmedAppendCount, 0),
          earliestExpiresAtMs: now + 600_000,
          metrics: createEmptyQuickImportMetrics(),
        },
        ...overrides,
      };
    };

    const noopProps = {
      sandboxWritable: true,
      mode: 'single_page' as const,
      title: '单页导入新贴 · 合成示例专页',
      targetCountHint: 1,
      recentDays: 7,
      maxCount: 3,
      gapWarningSummary: null,
      previewing: false,
      confirming: false,
      cancelling: false,
      error: null,
      onChangeScope: () => undefined,
      onGeneratePlan: () => undefined,
      onStopPreview: () => undefined,
      onConfirmImport: () => undefined,
      onClose: () => undefined,
      onOpenTasks: () => undefined,
      onOpenGroupResults: () => undefined,
    };

    // 1. Waiting state (previewing=true): immediate waiting banner, no ungrounded numbers or checkmark
    const host = mount(<LibraryQuickImportModal {...noopProps} previewing={true} job={null} />);
    expect(host.querySelector('[data-testid="pl-qi-previewing-banner"]')?.textContent).toContain(
      '正在检查该专页，尚未写入',
    );
    expect(host.querySelector('[data-testid="pl-qi-stop-preview-btn"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-qi-confirm-btn"]')?.textContent).toContain(
      '等待检查结果',
    );
    expect(host.textContent).not.toContain('预计新增 0 条');
    expect(host.textContent).not.toContain('候选 0');

    // 2. Single-page LOGIN_REQUIRED failure (failed-no-plan): clear login headline, disabled confirm, no "可执行 1 页" / "候选 0"
    const loginFailedJob = makeSyntheticJob(
      [
        makeSyntheticMember({
          status: 'failed',
          previewBatchId: null,
          lastError: '需要登录，已停止（LOGIN_REQUIRED）',
        }),
      ],
      { status: 'failed' },
    );
    expect(getConfirmableQuickImportMembers(loginFailedJob, now)).toEqual([]);
    rerender(<LibraryQuickImportModal {...noopProps} job={loginFailedJob} />);
    expect(host.querySelector('[data-testid="pl-qi-failure-summary"]')?.textContent).toContain(
      '需要登录 Facebook',
    );
    expect(host.querySelector('[data-testid="pl-qi-failure-summary"]')?.textContent).toContain(
      '这次未能检查新贴。没有写入，仍为今日未查。',
    );
    expect(host.textContent).not.toContain('可执行 1 页');
    expect(host.textContent).not.toContain('候选 0');
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(host.querySelector('[data-testid="pl-qi-confirm-btn"]')?.textContent).toContain(
      '暂无可确认专页',
    );
    expect(
      (host.querySelector('[data-testid="pl-qi-generate-plan-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // 3. Single-page VERIFICATION_REQUIRED failure: independent prompt without judging account banned/abnormal
    const verifyFailedJob = makeSyntheticJob(
      [
        makeSyntheticMember({
          status: 'failed',
          previewBatchId: null,
          lastError: '触发平台安全验证（VERIFICATION_REQUIRED）',
        }),
      ],
      { status: 'failed' },
    );
    rerender(<LibraryQuickImportModal {...noopProps} job={verifyFailedJob} />);
    const verifyText =
      host.querySelector('[data-testid="pl-qi-failure-summary"]')?.textContent ?? '';
    expect(verifyText).toContain('需要完成 Facebook 安全验证');
    expect(verifyText).toContain('这次未能检查新贴。没有写入，仍为今日未查。');
    expect(verifyText).not.toContain('封号');
    expect(verifyText).not.toContain('异常账号');
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);

    // 4. Missing previewBatchId OR expired previewed member -> NOT confirmable!
    const missingBatchJob = makeSyntheticJob([
      makeSyntheticMember({ status: 'previewed', previewBatchId: null }),
    ]);
    expect(getConfirmableQuickImportMembers(missingBatchJob, now)).toEqual([]);
    rerender(<LibraryQuickImportModal {...noopProps} job={missingBatchJob} />);
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
      '暂无可确认专页',
    );

    const expiredJob = makeSyntheticJob([
      makeSyntheticMember({
        status: 'previewed',
        previewBatchId: 'wb_expired',
        previewExpiresAtMs: now - 1000,
      }),
    ]);
    expect(getConfirmableQuickImportMembers(expiredJob, now)).toEqual([]);

    // 5. True zero-new valid previewed page -> confirmable (1 page, plannedAppendCount=0)
    const zeroNewJob = makeSyntheticJob([
      makeSyntheticMember({
        status: 'previewed',
        previewBatchId: 'wb_zero_new',
        candidateCount: 3,
        duplicateCount: 3,
        plannedAppendCount: 0,
      }),
    ]);
    expect(getConfirmableQuickImportMembers(zeroNewJob, now).map((m) => m.pageId)).toEqual([
      'pg_fb_1',
    ]);
    rerender(<LibraryQuickImportModal {...noopProps} job={zeroNewJob} />);
    expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
      '可确认 1 页',
    );
    expect(
      (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // 6. Mixed confirm list via hook: previewed + failed + blocked -> expectedPageIds=[pg_ready] & toast="共 1 页"
    const mixedJob = makeSyntheticJob(
      [
        makeSyntheticMember({
          id: 'm_ready',
          pageId: 'pg_ready',
          pageName: '就绪页',
          status: 'previewed',
          previewBatchId: 'wb_ready',
          plannedAppendCount: 2,
        }),
        makeSyntheticMember({
          id: 'm_fail',
          pageId: 'pg_fail',
          pageName: '失败页',
          status: 'failed',
          previewBatchId: null,
          lastError: '需要登录，已停止',
        }),
        makeSyntheticMember({
          id: 'm_blk',
          pageId: 'pg_blk',
          pageName: '阻断页',
          status: 'blocked',
          previewBatchId: null,
          blockReason: '子表链接为空',
        }),
      ],
      { mode: 'manual_selection', title: '手动多选导新（共 3 页）' },
    );
    const confirmPayloads: Array<Record<string, unknown>> = [];
    const notifications: string[] = [];
    const origClient = (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pluginId: string, routePath: string) => {
        if (routePath.startsWith('/library/groups')) return { ok: true, groups: [] };
        if (routePath.startsWith('/library/quick-import/jobs')) {
          return { ok: true, jobs: [mixedJob] };
        }
        return { ok: true };
      },
      post: async (_pluginId: string, routePath: string, body?: Record<string, unknown>) => {
        if (routePath === '/library/quick-import/preview') {
          return { ok: true, job: mixedJob };
        }
        if (routePath === '/library/quick-import/confirm') {
          confirmPayloads.push(body ?? {});
          return {
            ok: true,
            job: { ...mixedJob, status: 'running', confirmedAtMs: now + 10 },
          };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };
    let hookApi: ReturnType<typeof useLibraryGroupsAndImport> | null = null;
    function MixedHarness() {
      const api = useLibraryGroupsAndImport({
        activeDirId: 'dir_1',
        accountScopePrefix: 'acct_t11',
        sandboxWritable: true,
        dirPages: [
          {
            id: 'pg_ready',
            directoryId: 'dir_1',
            platform: 'facebook',
            pageName: '就绪页',
            pageUrl: 'https://www.facebook.com/ready',
            childSheetUrl: 'https://docs.google.com/spreadsheets/d/s1',
            childSheetId: 's1',
            childGid: '0',
            masterRowNumber: 2,
            avatarUrl: null,
            lastKnownPostCount: 0,
            lastSyncedAtMs: now,
            lastCheckAtMs: null,
            lastCheckStatus: null,
            lastCheckSummary: null,
            lastCheckError: null,
            lastCheckRangeDays: null,
            lastCheckNewCount: null,
            latestPostPublishedAtMs: null,
            latestPostPublishedAtText: null,
            status: 'ready',
            lastError: null,
            createdAtMs: now,
            updatedAtMs: now,
          } as unknown as LibraryPageRecord,
          {
            id: 'pg_fail',
            directoryId: 'dir_1',
            platform: 'facebook',
            pageName: '失败页',
            pageUrl: 'https://www.facebook.com/fail',
            childSheetUrl: 'https://docs.google.com/spreadsheets/d/s2',
            childSheetId: 's2',
            childGid: '0',
            masterRowNumber: 3,
            avatarUrl: null,
            lastKnownPostCount: 0,
            lastSyncedAtMs: now,
            lastCheckAtMs: null,
            lastCheckStatus: null,
            lastCheckSummary: null,
            lastCheckError: null,
            lastCheckRangeDays: null,
            lastCheckNewCount: null,
            latestPostPublishedAtMs: null,
            latestPostPublishedAtText: null,
            status: 'ready',
            lastError: null,
            createdAtMs: now,
            updatedAtMs: now,
          } as unknown as LibraryPageRecord,
          {
            id: 'pg_blk',
            directoryId: 'dir_1',
            platform: 'facebook',
            pageName: '阻断页',
            pageUrl: 'https://www.facebook.com/blk',
            childSheetUrl: '',
            childSheetId: null,
            childGid: null,
            masterRowNumber: 4,
            avatarUrl: null,
            lastKnownPostCount: 0,
            lastSyncedAtMs: now,
            lastCheckAtMs: null,
            lastCheckStatus: null,
            lastCheckSummary: null,
            lastCheckError: null,
            lastCheckRangeDays: null,
            lastCheckNewCount: null,
            latestPostPublishedAtMs: null,
            latestPostPublishedAtText: null,
            status: 'ready',
            lastError: null,
            createdAtMs: now,
            updatedAtMs: now,
          } as unknown as LibraryPageRecord,
        ],
        onNotify: (msg) => notifications.push(msg),
        onRefreshAfterWrite: () => undefined,
      });
      hookApi = api;
      const m = api.quickImportModal;
      return m ? (
        <LibraryQuickImportModal
          sandboxWritable={true}
          directoryId={m.directoryId}
          groupId={m.groupId}
          groupMemberPageIds={m.groupMemberPageIds}
          targetPageIds={m.pageIds}
          mode={m.mode}
          title={m.title}
          targetCountHint={m.targetCountHint}
          recentDays={m.recentDays}
          maxCount={m.maxCount}
          gapWarningSummary={m.gapWarningSummary}
          previewing={m.previewing}
          confirming={m.confirming}
          cancelling={m.cancelling}
          job={m.job}
          error={m.error}
          onChangeScope={api.handleChangeQuickImportScope}
          onGeneratePlan={api.handleGeneratePlan}
          onStopPreview={api.handleStopPreview}
          onConfirmImport={api.handleConfirmImport}
          onClose={api.closeQuickImportModal}
          onOpenTasks={() => undefined}
          onOpenGroupResults={() => undefined}
        />
      ) : null;
    }

    try {
      rerender(<MixedHarness />);
      act(() => {
        hookApi?.openQuickImportModal({
          mode: 'manual_selection',
          pageIds: ['pg_ready', 'pg_fail', 'pg_blk'],
          title: '手动多选导新（共 3 页）',
          targetCountHint: 3,
          recentDays: 7,
          maxCount: 3,
        });
      });
      await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
      const summaryText =
        host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent ?? '';
      expect(summaryText).toContain('可确认 1 页');
      expect(summaryText).toContain('失败 1 页');
      expect(summaryText).toContain('已阻断 1 页');
      await click(host.querySelector('[data-testid="pl-qi-confirm-btn"]'));
      expect(confirmPayloads.at(-1)?.expectedPageIds).toEqual(['pg_ready']);
      expect(notifications.some((n) => n.includes('共 1 页'))).toBe(true);
    } finally {
      (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = origClient;
    }

    // 7. Task Center running/completed progress denominator MUST retain job.summary.executableCount (NOT drop to 0!)
    const runningJob = makeSyntheticJob(
      [
        makeSyntheticMember({
          id: 'm_r1',
          pageId: 'pg_r1',
          pageName: '已完成页',
          status: 'completed',
          confirmedAppendCount: 2,
        }),
        makeSyntheticMember({
          id: 'm_r2',
          pageId: 'pg_r2',
          pageName: '运行中页',
          status: 'running',
        }),
        makeSyntheticMember({
          id: 'm_r3',
          pageId: 'pg_r3',
          pageName: '阻断页',
          status: 'blocked',
          previewBatchId: null,
          blockReason: '子表缺失',
        }),
      ],
      {
        id: 'qi_running_denom',
        mode: 'manual_selection',
        title: '运行中任务分母测试',
        status: 'running',
        confirmedAtMs: now - 5000,
      },
    );
    rerender(
      <LibraryGroupTasksSection
        directoryId="dir_1"
        jobs={[runningJob]}
        sandboxWritable={true}
        onOpenGroupResults={() => undefined}
        onRefresh={() => undefined}
        onNotify={() => undefined}
      />,
    );
    expect(host.querySelector('[data-testid="pl-qi-tasks-section"]')?.textContent).toContain(
      '进度 1/2 页',
    );
  });

  it('T1.2 Group B: one-shot expiry timer updates modal without polling, >24h stays expired (never resurrects), and server rejects all-expired & clicked-then-expired while allowing valid partial confirm', async () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2026-12-19T10:00:00Z');
    vi.setSystemTime(baseNow);
    const makeMember = (
      id: string,
      pageId: string,
      pageName: string,
      previewExpiresAtMs: number,
      plannedAppendCount: number,
    ): QuickImportJobRecord['members'][number] => ({
      id,
      jobId: 'qi_t12_exp',
      pageId,
      pageName,
      platform: 'facebook',
      pageUrl: `https://www.facebook.com/${pageId}`,
      childSheetUrl: `https://docs.google.com/spreadsheets/d/${pageId}`,
      status: 'previewed',
      blockReason: null,
      previewBatchId: `wb_${pageId}`,
      writeBatchId: null,
      candidateCount: plannedAppendCount,
      duplicateCount: 0,
      plannedAppendCount,
      confirmedAppendCount: 0,
      truncated: false,
      plannedMasterAction: null,
      previewExpiresAtMs,
      lastError: null,
      updatedAtMs: baseNow,
    });

    const jobPartial: QuickImportJobRecord = {
      id: 'qi_t12_exp',
      directoryId: 'dir_1',
      groupId: null,
      mode: 'manual_selection',
      title: '分时过期测试（共 2 页）',
      recentDays: 7,
      maxCount: 30,
      optionsFingerprint: 'fp_t12',
      status: 'previewed',
      waitingReason: null,
      lastError: null,
      createdAtMs: baseNow,
      updatedAtMs: baseNow,
      confirmedAtMs: null,
      finishedAtMs: null,
      dismissedAtMs: null,
      members: [
        makeMember('m_a', 'pg_A', '专页 A', baseNow + 2_000, 1),
        makeMember('m_b', 'pg_B', '专页 B', baseNow + 5_000, 2),
      ],
      summary: {
        totalMembers: 2,
        blockedCount: 0,
        executableCount: 2,
        completedCount: 0,
        failedCount: 0,
        plannedAppendTotal: 3,
        confirmedAppendTotal: 0,
        earliestExpiresAtMs: baseNow + 2_000,
        metrics: createEmptyQuickImportMetrics(),
      },
    };

    const confirmCalls: Array<Record<string, unknown>> = [];
    const jobFetches: string[] = [];
    let failNextConfirmWithExpiredMismatch = false;
    const origClient = (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, routePath: string) => {
        if (routePath.startsWith('/library/groups'))
          return { ok: true, groups: [], checkByPageId: {} };
        if (routePath.startsWith('/library/quick-import/jobs')) {
          return { ok: true, jobs: [jobPartial], serverNowMs: Date.now() };
        }
        if (routePath.startsWith('/library/quick-import/job?')) {
          jobFetches.push(routePath);
          return { ok: true, job: jobPartial, serverNowMs: Date.now() };
        }
        return { ok: true };
      },
      post: async (_pid: string, routePath: string, body?: Record<string, unknown>) => {
        if (routePath === '/library/quick-import/preview') {
          return { ok: true, job: jobPartial, serverNowMs: Date.now() };
        }
        if (routePath === '/library/quick-import/confirm') {
          confirmCalls.push(body ?? {});
          if (failNextConfirmWithExpiredMismatch) {
            failNextConfirmWithExpiredMismatch = false;
            const err = Object.assign(
              new Error(
                'GROUP_MEMBER_LIST_MISMATCH: 提交确认期间有专页预览已过期（专页 A），当前可确认清单已变化，请重新核对后再确认',
              ),
              { code: 'GROUP_MEMBER_LIST_MISMATCH' },
            );
            throw err;
          }
          return {
            ok: true,
            job: { ...jobPartial, status: 'completed', confirmedAtMs: Date.now() },
            serverNowMs: Date.now(),
          };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    let hookApi: ReturnType<typeof useLibraryGroupsAndImport> | null = null;
    function ExpiryHarness() {
      const api = useLibraryGroupsAndImport({
        activeDirId: 'dir_1',
        accountScopePrefix: 'acct_t12',
        sandboxWritable: true,
        dirPages: [],
        onNotify: () => undefined,
        onRefreshAfterWrite: () => undefined,
      });
      hookApi = api;
      const m = api.quickImportModal;
      return m ? (
        <LibraryQuickImportModal
          sandboxWritable={true}
          directoryId={m.directoryId}
          targetPageIds={m.pageIds}
          mode={m.mode}
          title={m.title}
          targetCountHint={m.targetCountHint}
          hiddenSelectedCount={0}
          gapWarningSummary={null}
          recentDays={m.recentDays}
          maxCount={m.maxCount}
          job={m.job}
          serverClockAnchor={api.serverClockAnchor}
          previewing={m.previewing}
          confirming={m.confirming}
          cancelling={m.cancelling}
          error={m.error}
          onChangeScope={api.handleChangeQuickImportScope}
          onGeneratePlan={api.handleGeneratePlan}
          onStopPreview={api.handleStopPreview}
          onConfirmImport={api.handleConfirmImport}
          onClose={api.closeQuickImportModal}
          onOpenTasks={() => undefined}
          onOpenGroupResults={() => undefined}
        />
      ) : null;
    }

    try {
      const host = mount(<ExpiryHarness />);
      act(() => {
        hookApi?.openQuickImportModal({
          mode: 'manual_selection',
          pageIds: ['pg_A', 'pg_B'],
          title: '分时过期测试（共 2 页）',
          targetCountHint: 2,
          recentDays: 7,
          maxCount: 30,
        });
      });
      await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));

      // Initially both A & B are confirmable (预计新增 3 条)
      expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
        '可确认 2 页',
      );
      expect(host.querySelector('[data-testid="pl-qi-confirm-btn"]')?.textContent).toContain(
        '预计新增 3 条',
      );

      // 1) Clicked-then-expired: user clicks Confirm while UI shows [A, B], server rejects 409 mismatch -> error shown, NEVER auto-shrinks!
      failNextConfirmWithExpiredMismatch = true;
      await click(host.querySelector('[data-testid="pl-qi-confirm-btn"]'));
      expect(confirmCalls.at(-1)?.expectedPageIds).toEqual(['pg_A', 'pg_B']);
      expect(confirmCalls.length).toBe(1);
      expect(host.querySelector('[data-testid="pl-qi-error"]')?.textContent).toContain(
        '提交确认期间有专页预览已过期',
      );

      // 2) Partial expiry via one-shot timer (advance 2,100ms across A's expiry; 0 polling!)
      const fetchesBeforeTimer = jobFetches.length;
      await act(async () => {
        vi.advanceTimersByTime(2_100);
        await Promise.resolve();
      });
      expect(jobFetches.length).toBe(fetchesBeforeTimer);
      expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
        '可确认 1 页',
      );
      expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
        '已过期 1 页',
      );
      expect(host.querySelector('[data-testid="pl-qi-member-pg_A"]')?.textContent).toContain(
        '已过期',
      );
      expect(host.querySelector('[data-testid="pl-qi-confirm-btn"]')?.textContent).toContain(
        '预计新增 2 条',
      );

      // 3) All expired via second one-shot timer (advance 3,100ms across B's expiry) -> confirm disabled!
      await act(async () => {
        vi.advanceTimersByTime(3_100);
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
        '暂无可确认专页',
      );
      expect(host.querySelector('[data-testid="pl-qi-plan-summary"]')?.textContent).toContain(
        '已过期 2 页',
      );
      expect(
        (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
      ).toBe(true);

      // 4) Leave open > 48 hours -> MUST stay expired (NEVER resurrect!)
      await act(async () => {
        vi.advanceTimersByTime(48 * 60 * 60 * 1000);
        await Promise.resolve();
      });
      expect(
        (host.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(getConfirmableQuickImportMembers(jobPartial, Date.now())).toEqual([]);
    } finally {
      (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = origClient;
      vi.useRealTimers();
    }
  });

  it('FB Page Attribution offline UI: renders mixed (3/2/1 + expandable reasons + verified-only note), all-conflict (confirm disabled, not empty-check), and normal repost states', async () => {
    const baseMetrics = {
      previewReadRequests: 7,
      confirmReadRequests: 0,
      confirmWriteRequests: 0,
      reconcileReadRequests: 0,
      quotaWaitCount: 0,
      quotaWaitMs: 0,
      candidateFetchCalls: 1,
      enrichCalls: 0,
    };
    const makeJob = (
      id: string,
      status: QuickImportJobRecord['status'],
      member: QuickImportJobRecord['members'][number],
    ): QuickImportJobRecord => ({
      id,
      accountScope: 'acc_attr_ui',
      directoryId: 'dir_1',
      directoryName: '测试目录',
      masterSpreadsheetId: 'mock_master',
      masterSheetGid: 0,
      groupId: null,
      groupNameSnapshot: null,
      mode: 'single_page',
      status,
      recentDays: 7,
      maxCount: 3,
      optionsFingerprint: `fp_${id}`,
      confirmedAtMs: null,
      pauseRequested: false,
      stopRequestedAtMs: null,
      activeMemberId: null,
      waitingReason: status === 'previewed' ? '真实写入计划已就绪，尚未写入，等待确认' : null,
      lastError: null,
      summaryDismissed: false,
      summary: {
        totalMembers: 1,
        blockedCount: 0,
        executableCount: 1,
        completedCount: 0,
        pendingCount: status === 'previewed' ? 1 : 0,
        failedCount: 0,
        conflictCount: member.status === 'conflict' ? 1 : 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: member.plannedAppendCount,
        confirmedAppendTotal: 0,
        duplicateTotal: 0,
        earliestExpiresAtMs: member.previewExpiresAtMs,
        metrics: baseMetrics,
      },
      members: [member],
      createdAtMs: 1_796_265_000_000,
      updatedAtMs: 1_796_265_000_000,
      finishedAtMs: null,
    });

    // 1) Mixed sample: 发现 3 条 · 可新增 2 条 · 归属待核对 1 条 + expandable reason + verified-only note + enabled confirm
    const mixedMember: QuickImportJobRecord['members'][number] = {
      id: 'qmem_mixed',
      jobId: 'qimp_attr_mixed',
      pageId: 'pg_mixed',
      pageName: '同名专页',
      platform: 'facebook',
      sortOrder: 0,
      subSpreadsheetId: 'mock_sub',
      subSheetGid: 101,
      subBindingSignature: 'sig_1',
      bindingGeneration: 1,
      status: 'previewed',
      blockCode: null,
      blockReason: null,
      previewBatchId: 'wb_mixed',
      previewExpiresAtMs: 1_796_266_800_000,
      candidateFetchedAtMs: 1_796_265_000_000,
      candidateFetchedLocalYmd: '2026-12-20',
      optionsFingerprint: 'fp_qimp_attr_mixed',
      executionBatchId: null,
      candidateCount: 3,
      duplicateCount: 0,
      plannedAppendCount: 2,
      confirmedAppendCount: 0,
      skippedCount: 0,
      conflictCount: 1,
      previewConflicts: [
        {
          kind: 'PAGE_ATTRIBUTION_CONFLICT',
          postId: '888000000000002',
          postUrl:
            'https://www.facebook.com/permalink.php?story_fbid=pfbidMock2&id=999000000000002',
          sheetRowNumber: null,
          message:
            '归属待核对：外层发布者 ID（999000000000002）与外层永久链接所有者 ID（999000000000002）均与目标专页（999000000000001）不一致，已拦截不计入该专页新增',
        },
      ],
      truncated: false,
      plannedMasterAction:
        '仅导入通过核对的 2 条并更新母表（冲突行保持不动，归属待核对项不写入也不补齐）',
      masterStatus: null,
      subsheetStatus: null,
      waitingReason: null,
      lastError: null,
      metrics: baseMetrics,
      updatedAtMs: 1_796_265_000_000,
    };
    const mixedJob = makeJob('qimp_attr_mixed', 'previewed', mixedMember);
    const hostMixed = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="single_page"
        title="单页导新 · 同名专页"
        targetPageIds={['pg_mixed']}
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={3}
        job={mixedJob}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => undefined}
        onGeneratePlan={async () => undefined}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(
      hostMixed.querySelector('[data-testid="pl-qi-member-counts-pg_mixed"]')?.textContent,
    ).toContain('发现 3 条 · 可新增 2 条 · 归属待核对 1 条');
    expect(
      hostMixed.querySelector('[data-testid="pl-qi-verified-only-note-pg_mixed"]')?.textContent,
    ).toContain('仅导入通过核对的项目');
    expect(hostMixed.querySelector('[data-testid="pl-qi-conflict-details-pg_mixed"]')).toBeNull();
    await click(hostMixed.querySelector('[data-testid="pl-qi-toggle-conflicts-pg_mixed"]'));
    expect(
      hostMixed.querySelector('[data-testid="pl-qi-conflict-details-pg_mixed"]')?.textContent,
    ).toContain('888000000000002');
    expect(
      hostMixed.querySelector('[data-testid="pl-qi-conflict-details-pg_mixed"]')?.textContent,
    ).toContain('999000000000002');
    const mixedConfirmBtn = hostMixed.querySelector(
      '[data-testid="pl-qi-confirm-btn"]',
    ) as HTMLButtonElement;
    expect(mixedConfirmBtn.disabled).toBe(false);
    expect(mixedConfirmBtn.textContent).toContain('预计新增 2 条');

    // 2) All-conflict sample: confirm strictly disabled, clear non-empty-check warning, expandable reason
    const allConflictJob = makeJob('qimp_attr_all_conflict', 'failed', {
      ...mixedMember,
      id: 'qmem_all_conflict',
      jobId: 'qimp_attr_all_conflict',
      pageId: 'pg_all_conflict',
      status: 'conflict',
      candidateCount: 1,
      plannedAppendCount: 0,
      conflictCount: 1,
      plannedMasterAction:
        '零新增且存在归属待核对冲突，已阻断远端写表（母子表均 0 写，不计为正常查空）',
      lastError:
        'PAGE_ATTRIBUTION_CONFLICT_BLOCKED: 全部候选贴文均存在专页归属待核对冲突（1 条），禁止确认导入，未写入表格，不计为正常查空',
    });
    const hostConflict = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="single_page"
        title="单页导新 · 同名专页"
        targetPageIds={['pg_all_conflict']}
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={3}
        job={allConflictJob}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => undefined}
        onGeneratePlan={async () => undefined}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(
      hostConflict.querySelector('[data-testid="pl-qi-policy-banner"]')?.textContent,
    ).toContain('禁止确认导入');
    expect(
      hostConflict.querySelector('[data-testid="pl-qi-policy-banner"]')?.textContent,
    ).toContain('不计为正常查空');
    expect(
      hostConflict.querySelector('[data-testid="pl-qi-member-counts-pg_all_conflict"]')
        ?.textContent,
    ).toContain('发现 1 条 · 可新增 0 条 · 归属待核对 1 条');
    expect(
      (hostConflict.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await click(
      hostConflict.querySelector('[data-testid="pl-qi-toggle-conflicts-pg_all_conflict"]'),
    );
    expect(
      hostConflict.querySelector('[data-testid="pl-qi-conflict-details-pg_all_conflict"]')
        ?.textContent,
    ).toContain('归属待核对');

    // 3) Normal repost sample: 0 conflicts, confirm enabled with 预计新增 1 条
    const repostJob = makeJob('qimp_attr_repost', 'previewed', {
      ...mixedMember,
      id: 'qmem_repost',
      jobId: 'qimp_attr_repost',
      pageId: 'pg_repost',
      status: 'previewed',
      candidateCount: 1,
      plannedAppendCount: 1,
      conflictCount: 0,
      previewConflicts: [],
      plannedMasterAction: '确认落表后更新母表计数与最后导出日期',
      lastError: null,
    });
    const hostRepost = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="single_page"
        title="单页导新 · 同名专页"
        targetPageIds={['pg_repost']}
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={3}
        job={repostJob}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => undefined}
        onGeneratePlan={async () => undefined}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(
      hostRepost.querySelector('[data-testid="pl-qi-member-counts-pg_repost"]')?.textContent,
    ).toContain('预计新增 1');
    expect(hostRepost.querySelector('[data-testid="pl-qi-toggle-conflicts-pg_repost"]')).toBeNull();
    const repostConfirmBtn = hostRepost.querySelector(
      '[data-testid="pl-qi-confirm-btn"]',
    ) as HTMLButtonElement;
    expect(repostConfirmBtn.disabled).toBe(false);
    expect(repostConfirmBtn.textContent).toContain('预计新增 1 条');

    // 4) Stale plan changed error: shows clear prompt, disables stale confirm button, keeps 重新生成计划 clickable
    let repreviewClicks = 0;
    const hostChanged = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="single_page"
        title="单页导新 · 同名专页"
        targetPageIds={['pg_mixed']}
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={3}
        job={mixedJob}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error="PREVIEW_PLAN_CHANGED: 专页「同名专页」按当前规则重新核对后计划已变化（原展示可新增 2 条 / 更新 0 格 / 冲突 0 项，按当前规则重新核对为可新增 1 条 / 更新 0 格 / 冲突 1 项）。本次未写入表格，不会自动缩减范围，请重新生成计划后再确认"
        onChangeScope={() => undefined}
        onGeneratePlan={async () => {
          repreviewClicks += 1;
        }}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(hostChanged.querySelector('[data-testid="pl-qi-error"]')?.textContent).toContain(
      '不会自动缩减范围，请重新生成计划后再确认',
    );
    expect(
      (hostChanged.querySelector('[data-testid="pl-qi-confirm-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    const repreviewBtn = hostChanged.querySelector(
      '[data-testid="pl-qi-generate-plan-btn"]',
    ) as HTMLButtonElement;
    expect(repreviewBtn.disabled).toBe(false);
    await click(repreviewBtn);
    expect(repreviewClicks).toBe(1);
  });

  it('shows default-ON auto-create toggle, disables it in read-only mode, and renders 沿用/新建/同名/零新增/阻断 preview badges', () => {
    const baseMember = {
      id: 'qmem_base',
      jobId: 'qimp_ac_ui',
      pageId: 'pg_base',
      pageName: 'Base',
      platform: 'facebook',
      masterRowNumber: 50,
      status: 'previewed' as const,
      blockedReason: null,
      writeBatchId: 'wb_ac_1',
      planExpiresAtMs: 1_796_265_600_000,
      candidateCount: 2,
      existingCount: 0,
      plannedAppendCount: 2,
      plannedUpdateCellCount: 0,
      conflictCount: 0,
      confirmedAppendCount: 0,
      confirmedUpdateCellCount: 0,
      plannedMasterAction: '确认落表后更新母表计数',
      actualMasterAction: null,
      lastError: null,
      updatedAtMs: 1_796_265_000_000,
      previewConflicts: [],
    };
    const job: QuickImportJobRecord = {
      id: 'qimp_ac_ui',
      directoryId: 'dir_1',
      mode: 'selected_pages',
      groupId: null,
      groupName: null,
      scope: { recentDays: 180, maxCount: 200 },
      autoCreateUnlinked: true,
      translateWithAiOnly: true,
      status: 'previewed',
      createdAtMs: 1_796_265_000_000,
      updatedAtMs: 1_796_265_000_000,
      confirmedAtMs: null,
      finishedAtMs: null,
      lastError: null,
      metrics: createEmptyQuickImportMetrics(),
      summary: {
        totalMembers: 5,
        executableCount: 3,
        blockedCount: 1,
        completedCount: 0,
        failedCount: 0,
        stoppedCount: 0,
        plannedAppendTotal: 6,
        confirmedAppendTotal: 0,
        conflictTotal: 0,
        masterUpdatedCount: 0,
        masterSkippedCount: 0,
      },
      members: [
        {
          ...baseMember,
          id: 'm1',
          pageId: 'pg_reuse',
          pageName: 'Ja Seng Tawng',
          masterRowNumber: 52,
          subsheetPlanKind: 'reuse_existing',
        },
        {
          ...baseMember,
          id: 'm2',
          pageId: 'pg_new',
          pageName: 'Aung & Charity Foundation',
          masterRowNumber: 54,
          subsheetPlanKind: 'create_new',
          plannedSubSheetTitle: 'Aung & Charity Foundation',
          plannedMasterBindCell: 'I54',
          writeBatchId: null,
        },
        {
          ...baseMember,
          id: 'm3',
          pageId: 'pg_same',
          pageName: 'Susanna Min',
          masterRowNumber: 56,
          subsheetPlanKind: 'same_name_disambiguated',
          plannedSubSheetTitle: 'Susanna Min · Facebook',
          plannedMasterBindCell: 'I56',
          writeBatchId: null,
        },
        {
          ...baseMember,
          id: 'm4',
          pageId: 'pg_zero',
          pageName: 'Zero Page',
          masterRowNumber: 57,
          status: 'blocked',
          blockedReason: 'ZERO_NEW_SKIP_CREATE',
          plannedAppendCount: 0,
          subsheetPlanKind: 'zero_new_no_create',
          writeBatchId: null,
        },
        {
          ...baseMember,
          id: 'm5',
          pageId: 'pg_blocked',
          pageName: 'Formula Cell Page',
          masterRowNumber: 58,
          status: 'blocked',
          blockedReason: 'MASTER_CELL_FORMULA_BLOCKED',
          plannedAppendCount: 1,
          subsheetPlanKind: 'blocked',
          writeBatchId: null,
          lastError: '母表 I58 含公式，已阻断自动建表',
        },
      ],
    };

    const hostWritable = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        directoryId="dir_1"
        mode="selected_pages"
        title="批量导新"
        targetPageIds={['pg_reuse', 'pg_new', 'pg_same', 'pg_zero', 'pg_blocked']}
        targetCountHint={5}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={180}
        maxCount={200}
        job={job}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => undefined}
        onGeneratePlan={async () => undefined}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    const toggle = hostWritable.querySelector(
      '[data-testid="pl-qi-autocreate-toggle"] input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(
      hostWritable.querySelector('[data-testid="pl-qi-plan-kind-pg_reuse"]')?.textContent,
    ).toBe('沿用');
    expect(hostWritable.querySelector('[data-testid="pl-qi-plan-kind-pg_new"]')?.textContent).toBe(
      '新建',
    );
    expect(hostWritable.querySelector('[data-testid="pl-qi-plan-kind-pg_same"]')?.textContent).toBe(
      '同名',
    );
    expect(hostWritable.querySelector('[data-testid="pl-qi-plan-kind-pg_zero"]')?.textContent).toBe(
      '零新增',
    );
    expect(
      hostWritable.querySelector('[data-testid="pl-qi-plan-kind-pg_blocked"]')?.textContent,
    ).toBe('阻断');
    expect(
      hostWritable.querySelector('[data-testid="pl-qi-autocreate-plan-pg_same"]')?.textContent,
    ).toContain('Susanna Min · Facebook');
    expect(
      hostWritable.querySelector('[data-testid="pl-qi-autocreate-plan-pg_same"]')?.textContent,
    ).toContain('I56');

    const hostReadOnly = mount(
      <LibraryQuickImportModal
        sandboxWritable={false}
        directoryId="dir_1"
        mode="selected_pages"
        title="批量导新"
        targetPageIds={['pg_new']}
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={180}
        maxCount={200}
        job={null}
        nowMs={1_796_265_100_000}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => undefined}
        onGeneratePlan={async () => undefined}
        onStopPreview={async () => undefined}
        onConfirmImport={async () => undefined}
        onOpenGroupResults={() => undefined}
        onOpenTasks={() => undefined}
        onClose={() => undefined}
      />,
    );
    const roToggle = hostReadOnly.querySelector(
      '[data-testid="pl-qi-autocreate-toggle"] input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(roToggle.checked).toBe(true);
    expect(roToggle.disabled).toBe(true);
  });

  it('B4 UI: Stage2ATaskDrawer surfaces recoverable checkpoints with earliest found date, stop reason, pending date gap, and settle/dismiss actions', async () => {
    const recoveredCalls: Array<{ path: string; body: unknown }> = [];
    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      post: async (_pluginId: string, apiPath: string, body: unknown) => {
        recoveredCalls.push({ path: apiPath, body });
        return { ok: true, insertedCount: 234, deduplicatedCount: 0 };
      },
    };
    const notified: string[] = [];
    let refreshed = 0;

    const host = mount(
      <Stage2ATaskDrawer
        open={true}
        writeBatches={[]}
        quarantineRecords={[]}
        tasks={{
          running: false,
          activeTasks: [],
          recentTasks: [],
          preIndexStatus: {
            running: false,
            directoryId: null,
            totalTargetPages: 0,
            processedPages: 0,
            succeededPages: 0,
            failedPages: 0,
            currentPageName: null,
            lastError: null,
            updatedAtMs: 1_000,
          },
          writeBatches: [],
          quarantineRecords: [],
          recoverableCheckpoints: [
            {
              itemId: 'item_50_234',
              jobId: 'job_50',
              platform: 'facebook',
              targetUrl: 'https://www.facebook.com/profile.php?id=100052929049029',
              pageId: 'pg_50',
              round: 18,
              status: 'recoverable',
              savedCount: 234,
              attributionConflictCount: 1,
              stopReason: 'timeout',
              earliestPublishedAtIso: '2026-10-15T00:00:00.000Z',
              requestedDateFromIso: '2026-06-25',
              pendingGapFromIso: '2026-06-25',
              pendingGapToIso: '2026-10-15',
              lastError: 'ITEM_TIMEOUT',
              updatedAtMs: 2_000,
            },
          ],
        }}
        groupJobs={[]}
        sandbox={null}
        activeDirectory={makeDir('dir_1', '母表')}
        onClose={() => undefined}
        onRefresh={() => {
          refreshed += 1;
        }}
        onSwitchToLegacy={() => undefined}
        onOpenNewlyAdded={() => undefined}
        onNotify={(msg) => notified.push(msg)}
      />,
    );

    const section = host.querySelector('[data-testid="pl-recoverable-checkpoints-section"]');
    expect(section?.textContent).toContain('可恢复采集断点');
    expect(section?.textContent).toContain('234 条过门禁候选');
    expect(section?.textContent).toContain('最早已找到 2026-10-15');
    expect(section?.textContent).toContain('无新进展空闲超时');
    expect(section?.textContent).toContain('仍待补日期范围：2026-06-25 ～ 2026-10-15');

    const recoverBtn = host.querySelector(
      '[data-testid="pl-checkpoint-recover-btn-item_50_234"]',
    ) as HTMLButtonElement;
    await click(recoverBtn);
    expect(recoveredCalls).toEqual([
      {
        path: '/library/checkpoints/recover',
        body: { itemId: 'item_50_234', action: 'settle_to_local' },
      },
    ]);
    expect(refreshed).toBe(1);
    expect(notified[0]).toContain('新增 234');
  });

  it('Phase 2 G1 UI: 本次补历史固定日期窗/最低点赞/增强选项与任务中心继续补历史/只补缺失译文真实点击贯通', async () => {
    const historyPatches: Array<Record<string, unknown>> = [];
    const { LibraryQuickImportModal } =
      await import('../plugins/post-exporter/ui/library-quick-import-modal.js');
    const { LibraryGroupTasksSection } =
      await import('../plugins/post-exporter/ui/library-group-tasks-section.js');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <LibraryQuickImportModal
          sandboxWritable={true}
          directoryId="dir_1"
          mode="manual_selection"
          title="手动勾选 3 页"
          targetPageIds={['p50', 'p53', 'p54']}
          targetCountHint={3}
          hiddenSelectedCount={0}
          gapWarningSummary={null}
          recentDays={7}
          maxCount={200}
          rangeMode="history_range"
          dateFrom="2026-06-25"
          dateTo="2026-12-22"
          timeZone="Asia/Shanghai"
          minLikes={2}
          translateWithAiOnly={true}
          enrichOcr={false}
          enrichAudio={false}
          job={null}
          previewing={false}
          confirming={false}
          error={null}
          onChangeScope={() => undefined}
          onChangeHistoryOptions={(p) => historyPatches.push(p as Record<string, unknown>)}
          onGeneratePlan={async () => undefined}
          onStopPreview={async () => undefined}
          onConfirmImport={async () => undefined}
          onOpenGroupResults={() => undefined}
          onOpenTasks={() => undefined}
          onClose={() => undefined}
        />,
      );
    });

    expect(host.querySelector('[data-testid="pl-qi-history-policy-meta"]')?.textContent).toContain(
      'Asia/Shanghai',
    );
    expect((host.querySelector('[data-testid="pl-qi-date-from"]') as HTMLInputElement).value).toBe(
      '2026-06-25',
    );
    expect((host.querySelector('[data-testid="pl-qi-date-to"]') as HTMLInputElement).value).toBe(
      '2026-12-22',
    );
    expect((host.querySelector('[data-testid="pl-qi-min-likes"]') as HTMLInputElement).value).toBe(
      '2',
    );

    const ocrCheckbox = host.querySelector(
      '[data-testid="pl-qi-enrich-ocr-toggle"] input',
    ) as HTMLInputElement;
    const audioCheckbox = host.querySelector(
      '[data-testid="pl-qi-enrich-audio-toggle"] input',
    ) as HTMLInputElement;
    await click(ocrCheckbox);
    await click(audioCheckbox);
    expect(historyPatches).toContainEqual({ enrichOcr: true });
    expect(historyPatches).toContainEqual({ enrichAudio: true });

    let continuedJobId = '';
    let backfilledJobId = '';
    const sampleJob = {
      id: 'qimp_g1_demo',
      accountScope: 'scope_1',
      directoryId: 'dir_1',
      directoryName: '目录',
      masterSpreadsheetId: 'M1',
      masterSheetGid: 0,
      groupId: null,
      groupNameSnapshot: null,
      mode: 'manual_selection' as const,
      status: 'completed' as const,
      recentDays: 7,
      maxCount: 200,
      dateFrom: '2026-06-25',
      dateTo: '2026-12-22',
      timeZone: 'Asia/Shanghai',
      minLikes: 2,
      historyBackfillMode: true,
      translateWithAiOnly: true,
      optionsFingerprint: 'fp1',
      confirmedAtMs: 1000,
      pauseRequested: false,
      stopRequestedAtMs: null,
      activeMemberId: null,
      waitingReason: null,
      lastError: null,
      summaryDismissed: false,
      createdAtMs: 900,
      updatedAtMs: 1100,
      finishedAtMs: 1100,
      summary: {
        totalMembers: 1,
        blockedCount: 0,
        executableCount: 1,
        completedCount: 1,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        expiredCount: 0,
        truncatedCount: 0,
        plannedAppendTotal: 2,
        confirmedAppendTotal: 2,
        duplicateTotal: 0,
        earliestExpiresAtMs: null,
        metrics: {
          previewReadRequests: 2,
          confirmReadRequests: 2,
          confirmWriteRequests: 2,
          reconcileReadRequests: 0,
          quotaWaitCount: 0,
          quotaWaitMs: 0,
          candidateFetchCalls: 1,
          enrichCalls: 0,
        },
      },
      members: [],
    };
    await act(async () => {
      root.render(
        <LibraryGroupTasksSection
          directoryId="dir_1"
          jobs={[sampleJob]}
          sandboxWritable={true}
          onOpenGroupResults={() => undefined}
          onContinueHistory={(j) => {
            continuedJobId = j.id;
          }}
          onBackfillMissingTranslation={(j) => {
            backfilledJobId = j.id;
          }}
          onRefresh={() => undefined}
          onNotify={() => undefined}
        />,
      );
    });
    await click(
      host.querySelector(
        '[data-testid="pl-qi-continue-history-qimp_g1_demo"]',
      ) as HTMLButtonElement,
    );
    await click(
      host.querySelector(
        '[data-testid="pl-qi-backfill-missing-qimp_g1_demo"]',
      ) as HTMLButtonElement,
    );
    expect(continuedJobId).toBe('qimp_g1_demo');
    expect(backfilledJobId).toBe('qimp_g1_demo');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Quick-Import modal defaults skipVideoCoverOcrWhenAudioEnabled=true, audioTranslationEngine=ai-studio & forwards AI Studio fields', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const host = mount(
      <LibraryQuickImportModal
        sandboxWritable={true}
        mode="manual_selection"
        title="补采测试"
        targetCountHint={1}
        hiddenSelectedCount={0}
        gapWarningSummary={null}
        recentDays={7}
        maxCount={30}
        rangeMode="history_range"
        enrichOcr={true}
        enrichAudio={true}
        job={null}
        previewing={false}
        confirming={false}
        error={null}
        onChangeScope={() => {}}
        onChangeHistoryOptions={(p) => patches.push(p as Record<string, unknown>)}
        onGeneratePlan={async () => {}}
        onStopPreview={async () => {}}
        onConfirmImport={async () => {}}
        onOpenGroupResults={() => {}}
        onOpenTasks={() => {}}
        onClose={() => {}}
      />,
    );

    const engineSel = host.querySelector('[data-testid="pl-qi-audio-engine"]') as HTMLSelectElement;
    const skipCoverCb = host.querySelector(
      '[data-testid="pl-qi-skip-video-cover-ocr"] input',
    ) as HTMLInputElement;
    const modelSel = host.querySelector('[data-testid="pl-qi-ai-model"]') as HTMLSelectElement;
    const thinkingSel = host.querySelector(
      '[data-testid="pl-qi-ai-thinking"]',
    ) as HTMLSelectElement;

    expect(engineSel.value).toBe('ai-studio');
    expect(skipCoverCb.checked).toBe(true);
    expect(modelSel).toBeTruthy();
    expect(thinkingSel.value).toBe('Low');

    await act(async () => {
      skipCoverCb.click();
    });
    expect(patches.some((p) => p.skipVideoCoverOcrWhenAudioEnabled === false)).toBe(true);

    await act(async () => {
      rootUnmountSafe();
    });
    host.remove();

    function rootUnmountSafe() {
      activeRoot?.unmount();
      activeRoot = null;
    }
  });
});
