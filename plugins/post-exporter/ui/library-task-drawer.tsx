import { useEffect, useState, type ReactElement } from 'react';
import { getClient } from './types.js';
import {
  formatCrawlStopReasonLabel,
  formatTimeHm,
  recoverLibraryCheckpointApi,
  type LibraryPreIndexStatus,
  type LibraryTasksPayload,
} from './library-api.js';
import {
  IconActivity,
  IconAlert,
  IconCheckCircle,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconRefresh,
} from './library-icons.js';
import { formatBackfillFieldGroupLabel } from './library-backfill-api.js';
import { BackfillRowResultsPanel } from './library-backfill-results.js';
import type { QuickImportJobRecord } from './library-group-import-api.js';
import { LibraryGroupTasksSection } from './library-group-tasks-section.js';
import {
  acknowledgeFailedWriteBatchApi,
  canAcknowledgeFailedBatch,
  classifyWriteBatchesAndAttention,
  dismissCompletedWriteSummariesApi,
  formatBatchStatusLabel,
  formatColLetter,
  formatWriteStageLabel,
  keepQuarantineLocalOnlyApi,
  pauseWriteBatchApi,
  reconcileWriteBatchApi,
  resumeRemainingWriteBatchApi,
  retryMasterWriteBatchApi,
  stopWriteBatchApi,
  truncateQuarantineCellApi,
  type OversizeQuarantineRecord,
  type Stage2ASandboxStatus,
  type WriteBatchRecord,
} from './library-write-api.js';

export interface OversizeQuarantineModalProps {
  readonly record: OversizeQuarantineRecord;
  readonly onClose: () => void;
  readonly onUpdated: () => void;
  readonly onLocateRow?: (record: OversizeQuarantineRecord) => void;
  readonly onNotify: (msg: string) => void;
}

