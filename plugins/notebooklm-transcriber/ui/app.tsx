import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import type {
  AccountPoolEntry,
  ColabRuntimeState,
  DiscoveredNotebookCarrier,
  LocalMediaToolchainState,
  NotebookLmLogRecord,
  NotebookLmSettings,
  WorkspacePipelineStatus,
  WorkspaceRowRecord,
} from '../server/types.js';
import { type GridRowUpsertPatch, serializeMatrixToTsv } from './grid-selection.js';
import {
  LogDrawer,
  PipelineMetricsBar,
  RecordGrid,
  RecordPreviewModal,
  UiIcon,
} from './record-grid.js';
import { ControlSummaryStrip, type TranslateProviderMode } from './sheet-mapping-bar.js';

interface RuntimePayload {
  pluginId: string;
  version: string;
  settings: NotebookLmSettings;
  sheetsStatus: { authorized: boolean; authorizedEmail: string | null; lastError?: string | null };
  discoveredNotebooks: DiscoveredNotebookCarrier[];
  accountPool: AccountPoolEntry[];
  colabNodes: ColabRuntimeState[];
  localToolchain: LocalMediaToolchainState;
  runningWorkspace: {
    active: boolean;
    paused: boolean;
    jobId: string | null;
    pipeline?: WorkspacePipelineStatus | null;
  };
  rowStats?: { total: number; succeeded: number; failed: number };
  logs: NotebookLmLogRecord[];
}

interface RowsPagePayload {
  rows: WorkspaceRowRecord[];
  total: number;
  offset: number;
  limit: number;
}

interface LegacyStatePayload extends RuntimePayload {
  workspaceRows: WorkspaceRowRecord[];
}

interface SubscribeEventsOptions {
  pluginId?: string;
  topics?: string[];
  debounceMs?: number;
}

interface ScopedPluginClient {
  get<T>(subPath: string): Promise<T>;
  post<T>(subPath: string, body?: unknown): Promise<T>;
  toast(message: string, _tone?: 'info' | 'success' | 'warn' | 'error'): void;
  subscribeEvents(onUpdate: () => void, options?: SubscribeEventsOptions): () => void;
  copyText(text: string): Promise<boolean>;
}

declare global {
  interface Window {
    WorkbenchPluginClient: {
      get(pluginId: string, subPath: string): Promise<unknown>;
      post(pluginId: string, subPath: string, body?: unknown): Promise<unknown>;
      toast(message: string): void;
      subscribeEvents(onEvent: (ev: unknown) => void, options?: SubscribeEventsOptions): () => void;
      copyText?(text: string): Promise<void>;
    };
  }
}

const PLUGIN_ID = 'notebooklm-transcriber';
const PAGE_LIMIT = 100;
const UPSERT_CHUNK_LIMIT = 500;

type NotebookLmSettingsView = NotebookLmSettings & {
  translateProvider?: TranslateProviderMode;
};

function isRouteMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:404|not found|unknown route)/i.test(msg);
}

function computeRowStatsFromList(rows: readonly WorkspaceRowRecord[]): {
  total: number;
  succeeded: number;
  failed: number;
} {
  let succeeded = 0;
  let failed = 0;
  for (const r of rows) {
    if (r.phase === 'done' && r.transcript.trim().length > 0 && !r.error) {
      succeeded += 1;
    }
    if (r.phase === 'failed' || Boolean(r.error.trim())) {
      failed += 1;
    }
  }
  return { total: rows.length, succeeded, failed };
}

function isOpenedNotebookInstance(carrier: DiscoveredNotebookCarrier): boolean {
  return (
    !carrier.key.endsWith('::__home__') &&
    !carrier.key.endsWith('::__unprepared__') &&
    Boolean(carrier.notebookId)
  );
}

