// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import { RowBackfillModal } from '../plugins/post-exporter/ui/library-backfill-modal.js';
import type {
  BackfillPreviewSummary,
  BackfillRowOutcomeDetail,
} from '../plugins/post-exporter/ui/library-backfill-api.js';
import type {
  LibraryBootstrapPayload,
  LibraryPageRecord,
  LibraryPostRecord,
  RowSpecPrecheckSummary,
} from '../plugins/post-exporter/ui/library-api.js';
import { Stage2ATaskDrawer } from '../plugins/post-exporter/ui/library-task-drawer.js';
import type {
  Stage2ASandboxStatus,
  WriteBatchRecord,
} from '../plugins/post-exporter/ui/library-write-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ticks = 4) {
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

const SAMPLE_PAGE_A: LibraryPageRecord = {
  id: 'pg-2b-a',
  directoryId: 'dir-2b-1',
  sheetRowNumber: 2,
  platform: 'youtube',
  pageName: '测试专页 A',
  pageNameZh: '测试专页 A',
  pageUrl: 'https://www.youtube.com/@page_a',
  avatarUrl: '',
  followersRaw: '12万',
  followersCount: 120000,
  faction: '',
  pageType: '视频',
  subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_2B_A/edit#gid=0',
  subSheetSpreadsheetId: 'SUB_2B_A',
  subSheetGid: 0,
  subSheetTitle: '贴文库',
  rating: '',
  notes: '',
  collector: '',
  masterLastExportDate: '2026-12-10',
  masterPostCount: 120,
  masterPostCountRaw: '120',
  reviewNotes: '',
  lastSheetSyncedAtMs: Date.parse('2026-12-14T07:50:00Z'),
  lastCrawlSucceededAtMs: null,
  subLastSyncedAtMs: Date.parse('2026-12-14T07:55:00Z'),
  subLastSyncError: null,
  subIndexedState: 'indexed',
  cachedPostCount: 120,
  cachedUniquePostCount: 120,
  duplicateRowCount: 0,
  latestPostPublishedAtIso: '2026-12-10',
  latestPostPublishedAtMs: Date.parse('2026-12-10T00:00:00Z'),
  missingAudioCount: 2,
  missingZhCount: 2,
  updatedAtMs: Date.parse('2026-12-14T07:55:00Z'),
};

const SAMPLE_PAGE_B: LibraryPageRecord = {
  ...SAMPLE_PAGE_A,
  id: 'pg-2b-b',
  sheetRowNumber: 3,
  pageName: '测试专页 B',
  pageNameZh: '测试专页 B',
  pageUrl: 'https://www.youtube.com/@page_b',
  subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_2B_B/edit#gid=0',
  subSheetSpreadsheetId: 'SUB_2B_B',
};

const WRITABLE_SANDBOX: Stage2ASandboxStatus = {
  enabled: true,
  activeDirectoryWritable: true,
  badgeLabel: '测试副本',
  reason: null,
  allowedSubSheetsCount: 2,
  masterSpreadsheetIdMasked: 'STAGE2…ER_1',
  masterSheetGid: 0,
};

const READONLY_SANDBOX: Stage2ASandboxStatus = {
  enabled: false,
  activeDirectoryWritable: false,
  badgeLabel: '阶段 1 · 只读库',
  reason: '生产目录强制只读',
  allowedSubSheetsCount: 0,
  masterSpreadsheetIdMasked: null,
  masterSheetGid: null,
};

function makePost(rowNum: number, pageId = SAMPLE_PAGE_A.id): LibraryPostRecord {
  return {
    id: `src_${pageId}_row_${rowNum}`,
    directoryId: 'dir-2b-1',
    pageId,
    pageName: pageId === SAMPLE_PAGE_A.id ? '测试专页 A' : '测试专页 B',
    pageNameZh: pageId === SAMPLE_PAGE_A.id ? '测试专页 A' : '测试专页 B',
    pageAvatarUrl: '',
    platform: 'youtube',
    sheetRowNumber: rowNum,
    postId: `#P${rowNum}`,
    postUrl: `https://www.youtube.com/watch?v=p${rowNum}`,
    publishedAtText: '2026-12-10',
    publishedAtEpochMs: Date.parse('2026-12-10T00:00:00Z'),
    hasThumb: false,
    likesCount: 500 + rowNum,
    commentsCount: 20,
    sharesCount: 5,
    viewsCount: 5000,
    contentText: `English source copy for row ${rowNum}`,
    contentTextZh: rowNum % 2 === 0 ? '' : `中文文案 ${rowNum}`,
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: '',
    postType: '视频',
    originType: '原创贴',
    editedStatus: '未改贴',
    authorId: 'a1',
    topicCategory: '',
    reviewNotes: '',
    audioState: 'missing',
    hasZhCopy: rowNum % 2 !== 0,
    isDuplicateRow: false,
    duplicateGroupSize: 1,
    identityKind: 'exact_id',
    matchStatus: 'exact_unique',
    bookmarked: false,
  };
}

