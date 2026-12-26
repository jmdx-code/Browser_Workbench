import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import type {
  CatalogInspectResult,
  ClassifyPreflightReport,
  ClassifyRunSnapshot,
  FrameClassifierConfig,
  PostSheetInspectResult,
  StudioModelOption,
  ThinkingLevel,
} from '../server/types.js';

interface StatePayload {
  pluginId: string;
  version: string;
  config: FrameClassifierConfig;
  run: ClassifyRunSnapshot;
  models: StudioModelOption[];
  sheetsStatus: { authorized: boolean; authorizedEmail: string | null; lastError: string | null };
  readyAiStudioCount: number;
}

interface WorkbenchClientApi {
  get(pluginId: string, subPath: string): Promise<unknown>;
  post(pluginId: string, subPath: string, body?: unknown): Promise<unknown>;
  toast(message: string): void;
  subscribeEvents(
    onEvent: (ev: unknown) => void,
    options?: { pluginId?: string; topics?: string[]; debounceMs?: number },
  ): () => void;
}

const PLUGIN_ID = 'ai-studio-frame-classifier';

const DEFAULT_CFG: FrameClassifierConfig = {
  postSheetUrl: '',
  postIdCol: 'A',
  publishedAtCol: 'C',
  likesCol: 'E',
  thumbnailCol: 'D',
  framesCol: '',
  resultTargetCol: '',
  videoLinkCol: 'B',
  postTypeCol: '',
  startRow: 4,
  endRow: 0,
  dateFrom: '',
  dateTo: '',
  minLikes: null,
  maxLikes: null,
  catalogSheetUrl: '',
  catalogRange: 'B3:B80',
  catalogRuleRange: '',
  studioModelId: 'gemini-3.8-flash',
  skipExisting: true,
  aiBatchSize: 8,
  batchVideoFramesOnly: true,
  thinkingLevel: 'Low',
  delaySeconds: 1,
  maxRetries: 2,
  responseTimeoutSeconds: 120,
  writeBatchSize: 10,
  concurrency: 0,
  allowOverwriteExternalCatalogValues: false,
};

function getClient(): WorkbenchClientApi | null {
  return (
    (window as unknown as { WorkbenchPluginClient?: WorkbenchClientApi }).WorkbenchPluginClient ??
    null
  );
}

function statusBadge(status: ClassifyRunSnapshot['status']): { cls: string; text: string } {
  switch (status) {
    case 'running':
      return { cls: 'wb-pill wb-pill-run', text: '分类中' };
    case 'paused':
      return { cls: 'wb-pill wb-pill-warn', text: '已暂停' };
    case 'completed':
      return { cls: 'wb-pill wb-pill-ok', text: '已完成' };
    case 'stopped':
      return { cls: 'wb-pill wb-pill-warn', text: '已停止' };
    case 'failed':
      return { cls: 'wb-pill wb-pill-err', text: '异常中断' };
    default:
      return { cls: 'wb-pill wb-pill-neutral', text: '待机' };
  }
}

