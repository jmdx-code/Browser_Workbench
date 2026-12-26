import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import type {
  ColabFramesConfig,
  FramePreflightReport,
  FrameRunSnapshot,
  SheetInspectResult,
} from '../server/types.js';

interface StatePayload {
  pluginId: string;
  version: string;
  config: ColabFramesConfig;
  run: FrameRunSnapshot;
  sheetsStatus: { authorized: boolean; authorizedEmail: string | null; lastError: string | null };
  imageHostStatus: { preferredHost: string; hasGyazoToken: boolean; gyazoTokenCount: number };
  readyColabCount: number;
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

const PLUGIN_ID = 'colab-video-frames';

const DEFAULT_CFG: ColabFramesConfig = {
  spreadsheetUrl: '',
  postIdCol: 'A',
  videoUrlCol: 'B',
  publishedAtCol: 'C',
  likesCol: 'E',
  postTypeCol: '',
  frameTargetCol: '',
  startRow: 4,
  endRow: 0,
  dateFrom: '',
  dateTo: '',
  minLikes: null,
  maxLikes: null,
  minFrames: 1,
  maxFrames: 12,
  skipExisting: true,
  maxDurationSec: 1800,
  maxRetries: 2,
  writeBatchSize: 10,
  concurrency: 0,
  slotsPerNode: 2,
  tileSide: 384,
  jpegQuality: 82,
};

function getClient(): WorkbenchClientApi | null {
  return (
    (window as unknown as { WorkbenchPluginClient?: WorkbenchClientApi }).WorkbenchPluginClient ??
    null
  );
}

function statusBadge(status: FrameRunSnapshot['status']): { cls: string; text: string } {
  switch (status) {
    case 'running':
      return { cls: 'wb-pill wb-pill-run', text: '抽帧中' };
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
  const [cfg, setCfg] = useState<ColabFramesConfig>(DEFAULT_CFG);
  const [sheetInfo, setSheetInfo] = useState<SheetInspectResult | null>(null);
  const [preflight, setPreflight] = useState<FramePreflightReport | null>(null);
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
    for (const h of sheetInfo?.headers ?? []) {
      map.set(h.letter.toUpperCase(), h.primary || h.secondary);
    }
    return map;
  }, [sheetInfo]);

  const hintFor = (col: string): string => {
    const key = col.trim().toUpperCase();
    return headerHintByLetter.get(key) ?? '';
  };

  const saveConfig = async (override?: ColabFramesConfig): Promise<ColabFramesConfig | null> => {
    const client = getClient();
    if (!client) return null;
    const payload = override ?? cfg;
    const res = (await client.post(PLUGIN_ID, '/config', payload)) as { config: ColabFramesConfig };
    setCfg(res.config);
    return res.config;
  };