export const App: React.FC = () => {
  const client = useMemo<ScopedPluginClient>(() => {
    const bridge = window.WorkbenchPluginClient;
    return {
      get: <T,>(subPath: string) => bridge.get(PLUGIN_ID, subPath) as Promise<T>,
      post: <T,>(subPath: string, body?: unknown) =>
        bridge.post(PLUGIN_ID, subPath, body) as Promise<T>,
      toast: (message: string) => {
        bridge.toast(message);
      },
      subscribeEvents: (onUpdate: () => void, options?: SubscribeEventsOptions) =>
        bridge.subscribeEvents(() => onUpdate(), options),
      copyText: async (text: string) => {
        if (bridge.copyText) {
          await bridge.copyText(text);
          return true;
        }
        return false;
      },
    };
  }, []);

  const [runtime, setRuntime] = useState<RuntimePayload | null>(null);
  const [rowsState, setRowsState] = useState<RowsPagePayload>({
    rows: [],
    total: 0,
    offset: 0,
    limit: PAGE_LIMIT,
  });
  const [rowsOffset, setRowsOffset] = useState(0);
  const [serviceSnapshot, setServiceSnapshot] = useState<BrowserServiceMatrixSnapshot | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [sheetUrlDraft, setSheetUrlDraft] = useState('');
  const [sheetDraftDirty, setSheetDraftDirty] = useState(false);
  const [previewModal, setPreviewModal] = useState<{ title: string; content: string } | null>(null);
  const [preparingCarrierIds, setPreparingCarrierIds] = useState<Set<string>>(() => new Set());
  const [busyAction, setBusyAction] = useState('');
  const [busyDeleteKey, setBusyDeleteKey] = useState('');
  const [sheetDrawerOpen, setSheetDrawerOpen] = useState(false);
  const [toolsDrawerOpen, setToolsDrawerOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);

  const refreshingRuntimeRef = useRef(false);
  const refreshingRowsRef = useRef(false);
  const flushDraftRef = useRef<(() => Promise<void>) | null>(null);
  const sheetDraftDirtyRef = useRef(sheetDraftDirty);
  sheetDraftDirtyRef.current = sheetDraftDirty;
  const rowsOffsetRef = useRef(rowsOffset);
  rowsOffsetRef.current = rowsOffset;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;

  const applyLegacyState = useCallback((legacy: LegacyStatePayload, offset: number) => {
    const rowStats = computeRowStatsFromList(legacy.workspaceRows);
    setRuntime({
      ...legacy,
      rowStats,
    });
    if (!sheetDraftDirtyRef.current) {
      setSheetUrlDraft(legacy.settings.sheetUrl);
    }
    const total = legacy.workspaceRows.length;
    const clampedOffset =
      total > 0 && offset >= total ? Math.floor((total - 1) / PAGE_LIMIT) * PAGE_LIMIT : offset;
    if (clampedOffset !== offset) {
      setRowsOffset(clampedOffset);
    }
    setRowsState({
      rows: legacy.workspaceRows.slice(clampedOffset, clampedOffset + PAGE_LIMIT),
      total,
      offset: clampedOffset,
      limit: PAGE_LIMIT,
    });
  }, []);

  const loadRuntimeOnly = useCallback(async () => {
    if (refreshingRuntimeRef.current) return;
    refreshingRuntimeRef.current = true;
    try {
      const next = await client.get<RuntimePayload>('/runtime');
      setRuntime(next);
      if (!sheetDraftDirtyRef.current) {
        setSheetUrlDraft(next.settings.sheetUrl);
      }
    } catch (err) {
      if (isRouteMissingError(err)) {
        try {
          const legacy = await client.get<LegacyStatePayload>('/state');
          applyLegacyState(legacy, rowsOffsetRef.current);
        } catch {
          // Quiet retry on next poll/SSE
        }
      }
    } finally {
      refreshingRuntimeRef.current = false;
    }
  }, [applyLegacyState, client]);

  const loadRowsPage = useCallback(
    async (targetOffset: number) => {
      if (refreshingRowsRef.current) return;
      refreshingRowsRef.current = true;
      try {
        const page = await client.get<RowsPagePayload>(
          `/rows?offset=${targetOffset}&limit=${PAGE_LIMIT}`,
        );
        if (page.total > 0 && targetOffset >= page.total) {
          const lastOffset = Math.max(0, Math.floor((page.total - 1) / PAGE_LIMIT) * PAGE_LIMIT);
          if (lastOffset !== targetOffset) {
            setRowsOffset(lastOffset);
            const clampedPage = await client.get<RowsPagePayload>(
              `/rows?offset=${lastOffset}&limit=${PAGE_LIMIT}`,
            );
            setRowsState(clampedPage);
            return;
          }
        }
        setRowsState(page);
      } catch (err) {
        if (isRouteMissingError(err)) {
          try {
            const legacy = await client.get<LegacyStatePayload>('/state');
            applyLegacyState(legacy, targetOffset);
          } catch {
            // Quiet retry on next poll/SSE
          }
        }
      } finally {
        refreshingRowsRef.current = false;
      }
    },
    [applyLegacyState, client],
  );

  const refreshAll = useCallback(
    async (overrideOffset?: number) => {
      const targetOffset = overrideOffset ?? rowsOffsetRef.current;
      await Promise.all([loadRuntimeOnly(), loadRowsPage(targetOffset)]);
    },
    [loadRowsPage, loadRuntimeOnly],
  );

  useEffect(() => {
    void refreshAll(rowsOffsetRef.current);
    const unsub = client.subscribeEvents(
      () => {
        void refreshAll(rowsOffsetRef.current);
      },
      { pluginId: PLUGIN_ID, topics: ['plugins', 'profiles'], debounceMs: 250 },
    );
    const timer = window.setInterval(() => {
      void loadRuntimeOnly();
      if (runtimeRef.current?.runningWorkspace.active) {
        void loadRowsPage(rowsOffsetRef.current);
      }
    }, 4000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [client, loadRowsPage, loadRuntimeOnly, refreshAll]);

  const handlePageChange = useCallback(
    (nextOffset: number) => {
      const safeOffset = Math.max(0, nextOffset);
      setRowsOffset(safeOffset);
      void loadRowsPage(safeOffset);
    },
    [loadRowsPage],
  );

  const matrixColabState = useMemo(() => {
    if (!serviceSnapshot) {
      return null;
    }
    const enabledIds: string[] = [];
    const readyIds: string[] = [];
    for (const browser of serviceSnapshot.browsers) {
      if (!browser.online) continue;
      const entry = browser.services.colab;
      if (entry?.enabled) {
        enabledIds.push(browser.profileId);
        if (entry.status === 'ready') {
          readyIds.push(browser.profileId);
        }
      }
    }
    return { enabledIds, readyIds };
  }, [serviceSnapshot]);

  const matrixGoogleTranslateReadyCount = useMemo(() => {
    if (!serviceSnapshot) return 0;
    let count = 0;
    for (const browser of serviceSnapshot.browsers) {
      if (!browser.online) continue;
      const entry = browser.services['google-translate'];
      if (entry?.enabled && entry.status === 'ready') {
        count += 1;
      }
    }
    return count;
  }, [serviceSnapshot]);

  const patchSettings = async (patch: Record<string, unknown>): Promise<void> => {
    try {
      await client.post('/settings', patch);
      await loadRuntimeOnly();
    } catch (err) {
      client.toast(err instanceof Error ? err.message : '保存设置失败', 'error');
    }
  };

  const matrixNode = (
    <BrowserServiceMatrix
      pluginId={PLUGIN_ID}
      services={['notebooklm', 'colab', 'google-translate']}
      onSnapshotChange={setServiceSnapshot}
    />
  );

  const state = runtime;
  if (!state) {
    return (
      <div className="nlm-shell" data-testid="nlm-workspace-root">
        {matrixNode}
        <div className="nlm-panel nlm-loading-panel">
          <div className="nlm-sub">正在加载 NotebookLM 转录工作台...</div>
        </div>
      </div>
    );
  }

  const { settings, discoveredNotebooks, accountPool, runningWorkspace, logs } = state;
  const workspaceRows = rowsState.rows;
  const openedNotebooks = discoveredNotebooks.filter(isOpenedNotebookInstance);
  const readyNotebooks = openedNotebooks.filter(
    (n) => n.status === 'ready' && Boolean(n.notebookId),
  );
  const savedKeySet = new Set(settings.selectedNotebookKeys);
  const effectiveNotebookKeys =
    !settings.notebookSelectionExplicit && settings.selectedNotebookKeys.length === 0
      ? new Set(readyNotebooks.map((n) => n.key))
      : new Set(readyNotebooks.filter((n) => savedKeySet.has(n.key)).map((n) => n.key));

  const savedOrderIndex = new Map(settings.selectedNotebookKeys.map((k, idx) => [k, idx]));
  const checkedNotebooks = readyNotebooks
    .filter((n) => effectiveNotebookKeys.has(n.key))
    .sort((a, b) => {
      const ia = savedOrderIndex.get(a.key);
      const ib = savedOrderIndex.get(b.key);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return 0;
    });
  const defaultNotebook = checkedNotebooks[0] ?? null;

  const fallbackReadyColabIds = accountPool
    .filter((a) => a.online && a.colab.status === 'ready')
    .map((a) => a.profileId);
  const effectiveEnabledColabIds = matrixColabState
    ? matrixColabState.enabledIds
    : fallbackReadyColabIds.length > 0
      ? fallbackReadyColabIds
      : settings.enabledColabProfileIds;
  const readyColabCount = matrixColabState
    ? matrixColabState.readyIds.length
    : fallbackReadyColabIds.length;

  const pageStats = computeRowStatsFromList(workspaceRows);
  const totalRowsCount = state.rowStats?.total ?? rowsState.total;
  const successCount = state.rowStats?.succeeded ?? pageStats.succeeded;
  const failedCount = state.rowStats?.failed ?? pageStats.failed;
  const currentPage = Math.floor(rowsState.offset / PAGE_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRowsCount / PAGE_LIMIT));

  const saveNotebookSelection = (keys: string[]): Promise<void> =>
    patchSettings({ selectedNotebookKeys: keys, notebookSelectionExplicit: true });

  const handleEnsureCarrierReady = async (carrier: DiscoveredNotebookCarrier): Promise<void> => {
    setPreparingCarrierIds((prev) => new Set(prev).add(carrier.profileId));
    try {
      const res = await client.post<{
        ok: boolean;
        carrier: {
          status: string;
          profileId: string;
          notebookId: string;
          tabTitle: string;
          lastError?: string;
        };
      }>('/notebooks/ensure-ready', {
        profileId: carrier.profileId,
        ...(carrier.notebookId ? { notebookId: carrier.notebookId } : {}),
      });
      if (res.ok && res.carrier.status === 'ready' && res.carrier.notebookId) {
        const newKey = `${res.carrier.profileId}::${res.carrier.notebookId}`;
        await saveNotebookSelection([
          newKey,
          ...checkedNotebooks.map((n) => n.key).filter((k) => k !== newKey),
        ]);
        client.toast(
          `已自动准备笔记本：${res.carrier.tabTitle || res.carrier.notebookId.slice(0, 8)}`,
          'success',
        );
      } else {
        client.toast(res.carrier.lastError || '自动打开笔记本失败，请检查浏览器登录状态', 'error');
        await loadRuntimeOnly();
      }
    } catch (err) {
      client.toast(err instanceof Error ? err.message : '自动打开笔记本失败', 'error');
      await loadRuntimeOnly();
    } finally {
      setPreparingCarrierIds((prev) => {
        const next = new Set(prev);
        next.delete(carrier.profileId);
        return next;
      });
    }
  };

  const handleToggleNotebookCarrier = (
    carrier: DiscoveredNotebookCarrier,
    checked: boolean,
  ): void => {
    if (checked && (carrier.status !== 'ready' || !carrier.notebookId)) {
      void handleEnsureCarrierReady(carrier);
      return;
    }
    const orderedKeys = checkedNotebooks.map((n) => n.key);
    const nextKeys = checked
      ? orderedKeys.includes(carrier.key)
        ? orderedKeys
        : [...orderedKeys, carrier.key]
      : orderedKeys.filter((k) => k !== carrier.key);
    void saveNotebookSelection(nextKeys);
  };

  const handleSetDefaultNotebook = (carrier: DiscoveredNotebookCarrier): void => {
    void saveNotebookSelection([
      carrier.key,
      ...checkedNotebooks.map((n) => n.key).filter((k) => k !== carrier.key),
    ]);
    client.toast(`已将「${carrier.tabTitle}」设为默认笔记本`, 'success');
  };

  const handleToggleAllNotebooks = (checked: boolean): void => {
    void saveNotebookSelection(checked ? readyNotebooks.map((n) => n.key) : []);
  };

  const runGuarded = async (
    actionKey: string,
    fn: () => Promise<void>,
    errFallback: string,
  ): Promise<void> => {
    if (actionKey) setBusyAction(actionKey);
    try {
      await fn();
    } catch (err) {
      client.toast(err instanceof Error ? err.message : errFallback, 'error');
    } finally {
      if (actionKey) setBusyAction('');
    }
  };

  const handleUpsertRows = async (patches: ReadonlyArray<GridRowUpsertPatch>): Promise<boolean> => {
    try {
      for (let i = 0; i < patches.length; i += UPSERT_CHUNK_LIMIT) {
        const chunk = patches.slice(i, i + UPSERT_CHUNK_LIMIT);
        await client.post('/rows/upsert', { rows: chunk });
      }
      await refreshAll();
      return true;
    } catch (err) {
      client.toast(err instanceof Error ? err.message : '更新表格失败', 'error');
      return false;
    }
  };

  const handleDeleteRows = (payload: {
    clearAll?: boolean;
    succeededOnly?: boolean;
    rowIds?: string[];
  }): Promise<void> =>
    runGuarded(
      '',
      async () => {
        await client.post('/rows/delete', payload);
        if (payload.clearAll) {
          setSelectedRowIds(new Set());
          setRowsOffset(0);
          await refreshAll(0);
          return;
        }
        await refreshAll();
      },
      '清理表格行失败',
    );

  const settingsView = settings as NotebookLmSettingsView;
  const translateProvider: TranslateProviderMode =
    settingsView.translateProvider === 'google' ? 'google' : 'notebooklm';

  const runWithTargets = async (overrideRowIds?: string[]): Promise<void> => {
    await flushDraftRef.current?.();
    if (runningWorkspace.active && runningWorkspace.paused && !overrideRowIds) {
      await client.post('/rows/resume');
      await refreshAll();
      return;
    }
    if (checkedNotebooks.length === 0) {
      client.toast('请先在上方开启 NotebookLM 并勾选至少一个已就绪的笔记本实例', 'warn');
      return;
    }
    await runGuarded(
      'run',
      async () => {
        await client.post('/rows/run', {
          ...(overrideRowIds ? { rowIds: overrideRowIds } : {}),
          notebookTargets: checkedNotebooks.map((n) => ({
            profileId: n.profileId,
            notebookId: n.notebookId,
            ...(n.tabId > 0 ? { tabId: n.tabId } : {}),
          })),
          enabledColabProfileIds: effectiveEnabledColabIds,
          enableLocalYtDlp: settings.enableLocalYtDlp,
          enableTranslation: settings.enableTranslation,
          translateProvider,
          targetLang: settings.targetLang,
          autoDeleteSource: settings.autoDeleteSource,
          autoRegisterSheet: settings.autoRegisterSheet,
          databaseUrl: sheetUrlDraft.trim() || settings.sheetUrl,
          sheetTab: settings.sheetTab,
          idHeader: settings.idHeader,
          lookupHeader: settings.lookupHeader,
          transcriptHeader: settings.transcriptHeader,
          translationHeader: settings.translationHeader,
          translationBatchSize: settings.translationBatchSize,
        });
        await refreshAll();
      },
      '启动转录任务失败',
    );
  };

  const handlePauseOrResume = (): Promise<void> =>
    runGuarded(
      '',
      async () => {
        await client.post(runningWorkspace.paused ? '/rows/resume' : '/rows/pause');
        await loadRuntimeOnly();
      },
      '切换暂停状态失败',
    );

  const handleStopRun = (): Promise<void> =>
    runGuarded(
      '',
      async () => {
        await client.post('/rows/stop');
        await refreshAll();
      },
      '停止任务失败',
    );

  const handleCopyResults = async (): Promise<void> => {
    let target =
      selectedRowIds.size > 0
        ? workspaceRows.filter((r) => selectedRowIds.has(r.rowId))
        : workspaceRows;
    if (selectedRowIds.size === 0 && totalRowsCount > workspaceRows.length) {
      try {
        const fullPage = await client.get<RowsPagePayload>('/rows?offset=0&limit=500');
        if (fullPage.rows.length > 0) {
          target = fullPage.rows;
        }
      } catch {
        // Fallback to current page rows
      }
    }
    if (target.length === 0) {
      client.toast('表格暂无可复制的记录', 'warn');
      return;
    }
    const tsv = serializeMatrixToTsv(
      target.map((r) => [r.displayId, r.url, r.transcript, r.translation]),
    );
    try {
      const copied = client.copyText ? await client.copyText(tsv) : false;
      if (!copied) {
        await navigator.clipboard.writeText(tsv);
      }
      client.toast(`已复制 ${target.length} 条记录 (TSV)`, 'success');
    } catch {
      client.toast('剪贴板写入失败，请手动全选复制', 'error');
    }
  };

  const handleRegisterSheets = async (): Promise<void> => {
    const dbUrl = sheetUrlDraft.trim() || settings.sheetUrl.trim();
    if (!dbUrl) {
      setSheetDrawerOpen(true);
      client.toast('请先填写 Google Sheets 表格链接', 'warn');
      return;
    }
    await runGuarded(
      'register',
      async () => {
        const res = await client.post<{
          ok: boolean;
          sheetTitle: string;
          updatedCount: number;
          appendedCount: number;
          resolvedColumns?: {
            idCol: string | null;
            transcriptCol: string | null;
            translationCol: string | null;
          };
        }>('/rows/register-sheets', {
          databaseUrl: dbUrl,
          sheetTab: settings.sheetTab,
          idHeader: settings.idHeader,
          lookupHeader: settings.lookupHeader,
          transcriptHeader: settings.transcriptHeader,
          translationHeader: settings.translationHeader,
          ...(selectedRowIds.size > 0 ? { rowIds: [...selectedRowIds] } : {}),
        });
        const colNote = res.resolvedColumns
          ? `（索引 ${res.resolvedColumns.idCol ?? '-'} → 回填 ${[res.resolvedColumns.transcriptCol, res.resolvedColumns.translationCol].filter(Boolean).join('/') || '-'}）`
          : '';
        client.toast(
          `已登记到「${res.sheetTitle}」${colNote}：更新 ${res.updatedCount} 条，追加 ${res.appendedCount} 条`,
          'success',
        );
        await refreshAll();
      },
      '登记表格失败',
    );
  };

  const handleExtractExisting = async (): Promise<void> => {
    const target = defaultNotebook;
    if (!target) {
      client.toast('请先勾选至少一个已就绪的笔记本实例', 'warn');
      return;
    }
    await runGuarded(
      'extract',
      async () => {
        const res = await client.post<{ ok: boolean; count: number; totalFound: number }>(
          '/notebooks/extract-sources',
          { profileId: target.profileId, notebookId: target.notebookId },
        );
        client.toast(
          `已从「${target.tabTitle}」提取 ${res.totalFound} 条来源（新增入表 ${res.count} 条）`,
          'success',
        );
        await refreshAll();
      },
      '提取现有来源失败',
    );
  };

  const handleDeleteNotebookSources = async (
    targetOverride?: DiscoveredNotebookCarrier,
  ): Promise<void> => {
    const target = targetOverride ?? defaultNotebook;
    if (!target) {
      client.toast('请先勾选至少一个已就绪的笔记本实例', 'warn');
      return;
    }
    if (targetOverride) {
      setBusyDeleteKey(targetOverride.key);
    } else {
      setBusyAction('delete-sources');
    }
    try {
      const sourceIds = workspaceRows
        .filter((r) => r.notebookId === target.notebookId && r.sourceId)
        .map((r) => r.sourceId);
      const res = await client.post<{ ok: boolean; deleted: number }>('/notebooks/delete-sources', {
        profileId: target.profileId,
        notebookId: target.notebookId,
        ...(!targetOverride && sourceIds.length > 0 ? { sourceIds } : {}),
      });
      client.toast(`已从「${target.tabTitle}」移除 ${res.deleted} 条来源`, 'success');
      await refreshAll();
    } catch (err) {
      client.toast(err instanceof Error ? err.message : '移除来源失败', 'error');
    } finally {
      if (targetOverride) {
        setBusyDeleteKey('');
      } else {
        setBusyAction('');
      }
    }
  };

  return (
    <div className="nlm-shell" data-testid="nlm-workspace-root">
      <div className="nlm-top-dock">
        {matrixNode}

        <section className="nlm-carrier-strip" data-testid="nlm-notebook-carriers">
          <div className="nlm-carriers-flow">
            <span className="nlm-strip-label">
              笔记本
              <span className="nlm-mono nlm-strip-count">
                {checkedNotebooks.length}/{openedNotebooks.length}
              </span>
            </span>

            {openedNotebooks.length === 0 ? (
              <span className="nlm-carriers-empty">
                暂无已打开笔记本 — 请在上方勾选在线浏览器的 NotebookLM 自动准备
              </span>
            ) : (
              openedNotebooks.map((nb) => {
                const isPreparing =
                  nb.status === 'preparing' || preparingCarrierIds.has(nb.profileId);
                const isReady = nb.status === 'ready' && Boolean(nb.notebookId) && !isPreparing;
                const checked = isReady && effectiveNotebookKeys.has(nb.key);
                const isDefault = defaultNotebook?.key === nb.key;
                const needsAttention =
                  nb.status === 'login_required' ||
                  nb.status === 'verification_required' ||
                  nb.status === 'error';
                const maxSrc = nb.maxSources ?? settings.maxSourcesPerNotebook;
                const sourceText =
                  nb.sourceCount !== undefined ? `${nb.sourceCount}/${maxSrc}` : `-/${maxSrc}`;
                const isDeletingThis = busyDeleteKey === nb.key;
                const dotClass = isPreparing
                  ? 'is-preparing'
                  : needsAttention
                    ? 'is-err'
                    : nb.online && isReady
                      ? 'is-online'
                      : '';
                const pillTitle =
                  nb.lastError || nb.notebookUrl || `${nb.tabTitle} (${nb.displayName})`;

                return (
                  <div
                    key={nb.key}
                    className={`nlm-nb-pill ${checked ? 'is-checked' : ''} ${isDefault ? 'is-default' : ''} ${needsAttention ? 'is-error' : ''}`}
                    title={pillTitle}
                  >
                    <label className="nlm-nb-pill-main">
                      <input
                        type="checkbox"
                        className="nlm-checkbox"
                        disabled={!nb.online || isPreparing}
                        checked={checked}
                        onChange={(e) => handleToggleNotebookCarrier(nb, e.target.checked)}
                      />
                      <span className={`nlm-dot ${dotClass}`} />
                      <span className="nlm-nb-pill-title">{nb.tabTitle}</span>
                      <span className="nlm-nb-pill-browser">{nb.displayName}</span>
                      <span className="nlm-nb-pill-quota nlm-mono">{sourceText}</span>
                      {isDefault ? <span className="nlm-tag-default">默认</span> : null}
                      {isPreparing ? (
                        <span className="nlm-tag-warn">准备中</span>
                      ) : needsAttention ? (
                        <span className="nlm-tag-err">
                          {nb.status === 'login_required'
                            ? '需登录'
                            : nb.status === 'verification_required'
                              ? '需验证'
                              : '异常'}
                        </span>
                      ) : null}
                    </label>
                    <div className="nlm-nb-pill-ops">
                      {isReady && !isDefault ? (
                        <button
                          type="button"
                          className="nlm-mini-op"
                          onClick={() => handleSetDefaultNotebook(nb)}
                        >
                          设为默认
                        </button>
                      ) : null}
                      {isReady ? (
                        <button
                          type="button"
                          className="nlm-mini-op is-danger"
                          disabled={isDeletingThis || runningWorkspace.active}
                          onClick={() => void handleDeleteNotebookSources(nb)}
                        >
                          {isDeletingThis ? '清理中' : '清理来源'}
                        </button>
                      ) : null}
                      {needsAttention ? (
                        <button
                          type="button"
                          className="nlm-mini-op"
                          disabled={!nb.online || isPreparing}
                          onClick={() => void handleEnsureCarrierReady(nb)}
                        >
                          重检
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="nlm-carriers-meta">
            <label className="nlm-local-pill" data-testid="nlm-backend-local-row">
              <input
                type="checkbox"
                className="nlm-checkbox"
                checked={settings.enableLocalYtDlp}
                onChange={(e) => void patchSettings({ enableLocalYtDlp: e.target.checked })}
              />
              <span>本地 yt-dlp</span>
              <span
                className={`nlm-status-chip ${state.localToolchain.ytDlpAvailable ? 'is-ok' : 'is-warn'}`}
              >
                {state.localToolchain.ytDlpAvailable ? '就绪' : '仅Drive'}
              </span>
            </label>
            {readyNotebooks.length > 0 ? (
              <button
                type="button"
                className="nlm-btn nlm-btn-xs"
                onClick={() =>
                  handleToggleAllNotebooks(checkedNotebooks.length < readyNotebooks.length)
                }
              >
                {checkedNotebooks.length === readyNotebooks.length ? '全不选' : '全选'}
              </button>
            ) : null}
            <button type="button" className="nlm-btn nlm-btn-xs" onClick={() => void refreshAll()}>
              刷新
            </button>
          </div>
        </section>

        <ControlSummaryStrip
          settings={settings}
          sheetsStatus={state.sheetsStatus}
          sheetUrlDraft={sheetUrlDraft}
          readyColabCount={readyColabCount}
          readyGoogleTranslateCount={matrixGoogleTranslateReadyCount}
          busyAction={busyAction}
          sheetDrawerOpen={sheetDrawerOpen}
          toolsDrawerOpen={toolsDrawerOpen}
          onToggleSheetDrawer={() => setSheetDrawerOpen((v) => !v)}
          onToggleToolsDrawer={() => setToolsDrawerOpen((v) => !v)}
          onChangeSheetUrlDraft={(next) => {
            setSheetUrlDraft(next);
            setSheetDraftDirty(true);
          }}
          onCommitSheetUrl={(clean) => {
            setSheetDraftDirty(false);
            if (clean !== settings.sheetUrl) {
              void patchSettings({ sheetUrl: clean });
            }
          }}
          onPatchSettings={(patch) => patchSettings(patch)}
          onInspectSheet={(databaseUrl, sheetTab) =>
            client.post('/sheets/inspect', { databaseUrl, sheetTab })
          }
          onExtractExisting={() => void handleExtractExisting()}
          onDeleteNotebookSources={() => void handleDeleteNotebookSources()}
          onToast={(msg, tone) => client.toast(msg, tone)}
        />
      </div>

      <section className="nlm-main-stage">
        {runningWorkspace.active && runningWorkspace.pipeline ? (
          <PipelineMetricsBar
            pipeline={runningWorkspace.pipeline}
            paused={runningWorkspace.paused}
          />
        ) : null}

        <RecordGrid
          rows={workspaceRows}
          selectedIds={selectedRowIds}
          rowNumberOffset={rowsState.offset}
          isRunning={runningWorkspace.active}
          flushDraftRef={flushDraftRef}
          onToggleSelect={(rowId, checked) => {
            setSelectedRowIds((prev) => {
              const next = new Set(prev);
              if (checked) next.add(rowId);
              else next.delete(rowId);
              return next;
            });
          }}
          onToggleSelectAll={(checked) => {
            setSelectedRowIds(checked ? new Set(workspaceRows.map((r) => r.rowId)) : new Set());
          }}
          onUpsertRows={(patches) => handleUpsertRows(patches)}
          onDeleteRows={(rowIds) => handleDeleteRows({ rowIds })}
          onCopyText={(text) => client.copyText(text)}
          onToast={(msg, tone) => client.toast(msg, tone)}
          onOpenPreview={(title, content) => setPreviewModal({ title, content })}
        />

        {totalRowsCount > PAGE_LIMIT ? (
          <div className="nlm-pagination-bar" data-testid="nlm-pagination-bar">
            <span className="nlm-mono">
              第 {currentPage} / {totalPages} 页 · 本页 {workspaceRows.length} 条（共{' '}
              {totalRowsCount} 条）
            </span>
            <div className="nlm-pagination-actions">
              <button
                type="button"
                className="nlm-btn nlm-btn-xs"
                disabled={rowsState.offset <= 0}
                onClick={() => handlePageChange(rowsState.offset - PAGE_LIMIT)}
              >
                上一页
              </button>
              <button
                type="button"
                className="nlm-btn nlm-btn-xs"
                disabled={rowsState.offset + PAGE_LIMIT >= totalRowsCount}
                onClick={() => handlePageChange(rowsState.offset + PAGE_LIMIT)}
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <footer className="nlm-bottom-dock">
        {logsOpen ? <LogDrawer logs={logs} onClose={() => setLogsOpen(false)} /> : null}

        <div className="nlm-bottom-bar">
          <div className="nlm-bottom-stats">
            <span className="nlm-stat-summary nlm-mono">
              共 {totalRowsCount} 条 · 成功 <span className="is-ok">{successCount}</span> · 失败{' '}
              <span className={failedCount > 0 ? 'is-err' : ''}>{failedCount}</span>
              {selectedRowIds.size > 0 ? ` · 已选 ${selectedRowIds.size}` : ''}
            </span>
            <button
              type="button"
              className={`nlm-btn nlm-btn-xs ${logsOpen ? 'is-active' : ''}`}
              aria-expanded={logsOpen}
              onClick={() => setLogsOpen((v) => !v)}
            >
              <UiIcon kind="terminal" />
              <span className="nlm-mono">日志 ({logs.length})</span>
            </button>
          </div>

          <div className="nlm-bottom-actions">
            {(
              [
                [
                  '清空',
                  runningWorkspace.active || totalRowsCount === 0,
                  () => handleDeleteRows({ clearAll: true }),
                ],
                [
                  '删成功',
                  runningWorkspace.active || successCount === 0,
                  () => handleDeleteRows({ succeededOnly: true }),
                ],
                [
                  '重试选中',
                  runningWorkspace.active || selectedRowIds.size === 0,
                  () => runWithTargets([...selectedRowIds]),
                ],
              ] as const
            ).map(([label, disabled, onClick]) => (
              <button
                key={label}
                type="button"
                className="nlm-btn"
                disabled={disabled}
                onClick={() => void onClick()}
              >
                {label}
              </button>
            ))}

            <span className="nlm-v-divider" aria-hidden="true" />

            <button
              type="button"
              className="nlm-btn"
              disabled={totalRowsCount === 0}
              onClick={() => void handleCopyResults()}
            >
              复制 TSV
            </button>
            <button
              type="button"
              className="nlm-btn"
              disabled={busyAction === 'register'}
              onClick={() => void handleRegisterSheets()}
            >
              {busyAction === 'register' ? '登记中...' : '登记表格'}
            </button>

            <button
              type="button"
              className="nlm-btn nlm-btn-primary"
              disabled={
                busyAction === 'run' || (runningWorkspace.active && !runningWorkspace.paused)
              }
              onClick={() => void runWithTargets()}
            >
              <UiIcon kind="play" />
              <span>开始 / 继续</span>
            </button>

            {runningWorkspace.active ? (
              <>
                <button
                  type="button"
                  className="nlm-btn"
                  onClick={() => void handlePauseOrResume()}
                >
                  <UiIcon kind="pause" />
                  <span>{runningWorkspace.paused ? '恢复' : '暂停'}</span>
                </button>
                <button
                  type="button"
                  className="nlm-btn nlm-btn-danger"
                  onClick={() => void handleStopRun()}
                >
                  停止
                </button>
              </>
            ) : null}
          </div>
        </div>
      </footer>

      {previewModal ? (
        <RecordPreviewModal
          title={previewModal.title}
          content={previewModal.content}
          onClose={() => setPreviewModal(null)}
        />
      ) : null}
    </div>
  );
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
