// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LibraryApp } from '../plugins/post-exporter/ui/library-app.js';
import { SinglePageUpdateModal } from '../plugins/post-exporter/ui/library-update-modal.js';
import {
  OversizeQuarantineModal,
  Stage2ATaskDrawer,
} from '../plugins/post-exporter/ui/library-task-drawer.js';
import type {
  LibraryPageRecord,
  LibraryPostRecord,
} from '../plugins/post-exporter/ui/library-api.js';
import {
  classifyWriteBatchesAndAttention,
  type OversizeQuarantineRecord,
  type SinglePageWritePreviewSummary,
  type Stage2ASandboxStatus,
  type WriteBatchRecord,
} from '../plugins/post-exporter/ui/library-write-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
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

const SAMPLE_PAGE: LibraryPageRecord = {
  id: 'page-sandbox-1',
  directoryId: 'dir-sandbox-1',
  sheetRowNumber: 2,
  platform: 'youtube',
  pageUrl: 'https://www.youtube.com/@sandbox_demo',
  pageName: '沙盒测试专页 A',
  pageNameZh: '沙盒测试专页 A',
  avatarUrl: '',
  subSheetUrl: 'https://docs.google.com/spreadsheets/d/SANDBOX_SUB_1/edit#gid=0',
  subSheetSpreadsheetId: 'SANDBOX_SUB_1',
  subSheetGid: 0,
  subSheetTitle: '贴文库',
  subBindingSignature: 'SANDBOX_SUB_1:0',
  bindingGeneration: 1,
  masterLastExportDateText: '2026-09-10',
  masterPostCount: 2,
  syncedPostCount: 2,
  newestPostPublishedAtIso: '2026-09-10T08:00:00Z',
  lastSyncAtMs: Date.parse('2026-12-13T08:00:00Z'),
  lastCrawlSucceededAtMs: null,
  syncStatus: 'synced',
  syncError: null,
  missingAudioCount: 0,
  missingZhCount: 0,
  updatedAtMs: Date.parse('2026-12-13T08:00:00Z'),
};

const SAMPLE_SANDBOX: Stage2ASandboxStatus = {
  enabled: true,
  readOnlyPhase: false,
  badgeLabel: '测试副本 · 仅限隔离表',
  activeDirectoryWritable: true,
  blockReason: null,
  allowedAccountScope: 'scope-sandbox',
  masterSpreadsheetId: 'SANDBOX_MASTER_1',
  masterSheetGid: 0,
  allowedSubSheetsCount: 1,
  allowedSubSheetKeys: ['SANDBOX_SUB_1:0'],
  configPath: 'mock-sandbox-only',
};

function makePreviewSummary(hasCandidatePayload: boolean): SinglePageWritePreviewSummary {
  return {
    target: {
      directoryId: 'dir-sandbox-1',
      directoryName: '测试副本母表',
      masterSpreadsheetId: 'SANDBOX_MASTER_1',
      masterSheetGid: 0,
      masterSheetName: '目录',
      masterRowNumber: 2,
      pageId: SAMPLE_PAGE.id,
      pageName: SAMPLE_PAGE.pageName,
      platform: 'youtube',
      subSpreadsheetId: 'SANDBOX_SUB_1',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      headerSignature: 'sig-v1',
      matchedColumns: ['贴文ID', '贴文链接', '点赞量', '贴文信息翻译', '贴文音频文本翻译'],
    },
    filterScope: {
      recentDays: 7,
      maxCount: 50,
      minLikes: 0,
      onlyReels: false,
      duplicatePolicy: 'update_metrics',
      isPartialScope: true,
    },
    incomingCount: hasCandidatePayload ? 105 : 0,
    newAppendCount: hasCandidatePayload ? 105 : 0,
    updateRowCount: hasCandidatePayload ? 1 : 0,
    updateCellCount: hasCandidatePayload ? 2 : 0,
    skippedUnchangedCount: hasCandidatePayload ? 1 : 0,
    conflictCount: hasCandidatePayload ? 1 : 0,
    oversizeCount: hasCandidatePayload ? 1 : 0,
    conflicts: hasCandidatePayload
      ? [
          {
            kind: 'FORMULA_CELL_PROTECTED',
            postId: '#P001',
            postUrl: 'https://example.org/p1',
            sheetRowNumber: 2,
            columnKey: 'contentTextTranslated',
            columnHeader: '贴文信息翻译',
            message: '目标格为公式格，保留原公式不覆盖',
          },
        ]
      : [],
    oversizePreview: hasCandidatePayload
      ? [
          {
            postId: '#NEW0',
            sheetRowNumber: null,
            columnHeader: '贴文音频文本翻译',
            charLength: 50_200,
            operationKind: 'append',
          },
        ]
      : [],
    hasCandidatePayload,
    previewedAtMs: Date.parse('2026-12-13T08:00:00Z'),
  };
}

