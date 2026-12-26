import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import {
  fetchLibraryDockSummary,
  type LibraryDirectoryRecord,
  type LibraryDockSummary,
  type LibraryPreIndexStatus,
  type LibraryRequestMetrics,
} from './library-api.js';
import { IconAlert, IconChevronRight, IconRefresh } from './library-icons.js';
import { stopQuickImportJobApi, type QuickImportJobRecord } from './library-group-import-api.js';
import {
  formatWriteStageLabel,
  stopWriteBatchApi,
  type WriteBatchRecord,
} from './library-write-api.js';
import { countReadyNodes, getClient } from './types.js';

export interface LibraryBottomBarProps {
  readonly activeDirectory: LibraryDirectoryRecord | null;
  readonly preIndex: LibraryPreIndexStatus | null;
  readonly activeWriteBatch: WriteBatchRecord | null;
  readonly activeGroupJob?: QuickImportJobRecord | null;
  readonly latestCompletedGroupJob?: QuickImportJobRecord | null;
  readonly latestNewlyAddedBatch: WriteBatchRecord | null;
  readonly latestBackfillBatch?: WriteBatchRecord | null;
  readonly activeLegacyTaskCount: number;
  readonly activeLegacyStageSummary: string | null;
  readonly latestInstantCrawlCount?: number;
  readonly latestInstantJobId?: string | null;
  readonly pendingIssueCount: number;
  readonly metrics: LibraryRequestMetrics | null;
  readonly toastMsg: string | null;
  readonly dockSummary?: LibraryDockSummary | null;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onPauseWriteBatch: (batchId: string) => void;
  readonly onStopWriteBatch?: (batchId: string) => void;
  readonly onStopGroupJob?: (jobId: string) => void;
  readonly onNotify?: (msg: string) => void;
  readonly onRefreshTasks?: () => void;
  readonly onOpenNewlyAdded: (batch: WriteBatchRecord) => void;
  readonly onOpenGroupResults?: (job: QuickImportJobRecord) => void;
  readonly onContinueHistory?: (job: QuickImportJobRecord) => void;
  readonly onBackfillMissingTranslation?: (job: QuickImportJobRecord) => void;
  readonly onOpenBackfilled?: (batch: WriteBatchRecord) => void;
  readonly onOpenInstantCrawlView?: (jobId?: string) => void;
  readonly onOpenTasks: () => void;
}

function isValidDockSummary(raw: unknown): raw is LibraryDockSummary {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Partial<LibraryDockSummary>;
  return (
    typeof r.running === 'boolean' &&
    Boolean(r.carriers) &&
    typeof r.carriers?.googleLens === 'number' &&
    Boolean(r.crawl) &&
    Boolean(r.ocr) &&
    Boolean(r.audio) &&
    Boolean(r.translation) &&
    Boolean(r.write)
  );
}

function shouldRefreshDockForSseEvent(ev: unknown): boolean {
  if (!ev || typeof ev !== 'object') return false;
  const rec = ev as { reason?: unknown };
  const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
  if (!reason) return false;
  if (reason.startsWith('/api/plugins/post-exporter/library/')) return false;
  return (
    reason.includes('post-exporter-write-updated') ||
    reason.includes('post-exporter-library-updated') ||
    reason.includes('post-exporter-preindex-updated') ||
    reason === 'plugin:post-exporter' ||
    reason.includes('browser-services') ||
    reason.includes('_services/') ||
    reason.startsWith('plugins:')
  );
}

function formatDockStageNames(stages: readonly string[]): string {
  if (stages.length === 0) return '执行中';
  const labels: string[] = [];
  for (const s of stages) {
    if (s === 'crawl') labels.push('采集');
    else if (s === 'ocr') labels.push('OCR');
    else if (s === 'audio') labels.push('音频');
    else if (s === 'translate') labels.push('翻译');
    else if (s === 'write') labels.push('写表');
  }
  return labels.length > 0 ? labels.join('+') : '执行中';
}

