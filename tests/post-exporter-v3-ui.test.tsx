// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { BrowserServiceMatrix } from '../plugins/_shared/service-matrix.js';
import { EnrichEngineBar } from '../plugins/post-exporter/ui/enrich-engine-bar.js';
import { LegacyExporterApp } from '../plugins/post-exporter/ui/legacy-exporter-app.js';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import { LibraryAppBar } from '../plugins/post-exporter/ui/library-app-bar.js';
import type {
  LibraryBootstrapPayload,
  LibraryDirectoryRecord,
} from '../plugins/post-exporter/ui/library-api.js';
import {
  evaluateServicePreflight,
  runWithServicePreflight,
} from '../plugins/post-exporter/ui/service-preflight.js';
import { ServicePreflightModal } from '../plugins/post-exporter/ui/service-preflight-modal.js';
import { DEFAULT_UI_ENRICH_CONFIG } from '../plugins/post-exporter/ui/types.js';
import {
  cleanupMountedUi,
  click,
  flush,
  makeBootstrapPayload,
  makeLibraryPage,
  makeLibraryPost,
  makeSnapshot,
  mount,
  setInputValue,
} from './helpers/post-exporter-v3-ui-harness.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  cleanupMountedUi();
  window.localStorage?.clear();
});

describe('V3 UI Stream B: ServicePreflight, BrowserServiceMatrix & EnrichEngineBar', () => {
  it('1. ServicePreflight enforces all 7 entry mappings, skips 2B sim_* channels, and honors Happy-DOM isolation guard', async () => {
    const emptySnap = makeSnapshot([]);

    // legacy-quick with ai-studio text engine MUST check ai-studio and NEVER google-translate
    const quickRes = evaluateServicePreflight({
      entryKind: 'legacy-quick',
      platforms: ['facebook'],
      ocrEnabled: true,
      translateEnabled: true,
      textTranslationEngine: 'ai-studio',
      audioEnabled: true,
      audioTranslationEngine: 'notebooklm',
      snapshot: emptySnap,
    });
    expect(quickRes.ok).toBe(false);
    expect(quickRes.hasBlockingGaps).toBe(true);
    expect(quickRes.neededServices).toContain('facebook');
    expect(quickRes.neededServices).toContain('google-lens');
    expect(quickRes.neededServices).toContain('ai-studio');
    expect(quickRes.neededServices).toContain('colab');
    expect(quickRes.neededServices).toContain('notebooklm');
    expect(quickRes.neededServices).not.toContain('google-translate');

    // legacy-backfill pure audio skips social platforms
    const pureAudioBkf = evaluateServicePreflight({
      entryKind: 'legacy-backfill',
      platforms: ['facebook'],
      backfillFieldKeys: ['audioText', 'audioTextTranslated'],
      audioTranslationEngine: 'ai-studio',
      snapshot: makeSnapshot([{ profileId: 'p1', ready: ['colab', 'notebooklm', 'ai-studio'] }]),
    });
    expect(pureAudioBkf.ok).toBe(true);
    expect(pureAudioBkf.neededServices).not.toContain('facebook');

    // library-backfill-2b checks ONLY prod_* and completely skips sim_*
    const sim2b = evaluateServicePreflight({
      entryKind: 'library-backfill-2b',
      audioActive: true,
      audioProvider: 'sim_colab_whisper',
      ocrActive: true,
      ocrProvider: 'sim_lens',
      translationActive: true,
      translationProvider: 'sim_ai_studio',
      snapshot: emptySnap,
    });
    expect(sim2b.ok).toBe(true);
    expect(sim2b.neededServices).toHaveLength(0);

    const prod2b = evaluateServicePreflight({
      entryKind: 'library-backfill-2b',
      audioActive: true,
      audioProvider: 'prod_colab_notebooklm',
      ocrActive: true,
      ocrProvider: 'prod_google_lens',
      translationActive: true,
      translationProvider: 'prod_ai_studio',
      snapshot: emptySnap,
    });
    expect(prod2b.ok).toBe(false);
    expect(prod2b.missingRequired.map((g) => g.serviceId).sort()).toEqual([
      'ai-studio',
      'colab',
      'google-lens',
      'notebooklm',
    ]);

    // Happy-DOM isolation guard: unmocked fetch rejection passes through
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Error('network unavailable in unit test');
      }),
    );
    let proceededIsolated = false;
    let openedIsolated = false;
    const isolatedOutcome = await runWithServicePreflight({
      entryKind: 'library-single-update',
      platforms: ['facebook'],
      onOpenPreflight: () => {
        openedIsolated = true;
      },
      onProceed: () => {
        proceededIsolated = true;
      },
    });
    expect(isolatedOutcome.proceeded).toBe(true);
    expect(isolatedOutcome.intercepted).toBe(false);
    expect(proceededIsolated).toBe(true);
    expect(openedIsolated).toBe(false);

    // Explicit snapshot (even browsers: []) MUST intercept!
    let proceededExplicit = false;
    let openedExplicit = false;
    const explicitOutcome = await runWithServicePreflight({
      entryKind: 'library-instant-crawl',
      platforms: ['instagram'],
      serviceSnapshot: emptySnap,
      onOpenPreflight: () => {
        openedExplicit = true;
      },
      onProceed: () => {
        proceededExplicit = true;
      },
    });
    expect(explicitOutcome.proceeded).toBe(false);
    expect(explicitOutcome.intercepted).toBe(true);
    expect(proceededExplicit).toBe(false);
    expect(openedExplicit).toBe(true);
  });

  it('2. ServicePreflightModal separates blocking vs optional gaps, unlocks live on matrix toggle, and closes on Escape', async () => {
    let snap = makeSnapshot([{ profileId: 'p1', ready: [] }]);
    const toggleCalls: Array<{ profileId: string; serviceId: string; enabled: boolean }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/plugins/_services/toggle') && init?.body) {
          const body = JSON.parse(String(init.body)) as {
            profileId: string;
            serviceId: string;
            enabled: boolean;
          };
          toggleCalls.push(body);
          snap = makeSnapshot([
            {
              profileId: 'p1',
              ready: body.enabled ? [body.serviceId] : [],
            },
          ]);
          return new Response(JSON.stringify({ ok: true, entry: {} }), { status: 200 });
        }
        return new Response(JSON.stringify(snap), { status: 200 });
      }),
    );

    const input = {
      entryKind: 'legacy-quick' as const,
      platforms: ['facebook' as const],
      ocrEnabled: true,
      snapshot: snap,
    };
    const initialRes = evaluateServicePreflight(input);
    const onClose = vi.fn();
    const onConfirmLaunch = vi.fn();

    const host = mount(
      React.createElement(ServicePreflightModal, {
        open: true,
        title: '即时采集 · 启动前服务体检',
        result: initialRes,
        servicesNeeded: initialRes.neededServices,
        preflightInput: input,
        onClose,
        onConfirmLaunch,
      }),
    );
    await flush();

    const confirmBtn = host.querySelector(
      '[data-testid="pe-pf-confirm"]',
    ) as HTMLButtonElement | null;
    const skipBtn = host.querySelector(
      '[data-testid="pe-pf-skip-optional"]',
    ) as HTMLButtonElement | null;
    expect(confirmBtn?.disabled).toBe(true);
    expect(skipBtn?.disabled).toBe(true);
    expect(
      host.querySelector('[data-testid="pe-pf-gap-facebook"]')?.getAttribute('data-severity'),
    ).toBe('required');
    expect(
      host.querySelector('[data-testid="pe-pf-gap-google-lens"]')?.getAttribute('data-severity'),
    ).toBe('optional');

    // Toggle facebook checkbox inside embedded matrix -> blocking gap resolves -> skipOptional unlocks!
    const fbCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(fbCheckbox).toBeTruthy();
    await act(async () => {
      fbCheckbox?.click();
      await Promise.resolve();
    });
    await flush(8);

    expect(toggleCalls.some((c) => c.serviceId === 'facebook' && c.enabled)).toBe(true);
    expect(
      (host.querySelector('[data-testid="pe-pf-confirm"]') as HTMLButtonElement | null)?.disabled,
    ).toBe(false);
    expect(
      (host.querySelector('[data-testid="pe-pf-skip-optional"]') as HTMLButtonElement | null)
        ?.disabled,
    ).toBe(false);

    // Escape closes modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('3. BrowserServiceMatrix supports defaultCollapsed compact summary, column select-all, and named carrier schemes skipping offline browsers', async () => {
    const toasts: string[] = [];
    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      toast: (msg: string) => toasts.push(msg),
    };

    let snap = makeSnapshot([
      { profileId: 'p1', online: true, ready: ['facebook'] },
      { profileId: 'p2', online: false, ready: ['instagram'] },
    ]);
    const toggles: Array<{ profileId: string; serviceId: string; enabled: boolean }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/plugins/_services/toggle') && init?.body) {
          const body = JSON.parse(String(init.body)) as {
            profileId: string;
            serviceId: string;
            enabled: boolean;
          };
          toggles.push(body);
          return new Response(JSON.stringify({ ok: true, entry: {} }), { status: 200 });
        }
        return new Response(JSON.stringify(snap), { status: 200 });
      }),
    );

    const host = mount(
      React.createElement(BrowserServiceMatrix, {
        pluginId: 'post-exporter',
        services: ['facebook', 'instagram'],
        defaultCollapsed: true,
        compactSummary: true,
        presetsStorageKey: 'test.carrierSchemes.v1',
      }),
    );
    await flush();

    // Collapsed by default with single-line compact summary
    const summaryEl = host.querySelector('[data-testid="wb-svm-summary"]');
    expect(summaryEl?.textContent).toContain('在线 1 窗口');
    expect(summaryEl?.textContent).toContain('FB 1');
    expect(summaryEl?.textContent).toContain('IG 0');
    expect(host.querySelector('[data-testid="wb-svm-batch-bar"]')).toBeNull();

    // Expand matrix
    await click(host.querySelector('[data-testid="wb-svm-toggle"]'));
    await flush();
    expect(host.querySelector('[data-testid="wb-svm-batch-bar"]')).toBeTruthy();

    // Column select-all for IG toggles only online p1
    await click(host.querySelector('[data-testid="wb-svm-col-all-instagram"]'));
    await flush();
    expect(toggles).toContainEqual({ profileId: 'p1', serviceId: 'instagram', enabled: true });
    expect(toggles.some((t) => t.profileId === 'p2')).toBe(false);

    // Save scheme with p1=FB+IG (plus offline p2=IG in snapshot)
    await click(host.querySelector('[data-testid="wb-svm-scheme-save-open"]'));
    setInputValue(
      host.querySelector('[data-testid="wb-svm-scheme-name-input"]') as HTMLInputElement | null,
      '主力方案',
    );
    await click(host.querySelector('[data-testid="wb-svm-scheme-save-confirm"]'));
    await flush();

    expect(window.localStorage.getItem('test.carrierSchemes.v1')).toContain('主力方案');
    expect(toasts.some((t) => t.includes('已保存载体方案「主力方案」'))).toBe(true);

    // Reset p1 services to empty and apply scheme -> restores p1 and skips offline p2 safely
    toggles.length = 0;
    snap = makeSnapshot([
      { profileId: 'p1', online: true, ready: [] },
      { profileId: 'p2', online: false, ready: [] },
    ]);
    await click(host.querySelector('button.wb-svm-btn')); // refresh or apply
    // Explicitly click refresh button by text
    const refreshBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === '刷新',
    );
    await click(refreshBtn);
    await flush();

    await click(host.querySelector('[data-testid="wb-svm-scheme-apply"]'));
    await flush();
    expect(toggles).toContainEqual({ profileId: 'p1', serviceId: 'facebook', enabled: true });
    expect(toggles.some((t) => t.profileId === 'p2')).toBe(false);
    expect(toasts.some((t) => t.includes('跳过') && t.includes('离线窗口'))).toBe(true);
  });

  it('4. EnrichEngineBar and DEFAULT_UI_ENRICH_CONFIG default to ai-studio with >=240px AI model selector', async () => {
    expect(DEFAULT_UI_ENRICH_CONFIG.textTranslationEngine).toBe('ai-studio');
    expect(DEFAULT_UI_ENRICH_CONFIG.disallowGoogleFallback).toBe(true);
    expect(DEFAULT_UI_ENRICH_CONFIG.aiStudioModelId).toBe('gemini-3.8-flash');
    expect(DEFAULT_UI_ENRICH_CONFIG.aiStudioThinkingLevel).toBe('Low');
    expect(DEFAULT_UI_ENRICH_CONFIG.skipVideoCoverOcrWhenAudioEnabled).toBe(true);

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async () => ({
        ok: true,
        defaultModelId: 'gemini-3.8-flash',
        models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false }],
      }),
      post: async () => ({ ok: true, models: [] }),
      toast: () => {},
    };

    const host = mount(
      React.createElement(EnrichEngineBar, {
        testIdPrefix: 'pe-dir',
        enrich: DEFAULT_UI_ENRICH_CONFIG,
        audioPipelineReady: false,
        colabReadyCount: 0,
        notebookLmReadyCount: 0,
        aiStudioReadyCount: 1,
        onChangeEnrich: () => {},
      }),
    );
    await flush();

    const textEngineSel = host.querySelector(
      '[data-testid="pe-dir-text-engine"]',
    ) as HTMLSelectElement | null;
    const modelSel = host.querySelector(
      '[data-testid="pe-dir-aistudio-model"]',
    ) as HTMLSelectElement | null;
    expect(textEngineSel?.value).toBe('ai-studio');
    expect(modelSel?.style.minWidth).toBe('240px');
  });
});