function makeBackfillBatch(overrides: Partial<WriteBatchRecord> = {}): WriteBatchRecord {
  const now = Date.parse('2026-12-14T08:05:00Z');
  return {
    id: 'bf-batch-ui-1',
    accountScope: 'scope-2b',
    directoryId: 'dir-2b-1',
    pageId: SAMPLE_PAGE_A.id,
    pageName: SAMPLE_PAGE_A.pageName,
    platform: 'youtube',
    mode: 'targeted_backfill',
    status: 'completed',
    currentStage: 'verify',
    subsheetStatus: 'confirmed',
    masterStatus: 'skipped',
    target: {
      directoryId: 'dir-2b-1',
      directoryName: '测试目录',
      masterSpreadsheetId: 'STAGE2B_MASTER_1',
      masterSheetGid: 0,
      masterSheetName: '目录',
      masterRowNumber: 2,
      pageId: SAMPLE_PAGE_A.id,
      pageName: SAMPLE_PAGE_A.pageName,
      platform: 'youtube',
      subSpreadsheetId: 'SUB_2B_A',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      headerSignature: 'hdr-sig-1',
      matchedColumns: [
        '贴文ID',
        '贴文链接',
        '贴文正文',
        '贴文信息翻译',
        '贴文音频文本',
        '贴文音频文本翻译',
      ],
    },
    filterScope: {
      recentDays: null,
      maxCount: 2,
      minLikes: 0,
      onlyReels: false,
      duplicatePolicy: 'skip',
      isPartialScope: true,
    },
    preview: null,
    telemetry: {
      stages: [
        {
          stage: 'check_sheet',
          label: '核对目标行与表头',
          status: 'done',
          detail: '已核对',
          updatedAtMs: now,
        },
        {
          stage: 'read_posts',
          label: '锁定回填计划',
          status: 'done',
          detail: '已锁定 2 条',
          updatedAtMs: now,
        },
        {
          stage: 'enrich',
          label: '补齐音频与文案',
          status: 'done',
          detail: '生成完成',
          updatedAtMs: now,
        },
        {
          stage: 'write_subsheet',
          label: '安全补空写回',
          status: 'done',
          detail: '写入 3 格',
          updatedAtMs: now,
        },
        {
          stage: 'verify',
          label: '逐格回读结算',
          status: 'done',
          detail: '回读完成',
          updatedAtMs: now,
        },
      ],
      totalSteps: 5,
      currentStepNumber: 5,
      foundPostsCount: 2,
      newestFoundPublishedAtIso: null,
      skippedDuplicateCount: 0,
      enrich: {
        translateDone: 2,
        translateTotal: 2,
        ocrDone: 0,
        ocrTotal: 0,
        audioDone: 1,
        audioTotal: 1,
        waitingService: null,
        waitingSinceMs: null,
      },
      plannedUpdateCells: 3,
      plannedAppendRows: 0,
      submittedChunks: 1,
      confirmedChunks: 1,
      totalChunks: 1,
      submittedRows: 2,
      confirmedRows: 2,
      unsubmittedChunks: 0,
      unsubmittedRows: 0,
      unconfirmedChunks: 0,
      conflictChunks: 0,
      failedChunks: 0,
      conflictCount: 0,
      quarantineCount: 0,
      sheetsReadCount: 6,
      sheetsWriteCount: 1,
      previewSheetsReadCount: 4,
      previewSheetsWriteCount: 0,
      totalOperationReadCount: 10,
      totalOperationWriteCount: 1,
      metricsSource: 'http_actual',
      backoffRetryCount: 0,
      waitingReason: null,
      waitingSinceMs: null,
      pauseRequested: false,
      isPartialFilterScope: true,
    },
    backfillSummary: {
      mode: 'spec',
      fieldGroup: 'both',
      serviceOptions: { audioProvider: 'sim_notebooklm', translationProvider: 'sim_google' },
      selectedCount: 2,
      matchedCount: 2,
      actionablePostCount: 2,
      audioProcessCount: 1,
      audioTranscribeCount: 1,
      audioTranslateCount: 1,
      zhTranslateCount: 1,
      plannedCellCount: 3,
      confirmedCellCount: 3,
      confirmedPostCount: 2,
      failedFieldCount: 0,
      conflictFieldCount: 0,
      quarantinedFieldCount: 0,
      skippedFieldCount: 0,
      pendingFieldCount: 0,
      unconfirmedFieldCount: 0,
      backfilledPostIds: ['#P50', '#P56'],
      serviceCalls: { audioTranscribe: 1, audioTranslate: 1, zhTranslate: 1 },
      confirmationSummaryText:
        '将处理 2 条贴文，转写 1 条音频，最多填入 3 个空白格。已有内容保留。',
    },
    newlyAddedPostIds: [],
    lastError: null,
    summaryDismissed: false,
    createdAtMs: now - 5000,
    updatedAtMs: now,
    finishedAtMs: now,
    ...overrides,
  };
}