function buildDockCountersText(dock: LibraryDockSummary | null): string {
  if (!dock || !dock.running) return '';
  const parts: string[] = [];
  if (dock.crawl.pagesTotal > 0 || dock.crawl.postsCaptured > 0) {
    parts.push(
      dock.crawl.pagesTotal > 0
        ? `采集 ${dock.crawl.pagesDone}/${dock.crawl.pagesTotal} 页`
        : `采集 ${dock.crawl.postsCaptured} 贴`,
    );
  }
  if (dock.ocr.total > 0 || dock.ocr.done > 0) {
    parts.push(`OCR ${dock.ocr.done}/${dock.ocr.total}`);
  }
  if (dock.audio.total > 0 || dock.audio.done > 0) {
    parts.push(`音频 ${dock.audio.done}/${dock.audio.total}`);
  }
  if (dock.translation.total > 0 || dock.translation.done > 0) {
    parts.push(`翻译 ${dock.translation.done}/${dock.translation.total}`);
  }
  if (dock.write.total > 0 || dock.write.done > 0) {
    parts.push(`写表 ${dock.write.done}/${dock.write.total}`);
  } else if (dock.write.chunksTotal > 0) {
    parts.push(`写表 ${dock.write.chunksDone}/${dock.write.chunksTotal} 分片`);
  }
  return parts.join(' · ');
}