export function App(): React.ReactElement {
  const [state, setState] = useState<StatePayload | null>(null);
  const [cfg, setCfg] = useState<FrameClassifierConfig>(DEFAULT_CFG);
  const [models, setModels] = useState<StudioModelOption[]>([]);
  const [postSheetInfo, setPostSheetInfo] = useState<PostSheetInspectResult | null>(null);
  const [catalogInfo, setCatalogInfo] = useState<CatalogInspectResult | null>(null);
  const [preflight, setPreflight] = useState<ClassifyPreflightReport | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showExceptions, setShowExceptions] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const cfgInitRef = useRef(false);
  const loadingRef = useRef(false);

  const loadState = useCallback(async () => {
    const client = getClient();
    if (!client || loadingRef.current) return;
    loadingRef.current = true;
    try {
      const next = (await client.get(PLUGIN_ID, '/state')) as StatePayload;
      setState(next);
      if (Array.isArray(next.models)) setModels(next.models);
      if (!cfgInitRef.current && next.config) {
        setCfg(next.config);
        cfgInitRef.current = true;
      }
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '读取插件状态失败' });
    } finally {
      loadingRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadState();
    const client = getClient();
    if (!client) return;
    const unsub = client.subscribeEvents(() => void loadState(), {
      pluginId: PLUGIN_ID,
      topics: ['plugins', 'profiles'],
      debounceMs: 250,
    });
    return () => {
      unsub();
    };
  }, [loadState]);

  const activeRunStatus = state?.run.status;
  useEffect(() => {
    if (activeRunStatus !== 'running' && activeRunStatus !== 'paused') return;
    const timer = window.setInterval(() => void loadState(), 5000);
    return () => window.clearInterval(timer);
  }, [activeRunStatus, loadState]);

  const headerHintByLetter = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of postSheetInfo?.headers ?? []) {
      map.set(h.letter.toUpperCase(), h.primary || h.secondary);
    }
    return map;
  }, [postSheetInfo]);

  const hintFor = (col: string): string => {
    const key = col.trim().toUpperCase();
    return headerHintByLetter.get(key) ?? '';
  };

  const saveConfig = async (
    override?: FrameClassifierConfig,
  ): Promise<FrameClassifierConfig | null> => {
    const client = getClient();
    if (!client) return null;
    const payload = override ?? cfg;
    const res = (await client.post(PLUGIN_ID, '/config', payload)) as {
      config: FrameClassifierConfig;
    };
    setCfg(res.config);
    return res.config;
  };

  const handleSaveOnly = async () => {
    setBusy(true);
    try {
      await saveConfig();
      getClient()?.toast('画面分类配置已保存');
      setBanner({ kind: 'ok', text: '配置已独立保存（不影响视频抽帧插件）' });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleDiscoverModels = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    try {
      const res = (await client.post(PLUGIN_ID, '/models/discover', {})) as {
        models?: StudioModelOption[];
      };
      const found = Array.isArray(res.models) ? res.models : [];
      setModels(found);
      setBanner({
        kind: found.length > 0 ? 'ok' : 'warn',
        text:
          found.length > 0
            ? `已扫描到 ${found.length} 个可用免费视觉模型`
            : '未扫描到新的免费视觉模型，请确认 AI Studio 节点已就绪',
      });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '扫描模型失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleInspectPostSheet = async () => {
    const client = getClient();
    if (!client || !cfg.postSheetUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先填写包含 #gid= 的待分类贴文表格链接' });
      return;
    }
    setBusy(true);
    try {
      await saveConfig();
      const res = (await client.post(PLUGIN_ID, '/inspect-post-sheet', {
        postSheetUrl: cfg.postSheetUrl.trim(),
      })) as { sheet: PostSheetInspectResult };
      setPostSheetInfo(res.sheet);
      setBanner({
        kind: 'ok',
        text: `已读取贴文子表「${res.sheet.sheetTitle}」（gid=${res.sheet.sheetId}，时区 ${res.sheet.timeZone}，共 ${res.sheet.columnCount} 列）`,
      });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '读取表头失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleInspectCatalog = async () => {
    const client = getClient();
    if (!client || !cfg.catalogSheetUrl.trim() || !cfg.catalogRange.trim()) {
      setBanner({ kind: 'warn', text: '请先填写分类项目表格链接与读取范围（如 B3:B80）' });
      return;
    }
    setBusy(true);
    try {
      await saveConfig();
      const res = (await client.post(PLUGIN_ID, '/inspect-catalog', {
        catalogSheetUrl: cfg.catalogSheetUrl.trim(),
        catalogRange: cfg.catalogRange.trim(),
        catalogRuleRange: cfg.catalogRuleRange.trim(),
      })) as { catalog: CatalogInspectResult };
      setCatalogInfo(res.catalog);
      const descPart = res.catalog.hasDescriptions ? '，含右列说明' : '';
      const rulePart = res.catalog.globalRuleText
        ? `，已读取补充规则(${res.catalog.ruleRange})`
        : res.catalog.ruleRange
          ? `，补充规则格(${res.catalog.ruleRange})为空`
          : '';
      setBanner({
        kind: 'ok',
        text: `已锁定分类目录「${res.catalog.sheetTitle}!${res.catalog.range}」：共 ${res.catalog.categories.length} 项${descPart}${rulePart}（去重 ${res.catalog.duplicateRemoved} 项，只读）`,
      });
    } catch (err) {
      setCatalogInfo(null);
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '读取分类目录失败' });
    } finally {
      setBusy(false);
    }
  };

  const handlePreflight = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      await saveConfig();
      const res = (await client.post(PLUGIN_ID, '/preflight', {})) as {
        report: ClassifyPreflightReport;
      };
      setPreflight(res.report);
      setBanner({
        kind: res.report.ok ? 'ok' : 'warn',
        text: res.report.ok
          ? `预检通过：扫描 ${res.report.scannedRows} 行，命中 ${res.report.matchedCount} 行，跳过 ${res.report.skippedCount} 行，目录 ${res.report.catalogCount} 项`
          : `预检发现问题：${res.report.errors.join('；')}`,
      });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '预检失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleRunAction = async (
    action: 'start' | 'pause' | 'resume' | 'retry-failed' | 'stop',
  ) => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    try {
      if (action === 'start' || action === 'retry-failed') {
        await saveConfig();
      }
      await client.post(PLUGIN_ID, `/run/${action}`, {});
      await loadState();
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '操作失败' });
    } finally {
      setBusy(false);
    }
  };

  const run = state?.run;
  const active = run?.status === 'running' || run?.status === 'paused';
  const badge = statusBadge(run?.status ?? 'idle');
  const total = run?.totalMatched ?? 0;
  const doneAndFail = (run?.completedCount ?? 0) + (run?.failedCount ?? 0);
  const pct = total > 0 ? Math.min(100, Math.round((doneAndFail / total) * 100)) : 0;
  const realFailedExceptions = useMemo(
    () => (run?.exceptions ?? []).filter((e) => e.stage !== '画面预检'),
    [run?.exceptions],
  );
  const tzDisplay = preflight?.timeZone || postSheetInfo?.timeZone || run?.timeZone || '待读取';
  const modelOptions = useMemo(() => {
    if (models.length === 0) {
      return [{ id: cfg.studioModelId, label: cfg.studioModelId, paid: false }];
    }
    const exists = models.some((m) => m.id === cfg.studioModelId);
    return exists
      ? models
      : [{ id: cfg.studioModelId, label: `${cfg.studioModelId} (当前)`, paid: false }, ...models];
  }, [models, cfg.studioModelId]);

  return (
    <div className="afc-shell" data-testid="afc-root">
      <div className="afc-top-dock" data-testid="afc-top-dock">
        <BrowserServiceMatrix
          pluginId={PLUGIN_ID}
          services={['ai-studio']}
          title="AI Studio 视觉节点"
        />

        <div className="afc-status-strip">
          <div className="afc-pills">
            <span
              className={
                state?.sheetsStatus.authorized ? 'wb-pill wb-pill-ok' : 'wb-pill wb-pill-warn'
              }
            >
              {state?.sheetsStatus.authorized
                ? `Sheets: ${state.sheetsStatus.authorizedEmail ?? '已授权'}`
                : 'Sheets 未授权'}
            </span>
            <span className="wb-pill wb-pill-neutral afc-mono">时区: {tzDisplay}</span>
          </div>

          <div className="afc-model-bar">
            <span className="afc-hint">免费模型</span>
            <select
              aria-label="免费视觉模型"
              className="wb-input afc-model-select afc-mono"
              value={cfg.studioModelId}
              onChange={(e) => setCfg({ ...cfg, studioModelId: e.target.value })}
            >
              {modelOptions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                </option>
              ))}
            </select>
            <span className="afc-hint">思考</span>
            <select
              aria-label="思考等级"
              className="wb-input afc-thinking-select afc-mono"
              value={cfg.thinkingLevel}
              onChange={(e) => setCfg({ ...cfg, thinkingLevel: e.target.value as ThinkingLevel })}
            >
              <option value="Minimal">Minimal</option>
              <option value="Low">Low</option>
              <option value="Medium">Medium</option>
              <option value="High">High</option>
            </select>
            <button
              type="button"
              className="wb-btn afc-btn-xs"
              disabled={busy}
              onClick={() => void handleDiscoverModels()}
            >
              扫描模型
            </button>
          </div>
        </div>
      </div>

      <div className="afc-scroll" data-testid="afc-scroll">
        {banner ? (
          <div
            className={`afc-banner ${
              banner.kind === 'ok'
                ? 'afc-banner-ok'
                : banner.kind === 'warn'
                  ? 'afc-banner-warn'
                  : 'afc-banner-err'
            }`}
          >
            <span>{banner.text}</span>
            <button type="button" className="wb-btn afc-btn-xs" onClick={() => setBanner(null)}>
              关闭
            </button>
          </div>
        ) : null}

        <section className="afc-section">
          <div className="afc-section-head">
            <h2 className="afc-title">分类项目目录（独立只读表格）</h2>
            <span className="afc-hint">更换分类表即可直接重分类，不调用 Colab、不重传 Gyazo</span>
          </div>

          <div className="afc-catalog-row">
            <div className="afc-field">
              <div className="afc-label">分类项目表格链接（含工作表 #gid=，0 有效）</div>
              <input
                type="text"
                className="wb-input"
                placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                value={cfg.catalogSheetUrl}
                onChange={(e) => setCfg({ ...cfg, catalogSheetUrl: e.target.value })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">读取范围(1列或2列)</div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="B3:B80 或 B3:C80"
                value={cfg.catalogRange}
                onChange={(e) => setCfg({ ...cfg, catalogRange: e.target.value })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">补充规则格(可选)</div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="如 B1 或 E2:E6"
                value={cfg.catalogRuleRange}
                onChange={(e) => setCfg({ ...cfg, catalogRuleRange: e.target.value })}
              />
            </div>
            <button
              type="button"
              className="wb-btn"
              disabled={busy}
              onClick={() => void handleInspectCatalog()}
            >
              预读目录
            </button>
          </div>

          {catalogInfo ? (
            <div className="afc-catalog-preview">
              <div>
                <span className="afc-mono" style={{ color: '#6ee7b7' }}>
                  已锁定 {catalogInfo.categories.length} 项
                  {catalogInfo.hasDescriptions ? '（含右列判定说明）' : ''}
                </span>
                <span>
                  （{catalogInfo.sheetTitle}!{catalogInfo.range}，去重{' '}
                  {catalogInfo.duplicateRemoved} 项）：
                </span>
                <span>
                  {catalogInfo.categories.slice(0, 12).join('、')}
                  {catalogInfo.categories.length > 12
                    ? ` …等 ${catalogInfo.categories.length} 项`
                    : ''}
                </span>
              </div>
              {catalogInfo.globalRuleText ? (
                <div className="afc-hint" style={{ marginTop: 4 }}>
                  专属规则（{catalogInfo.ruleRange}）：
                  {catalogInfo.globalRuleText.replace(/\s+/g, ' ').slice(0, 180)}
                  {catalogInfo.globalRuleText.length > 180 ? '…' : ''}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className="afc-section">
          <div className="afc-section-head">
            <h2 className="afc-title">待分类贴文表格与筛选</h2>
            <div className="afc-actions">
              <button
                type="button"
                className="wb-btn afc-btn-xs"
                disabled={busy}
                onClick={() => void handleSaveOnly()}
              >
                保存配置
              </button>
              <button
                type="button"
                className="wb-btn afc-btn-xs"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '收起高级设置 ▲' : '高级设置 ▼'}
              </button>
            </div>
          </div>

          <div className="afc-field">
            <div className="afc-label">待分类贴文表格链接（含工作表 #gid=，0 有效）</div>
            <div className="afc-url-row">
              <input
                type="text"
                className="wb-input"
                placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                value={cfg.postSheetUrl}
                onChange={(e) => setCfg({ ...cfg, postSheetUrl: e.target.value })}
              />
              <button
                type="button"
                className="wb-btn"
                disabled={busy}
                onClick={() => void handleInspectPostSheet()}
              >
                读取表头
              </button>
            </div>
          </div>

          <div className="afc-grid-cols">
            <div className="afc-field">
              <div className="afc-label">
                <span>贴文 ID 列</span>
                <span className="afc-hint">{hintFor(cfg.postIdCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="A"
                value={cfg.postIdCol}
                onChange={(e) => setCfg({ ...cfg, postIdCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>发布日期列</span>
                <span className="afc-hint">{hintFor(cfg.publishedAtCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="C"
                value={cfg.publishedAtCol}
                onChange={(e) => setCfg({ ...cfg, publishedAtCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>点赞数量列</span>
                <span className="afc-hint">{hintFor(cfg.likesCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="E"
                value={cfg.likesCol}
                onChange={(e) => setCfg({ ...cfg, likesCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>缩略图列</span>
                <span className="afc-hint">{hintFor(cfg.thumbnailCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="D"
                value={cfg.thumbnailCol}
                onChange={(e) => setCfg({ ...cfg, thumbnailCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>视频抽帧列*</span>
                <span className="afc-hint">{hintFor(cfg.framesCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="例如 AN"
                value={cfg.framesCol}
                onChange={(e) => setCfg({ ...cfg, framesCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>分类结果回填列*</span>
                <span className="afc-hint">{hintFor(cfg.resultTargetCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="例如 AM"
                value={cfg.resultTargetCol}
                onChange={(e) => setCfg({ ...cfg, resultTargetCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>视频链接列(识别用)</span>
                <span className="afc-hint">{hintFor(cfg.videoLinkCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="B"
                value={cfg.videoLinkCol}
                onChange={(e) => setCfg({ ...cfg, videoLinkCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">
                <span>贴文类型列(可选)</span>
                <span className="afc-hint">{hintFor(cfg.postTypeCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input afc-mono"
                placeholder="可留空"
                value={cfg.postTypeCol}
                onChange={(e) => setCfg({ ...cfg, postTypeCol: e.target.value.toUpperCase() })}
              />
            </div>
          </div>

          <div className="afc-grid-filters">
            <div className="afc-field">
              <div className="afc-label">起始日期（含，留空不限）</div>
              <input
                type="date"
                className="wb-input afc-mono"
                value={cfg.dateFrom}
                onChange={(e) => setCfg({ ...cfg, dateFrom: e.target.value })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">结束日期（含，留空不限）</div>
              <input
                type="date"
                className="wb-input afc-mono"
                value={cfg.dateTo}
                onChange={(e) => setCfg({ ...cfg, dateTo: e.target.value })}
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">最低点赞数（含，0 有效）</div>
              <input
                type="number"
                min={0}
                className="wb-input afc-mono"
                placeholder="不限"
                value={cfg.minLikes ?? ''}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    minLikes: e.target.value === '' ? null : Math.max(0, Number(e.target.value)),
                  })
                }
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">最高点赞数（含，0 有效）</div>
              <input
                type="number"
                min={0}
                className="wb-input afc-mono"
                placeholder="不限"
                value={cfg.maxLikes ?? ''}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    maxLikes: e.target.value === '' ? null : Math.max(0, Number(e.target.value)),
                  })
                }
              />
            </div>
          </div>

          <div className="afc-grid-rows">
            <div className="afc-field">
              <div className="afc-label">开始行</div>
              <input
                type="number"
                min={1}
                className="wb-input afc-mono"
                value={cfg.startRow}
                onChange={(e) =>
                  setCfg({ ...cfg, startRow: Math.max(1, Number(e.target.value) || 4) })
                }
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">结束行（0 或留空不限）</div>
              <input
                type="number"
                min={0}
                className="wb-input afc-mono"
                value={cfg.endRow || ''}
                placeholder="到末行"
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    endRow: e.target.value === '' ? 0 : Math.max(0, Number(e.target.value)),
                  })
                }
              />
            </div>
            <div className="afc-field">
              <div className="afc-label">每批对话条数（1-12，省额度）</div>
              <input
                type="number"
                min={1}
                max={12}
                className="wb-input afc-mono"
                value={cfg.aiBatchSize}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    aiBatchSize: Math.max(1, Math.min(12, Number(e.target.value) || 8)),
                  })
                }
              />
            </div>
            <label className="afc-check">
              <input
                type="checkbox"
                checked={cfg.skipExisting}
                onChange={(e) => setCfg({ ...cfg, skipExisting: e.target.checked })}
              />
              <span>跳过已有分类</span>
            </label>
          </div>

          {showAdvanced ? (
            <div className="afc-grid-adv">
              <div className="afc-field">
                <div className="afc-label">请求间隔(秒)</div>
                <input
                  type="number"
                  min={0}
                  max={120}
                  className="wb-input afc-mono"
                  value={cfg.delaySeconds}
                  onChange={(e) =>
                    setCfg({ ...cfg, delaySeconds: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </div>
              <div className="afc-field">
                <div className="afc-label">校验重试次数</div>
                <input
                  type="number"
                  min={0}
                  max={5}
                  className="wb-input afc-mono"
                  value={cfg.maxRetries}
                  onChange={(e) =>
                    setCfg({ ...cfg, maxRetries: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </div>
              <div className="afc-field">
                <div className="afc-label">单条超时(秒)</div>
                <input
                  type="number"
                  min={15}
                  max={300}
                  className="wb-input afc-mono"
                  value={cfg.responseTimeoutSeconds}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      responseTimeoutSeconds: Math.max(15, Number(e.target.value) || 120),
                    })
                  }
                />
              </div>
              <div className="afc-field">
                <div className="afc-label">写回批大小</div>
                <input
                  type="number"
                  min={1}
                  max={50}
                  className="wb-input afc-mono"
                  value={cfg.writeBatchSize}
                  onChange={(e) =>
                    setCfg({ ...cfg, writeBatchSize: Math.max(1, Number(e.target.value) || 10) })
                  }
                />
              </div>
              <label className="afc-check" style={{ gridColumn: 'span 2' }}>
                <input
                  type="checkbox"
                  checked={cfg.batchVideoFramesOnly}
                  onChange={(e) => setCfg({ ...cfg, batchVideoFramesOnly: e.target.checked })}
                />
                <span>多条合批时视频仅传抽帧拼图（1条=1图，防错位省槽位）</span>
              </label>
              <label className="afc-check" style={{ gridColumn: 'span 2' }}>
                <input
                  type="checkbox"
                  checked={cfg.allowOverwriteExternalCatalogValues}
                  onChange={(e) =>
                    setCfg({ ...cfg, allowOverwriteExternalCatalogValues: e.target.checked })
                  }
                />
                <span>允许覆盖目录内既有分类值</span>
              </label>
              <div className="afc-hint" style={{ gridColumn: '1 / -1' }}>
                节点并发自动用满全部已勾选就绪 AI
                Studio（受顶栏全局并发统一控制，运行中新开节点自动热加入）
              </div>
            </div>
          ) : null}
        </section>

        {preflight ? (
          <section className="afc-section">
            <div className="afc-section-head">
              <h2 className="afc-title">预检摘要（未写入表格）</h2>
              <span className="afc-hint afc-mono">
                扫描 {preflight.scannedRows} · 命中 {preflight.matchedCount} · 跳过{' '}
                {preflight.skippedCount} · 目录 {preflight.catalogCount} 项 · 回填列{' '}
                {preflight.targetColumnLetter || '-'}
              </span>
            </div>
            <div className="afc-breakdown">
              <span className="wb-pill wb-pill-neutral afc-mono">
                视频抽帧+缩略图: {preflight.visualBreakdown.video_frames_with_thumb}
              </span>
              <span className="wb-pill wb-pill-neutral afc-mono">
                仅视频抽帧: {preflight.visualBreakdown.video_frames_only}
              </span>
              <span className="wb-pill wb-pill-neutral afc-mono">
                仅图文缩略图: {preflight.visualBreakdown.image_only}
              </span>
              <span
                className={
                  preflight.visualBreakdown.missing_frame > 0
                    ? 'wb-pill wb-pill-warn afc-mono'
                    : 'wb-pill wb-pill-neutral afc-mono'
                }
              >
                视频待抽帧: {preflight.visualBreakdown.missing_frame}
              </span>
              <span className="wb-pill wb-pill-neutral afc-mono">
                无画面: {preflight.visualBreakdown.no_visual}
              </span>
            </div>
            {preflight.errors.length > 0 ? (
              <div className="afc-hint" style={{ color: '#fca5a5' }}>
                问题：{preflight.errors.join('；')}
              </div>
            ) : null}
            {preflight.warnings.length > 0 ? (
              <div className="afc-hint" style={{ color: '#fcd34d' }}>
                提示：{preflight.warnings.join('；')}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>

      <section className="afc-progress-box" data-testid="afc-footer">
        <div className="afc-section-head">
          <div className="afc-pills">
            <span className={badge.cls}>{badge.text}</span>
            <span className="afc-mono" style={{ fontSize: 12 }}>
              行 {run?.currentRow || '-'} · {run?.currentStage || '待机'}
            </span>
          </div>
          <span className="afc-mono afc-hint">
            完成 {run?.completedCount ?? 0} / 跳过 {run?.skippedCount ?? 0} / 失败{' '}
            {run?.failedCount ?? 0}（命中 {total}）
          </span>
        </div>

        <div className="afc-track">
          <div className="afc-fill" style={{ width: `${pct}%` }} />
        </div>

        {run?.waitingReason ? (
          <div className="afc-hint" style={{ color: '#fcd34d' }}>
            等待：{run.waitingReason}
          </div>
        ) : null}
        {run?.summary ? <div className="afc-hint">{run.summary}</div> : null}

        {showExceptions && (run?.exceptions.length ?? 0) > 0 ? (
          <div className="afc-exc-list">
            {run?.exceptions.map((ex) => {
              const isSkipHint = ex.stage === '画面预检';
              return (
                <div key={ex.rowNumber} className="afc-exc-row">
                  <span className="afc-mono" style={{ color: isSkipHint ? '#fcd34d' : '#fca5a5' }}>
                    第 {ex.rowNumber} 行
                  </span>
                  <span className="afc-mono">{ex.postId}</span>
                  <span
                    className={isSkipHint ? 'wb-pill wb-pill-warn' : 'wb-pill wb-pill-danger'}
                    style={{ fontSize: 11, padding: '0 5px' }}
                  >
                    {isSkipHint ? '跳过提示' : ex.stage}
                  </span>
                  <span>{ex.reason}</span>
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="afc-actions">
          <button
            type="button"
            className="wb-btn"
            disabled={busy || active}
            onClick={() => void handlePreflight()}
          >
            预检
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            disabled={busy || active}
            onClick={() => void handleRunAction('start')}
          >
            开始分类
          </button>
          {run?.status === 'running' ? (
            <button
              type="button"
              className="wb-btn"
              disabled={busy}
              onClick={() => void handleRunAction('pause')}
            >
              暂停
            </button>
          ) : null}
          {run?.status === 'paused' || run?.status === 'stopped' ? (
            <button
              type="button"
              className="wb-btn"
              disabled={busy}
              onClick={() => void handleRunAction('resume')}
            >
              继续
            </button>
          ) : null}
          {!active && realFailedExceptions.length > 0 ? (
            <button
              type="button"
              className="wb-btn"
              disabled={busy}
              onClick={() => void handleRunAction('retry-failed')}
            >
              仅重试失败 ({realFailedExceptions.length})
            </button>
          ) : null}
          {active ? (
            <button
              type="button"
              className="wb-btn wb-btn-danger"
              disabled={busy}
              onClick={() => void handleRunAction('stop')}
            >
              停止
            </button>
          ) : null}

          {(run?.exceptions.length ?? 0) > 0 ? (
            <button
              type="button"
              className="wb-btn afc-btn-xs"
              style={{ marginLeft: 'auto' }}
              aria-expanded={showExceptions}
              onClick={() => setShowExceptions((v) => !v)}
            >
              {showExceptions
                ? '收起提示 ▲'
                : `异常与提示 (失败 ${realFailedExceptions.length} / 跳过 ${(run?.exceptions.length ?? 0) - realFailedExceptions.length}) ▼`}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