  const handleSaveOnly = async () => {
    setBusy(true);
    try {
      await saveConfig();
      getClient()?.toast('视频抽帧配置已保存');
      setBanner({ kind: 'ok', text: '配置已独立保存（不影响画面分类插件）' });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleInspect = async () => {
    const client = getClient();
    if (!client || !cfg.spreadsheetUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先填写包含 #gid= 的贴文表格链接' });
      return;
    }
    setBusy(true);
    try {
      await saveConfig();
      const res = (await client.post(PLUGIN_ID, '/inspect-sheet', {
        spreadsheetUrl: cfg.spreadsheetUrl.trim(),
      })) as { sheet: SheetInspectResult };
      setSheetInfo(res.sheet);
      setBanner({
        kind: 'ok',
        text: `已读取子表「${res.sheet.sheetTitle}」（gid=${res.sheet.sheetId}，时区 ${res.sheet.timeZone}，共 ${res.sheet.columnCount} 列）`,
      });
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '读取表头失败' });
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
        report: FramePreflightReport;
      };
      setPreflight(res.report);
      setBanner({
        kind: res.report.ok ? 'ok' : 'warn',
        text: res.report.ok
          ? `预检通过：扫描 ${res.report.scannedRows} 行，命中 ${res.report.matchedCount} 行，跳过 ${res.report.skippedCount} 行（时区 ${res.report.timeZone}）`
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
  const tzDisplay = preflight?.timeZone || sheetInfo?.timeZone || run?.timeZone || '待读取';

  return (
    <div className="cvf-shell" data-testid="cvf-root">
      <div className="cvf-top-dock" data-testid="cvf-top-dock">
        <BrowserServiceMatrix pluginId={PLUGIN_ID} services={['colab']} title="Colab 计算节点" />

        <div className="cvf-status-strip">
          <div className="cvf-pills">
            <span
              className={
                state?.sheetsStatus.authorized ? 'wb-pill wb-pill-ok' : 'wb-pill wb-pill-warn'
              }
            >
              {state?.sheetsStatus.authorized
                ? `Sheets: ${state.sheetsStatus.authorizedEmail ?? '已授权'}`
                : 'Sheets 未授权'}
            </span>
            <span
              className={
                state?.imageHostStatus.hasGyazoToken ? 'wb-pill wb-pill-ok' : 'wb-pill wb-pill-err'
              }
            >
              {state?.imageHostStatus.hasGyazoToken
                ? `Gyazo 严格模式 (${state.imageHostStatus.gyazoTokenCount} 个令牌)`
                : '缺少 Gyazo 令牌（禁回退 Drive）'}
            </span>
            <span className="wb-pill wb-pill-neutral cvf-mono">时区: {tzDisplay}</span>
          </div>
          <span className="cvf-hint">仅抽取镜头帧并写入指定列，不调用 AI Studio</span>
        </div>
      </div>

      <div className="cvf-scroll" data-testid="cvf-scroll">
        {banner ? (
          <div
            className={`cvf-banner ${
              banner.kind === 'ok'
                ? 'cvf-banner-ok'
                : banner.kind === 'warn'
                  ? 'cvf-banner-warn'
                  : 'cvf-banner-err'
            }`}
          >
            <span>{banner.text}</span>
            <button type="button" className="wb-btn cvf-btn-xs" onClick={() => setBanner(null)}>
              关闭
            </button>
          </div>
        ) : null}

        <section className="cvf-section">
          <div className="cvf-section-head">
            <h2 className="cvf-title">表格与筛选配置</h2>
            <div className="cvf-actions">
              <button
                type="button"
                className="wb-btn cvf-btn-xs"
                disabled={busy}
                onClick={() => void handleSaveOnly()}
              >
                保存配置
              </button>
              <button
                type="button"
                className="wb-btn cvf-btn-xs"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? '收起高级设置 ▲' : '高级设置 ▼'}
              </button>
            </div>
          </div>

          <div className="cvf-field">
            <div className="cvf-label">
              <span>Google 表格链接（含工作表 #gid=，0 有效）</span>
            </div>
            <div className="cvf-url-row">
              <input
                type="text"
                className="wb-input"
                placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                value={cfg.spreadsheetUrl}
                onChange={(e) => setCfg({ ...cfg, spreadsheetUrl: e.target.value })}
              />
              <button
                type="button"
                className="wb-btn"
                disabled={busy}
                onClick={() => void handleInspect()}
              >
                读取表头
              </button>
            </div>
          </div>

          <div className="cvf-grid-cols">
            <div className="cvf-field">
              <div className="cvf-label">
                <span>贴文 ID 列</span>
                <span className="cvf-hint">{hintFor(cfg.postIdCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="A"
                value={cfg.postIdCol}
                onChange={(e) => setCfg({ ...cfg, postIdCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">
                <span>视频链接列</span>
                <span className="cvf-hint">{hintFor(cfg.videoUrlCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="B"
                value={cfg.videoUrlCol}
                onChange={(e) => setCfg({ ...cfg, videoUrlCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">
                <span>发布日期列</span>
                <span className="cvf-hint">{hintFor(cfg.publishedAtCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="C"
                value={cfg.publishedAtCol}
                onChange={(e) => setCfg({ ...cfg, publishedAtCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">
                <span>点赞数量列</span>
                <span className="cvf-hint">{hintFor(cfg.likesCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="E"
                value={cfg.likesCol}
                onChange={(e) => setCfg({ ...cfg, likesCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">
                <span>镜头帧回填列*</span>
                <span className="cvf-hint">{hintFor(cfg.frameTargetCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="例如 AN"
                value={cfg.frameTargetCol}
                onChange={(e) => setCfg({ ...cfg, frameTargetCol: e.target.value.toUpperCase() })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">
                <span>贴文类型列(可选·含“视频”)</span>
                <span className="cvf-hint">{hintFor(cfg.postTypeCol)}</span>
              </div>
              <input
                type="text"
                className="wb-input cvf-mono"
                placeholder="留空不限，填列仅抽含“视频”"
                value={cfg.postTypeCol}
                onChange={(e) => setCfg({ ...cfg, postTypeCol: e.target.value.toUpperCase() })}
              />
            </div>
          </div>

          <div className="cvf-grid-filters">
            <div className="cvf-field">
              <div className="cvf-label">起始日期（含，留空不限）</div>
              <input
                type="date"
                className="wb-input cvf-mono"
                value={cfg.dateFrom}
                onChange={(e) => setCfg({ ...cfg, dateFrom: e.target.value })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">结束日期（含，留空不限）</div>
              <input
                type="date"
                className="wb-input cvf-mono"
                value={cfg.dateTo}
                onChange={(e) => setCfg({ ...cfg, dateTo: e.target.value })}
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">最低点赞数（含，0 有效）</div>
              <input
                type="number"
                min={0}
                className="wb-input cvf-mono"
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
            <div className="cvf-field">
              <div className="cvf-label">最高点赞数（含，0 有效）</div>
              <input
                type="number"
                min={0}
                className="wb-input cvf-mono"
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

          <div className="cvf-grid-rows">
            <div className="cvf-field">
              <div className="cvf-label">开始行</div>
              <input
                type="number"
                min={1}
                className="wb-input cvf-mono"
                value={cfg.startRow}
                onChange={(e) =>
                  setCfg({ ...cfg, startRow: Math.max(1, Number(e.target.value) || 4) })
                }
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">结束行（0 或留空不限）</div>
              <input
                type="number"
                min={0}
                className="wb-input cvf-mono"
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
            <div className="cvf-field">
              <div className="cvf-label">最低画面帧数量</div>
              <input
                type="number"
                min={1}
                max={12}
                className="wb-input cvf-mono"
                value={cfg.minFrames}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    minFrames: Math.max(1, Math.min(12, Number(e.target.value) || 1)),
                  })
                }
              />
            </div>
            <div className="cvf-field">
              <div className="cvf-label">最大抽帧数量</div>
              <input
                type="number"
                min={1}
                max={12}
                className="wb-input cvf-mono"
                value={cfg.maxFrames}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    maxFrames: Math.max(1, Math.min(12, Number(e.target.value) || 12)),
                  })
                }
              />
            </div>
            <label className="cvf-check">
              <input
                type="checkbox"
                checked={cfg.skipExisting}
                onChange={(e) => setCfg({ ...cfg, skipExisting: e.target.checked })}
              />
              <span>跳过已有结果</span>
            </label>
          </div>

          {showAdvanced ? (
            <div className="cvf-grid-adv">
              <div className="cvf-field">
                <div className="cvf-label">写回批大小</div>
                <input
                  type="number"
                  min={1}
                  max={50}
                  className="wb-input cvf-mono"
                  value={cfg.writeBatchSize}
                  onChange={(e) => setCfg({ ...cfg, writeBatchSize: Number(e.target.value) || 10 })}
                />
              </div>
              <div className="cvf-field">
                <div className="cvf-label">失败重试</div>
                <input
                  type="number"
                  min={0}
                  max={5}
                  className="wb-input cvf-mono"
                  value={cfg.maxRetries}
                  onChange={(e) =>
                    setCfg({ ...cfg, maxRetries: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </div>
              <div className="cvf-field">
                <div className="cvf-label">单节点并行路数（1-2）</div>
                <input
                  type="number"
                  min={1}
                  max={2}
                  className="wb-input cvf-mono"
                  value={cfg.slotsPerNode}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      slotsPerNode: Math.max(1, Math.min(2, Number(e.target.value) || 2)),
                    })
                  }
                />
              </div>
              <div className="cvf-field">
                <div className="cvf-label">最长时长(秒)</div>
                <input
                  type="number"
                  min={30}
                  max={7200}
                  className="wb-input cvf-mono"
                  value={cfg.maxDurationSec}
                  onChange={(e) =>
                    setCfg({ ...cfg, maxDurationSec: Number(e.target.value) || 1800 })
                  }
                />
              </div>
              <div className="cvf-field">
                <div className="cvf-label">单格边长(px)</div>
                <input
                  type="number"
                  min={200}
                  max={512}
                  className="wb-input cvf-mono"
                  value={cfg.tileSide}
                  onChange={(e) => setCfg({ ...cfg, tileSide: Number(e.target.value) || 384 })}
                />
              </div>
              <div className="cvf-field">
                <div className="cvf-label">JPEG 质量</div>
                <input
                  type="number"
                  min={50}
                  max={92}
                  className="wb-input cvf-mono"
                  value={cfg.jpegQuality}
                  onChange={(e) => setCfg({ ...cfg, jpegQuality: Number(e.target.value) || 82 })}
                />
              </div>
              <div className="cvf-hint" style={{ gridColumn: '1 / -1' }}>
                节点数自动用满全部已勾选就绪
                Colab（受顶栏全局并发统一控制，运行中新开节点自动热加入）
              </div>
            </div>
          ) : null}
        </section>

        {preflight ? (
          <section className="cvf-section">
            <div className="cvf-section-head">
              <h2 className="cvf-title">预检摘要（未写入表格）</h2>
              <span className="cvf-hint cvf-mono">
                扫描 {preflight.scannedRows} · 命中 {preflight.matchedCount} · 跳过{' '}
                {preflight.skippedCount} · 目标列 {preflight.targetColumnLetter || '-'}
              </span>
            </div>
            {preflight.errors.length > 0 ? (
              <div className="cvf-hint" style={{ color: '#fca5a5' }}>
                问题：{preflight.errors.join('；')}
              </div>
            ) : null}
            {preflight.warnings.length > 0 ? (
              <div className="cvf-hint" style={{ color: '#fcd34d' }}>
                提示：{preflight.warnings.join('；')}
              </div>
            ) : null}
            {preflight.sampleTargets.length > 0 ? (
              <div className="cvf-hint cvf-mono">
                目标示例：
                {preflight.sampleTargets.map((s) => `${s.targetCell}(${s.postId})`).join('、')}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>

      <section className="cvf-progress-box" data-testid="cvf-footer">
        <div className="cvf-section-head">
          <div className="cvf-pills">
            <span className={badge.cls}>{badge.text}</span>
            <span className="cvf-mono" style={{ fontSize: 12 }}>
              行 {run?.currentRow || '-'} · {run?.currentStage || '待机'}
            </span>
          </div>
          <span className="cvf-mono cvf-hint">
            完成 {run?.completedCount ?? 0} / 跳过 {run?.skippedCount ?? 0} / 失败{' '}
            {run?.failedCount ?? 0}（命中 {total}）
          </span>
        </div>

        <div className="cvf-track">
          <div className="cvf-fill" style={{ width: `${pct}%` }} />
        </div>

        {run?.waitingReason ? (
          <div className="cvf-hint" style={{ color: '#fcd34d' }}>
            等待：{run.waitingReason}
          </div>
        ) : null}
        {run?.summary ? <div className="cvf-hint">{run.summary}</div> : null}

        {showExceptions && (run?.exceptions.length ?? 0) > 0 ? (
          <div className="cvf-exc-list">
            {run?.exceptions.map((ex) => (
              <div key={ex.rowNumber} className="cvf-exc-row">
                <span className="cvf-mono" style={{ color: '#fca5a5' }}>
                  第 {ex.rowNumber} 行
                </span>
                <span className="cvf-mono">{ex.postId}</span>
                <span>[{ex.stage}]</span>
                <span>{ex.reason}</span>
              </div>
            ))}
          </div>
        ) : null}

        <div className="cvf-actions">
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
            开始抽帧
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
          {!active && (run?.exceptions.length ?? 0) > 0 ? (
            <button
              type="button"
              className="wb-btn"
              disabled={busy}
              onClick={() => void handleRunAction('retry-failed')}
            >
              仅重试失败 ({run?.exceptions.length ?? 0})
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
              className="wb-btn cvf-btn-xs"
              style={{ marginLeft: 'auto' }}
              aria-expanded={showExceptions}
              onClick={() => setShowExceptions((v) => !v)}
            >
              {showExceptions ? '收起异常 ▲' : `异常提示 (${run?.exceptions.length ?? 0}) ▼`}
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
