import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import type {
  StudioJobRowRecord,
  StudioOnlineSummary,
  StudioRowStats,
  StudioRunningState,
} from '../server/types.js';

type StudioTabMode = 'organize' | 'classify';
type ThinkingLevel = 'Minimal' | 'Low' | 'Medium' | 'High';

interface StudioModelOption {
  id: string;
  label: string;
  paid: boolean;
}

interface SharedSettings {
  studioModelId: string;
  thinkingLevel: ThinkingLevel;
  delaySeconds: number;
  maxRetries: number;
  responseTimeoutSeconds: number;
  defaultProfileIds: string[];
}

interface StudioJobRecord {
  id: string;
  kind: StudioTabMode;
  status: string;
  sheetTitle: string;
  totalRows: number;
  currentRow: number;
  processedRows: number;
  skippedRows: number;
  failedRows: number;
  message: string;
  lastError: string | null;
  createdAtMs: number;
}

interface StudioLogRecord {
  id: number;
  jobId: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  createdAtMs: number;
}

interface SheetsStatus {
  authorized: boolean;
  authorizedEmail: string | null;
  lastError: string | null;
}

interface RuntimePayload {
  pluginId: string;
  version: string;
  settings: SharedSettings;
  models: StudioModelOption[];
  onlineSummary?: StudioOnlineSummary;
  accountEmails?: Record<string, string>;
  sheetsStatus: SheetsStatus;
  runningState?: StudioRunningState;
  rowStats?: StudioRowStats;
  jobs: StudioJobRecord[];
  logs: StudioLogRecord[];
}

interface RowsPagePayload {
  rows: StudioJobRowRecord[];
  total: number;
  offset: number;
  limit: number;
}

interface SubscribeEventsOptions {
  pluginId?: string;
  topics?: string[];
  debounceMs?: number;
}

interface WorkbenchClientApi {
  get(pluginId: string, subPath: string): Promise<unknown>;
  post(pluginId: string, subPath: string, body?: unknown): Promise<unknown>;
  toast(message: string): void;
  subscribeEvents(onEvent: (ev: unknown) => void, options?: SubscribeEventsOptions): () => void;
}

const PLUGIN_ID = 'ai-studio-workbench';
const PAGE_LIMIT = 100;

function getClient(): WorkbenchClientApi | null {
  const win = window as unknown as { WorkbenchPluginClient?: WorkbenchClientApi };
  return win.WorkbenchPluginClient ?? null;
}

function isRouteMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:404|not found|unknown route)/i.test(msg);
}

function statusPillClass(status: string): string {
  if (status === 'completed') return 'wb-pill wb-pill-ok';
  if (status === 'running' || status === 'queued') return 'wb-pill wb-pill-run';
  if (status === 'paused' || status === 'stopped') return 'wb-pill wb-pill-warn';
  return 'wb-pill wb-pill-err';
}

function statusLabel(status: string): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'stopped':
      return '已停止';
    case 'completed':
      return '已完成';
    case 'verification_required':
      return '需人工验证';
    case 'login_required':
      return '需登录 Google';
    case 'quota_exceeded':
      return '账号配额/限流';
    default:
      return '失败';
  }
}

