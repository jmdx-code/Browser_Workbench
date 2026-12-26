import { useEffect, useRef, useState, type ReactElement } from 'react';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import { HostShellNav } from './host-shell-nav.js';
import { ManualExportPanel } from './manual-export-panel.js';
import { LegacyTaskDrawer, ResultsPanel } from './results-panel.js';
import { ServicePreflightModal } from './service-preflight-modal.js';
import { TableAutomationPanel } from './table-automation-panel.js';
import {
  CARRIER_SCHEMES_STORAGE_KEY,
  PLUGIN_ID,
  SERVICE_GROUPS,
  audioTranslationEngineLabel,
  countReadyNodes,
  textTranslationEngineLabel,
  type RuntimeLogEntry,
} from './types.js';
import { useExporterState } from './use-exporter-state.js';

function formatLogTime(entry: RuntimeLogEntry): string {
  if (entry.createdAt && entry.createdAt.length >= 19) {
    return entry.createdAt.slice(11, 19);
  }
  const ts = entry.atMs ?? entry.createdAtMs;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  return '--:--:--';
}

export function LegacyExporterApp({
  onSwitchToLibrary,
}: {
  readonly onSwitchToLibrary: () => void;
}): ReactElement {
  const s = useExporterState();
  const [showLogs, setShowLogs] = useState(false);
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false);
  const [wfMenuOpen, setWfMenuOpen] = useState(false);
  const wfWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!wfMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (wfWrapRef.current && !wfWrapRef.current.contains(e.target as Node)) {
        setWfMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [wfMenuOpen]);

  const profiles = s.runtime?.profiles ?? [];
  const onlineCarrierCount = s.serviceSnapshot
    ? s.serviceSnapshot.browsers.filter((b) => b.online).length
    : profiles.filter((p) => p.supportsAgentBrowser && p.online).length;
  const lensReadyCount = countReadyNodes(s.serviceSnapshot, 'google-lens');
  const aiStudioReadyCount = countReadyNodes(s.serviceSnapshot, 'ai-studio');
  const notebookLmReadyCount = countReadyNodes(s.serviceSnapshot, 'notebooklm');
  const colabReadyCount = countReadyNodes(s.serviceSnapshot, 'colab');
  const audioPipelineReady = colabReadyCount > 0 && notebookLmReadyCount > 0;
  const usesAiStudio =
    s.enrich.textTranslationEngine === 'ai-studio' ||
    s.enrich.audioTranslationEngine === 'ai-studio';
  const logs = s.runtime?.recentLogs ?? s.runtime?.logs ?? [];
  const jobs = s.runtime?.jobs ?? [];
  const runningJobsCount = jobs.filter(
    (j) => j.status === 'running' || j.status === 'queued',
  ).length;
  const errorJobsCount = jobs.filter(
    (j) =>
      j.status === 'failed' ||
      j.status === 'verification_required' ||
      j.status === 'login_required',
  ).length;
  const totalExtractedPosts = Math.max(s.postsPage.total, s.postsPage.posts.length);

  const selectedWfPreset = s.workflowPresetsForMode.find((p) => p.id === s.selectedWfPresetId);

  const dupPolicyLabel = (p: 'update_metrics' | 'overwrite_all' | 'skip'): string =>
    p === 'overwrite_all' ? '覆盖旧贴' : p === 'skip' ? '跳过重复' : '仅刷互动';

  const engineBrief = `译:${textTranslationEngineLabel(s.enrich.textTranslationEngine)}/${audioTranslationEngineLabel(s.enrich.audioTranslationEngine)}`;

  const bottomSummaryText =
    s.workflowMode === 'post-backfill'
      ? `贴文回填 · ${s.bkfState.sheetTab || '待解析 #gid'} · ${s.bkfState.bindings.length} 列 · 行 ${s.bkfState.startRow || '2'}–${s.bkfState.endRow || '末行'} · ${engineBrief}`
      : s.workflowMode === 'directory-batch'
        ? `目录表 · ${s.dirState.targetKind === 'group' ? '小组' : '主页'} · 行 ${s.dirState.startRow || '2'}–${s.dirState.endRow || '末行'} · ${
            s.dirState.limitMode === 'recent_days'
              ? `近 ${s.dirState.recentDays} 天`
              : `上限 ${s.dirState.maxCount} 条`
          }${s.dirState.onlyReels ? ' · 仅 Reels' : ''}${s.dirState.skipExportedToday ? ' · 跳今日已导' : ''}${s.dirState.minLikes > 0 ? ` · 点赞 ≥ ${s.dirState.minLikes}` : ''} · ${dupPolicyLabel(s.dirState.duplicatePolicy)} · ${engineBrief} · ${s.activeColumns.length} 列`
        : `即时采集 · ${
            s.quickLimitMode === 'recent_days'
              ? `近 ${s.quickRecentDays} 天`
              : `上限 ${s.quickMaxCount} 条`
          }${s.quickOnlyReels ? ' · 仅 Reels' : ''}${s.quickMinLikes > 0 ? ` · 点赞 ≥ ${s.quickMinLikes}` : ''} · ${dupPolicyLabel(s.quickDuplicatePolicy)} · ${engineBrief} · ${s.activeColumns.length} 列`;

  return (
    <div className="pe-shell" data-testid="post-exporter-shell">
      <div className="pe-top-dock">
        <BrowserServiceMatrix
          pluginId={PLUGIN_ID}
          groups={SERVICE_GROUPS.map((g) => ({ label: g.label, services: [...g.services] }))}
          defaultCollapsed={true}
          compactSummary={true}
          showColumnSelectAll={true}
          showPresetControls={true}
          layout="table"
          presetsStorageKey={CARRIER_SCHEMES_STORAGE_KEY}
          onSnapshotChange={s.setServiceSnapshot}
        />

        <div className="pe-control-strip">
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <HostShellNav compact />
            <nav className="pe-mode-tabs" role="tablist" aria-label="导贴文工作流模式">
              {(
                [
                  { id: 'directory-batch', label: '目录表批量', tid: 'pe-tab-directory-batch' },
                  { id: 'post-backfill', label: '贴文回填', tid: 'pe-tab-post-backfill' },
                  { id: 'quick-export', label: '即时采集', tid: 'pe-tab-quick-export' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={s.workflowMode === tab.id}
                  data-testid={tab.tid}
                  className={`pe-mode-tab ${s.workflowMode === tab.id ? 'is-active' : ''}`}
                  onClick={() => {
                    s.setWorkflowMode(tab.id);
                    s.setSelectedWfPresetId('');
                    s.setShowPresetSaveBox(false);
                    setWfMenuOpen(false);
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
          </div>

          <div className="pe-strip-telemetry">
            <div className="pe-wf-wrap" ref={wfWrapRef}>
              <button
                type="button"
                data-testid="pe-workflow-preset-toggle-save"
                className={`wb-btn pe-btn-xs ${selectedWfPreset ? 'is-active' : ''}`}
                onClick={() => setWfMenuOpen((v) => !v)}
              >
                {selectedWfPreset ? selectedWfPreset.name : '工作流预设'} ▾
              </button>

              {wfMenuOpen ? (
                <div className="pe-wf-popover" data-testid="pe-workflow-preset-strip">
                  {s.workflowPresetsForMode.length === 0 ? (
                    <div className="pe-hint" style={{ padding: '4px 6px' }}>
                      暂无预设
                    </div>
                  ) : (
                    <div className="pe-wf-pop-list">
                      {s.workflowPresetsForMode.map((wp) => (
                        <button
                          key={wp.id}
                          type="button"
                          data-testid={`pe-wf-chip-${wp.id}`}
                          className={`pe-wf-pop-item ${s.selectedWfPresetId === wp.id ? 'is-active' : ''}`}
                          onClick={() => {
                            s.applyWorkflowPreset(wp);
                            setWfMenuOpen(false);
                          }}
                        >
                          <span>{wp.name}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {s.selectedWfPresetId ? (
                    <div className="pe-wf-pop-actions">
                      <button
                        type="button"
                        className="wb-btn pe-btn-xs"
                        onClick={() => void s.handleSaveWorkflowPreset(true)}
                      >
                        更新当前
                      </button>
                      <button
                        type="button"
                        data-testid="pe-workflow-preset-delete"
                        className="wb-btn pe-btn-xs"
                        onClick={() => void s.handleDeleteWorkflowPreset()}
                      >
                        删除
                      </button>
                    </div>
                  ) : null}

                  <div className="pe-wf-pop-save">
                    <input
                      type="text"
                      className="wb-input pe-compact-input pe-wf-save-input"
                      placeholder="保存当前配置名称..."
                      value={s.newWfPresetName}
                      onChange={(e) => s.setNewWfPresetName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void s.handleSaveWorkflowPreset(false);
                      }}
                    />
                    <button
                      type="button"
                      data-testid="pe-workflow-preset-save"
                      className="wb-btn pe-btn-xs pe-wf-save-btn"
                      onClick={() => void s.handleSaveWorkflowPreset(false)}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <span
              data-testid="pe-telemetry-ocr"
              className="pe-telemetry-chip pe-mono"
              title={
                lensReadyCount > 0
                  ? `Google Lens 已就绪 ${lensReadyCount} 节点，图文与视频帧 OCR 将走 Lens 优先通道`
                  : 'Google Lens 当前未就绪，如需图片 OCR 请在载体矩阵中开启 Lens'
              }
            >
              <span className={`pe-dot-micro ${lensReadyCount > 0 ? 'dot-ok' : 'dot-warn'}`} />
              <span>Lens {lensReadyCount}</span>
            </span>

            <span
              data-testid="pe-telemetry-ai-studio"
              className="pe-telemetry-chip pe-mono"
              title={
                aiStudioReadyCount > 0
                  ? `AI Studio 已就绪 ${aiStudioReadyCount} 节点，可用于高质量正文/音频翻译`
                  : usesAiStudio
                    ? '当前已选 AI Studio 翻译但无就绪节点，执行时请先在载体矩阵开启 AI Studio'
                    : 'AI Studio 载体未开启（可选，用于批量翻译）'
              }
            >
              <span
                className={`pe-dot-micro ${
                  aiStudioReadyCount > 0 ? 'dot-ok' : usesAiStudio ? 'dot-warn' : 'dot-neutral'
                }`}
              />
              <span>AI {aiStudioReadyCount}</span>
            </span>

            <span
              data-testid="pe-telemetry-audio"
              className="pe-telemetry-chip pe-mono"
              title={
                audioPipelineReady
                  ? `Colab (${colabReadyCount}) + NotebookLM (${notebookLmReadyCount}) 已同时就绪，将执行云端音频转录`
                  : `Colab (${colabReadyCount}) + NotebookLM (${notebookLmReadyCount}) 未同时就绪，音频转录与翻译将默认留空`
              }
            >
              <span className={`pe-dot-micro ${audioPipelineReady ? 'dot-ok' : 'dot-neutral'}`} />
              <span>
                音频:{' '}
                {audioPipelineReady
                  ? `Colab+NLM ${colabReadyCount}+${notebookLmReadyCount}`
                  : '留空'}
              </span>
            </span>

            <span className="pe-telemetry-chip">
              <span
                className={`pe-dot-micro ${s.runtime?.sheetsStatus.authorized ? 'dot-ok' : 'dot-warn'}`}
              />
              <span>{s.runtime?.sheetsStatus.authorized ? 'Sheets 已连' : 'Sheets 未授权'}</span>
            </span>

            <span className="pe-telemetry-chip pe-mono">在线 {onlineCarrierCount}</span>

            <button
              type="button"
              data-testid="pe-open-tasks-btn"
              className="wb-btn pe-btn-xs"
              onClick={() => setTaskDrawerOpen(true)}
            >
              {runningJobsCount > 0 ? (
                <span className="pe-dot-micro dot-ok dot-pulse" />
              ) : errorJobsCount > 0 ? (
                <span className="pe-dot-micro dot-err" />
              ) : null}
              <span className="pe-mono">任务记录 ({jobs.length})</span>
            </button>

            <button
              type="button"
              data-testid="pe-switch-library-btn"
              className="wb-btn wb-btn-primary pe-btn-xs"
              title="返回全平台贴文库"
              onClick={onSwitchToLibrary}
            >
              返回贴文库
            </button>
          </div>
        </div>
      </div>

      {s.banner ? (
        <div
          className={`pe-banner ${
            s.banner.kind === 'ok'
              ? 'pe-banner-ok'
              : s.banner.kind === 'warn'
                ? 'pe-banner-warn'
                : 'pe-banner-err'
          }`}
        >
          <span>{s.banner.text}</span>
          <button type="button" className="wb-btn pe-btn-xs" onClick={() => s.setBanner(null)}>
            关闭
          </button>
        </div>
      ) : null}

      <div className="pe-workspace">
        <div className="pe-left-pane pe-left-surface">
          {s.workflowMode === 'quick-export' ? (
            <ManualExportPanel
              quickPlatform={s.quickPlatform}
              quickMode={s.quickMode}
              quickUrlsText={s.quickUrlsText}
              quickAutoDetected={s.quickAutoDetected}
              quickLimitMode={s.quickLimitMode}
              quickRecentDays={s.quickRecentDays}
              quickMaxCount={s.quickMaxCount}
              quickOnlyReels={s.quickOnlyReels}
              quickMinLikes={s.quickMinLikes}
              quickDuplicatePolicy={s.quickDuplicatePolicy}
              enrich={s.enrich}
              audioPipelineReady={audioPipelineReady}
              colabReadyCount={colabReadyCount}
              notebookLmReadyCount={notebookLmReadyCount}
              aiStudioReadyCount={aiStudioReadyCount}
              sheetsUrl={s.sheetsUrl}
              fieldEntries={s.fieldEntries}
              presets={s.presetList}
              selectedPresetId={s.presetId}
              onChangePlatform={s.setQuickPlatform}
              onChangeMode={s.setQuickMode}
              onChangeUrlsText={s.handleQuickUrlsChange}
              onClearAutoDetected={() => s.setQuickAutoDetected(false)}
              onChangeLimitMode={s.setQuickLimitMode}
              onChangeRecentDays={s.setQuickRecentDays}
              onChangeMaxCount={s.setQuickMaxCount}
              onToggleOnlyReels={s.setQuickOnlyReels}
              onChangeMinLikes={s.setQuickMinLikes}
              onChangeDuplicatePolicy={s.setQuickDuplicatePolicy}
              onChangeEnrich={(patch) => s.setEnrich((prev) => ({ ...prev, ...patch }))}
              onChangeSheetsUrl={s.setSheetsUrl}
              onChangeFieldEntries={s.setFieldEntries}
              onSelectPreset={s.handleSelectColumnPreset}
              onSavePreset={s.handleSaveColumnPreset}
            />
          ) : (
            <TableAutomationPanel
              mode={s.workflowMode}
              busy={s.busy}
              inspecting={s.inspecting}
              dir={s.dirState}
              bkf={s.bkfState}
              enrich={s.enrich}
              audioPipelineReady={audioPipelineReady}
              colabReadyCount={colabReadyCount}
              notebookLmReadyCount={notebookLmReadyCount}
              aiStudioReadyCount={aiStudioReadyCount}
              fieldEntries={s.fieldEntries}
              presets={s.presetList}
              selectedPresetId={s.presetId}
              onUpdateDir={(patch) => s.setDirState((prev) => ({ ...prev, ...patch }))}
              onUpdateDirColMap={s.updateDirColMap}
              onUpdateBkf={(patch) => s.setBkfState((prev) => ({ ...prev, ...patch }))}
              onInspectSheet={s.handleInspectSheet}
              onApplyBackfillScenario={s.handleApplyBackfillScenario}
              onChangeEnrich={(patch) => s.setEnrich((prev) => ({ ...prev, ...patch }))}
              onChangeFieldEntries={s.setFieldEntries}
              onSelectPreset={s.handleSelectColumnPreset}
              onSavePreset={s.handleSaveColumnPreset}
            />
          )}
        </div>

        <ResultsPanel
          jobs={jobs}
          selectedJobId={s.selectedJobId}
          activeJob={s.activeJob}
          queueSummary={s.runtime?.queueSummary ?? null}
          posts={s.postsPage.posts}
          totalPosts={s.postsPage.total}
          postsOffset={s.postsOffset}
          previewColumns={s.previewColumns}
          sheetsUrl={s.sheetsUrl}
          busy={s.busy}
          retryingJobId={s.retryingJobId}
          onRefresh={() => s.refreshAll(s.selectedJobId || undefined)}
          onSelectJob={s.handleSelectJob}
          onStopJob={s.handleStopJob}
          onDeleteJob={s.handleDeleteJob}
          onRetryFailedJob={s.handleRetryFailedJob}
          onPageChange={s.handlePageChange}
          onCopyTsv={s.handleCopyTsv}
          onDownload={s.handleDownload}
          onChangeSheetsUrl={s.setSheetsUrl}
          onManualWriteSheets={s.handleManualWriteSheets}
        />
      </div>

      <footer className="pe-bottom-dock">
        {showLogs ? (
          <div className="pe-log-drawer">
            <div className="pe-section-head">
              <span className="pe-subhead pe-mono">运行日志 ({logs.length})</span>
              <button type="button" className="wb-btn pe-btn-xs" onClick={() => setShowLogs(false)}>
                收起
              </button>
            </div>
            <div className="pe-log-box">
              {logs.length === 0 ? (
                <div className="pe-hint">暂无运行日志</div>
              ) : (
                logs.map((log, idx) => (
                  <div key={log.id ?? idx}>
                    [{formatLogTime(log)}] [{(log.level ?? 'info').toUpperCase()}] {log.message}
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        <div className="pe-bottom-bar">
          <div className="pe-bottom-stats pe-mono">
            <span>{bottomSummaryText}</span>
            <span>结果 {totalExtractedPosts} 条</span>
            <button
              type="button"
              className={`wb-btn pe-btn-xs ${showLogs ? 'is-active' : ''}`}
              onClick={() => setShowLogs((v) => !v)}
            >
              日志 ({logs.length})
            </button>
          </div>

          <div className="pe-bottom-actions">
            {s.workflowMode === 'directory-batch' ? (
              <button
                type="button"
                data-testid="pe-start-directory-batch"
                className="pe-cta-primary"
                disabled={s.busy}
                onClick={() => void s.handleStartDirectoryBatch()}
              >
                {s.busy ? '调度中...' : '启动批量采集'}
              </button>
            ) : s.workflowMode === 'post-backfill' ? (
              <button
                type="button"
                data-testid="pe-start-backfill"
                className="pe-cta-primary"
                disabled={s.busy}
                onClick={() => void s.handleStartPostBackfill()}
              >
                {s.busy ? '调度中...' : '启动精准回填'}
              </button>
            ) : (
              <button
                type="button"
                data-testid="pe-start-quick-export"
                className="pe-cta-primary"
                disabled={s.busy}
                onClick={() => void s.handleStartQuickExport()}
              >
                {s.busy ? '启动中...' : '启动即时采集'}
              </button>
            )}
          </div>
        </div>
      </footer>

      <LegacyTaskDrawer
        open={taskDrawerOpen}
        jobs={jobs}
        selectedJobId={s.selectedJobId}
        queueSummary={s.runtime?.queueSummary ?? null}
        busy={s.busy}
        clearingCompleted={s.clearingCompleted}
        retryingJobId={s.retryingJobId}
        onClose={() => setTaskDrawerOpen(false)}
        onRefresh={() => s.refreshAll(s.selectedJobId || undefined)}
        onClearCompleted={s.handleClearCompletedJobs}
        onSelectJob={(jobId) => {
          s.handleSelectJob(jobId);
          setTaskDrawerOpen(false);
        }}
        onStopJob={s.handleStopJob}
        onDeleteJob={s.handleDeleteJob}
        onRetryFailedJob={s.handleRetryFailedJob}
      />

      <ServicePreflightModal
        open={Boolean(s.preflightModal)}
        title={s.preflightModal?.title ?? ''}
        subtitle={s.preflightModal?.subtitle}
        result={s.preflightModal?.result ?? null}
        servicesNeeded={s.preflightModal?.servicesNeeded ?? []}
        presetsStorageKey={CARRIER_SCHEMES_STORAGE_KEY}
        preflightInput={s.preflightModal?.input ?? null}
        onClose={s.closePreflightModal}
        onConfirmLaunch={() => void s.confirmPreflightModal()}
        onSkipOptionalLaunch={() => void s.confirmPreflightModal()}
      />
    </div>
  );
}
