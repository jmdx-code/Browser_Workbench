import { useEffect, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import { CARRIER_SCHEMES_STORAGE_KEY, PLUGIN_ID, SERVICE_GROUPS } from './types.js';
import {
  type LibraryDirectoryCandidate,
  type LibraryDirectoryRecord,
  type LibraryRequestMetrics,
  type UnresolvedBookmarkRecord,
} from './library-api.js';
import { IconClose, IconRefresh } from './library-icons.js';

type SettingsModalTab = 'carriers' | 'libraries';

export function SettingsServicesDrawer({
  directories,
  activeDirectoryId,
  candidates,
  unresolvedBookmarks,
  metrics,
  authEmailMasked,
  authState,
  onClose,
  onConnectDirectory,
  onActivateDirectory,
  onEditDirectory,
  onDeleteDirectory,
  onRefreshMetrics,
  onServiceSnapshotChange,
}: {
  readonly directories: readonly LibraryDirectoryRecord[];
  readonly activeDirectoryId: string | null;
  readonly candidates: readonly LibraryDirectoryCandidate[];
  readonly unresolvedBookmarks: readonly UnresolvedBookmarkRecord[];
  readonly metrics: LibraryRequestMetrics | null;
  readonly authEmailMasked: string | null;
  readonly authState: 'authorized' | 'unauthorized' | 'network_degraded';
  readonly onClose: () => void;
  readonly onConnectDirectory: (url: string, sheetName?: string) => Promise<void>;
  readonly onActivateDirectory: (dirId: string) => Promise<void>;
  readonly onEditDirectory?: (dir: LibraryDirectoryRecord) => void;
  readonly onDeleteDirectory: (dirId: string) => Promise<void>;
  readonly onRefreshMetrics: () => Promise<void>;
  readonly onServiceSnapshotChange: (snap: BrowserServiceMatrixSnapshot) => void;
  readonly onSwitchToLegacy?: () => void;
}): ReactElement {
  const [activeTab, setActiveTab] = useState<SettingsModalTab>('carriers');
  const [urlInput, setUrlInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleAdd = async (urlOverride?: string, sheetName?: string) => {
    const clean = (urlOverride ?? urlInput).trim();
    if (!clean) {
      setErrMsg('请粘贴目录表链接');
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      await onConnectDirectory(clean, sheetName);
      setUrlInput('');
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="pl-modal-backdrop"
      data-testid="pl-settings-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal pl-modal-carrier"
        style={{ width: 'min(960px, 94vw)', maxWidth: 960 }}
        role="dialog"
        aria-modal="true"
        aria-label="载体矩阵与命名方案管理"
      >
        <div className="pl-modal-head">
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <h2 className="pl-modal-title">载体矩阵与命名方案</h2>
              <div className="pl-seg" role="tablist" aria-label="设置视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'carriers'}
                  className={`pl-seg-btn ${activeTab === 'carriers' ? 'is-active' : ''}`}
                  data-testid="pl-settings-tab-carriers"
                  onClick={() => setActiveTab('carriers')}
                >
                  载体与方案
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'libraries'}
                  className={`pl-seg-btn ${activeTab === 'libraries' ? 'is-active' : ''}`}
                  data-testid="pl-settings-tab-libraries"
                  onClick={() => setActiveTab('libraries')}
                >
                  库管理与诊断
                  {unresolvedBookmarks.length > 0 ? ` (${unresolvedBookmarks.length})` : ''}
                </button>
              </div>
            </div>
            <div className="pl-modal-sub">
              {activeTab === 'carriers'
                ? '支持按服务一列全选在线浏览器，或将常用勾选组合存为命名方案，重启后一键恢复。'
                : `授权账号：${authEmailMasked || '未授权'}（${authState}） · 管理已接入库缓存与本机接口诊断`}
            </div>
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-icon"
            aria-label="关闭"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body" style={{ padding: '16px 20px' }}>
          {activeTab === 'carriers' ? (
            <BrowserServiceMatrix
              pluginId={PLUGIN_ID}
              groups={SERVICE_GROUPS.map((g) => ({ label: g.label, services: [...g.services] }))}
              presetsStorageKey={CARRIER_SCHEMES_STORAGE_KEY}
              showColumnSelectAll
              layout="table"
              collapsible={false}
              hideHeader={true}
              onSnapshotChange={onServiceSnapshotChange}
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 8,
                  }}
                >
                  <span style={{ fontWeight: 600, fontSize: 13 }}>已接入库与目录表</span>
                  <span style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
                    新增专页目录或自建贴文库也可直接点左侧「我的库 + 添加」
                  </span>
                </div>

                {directories.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--pl-muted)', marginBottom: 8 }}>
                    暂未绑定目录表。
                  </div>
                ) : (
                  <div
                    style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}
                  >
                    {directories.map((dir) => (
                      <div
                        key={dir.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          padding: '9px 12px',
                          borderRadius: 8,
                          background:
                            dir.id === activeDirectoryId ? 'var(--accent-soft)' : 'var(--bg-tint)',
                          border: `1px solid ${
                            dir.id === activeDirectoryId
                              ? 'var(--accent-border)'
                              : 'var(--border-subtle)'
                          }`,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                            {dir.name} {dir.id === activeDirectoryId ? '（当前）' : ''}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
                            工作表：{dir.sheetName} · {dir.pageCount} 个专页 · 已索引{' '}
                            {dir.indexedPageCount}/{dir.linkedPageCount} · {dir.totalCachedPosts}{' '}
                            条贴文
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                          {dir.id !== activeDirectoryId ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-sm"
                              onClick={() => void onActivateDirectory(dir.id)}
                            >
                              切换
                            </button>
                          ) : null}
                          {onEditDirectory ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-sm"
                              data-testid={`pl-settings-edit-lib-${dir.id}`}
                              onClick={() => {
                                onClose();
                                onEditDirectory(dir);
                              }}
                            >
                              编辑
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="pl-btn pl-btn-sm"
                            onClick={() => void onDeleteDirectory(dir.id)}
                          >
                            移除缓存
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    type="text"
                    className="pl-input"
                    placeholder="快速粘贴目录 Google Sheets 链接（含 #gid=）..."
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pl-btn pl-btn-primary"
                    disabled={busy}
                    onClick={() => void handleAdd()}
                  >
                    {busy ? '连接中...' : '添加并同步'}
                  </button>
                </div>
                {errMsg ? (
                  <div className="pl-banner pl-banner-err" style={{ marginTop: 8 }}>
                    {errMsg}
                  </div>
                ) : null}

                {candidates.length > 0 && directories.length === 0 ? (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', marginBottom: 4 }}>
                      本机历史任务目录候选：
                    </div>
                    {candidates.map((c) => (
                      <button
                        key={c.spreadsheetUrl}
                        type="button"
                        className="pl-btn pl-btn-sm"
                        style={{ marginRight: 6 }}
                        onClick={() => void handleAdd(c.spreadsheetUrl, c.sheetName || undefined)}
                      >
                        导入 {c.sheetName || '目录表'}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {unresolvedBookmarks.length > 0 ? (
                <div className="pl-copy-section" data-testid="pl-unresolved-bookmarks-section">
                  <div style={{ fontWeight: 600, marginBottom: 6, color: 'var(--pl-amber)' }}>
                    待人工核对的旧收藏 / 冲突收藏 ({unresolvedBookmarks.length})
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', marginBottom: 8 }}>
                    以下收藏因旧版无可靠 ID、重复 ID
                    冲突或子表重新绑定而被隔离保留，不会错误附着到其他行。
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {unresolvedBookmarks.slice(0, 12).map((bm) => (
                      <div
                        key={bm.postRowId}
                        style={{
                          padding: '6px 9px',
                          borderRadius: 6,
                          background: 'var(--bg-tint)',
                          border: '1px solid var(--pl-line)',
                          fontSize: 11.5,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                          <span>{bm.snapshotLabel || bm.postRowId}</span>
                          <span className="pl-state-warn">
                            {bm.status === 'detached_rebind' ? '子表已重绑' : '身份待核对'}
                            {bm.lastKnownRowNumber ? ` · 原第${bm.lastKnownRowNumber}行` : ''}
                          </span>
                        </div>
                        {bm.note ? (
                          <div style={{ fontSize: 11, color: 'var(--pl-muted)', marginTop: 3 }}>
                            备注：{bm.note}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {metrics ? (
                <div className="pl-diag-strip" data-testid="pl-metrics-grid">
                  <span className="pl-diag-item">
                    Sheets 读{' '}
                    <strong data-testid="pl-metric-sheets-read">
                      {metrics.sheetsReadRequests}
                    </strong>
                    {' · '}写{' '}
                    <strong data-testid="pl-metric-sheets-write">
                      {metrics.sheetsWriteRequests}
                    </strong>
                  </span>
                  <span className="pl-diag-sep">·</span>
                  <span className="pl-diag-item">
                    Drive/导出{' '}
                    <strong>
                      {metrics.driveRequests}/{metrics.exportRequests}
                    </strong>
                  </span>
                  <span className="pl-diag-sep">·</span>
                  <span className="pl-diag-item">
                    缩略图缓存命中 <strong>{metrics.thumbCacheHits}</strong>（上游{' '}
                    {metrics.thumbUpstreamFetches}）
                  </span>
                  <div style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="pl-btn pl-btn-ghost pl-btn-sm"
                    onClick={() => void onRefreshMetrics()}
                  >
                    <IconRefresh /> 刷新计数
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </div>

        <div className="pl-modal-foot">
          <span style={{ fontSize: 12, color: 'var(--pl-muted)' }}>
            离线浏览器窗口在恢复方案时会自动安全跳过
          </span>
          <button type="button" className="pl-btn pl-btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