function makeBatch(overrides: Partial<WriteBatchRecord> = {}): WriteBatchRecord {
  const now = Date.parse('2026-12-13T08:05:00Z');
  return {
    id: 'batch-ui-1',
    accountScope: 'scope-sandbox',
    directoryId: 'dir-sandbox-1',
    pageId: SAMPLE_PAGE.id,
    pageName: SAMPLE_PAGE.pageName,
    platform: 'youtube',
    mode: 'single_page_update',
    status: 'pending_review',
    currentStage: 'verify',
    subsheetStatus: 'pending_review',
    masterStatus: 'pending',
    target: makePreviewSummary(true).target,
    filterScope: makePreviewSummary(true).filterScope,
    preview: makePreviewSummary(true),
    telemetry: {
      currentStepNumber: 5,
      totalSteps: 5,
      stages: [
        {
          stage: 'check_sheet',
          label: '1. 检查表格',
          status: 'done',
          detail: '已核对 gid=0',
          updatedAtMs: now,
        },
        {
          stage: 'read_posts',
          label: '2. 读取贴文',
          status: 'done',
          detail: '找到 105 条',
          updatedAtMs: now,
        },
        {
          stage: 'enrich',
          label: '3. 补齐内容',
          status: 'done',
          detail: '正文与音频补齐完成',
          updatedAtMs: now,
        },
        {
          stage: 'write_subsheet',
          label: '4. 写回子表',
          status: 'warn',
          detail: '已提交 1/3 分片',
          updatedAtMs: now,
        },
        {
          stage: 'verify',
          label: '5. 核对结果',
          status: 'warn',
          detail: '首片待核对，余 2 片未提交',
          updatedAtMs: now,
        },
      ],
      foundPostsCount: 105,
      newestFoundPublishedAtIso: '2026-12-12T10:00:00Z',
      skippedDuplicateCount: 1,
      enrich: {
        translateDone: 105,
        translateTotal: 105,
        ocrDone: 0,
        ocrTotal: 0,
        audioDone: 1,
        audioTotal: 1,
        waitingService: null,
        waitingSinceMs: null,
      },
      plannedUpdateCells: 2,
      plannedAppendRows: 105,
      totalChunks: 3,
      confirmedChunks: 1,
      confirmedRows: 50,
      unsubmittedChunks: 2,
      unsubmittedRows: 55,
      unconfirmedChunks: 1,
      conflictChunks: 0,
      conflictCount: 1,
      quarantineCount: 1,
      sheetsReadCount: 4,
      sheetsWriteCount: 1,
      backoffRetryCount: 0,
      pauseRequested: false,
      crawlCompleted: true,
      waitingReason: null,
      waitingSinceMs: null,
      lastProgressAtMs: now,
      isPartialScope: true,
    },
    newlyAddedPostIds: ['#NEW0'],
    lastError: '首片响应丢失，请先只读核对',
    dismissedAtMs: null,
    createdAtMs: now,
    updatedAtMs: now,
    finishedAtMs: null,
    ...overrides,
  };
}

const SAMPLE_QUARANTINE: OversizeQuarantineRecord = {
  id: 'q-ui-1',
  batchId: 'batch-ui-1',
  accountScope: 'scope-sandbox',
  directoryId: 'dir-sandbox-1',
  pageId: SAMPLE_PAGE.id,
  pageName: SAMPLE_PAGE.pageName,
  subSpreadsheetId: 'SANDBOX_SUB_1',
  subSheetGid: 0,
  subSheetTitle: '贴文库',
  sheetRowNumber: 4,
  postId: '#NEW0',
  sourceRecordId: 'src-1',
  columnKey: 'audioTextTranslated',
  columnHeader: '贴文音频文本翻译',
  colIndex: 9,
  operationKind: 'append',
  fullValue: '中'.repeat(50_200),
  charLength: 50_200,
  baselineFormatted: '',
  baselineFormula: '',
  status: 'quarantined',
  truncatedLength: null,
  lastError: null,
  createdAtMs: Date.parse('2026-12-13T08:05:00Z'),
  updatedAtMs: Date.parse('2026-12-13T08:05:00Z'),
};

