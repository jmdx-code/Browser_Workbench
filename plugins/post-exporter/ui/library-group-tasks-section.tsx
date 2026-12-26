import { useState, type ReactElement } from 'react';
import { formatTimeHm } from './library-api.js';
import {
  dismissQuickImportSummariesApi,
  formatQuickImportJobStatusLabel,
  formatQuickImportMemberStatusLabel,
  pauseQuickImportJobApi,
  reconcileQuickImportJobApi,
  resumeQuickImportJobApi,
  stopQuickImportJobApi,
  type QuickImportJobRecord,
} from './library-group-import-api.js';
import {
  IconAlert,
  IconCheckCircle,
  IconChevronRight,
  IconRefresh,
  PlatformBadgeIcon,
} from './library-icons.js';

export interface LibraryGroupTasksSectionProps {
  readonly directoryId: string | null;
  readonly jobs: readonly QuickImportJobRecord[];
  readonly sandboxWritable: boolean;
  readonly onOpenGroupResults: (job: QuickImportJobRecord) => void;
  readonly onContinueHistory?: (job: QuickImportJobRecord) => void;
  readonly onBackfillMissingTranslation?: (job: QuickImportJobRecord) => void;
  readonly onRefresh: () => void;
  readonly onNotify: (msg: string) => void;
}