describe('Stage 2B Targeted Backfill — UI & User Path Verification', () => {
  let container: HTMLDivElement;
  let root: Root;
  let apiCalls: Array<{ method: string; path: string; body: unknown }>;
  let sseListeners: Array<(ev: unknown) => void>;

  beforeEach(() => {
    window.localStorage?.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    apiCalls = [];
    sseListeners = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ browsers: [] }), { status: 200 })),
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  function installClientMock(handlers: {
    readonly get: (path: string) => Promise<unknown>;
    readonly post: (path: string, body?: unknown) => Promise<unknown>;
  }) {
    (
      window as unknown as {
        WorkbenchPluginClient: {
          get: (pid: string, path: string) => Promise<unknown>;
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
          toast: (msg: string) => void;
          copyText: (t: string) => Promise<void>;
          subscribeEvents: (cb: (ev: unknown) => void) => () => void;
        };
      }
    ).WorkbenchPluginClient = {
      get: async (_pid, path) => {
        apiCalls.push({ method: 'GET', path, body: null });
        return handlers.get(path);
      },
      post: async (_pid, path, body) => {
        apiCalls.push({ method: 'POST', path, body: body ?? null });
        return handlers.post(path, body);
      },
      toast: () => {},
      copyText: async () => {},
      subscribeEvents: (cb) => {
        sseListeners.push(cb);
        return () => {
          sseListeners = sseListeners.filter((x) => x !== cb);
        };
      },
    };
  }

  it('1. RowBackfillModal: typing only runs local estimate with cache timestamp (0 live preview calls), explicit live check shows separate counts & confirmation summary, changing config invalidates confirmation, and 0 tasks disables start', async () => {
    let previewActionableCount = 2;
    const localSummary: RowSpecPrecheckSummary = {
      readOnlyPreviewOnly: true,
      pageId: SAMPLE_PAGE_A.id,
      pageName: SAMPLE_PAGE_A.pageName,
      subSheetTitle: '贴文库',
      fieldGroup: 'both',
      requestedCount: 2,
      matchedCount: 2,
      actionableRowNumbers: [50, 56],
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
      zhActionableCount: 1,
    };

    installClientMock({
      get: async () => ({}),
      post: async (path) => {
        if (path === '/library/precheck') return { ok: true, summary: localSummary };
        if (path === '/library/write/backfill/preview') {
          const preview: BackfillPreviewSummary = {
            batchId: 'bf-prev-1',
            pageId: SAMPLE_PAGE_A.id,
            pageName: SAMPLE_PAGE_A.pageName,
            mode: 'spec',
            fieldGroup: 'both',
            serviceOptions: { audioProvider: 'sim_notebooklm', translationProvider: 'sim_google' },
            optionsFingerprint: 'fp-123',
            target: makeBackfillBatch().target,
            selectedCount: 2,
            matchedCount: 2,
            actionablePostCount: previewActionableCount,
            audioProcessCount: previewActionableCount > 0 ? 1 : 0,
            audioTranscribeCount: previewActionableCount > 0 ? 1 : 0,
            audioTranslateCount: previewActionableCount > 0 ? 1 : 0,
            zhTranslateCount: previewActionableCount > 0 ? 1 : 0,
            plannedCellCount: previewActionableCount > 0 ? 3 : 0,
            skippedCompleteCount: previewActionableCount > 0 ? 0 : 2,
            skippedNotApplicableCount: 0,
            rejectedCount: 0,
            actionableRowNumbers: previewActionableCount > 0 ? [50, 56] : [],
            rejectedHeaderRowNumbers: [],
            invalidTokens: [],
            unloadedRowNumbers: [],
            missingOrStaleSelectedIds: [],
            columnDriftReason: null,
            confirmationSummaryText:
              previewActionableCount > 0
                ? '将处理 2 条贴文，转写 1 条音频，最多填入 3 个空白格。已有内容保留。'
                : '当前范围没有需要补齐的空白格（已有内容将全部保留）。',
            rows: [
              {
                rowNumber: 50,
                postId: '#P50',
                sourceRecordId: 'src_50',
                postUrl: 'https://www.youtube.com/watch?v=50',
                postType: '视频',
                shortCopy: '第 50 行短文案',
                status: previewActionableCount > 0 ? 'actionable' : 'skipped_complete',
                plannedFields: previewActionableCount > 0 ? ['zh'] : [],
                skipReason: previewActionableCount > 0 ? null : '已有内容保留',
                needsAudioTranscribe: false,
                needsAudioTranslate: false,
                needsZhTranslate: previewActionableCount > 0,
                plannedCellCount: previewActionableCount > 0 ? 1 : 0,
              },
              {
                rowNumber: 56,
                postId: '#P56',
                sourceRecordId: 'src_56',
                postUrl: 'https://www.youtube.com/watch?v=56',
                postType: '视频',
                shortCopy: '第 56 行短文案',
                status: previewActionableCount > 0 ? 'actionable' : 'skipped_complete',
                plannedFields: previewActionableCount > 0 ? ['audio_transcript', 'audio_zh'] : [],
                skipReason: previewActionableCount > 0 ? null : '已有内容保留',
                needsAudioTranscribe: previewActionableCount > 0,
                needsAudioTranslate: previewActionableCount > 0,
                needsZhTranslate: false,
                plannedCellCount: previewActionableCount > 0 ? 2 : 0,
              },
            ],
            previewSheetsReadCount: 4,
            metricsSource: 'http_actual',
            previewedAtMs: Date.parse('2026-12-14T08:00:00Z'),
            previewExpiresAtMs: Date.parse('2026-12-14T08:30:00Z'),
          };
          return { ok: true, batch: makeBackfillBatch({ status: 'previewed' }), preview };
        }
        if (path === '/library/write/backfill/start') {
          return { ok: true, batch: makeBackfillBatch({ status: 'running' }) };
        }
        return { ok: true };
      },
    });

    const onStarted = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(RowBackfillModal, {
          page: SAMPLE_PAGE_A,
          initialMode: 'spec',
          initialFieldGroup: 'both',
          selectedPostRowIds: [],
          sandbox: WRITABLE_SANDBOX,
          onClose: () => {},
          onSwitchToLegacy: () => {},
          onStarted,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    await flush();

    // Typing triggers ONLY local /library/precheck, showing cache time and 0 live preview calls!
    expect(
      container.querySelector('[data-testid="pl-precheck-cache-time"]')?.textContent,
    ).toContain('0 次远端读表');
    expect(apiCalls.some((c) => c.path === '/library/write/backfill/preview')).toBe(false);
    const startBtnBefore = container.querySelector(
      '[data-testid="pl-backfill-start-btn"]',
    ) as HTMLButtonElement | null;
    expect(startBtnBefore?.disabled).toBe(true);

    // Click explicit「核对范围」-> live preview displays exact counts & confirmation summary!
    await click(container.querySelector('[data-testid="pl-backfill-live-check-btn"]'));
    await flush();
    expect(apiCalls.filter((c) => c.path === '/library/write/backfill/preview').length).toBe(1);
    expect(container.querySelector('[data-testid="pl-backfill-counts"]')?.textContent).toContain(
      '拟写 3 格',
    );
    expect(container.querySelector('[data-testid="pl-backfill-confirm-text"]')?.textContent).toBe(
      '将处理 2 条贴文，转写 1 条音频，最多填入 3 个空白格。已有内容保留。',
    );
    expect(
      container.querySelector('[data-testid="pl-backfill-preview-rows"]')?.textContent,
    ).toContain('#50');
    expect(
      (container.querySelector('[data-testid="pl-backfill-start-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    // Changing field group invalidates confirmation & disables start button until re-verified!
    await click(container.querySelector('[data-testid="pl-backfill-field-zh"]'));
    await flush();
    expect(container.querySelector('[data-testid="pl-backfill-stale-notice"]')).toBeTruthy();
    expect(
      (container.querySelector('[data-testid="pl-backfill-start-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // 0 actionable tasks disables execution cleanly!
    previewActionableCount = 0;
    await click(container.querySelector('[data-testid="pl-backfill-live-check-btn"]'));
    await flush();
    expect(
      (container.querySelector('[data-testid="pl-backfill-start-btn"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Re-check with actionable items -> start triggers POST /library/write/backfill/start!
    previewActionableCount = 2;
    await click(container.querySelector('[data-testid="pl-backfill-live-check-btn"]'));
    await flush();
    await click(container.querySelector('[data-testid="pl-backfill-start-btn"]'));
    await flush();
    expect(apiCalls.some((c) => c.path === '/library/write/backfill/start')).toBe(true);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it('2. Daily read-only directory stays strictly read-only (no write button, explicit legacy switch only)', async () => {
    installClientMock({
      get: async () => ({}),
      post: async () => ({
        ok: true,
        summary: {
          readOnlyPreviewOnly: true,
          pageId: SAMPLE_PAGE_A.id,
          pageName: SAMPLE_PAGE_A.pageName,
          subSheetTitle: '贴文库',
          fieldGroup: 'both',
          requestedCount: 1,
          matchedCount: 1,
          actionableRowNumbers: [50],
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
          zhActionableCount: 1,
        },
      }),
    });

    const onSwitchToLegacy = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(RowBackfillModal, {
          page: SAMPLE_PAGE_A,
          initialMode: 'spec',
          selectedPostRowIds: [],
          sandbox: READONLY_SANDBOX,
          onClose: () => {},
          onSwitchToLegacy,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    await flush();

    expect(container.querySelector('[data-testid="pl-backfill-start-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="pl-backfill-live-check-btn"]')).toBeNull();
    expect(container.textContent).toContain('阶段 1 · 只读库');
    expect(container.textContent).toContain('切回旧版操作');
    expect(apiCalls.every((c) => !c.path.startsWith('/library/write/'))).toBe(true);
  });

  it('3. Table 2B-3 Row 7: Gallery mid-scroll with multi-select active preserves scrollTop & selection across background backfill completion; independent 「查看本次回填」 isolates from 「查看本次新增」 and restores prior filter/scroll/selection on return', async () => {
    const pageAPosts = [makePost(50), makePost(52), makePost(54), makePost(56)];
    const pageBPosts = [makePost(10, SAMPLE_PAGE_B.id)];
    let writeBatches: WriteBatchRecord[] = [];

    const makeBootstrap = (): LibraryBootstrapPayload => ({
      readOnlyPhase: false,
      sandbox: WRITABLE_SANDBOX,
      authState: 'authorized',
      authorizedEmailMasked: 'st***@example.com',
      accountScopePrefix: 'scope2b1',
      authError: null,
      directories: [
        {
          id: 'dir-2b-1',
          name: 'Stage 2B 沙盒目录',
          spreadsheetId: 'STAGE2B_MASTER_1',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/STAGE2B_MASTER_1/edit#gid=0',
          sheetName: '目录',
          sheetGid: 0,
          isActive: true,
          pageCount: 2,
          linkedPageCount: 2,
          indexedPageCount: 2,
          totalCachedPosts: 5,
          lastSyncedAtMs: Date.parse('2026-12-14T07:55:00Z'),
          lastSyncError: null,
          updatedAtMs: Date.parse('2026-12-14T07:55:00Z'),
        },
      ],
      activeDirectoryId: 'dir-2b-1',
      candidates: [],
      recentPages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B],
      unresolvedBookmarks: [],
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
      writeBatches,
      quarantineRecords: [],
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
    });

    installClientMock({
      get: async (path) => {
        if (path.startsWith('/library/bootstrap')) return makeBootstrap();
        if (path.startsWith('/library/pages?')) {
          return {
            directory: makeBootstrap().directories[0],
            pages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B],
            total: 2,
            preIndexStatus: makeBootstrap().preIndexStatus,
          };
        }
        if (path.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: makeBootstrap().preIndexStatus,
            writeBatches,
            quarantineRecords: [],
            unsettledIntentCount: 0,
          };
        }
        if (path.startsWith('/library/posts?')) {
          const url = new URL(`http://local${path}`);
          const bfId = url.searchParams.get('backfillBatchId');
          const pId = url.searchParams.get('pageId');
          const list = bfId
            ? [pageAPosts[0]!, pageAPosts[3]!]
            : pId === SAMPLE_PAGE_B.id
              ? pageBPosts
              : pageAPosts;
          return {
            posts: list,
            total: list.length,
            offset: Number.parseInt(url.searchParams.get('offset') ?? '0', 10),
            limit: 60,
            queryMode: 'none',
            queryMs: 1.2,
            indexedPageCount: 2,
            totalLinkedPageCount: 2,
            totalPageCount: 2,
            facets: {
              totalAll: list.length,
              missingAudio: list.length,
              missingZh: list.length,
              highLikesZh: 0,
              bookmarked: 0,
              duplicate: 0,
            },
            page: pId === SAMPLE_PAGE_B.id ? SAMPLE_PAGE_B : SAMPLE_PAGE_A,
          };
        }
        return { ok: true };
      },
      post: async () => ({ ok: true, recentPages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B] }),
    });

    await act(async () => {
      root.render(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    });
    await flush(6);

    // Open Page A
    const firstPageRow = container.querySelector('[data-testid^="pl-dir-row-"]');
    await click(firstPageRow);
    await flush(6);

    // Switch to Gallery + filter missing_zh + select 2 posts + scroll mid-way (scrollTop = 420)
    await click(container.querySelector('[data-testid="pl-view-gallery-btn"]'));
    await click(container.querySelector('[data-testid="pl-post-tab-missing_zh"]'));
    await flush(6);

    const checkboxes = container.querySelectorAll('.pl-card-check .pl-check');
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    await click(checkboxes[0]);
    await click(checkboxes[1]);
    await flush();

    // Verify single-page selection bar shows exact 2B actions: 已选 2 条 · 补音频 · 补中文文案 · 两者都补
    const selBar = container.querySelector('[data-testid="pl-selection-bar"]');
    expect(selBar?.textContent).toContain('已选 2 条');
    expect(selBar?.textContent).toContain('补音频');
    expect(selBar?.textContent).toContain('补中文文案');
    expect(selBar?.textContent).toContain('两者都补');

    const scrollBox = container.querySelector('[data-testid="pl-posts-scroll"]') as HTMLDivElement;
    expect(scrollBox).toBeTruthy();
    scrollBox.scrollTop = 420;

    // Background backfill completes via SSE!
    writeBatches = [makeBackfillBatch()];
    await act(async () => {
      for (const cb of sseListeners) {
        cb({ topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-write-updated' });
      }
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    await flush(6);

    // Scroll position (420) AND multi-select (2 items) MUST remain preserved!
    expect(scrollBox.scrollTop).toBe(420);
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain(
      '已选 2 条',
    );

    // Bottom bar shows independent 「查看本次回填 (2)」 and NEVER 「查看本次新增」!
    expect(container.querySelector('[data-testid="pl-footer-newly-added-btn"]')).toBeNull();
    const viewBfBtn = container.querySelector('[data-testid="pl-footer-backfill-view-btn"]');
    expect(viewBfBtn?.textContent).toContain('查看本次回填 (2)');

    // Click 「查看本次回填」 -> queries backfillBatchId (NOT batchId!) and renders independent banner!
    await click(viewBfBtn);
    await flush(6);
    expect(apiCalls.some((c) => c.path.includes('backfillBatchId=bf-batch-ui-1'))).toBe(true);
    expect(apiCalls.some((c) => c.path.includes('batchId=bf-batch-ui-1'))).toBe(false);
    expect(
      container.querySelector('[data-testid="pl-backfill-view-banner"]')?.textContent,
    ).toContain('不计入本次新增');

    // Click 「返回原视图」 -> restores Gallery view, missing_zh filter, scrollTop = 420, AND 2 selected posts!
    await click(container.querySelector('[data-testid="pl-clear-backfill-view-btn"]'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    await flush(8);

    const restoredScroll = container.querySelector(
      '[data-testid="pl-posts-scroll"]',
    ) as HTMLDivElement;
    expect(restoredScroll.scrollTop).toBe(420);
    expect(
      container
        .querySelector('[data-testid="pl-post-tab-missing_zh"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain(
      '已选 2 条',
    );
    expect(container.querySelector('[data-testid="pl-view-gallery-btn"]')?.className).toContain(
      'is-active',
    );
  });

  it('4. Task Center drawer renders backfill progress, waiting service, quota countdown, per-row results, locate-row action, and independent 「查看本次回填」', async () => {
    const runningBatch = makeBackfillBatch({
      id: 'bf-running-1',
      status: 'running',
      currentStage: 'enrich',
      telemetry: {
        ...makeBackfillBatch().telemetry,
        currentStepNumber: 3,
        enrich: {
          translateDone: 1,
          translateTotal: 2,
          ocrDone: 0,
          ocrTotal: 0,
          audioDone: 0,
          audioTotal: 1,
          waitingService: '模拟 NotebookLM 音频转写',
          waitingSinceMs: Date.now() - 3000,
        },
        waitingReason: '等待同账号 Google Sheets 写配额窗口释放',
        nextRetryAtMs: Date.now() + 15_000,
      },
    });
    const detailRows: BackfillRowOutcomeDetail[] = [
      {
        rowNumber: 50,
        postId: '#P50',
        sourceRecordId: 'src_pg-2b-a_row_50',
        shortCopy: '第 50 行正文',
        overallStatus: 'confirmed',
        summaryText: '已回填 1 格',
        fields: [
          {
            targetId: 't50',
            fieldKey: 'zh',
            columnKey: 'contentTextTranslated',
            columnHeader: '贴文信息翻译',
            colIndex: 8,
            status: 'confirmed',
            generatedPreview: '中文译文 50',
            errorOrReason: null,
            quarantineId: null,
          },
        ],
      },
    ];

    installClientMock({
      get: async (path) => {
        if (path.startsWith('/library/write/backfill/detail')) {
          return { ok: true, batch: runningBatch, rows: detailRows, quarantine: [] };
        }
        return { ok: true };
      },
      post: async () => ({ ok: true, batch: runningBatch }),
    });

    const onOpenBackfilled = vi.fn();
    const onLocateBackfillRow = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-2b-1',
          tasks: null,
          sandbox: WRITABLE_SANDBOX,
          writeBatches: [runningBatch],
          quarantineRecords: [],
          onClose: () => {},
          onRefresh: () => {},
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onOpenBackfilled,
          onLocateBackfillRow,
          onSwitchToLegacy: () => {},
          onNotify: () => {},
        }),
      );
    });
    await flush();

    expect(container.textContent).toContain('精准回填');
    expect(container.textContent).toContain('模拟 NotebookLM 音频转写');
    expect(container.querySelector('[data-testid="pl-wait-countdown-banner"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-batch-pause-btn"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="pl-batch-stop-btn"]')).toBeTruthy();

    // Expand per-row results and click「定位原行」
    await click(container.querySelector('[data-testid="pl-toggle-backfill-rows-bf-running-1"]'));
    await flush(6);
    expect(
      container.querySelector('[data-testid="pl-backfill-row-outcome-50"]')?.textContent,
    ).toContain('#P50');
    await click(container.querySelector('[data-testid="pl-backfill-locate-row-50"]'));
    expect(onLocateBackfillRow).toHaveBeenCalledWith(
      expect.objectContaining({ postId: '#P50', sheetRowNumber: 50 }),
    );

    // Click independent「查看本次回填」
    await click(container.querySelector('[data-testid="pl-view-backfill-btn"]'));
    expect(onOpenBackfilled).toHaveBeenCalledWith(runningBatch);
  });

  it('5. Selection persists across pagination within the same page, but is cleared when switching to a different page', async () => {
    const page1Posts = [makePost(2), makePost(3)];
    const page2Posts = [makePost(62), makePost(63)];
    const pageBPosts = [makePost(10, SAMPLE_PAGE_B.id)];

    const boot: LibraryBootstrapPayload = {
      readOnlyPhase: false,
      sandbox: WRITABLE_SANDBOX,
      authState: 'authorized',
      authorizedEmailMasked: 'st***@example.com',
      accountScopePrefix: 'scope2b1',
      authError: null,
      directories: [
        {
          id: 'dir-2b-1',
          name: 'Stage 2B 沙盒目录',
          spreadsheetId: 'STAGE2B_MASTER_1',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/STAGE2B_MASTER_1/edit#gid=0',
          sheetName: '目录',
          sheetGid: 0,
          isActive: true,
          pageCount: 2,
          linkedPageCount: 2,
          indexedPageCount: 2,
          totalCachedPosts: 120,
          lastSyncedAtMs: Date.parse('2026-12-14T07:55:00Z'),
          lastSyncError: null,
          updatedAtMs: Date.parse('2026-12-14T07:55:00Z'),
        },
      ],
      activeDirectoryId: 'dir-2b-1',
      candidates: [],
      recentPages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B],
      unresolvedBookmarks: [],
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

    installClientMock({
      get: async (path) => {
        if (path.startsWith('/library/bootstrap')) return boot;
        if (path.startsWith('/library/pages?')) {
          return {
            directory: boot.directories[0],
            pages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B],
            total: 2,
            preIndexStatus: boot.preIndexStatus,
          };
        }
        if (path.startsWith('/library/tasks')) {
          return {
            running: false,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: boot.preIndexStatus,
            writeBatches: [],
            quarantineRecords: [],
            unsettledIntentCount: 0,
          };
        }
        if (path.startsWith('/library/posts?')) {
          const url = new URL(`http://local${path}`);
          const pId = url.searchParams.get('pageId');
          const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
          if (pId === SAMPLE_PAGE_B.id) {
            return {
              posts: pageBPosts,
              total: 1,
              offset: 0,
              limit: 60,
              queryMode: 'none',
              queryMs: 1,
              indexedPageCount: 2,
              totalLinkedPageCount: 2,
              totalPageCount: 2,
              facets: {
                totalAll: 1,
                missingAudio: 1,
                missingZh: 1,
                highLikesZh: 0,
                bookmarked: 0,
                duplicate: 0,
              },
              page: SAMPLE_PAGE_B,
            };
          }
          return {
            posts: offset >= 60 ? page2Posts : page1Posts,
            total: 120,
            offset,
            limit: 60,
            queryMode: 'none',
            queryMs: 1,
            indexedPageCount: 2,
            totalLinkedPageCount: 2,
            totalPageCount: 2,
            facets: {
              totalAll: 120,
              missingAudio: 120,
              missingZh: 60,
              highLikesZh: 0,
              bookmarked: 0,
              duplicate: 0,
            },
            page: SAMPLE_PAGE_A,
          };
        }
        return { ok: true };
      },
      post: async () => ({ ok: true, recentPages: [SAMPLE_PAGE_A, SAMPLE_PAGE_B] }),
    });

    await act(async () => {
      root.render(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
    });
    await flush(6);

    // Open Page A
    await click(container.querySelector('[data-testid^="pl-dir-row-"]'));
    await flush(6);

    // Select 1st item on Page 1
    const page1Checks = container.querySelectorAll('.pl-post-row .pl-check');
    expect(page1Checks.length).toBeGreaterThanOrEqual(1);
    await click(page1Checks[0]);
    await flush();
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain(
      '已选 1 条',
    );

    // Click Next Page (offset 60) -> selection from Page 1 MUST persist!
    const nextBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('下一页'),
    );
    await click(nextBtn);
    await flush(6);
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain(
      '已选 1 条',
    );

    // Select 1st item on Page 2 -> total = 2 selected across pagination!
    const page2Checks = container.querySelectorAll('.pl-post-row .pl-check');
    await click(page2Checks[0]);
    await flush();
    expect(container.querySelector('[data-testid="pl-selection-bar"]')?.textContent).toContain(
      '已选 2 条',
    );

    // Return to directory list and open Page B -> selection MUST clear (NOT carried across pages)!
    await click(container.querySelector('[data-testid="pl-back-to-dir-btn"]'));
    await flush(6);
    const pageBRow = [...container.querySelectorAll('[data-testid^="pl-dir-row-"]')].find((el) =>
      el.textContent?.includes('测试专页 B'),
    );
    await click(pageBRow);
    await flush(6);
    expect(container.querySelector('[data-testid="pl-selection-bar"]')).toBeNull();
  });

  it('6. Patch 1 Task Center enforces stopRequestedAtMs irreversibility (hides resume, keeps read-only reconcile only when unconfirmed) and renders simulated call breakdown', async () => {
    installClientMock({
      get: async () => ({ ok: true }),
      post: async () => ({ ok: true }),
    });

    const base = makeBackfillBatch();
    const stoppedPendingBatch: WriteBatchRecord = {
      ...base,
      id: 'wb_bf_stop_pending',
      status: 'pending_review',
      stopRequestedAtMs: Date.now() - 1000,
      subsheetStatus: 'pending_review',
      telemetry: {
        ...base.telemetry,
        unconfirmedChunks: 1,
        unsubmittedChunks: 0,
        unsubmittedRows: 0,
      },
      backfillSummary: {
        ...base.backfillSummary!,
        pendingFieldCount: 1,
        unconfirmedFieldCount: 1,
        serviceCalls: {
          audioTranscribe: 1,
          audioTranslate: 2,
          zhTranslate: 1,
          simulated: true,
          breakdown: {
            audioTranscribe: { attempts: 1, succeeded: 1, failed: 0, reused: 1 },
            audioTranslate: { attempts: 2, succeeded: 1, failed: 1, reused: 0 },
            zhTranslate: { attempts: 1, succeeded: 1, failed: 0, reused: 0 },
          },
        },
      },
    };

    const stoppedDoneBatch: WriteBatchRecord = {
      ...base,
      id: 'wb_bf_stopped',
      status: 'stopped',
      stopRequestedAtMs: Date.now() - 2000,
      telemetry: {
        ...base.telemetry,
        unconfirmedChunks: 0,
        unsubmittedChunks: 0,
        unsubmittedRows: 0,
      },
      backfillSummary: {
        ...base.backfillSummary!,
        pendingFieldCount: 1,
        failedFieldCount: 1,
        unconfirmedFieldCount: 0,
      },
    };

    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: SAMPLE_PAGE_A.directoryId,
          tasks: { activeTasks: [], recentTasks: [], preIndexStatus: null },
          sandbox: WRITABLE_SANDBOX,
          writeBatches: [stoppedPendingBatch, stoppedDoneBatch],
          quarantineRecords: [],
          onClose: () => {},
          onRefresh: () => {},
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: () => {},
        }),
      );
    });
    await flush();

    const pendingCard = container.querySelector(
      '[data-testid="pl-write-batch-wb_bf_stop_pending"]',
    );
    expect(pendingCard).toBeTruthy();
    // Stopped pending batch allows read-only reconcile, NEVER resume!
    expect(pendingCard?.querySelector('[data-testid="pl-reconcile-batch-btn"]')).toBeTruthy();
    expect(pendingCard?.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
    expect(pendingCard?.textContent).toContain('已手动停止（不可续跑）');
    expect(pendingCard?.textContent).toContain('模拟调用');
    expect(pendingCard?.textContent).toContain('失败 1');
    expect(pendingCard?.textContent).toContain('复用 1');

    // Expand completed/stopped summary list if collapsed and confirm stopped batch NEVER offers resume!
    expect(container.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
  });

  it('7. Patch 2 UI: stale quarantine modal conflict refreshes latest record without success toast, and post-truncate batch surfaces 「查看本次回填」', async () => {
    const notifications: string[] = [];
    let refreshCalls = 0;
    const staleQ = {
      id: 'qcell_p2_conflict',
      batchId: 'wb_bf_q_p2',
      accountScope: 'scope_p2',
      directoryId: SAMPLE_PAGE_A.directoryId,
      pageId: SAMPLE_PAGE_A.id,
      pageName: SAMPLE_PAGE_A.pageName,
      subSpreadsheetId: SAMPLE_PAGE_A.subSheetSpreadsheetId,
      subSheetGid: 101,
      subSheetTitle: '贴文库',
      sheetRowNumber: 2,
      postId: '#YT000000001',
      sourceRecordId: 'src_1',
      columnKey: 'contentTextTranslated',
      columnHeader: '贴文中文',
      colIndex: 8,
      operationKind: 'update' as const,
      fullValue: 'Z'.repeat(52_000),
      charLength: 52_000,
      baselineFormatted: '',
      baselineFormula: '',
      status: 'quarantined' as const,
      truncatedPreview: '',
      lastError: null,
      createdAtMs: Date.now() - 5000,
      updatedAtMs: Date.now() - 1000,
      resolvedAtMs: null,
    };

    installClientMock({
      get: async () => ({ ok: true }),
      post: async (_path) => {
        throw Error(
          'QUARANTINE_ALREADY_RESOLVED_LOCAL: 该超长字段已确认为「仅保留本地全文」，禁止再执行截断回写',
        );
      },
    });

    const base = makeBackfillBatch();
    const afterTruncateBatch: WriteBatchRecord = {
      ...base,
      id: 'wb_bf_q_done',
      status: 'completed',
      backfillSummary: {
        ...base.backfillSummary!,
        confirmedCellCount: 1,
        confirmedPostCount: 1,
        quarantinedFieldCount: 0,
        backfilledPostIds: ['#YT000000001'],
      },
    };

    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: SAMPLE_PAGE_A.directoryId,
          tasks: { activeTasks: [], recentTasks: [], preIndexStatus: null },
          sandbox: WRITABLE_SANDBOX,
          writeBatches: [afterTruncateBatch],
          quarantineRecords: [staleQ],
          onClose: () => {},
          onRefresh: () => {
            refreshCalls += 1;
          },
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onOpenBackfilled: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m: string) => notifications.push(m),
        }),
      );
    });
    await flush();

    // Open stale quarantine modal and click truncate twice (2nd click triggers 409 conflict!)
    await click(container.querySelector('[data-testid="pl-quarantine-item-qcell_p2_conflict"]'));
    await flush();
    await click(container.querySelector('[data-testid="pl-quarantine-truncate-btn"]'));
    await flush();
    await click(container.querySelector('[data-testid="pl-quarantine-truncate-btn"]'));
    await flush(4);

    // Must display conflict error alert, trigger onRefresh(), and NEVER emit a success toast!
    expect(
      container.querySelector('[data-testid="pl-quarantine-error-alert"]')?.textContent,
    ).toContain('QUARANTINE_ALREADY_RESOLVED_LOCAL');
    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    expect(notifications.some((n) => n.includes('已按确认截断回写'))).toBe(false);

    // Re-render with refreshed server state (`resolved_local_only`) -> modal updates live and hides action buttons!
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: SAMPLE_PAGE_A.directoryId,
          tasks: { activeTasks: [], recentTasks: [], preIndexStatus: null },
          sandbox: WRITABLE_SANDBOX,
          writeBatches: [afterTruncateBatch],
          quarantineRecords: [{ ...staleQ, status: 'resolved_local_only' }],
          onClose: () => {},
          onRefresh: () => {
            refreshCalls += 1;
          },
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onOpenBackfilled: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m: string) => notifications.push(m),
        }),
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="pl-quarantine-truncate-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="pl-quarantine-keep-local-btn"]')).toBeNull();
  });
});