export function LibraryBottomBar({
  activeDirectory,
  preIndex,
  activeWriteBatch,
  activeGroupJob = null,
  latestCompletedGroupJob = null,
  latestNewlyAddedBatch,
  latestBackfillBatch = null,
  activeLegacyTaskCount,
  activeLegacyStageSummary,
  latestInstantCrawlCount = 0,
  latestInstantJobId = null,
  pendingIssueCount,
  metrics,
  toastMsg,
  dockSummary: dockSummaryProp,
  serviceSnapshot = null,
  onPauseWriteBatch,
  onStopWriteBatch,
  onStopGroupJob,
  onNotify,
  onRefreshTasks,
  onOpenNewlyAdded,
  onOpenGroupResults,
  onOpenBackfilled,
  onOpenInstantCrawlView,
  onOpenTasks,
}: LibraryBottomBarProps): ReactElement {
  const [fetchedDock, setFetchedDock] = useState<LibraryDockSummary | null>(null);
  const [stopping, setStopping] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeDirId = activeDirectory?.id ?? null;
  const dockReqSeqRef = useRef(0);
  const activeDirIdRef = useRef<string | null>(activeDirId);
  activeDirIdRef.current = activeDirId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dockReqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    dockReqSeqRef.current += 1;
  }, [activeDirId]);

  const refreshDockSummary = useCallback(async () => {
    if (dockSummaryProp !== undefined || !getClient()) return;
    const seq = (dockReqSeqRef.current += 1);
    const requestedDirId = activeDirId;
    try {
      const res = await fetchLibraryDockSummary(requestedDirId);
      if (
        !mountedRef.current ||
        seq !== dockReqSeqRef.current ||
        activeDirIdRef.current !== requestedDirId
      ) {
        return;
      }
      if (isValidDockSummary(res)) {
        setFetchedDock(res);
      }
    } catch {
      // non-fatal
    }
  }, [dockSummaryProp, activeDirId]);

  useEffect(() => {
    if (dockSummaryProp !== undefined) return;
    void refreshDockSummary();
  }, [
    dockSummaryProp,
    refreshDockSummary,
    activeWriteBatch?.id,
    activeWriteBatch?.status,
    activeWriteBatch?.updatedAtMs,
    activeGroupJob?.id,
    activeGroupJob?.status,
    activeGroupJob?.updatedAtMs,
    preIndex?.running,
    activeLegacyTaskCount,
  ]);

  useEffect(() => {
    if (dockSummaryProp !== undefined) return;
    const client = getClient();
    if (!client || typeof client.subscribeEvents !== 'function') return;
    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleFetch = () => {
      if (disposed) return;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!disposed) void refreshDockSummary();
      }, 120);
    };
    const unsub = client.subscribeEvents(
      (ev) => {
        if (shouldRefreshDockForSseEvent(ev)) {
          scheduleFetch();
        }
      },
      { topics: ['plugins', 'runtime-summary'], debounceMs: 0 },
    );
    return () => {
      disposed = true;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      unsub();
    };
  }, [dockSummaryProp, refreshDockSummary]);

  const effectiveDock = dockSummaryProp !== undefined ? dockSummaryProp : fetchedDock;

  const nextRetryAtMs =
    effectiveDock?.nextRetryAtMs ?? activeWriteBatch?.telemetry.nextRetryAtMs ?? null;
  const waitingService =
    effectiveDock?.waitingService ?? activeWriteBatch?.telemetry.enrich.waitingService ?? null;
  const waitingReason =
    effectiveDock?.waitingReason ??
    activeWriteBatch?.telemetry.waitingReason ??
    activeGroupJob?.waitingReason ??
    null;

  const needsCountdownTick = Boolean(
    (nextRetryAtMs !== null && nextRetryAtMs > nowMs) ||
    (waitingService && (effectiveDock?.running || activeWriteBatch)),
  );
  useEffect(() => {
    if (!needsCountdownTick) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [needsCountdownTick]);

  const retrySec =
    effectiveDock?.cooldownRemainingSec !== null &&
    effectiveDock?.cooldownRemainingSec !== undefined &&
    effectiveDock.cooldownRemainingSec > 0
      ? effectiveDock.cooldownRemainingSec
      : nextRetryAtMs !== null && nextRetryAtMs > nowMs
        ? Math.max(1, Math.ceil((nextRetryAtMs - nowMs) / 1000))
        : null;

  const carriers = effectiveDock?.carriers ?? {
    googleLens: countReadyNodes(serviceSnapshot, 'google-lens'),
    colab: countReadyNodes(serviceSnapshot, 'colab'),
    notebooklm: countReadyNodes(serviceSnapshot, 'notebooklm'),
    aiStudio: countReadyNodes(serviceSnapshot, 'ai-studio'),
  };

  const dockCountersText = buildDockCountersText(effectiveDock);
  const stoppableGroupId = activeGroupJob?.id ?? effectiveDock?.activeGroupJobId ?? null;
  const stoppableWriteId =
    activeWriteBatch?.id ??
    effectiveDock?.activeBackfillBatchId ??
    effectiveDock?.activeWriteBatchId ??
    null;

  const handleStopClick = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (stoppableGroupId) {
        if (onStopGroupJob) onStopGroupJob(stoppableGroupId);
        else {
          await stopQuickImportJobApi(stoppableGroupId);
          onNotify?.('已请求停止当前导新任务');
          onRefreshTasks?.();
        }
      } else if (stoppableWriteId) {
        if (onStopWriteBatch) onStopWriteBatch(stoppableWriteId);
        else {
          await stopWriteBatchApi(stoppableWriteId);
          onNotify?.('已请求停止当前批次');
          onRefreshTasks?.();
        }
      }
      void refreshDockSummary();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const isAnyRunning = Boolean(
    effectiveDock?.running ||
    activeGroupJob ||
    activeWriteBatch ||
    preIndex?.running ||
    activeLegacyTaskCount > 0,
  );

  return (
    <footer className="pl-footer pl-footer-dock" data-testid="pl-bottom-bar">
      <div className="pl-footer-group">
        {activeGroupJob ? (
          <span
            className="pl-footer-status-wrap pl-state-ok"
            data-testid="pl-footer-active-group-job"
          >
            <IconRefresh spinning />
            <span className="pl-footer-stage-pill">
              {effectiveDock?.running && effectiveDock.activeStages.length > 0
                ? formatDockStageNames(effectiveDock.activeStages)
                : '采集'}
            </span>
            <span className="pl-footer-status-text">
              {activeGroupJob.groupNameSnapshot
                ? `常导组 ${activeGroupJob.groupNameSnapshot}`
                : '批量导新'}{' '}
              · {activeGroupJob.summary.completedCount}/{activeGroupJob.summary.executableCount} 页
            </span>
            {dockCountersText ? (
              <span className="pl-footer-counters" data-testid="pl-footer-dock-counters">
                {dockCountersText}
              </span>
            ) : null}
            {waitingReason ? <span className="pl-footer-wait">{waitingReason}</span> : null}
          </span>
        ) : activeWriteBatch ? (
          <span className="pl-footer-status-wrap pl-state-ok" data-testid="pl-footer-active-write">
            <IconRefresh spinning={activeWriteBatch.status === 'running'} />
            <span className="pl-footer-stage-pill">
              {effectiveDock?.running && effectiveDock.activeStages.length > 0
                ? formatDockStageNames(effectiveDock.activeStages)
                : formatWriteStageLabel(activeWriteBatch.currentStage)}
            </span>
            <span className="pl-footer-status-text">
              {activeWriteBatch.pageName}
              {activeWriteBatch.mode === 'targeted_backfill' ? ' · 补齐' : ''} (
              {activeWriteBatch.telemetry.currentStepNumber}/{activeWriteBatch.telemetry.totalSteps}
              )
            </span>
            {dockCountersText ? (
              <span className="pl-footer-counters" data-testid="pl-footer-dock-counters">
                {dockCountersText}
              </span>
            ) : null}
            {waitingService || waitingReason || retrySec !== null ? (
              <span className="pl-footer-wait" data-testid="pl-footer-waiting">
                {waitingService ? `等待 ${waitingService}` : waitingReason || ''}
                {(waitingService || waitingReason) && retrySec !== null ? ' · ' : ''}
                {retrySec !== null ? `冷却 ${retrySec}s` : ''}
              </span>
            ) : null}
            {activeWriteBatch.status === 'running' && !activeWriteBatch.telemetry.pauseRequested ? (
              <button
                type="button"
                className="pl-btn pl-btn-ghost pl-btn-sm"
                data-testid="pl-footer-pause-btn"
                onClick={() => onPauseWriteBatch(activeWriteBatch.id)}
              >
                暂停
              </button>
            ) : null}
          </span>
        ) : effectiveDock?.running ? (
          <span className="pl-footer-status-wrap pl-state-ok" data-testid="pl-footer-active-dock">
            <IconRefresh spinning />
            <span className="pl-footer-stage-pill">
              {formatDockStageNames(effectiveDock.activeStages)}
            </span>
            {effectiveDock.activeTaskLabel ? (
              <span className="pl-footer-status-text">{effectiveDock.activeTaskLabel}</span>
            ) : null}
            {dockCountersText ? (
              <span className="pl-footer-counters" data-testid="pl-footer-dock-counters">
                {dockCountersText}
              </span>
            ) : null}
            {waitingService || waitingReason || retrySec !== null ? (
              <span className="pl-footer-wait" data-testid="pl-footer-waiting">
                {waitingService ? `等待 ${waitingService}` : waitingReason || ''}
                {(waitingService || waitingReason) && retrySec !== null ? ' · ' : ''}
                {retrySec !== null ? `冷却 ${retrySec}s` : ''}
              </span>
            ) : null}
          </span>
        ) : preIndex?.running ? (
          <span className="pl-footer-status-wrap pl-state-ok">
            <IconRefresh spinning />
            <span className="pl-footer-status-text">
              后台索引：{preIndex.currentPageName || '准备中'} ({preIndex.processedPages}/
              {preIndex.totalTargetPages})
            </span>
          </span>
        ) : activeLegacyTaskCount > 0 ? (
          <span className="pl-footer-status-wrap pl-state-ok">
            <IconRefresh spinning />
            <span className="pl-footer-status-text">
              {activeLegacyStageSummary || '旧版任务运行中...'}
            </span>
          </span>
        ) : (
          <span className="pl-footer-status-text">
            本地索引 {activeDirectory?.indexedPageCount ?? 0} /{' '}
            {activeDirectory?.linkedPageCount ?? 0} 个关联专页 ·{' '}
            {(activeDirectory?.totalCachedPosts ?? 0).toLocaleString('en-US')} 条贴文
          </span>
        )}

        {isAnyRunning && (stoppableGroupId || stoppableWriteId) ? (
          <>
            <span className="pl-hotjoin-tag">并发运行中</span>
            <button
              type="button"
              className="pl-btn pl-btn-ghost pl-btn-sm pl-footer-stop-btn"
              data-testid="pl-footer-stop-btn"
              disabled={stopping}
              onClick={() => void handleStopClick()}
            >
              {stopping ? '停止中…' : '停止'}
            </button>
          </>
        ) : null}

        {!activeWriteBatch &&
        !activeGroupJob &&
        latestInstantCrawlCount > 0 &&
        onOpenInstantCrawlView ? (
          <button
            type="button"
            className="pl-footer-link pl-state-ok"
            data-testid="pl-footer-instant-crawl-btn"
            onClick={() => onOpenInstantCrawlView(latestInstantJobId ?? undefined)}
          >
            查看本次采集 {latestInstantCrawlCount} 条 →
          </button>
        ) : null}

        {latestBackfillBatch &&
        onOpenBackfilled &&
        !activeWriteBatch &&
        (latestBackfillBatch.backfillSummary?.backfilledPostIds.length ?? 0) > 0 ? (
          <button
            type="button"
            className="pl-footer-link pl-state-ok"
            data-testid="pl-footer-backfill-view-btn"
            onClick={() => onOpenBackfilled(latestBackfillBatch)}
          >
            查看本次回填 ({latestBackfillBatch.backfillSummary?.backfilledPostIds.length ?? 0})
          </button>
        ) : null}
        {latestCompletedGroupJob && onOpenGroupResults && !activeGroupJob && !activeWriteBatch ? (
          <button
            type="button"
            className="pl-footer-link pl-state-ok"
            data-testid="pl-footer-group-results-btn"
            onClick={() => onOpenGroupResults(latestCompletedGroupJob)}
          >
            查看本次新增 {latestCompletedGroupJob.summary.confirmedAppendTotal} 条
          </button>
        ) : null}
        {latestNewlyAddedBatch &&
        !activeWriteBatch &&
        !activeGroupJob &&
        !(latestCompletedGroupJob && onOpenGroupResults) &&
        !latestNewlyAddedBatch.parentGroupJobId ? (
          <button
            type="button"
            className="pl-footer-link pl-state-ok"
            data-testid="pl-footer-newly-added-btn"
            onClick={() => onOpenNewlyAdded(latestNewlyAddedBatch)}
          >
            查看本次新增 ({latestNewlyAddedBatch.newlyAddedPostIds.length})
          </button>
        ) : null}
        {toastMsg ? (
          <span className="pl-footer-status-text" style={{ color: 'var(--pl-green)' }}>
            · {toastMsg}
          </span>
        ) : null}
      </div>

      <div className="pl-footer-group">
        {isAnyRunning ? (
          <span
            className="pl-footer-carriers"
            data-testid="pl-footer-carriers"
            title={`在线就绪载体：Google Lens ${carriers.googleLens} · Colab ${carriers.colab} · NotebookLM ${carriers.notebooklm} · AI Studio ${carriers.aiStudio}`}
          >
            载体：Lens {carriers.googleLens} · Colab {carriers.colab} · AI {carriers.aiStudio}
          </span>
        ) : null}
        {metrics ? (
          <span
            data-testid="pl-footer-req-summary"
            className="pl-footer-metrics-hide-narrow"
            title="本次会话实际发起的云端接口统计"
            style={{ color: 'var(--pl-muted)' }}
          >
            Sheets 读 {metrics.sheetsReadRequests} · 写 {metrics.sheetsWriteRequests}
          </span>
        ) : null}
        {pendingIssueCount > 0 ? (
          <button
            type="button"
            className="pl-footer-link pl-state-warn"
            data-testid="pl-footer-pending-badge"
            onClick={onOpenTasks}
          >
            <IconAlert /> {pendingIssueCount} 条待处理
          </button>
        ) : null}
        <button
          type="button"
          className="pl-footer-link"
          data-testid="pl-footer-task-detail-btn"
          onClick={onOpenTasks}
        >
          <span>执行详情</span>
          <IconChevronRight />
        </button>
      </div>
    </footer>
  );
}