export function LibraryGroupTasksSection({
  directoryId,
  jobs,
  sandboxWritable,
  onOpenGroupResults,
  onContinueHistory,
  onBackfillMissingTranslation,
  onRefresh,
  onNotify,
}: LibraryGroupTasksSectionProps): ReactElement | null {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyJobId, setBusyJobId] = useState<string | null>(null);

  if (jobs.length === 0) return null;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runAction = async (jobId: string, fn: () => Promise<unknown>, okMsg: string) => {
    setBusyJobId(jobId);
    try {
      await fn();
      onNotify(okMsg);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
      onRefresh();
    } finally {
      setBusyJobId(null);
    }
  };

  const handleDismiss = async () => {
    if (!directoryId) return;
    try {
      const res = await dismissQuickImportSummariesApi(directoryId);
      onNotify(`已收起 ${res.dismissed} 条已完成导新摘要（不影响库存、收藏和未决任务）`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="pl-qi-tasks-section" data-testid="pl-qi-tasks-section">
      <div className="pl-qi-tasks-head">
        <span>常导组 / 批量导新任务（{jobs.length}）</span>
        {directoryId ? (
          <button
            type="button"
            className="pl-btn pl-btn-sm pl-btn-ghost"
            data-testid="pl-qi-dismiss-summaries-btn"
            onClick={() => void handleDismiss()}
          >
            清理已完成摘要
          </button>
        ) : null}
      </div>

      {jobs.map((job) => {
        const expanded =
          expandedIds.has(job.id) || job.status === 'running' || job.status === 'pending_review';
        const busy = busyJobId === job.id;
        const title = job.groupNameSnapshot
          ? `常导组 · ${job.groupNameSnapshot}`
          : job.mode === 'single_page'
            ? `单页导新 · ${job.members[0]?.pageName ?? ''}`
            : `手动多选导新（${job.members.length} 页）`;
        const isStopped = job.status === 'stopped' || job.stopRequestedAtMs !== null;
        const hasUnconfirmedMember = job.members.some((m) => m.status === 'pending_review');
        const hasMasterPendingMember = job.members.some((m) => m.status === 'master_pending');
        const hasMasterUnupdatedConfirmed =
          isStopped &&
          !hasUnconfirmedMember &&
          job.summary.confirmedAppendTotal > 0 &&
          job.members.some(
            (m) =>
              m.confirmedAppendCount > 0 &&
              (m.status === 'master_pending' || m.status === 'stopped'),
          );
        const canPause = sandboxWritable && job.status === 'running';
        const canCancelPreview =
          sandboxWritable && job.status === 'previewed' && job.confirmedAtMs === null;
        const canStop =
          sandboxWritable &&
          (job.status === 'previewing' || job.status === 'running' || job.status === 'paused');
        const canReconcile =
          sandboxWritable &&
          (isStopped
            ? hasUnconfirmedMember
            : job.status === 'pending_review' || hasUnconfirmedMember || hasMasterPendingMember);
        const canResume =
          sandboxWritable &&
          job.stopRequestedAtMs === null &&
          (job.status === 'paused' || job.status === 'pending_review' || job.status === 'partial');
        const stoppedMasterNotice = hasMasterUnupdatedConfirmed
          ? `已停止，已导入 ${job.summary.confirmedAppendTotal} 条，母表统计未更新`
          : null;

        return (
          <div key={job.id} className="pl-qi-task-card" data-testid={`pl-qi-task-${job.id}`}>
            <div className="pl-qi-task-top" onClick={() => toggleExpand(job.id)}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="pl-qi-member-title">
                  {job.status === 'running' || job.status === 'previewing' ? (
                    <IconRefresh spinning />
                  ) : job.status === 'completed' ? (
                    <IconCheckCircle />
                  ) : (
                    <IconAlert />
                  )}
                  <strong>{title}</strong>
                  <span className="pl-pill-mini">
                    {formatQuickImportJobStatusLabel(job.status)}
                  </span>
                </div>
                <div className="pl-page-sub" style={{ marginTop: 3 }}>
                  <span>
                    进度 {job.summary.completedCount}/{job.summary.executableCount} 页
                  </span>
                  <span>·</span>
                  <span>
                    计划新增 {job.summary.plannedAppendTotal} · 确认新增{' '}
                    <strong>{job.summary.confirmedAppendTotal}</strong>
                  </span>
                  <span>·</span>
                  <span>
                    读{' '}
                    {job.summary.metrics.previewReadRequests +
                      job.summary.metrics.confirmReadRequests +
                      job.summary.metrics.reconcileReadRequests}
                    {' / '}写 {job.summary.metrics.confirmWriteRequests}
                  </span>
                  <span>·</span>
                  <span>{formatTimeHm(job.updatedAtMs)}</span>
                </div>
                {job.waitingReason ? (
                  <div className="pl-muted-note" style={{ marginTop: 3 }}>
                    {job.waitingReason}
                  </div>
                ) : null}
                {stoppedMasterNotice ? (
                  <div
                    className="pl-state-warn"
                    data-testid={`pl-qi-stopped-master-note-${job.id}`}
                    style={{ fontSize: 11.5, marginTop: 3 }}
                  >
                    {stoppedMasterNotice}
                  </div>
                ) : job.lastError ? (
                  <div className="pl-state-warn" style={{ fontSize: 11.5, marginTop: 3 }}>
                    {job.lastError}
                  </div>
                ) : null}
              </div>
              <IconChevronRight />
            </div>

            <div className="pl-qi-task-actions">
              {job.confirmedAtMs ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm pl-btn-primary"
                  data-testid={`pl-qi-task-results-${job.id}`}
                  onClick={() => onOpenGroupResults(job)}
                >
                  查看本次新增 {job.summary.confirmedAppendTotal} 条
                </button>
              ) : null}
              {sandboxWritable && onContinueHistory && job.status !== 'running' ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  data-testid={`pl-qi-continue-history-${job.id}`}
                  onClick={() => onContinueHistory(job)}
                >
                  继续补历史
                </button>
              ) : null}
              {sandboxWritable &&
              onBackfillMissingTranslation &&
              job.confirmedAtMs &&
              job.summary.confirmedAppendTotal > 0 ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  data-testid={`pl-qi-backfill-missing-${job.id}`}
                  onClick={() => onBackfillMissingTranslation(job)}
                >
                  只补缺失译文
                </button>
              ) : null}
              {canPause ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      job.id,
                      () => pauseQuickImportJobApi(job.id),
                      '已请求暂停后续派发',
                    )
                  }
                >
                  暂停
                </button>
              ) : null}
              {canReconcile ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      job.id,
                      () => reconcileQuickImportJobApi(job.id),
                      '已完成只读核对（0 远端写）',
                    )
                  }
                >
                  只读核对
                </button>
              ) : null}
              {canResume ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      job.id,
                      () => resumeQuickImportJobApi(job.id, true),
                      '已继续执行剩余专页',
                    )
                  }
                >
                  继续执行
                </button>
              ) : null}
              {canCancelPreview ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  data-testid={`pl-qi-task-cancel-preview-${job.id}`}
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      job.id,
                      () => stopQuickImportJobApi(job.id, { onlyIfUnconfirmed: true }),
                      '已取消该未确认预览计划',
                    )
                  }
                >
                  取消计划
                </button>
              ) : null}
              {canStop ? (
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(job.id, () => stopQuickImportJobApi(job.id), '已停止该导新任务')
                  }
                >
                  停止
                </button>
              ) : null}
            </div>

            {expanded ? (
              <div className="pl-qi-task-members">
                {job.members.map((m) => (
                  <div key={m.id} className="pl-qi-task-member-row">
                    <PlatformBadgeIcon platform={m.platform} />
                    <span className="pl-qi-task-member-name">{m.pageName}</span>
                    <span className="pl-pill-mini">
                      {formatQuickImportMemberStatusLabel(m.status)}
                    </span>
                    <span className="pl-page-sub" style={{ marginLeft: 'auto' }}>
                      计划 {m.plannedAppendCount} / 确认 {m.confirmedAppendCount} · 跳{' '}
                      {m.duplicateCount}
                      {m.conflictCount > 0 ? ` · 冲突 ${m.conflictCount}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