describe('Stage 2A Simulated Sandbox UI Full-Flow Walkthrough (Modal + Task Drawer + Quarantine)', () => {
  let host: HTMLDivElement;
  let root: Root;
  const apiCalls: { url: string; method: string; body: unknown }[] = [];

  beforeEach(() => {
    apiCalls.length = 0;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    (
      window as unknown as {
        WorkbenchPluginClient?: {
          get: (pluginId: string, subPath: string) => Promise<unknown>;
          post: (pluginId: string, subPath: string, body?: unknown) => Promise<unknown>;
          copyText: (text: string) => Promise<void>;
          toast: (msg: string) => void;
          onHostContext: (cb: () => void) => () => void;
          subscribeEvents: (cb: () => void) => () => void;
        };
      }
    ).WorkbenchPluginClient = {
      copyText: vi.fn(async () => {}),
      toast: vi.fn(),
      onHostContext: () => () => {},
      subscribeEvents: () => () => {},
      get: async (_pluginId: string, path: string) => {
        apiCalls.push({ url: path, method: 'GET', body: null });
        return { ok: true };
      },
      post: async (_pluginId: string, path: string, body?: unknown) => {
        apiCalls.push({ url: path, method: 'POST', body: body ?? null });
        if (path === '/library/write/preview') {
          const preparePlan = Boolean((body as { preparePlan?: boolean } | null)?.preparePlan);
          const batchId = preparePlan ? 'preview-real-plan-001' : 'preview-target-only-001';
          return {
            ok: true,
            batch: makeBatch({ id: batchId, status: 'previewed' }),
            preview: makePreviewSummary(preparePlan),
          };
        }
        if (path === '/library/write/start') {
          return { ok: true, batch: makeBatch({ id: 'run-batch-001', status: 'running' }) };
        }
        if (path === '/library/write/reconcile') {
          return {
            ok: true,
            batch: makeBatch({ status: 'partial', subsheetStatus: 'pending_review' }),
            settledCount: 1,
            remainingPendingCount: 2,
            unsubmittedChunks: 2,
            unsubmittedRows: 55,
            conflictCount: 0,
          };
        }
        if (path === '/library/write/resume') {
          return {
            ok: true,
            batch: makeBatch({
              status: 'completed',
              subsheetStatus: 'confirmed',
              masterStatus: 'confirmed',
            }),
          };
        }
        if (path === '/library/write/retry-master') {
          return {
            ok: true,
            batch: makeBatch({
              status: 'completed',
              subsheetStatus: 'confirmed',
              masterStatus: 'confirmed',
            }),
          };
        }
        if (path === '/library/write/quarantine/truncate-write') {
          return {
            ok: true,
            record: {
              ...SAMPLE_QUARANTINE,
              status: 'resolved_truncated',
              truncatedLength: 49_500,
            },
            writtenValue: 'truncated',
            resolvedRowNumber: 4,
          };
        }
        return { ok: true };
      },
    };
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it('步骤 1-3（更新弹窗）：目标检查 -> 改参数即失效 -> 读取并生成真实计划 -> 展示冲突与超长隔离 -> 确认执行', async () => {
    const onStarted = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(SinglePageUpdateModal, {
          page: SAMPLE_PAGE,
          sandbox: SAMPLE_SANDBOX,
          onClose: () => {},
          onStarted,
        }),
      );
    });
    await flush();

    // 1) Initial open ran target check only (preparePlan absent) and confirm button MUST remain disabled!
    expect(apiCalls[0]?.url).toBe('/library/write/preview');
    expect((apiCalls[0]?.body as { preparePlan?: boolean })?.preparePlan).toBeUndefined();
    const confirmBtn1 = host.querySelector(
      '[data-testid="pl-confirm-start-update-btn"]',
    ) as HTMLButtonElement | null;
    expect(confirmBtn1?.disabled).toBe(true);

    // 2) Modify duplicatePolicy -> immediately shows preview stale banner
    const selects = host.querySelectorAll('select');
    const policySelect = selects[1];
    expect(policySelect).toBeTruthy();
    await act(async () => {
      if (policySelect) {
        policySelect.value = 'skip';
        policySelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="pl-update-preview-stale"]')).toBeTruthy();

    // 2b) Toggle enrich audio option -> enriches payload & keeps preview invalidated
    const audioToggle = host.querySelector('[data-testid="pl-enrich-audio-toggle"]');
    await click(audioToggle);

    // 3) Click "读取并生成真实计划" -> sends preparePlan: true + enrich options, shows conflicts + oversize preview, enables confirm!
    const prepareBtn = host.querySelector('[data-testid="pl-prepare-plan-btn"]');
    await click(prepareBtn);
    await flush();

    expect(apiCalls[1]?.url).toBe('/library/write/preview');
    expect((apiCalls[1]?.body as { preparePlan?: boolean })?.preparePlan).toBe(true);
    expect(
      (apiCalls[1]?.body as { options?: { enrich?: { transcribeAudio?: boolean } } })?.options
        ?.enrich?.transcribeAudio,
    ).toBe(true);
    expect(
      host.querySelector('[data-testid="pl-update-preview-conflicts"]')?.textContent,
    ).toContain('公式格');
    expect(host.querySelector('[data-testid="pl-update-preview-oversize"]')?.textContent).toContain(
      '50,200',
    );
    const confirmBtn2 = host.querySelector(
      '[data-testid="pl-confirm-start-update-btn"]',
    ) as HTMLButtonElement | null;
    expect(confirmBtn2?.disabled).toBe(false);

    // 4) Click "确认执行这份写入计划" -> passes exact single-use previewBatchId
    await click(confirmBtn2);
    await flush();
    expect(apiCalls[2]?.url).toBe('/library/write/start');
    expect((apiCalls[2]?.body as { previewBatchId?: string })?.previewBatchId).toBe(
      'preview-real-plan-001',
    );
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it('步骤 4-5（任务抽屉与超长隔离弹窗）：运行中防重入 -> 只读核对 -> 显式续跑 -> 独立写回母表 -> 截断二次确认', async () => {
    const notifications: string[] = [];
    const onRefresh = vi.fn();

    // A0) Preparing real plan (status='previewed' with running enrich stage) -> Task Center shows live waiting service & 0 action buttons!
    const preparingBatch = makeBatch({
      status: 'previewed',
      currentStage: 'enrich',
      telemetry: {
        ...makeBatch().telemetry,
        stages: [
          {
            stage: 'check_sheet',
            label: '1. 检查表格',
            status: 'done',
            detail: '已核对',
            updatedAtMs: 1,
          },
          {
            stage: 'read_posts',
            label: '2. 读取贴文',
            status: 'done',
            detail: '已发现 12 条',
            updatedAtMs: 1,
          },
          {
            stage: 'enrich',
            label: '3. 补齐内容',
            status: 'running',
            detail: '等待音频转写',
            updatedAtMs: 1,
          },
          {
            stage: 'write_subsheet',
            label: '4. 写回子表',
            status: 'pending',
            detail: '',
            updatedAtMs: 1,
          },
          { stage: 'verify', label: '5. 核对结果', status: 'pending', detail: '', updatedAtMs: 1 },
        ],
        enrich: {
          ...makeBatch().telemetry.enrich,
          waitingService: 'NotebookLM',
          waitingSinceMs: Date.now() - 5000,
        },
      },
    });
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [preparingBatch],
          quarantineRecords: [],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    expect(host.textContent).toContain('正在等待 NotebookLM');
    expect(host.querySelector('[data-testid="pl-reconcile-batch-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-retry-master-btn"]')).toBeNull();

    // A) While running: reconcile / resume / retry-master MUST NOT render (anti-reentrancy!)
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [makeBatch({ status: 'running' })],
          quarantineRecords: [],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    expect(host.querySelector('[data-testid="pl-reconcile-batch-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-retry-master-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="pl-batch-pause-btn"]')).toBeTruthy();

    // B) Pending review with 1 unconfirmed + 2 planned chunks -> read-only reconcile only (resume hidden until unconfirmed=0!)
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [makeBatch({ status: 'pending_review' })],
          quarantineRecords: [SAMPLE_QUARANTINE],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    expect(host.textContent).toContain('未提交 2 分片（55 行）');
    expect(host.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
    await click(host.querySelector('[data-testid="pl-reconcile-batch-btn"]'));
    await flush();
    expect(apiCalls.some((c) => c.url === '/library/write/reconcile')).toBe(true);

    // C) After read-only reconcile settles unconfirmed=0 with 2 planned left -> explicit Resume button appears!
    const readyToResumeBatch = makeBatch({
      status: 'paused',
      subsheetStatus: 'pending_review',
      telemetry: {
        ...makeBatch().telemetry,
        unconfirmedChunks: 0,
        conflictChunks: 0,
        unsubmittedChunks: 2,
        unsubmittedRows: 55,
      },
    });
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [readyToResumeBatch],
          quarantineRecords: [SAMPLE_QUARANTINE],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    await click(host.querySelector('[data-testid="pl-resume-batch-btn"]'));
    await flush();
    const resumeCall = apiCalls.find((c) => c.url === '/library/write/resume');
    expect(resumeCall?.body).toEqual({ batchId: 'batch-ui-1', confirmResume: true });

    // C2) When resume encounters target conflict -> returns pending_review -> UI MUST NOT say "已完成"!
    const origPost = (
      window as unknown as {
        WorkbenchPluginClient: {
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
        };
      }
    ).WorkbenchPluginClient.post;
    (
      window as unknown as {
        WorkbenchPluginClient: {
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
        };
      }
    ).WorkbenchPluginClient.post = async (pid: string, path: string, body?: unknown) => {
      if (path === '/library/write/resume') {
        apiCalls.push({ url: path, method: 'POST', body: body ?? null });
        return {
          ok: true,
          batch: makeBatch({
            status: 'pending_review',
            subsheetStatus: 'pending_review',
            lastError: '第 101 行「播放量」原值已被人工修改，已保留人工值',
          }),
        };
      }
      return origPost(pid, path, body);
    };
    notifications.length = 0;
    await click(host.querySelector('[data-testid="pl-resume-batch-btn"]'));
    await flush();
    expect(notifications.at(-1)).toContain('已保留人工值');
    expect(notifications.at(-1)).not.toContain('已完成剩余未提交分片');
    (
      window as unknown as {
        WorkbenchPluginClient: {
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
        };
      }
    ).WorkbenchPluginClient.post = origPost;

    // D) Subsheet 100% confirmed, master pending -> explicit separate "写回母表统计" button!
    const masterPendingBatch = makeBatch({
      status: 'partial',
      subsheetStatus: 'confirmed',
      masterStatus: 'pending',
      telemetry: {
        ...makeBatch().telemetry,
        confirmedChunks: 3,
        confirmedRows: 105,
        unsubmittedChunks: 0,
        unsubmittedRows: 0,
        unconfirmedChunks: 0,
        conflictChunks: 0,
      },
    });
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [masterPendingBatch],
          quarantineRecords: [],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    const retryMasterBtn = host.querySelector('[data-testid="pl-retry-master-btn"]');
    expect(retryMasterBtn?.textContent).toContain('写回母表统计');
    await click(retryMasterBtn);
    await flush();
    expect(apiCalls.some((c) => c.url === '/library/write/retry-master')).toBe(true);

    // E) Oversize quarantine modal requires explicit 2-click confirm before calling truncate endpoint!
    await act(async () => {
      root.render(
        React.createElement(OversizeQuarantineModal, {
          record: SAMPLE_QUARANTINE,
          onClose: () => {},
          onUpdated: () => {},
          onNotify: (m) => notifications.push(m),
        }),
      );
    });
    const truncateBtn = host.querySelector('[data-testid="pl-quarantine-truncate-btn"]');
    await click(truncateBtn);
    expect(apiCalls.some((c) => c.url === '/library/write/quarantine/truncate-write')).toBe(false);
    await click(truncateBtn);
    await flush();
    const truncCall = apiCalls.find((c) => c.url === '/library/write/quarantine/truncate-write');
    expect(truncCall?.body).toEqual({ quarantineId: 'q-ui-1', confirmed: true });
  });

  it('3) two simulated windows: Window A starts in-flight resume while Window B pauses and then stops without blocked controls', async () => {
    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    document.body.appendChild(hostA);
    document.body.appendChild(hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);

    const notesA: string[] = [];
    const notesB: string[] = [];
    let currentBatch = makeBatch({
      id: 'batch-two-win-1',
      status: 'paused',
      subsheetStatus: 'pending_review',
      masterStatus: 'pending',
      telemetry: {
        ...makeBatch().telemetry,
        confirmedChunks: 1,
        confirmedRows: 50,
        unsubmittedChunks: 2,
        unsubmittedRows: 55,
        unconfirmedChunks: 0,
        conflictChunks: 0,
        pauseRequested: true,
      },
    });

    const renderBoth = async () => {
      await act(async () => {
        rootA.render(
          React.createElement(Stage2ATaskDrawer, {
            directoryId: 'dir-sandbox-1',
            tasks: null,
            sandbox: SAMPLE_SANDBOX,
            writeBatches: [currentBatch],
            quarantineRecords: [],
            onClose: () => {},
            onRefresh: vi.fn(),
            onStopPreIndex: () => {},
            onOpenNewlyAdded: () => {},
            onSwitchToLegacy: () => {},
            onNotify: (m) => notesA.push(m),
          }),
        );
        rootB.render(
          React.createElement(Stage2ATaskDrawer, {
            directoryId: 'dir-sandbox-1',
            tasks: null,
            sandbox: SAMPLE_SANDBOX,
            writeBatches: [currentBatch],
            quarantineRecords: [],
            onClose: () => {},
            onRefresh: vi.fn(),
            onStopPreIndex: () => {},
            onOpenNewlyAdded: () => {},
            onSwitchToLegacy: () => {},
            onNotify: (m) => notesB.push(m),
          }),
        );
      });
    };

    let resolveInFlightResume: ((res: { ok: true; batch: WriteBatchRecord }) => void) | null = null;
    const origPost = (
      window as unknown as {
        WorkbenchPluginClient: {
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
        };
      }
    ).WorkbenchPluginClient.post;

    (
      window as unknown as {
        WorkbenchPluginClient: {
          post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
        };
      }
    ).WorkbenchPluginClient.post = async (_pid: string, path: string, body?: unknown) => {
      apiCalls.push({ url: path, method: 'POST', body: body ?? null });
      if (path === '/library/write/resume') {
        // Server clears prior pauseRequested and broadcasts `running` immediately while resume is in-flight!
        currentBatch = {
          ...currentBatch,
          status: 'running',
          subsheetStatus: 'submitting',
          telemetry: {
            ...currentBatch.telemetry,
            pauseRequested: false,
            waitingReason: null,
          },
        };
        return await new Promise<{ ok: true; batch: WriteBatchRecord }>((resolve) => {
          resolveInFlightResume = resolve;
        });
      }
      if (path === '/library/write/pause') {
        currentBatch = {
          ...currentBatch,
          status: 'running',
          telemetry: {
            ...currentBatch.telemetry,
            pauseRequested: true,
            waitingReason: '已请求软暂停：当前在途请求完成后将停止领取新工作',
          },
        };
        return { ok: true, batch: currentBatch };
      }
      if (path === '/library/write/stop') {
        currentBatch = {
          ...currentBatch,
          status: 'stopped',
          lastError: '用户已手动停止，未决意图已保留待核对',
        };
        return { ok: true, batch: currentBatch };
      }
      return origPost(_pid, path, body);
    };

    try {
      await renderBoth();

      // Step 1: Window A clicks 续跑剩余 -> starts in-flight resume request (Promise held open!)
      const resumeBtnA = hostA.querySelector('[data-testid="pl-resume-batch-btn"]');
      expect(resumeBtnA?.textContent).toContain('续跑剩余');
      await act(async () => {
        resumeBtnA?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });

      // Simulate SSE broadcast pushing `running` to BOTH Window A and Window B while resume is still in-flight!
      await renderBoth();

      const pauseBtnA = hostA.querySelector<HTMLButtonElement>(
        '[data-testid="pl-batch-pause-btn"]',
      );
      const stopBtnA = hostA.querySelector<HTMLButtonElement>('[data-testid="pl-batch-stop-btn"]');
      const pauseBtnB = hostB.querySelector<HTMLButtonElement>(
        '[data-testid="pl-batch-pause-btn"]',
      );
      const stopBtnB = hostB.querySelector<HTMLButtonElement>('[data-testid="pl-batch-stop-btn"]');

      // Neither Window A (in-flight resume caller) nor Window B has blocked Pause/Stop buttons!
      expect(pauseBtnA && !pauseBtnA.disabled).toBe(true);
      expect(stopBtnA && !stopBtnA.disabled).toBe(true);
      expect(pauseBtnB && !pauseBtnB.disabled).toBe(true);
      expect(stopBtnB && !stopBtnB.disabled).toBe(true);

      // Step 2: Window B clicks Pause while Window A's resume is still in-flight!
      await click(pauseBtnB);
      await flush();
      expect(apiCalls.some((c) => c.url === '/library/write/pause')).toBe(true);
      expect(notesB.at(-1)).toContain('软暂停');

      // In-flight chunk finishes & settles on `paused` (100 confirmed, 5 remaining planned)
      currentBatch = {
        ...currentBatch,
        status: 'paused',
        subsheetStatus: 'pending_review',
        masterStatus: 'pending',
        telemetry: {
          ...currentBatch.telemetry,
          confirmedChunks: 2,
          confirmedRows: 100,
          unsubmittedChunks: 1,
          unsubmittedRows: 5,
          unconfirmedChunks: 0,
          conflictChunks: 0,
          pauseRequested: true,
        },
      };
      await act(async () => {
        resolveInFlightResume?.({ ok: true, batch: currentBatch });
        resolveInFlightResume = null;
        await Promise.resolve();
        await Promise.resolve();
      });
      await renderBoth();

      expect(notesA.at(-1)).toContain('软暂停');
      expect(hostA.textContent).toContain('已暂停');
      expect(hostB.textContent).toContain('已暂停');
      expect(hostA.querySelector('[data-testid="pl-resume-batch-btn"]')?.textContent).toContain(
        '续跑剩余 (5)',
      );

      // Step 3: Window A starts resume of remaining 5 rows -> Window B clicks Stop while in-flight!
      const resumeBtnA2 = hostA.querySelector('[data-testid="pl-resume-batch-btn"]');
      await act(async () => {
        resumeBtnA2?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      await renderBoth();

      const stopBtnB2 = hostB.querySelector<HTMLButtonElement>('[data-testid="pl-batch-stop-btn"]');
      expect(stopBtnB2 && !stopBtnB2.disabled).toBe(true);
      await click(stopBtnB2);
      await flush();
      expect(apiCalls.some((c) => c.url === '/library/write/stop')).toBe(true);

      // In-flight resume finishes read-only verify and stays strictly `stopped`!
      currentBatch = {
        ...currentBatch,
        status: 'stopped',
        subsheetStatus: 'pending_review',
        masterStatus: 'pending',
        telemetry: {
          ...currentBatch.telemetry,
          confirmedChunks: 2,
          confirmedRows: 100,
          unsubmittedChunks: 1,
          unsubmittedRows: 5,
          pauseRequested: false,
        },
      };
      await act(async () => {
        resolveInFlightResume?.({ ok: true, batch: currentBatch });
        resolveInFlightResume = null;
        await Promise.resolve();
        await Promise.resolve();
      });
      await renderBoth();

      expect(notesA.at(-1)).toContain('手动停止');
      expect(hostA.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
      expect(hostB.querySelector('[data-testid="pl-resume-batch-btn"]')).toBeNull();
    } finally {
      (
        window as unknown as {
          WorkbenchPluginClient: {
            post: (pid: string, path: string, body?: unknown) => Promise<unknown>;
          };
        }
      ).WorkbenchPluginClient.post = origPost;
      await act(async () => {
        rootA.unmount();
        rootB.unmount();
      });
      hostA.remove();
      hostB.remove();
    }
  });

  it('阶段 2A.1（任务中心）：实测/估计计量、限流等待倒计时与暂停/停止、零写入确认知悉、已处理隔离归档与统一待处理口径', async () => {
    const now = Date.now();
    const waitingRunningBatch = makeBatch({
      id: 'batch-wait-429',
      status: 'running',
      currentStage: 'write_subsheet',
      subsheetStatus: 'submitting',
      masterStatus: 'pending',
      telemetry: {
        ...makeBatch().telemetry,
        confirmedRows: 50,
        unsubmittedRows: 55,
        unsubmittedChunks: 2,
        previewSheetsReadCount: 7,
        previewSheetsWriteCount: 0,
        sheetsReadCount: 9,
        sheetsWriteCount: 1,
        totalOperationReadCount: 16,
        totalOperationWriteCount: 1,
        metricsSource: 'http_actual',
        quotaWaitCount: 1,
        quotaWaitMs: 4000,
        cacheHitCount: 2,
        backoffRetryCount: 1,
        waitingReason: '触发限流 (429) 退避（第 1 次）',
        waitingSinceMs: now - 2000,
        nextRetryAtMs: now + 15_000,
      },
    });
    const zeroWriteFailedBatch = makeBatch({
      id: 'batch-failed-zero',
      status: 'failed',
      currentStage: 'check_sheet',
      subsheetStatus: 'failed',
      masterStatus: 'pending',
      telemetry: {
        ...makeBatch().telemetry,
        sheetsReadCount: 4,
        sheetsWriteCount: 0,
        unconfirmedChunks: 0,
        conflictChunks: 0,
        unsubmittedChunks: 0,
        metricsSource: 'estimated',
      },
      lastError: '目标表头校验未通过，未发送远程写入',
    });
    const unsettledPendingBatch = makeBatch({
      id: 'batch-unsettled-1',
      status: 'pending_review',
      subsheetStatus: 'pending_review',
      masterStatus: 'pending',
      telemetry: {
        ...makeBatch().telemetry,
        sheetsWriteCount: 1,
        unconfirmedChunks: 1,
      },
    });
    const resolvedQ: OversizeQuarantineRecord = {
      ...SAMPLE_QUARANTINE,
      id: 'q-resolved-1',
      batchId: 'batch-completed-1',
      status: 'resolved_local_only',
      truncatedPreview: '',
      resolvedAtMs: now,
    };

    // Unified attention rule parity checks:
    // 1) Partial batch with 1 open quarantine -> attentionCount === 1 (NOT double-counted 2!)
    const partialWithQ = classifyWriteBatchesAndAttention(
      [
        makeBatch({
          id: 'b-part-q',
          status: 'partial',
          subsheetStatus: 'confirmed',
          masterStatus: 'confirmed',
        }),
      ],
      [{ ...SAMPLE_QUARANTINE, id: 'q-open-1', batchId: 'b-part-q', status: 'quarantined' }],
    );
    expect(partialWithQ.pendingAttentionCount).toBe(1);
    // 2) Once resolved -> batch archived to completed & quarantine moved to resolved -> attentionCount === 0!
    const afterResolved = classifyWriteBatchesAndAttention(
      [
        makeBatch({
          id: 'b-part-q',
          status: 'completed',
          subsheetStatus: 'confirmed',
          masterStatus: 'confirmed',
        }),
      ],
      [resolvedQ],
    );
    expect(afterResolved.pendingAttentionCount).toBe(0);
    expect(afterResolved.resolvedQuarantine.length).toBe(1);

    const notes: string[] = [];
    const onRefresh = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(Stage2ATaskDrawer, {
          directoryId: 'dir-sandbox-1',
          tasks: null,
          sandbox: SAMPLE_SANDBOX,
          writeBatches: [waitingRunningBatch, zeroWriteFailedBatch, unsettledPendingBatch],
          quarantineRecords: [resolvedQ],
          onClose: () => {},
          onRefresh,
          onStopPreIndex: () => {},
          onOpenNewlyAdded: () => {},
          onSwitchToLegacy: () => {},
          onNotify: (m) => notes.push(m),
        }),
      );
    });
    await flush();

    // 1) Countdown banner + active Pause & Stop during 429/quota wait
    const banner = host.querySelector('[data-testid="pl-wait-countdown-banner"]');
    expect(banner?.textContent).toContain('触发限流 (429)');
    expect(banner?.textContent).toContain('后重试');
    expect(banner?.textContent).toContain('已确认 50 行');
    expect(banner?.textContent).toContain('剩余未提交 55 行');
    const pauseBtn = host.querySelector<HTMLButtonElement>('[data-testid="pl-batch-pause-btn"]');
    const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="pl-batch-stop-btn"]');
    expect(pauseBtn && !pauseBtn.disabled).toBe(true);
    expect(stopBtn && !stopBtn.disabled).toBe(true);

    // 2) Exact HTTP metering breakdown vs explicit [估计] badge
    const metricsActual = host.querySelector('[data-testid="pl-batch-metrics-batch-wait-429"]');
    expect(metricsActual?.textContent).toContain('实测 HTTP');
    expect(metricsActual?.textContent).toContain('预览 读 7');
    expect(metricsActual?.textContent).toContain('执行 读 9');
    expect(metricsActual?.textContent).toContain('合计 读 16');
    expect(metricsActual?.textContent).toContain('配额等待 1 次');
    expect(metricsActual?.textContent).toContain('快照复用 2');

    const metricsEst = host.querySelector('[data-testid="pl-batch-metrics-batch-failed-zero"]');
    expect(metricsEst?.textContent).toContain('[估计]');

    // 3) 「确认知悉」ONLY appears on zero-write failed batch, NEVER on pending_review!
    const ackBtns = host.querySelectorAll('[data-testid="pl-ack-failed-batch-btn"]');
    expect(ackBtns.length).toBe(1);
    const failedCard = host.querySelector('[data-testid="pl-write-batch-batch-failed-zero"]');
    const unsettledCard = host.querySelector('[data-testid="pl-write-batch-batch-unsettled-1"]');
    expect(failedCard?.querySelector('[data-testid="pl-ack-failed-batch-btn"]')).toBeTruthy();
    expect(unsettledCard?.querySelector('[data-testid="pl-ack-failed-batch-btn"]')).toBeNull();

    await click(ackBtns[0]);
    await flush();
    expect(
      apiCalls.some(
        (c) =>
          c.url === '/library/write/acknowledge-failed' &&
          (c.body as { batchId?: string })?.batchId === 'batch-failed-zero',
      ),
    ).toBe(true);

    // 4) Collapsible resolved quarantine archive preserves full text copy & handling mode!
    const resolvedSection = host.querySelector('[data-testid="pl-resolved-quarantine-section"]');
    expect(resolvedSection).toBeTruthy();
    expect(
      host.querySelector('[data-testid="pl-resolved-quarantine-item-q-resolved-1"]'),
    ).toBeNull();
    await click(host.querySelector('[data-testid="pl-toggle-resolved-quarantine-btn"]'));
    await flush();
    const resolvedItem = host.querySelector(
      '[data-testid="pl-resolved-quarantine-item-q-resolved-1"]',
    );
    expect(resolvedItem?.textContent).toContain('仅保留本地全文');
    expect(resolvedItem?.textContent).toContain('50,200');
    await click(host.querySelector('[data-testid="pl-resolved-quarantine-copy-q-resolved-1"]'));
    await flush();
    expect(notes.some((n) => n.includes('已复制完整原文'))).toBe(true);
  });

  it('阶段 2A.1（画廊中段浏览回归）：多选并滚动中段时后台更新完成，保留勾选与滚动位置且新增仅从独立入口进入', async () => {
    const samplePosts: LibraryPostRecord[] = Array.from({ length: 6 }, (_, idx) => ({
      id: `post-gal-${idx + 1}`,
      accountScope: 'scope-sandbox',
      directoryId: 'dir-sandbox-1',
      pageId: SAMPLE_PAGE.id,
      subSpreadsheetId: 'SANDBOX_SUB_1',
      subSheetGid: 0,
      subSheetTitle: '贴文库',
      subBindingSignature: 'SANDBOX_SUB_1:0',
      sheetRowNumber: idx + 2,
      platform: 'youtube',
      postId: `#G00${idx + 1}`,
      canonicalPostKey: `youtube:#G00${idx + 1}`,
      identityKind: 'exact_id',
      matchStatus: 'unique',
      postUrl: `https://www.youtube.com/watch?v=gal${idx + 1}`,
      publishedAtText: '2026-12-10 08:00',
      publishedAtEpochMs: Date.parse('2026-12-10T08:00:00Z'),
      imageUrl: '',
      hasThumb: false,
      likesCount: 1000 + idx * 100,
      commentsCount: 20 + idx,
      sharesCount: 0,
      viewsCount: 5000 + idx * 200,
      contentText: `raw ${idx + 1}`,
      contentTextZh: `画廊卡片中文文案 #${idx + 1}`,
      ocrText: '',
      ocrTextZh: '',
      audioText: '',
      audioTextZh: '',
      postType: '视频',
      originType: '原创贴',
      editedStatus: '未改贴',
      authorId: 'author-1',
      topicCategory: '',
      reviewNotes: '',
      audioState: 'missing',
      hasZhCopy: true,
      isDuplicateRow: false,
      duplicateGroupSize: 1,
      rowFingerprint: `fp-${idx + 1}`,
      updatedAtMs: Date.parse('2026-12-13T08:00:00Z'),
      bookmarked: false,
      pageName: SAMPLE_PAGE.pageName,
      pageNameZh: SAMPLE_PAGE.pageNameZh,
      pageHasAvatar: false,
    }));

    let backgroundCompletedBatch: WriteBatchRecord | null = null;
    const sseListeners: Array<(ev: unknown) => void> = [];
    const postsCalls: string[] = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ browsers: [] }), { status: 200 }),
    ) as unknown as typeof fetch;

    const origClient = (
      window as unknown as {
        WorkbenchPluginClient: Record<string, unknown>;
      }
    ).WorkbenchPluginClient;

    (
      window as unknown as {
        WorkbenchPluginClient: Record<string, unknown>;
      }
    ).WorkbenchPluginClient = {
      ...origClient,
      subscribeEvents: (cb: (ev: unknown) => void) => {
        sseListeners.push(cb);
        return () => {};
      },
      get: async (_pid: string, path: string) => {
        if (path.startsWith('/library/bootstrap')) {
          return {
            ok: true,
            authState: 'authorized',
            authorizedEmailMasked: 'sa***@example.com',
            accountScopePrefix: 'scope01',
            authError: null,
            activeDirectoryId: 'dir-sandbox-1',
            directories: [
              {
                id: 'dir-sandbox-1',
                name: '测试副本母表',
                spreadsheetId: 'SANDBOX_MASTER_1',
                sheetName: '目录',
                sheetGid: 0,
                isActive: true,
                pageCount: 1,
                linkedPageCount: 1,
                indexedPageCount: 1,
                totalCachedPosts: backgroundCompletedBatch ? 8 : 6,
                lastSyncedAtMs: Date.parse('2026-12-13T08:00:00Z'),
              },
            ],
            candidates: [],
            recentPages: [SAMPLE_PAGE],
            unresolvedBookmarks: [],
            preIndexStatus: null,
            sandbox: SAMPLE_SANDBOX,
            writeBatches: backgroundCompletedBatch ? [backgroundCompletedBatch] : [],
            quarantineRecords: [],
            metrics: {
              sheetsReadRequests: 0,
              sheetsWriteRequests: 0,
              exportReadRequests: 0,
              localReadQueries: 1,
            },
          };
        }
        if (path.startsWith('/library/pages')) {
          return { ok: true, pages: [SAMPLE_PAGE] };
        }
        if (path.startsWith('/library/posts')) {
          postsCalls.push(path);
          return {
            ok: true,
            posts: samplePosts,
            total: samplePosts.length,
            offset: 0,
            limit: 60,
            queryMode: 'sqlite',
            queryMs: 2,
            indexedPageCount: 1,
            totalLinkedPageCount: 1,
            totalPageCount: 1,
            facets: {
              totalAll: samplePosts.length,
              missingAudio: 6,
              missingZh: 0,
              highLikesZh: 6,
              bookmarked: 0,
              duplicate: 0,
            },
          };
        }
        if (path.startsWith('/library/tasks')) {
          return {
            ok: true,
            activeTasks: [],
            recentTasks: [],
            preIndexStatus: null,
            writeBatches: backgroundCompletedBatch ? [backgroundCompletedBatch] : [],
            quarantineRecords: [],
          };
        }
        return { ok: true };
      },
    };

    try {
      await act(async () => {
        root.render(React.createElement(LibraryApp, { onSwitchToLegacy: () => {} }));
      });
      await flush();

      // 1) Navigate to All Posts -> wait for local SQLite query -> switch to Gallery view
      await click(host.querySelector('[data-testid="pl-nav-all-posts"]'));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      await flush();
      await click(host.querySelector('[data-testid="pl-view-gallery-btn"]'));
      await flush();

      expect(host.querySelector('[data-testid="pl-masonry-gallery"]')).toBeTruthy();

      // 2) Select 2 cards in Gallery (rows 3 and 5) and scroll mid-Gallery (scrollTop = 420)
      const checkRow3 = host.querySelector('[aria-label="选择第 3 行"]');
      const checkRow5 = host.querySelector('[aria-label="选择第 5 行"]');
      await click(checkRow3);
      await click(checkRow5);
      await flush();

      expect(host.querySelector('[aria-label="选择第 3 行"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(host.querySelector('[aria-label="选择第 5 行"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );

      const scrollEl = host.querySelector<HTMLDivElement>('[data-testid="pl-posts-scroll"]');
      expect(scrollEl).toBeTruthy();
      if (scrollEl) {
        scrollEl.scrollTop = 420;
      }

      const postsCallCountBefore = postsCalls.length;

      // 3) Background single-page update completes and emits BOTH write + library SSE events!
      backgroundCompletedBatch = makeBatch({
        id: 'batch-bg-done',
        status: 'completed',
        subsheetStatus: 'confirmed',
        masterStatus: 'confirmed',
        newlyAddedPostIds: ['#NEW_BG_1', '#NEW_BG_2'],
      });
      await act(async () => {
        for (const cb of sseListeners) {
          cb({ topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-write-updated' });
          cb({ topics: ['plugins'], reason: 'plugin:post-exporter:post-exporter-library-updated' });
        }
        await new Promise((r) => setTimeout(r, 380));
      });
      await flush();

      // 4) Assertions: scrollTop preserved, 2 selections preserved, Gallery cards NOT force-reloaded/shifted,
      //    AND newly added items exposed ONLY via the independent footer button!
      expect(scrollEl?.scrollTop).toBe(420);
      expect(host.querySelector('[aria-label="选择第 3 行"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(host.querySelector('[aria-label="选择第 5 行"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(postsCalls.length).toBe(postsCallCountBefore);

      const newlyAddedBtn = host.querySelector('[data-testid="pl-footer-newly-added-btn"]');
      expect(newlyAddedBtn?.textContent).toContain('查看本次新增 (2)');
    } finally {
      globalThis.fetch = origFetch;
      (
        window as unknown as {
          WorkbenchPluginClient: Record<string, unknown>;
        }
      ).WorkbenchPluginClient = origClient;
    }
  });
});