export function OversizeQuarantineModal({
  record,
  onClose,
  onUpdated,
  onLocateRow,
  onNotify,
}: OversizeQuarantineModalProps): ReactElement {
  const [busy, setBusy] = useState(false);
  const [confirmTruncate, setConfirmTruncate] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cellCoord = `${formatColLetter(record.colIndex)}${record.sheetRowNumber ?? '?'} · ${record.columnHeader}`;

  const handleCopyFull = async () => {
    await getClient().copyText(record.fullValue);
    onNotify(`已复制完整原文（${record.charLength.toLocaleString('en-US')} 字符）`);
  };

  const handleKeepLocal = async () => {
    if (record.status !== 'quarantined') return;
    setBusy(true);
    setError(null);
    try {
      await keepQuarantineLocalOnlyApi(record.id);
      onNotify('已标记为仅保留本地全文，云端单元格保持原状');
      onUpdated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      onUpdated();
    } finally {
      setBusy(false);
    }
  };

  const handleTruncateWrite = async () => {
    if (record.status !== 'quarantined') return;
    if (!confirmTruncate) {
      setConfirmTruncate(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await truncateQuarantineCellApi(record.id, true);
      onNotify(
        `已按确认截断回写至第 ${res.resolvedRowNumber} 行（≤49,500 字），本地完整原文仍保留`,
      );
      onUpdated();
      onClose();
    } catch (err) {
      setConfirmTruncate(false);
      setError(err instanceof Error ? err.message : String(err));
      onUpdated();
    } finally {
      setBusy(false);
    }
  };

  const quarantineStatusLabel =
    record.status === 'written_truncated'
      ? '已截断回写'
      : record.status === 'resolved_local_only'
        ? '仅保留本地全文'
        : record.status === 'submitting'
          ? '截断回写提交中'
          : record.status === 'pending_review'
            ? '截断待只读核对'
            : '待处理';

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-quarantine-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal pl-modal-sm"
        role="dialog"
        aria-modal="true"
        aria-label="超长字段未写入"
      >
        <div className="pl-modal-head">
          <div>
            <h2 className="pl-modal-title">1 个字段未写入</h2>
            <div className="pl-modal-sub">
              {record.pageName} · {record.subSheetTitle || '贴文库'} · 第{' '}
              {record.sheetRowNumber ?? '待定位'} 行
            </div>
          </div>
          <button type="button" className="pl-btn pl-btn-icon" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body">
          <div className="pl-amber-alert">
            <IconAlert />
            <span>
              {record.columnHeader} 过长，整段无法放入单个单元格（超过 49,500 字符安全阈值）。
            </span>
          </div>

          <div className="pl-kv-grid">
            <div className="pl-kv-row">
              <span className="pl-kv-label">目标单元格</span>
              <span className="pl-kv-val">{cellCoord}</span>
            </div>
            <div className="pl-kv-row">
              <span className="pl-kv-label">原文长度</span>
              <span className="pl-kv-val">{record.charLength.toLocaleString('en-US')} 字符</span>
            </div>
            <div className="pl-kv-row">
              <span className="pl-kv-label">全文状态</span>
              <span className="pl-kv-val pl-state-ok">已保留在本地（{quarantineStatusLabel}）</span>
            </div>
            <div className="pl-kv-row">
              <span className="pl-kv-label">精确贴文 ID</span>
              <span className="pl-kv-val">{record.postId || '无'}</span>
            </div>
          </div>

          {record.status === 'pending_review' || record.status === 'submitting' ? (
            <div className="pl-amber-alert" data-testid="pl-quarantine-in-progress-notice">
              <IconAlert />
              <span>
                {record.lastError ||
                  '当前隔离记录已有截断回写提交或待核对，请回到任务中心点击「仅核对未确认项」，禁止重复提交或切换为仅保留本地。'}
              </span>
            </div>
          ) : null}

          <div style={{ fontSize: 12, color: 'var(--pl-text-2)', lineHeight: 1.6 }}>
            保留本地全文后，可以选择跳过此字段，不会清空原格、不会移动相邻列，也无需重新采集整页。
            如需将前 49,500 字符截断写入子表，请点击下方显式确认（写入前将按精确 ID
            重新定位并校验原值）。
          </div>

          {confirmTruncate ? (
            <div className="pl-amber-alert">
              <IconAlert />
              <span>
                二次确认：截断内容（含提示附注 ≤ 49,500 字，不切断 emoji 代理对）将写入测试副本
                {cellCoord}，本地 SQLite 仍永久保留完整原文。再次点击即可执行。
              </span>
            </div>
          ) : null}

          {error ? (
            <div className="pl-amber-alert" data-testid="pl-quarantine-error-alert">
              <IconAlert />
              <span>{error}</span>
            </div>
          ) : null}
        </div>

        <div className="pl-modal-foot">
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              onClick={() => void handleCopyFull()}
            >
              <IconCopy /> 复制全文
            </button>
            {onLocateRow && record.sheetRowNumber ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                onClick={() => {
                  onLocateRow(record);
                  onClose();
                }}
              >
                定位原行
              </button>
            ) : null}
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {record.status === 'quarantined' ? (
              <>
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={busy}
                  data-testid="pl-quarantine-truncate-btn"
                  onClick={() => void handleTruncateWrite()}
                >
                  {confirmTruncate ? '确认执行截断回写' : '截断回写'}
                </button>
                <button
                  type="button"
                  className="pl-btn pl-btn-primary pl-btn-sm"
                  disabled={busy}
                  data-testid="pl-quarantine-keep-local-btn"
                  onClick={() => void handleKeepLocal()}
                >
                  仅保留本地全文
                </button>
              </>
            ) : (
              <button type="button" className="pl-btn pl-btn-primary pl-btn-sm" onClick={onClose}>
                关闭
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface Stage2ATaskDrawerProps {
  readonly directoryId: string | null;
  readonly tasks: LibraryTasksPayload | null;
  readonly sandbox: Stage2ASandboxStatus | null;
  readonly writeBatches: readonly WriteBatchRecord[];
  readonly quickImportJobs?: readonly QuickImportJobRecord[];
  readonly quarantineRecords: readonly OversizeQuarantineRecord[];
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onStopPreIndex: () => void;
  readonly onOpenNewlyAdded: (batch: WriteBatchRecord) => void;
  readonly onOpenGroupResults?: (job: QuickImportJobRecord) => void;
  readonly onContinueHistory?: (job: QuickImportJobRecord) => void;
  readonly onBackfillMissingTranslation?: (job: QuickImportJobRecord) => void;
  readonly onOpenBackfilled?: (batch: WriteBatchRecord) => void;
  readonly onLocateBackfillRow?: (target: {
    readonly pageId: string;
    readonly pageName: string;
    readonly sourceRecordId: string;
    readonly postId: string;
    readonly sheetRowNumber: number | null;
  }) => void;
  readonly onLocateQuarantineRow?: (record: OversizeQuarantineRecord) => void;
  readonly onSwitchToLegacy: () => void;
  readonly onNotify: (msg: string) => void;
}

export function Stage2ATaskDrawer({
  directoryId,
  tasks,
  sandbox,
  writeBatches,
  quickImportJobs = [],
  quarantineRecords,
  onClose,
  onRefresh,
  onStopPreIndex,
  onOpenNewlyAdded,
  onOpenGroupResults,
  onContinueHistory,
  onBackfillMissingTranslation,
  onOpenBackfilled,
  onLocateBackfillRow,
  onLocateQuarantineRow,
  onSwitchToLegacy,
  onNotify,
}: Stage2ATaskDrawerProps): ReactElement {
  const [showCompleted, setShowCompleted] = useState(false);
  const [showResolvedQuarantine, setShowResolvedQuarantine] = useState(false);
  const [expandedBackfillBatchIds, setExpandedBackfillBatchIds] = useState<Record<string, boolean>>(
    {},
  );
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
  const [controlBusyBatchId, setControlBusyBatchId] = useState<string | null>(null);
  const [selectedQuarantineId, setSelectedQuarantineId] = useState<string | null>(null);
  const selectedQuarantine = selectedQuarantineId
    ? (quarantineRecords.find((q) => q.id === selectedQuarantineId) ?? null)
    : null;
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());

  const classified = classifyWriteBatchesAndAttention(writeBatches, quarantineRecords);
  const activeWriteBatch = classified.activeBatch;
  const pendingWriteBatches = classified.pendingBatches;
  const completedWriteBatches = classified.completedBatches;
  const groupJobIds = new Set(quickImportJobs.map((j) => j.id));
  const orphanGroupChildBatches = (classified.groupChildBatches ?? []).filter(
    (b) =>
      b.parentGroupJobId &&
      !groupJobIds.has(b.parentGroupJobId) &&
      (b.status === 'running' ||
        b.status === 'pending_review' ||
        b.status === 'partial' ||
        b.subsheetStatus === 'pending_review' ||
        b.masterStatus === 'pending_review'),
  );
  const openQuarantine = classified.openQuarantine;
  const resolvedQuarantine = classified.resolvedQuarantine;

  const hasLiveCountdown =
    Boolean(activeWriteBatch) ||
    pendingWriteBatches.some((b) => Boolean(b.telemetry.nextRetryAtMs));

  useEffect(() => {
    if (!hasLiveCountdown) return;
    const id = setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasLiveCountdown]);

  const activeLegacyTasks = tasks?.activeTasks ?? [];
  const preIndex = tasks?.preIndexStatus ?? null;

  const runBatchAction = async (batchId: string, fn: () => Promise<void>) => {
    setBusyBatchId(batchId);
    try {
      await fn();
      setDetailRefreshTick((n) => n + 1);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId(null);
    }
  };

  const runControlAction = async (batchId: string, fn: () => Promise<void>) => {
    setControlBusyBatchId(batchId);
    try {
      await fn();
      setDetailRefreshTick((n) => n + 1);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setControlBusyBatchId(null);
    }
  };

  const renderStageCard = (batch: WriteBatchRecord) => {
    const tel = batch.telemetry;
    const waitSince = tel.enrich.waitingSinceMs ?? tel.waitingSinceMs;
    const waitSec = waitSince ? Math.max(0, Math.floor((nowTickMs - waitSince) / 1000)) : null;
    const retryRemainingSec =
      typeof tel.nextRetryAtMs === 'number' && tel.nextRetryAtMs > nowTickMs
        ? Math.max(1, Math.ceil((tel.nextRetryAtMs - nowTickMs) / 1000))
        : null;
    const isQuotaOrRateWait =
      retryRemainingSec !== null ||
      Boolean(tel.waitingReason && /限流|配额|429|退避/.test(tel.waitingReason));
    const waitText = tel.enrich.waitingService
      ? `正在等待 ${tel.enrich.waitingService}${waitSec !== null ? ` · 已等待 ${waitSec}s` : ''}`
      : tel.waitingReason
        ? `${tel.waitingReason}${waitSec !== null ? ` · 已等待 ${waitSec}s` : ''}${retryRemainingSec !== null ? ` · 约 ${retryRemainingSec}s 后重试` : ''}`
        : null;
    const previewReads = tel.previewSheetsReadCount ?? 0;
    const previewWrites = tel.previewSheetsWriteCount ?? 0;
    const totalReads = tel.totalOperationReadCount ?? previewReads + tel.sheetsReadCount;
    const totalWrites = tel.totalOperationWriteCount ?? previewWrites + tel.sheetsWriteCount;
    const sourceBadge =
      tel.metricsSource === 'estimated'
        ? '估计'
        : tel.metricsSource === 'unavailable'
          ? '不可用'
          : tel.metricsSource === 'http_actual'
            ? '实测 HTTP'
            : null;
    const canAckFailed = canAcknowledgeFailedBatch(batch, quarantineRecords);

    const isGroupOwned = Boolean(batch.parentGroupJobId);
    const isStoppedBatch = batch.status === 'stopped' || Boolean(batch.stopRequestedAtMs);
    const hasUnconfirmedPending =
      batch.subsheetStatus === 'pending_review' ||
      batch.masterStatus === 'pending_review' ||
      (tel.unconfirmedChunks ?? 0) > 0;
    const isStoppedMasterUnupdated =
      isStoppedBatch &&
      !hasUnconfirmedPending &&
      batch.subsheetStatus === 'confirmed' &&
      batch.masterStatus === 'pending' &&
      batch.newlyAddedPostIds.length > 0;

    return (
      <div key={batch.id} className="pl-precheck-card" data-testid={`pl-write-batch-${batch.id}`}>
        <div
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className={batch.status === 'running' ? 'pl-pill-readonly' : 'pl-pill-warn'}>
              {formatBatchStatusLabel(batch.status)}
            </span>
            <span className="pl-pill-sandbox">{sandbox?.badgeLabel || '测试副本'}</span>
            {isGroupOwned ? (
              <span className="pl-pill-mini" data-testid={`pl-group-owned-badge-${batch.id}`}>
                归属常导组任务 · 请在所属组操作
              </span>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {!isGroupOwned && batch.status === 'running' ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-batch-pause-btn"
                disabled={controlBusyBatchId === batch.id || tel.pauseRequested}
                onClick={() =>
                  void runControlAction(batch.id, async () => {
                    await pauseWriteBatchApi(batch.id);
                    onNotify('已发出软暂停请求：在途请求核对完成后停止领取新工作');
                  })
                }
              >
                {tel.pauseRequested ? '暂停中…' : '暂停'}
              </button>
            ) : null}
            {!isGroupOwned && (batch.status === 'running' || batch.status === 'paused') ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-batch-stop-btn"
                disabled={controlBusyBatchId === batch.id || Boolean(batch.stopRequestedAtMs)}
                onClick={() =>
                  void runControlAction(batch.id, async () => {
                    await stopWriteBatchApi(batch.id);
                    onNotify('已停止任务并保留未决记录（不可续跑）');
                  })
                }
              >
                {batch.stopRequestedAtMs ? '停止中…' : '停止'}
              </button>
            ) : null}
          </div>
        </div>

        <div style={{ fontWeight: 600, fontSize: 13.5, marginTop: 2 }}>
          {batch.mode === 'targeted_backfill'
            ? `${batch.pageName} · 精准回填${batch.backfillSummary ? `（${formatBackfillFieldGroupLabel(batch.backfillSummary.fieldGroup)}）` : ''}`
            : `${batch.pageName} · 更新贴文`}
        </div>
        {batch.mode === 'targeted_backfill' && batch.backfillSummary ? (
          <div style={{ fontSize: 11.5, color: 'var(--pl-text-2)' }}>
            已回填 {batch.backfillSummary.confirmedPostCount} 条 /{' '}
            {batch.backfillSummary.confirmedCellCount} 格 · 跳过{' '}
            {batch.backfillSummary.skippedFieldCount} · 冲突{' '}
            {batch.backfillSummary.conflictFieldCount} · 失败{' '}
            {batch.backfillSummary.failedFieldCount} · 隔离{' '}
            {batch.backfillSummary.quarantinedFieldCount}
            {`（${batch.backfillSummary.serviceCalls.simulated === false ? '服务调用' : '模拟调用'}：转写 ${batch.backfillSummary.serviceCalls.audioTranscribe} · 音频译 ${batch.backfillSummary.serviceCalls.audioTranslate} · 正文译 ${batch.backfillSummary.serviceCalls.zhTranslate}${
              batch.backfillSummary.serviceCalls.breakdown
                ? (() => {
                    const bd = batch.backfillSummary.serviceCalls.breakdown;
                    const failed =
                      bd.audioTranscribe.failed + bd.audioTranslate.failed + bd.zhTranslate.failed;
                    const reused =
                      bd.audioTranscribe.reused + bd.audioTranslate.reused + bd.zhTranslate.reused;
                    const extra: string[] = [];
                    if (failed > 0) extra.push(`失败 ${failed}`);
                    if (reused > 0) extra.push(`复用 ${reused}`);
                    return extra.length > 0 ? `；${extra.join(' · ')}` : '';
                  })()
                : ''
            }）`}
            {batch.stopRequestedAtMs ? ' · 已手动停止（不可续跑）' : ''}
          </div>
        ) : null}

        <div className="pl-stage-hero">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="pl-state-ok" style={{ fontWeight: 600 }}>
              {formatWriteStageLabel(batch.currentStage)}
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
              阶段 {tel.currentStepNumber} / {tel.totalSteps}
            </span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--pl-text-2)' }}>
            {waitText ??
              tel.stages.find((s) => s.stage === batch.currentStage)?.detail ??
              '准备中…'}
          </div>
          {isQuotaOrRateWait ? (
            <div
              className="pl-amber-alert"
              data-testid="pl-wait-countdown-banner"
              style={{ marginTop: 4, padding: '6px 8px', fontSize: 11.5 }}
            >
              <IconAlert />
              <span>
                {tel.waitingReason || '正在等待 Google Sheets 配额/限流窗口释放'}
                {retryRemainingSec !== null ? ` · 约 ${retryRemainingSec}s 后重试` : ''}
                {`（已确认 ${tel.confirmedRows} 行 · 剩余未提交 ${tel.unsubmittedRows ?? 0} 行；暂停/停止随时生效）`}
              </span>
            </div>
          ) : null}
          <div style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
            已确认 {tel.confirmedChunks}/{tel.totalChunks} 分片（{tel.confirmedRows} 行）
            {(tel.unsubmittedChunks ?? 0) > 0
              ? ` · 未提交 ${tel.unsubmittedChunks} 分片（${tel.unsubmittedRows ?? 0} 行）`
              : ''}
            {(tel.unconfirmedChunks ?? 0) > 0 ? ` · 待核对 ${tel.unconfirmedChunks}` : ''}
            {(tel.conflictChunks ?? 0) > 0 ? ` · 冲突 ${tel.conflictChunks}` : ''} · 超长隔离{' '}
            {tel.quarantineCount}
          </div>
          <div
            data-testid={`pl-batch-metrics-${batch.id}`}
            style={{ fontSize: 11, color: 'var(--pl-muted)', marginTop: 2 }}
          >
            请求统计{sourceBadge ? ` [${sourceBadge}]` : ''}：预览 读 {previewReads} / 写{' '}
            {previewWrites} · 执行 读 {tel.sheetsReadCount} / 写 {tel.sheetsWriteCount} · 合计 读{' '}
            {totalReads} / 写 {totalWrites}
            {(tel.httpRetryCount ?? 0) > 0 || tel.backoffRetryCount > 0
              ? ` · 重试/退避 ${Math.max(tel.httpRetryCount ?? 0, tel.backoffRetryCount)}`
              : ''}
            {(tel.quotaWaitCount ?? 0) > 0
              ? ` · 配额等待 ${tel.quotaWaitCount} 次 (${Math.ceil((tel.quotaWaitMs ?? 0) / 1000)}s)`
              : ''}
            {(tel.cacheHitCount ?? 0) > 0 ? ` · 快照复用 ${tel.cacheHitCount}` : ''}
            {(tel.exportReadCount ?? 0) > 0 ? ` · 只读导出 ${tel.exportReadCount}` : ''}
            {(tel.externalVerifyReadCount ?? 0) > 0
              ? ` · 外部核对 ${tel.externalVerifyReadCount}`
              : ''}
          </div>
        </div>

        <div className="pl-stage-list">
          {tel.stages.map((st) => {
            const dotClass =
              st.status === 'done'
                ? 'is-done'
                : st.status === 'running'
                  ? 'is-running'
                  : st.status === 'warn'
                    ? 'is-warn'
                    : st.status === 'error'
                      ? 'is-error'
                      : '';
            return (
              <div key={st.stage} className="pl-stage-item">
                <span className={`pl-stage-dot ${dotClass}`}>
                  {st.status === 'done'
                    ? '✓'
                    : st.status === 'running'
                      ? '●'
                      : st.status === 'warn'
                        ? '!'
                        : st.status === 'error'
                          ? '×'
                          : ''}
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>{st.label}</div>
                  <div
                    style={{ fontSize: 11.5, color: 'var(--pl-muted)', wordBreak: 'break-word' }}
                  >
                    {st.detail}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
            paddingTop: 6,
            borderTop: '1px solid var(--pl-line)',
            fontSize: 11.5,
          }}
        >
          <span style={{ color: 'var(--pl-muted)' }}>
            {isStoppedMasterUnupdated
              ? `已停止，已导入 ${batch.newlyAddedPostIds.length} 条，母表统计未更新`
              : `子表：${batch.subsheetStatus} · 母表：${batch.masterStatus}`}
          </span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {batch.mode === 'targeted_backfill' ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid={`pl-toggle-backfill-rows-${batch.id}`}
                onClick={() =>
                  setExpandedBackfillBatchIds((prev) => ({
                    ...prev,
                    [batch.id]: !prev[batch.id],
                  }))
                }
              >
                {expandedBackfillBatchIds[batch.id] ? '收起逐行结果' : '逐行结果'}
              </button>
            ) : null}
            {batch.mode === 'targeted_backfill' &&
            onOpenBackfilled &&
            (batch.backfillSummary?.backfilledPostIds.length ?? 0) > 0 ? (
              <button
                type="button"
                className="pl-btn pl-btn-primary pl-btn-sm"
                data-testid="pl-view-backfill-btn"
                onClick={() => onOpenBackfilled(batch)}
              >
                查看本次回填 ({batch.backfillSummary?.backfilledPostIds.length ?? 0})
              </button>
            ) : null}
            {batch.newlyAddedPostIds.length > 0 ? (
              <button
                type="button"
                className="pl-btn pl-btn-primary pl-btn-sm"
                data-testid="pl-view-newly-added-btn"
                onClick={() => onOpenNewlyAdded(batch)}
              >
                查看本次新增 ({batch.newlyAddedPostIds.length})
              </button>
            ) : null}
            {batch.status !== 'running' &&
            batch.status !== 'previewed' &&
            (hasUnconfirmedPending || (!isStoppedBatch && batch.status === 'pending_review')) ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-reconcile-batch-btn"
                disabled={busyBatchId === batch.id}
                title="仅只读远端并更新本地结算状态，不发起任何远程写入"
                onClick={() =>
                  void runBatchAction(batch.id, async () => {
                    const res = await reconcileWriteBatchApi(batch.id);
                    const unsub = res.unsubmittedRows ?? 0;
                    onNotify(
                      res.remainingPendingCount === 0
                        ? `只读核对完成：已确认 ${res.settledCount} 个分片（0 次远端写入）`
                        : unsub > 0
                          ? `只读核对完成：仍有 ${unsub} 条未提交待续跑（核对不会自动续跑）`
                          : `只读核对完成：仍有 ${res.remainingPendingCount} 项待核对/冲突`,
                    );
                  })
                }
              >
                仅核对未确认项
              </button>
            ) : null}
            {!isGroupOwned &&
            batch.status !== 'running' &&
            batch.status !== 'previewed' &&
            !isStoppedBatch &&
            (tel.unconfirmedChunks ?? 0) === 0 &&
            (batch.backfillSummary?.unconfirmedFieldCount ?? 0) === 0 &&
            (batch.mode === 'targeted_backfill'
              ? (batch.backfillSummary?.pendingFieldCount ?? 0) +
                  (batch.backfillSummary?.failedFieldCount ?? 0) >
                0
              : (tel.unsubmittedChunks ?? 0) > 0 && (tel.conflictChunks ?? 0) === 0) ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-resume-batch-btn"
                disabled={busyBatchId === batch.id}
                onClick={() =>
                  void runBatchAction(batch.id, async () => {
                    const res = await resumeRemainingWriteBatchApi(batch.id, true);
                    if (res.batch.status === 'completed') {
                      onNotify('已完成剩余未提交分片的预检、续跑与核对结算');
                    } else if (res.batch.status === 'paused') {
                      onNotify('续跑已软暂停：已发出的分片已完成核对，剩余分片暂未提交');
                    } else if (res.batch.status === 'stopped') {
                      onNotify('续跑已手动停止：已发出的分片已完成核对，未决/剩余分片已保留');
                    } else if (res.batch.status === 'partial') {
                      onNotify(
                        res.batch.lastError ||
                          '续跑已处理部分分片（仍有待处理项或冲突），请查看逐行结果',
                      );
                    } else {
                      onNotify(
                        res.batch.lastError ||
                          '续跑检测到目标变更、冲突或响应未确认，已停止后续写入并转入待核对',
                      );
                    }
                  })
                }
              >
                {batch.mode === 'targeted_backfill'
                  ? `续跑未完成 (${(batch.backfillSummary?.pendingFieldCount ?? 0) + (batch.backfillSummary?.failedFieldCount ?? 0)})`
                  : `续跑剩余 (${tel.unsubmittedRows ?? tel.unsubmittedChunks})`}
              </button>
            ) : null}
            {!isGroupOwned &&
            batch.status !== 'running' &&
            batch.status !== 'previewed' &&
            !isStoppedBatch &&
            batch.subsheetStatus === 'confirmed' &&
            batch.masterStatus !== 'confirmed' &&
            batch.masterStatus !== 'skipped' ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-retry-master-btn"
                disabled={busyBatchId === batch.id}
                onClick={() =>
                  void runBatchAction(batch.id, async () => {
                    const res = await retryMasterWriteBatchApi(batch.id);
                    if (res.batch.masterStatus === 'confirmed') {
                      onNotify('母表统计核对与写回已完成（子表保持未动）');
                    } else {
                      onNotify(
                        res.batch.lastError || '母表写回存在冲突或响应未确认，请先复核母表目标行',
                      );
                    }
                  })
                }
              >
                {batch.masterStatus === 'pending' ? '写回母表统计' : '仅重试母表'}
              </button>
            ) : null}
            {canAckFailed ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-ack-failed-batch-btn"
                disabled={busyBatchId === batch.id}
                title="该失败任务未发起任何远端写入，确认后将移出待处理列表"
                onClick={() =>
                  void runBatchAction(batch.id, async () => {
                    await acknowledgeFailedWriteBatchApi(batch.id);
                    onNotify('已确认知悉，该零写入失败记录已移出待处理');
                  })
                }
              >
                确认知悉
              </button>
            ) : null}
          </div>
        </div>

        {batch.mode === 'targeted_backfill' && expandedBackfillBatchIds[batch.id] ? (
          <div style={{ marginTop: 8 }}>
            <BackfillRowResultsPanel
              batchId={batch.id}
              pageId={batch.pageId}
              pageName={batch.pageName}
              refreshToken={detailRefreshTick + batch.updatedAtMs}
              {...(onLocateBackfillRow ? { onLocateRow: onLocateBackfillRow } : {})}
            />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div
        className="pl-drawer-backdrop"
        data-testid="pl-task-center-drawer"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="pl-drawer" role="dialog" aria-modal="true" aria-label="任务中心">
          <div className="pl-modal-head">
            <div>
              <h2 className="pl-modal-title">任务中心</h2>
              <div className="pl-modal-sub">只显示正在执行、待处理和本次完成的任务</div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="pl-btn pl-btn-icon"
                title="刷新任务状态"
                onClick={onRefresh}
              >
                <IconRefresh />
              </button>
              <button type="button" className="pl-btn pl-btn-icon" onClick={onClose}>
                <IconClose />
              </button>
            </div>
          </div>

          <div className="pl-modal-body">
            {quickImportJobs.length > 0 && onOpenGroupResults ? (
              <LibraryGroupTasksSection
                directoryId={directoryId}
                jobs={quickImportJobs}
                sandboxWritable={Boolean(sandbox?.activeDirectoryWritable)}
                onOpenGroupResults={onOpenGroupResults}
                {...(onContinueHistory ? { onContinueHistory } : {})}
                {...(onBackfillMissingTranslation ? { onBackfillMissingTranslation } : {})}
                onRefresh={onRefresh}
                onNotify={onNotify}
              />
            ) : null}

            {preIndex?.running ? (
              <div className="pl-precheck-card">
                <div
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                >
                  <span className="pl-state-ok" style={{ fontWeight: 600 }}>
                    <IconRefresh spinning /> 后台只读索引子表中
                  </span>
                  <button type="button" className="pl-btn pl-btn-sm" onClick={onStopPreIndex}>
                    停止索引
                  </button>
                </div>
                <div>
                  进度：{preIndex.processedPages} / {preIndex.totalTargetPages}（成功{' '}
                  {preIndex.succeededPages}，失败 {preIndex.failedPages}）
                </div>
              </div>
            ) : null}

            {activeWriteBatch ? renderStageCard(activeWriteBatch) : null}

            {pendingWriteBatches.map((b) => renderStageCard(b))}

            {orphanGroupChildBatches.map((b) => renderStageCard(b))}

            {openQuarantine.length > 0 ? (
              <div className="pl-copy-section">
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: 'var(--pl-amber)',
                    marginBottom: 8,
                  }}
                >
                  待处理 · 超长字段隔离 ({openQuarantine.length})
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {openQuarantine.map((q) => (
                    <button
                      key={q.id}
                      type="button"
                      className="pl-amber-alert"
                      data-testid={`pl-quarantine-item-${q.id}`}
                      style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                      onClick={() => setSelectedQuarantineId(q.id)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <IconAlert />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600 }}>
                            {q.pageName} · 子表第 {q.sheetRowNumber ?? '?'} 行
                            {q.status === 'pending_review'
                              ? ' · 待核对'
                              : q.status === 'submitting'
                                ? ' · 提交中'
                                : ''}
                          </div>
                          <div style={{ fontSize: 11.5 }}>
                            {q.columnHeader} 过长（{q.charLength.toLocaleString('en-US')}{' '}
                            字），仅此字段未写入
                          </div>
                        </div>
                      </div>
                      <IconChevronRight />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {activeLegacyTasks.length > 0
              ? activeLegacyTasks.map((t) => (
                  <div key={t.id} className="pl-precheck-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span className="pl-pill-readonly">旧版执行中 · {t.platform}</span>
                      <span style={{ fontSize: 11, color: 'var(--pl-muted)' }}>
                        {formatTimeHm(t.updatedAtMs)}
                      </span>
                    </div>
                    <div style={{ color: 'var(--pl-green)' }}>
                      {t.stageSummary || `处理中 (${t.completedTargets}/${t.totalTargets})`}
                    </div>
                  </div>
                ))
              : null}

            {!activeWriteBatch &&
            pendingWriteBatches.length === 0 &&
            quickImportJobs.length === 0 &&
            openQuarantine.length === 0 &&
            activeLegacyTasks.length === 0 &&
            !preIndex?.running ? (
              <div
                style={{
                  padding: '14px 12px',
                  borderRadius: 8,
                  background: 'var(--pl-surface-2)',
                  color: 'var(--pl-muted)',
                  fontSize: 12,
                }}
              >
                <IconActivity /> 当前没有运行中或待处理的写入任务。
              </div>
            ) : null}

            {completedWriteBatches.length > 0 ? (
              <div className="pl-copy-section">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                  }}
                >
                  <button
                    type="button"
                    className="pl-btn pl-btn-ghost pl-btn-sm"
                    style={{ flex: 1, justifyContent: 'space-between' }}
                    onClick={() => setShowCompleted((v) => !v)}
                  >
                    <span>
                      <IconCheckCircle /> 已自动收起的完成摘要 ({completedWriteBatches.length})
                    </span>
                    <span>{showCompleted ? '收起' : '展开'}</span>
                  </button>
                  {directoryId ? (
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      data-testid="pl-dismiss-summaries-btn"
                      onClick={() =>
                        void dismissCompletedWriteSummariesApi(directoryId)
                          .then(() => {
                            onNotify('已清理已完成摘要（本地库存、收藏、全文与未决意图不受影响）');
                            onRefresh();
                          })
                          .catch((err) =>
                            onNotify(err instanceof Error ? err.message : String(err)),
                          )
                      }
                    >
                      清理摘要
                    </button>
                  ) : null}
                </div>
                {showCompleted ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                    {completedWriteBatches.map((b) => (
                      <div
                        key={b.id}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 7,
                          background: 'var(--pl-surface-2)',
                          border: '1px solid var(--pl-line)',
                          fontSize: 11.5,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <strong>
                            {b.pageName}
                            {b.mode === 'targeted_backfill' ? ' · 精准回填' : ''}
                          </strong>
                          <span style={{ color: 'var(--pl-muted)' }}>
                            {formatTimeHm(b.finishedAtMs ?? b.updatedAtMs)}
                          </span>
                        </div>
                        <div style={{ color: 'var(--pl-muted)', marginTop: 2 }}>
                          {b.mode === 'targeted_backfill' && b.backfillSummary
                            ? `已回填 ${b.backfillSummary.confirmedPostCount} 条 / ${b.backfillSummary.confirmedCellCount} 格 · 母表未动`
                            : `子表 ${b.subsheetStatus} · 母表 ${b.masterStatus} · 新增 ${b.newlyAddedPostIds.length} 条`}
                          {' · 读 '}
                          {b.telemetry.totalOperationReadCount ??
                            (b.telemetry.previewSheetsReadCount ?? 0) +
                              b.telemetry.sheetsReadCount}{' '}
                          / 写{' '}
                          {b.telemetry.totalOperationWriteCount ??
                            (b.telemetry.previewSheetsWriteCount ?? 0) +
                              b.telemetry.sheetsWriteCount}
                          {b.telemetry.metricsSource === 'estimated' ? ' (估计)' : ''}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                          {b.mode === 'targeted_backfill' &&
                          onOpenBackfilled &&
                          (b.backfillSummary?.backfilledPostIds.length ?? 0) > 0 ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              data-testid={`pl-completed-view-backfill-${b.id}`}
                              onClick={() => onOpenBackfilled(b)}
                            >
                              查看本次回填 ({b.backfillSummary?.backfilledPostIds.length ?? 0})
                            </button>
                          ) : null}
                          {b.mode === 'targeted_backfill' ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              onClick={() =>
                                setExpandedBackfillBatchIds((prev) => ({
                                  ...prev,
                                  [b.id]: !prev[b.id],
                                }))
                              }
                            >
                              {expandedBackfillBatchIds[b.id] ? '收起逐行结果' : '逐行结果'}
                            </button>
                          ) : null}
                          {b.newlyAddedPostIds.length > 0 ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              onClick={() => onOpenNewlyAdded(b)}
                            >
                              查看本次新增 ({b.newlyAddedPostIds.length})
                            </button>
                          ) : null}
                        </div>
                        {b.mode === 'targeted_backfill' && expandedBackfillBatchIds[b.id] ? (
                          <div style={{ marginTop: 6 }}>
                            <BackfillRowResultsPanel
                              batchId={b.id}
                              pageId={b.pageId}
                              pageName={b.pageName}
                              refreshToken={detailRefreshTick + b.updatedAtMs}
                              {...(onLocateBackfillRow ? { onLocateRow: onLocateBackfillRow } : {})}
                            />
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {resolvedQuarantine.length > 0 ? (
              <div className="pl-copy-section" data-testid="pl-resolved-quarantine-section">
                <button
                  type="button"
                  className="pl-btn pl-btn-ghost pl-btn-sm"
                  data-testid="pl-toggle-resolved-quarantine-btn"
                  style={{ width: '100%', justifyContent: 'space-between' }}
                  onClick={() => setShowResolvedQuarantine((v) => !v)}
                >
                  <span>
                    <IconCheckCircle /> 已处理的超长字段记录 ({resolvedQuarantine.length})
                  </span>
                  <span>{showResolvedQuarantine ? '收起' : '展开'}</span>
                </button>
                {showResolvedQuarantine ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                    {resolvedQuarantine.map((q) => (
                      <div
                        key={q.id}
                        data-testid={`pl-resolved-quarantine-item-${q.id}`}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 7,
                          background: 'var(--pl-surface-2)',
                          border: '1px solid var(--pl-line)',
                          fontSize: 11.5,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                          <strong>
                            {q.pageName} · 第 {q.sheetRowNumber ?? '?'} 行 · {q.columnHeader}
                          </strong>
                          <span className="pl-pill-readonly">
                            {q.status === 'written_truncated' ? '已截断回写' : '仅保留本地全文'}
                          </span>
                        </div>
                        <div style={{ color: 'var(--pl-muted)', marginTop: 2 }}>
                          原文 {q.charLength.toLocaleString('en-US')} 字符 · 全文永久保留在本地
                        </div>
                        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                          <button
                            type="button"
                            className="pl-btn pl-btn-ghost pl-btn-sm"
                            data-testid={`pl-resolved-quarantine-copy-${q.id}`}
                            onClick={() =>
                              void getClient()
                                .copyText(q.fullValue)
                                .then(() =>
                                  onNotify(
                                    `已复制完整原文（${q.charLength.toLocaleString('en-US')} 字符）`,
                                  ),
                                )
                            }
                          >
                            <IconCopy /> 复制全文
                          </button>
                          <button
                            type="button"
                            className="pl-btn pl-btn-ghost pl-btn-sm"
                            onClick={() => setSelectedQuarantineId(q.id)}
                          >
                            查看详情
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {(tasks?.recoverableCheckpoints?.length ?? 0) > 0 ? (
              <div className="pl-card-block" data-testid="pl-recoverable-checkpoints-section">
                <div className="pl-card-block-head">
                  <strong>
                    可恢复采集断点（{tasks?.recoverableCheckpoints?.length ?? 0} 项，未写入云表）
                  </strong>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                  {(tasks?.recoverableCheckpoints ?? []).map((cp) => (
                    <div
                      key={cp.itemId}
                      data-testid={`pl-checkpoint-item-${cp.itemId}`}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 7,
                        background: 'var(--pl-surface-2)',
                        border: '1px solid var(--pl-line)',
                        fontSize: 11.5,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                        <strong style={{ wordBreak: 'break-all' }} title={cp.targetUrl}>
                          {cp.pageName || cp.targetUrl}
                        </strong>
                        <span className="pl-pill-mini is-warn">
                          {formatCrawlStopReasonLabel(cp.stopReason)}
                        </span>
                      </div>
                      <div style={{ color: 'var(--pl-text-soft)' }}>
                        已保留 {cp.savedCount} 条过门禁候选
                        {cp.attributionConflictCount > 0
                          ? ` · 归属待核对 ${cp.attributionConflictCount} 条`
                          : ''}
                        {cp.earliestPublishedAtIso
                          ? ` · 最早已找到 ${cp.earliestPublishedAtIso.slice(0, 10)}`
                          : ''}
                      </div>
                      {cp.pendingGapFromIso && cp.pendingGapToIso ? (
                        <div style={{ color: 'var(--pl-warn)' }}>
                          仍待补日期范围：{cp.pendingGapFromIso} ～ {cp.pendingGapToIso}
                        </div>
                      ) : null}
                      <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                        <button
                          type="button"
                          className="pl-btn pl-btn-primary pl-btn-sm"
                          data-testid={`pl-checkpoint-recover-btn-${cp.itemId}`}
                          onClick={() => {
                            void recoverLibraryCheckpointApi(cp.itemId, 'settle_to_local')
                              .then((res) => {
                                onNotify(
                                  `断点已确认去重归入本机（新增 ${res.insertedCount ?? 0}，去重 ${res.deduplicatedCount ?? 0}）`,
                                );
                                onRefresh();
                              })
                              .catch((err) => {
                                onNotify(
                                  `断点恢复失败：${err instanceof Error ? err.message : String(err)}`,
                                );
                              });
                          }}
                        >
                          确认归入本机并去重
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn-ghost pl-btn-sm"
                          data-testid={`pl-checkpoint-dismiss-btn-${cp.itemId}`}
                          onClick={() => {
                            void recoverLibraryCheckpointApi(cp.itemId, 'dismiss')
                              .then(() => {
                                onNotify('已忽略该采集断点');
                                onRefresh();
                              })
                              .catch(() => undefined);
                          }}
                        >
                          忽略
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', marginTop: 'auto' }}>
              已完成的任务自动收起。清理运行摘要不会删除贴文、收藏、本地全文与未决写入意图。
            </div>
          </div>

          <div className="pl-modal-foot">
            <button type="button" className="pl-btn" onClick={onSwitchToLegacy}>
              切回旧版操作任务
            </button>
            <button type="button" className="pl-btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>

      {selectedQuarantine ? (
        <OversizeQuarantineModal
          record={selectedQuarantine}
          onClose={() => setSelectedQuarantineId(null)}
          onUpdated={onRefresh}
          {...(onLocateQuarantineRow ? { onLocateRow: onLocateQuarantineRow } : {})}
          onNotify={onNotify}
        />
      ) : null}
    </>
  );
}

export { LibraryBottomBar, type LibraryBottomBarProps } from './library-bottom-bar.js';