describe('V3 UI Streams C & D: Legacy Console, Multi-Library, Masonry, Copy Mode, Read-State & Instant Crawl', () => {
  it('5. Single-column LegacyExporterApp renders top collapsed matrix, Lens telemetry, LegacyTaskDrawer clear-completed/Escape, and F2 preflight', async () => {
    const postCalls: Array<{ path: string; body: unknown }> = [];
    const snap = makeSnapshot([{ profileId: 'p1', online: true, ready: ['google-lens'] }]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(snap), { status: 200 })),
    );

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, subPath: string) => {
        if (subPath.startsWith('/runtime')) {
          return {
            pluginId: 'post-exporter',
            version: '1.6.0',
            running: false,
            profiles: [],
            capabilities: [],
            jobs: [
              {
                id: 'job_done_1',
                platform: 'facebook',
                mode: 'profile',
                urls: ['https://www.facebook.com/p1'],
                dateFrom: null,
                dateTo: null,
                maxCount: 10,
                status: 'completed',
                totalTargets: 1,
                completedTargets: 1,
                extractedPosts: 3,
                enrichedPosts: 0,
                warningCount: 0,
                lastError: null,
                createdAtMs: Date.now() - 10_000,
              },
            ],
            selectedJobId: 'job_done_1',
            latestItems: [],
            queueSummary: {
              total: 1,
              pending: 0,
              running: 0,
              completed: 1,
              failed: 0,
              skipped: 0,
              verificationRequired: 0,
              loginRequired: 0,
            },
            totalPosts: 0,
            allPostsTotal: 0,
            presets: [
              {
                id: 'standard-17',
                name: '标准 17 列',
                isBuiltin: true,
                columns: [{ key: 'postId', header: '贴文ID' }],
              },
            ],
            workflowPresets: [],
            carrierRules: [],
            sheetsStatus: { authorized: true, authorizedEmail: 'qa@example.com', lastError: null },
            recentLogs: [],
          };
        }
        if (subPath.startsWith('/posts')) {
          return { posts: [], total: 0, offset: 0, limit: 100 };
        }
        if (subPath.startsWith('/ai-studio/models')) {
          return {
            ok: true,
            defaultModelId: 'gemini-3.8-flash',
            models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false }],
          };
        }
        return {};
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        postCalls.push({ path: subPath, body });
        if (subPath === '/jobs/clear-completed') {
          return { ok: true, deletedCount: 1 };
        }
        return { ok: true };
      },
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const host = mount(React.createElement(LegacyExporterApp, { onSwitchToLibrary: () => {} }));
    await flush(10);

    // Single-column layout: zero .pe-right-pane; collapsed matrix at top; Lens telemetry
    expect(host.querySelector('.pe-right-pane')).toBeNull();
    expect(host.querySelector('[data-testid="wb-svm-summary"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pe-telemetry-ocr"]')?.textContent).toContain('Lens');

    // Open LegacyTaskDrawer -> clear completed -> Escape closes
    await click(host.querySelector('[data-testid="pe-open-tasks-btn"]'));
    await flush();
    expect(host.querySelector('[data-testid="pe-task-drawer"]')).toBeTruthy();

    await click(host.querySelector('[data-testid="pe-clear-completed-btn"]'));
    await flush(6);
    expect(postCalls.some((c) => c.path === '/jobs/clear-completed')).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(host.querySelector('[data-testid="pe-task-drawer"]')).toBeNull();

    // Switch to quick-export, enter URL, click start -> F2 ServicePreflightModal intercepts!
    await click(host.querySelector('[data-testid="pe-tab-quick-export"]'));
    await flush();
    const textarea = host.querySelector('textarea');
    expect(textarea).toBeTruthy();
    act(() => {
      if (textarea) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, 'https://www.facebook.com/page1/posts/99');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await flush();
    await click(host.querySelector('[data-testid="pe-start-quick-export"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pe-service-preflight-modal"]')).toBeTruthy();
    expect(
      host.querySelector('[data-testid="pe-pf-gap-facebook"]')?.getAttribute('data-severity'),
    ).toBe('required');
  });

  it('6. LibraryApp V3 clean multi-library sidebar, inline watch-groups, post_list direct-to-posts, 3-mode switch, copy cards & anti-repeat read-state', async () => {
    const getCalls: string[] = [];
    const postCalls: Array<{ path: string; body: unknown }> = [];

    const dirLib: LibraryDirectoryRecord = {
      id: 'dir_1',
      name: '目录主库',
      libraryKind: 'directory',
      spreadsheetId: 'S_DIR_1',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/S_DIR_1/edit#gid=0',
      sheetName: '目录',
      sheetGid: 0,
      isActive: true,
      pageCount: 1,
      linkedPageCount: 1,
      indexedPageCount: 1,
      totalCachedPosts: 2,
      lastSyncedAtMs: 1_765_000_000_000,
      lastSyncError: null,
      updatedAtMs: 1_765_000_000_000,
    };
    const postLib: LibraryDirectoryRecord = {
      id: 'postlib_1',
      name: '自建高赞库',
      libraryKind: 'post_list',
      spreadsheetId: '',
      spreadsheetUrl: '',
      sheetName: '',
      sheetGid: null,
      isActive: false,
      pageCount: 0,
      linkedPageCount: 0,
      indexedPageCount: 0,
      totalCachedPosts: 1,
      lastSyncedAtMs: null,
      lastSyncError: null,
      updatedAtMs: 1_765_000_000_000,
    };
    const createdLib: LibraryDirectoryRecord = {
      ...postLib,
      id: 'postlib_new',
      name: '新建灵感库',
      totalCachedPosts: 0,
    };

    const directories = [dirLib, postLib];
    const postsDir1 = [
      makeLibraryPost({ id: 'p_1', sheetRowNumber: 2, directoryId: 'dir_1', likesCount: 2500 }),
      makeLibraryPost({
        id: 'p_2',
        sheetRowNumber: 3,
        directoryId: 'dir_1',
        likesCount: 300,
        contentTextZh: '第二条测试文案',
      }),
    ];
    const postsPostLib = [
      makeLibraryPost({
        id: 'pl_1',
        sheetRowNumber: 2,
        directoryId: 'postlib_1',
        directoryName: '自建高赞库',
        directoryKind: 'post_list',
        likesCount: 4100,
      }),
    ];

    const boot: LibraryBootstrapPayload = {
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 'v3***@example.com',
      accountScopePrefix: 'scope_v3',
      authError: null,
      directories,
      activeDirectoryId: 'dir_1',
      candidates: [],
      recentPages: [],
      unresolvedBookmarks: [],
      followedPageIds: [],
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
        sessionStartedAtMs: Date.now(),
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
      get: async (_pid: string, subPath: string) => {
        getCalls.push(subPath);
        if (subPath.startsWith('/library/bootstrap'))
          return { ...boot, directories: [...directories] };
        if (subPath.startsWith('/library/pages?')) {
          return {
            directory: dirLib,
            pages: [makeLibraryPage()],
            total: 1,
            followedPageIds: [],
            preIndexStatus: boot.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/groups?')) {
          return {
            ok: true,
            groups: [
              {
                id: 'grp_1',
                accountScope: 'scope_v3',
                directoryId: 'dir_1',
                name: '每日必看组',
                recentDays: 7,
                maxCount: 20,
                memberCount: 1,
                uncheckedTodayCount: 1,
                pendingTodoCount: 0,
                needsReviewCount: 0,
                members: [],
                createdAtMs: 1_765_000_000_000,
                updatedAtMs: 1_765_000_000_000,
              },
            ],
          };
        }
        if (subPath.startsWith('/library/group-import/jobs')) {
          return { ok: true, jobs: [] };
        }
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: boot.preIndexStatus,
            writeBatches: [],
            quarantineRecords: [],
            unsettledIntentCount: 0,
            recoverableCheckpoints: [],
          };
        }
        if (subPath.startsWith('/library/dock-summary')) {
          return { ok: true, running: false, activeLabel: null, pendingCount: 0, services: {} };
        }
        if (subPath.startsWith('/library/instant-crawl/posts')) {
          return { ok: true, jobs: [], posts: [], totalCount: 0 };
        }
        if (
          subPath.startsWith('/library/collections/folders') ||
          subPath.startsWith('/library/collections/summary')
        ) {
          return {
            ok: true,
            directoryId: 'all',
            counts: { post: 0, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [],
            unfiledCount: 0,
            archivedDirectories: [],
          };
        }
        if (subPath.startsWith('/library/posts?')) {
          const url = new URL(`http://local${subPath}`);
          const dId = url.searchParams.get('directoryId');
          const list =
            dId === 'postlib_1'
              ? postsPostLib
              : dId === 'all'
                ? [...postsDir1, ...postsPostLib]
                : postsDir1;
          return {
            posts: list,
            total: list.length,
            unreadCount: list.filter((p) => !p.isRead).length,
            offset: 0,
            limit: 60,
            queryMode: 'none',
            queryMs: 1,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 1,
            facets: {
              totalAll: list.length,
              missingAudio: 0,
              missingZh: 0,
              highLikesZh: list.length,
              bookmarked: 0,
              duplicate: 0,
            },
            page: null,
          };
        }
        return { ok: true };
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        postCalls.push({ path: subPath, body });
        if (subPath === '/library/directories/create-post-library') {
          directories.push(createdLib);
          return { ok: true, directory: createdLib, directories: [...directories] };
        }
        if (subPath === '/library/directories/update') {
          const payload = body as {
            readonly directoryId: string;
            readonly name: string;
            readonly spreadsheetUrl: string;
          };
          const idx = directories.findIndex((d) => d.id === payload.directoryId);
          if (idx >= 0) {
            const cur = directories[idx];
            if (cur) {
              const updated = {
                ...cur,
                name: payload.name,
                spreadsheetUrl: payload.spreadsheetUrl,
              };
              directories[idx] = updated;
              return {
                ok: true,
                linkChanged: false,
                directory: updated,
                directories: [...directories],
              };
            }
          }
          return { ok: false };
        }
        if (subPath === '/library/posts/mark-read') {
          return { ok: true, updatedCount: 2 };
        }
        return { ok: true };
      },
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const host = mount(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    await flush(10);

    // 1. Clean Sidebar + Clean Topbar (NO 智能筛选 / 最近查看 / 常导组 in sidebar; NO select in topbar)
    const sidebar = host.querySelector('[data-testid="pl-inner-sidebar"]');
    expect(sidebar).toBeTruthy();
    expect(sidebar?.textContent).toContain('全部库总览');
    expect(sidebar?.textContent).toContain('即时采集');
    expect(sidebar?.textContent).toContain('我的收藏');
    expect(sidebar?.textContent).toContain('我的库');
    expect(sidebar?.textContent).toContain('目录主库');
    expect(sidebar?.textContent).toContain('自建高赞库');
    expect(sidebar?.textContent).not.toContain('智能筛选');
    expect(sidebar?.textContent).not.toContain('最近查看');
    expect(sidebar?.textContent).not.toContain('常导组');
    expect(host.querySelector('header.pl-appbar select')).toBeNull();

    // 2. + 添加 modal creates standalone post_list library
    await click(host.querySelector('[data-testid="pl-nav-add-library-btn"]'));
    await flush();
    expect(host.querySelector('[data-testid="pl-add-library-modal"]')).toBeTruthy();
    setInputValue(
      host.querySelector('[data-testid="pl-add-lib-name-input"]') as HTMLInputElement | null,
      '新建灵感库',
    );
    await click(host.querySelector('[data-testid="pl-add-lib-submit-btn"]'));
    await flush(8);
    expect(postCalls.some((c) => c.path === '/library/directories/create-post-library')).toBe(true);

    // 2b. Edit existing library name & URL directly from sidebar pencil button
    const editBtn = host.querySelector('[data-testid="pl-nav-edit-lib-dir_1"]');
    expect(editBtn).toBeTruthy();
    await click(editBtn);
    await flush();
    const editNameInput = host.querySelector(
      '[data-testid="pl-add-lib-name-input"]',
    ) as HTMLInputElement | null;
    const editUrlInput = host.querySelector(
      '[data-testid="pl-add-lib-url-input"]',
    ) as HTMLInputElement | null;
    expect(editNameInput?.value).toBe('目录主库');
    expect(editUrlInput?.value).toContain('S_DIR_1');
    setInputValue(editNameInput, '宗派目录主库');
    await click(host.querySelector('[data-testid="pl-add-lib-submit-btn"]'));
    await flush(8);
    expect(postCalls.some((c) => c.path === '/library/directories/update')).toBe(true);
    expect(host.querySelector('[data-testid="pl-inner-sidebar"]')?.textContent).toContain(
      '宗派目录主库',
    );

    // 3. Click directory library -> shows inline 常导组 pills in 专页列表; switch subtab to 贴文
    await click(
      Array.from(host.querySelectorAll('[data-testid="pl-inner-sidebar"] button')).find((b) =>
        b.textContent?.includes('宗派目录主库'),
      ),
    );
    await flush(8);
    expect(host.querySelector('[data-testid="pl-dir-watch-groups-bar"]')?.textContent).toContain(
      '每日必看组',
    );
    await click(host.querySelector('[data-testid="pl-lib-subtab-posts"]'));
    await flush(8);
    expect(host.querySelector('[data-testid="pl-posts-view-all"]')).toBeTruthy();

    // 4. Click post_list library -> opens straight to 贴文 stream without 专页列表 subtab
    await click(host.querySelector('[data-testid="pl-nav-lib-postlib_1"]'));
    await flush(8);
    expect(host.querySelector('[data-testid="pl-posts-view-all"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-lib-subtab-pages"]')).toBeNull();

    // 5. Switch to 全部库总览 -> test 3-mode switch (画廊 / 文案 / 列表) + likes-hero + copy-card + read-state
    await click(host.querySelector('[data-testid="pl-nav-all-posts"]'));
    await flush(8);
    expect(host.querySelector('[data-testid="pl-posts-view-overview"]')).toBeTruthy();

    // Gallery mode: crisp vector checkbox + floating selection bar mark-read + outside 1-click read button
    await click(host.querySelector('[data-testid="pl-view-gallery-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pl-masonry-gallery"]')).toBeTruthy();
    expect(host.querySelector('.pl-likes-hero')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-gallery-read-btn-2"]')).toBeTruthy();
    const galleryCheck = host.querySelector('.pl-card-check .pl-check');
    expect(galleryCheck).toBeTruthy();
    await click(galleryCheck);
    await flush(4);
    expect(host.querySelector('.pl-card-check .pl-check .pl-check-svg')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-selected-mark-read-btn"]')).toBeTruthy();
    await click(host.querySelector('[data-testid="pl-selected-mark-read-btn"]'));
    await flush(6);
    expect(postCalls.some((c) => c.path === '/library/posts/mark-read')).toBe(true);

    // Copy mode (inverted cards) + persistence across 专页列表 <-> 贴文 switch
    await click(host.querySelector('[data-testid="pl-view-copy-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid^="pl-copy-card-"]')).toBeTruthy();
    expect(host.querySelector('[data-testid^="pl-copy-card-copy-btn-"]')).toBeTruthy();
    await click(
      Array.from(host.querySelectorAll('[data-testid="pl-inner-sidebar"] button')).find((b) =>
        b.textContent?.includes('目录主库'),
      ),
    );
    await flush(6);
    await click(host.querySelector('[data-testid="pl-lib-subtab-posts"]'));
    await flush(8);
    expect(host.querySelector('[data-testid^="pl-copy-card-"]')).toBeTruthy();

    // List mode + outside 1-click read button + persisted across full remount
    await click(host.querySelector('[data-testid="pl-view-list-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pl-post-row-2"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-list-read-btn-2"]')).toBeTruthy();
    expect(window.localStorage.getItem('wb_post_library_view_prefs_v1')).toContain(
      '"viewMode":"list"',
    );

    // Anti-repeat read-state: 未读 filter + 换一批 shuffle + 本页标为已读
    await click(host.querySelector('[data-testid="pl-read-tab-unread"]'));
    await flush(8);
    expect(
      getCalls.some((u) => u.includes('/library/posts?') && u.includes('readState=unread')),
    ).toBe(true);

    await click(host.querySelector('[data-testid="pl-posts-shuffle-btn"]'));
    await flush(8);
    expect(
      getCalls.some(
        (u) =>
          u.includes('/library/posts?') && u.includes('sort=random') && u.includes('randomSeed='),
      ),
    ).toBe(true);

    await click(host.querySelector('[data-testid="pl-mark-page-read-btn"]'));
    await flush(6);
    expect(postCalls.some((c) => c.path === '/library/posts/mark-read')).toBe(true);
  });

  it('7. Global 我的收藏 renders Pinterest 3-tile collage boards and + 即时采链接 submits grouped jobs -> 即时采集 view', async () => {
    const postCalls: Array<{ path: string; body: unknown }> = [];
    const snap = makeSnapshot([
      { profileId: 'p1', online: true, ready: ['facebook', 'instagram', 'ai-studio'] },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(snap), { status: 200 })),
    );

    const boot: LibraryBootstrapPayload = {
      readOnlyPhase: true,
      authState: 'authorized',
      authorizedEmailMasked: 'v3***@example.com',
      accountScopePrefix: 'scope_v3',
      authError: null,
      directories: [
        {
          id: 'dir_1',
          name: '目录主库',
          libraryKind: 'directory',
          spreadsheetId: 'S_DIR_1',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/S_DIR_1/edit#gid=0',
          sheetName: '目录',
          sheetGid: 0,
          isActive: true,
          pageCount: 0,
          linkedPageCount: 0,
          indexedPageCount: 0,
          totalCachedPosts: 0,
          lastSyncedAtMs: null,
          lastSyncError: null,
          updatedAtMs: 1_765_000_000_000,
        },
      ],
      activeDirectoryId: 'dir_1',
      candidates: [],
      recentPages: [],
      unresolvedBookmarks: [],
      followedPageIds: [],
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
        sessionStartedAtMs: Date.now(),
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
      get: async (_pid: string, subPath: string) => {
        if (subPath.startsWith('/library/bootstrap')) return boot;
        if (subPath.startsWith('/library/pages?')) {
          return {
            directory: boot.directories[0],
            pages: [],
            total: 0,
            followedPageIds: [],
            preIndexStatus: boot.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/groups?')) return { ok: true, groups: [] };
        if (subPath.startsWith('/library/group-import/jobs')) return { ok: true, jobs: [] };
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: boot.preIndexStatus,
            writeBatches: [],
            quarantineRecords: [],
            unsettledIntentCount: 0,
            recoverableCheckpoints: [],
          };
        }
        if (subPath.startsWith('/library/dock-summary')) {
          return { ok: true, running: false, activeLabel: null, pendingCount: 0, services: {} };
        }
        if (subPath.startsWith('/ai-studio/models')) {
          return {
            ok: true,
            defaultModelId: 'gemini-3.8-flash',
            models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false }],
          };
        }
        if (
          subPath.startsWith('/library/collections/folders') ||
          subPath.startsWith('/library/collections/summary')
        ) {
          return {
            ok: true,
            directoryId: 'all',
            counts: { post: 4, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [
              {
                id: 'fld_global_1',
                directoryId: 'all',
                directoryName: '跨库画板',
                directoryArchived: false,
                name: 'Pinterest灵感板',
                itemCount: 4,
                createdAtMs: 1_765_000_000_000,
                updatedAtMs: 1_765_000_000_000,
                coverImages: [
                  '/api/plugins/post-exporter/library/thumb?kind=post&id=p1',
                  '/api/plugins/post-exporter/library/thumb?kind=post&id=p2',
                  '/api/plugins/post-exporter/library/thumb?kind=post&id=p3',
                ],
              },
            ],
            unfiledCount: 0,
            archivedDirectories: [],
          };
        }
        if (subPath.startsWith('/library/collections/items')) {
          return {
            ok: true,
            items: [],
            total: 0,
            offset: 0,
            limit: 60,
            queryMs: 1,
            counts: { post: 4, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [],
            unfiledCount: 0,
            archivedDirectories: [],
          };
        }
        if (subPath.startsWith('/library/instant-crawl/posts')) {
          return {
            ok: true,
            jobs: [
              {
                id: 'exp_inst_1',
                platform: 'facebook',
                mode: 'single',
                urls: ['https://www.facebook.com/page/posts/1'],
                dateFrom: null,
                dateTo: null,
                maxCount: 20,
                status: 'completed',
                totalTargets: 1,
                completedTargets: 1,
                extractedPosts: 1,
                enrichedPosts: 0,
                warningCount: 0,
                lastError: null,
                createdAtMs: Date.now(),
              },
            ],
            posts: [
              {
                jobId: 'exp_inst_1',
                platform: 'facebook',
                postId: 'inst_fb_1',
                postUrl: 'https://www.facebook.com/page/posts/1',
                publishedAtIso: '2026-12-20T08:00:00.000Z',
                publishedAtEpochMs: Date.parse('2026-12-20T08:00:00.000Z'),
                imageUrls: [],
                hostedImageUrl: null,
                likesCount: 99,
                commentsCount: 3,
                sharesCount: 1,
                viewsCount: null,
                contentText: 'Instant post',
                contentTextTranslated: '即时采集贴文',
                ocrText: '',
                ocrTextTranslated: '',
                audioText: '',
                audioTextTranslated: '',
                postType: '图文',
                originType: '原创贴',
                editedStatus: '无法识别',
                authorId: 'p1',
                authorName: 'Page1',
                sourceType: 'single',
                sourceUrl: 'https://www.facebook.com/page',
                rawPacketSource: 'test',
                capturedAtMs: Date.now(),
                warnings: [],
                updatedAtMs: Date.now(),
              },
            ],
            totalCount: 1,
          };
        }
        return { ok: true };
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        postCalls.push({ path: subPath, body });
        if (subPath === '/jobs') {
          const b = body as { platform?: string };
          return {
            ok: true,
            job: {
              id: `exp_${b.platform ?? 'fb'}`,
              platform: b.platform ?? 'facebook',
              mode: 'single',
              urls: [],
              dateFrom: null,
              dateTo: null,
              maxCount: 20,
              status: 'completed',
              totalTargets: 1,
              completedTargets: 1,
              extractedPosts: 1,
              enrichedPosts: 0,
              warningCount: 0,
              lastError: null,
              createdAtMs: Date.now(),
            },
          };
        }
        return { ok: true };
      },
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const host = mount(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    await flush(10);

    // 1. 我的收藏 -> Pinterest 3-tile collage boards
    await click(host.querySelector('[data-testid="pl-nav-bookmarks"]'));
    await flush(8);
    expect(host.querySelector('[data-testid="pl-boards-grid"]')).toBeTruthy();
    const boardCard = host.querySelector('[data-testid="pl-board-card-fld_global_1"]');
    expect(boardCard?.textContent).toContain('Pinterest灵感板');
    expect(boardCard?.querySelectorAll('.pl-board-collage img')).toHaveLength(3);

    // 2. + 即时采链接 modal -> submits grouped FB + IG jobs -> open 即时采集 view
    await click(host.querySelector('[data-testid="pl-open-instant-crawl-btn"]'));
    await flush();
    expect(host.querySelector('[data-testid="pl-instant-crawl-modal"]')).toBeTruthy();
    const urlsArea = host.querySelector(
      '[data-testid="pl-instant-urls-input"]',
    ) as HTMLTextAreaElement | null;
    expect(urlsArea).toBeTruthy();
    act(() => {
      if (urlsArea) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(
          urlsArea,
          'https://www.facebook.com/page1/posts/101\nhttps://www.instagram.com/p/C7xK9mP2qL/',
        );
        urlsArea.dispatchEvent(new Event('input', { bubbles: true }));
        urlsArea.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await flush();
    await click(host.querySelector('[data-testid="pl-instant-launch-btn"]'));
    await flush(8);

    const jobPosts = postCalls.filter((c) => c.path === '/jobs');
    expect(jobPosts).toHaveLength(2);
    expect(host.querySelector('[data-testid="pl-instant-submitted-summary"]')).toBeTruthy();

    await click(host.querySelector('[data-testid="pl-instant-view-results-btn"]'));
    await flush(8);
    expect(host.querySelector('[data-testid="pl-posts-view-instant"]')).toBeTruthy();
  });

  it('8. LibraryAppBar google-lens count, Save-to-Board lastUsedBoardId + toast assign modal, and ServicePreflightModal Escape isolation over InstantCrawlModal', async () => {
    // Part A: LibraryAppBar google-lens capsule reports ready count = 2
    const lensSnap = makeSnapshot([
      { profileId: 'p1', ready: ['google-lens'] },
      { profileId: 'p2', ready: ['google-lens'] },
      { profileId: 'p3', ready: [] },
    ]);
    const barHost = mount(
      React.createElement(LibraryAppBar, {
        bootstrap: null,
        activeDirId: null,
        sandboxWritable: false,
        sandboxStatus: null,
        onlineServiceCount: 2,
        serviceSnapshot: lensSnap,
        activeTaskCount: 0,
        activeWriteBatch: null,
        preIndex: null,
        errorTaskCount: 0,
        onSwitchToLegacy: () => {},
        onOpenSettings: () => {},
        onOpenTasks: () => {},
      }),
    );
    await flush();
    const lensChip = barHost.querySelector('[title="Lens: 2 个就绪载体"]');
    expect(lensChip).toBeTruthy();
    expect(lensChip?.querySelector('.pl-dot.dot-ok')).toBeTruthy();

    // Part B + C: Save-to-Board & ServicePreflightModal Escape over LibraryInstantCrawlModal
    const postCalls: Array<{ path: string; body: unknown }> = [];
    const postLib: LibraryDirectoryRecord = {
      id: 'postlib_b',
      name: '灵感画板库',
      libraryKind: 'post_list',
      spreadsheetId: '',
      spreadsheetUrl: '',
      sheetName: '',
      sheetGid: null,
      isActive: true,
      pageCount: 0,
      linkedPageCount: 0,
      indexedPageCount: 0,
      totalCachedPosts: 2,
      lastSyncedAtMs: null,
      lastSyncError: null,
      updatedAtMs: 1_765_000_000_000,
    };
    const posts = [
      makeLibraryPost({
        id: 'row_bm_1',
        directoryId: postLib.id,
        directoryName: postLib.name,
        directoryKind: 'post_list',
        pageId: 'pg_b',
        postId: 'bm_1',
        sheetRowNumber: 2,
        contentTextZh: '第一条待收藏贴',
      }),
      makeLibraryPost({
        id: 'row_bm_2',
        directoryId: postLib.id,
        directoryName: postLib.name,
        directoryKind: 'post_list',
        pageId: 'pg_b',
        postId: 'bm_2',
        sheetRowNumber: 3,
        contentTextZh: '第二条待收藏贴',
      }),
    ];
    const boot = makeBootstrapPayload([postLib], postLib.id);
    const idleSnap = makeSnapshot([{ profileId: 'p1', online: true, ready: [] }]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(idleSnap), { status: 200 })),
    );

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, subPath: string) => {
        if (subPath.startsWith('/library/bootstrap')) return boot;
        if (subPath.startsWith('/library/pages?')) {
          return {
            directory: postLib,
            pages: [],
            total: 0,
            followedPageIds: [],
            preIndexStatus: boot.preIndexStatus,
          };
        }
        if (subPath.startsWith('/library/groups?')) return { ok: true, groups: [] };
        if (subPath.startsWith('/library/group-import/jobs')) return { ok: true, jobs: [] };
        if (subPath.startsWith('/library/sandbox/status')) {
          return {
            ok: true,
            enabled: false,
            writable: false,
            activeDirectoryWritable: false,
            badgeLabel: '',
          };
        }
        if (subPath.startsWith('/library/posts?')) {
          return {
            posts,
            total: posts.length,
            unreadCount: 2,
            offset: 0,
            limit: 60,
            queryMode: 'none',
            queryMs: 1,
            indexedPageCount: 0,
            totalLinkedPageCount: 0,
            totalPageCount: 0,
            facets: { totalAll: 2, missingAudio: 0, missingZh: 0, highLikesZh: 0, bookmarked: 0 },
            followCoverage: {
              followedTotal: 0,
              followedIndexed: 0,
              followedUnindexed: 0,
              followedUnlinked: 0,
            },
            page: null,
          };
        }
        if (
          subPath.startsWith('/library/collections/folders') ||
          subPath.startsWith('/library/collections/summary')
        ) {
          return {
            ok: true,
            directoryId: 'all',
            counts: { post: 2, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [
              {
                id: 'fld_global_1',
                directoryId: 'all',
                directoryName: '跨库画板',
                directoryArchived: false,
                name: 'Pinterest灵感板',
                itemCount: 0,
                createdAtMs: 1_765_000_000_000,
                updatedAtMs: 1_765_000_000_000,
                coverImages: [],
              },
            ],
            unfiledCount: 2,
            archivedDirectories: [],
          };
        }
        if (subPath.startsWith('/library/collections/items')) {
          return {
            ok: true,
            items: [],
            total: 0,
            offset: 0,
            limit: 60,
            queryMs: 1,
            counts: { post: 2, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal: 0 },
            folders: [],
            unfiledCount: 2,
            archivedDirectories: [],
          };
        }
        if (subPath.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: boot.preIndexStatus,
            writeBatches: [],
            quarantineRecords: [],
            unsettledIntentCount: 0,
            recoverableCheckpoints: [],
          };
        }
        if (subPath.startsWith('/library/dock-summary')) {
          return { ok: true, running: false, activeLabel: null, pendingCount: 0, services: {} };
        }
        if (subPath.startsWith('/ai-studio/models')) {
          return { ok: true, defaultModelId: 'gemini-3.8-flash', models: [] };
        }
        return { ok: true };
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        postCalls.push({ path: subPath, body });
        if (subPath === '/library/posts/bookmark') {
          return { ok: true };
        }
        if (subPath === '/library/collections/post') {
          const b = body as { sourceRecordId?: string };
          return {
            ok: true,
            bookmarked: true,
            item: {
              id: `ci_${b.sourceRecordId ?? '1'}`,
              directoryId: postLib.id,
              itemType: 'post',
              sourcePostRowId: b.sourceRecordId ?? 'row_bm_1',
              platform: 'facebook',
              postId: 'bm_1',
              postUrl: 'https://www.facebook.com/p/1',
              authorName: 'Page B',
              pageName: 'Page B',
              pageNameZh: '测试B',
              titleText: '第一条待收藏贴',
              bodyText: 'First post',
              translationText: '第一条待收藏贴',
              imageUrls: [],
              hostedImageUrl: null,
              thumbnailUrl: null,
              likesCount: 500,
              commentsCount: 10,
              sharesCount: 2,
              viewsCount: null,
              note: '',
              folderIds: [],
              folderNames: [],
              unresolved: false,
              archived: false,
              createdAtMs: 1_765_000_000_000,
              updatedAtMs: 1_765_000_000_000,
            },
          };
        }
        if (subPath === '/library/collections/folders/membership') {
          const b = body as { itemId?: string; folderId?: string; member?: boolean };
          return {
            ok: true,
            item: {
              id: b.itemId ?? 'ci_row_bm_1',
              directoryId: postLib.id,
              itemType: 'post',
              sourcePostRowId: 'row_bm_1',
              platform: 'facebook',
              postId: 'bm_1',
              postUrl: 'https://www.facebook.com/p/1',
              authorName: 'Page B',
              pageName: 'Page B',
              pageNameZh: '测试B',
              titleText: '第一条待收藏贴',
              bodyText: 'First post',
              translationText: '第一条待收藏贴',
              imageUrls: [],
              hostedImageUrl: null,
              thumbnailUrl: null,
              likesCount: 500,
              commentsCount: 10,
              sharesCount: 2,
              viewsCount: null,
              note: '',
              folderIds: b.member ? [b.folderId ?? 'fld_global_1'] : [],
              folderNames: b.member ? ['Pinterest灵感板'] : [],
              unresolved: false,
              archived: false,
              createdAtMs: 1_765_000_000_000,
              updatedAtMs: 1_765_000_000_000,
            },
          };
        }
        return { ok: true };
      },
      toast: () => {},
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const host = mount(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    await flush(10);
    await click(host.querySelector('[data-testid="pl-view-gallery-btn"]'));
    await flush(6);

    // 1st bookmark -> toast appears in .pl-toast-stack; [换分组 ▾] opens assign modal & saves lastUsedBoardId
    const pinButtons = host.querySelectorAll('.pl-pin-save-pill');
    expect(pinButtons.length).toBeGreaterThanOrEqual(2);
    await click(pinButtons[0] ?? null);
    await flush(8);
    expect(host.querySelector('.pl-toast-stack [data-testid="pl-save-board-toast"]')).toBeTruthy();

    await click(host.querySelector('[data-testid="pl-save-toast-change-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="plc-folder-modal-backdrop"]')).toBeTruthy();

    await click(host.querySelector('[data-testid="plc-folder-check-fld_global_1"]'));
    await flush(6);
    await click(host.querySelector('[data-testid="plc-folder-modal-close"]'));
    await flush(4);

    // 2nd bookmark -> automatically persists membership into lastUsedBoardId ('fld_global_1')
    const pinButtonsAfter = host.querySelectorAll('.pl-pin-save-pill');
    await click(pinButtonsAfter[1] ?? null);
    await flush(8);
    const membershipPosts = postCalls.filter(
      (c) => c.path === '/library/collections/folders/membership',
    );
    expect(membershipPosts).toHaveLength(2);
    expect(membershipPosts[1]?.body).toMatchObject({
      folderId: 'fld_global_1',
      itemId: 'ci_row_bm_2',
      member: true,
    });
    expect(
      host.querySelector('.pl-toast-stack [data-testid="pl-save-board-toast"]')?.textContent,
    ).toContain('Pinterest灵感板');

    // Escape on ServicePreflightModal over LibraryInstantCrawlModal closes ONLY ServicePreflightModal
    await click(host.querySelector('[data-testid="pl-open-instant-crawl-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pl-instant-crawl-modal"]')).toBeTruthy();
    const urlsArea = host.querySelector(
      '[data-testid="pl-instant-urls-input"]',
    ) as HTMLTextAreaElement | null;
    setInputValue(urlsArea, 'https://www.facebook.com/page1/posts/999');
    await flush();
    await click(host.querySelector('[data-testid="pl-instant-launch-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pe-service-preflight-modal"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pl-instant-crawl-modal"]')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush(6);
    expect(host.querySelector('[data-testid="pe-service-preflight-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-instant-crawl-modal"]')).toBeTruthy();

    // Close instant modal and verify streamlined 2-tab Carrier Matrix modal (default 2D table, 8 cols, no google-translate)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush(4);
    await click(host.querySelector('[data-testid="pl-open-services-btn"]'));
    await flush(6);
    expect(host.querySelector('[data-testid="pl-settings-drawer"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="wb-svm-table-wrap"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="wb-svm-col-all-google-translate"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-metrics-grid"]')).toBeNull();
    await click(host.querySelector('[data-testid="pl-settings-tab-libraries"]'));
    await flush(4);
    expect(host.querySelector('[data-testid="pl-settings-drawer"]')?.textContent).toContain(
      '已接入库与目录表',
    );
  });
});