function formatTimeHm(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function App(): React.ReactElement {
  const [runtime, setRuntime] = useState<RuntimePayload | null>(null);
  const [rowsState, setRowsState] = useState<RowsPagePayload>({
    rows: [],
    total: 0,
    offset: 0,
    limit: PAGE_LIMIT,
  });
  const [rowsOffset, setRowsOffset] = useState(0);
  const [serviceSnapshot, setServiceSnapshot] = useState<BrowserServiceMatrixSnapshot | null>(null);
  const [tab, setTab] = useState<StudioTabMode>('organize');
  const [showParamsDrawer, setShowParamsDrawer] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [selectedJobId, setSelectedJobId] = useState('');
  const [banner, setBanner] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Shared settings state
  const [modelId, setModelId] = useState('gemini-3.8-flash');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('Medium');
  const [delaySeconds, setDelaySeconds] = useState(1);
  const [maxRetries, setMaxRetries] = useState(3);
  const [responseTimeoutSeconds, setResponseTimeoutSeconds] = useState(120);
  const [settingsInitialized, setSettingsInitialized] = useState(false);

  // Organizer config
  const [orgSheetUrl, setOrgSheetUrl] = useState('');
  const [orgStartRow, setOrgStartRow] = useState(2);
  const [orgEndRow, setOrgEndRow] = useState(0);
  const [orgSkipDone, setOrgSkipDone] = useState(true);
  const [orgAiBatchSize, setOrgAiBatchSize] = useState(15);
  const [orgMaxChars, setOrgMaxChars] = useState(40_000);
  const [orgWriteBatchSize, setOrgWriteBatchSize] = useState(10);

  // Classifier config
  const [clsContentUrl, setClsContentUrl] = useState('');
  const [clsCategoryUrl, setClsCategoryUrl] = useState('');
  const [clsStartRow, setClsStartRow] = useState(3);
  const [clsEndRow, setClsEndRow] = useState(0);
  const [clsSourceCol, setClsSourceCol] = useState('T');
  const [clsTargetCol, setClsTargetCol] = useState('U');
  const [clsAiBatchSize, setClsAiBatchSize] = useState(20);
  const [clsMaxChars, setClsMaxChars] = useState(12_000);
  const [clsWriteBatchSize, setClsWriteBatchSize] = useState(50);

  const [dryRunResult, setDryRunResult] = useState('');

  const selectedJobIdRef = useRef(selectedJobId);
  selectedJobIdRef.current = selectedJobId;
  const rowsOffsetRef = useRef(rowsOffset);
  rowsOffsetRef.current = rowsOffset;
  const settingsInitRef = useRef(settingsInitialized);
  settingsInitRef.current = settingsInitialized;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const refreshingRuntimeRef = useRef(false);
  const refreshingRowsRef = useRef(false);

  const applyRuntimePayload = useCallback((next: RuntimePayload) => {
    setRuntime(next);
    if (!settingsInitRef.current && next.settings) {
      const freeModels = (next.models ?? []).filter((m) => !m.paid);
      const savedId = next.settings.studioModelId;
      const effectiveModelId =
        freeModels.length > 0 && !freeModels.some((m) => m.id === savedId)
          ? (freeModels[0]?.id ?? savedId)
          : savedId;
      setModelId(effectiveModelId);
      setThinkingLevel(next.settings.thinkingLevel);
      setDelaySeconds(next.settings.delaySeconds);
      setMaxRetries(next.settings.maxRetries);
      setResponseTimeoutSeconds(next.settings.responseTimeoutSeconds);
      setSettingsInitialized(true);
    }
    setSelectedJobId((prev) => {
      if (prev && next.jobs.some((j) => j.id === prev)) return prev;
      return next.jobs[0]?.id ?? '';
    });
  }, []);

  const loadRuntimeOnly = useCallback(
    async (jobOverride?: string) => {
      if (refreshingRuntimeRef.current) return;
      const client = getClient();
      if (!client) return;
      refreshingRuntimeRef.current = true;
      try {
        const targetId = jobOverride !== undefined ? jobOverride : selectedJobIdRef.current;
        const qs = targetId ? `?jobId=${encodeURIComponent(targetId)}` : '';
        try {
          const next = (await client.get(PLUGIN_ID, `/runtime${qs}`)) as RuntimePayload;
          applyRuntimePayload(next);
        } catch (err) {
          if (isRouteMissingError(err)) {
            const legacy = (await client.get(PLUGIN_ID, `/state${qs}`)) as RuntimePayload;
            applyRuntimePayload(legacy);
          } else {
            throw err;
          }
        }
      } catch (err) {
        setBanner({
          kind: 'err',
          text: err instanceof Error ? err.message : '读取 AI Studio 工作台状态失败',
        });
      } finally {
        refreshingRuntimeRef.current = false;
      }
    },
    [applyRuntimePayload],
  );

  const loadRowsPage = useCallback(async (targetOffset: number, jobOverride?: string) => {
    if (refreshingRowsRef.current) return;
    const client = getClient();
    if (!client) return;
    refreshingRowsRef.current = true;
    try {
      const targetJob = jobOverride !== undefined ? jobOverride : selectedJobIdRef.current;
      const jobQs = targetJob ? `&jobId=${encodeURIComponent(targetJob)}` : '';
      const page = (await client.get(
        PLUGIN_ID,
        `/rows?offset=${targetOffset}&limit=${PAGE_LIMIT}${jobQs}`,
      )) as RowsPagePayload;
      if (page.total > 0 && targetOffset >= page.total) {
        const lastOffset = Math.max(0, Math.floor((page.total - 1) / PAGE_LIMIT) * PAGE_LIMIT);
        if (lastOffset !== targetOffset) {
          setRowsOffset(lastOffset);
          const clamped = (await client.get(
            PLUGIN_ID,
            `/rows?offset=${lastOffset}&limit=${PAGE_LIMIT}${jobQs}`,
          )) as RowsPagePayload;
          setRowsState(clamped);
          return;
        }
      }
      setRowsState(page);
    } catch (err) {
      if (!isRouteMissingError(err)) {
        // Ignore transient poll errors; next SSE/interval retries
      }
    } finally {
      refreshingRowsRef.current = false;
    }
  }, []);

  const refreshAll = useCallback(
    async (overrideOffset?: number, jobOverride?: string) => {
      const targetOffset = overrideOffset ?? rowsOffsetRef.current;
      await Promise.all([loadRuntimeOnly(jobOverride), loadRowsPage(targetOffset, jobOverride)]);
    },
    [loadRowsPage, loadRuntimeOnly],
  );

  useEffect(() => {
    void refreshAll(rowsOffsetRef.current);
    const client = getClient();
    if (!client) return;
    const unsubEvents = client.subscribeEvents(
      () => {
        void refreshAll(rowsOffsetRef.current);
      },
      { pluginId: PLUGIN_ID, topics: ['plugins', 'profiles'], debounceMs: 250 },
    );
    const pollTimer = window.setInterval(() => {
      void loadRuntimeOnly();
      if (runtimeRef.current?.runningState?.active) {
        void loadRowsPage(rowsOffsetRef.current);
      }
    }, 4000);
    return () => {
      unsubEvents();
      window.clearInterval(pollTimer);
    };
  }, [loadRowsPage, loadRuntimeOnly, refreshAll]);

  const readyServiceBrowsers = useMemo(() => {
    if (!serviceSnapshot) return [];
    return serviceSnapshot.browsers.filter(
      (b) =>
        b.online && b.services['ai-studio']?.enabled && b.services['ai-studio']?.status === 'ready',
    );
  }, [serviceSnapshot]);

  const readyProfileIds = useMemo(
    () => readyServiceBrowsers.map((b) => b.profileId),
    [readyServiceBrowsers],
  );

  const modelOptions = useMemo(() => {
    const list = (runtime?.models ?? []).filter((m) => !m.paid);
    if (modelId && !list.some((m) => m.id === modelId)) {
      return [{ id: modelId, label: modelId, paid: false }, ...list];
    }
    return list;
  }, [runtime?.models, modelId]);

  const handleSaveSettings = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    try {
      await client.post(PLUGIN_ID, '/settings', {
        studioModelId: modelId.trim() || 'gemini-3.8-flash',
        thinkingLevel,
        delaySeconds: Number(delaySeconds) || 0,
        maxRetries: Math.max(1, Number(maxRetries) || 3),
        responseTimeoutSeconds: Math.max(15, Number(responseTimeoutSeconds) || 120),
        defaultProfileIds: readyProfileIds,
      });
      client.toast('AI Studio 配置已保存');
      setBanner({ kind: 'ok', text: '共享运行参数已热更新保存（长任务下一批自动生效）' });
      await refreshAll();
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '保存设置失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleDiscoverModels = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      const resp = (await client.post(PLUGIN_ID, '/models/discover', {
        ...(readyProfileIds[0] ? { profileId: readyProfileIds[0] } : {}),
      })) as { models?: StudioModelOption[]; currentModelId?: string };
      client.toast(`已同步 ${resp.models?.length ?? 0} 个 Gemini 模型`);
      setBanner({
        kind: 'ok',
        text: `已扫描并缓存 ${resp.models?.length ?? 0} 个 AI Studio 模型（页面当前模型：${resp.currentModelId || '默认'}）`,
      });
      await refreshAll();
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '扫描模型列表失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleDryRunTest = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      const resp = await client.post(PLUGIN_ID, '/test-prompt', {
        mode: tab,
        ...(readyProfileIds[0] ? { profileId: readyProfileIds[0] } : {}),
        studioModelId: modelId,
        thinkingLevel,
      });
      setDryRunResult(JSON.stringify(resp, null, 2));
      setBanner({ kind: 'ok', text: 'AI Studio 单批干跑测试成功（未修改任何 Google 表格）' });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '单批测试失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleStartOrganize = async () => {
    const client = getClient();
    if (!client) return;
    if (!orgSheetUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先填写文案整理 Google 表格链接（含 gid）' });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const resp = (await client.post(PLUGIN_ID, '/jobs/organize', {
        spreadsheetUrl: orgSheetUrl.trim(),
        startRow: Number(orgStartRow) || 2,
        endRow: Number(orgEndRow) || 0,
        skipDoneRows: orgSkipDone,
        aiBatchSize: Number(orgAiBatchSize) || 15,
        maxBatchCharacters: Number(orgMaxChars) || 40_000,
        batchWriteSize: Number(orgWriteBatchSize) || 10,
        profileIds: readyProfileIds,
        studioModelId: modelId,
        thinkingLevel,
        delaySeconds: Number(delaySeconds) || 0,
      })) as { job?: StudioJobRecord };
      if (resp.job?.id) setSelectedJobId(resp.job.id);
      client.toast('文案整理任务已启动');
      setBanner({ kind: 'ok', text: `已创建文案整理任务 ${resp.job?.id ?? ''}` });
      setRowsOffset(0);
      await refreshAll(0, resp.job?.id);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '启动文案整理失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleStartClassify = async () => {
    const client = getClient();
    if (!client) return;
    if (!clsContentUrl.trim() || !clsCategoryUrl.trim()) {
      setBanner({ kind: 'warn', text: '请填写待分类内容表与分类目录表 Google 表格链接' });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const resp = (await client.post(PLUGIN_ID, '/jobs/classify', {
        contentSpreadsheetUrl: clsContentUrl.trim(),
        categorySpreadsheetUrl: clsCategoryUrl.trim(),
        startRow: Number(clsStartRow) || 3,
        endRow: Number(clsEndRow) || 0,
        sourceColumn: clsSourceCol.trim() || 'T',
        targetColumn: clsTargetCol.trim() || 'U',
        aiBatchSize: Number(clsAiBatchSize) || 20,
        maxBatchCharacters: Number(clsMaxChars) || 12_000,
        batchWriteSize: Number(clsWriteBatchSize) || 50,
        profileIds: readyProfileIds,
        studioModelId: modelId,
        thinkingLevel,
        delaySeconds: Number(delaySeconds) || 0,
      })) as { job?: StudioJobRecord };
      if (resp.job?.id) setSelectedJobId(resp.job.id);
      client.toast('AI 分类任务已启动');
      setBanner({ kind: 'ok', text: `已创建 AI 分类任务 ${resp.job?.id ?? ''}` });
      setRowsOffset(0);
      await refreshAll(0, resp.job?.id);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '启动 AI 分类失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleJobAction = async (action: 'pause' | 'resume' | 'stop' | 'delete', jobId: string) => {
    const client = getClient();
    if (!client) return;
    try {
      await client.post(PLUGIN_ID, `/jobs/${action}`, { jobId });
      await refreshAll(
        action === 'delete' ? 0 : rowsOffsetRef.current,
        action === 'delete' ? '' : jobId,
      );
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '操作任务失败' });
    }
  };

  const handlePageChange = (nextOffset: number) => {
    const safeOffset = Math.max(0, nextOffset);
    setRowsOffset(safeOffset);
    void loadRowsPage(safeOffset);
  };

  const jobs = runtime?.jobs ?? [];
  const logs = runtime?.logs ?? [];
  const rowStats = runtime?.rowStats;
  const totalPages = Math.max(1, Math.ceil(rowsState.total / PAGE_LIMIT));
  const currentPage = Math.floor(rowsState.offset / PAGE_LIMIT) + 1;

  return (
    <div className="ais-shell" data-testid="ais-workspace-root">
      <div className="ais-top-dock">
        <BrowserServiceMatrix
          pluginId={PLUGIN_ID}
          services={['ai-studio']}
          onSnapshotChange={setServiceSnapshot}
        />

        <div className="ais-control-strip">
          <div className="ais-mode-tabs" role="tablist" aria-label="工作模式切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'organize'}
              className={`ais-mode-tab ${tab === 'organize' ? 'is-active' : ''}`}
              onClick={() => setTab('organize')}
            >
              文案整理流水线（content / content_zh）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'classify'}
              className={`ais-mode-tab ${tab === 'classify' ? 'is-active' : ''}`}
              onClick={() => setTab('classify')}
            >
              封闭目录 AI 分类流水线
            </button>
          </div>

          <div className="ais-strip-controls">
            <label className="ais-inline-field" aria-label="Gemini 模型">
              <span className="ais-inline-label">模型</span>
              <select
                className="ais-mini-select"
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
              >
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
              </select>
            </label>

            <label className="ais-inline-field" aria-label="Thinking Level">
              <span className="ais-inline-label">思考</span>
              <select
                className="ais-mini-select"
                value={thinkingLevel}
                onChange={(e) => setThinkingLevel(e.target.value as ThinkingLevel)}
              >
                {(['Minimal', 'Low', 'Medium', 'High'] as const).map((lv) => (
                  <option key={lv} value={lv}>
                    {lv}
                  </option>
                ))}
              </select>
            </label>

            <span
              className={
                runtime?.sheetsStatus?.authorized ? 'wb-pill wb-pill-ok' : 'wb-pill wb-pill-warn'
              }
            >
              {runtime?.sheetsStatus?.authorized
                ? `Sheets: ${runtime.sheetsStatus.authorizedEmail ?? '就绪'}`
                : 'Sheets 未授权'}
            </span>

            <button
              type="button"
              className={`wb-btn ais-btn-xs ${showParamsDrawer ? 'is-active' : ''}`}
              aria-expanded={showParamsDrawer}
              onClick={() => setShowParamsDrawer((v) => !v)}
            >
              {showParamsDrawer ? '收起参数 ▲' : '参数与调试 ▼'}
            </button>
          </div>
        </div>

        {showParamsDrawer ? (
          <section className="ais-settings-drawer" aria-label="AI Studio 共享模型设置">
            <div className="ais-drawer-grid">
              <div className="ais-field">
                <div className="ais-label">批次间隔（秒）</div>
                <input
                  type="number"
                  min={0}
                  max={120}
                  className="wb-input ais-mono"
                  value={delaySeconds}
                  onChange={(e) => setDelaySeconds(Number(e.target.value || 0))}
                />
              </div>
              <div className="ais-field">
                <div className="ais-label">重试次数</div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  className="wb-input ais-mono"
                  value={maxRetries}
                  onChange={(e) => setMaxRetries(Number(e.target.value || 3))}
                />
              </div>
              <div className="ais-field">
                <div className="ais-label">响应超时（秒）</div>
                <input
                  type="number"
                  min={15}
                  max={600}
                  className="wb-input ais-mono"
                  value={responseTimeoutSeconds}
                  onChange={(e) => setResponseTimeoutSeconds(Number(e.target.value || 120))}
                />
              </div>
            </div>
            <div className="ais-drawer-actions">
              <button
                type="button"
                className="wb-btn ais-btn-xs"
                disabled={busy}
                onClick={() => void handleSaveSettings()}
              >
                保存默认参数
              </button>
              <button
                type="button"
                className="wb-btn ais-btn-xs"
                disabled={busy}
                onClick={() => void handleDryRunTest()}
              >
                干跑实测
              </button>
              <button
                type="button"
                className="wb-btn ais-btn-xs"
                disabled={busy}
                onClick={() => void handleDiscoverModels()}
              >
                扫描可用模型
              </button>
              <button
                type="button"
                className="wb-btn ais-btn-xs"
                disabled={busy}
                onClick={() => void refreshAll()}
              >
                刷新状态
              </button>
            </div>
          </section>
        ) : null}
      </div>

      {banner && (
        <div
          className={`ais-banner ${
            banner.kind === 'ok'
              ? 'ais-banner-ok'
              : banner.kind === 'warn'
                ? 'ais-banner-warn'
                : 'ais-banner-err'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" className="wb-btn ais-btn-xs" onClick={() => setBanner(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="ais-grid">
        <div className="ais-card">
          {tab === 'organize' ? (
            <>
              <div className="ais-card-head">
                <h2 className="ais-card-title">文案整理任务配置</h2>
                <span className="wb-pill">优先级：音轨 &gt; OCR &gt; 贴文</span>
              </div>

              <div className="ais-field">
                <div className="ais-label">Google 表格链接（含工作表 #gid=）</div>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                  value={orgSheetUrl}
                  onChange={(e) => setOrgSheetUrl(e.target.value)}
                />
              </div>

              <div className="ais-row-2">
                <div className="ais-field">
                  <div className="ais-label">开始行（第1行为表头）</div>
                  <input
                    type="number"
                    min={1}
                    className="wb-input ais-mono"
                    value={orgStartRow}
                    onChange={(e) => setOrgStartRow(Number(e.target.value || 2))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">结束行（0 表示到表尾）</div>
                  <input
                    type="number"
                    min={0}
                    className="wb-input ais-mono"
                    value={orgEndRow}
                    onChange={(e) => setOrgEndRow(Number(e.target.value || 0))}
                  />
                </div>
              </div>

              <div className="ais-row-3">
                <div className="ais-field">
                  <div className="ais-label">AI 每批行数</div>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    className="wb-input ais-mono"
                    value={orgAiBatchSize}
                    onChange={(e) => setOrgAiBatchSize(Number(e.target.value || 15))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">单批最大字符</div>
                  <input
                    type="number"
                    min={500}
                    className="wb-input ais-mono"
                    value={orgMaxChars}
                    onChange={(e) => setOrgMaxChars(Number(e.target.value || 40000))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">批量写回行数</div>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="wb-input ais-mono"
                    value={orgWriteBatchSize}
                    onChange={(e) => setOrgWriteBatchSize(Number(e.target.value || 10))}
                  />
                </div>
              </div>

              <label className="ais-check-row">
                <div>
                  <strong>跳过已有整理结果行</strong>
                  <span>已填写 content / content_zh 的行自动跳过（失败提示行会自动重试）</span>
                </div>
                <input
                  type="checkbox"
                  className="ais-check-accent"
                  checked={orgSkipDone}
                  onChange={(e) => setOrgSkipDone(e.target.checked)}
                />
              </label>
            </>
          ) : (
            <>
              <div className="ais-card-head">
                <h2 className="ais-card-title">封闭目录 AI 分类配置</h2>
                <span className="wb-pill">严格逐字匹配 A 列目录</span>
              </div>

              <div className="ais-field">
                <div className="ais-label">待分类内容表 Google 表格链接</div>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                  value={clsContentUrl}
                  onChange={(e) => setClsContentUrl(e.target.value)}
                />
              </div>

              <div className="ais-field">
                <div className="ais-label">
                  分类目录与示例表 Google 表格链接（A目录 / B示例 / C归类）
                </div>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=..."
                  value={clsCategoryUrl}
                  onChange={(e) => setClsCategoryUrl(e.target.value)}
                />
              </div>

              <div className="ais-row-2">
                <div className="ais-field">
                  <div className="ais-label">来源文案列（如 T）</div>
                  <input
                    type="text"
                    className="wb-input ais-mono"
                    value={clsSourceCol}
                    onChange={(e) => setClsSourceCol(e.target.value.toUpperCase())}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">写回分类列（如 U）</div>
                  <input
                    type="text"
                    className="wb-input ais-mono"
                    value={clsTargetCol}
                    onChange={(e) => setClsTargetCol(e.target.value.toUpperCase())}
                  />
                </div>
              </div>

              <div className="ais-row-2">
                <div className="ais-field">
                  <div className="ais-label">开始行</div>
                  <input
                    type="number"
                    min={1}
                    className="wb-input ais-mono"
                    value={clsStartRow}
                    onChange={(e) => setClsStartRow(Number(e.target.value || 3))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">结束行（0 不限）</div>
                  <input
                    type="number"
                    min={0}
                    className="wb-input ais-mono"
                    value={clsEndRow}
                    onChange={(e) => setClsEndRow(Number(e.target.value || 0))}
                  />
                </div>
              </div>

              <div className="ais-row-3">
                <div className="ais-field">
                  <div className="ais-label">AI 每批行数</div>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    className="wb-input ais-mono"
                    value={clsAiBatchSize}
                    onChange={(e) => setClsAiBatchSize(Number(e.target.value || 20))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">单批最大字符</div>
                  <input
                    type="number"
                    min={500}
                    className="wb-input ais-mono"
                    value={clsMaxChars}
                    onChange={(e) => setClsMaxChars(Number(e.target.value || 12000))}
                  />
                </div>
                <div className="ais-field">
                  <div className="ais-label">批量写回行数</div>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="wb-input ais-mono"
                    value={clsWriteBatchSize}
                    onChange={(e) => setClsWriteBatchSize(Number(e.target.value || 50))}
                  />
                </div>
              </div>
            </>
          )}
        </div>

        <aside className="ais-right-col">
          <section className="ais-card-recessed">
            <div className="ais-card-head">
              <h2 className="ais-card-title">任务执行队列（{jobs.length}）</h2>
              <span className="ais-mono" style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                断点逐批写回
              </span>
            </div>

            {jobs.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                暂无运行记录，配置左侧表格链接后即可启动批量整理或分类。
              </div>
            ) : (
              <div className="ais-jobs-list">
                {jobs.map((job) => {
                  const pct =
                    job.totalRows > 0
                      ? Math.min(
                          100,
                          Math.round(
                            ((job.processedRows + job.skippedRows + job.failedRows) /
                              job.totalRows) *
                              100,
                          ),
                        )
                      : 0;
                  return (
                    <div
                      key={job.id}
                      className={`ais-job-item ${selectedJobId === job.id ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelectedJobId(job.id);
                        setRowsOffset(0);
                        void refreshAll(0, job.id);
                      }}
                    >
                      <div className="ais-card-head">
                        <strong style={{ fontSize: 12.5 }}>
                          {job.kind === 'organize' ? '文案整理' : 'AI 分类'}
                          {job.sheetTitle ? ` · ${job.sheetTitle}` : ''}
                        </strong>
                        <span className={statusPillClass(job.status)}>
                          {statusLabel(job.status)}
                        </span>
                      </div>

                      <div className="ais-progress-track">
                        <div className="ais-progress-fill" style={{ width: `${pct}%` }} />
                      </div>

                      <div className="ais-job-meta">
                        <span className="ais-mono">
                          已写 {job.processedRows} / 跳过 {job.skippedRows} / 失败 {job.failedRows}
                          {job.totalRows > 0 ? `（共 ${job.totalRows} 行）` : ''}
                        </span>
                        <span>{formatTimeHm(job.createdAtMs)}</span>
                      </div>

                      <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{job.message}</div>

                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {(job.status === 'running' || job.status === 'queued') && (
                          <>
                            <button
                              type="button"
                              className="wb-btn ais-btn-xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleJobAction('pause', job.id);
                              }}
                            >
                              暂停
                            </button>
                            <button
                              type="button"
                              className="wb-btn ais-btn-xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleJobAction('stop', job.id);
                              }}
                            >
                              停止
                            </button>
                          </>
                        )}
                        {(job.status === 'paused' ||
                          job.status === 'stopped' ||
                          job.status === 'failed' ||
                          job.status === 'quota_exceeded') && (
                          <button
                            type="button"
                            className="wb-btn ais-btn-xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleJobAction('resume', job.id);
                            }}
                          >
                            继续
                          </button>
                        )}
                        <button
                          type="button"
                          className="wb-btn ais-btn-xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleJobAction('delete', job.id);
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {rowsState.total > 0 && (
            <section className="ais-card-recessed">
              <div className="ais-card-head">
                <h2 className="ais-card-title">已处理行分页明细</h2>
                <span className="ais-mono" style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                  成功 {rowStats?.succeeded ?? 0} · 失败 {rowStats?.failed ?? 0} · 共{' '}
                  {rowsState.total} 行
                </span>
              </div>
              <div className="ais-rows-list">
                {rowsState.rows.map((r) => (
                  <div key={`${r.jobId}:${r.rowNumber}`} className="ais-row-item">
                    <div className="ais-card-head">
                      <span className="ais-mono" style={{ fontSize: 11.5 }}>
                        第 {r.rowNumber} 行 · {r.kind === 'organize' ? '整理' : '分类'}
                      </span>
                      <span
                        className={
                          r.status === 'done' ? 'wb-pill wb-pill-ok' : 'wb-pill wb-pill-err'
                        }
                      >
                        {r.status === 'done' ? '已写回' : '失败'}
                      </span>
                    </div>
                    <div className="ais-row-preview">
                      {r.status === 'done'
                        ? r.outputSecondary || r.outputPrimary || r.inputPreview
                        : r.errorMessage || r.inputPreview}
                    </div>
                  </div>
                ))}
              </div>
              <div className="ais-pagination">
                <button
                  type="button"
                  className="wb-btn ais-btn-xs"
                  disabled={rowsState.offset <= 0}
                  onClick={() => handlePageChange(rowsState.offset - PAGE_LIMIT)}
                >
                  上一页
                </button>
                <span className="ais-mono" style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                  第 {currentPage} / {totalPages} 页
                </span>
                <button
                  type="button"
                  className="wb-btn ais-btn-xs"
                  disabled={rowsState.offset + PAGE_LIMIT >= rowsState.total}
                  onClick={() => handlePageChange(rowsState.offset + PAGE_LIMIT)}
                >
                  下一页
                </button>
              </div>
            </section>
          )}

          {dryRunResult && (
            <section className="ais-card-recessed">
              <div className="ais-card-head">
                <h2 className="ais-card-title">干跑测试输出（只读预览）</h2>
                <button
                  type="button"
                  className="wb-btn ais-btn-xs"
                  onClick={() => setDryRunResult('')}
                >
                  清空
                </button>
              </div>
              <pre className="ais-dryrun-pre">{dryRunResult}</pre>
            </section>
          )}
        </aside>
      </div>

      <footer className="ais-bottom-dock">
        {showLogs ? (
          <div className="ais-log-drawer">
            <div className="ais-card-head">
              <span className="ais-card-title ais-mono">最近执行日志 ({logs.length})</span>
              <button
                type="button"
                className="wb-btn ais-btn-xs"
                onClick={() => setShowLogs(false)}
              >
                收起
              </button>
            </div>
            <div className="ais-logs">
              {logs.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-3)' }}>暂无执行日志</div>
              ) : (
                logs.map((l) => (
                  <div key={l.id} className="ais-log-line">
                    <span className="ais-mono" style={{ color: 'var(--text-3)' }}>
                      {formatTimeHm(l.createdAtMs)}
                    </span>
                    <span
                      style={{
                        color:
                          l.level === 'ERROR'
                            ? 'var(--err)'
                            : l.level === 'WARN'
                              ? 'var(--warn)'
                              : 'var(--ok)',
                        fontWeight: 600,
                      }}
                    >
                      {l.level}
                    </span>
                    <span>{l.message}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        <div className="ais-bottom-bar">
          <div className="ais-bottom-stats ais-mono">
            <span>
              载体{' '}
              {readyServiceBrowsers.length > 0
                ? `${readyServiceBrowsers.length} 台就绪`
                : '自动调度'}
            </span>
            <span>
              {modelId} · {thinkingLevel}
            </span>
            <span>任务 {jobs.length}</span>
            <button
              type="button"
              className={`wb-btn ais-btn-xs ${showLogs ? 'is-active' : ''}`}
              onClick={() => setShowLogs((v) => !v)}
            >
              运行日志 ({logs.length})
            </button>
          </div>

          <div className="ais-bottom-actions">
            {tab === 'organize' ? (
              <button
                type="button"
                className="ais-cta-primary"
                disabled={busy}
                onClick={() => void handleStartOrganize()}
              >
                {busy ? '正在启动...' : '开始批量整理并写回表格'}
              </button>
            ) : (
              <button
                type="button"
                className="ais-cta-primary"
                disabled={busy}
                onClick={() => void handleStartClassify()}
              >
                {busy ? '正在启动...' : '开始 AI 封闭分类并写回'}
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
