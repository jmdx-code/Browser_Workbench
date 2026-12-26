import React, { useEffect } from 'react';
import type { PresetColumn } from './field-order-builder.js';
import {
  PAGE_LIMIT,
  formatCell,
  jobStatusBadge,
  taskKindLabel,
  type ExportJobRecord,
  type PostRecord,
  type QueueSummary,
} from './types.js';

export interface ResultsPanelProps {
  readonly jobs: readonly ExportJobRecord[];
  readonly selectedJobId: string;
  readonly activeJob: ExportJobRecord | null;
  readonly queueSummary?: QueueSummary | null;
  readonly posts: readonly PostRecord[];
  readonly totalPosts: number;
  readonly postsOffset: number;
  readonly previewColumns: readonly PresetColumn[];
  readonly sheetsUrl: string;
  readonly busy: boolean;
  readonly retryingJobId: string;
  readonly onRefresh: () => Promise<void>;
  readonly onSelectJob: (jobId: string) => void;
  readonly onStopJob: (jobId: string) => Promise<void>;
  readonly onDeleteJob: (jobId: string) => Promise<void>;
  readonly onRetryFailedJob: (jobId: string) => Promise<void>;
  readonly onPageChange: (nextOffset: number) => void;
  readonly onCopyTsv: () => Promise<void>;
  readonly onDownload: (format: 'csv' | 'json') => Promise<void>;
  readonly onChangeSheetsUrl: (val: string) => void;
  readonly onManualWriteSheets: () => Promise<void>;
}

export const ResultsPanel: React.FC<ResultsPanelProps> = ({
  activeJob,
  posts,
  totalPosts,
  postsOffset,
  previewColumns,
  sheetsUrl,
  busy,
  onRefresh,
  onPageChange,
  onCopyTsv,
  onDownload,
  onChangeSheetsUrl,
  onManualWriteSheets,
}) => {
  const effectiveTotal = Math.max(totalPosts, posts.length);
  const currentPage = Math.floor(postsOffset / PAGE_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(effectiveTotal / PAGE_LIMIT));

  return (
    <section className="pe-results-card" data-testid="pe-results-preview">
      <div className="pe-results-head">
        <div className="pe-inline-row" style={{ gap: 10 }}>
          <span className="pe-section-title">结果数据预览</span>
          <span className="pe-telemetry-chip pe-mono">
            {effectiveTotal} 条
            {effectiveTotal > PAGE_LIMIT ? ` · 第 ${currentPage}/${totalPages} 页` : ''}
            {activeJob ? ` · ${activeJob.id.slice(0, 10)}` : ''}
          </span>
        </div>
        <div className="pe-inline-row" style={{ gap: 6 }}>
          <button type="button" className="wb-btn pe-btn-xs" onClick={() => void onRefresh()}>
            刷新
          </button>
          <button
            type="button"
            className="wb-btn pe-btn-xs"
            disabled={effectiveTotal === 0}
            onClick={() => void onCopyTsv()}
          >
            复制 TSV
          </button>
          <button
            type="button"
            className="wb-btn pe-btn-xs"
            disabled={effectiveTotal === 0}
            onClick={() => void onDownload('csv')}
          >
            CSV
          </button>
          <button
            type="button"
            className="wb-btn pe-btn-xs"
            disabled={effectiveTotal === 0}
            onClick={() => void onDownload('json')}
          >
            JSON
          </button>
        </div>
      </div>

      <div className="pe-results-sheet-bar">
        <input
          type="text"
          className="wb-input pe-compact-input pe-inline-grow pe-mono"
          placeholder="补写当前结果到 Google Sheet 链接（含 #gid= 定位子表）..."
          value={sheetsUrl}
          onChange={(e) => onChangeSheetsUrl(e.target.value)}
        />
        <button
          type="button"
          className="wb-btn wb-btn-primary pe-btn-xs"
          disabled={busy || effectiveTotal === 0}
          onClick={() => void onManualWriteSheets()}
        >
          追加写入 Google Sheet
        </button>
      </div>

      <div className="pe-results-body">
        {posts.length === 0 ? (
          <div className="pe-empty">
            暂无结构化结果预览；可在上方启动采集，或点击「任务记录」切换历史任务查看
          </div>
        ) : (
          <div className="pe-table-wrap">
            <table className="pe-table">
              <thead>
                <tr>
                  {previewColumns.map((col) => (
                    <th key={col.key}>{col.header}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {posts.map((post) => (
                  <tr key={`${post.platform}:${post.postId}`}>
                    {previewColumns.map((col) => {
                      const val = formatCell(post, col.key);
                      return (
                        <td key={col.key} title={val}>
                          {val || '—'}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {effectiveTotal > PAGE_LIMIT ? (
          <div className="pe-pagination-bar" data-testid="pe-pagination-bar">
            <span className="pe-mono pe-hint">
              第 {currentPage} / {totalPages} 页 · 本页 {posts.length} 条（共 {effectiveTotal} 条）
            </span>
            <div className="pe-inline-row">
              <button
                type="button"
                className="wb-btn pe-btn-xs"
                disabled={postsOffset <= 0}
                onClick={() => onPageChange(Math.max(0, postsOffset - PAGE_LIMIT))}
              >
                上一页
              </button>
              <button
                type="button"
                className="wb-btn pe-btn-xs"
                disabled={postsOffset + PAGE_LIMIT >= effectiveTotal}
                onClick={() => onPageChange(postsOffset + PAGE_LIMIT)}
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
};

export interface LegacyTaskDrawerProps {
  readonly open: boolean;
  readonly jobs: readonly ExportJobRecord[];
  readonly selectedJobId: string;
  readonly queueSummary?: QueueSummary | null;
  readonly busy: boolean;
  readonly clearingCompleted: boolean;
  readonly retryingJobId: string;
  readonly onClose: () => void;
  readonly onRefresh: () => Promise<void>;
  readonly onClearCompleted: () => Promise<void>;
  readonly onSelectJob: (jobId: string) => void;
  readonly onStopJob: (jobId: string) => Promise<void>;
  readonly onDeleteJob: (jobId: string) => Promise<void>;
  readonly onRetryFailedJob: (jobId: string) => Promise<void>;
}

function isRunningStatus(status: string): boolean {
  return status === 'running' || status === 'queued';
}

function isErrorStatus(status: string): boolean {
  return status === 'failed' || status === 'verification_required' || status === 'login_required';
}

function isCompletedOrStoppedStatus(status: string): boolean {
  return status === 'completed' || status === 'stopped';
}

export const LegacyTaskDrawer: React.FC<LegacyTaskDrawerProps> = ({
  open,
  jobs,
  selectedJobId,
  queueSummary,
  busy,
  clearingCompleted,
  retryingJobId,
  onClose,
  onRefresh,
  onClearCompleted,
  onSelectJob,
  onStopJob,
  onDeleteJob,
  onRetryFailedJob,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const runningJobs = jobs.filter((j) => isRunningStatus(j.status));
  const errorJobs = jobs.filter((j) => isErrorStatus(j.status));
  const completedJobs = jobs.filter((j) => !isRunningStatus(j.status) && !isErrorStatus(j.status));
  const clearableCount = jobs.filter((j) => isCompletedOrStoppedStatus(j.status)).length;

  const renderJobCard = (job: ExportJobRecord, variant: 'running' | 'error' | 'done') => {
    const badge = jobStatusBadge(job.status);
    const isRunning = isRunningStatus(job.status);
    const pct =
      job.totalTargets > 0
        ? Math.min(100, Math.round((job.completedTargets / job.totalTargets) * 100))
        : 0;
    const failedCount =
      typeof job.failedTargets === 'number'
        ? job.failedTargets
        : job.id === selectedJobId && queueSummary
          ? queueSummary.failed + queueSummary.verificationRequired + queueSummary.loginRequired
          : 0;
    const skippedTargets =
      typeof job.skippedTargets === 'number'
        ? job.skippedTargets
        : job.id === selectedJobId && queueSummary
          ? queueSummary.skipped
          : 0;
    const appendedPosts = job.appendedPosts ?? 0;
    const updatedPosts = job.updatedPosts ?? 0;
    const skippedPosts = job.skippedPosts ?? 0;
    const hasBill =
      job.appendedPosts !== undefined ||
      job.updatedPosts !== undefined ||
      job.skippedPosts !== undefined ||
      job.skippedTargets !== undefined ||
      job.failedTargets !== undefined ||
      !isRunning;
    const skipText =
      skippedPosts > 0 && skippedTargets > 0
        ? `跳过 ${skippedPosts}贴/${skippedTargets}行`
        : `跳过 ${skippedPosts > 0 ? skippedPosts : skippedTargets}`;
    const canRetry =
      !isRunning &&
      (job.canRetryFailed === true ||
        (job.canRetryFailed !== false && (failedCount > 0 || isErrorStatus(job.status))));
    const isRetrying = retryingJobId === job.id;
    const dotClass =
      variant === 'running'
        ? 'dot-ok dot-pulse'
        : variant === 'error'
          ? 'dot-err'
          : job.status === 'completed'
            ? 'dot-ok'
            : 'dot-neutral';

    return (
      <div
        key={job.id}
        data-testid={`pe-job-card-${job.id}`}
        className={`pe-task-card ${variant === 'error' ? 'is-err' : ''} ${
          job.id === selectedJobId ? 'is-selected' : ''
        }`}
        onClick={() => onSelectJob(job.id)}
      >
        <div className="pe-job-top">
          <div className="pe-inline-row" style={{ gap: 6 }}>
            <span className={`pe-dot-micro ${dotClass}`} />
            <span className="wb-pill wb-pill-neutral">{taskKindLabel(job.taskKind)}</span>
            <span className="pe-mono" style={{ fontSize: 11.5 }}>
              {job.platform} / {job.mode}
            </span>
          </div>
          <span className={badge.cls}>{badge.text}</span>
        </div>

        <div className="pe-progress-track">
          <div className="pe-progress-fill" style={{ width: `${pct}%` }} />
        </div>

        {job.stageSummary ? (
          <div
            className="pe-job-stage pe-mono"
            data-testid={`pe-job-stage-${job.id}`}
            title={job.stageSummary}
          >
            {job.stageSummary}
          </div>
        ) : null}

        {hasBill ? (
          <div
            className="pe-job-bill pe-mono"
            data-testid={`pe-job-bill-${job.id}`}
            title={`新增 ${appendedPosts} · 刷新 ${updatedPosts} · 跳过贴文 ${skippedPosts} / 跳过目标 ${skippedTargets} · 失败 ${failedCount}`}
          >
            <span className={appendedPosts > 0 ? 'pe-bill-ok' : ''}>新增 {appendedPosts}</span>
            <span>·</span>
            <span className={updatedPosts > 0 ? 'pe-bill-ok' : ''}>刷新 {updatedPosts}</span>
            <span>·</span>
            <span className={skippedPosts > 0 || skippedTargets > 0 ? 'pe-bill-warn' : ''}>
              {skipText}
            </span>
            <span>·</span>
            <span className={failedCount > 0 ? 'pe-bill-err' : ''}>失败 {failedCount}</span>
          </div>
        ) : null}

        <div className="pe-job-meta">
          <span className="pe-mono">
            进度 {job.completedTargets}/{job.totalTargets} ({pct}%) · 贴文 {job.extractedPosts}
            {typeof job.writtenTargets === 'number' && job.writtenTargets > 0
              ? ` · 落表 ${job.writtenTargets}`
              : ''}
          </span>
          <div className="pe-inline-row" style={{ gap: 5 }} onClick={(e) => e.stopPropagation()}>
            {isRunning ? (
              <button
                type="button"
                className="wb-btn wb-btn-danger pe-btn-xs"
                onClick={() => void onStopJob(job.id)}
              >
                停止
              </button>
            ) : (
              <>
                {canRetry ? (
                  <button
                    type="button"
                    data-testid={`pe-retry-failed-${job.id}`}
                    className="wb-btn pe-btn-xs pe-btn-retry"
                    disabled={busy || isRetrying}
                    title="仅重新执行本任务中失败的目标行"
                    onClick={() => void onRetryFailedJob(job.id)}
                  >
                    {isRetrying ? '重试中...' : '重试失败行'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="wb-btn pe-btn-xs"
                  onClick={() => void onDeleteJob(job.id)}
                >
                  删除
                </button>
              </>
            )}
          </div>
        </div>

        {job.lastError ? <div className="pe-job-err">{job.lastError}</div> : null}
      </div>
    );
  };

  return (
    <div
      className="pe-drawer-backdrop"
      data-testid="pe-task-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="pe-task-drawer"
        data-testid="pe-task-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="批处理任务记录"
      >
        <div className="pe-task-drawer-head">
          <div>
            <h2 className="pe-task-drawer-title">批处理任务记录</h2>
            <div className="pe-task-drawer-sub">
              运行中 {runningJobs.length} · 失败/异常 {errorJobs.length} · 历史{' '}
              {completedJobs.length}
            </div>
          </div>
          <div className="pe-inline-row" style={{ gap: 6 }}>
            <button type="button" className="wb-btn pe-btn-xs" onClick={() => void onRefresh()}>
              刷新
            </button>
            <button
              type="button"
              data-testid="pe-clear-completed-btn"
              className="wb-btn pe-btn-xs"
              disabled={clearableCount === 0 || clearingCompleted}
              title="批量清空已完成/已停止的任务记录，不影响本地贴文库"
              onClick={() => void onClearCompleted()}
            >
              {clearingCompleted ? '清理中...' : `一键清空已完成 (${clearableCount})`}
            </button>
            <button
              type="button"
              data-testid="pe-task-drawer-close"
              className="wb-btn pe-btn-xs"
              aria-label="关闭任务抽屉"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </div>

        <div className="pe-task-drawer-body">
          <div>
            <div className="pe-drawer-sec-title">
              <span>运行中 / 排队中 ({runningJobs.length})</span>
              <span className="pe-hint">支持在线浏览器载体热加入</span>
            </div>
            {runningJobs.length === 0 ? (
              <div className="pe-hint">当前无运行中批处理任务</div>
            ) : (
              <div className="pe-task-list">
                {runningJobs.map((job) => renderJobCard(job, 'running'))}
              </div>
            )}
          </div>

          {errorJobs.length > 0 ? (
            <div>
              <div className="pe-drawer-sec-title">
                <span style={{ color: 'var(--tint-err-ink)' }}>
                  失败 / 异常 ({errorJobs.length})
                </span>
                <span className="pe-hint">点击「重试失败行」断点续跑</span>
              </div>
              <div className="pe-task-list">
                {errorJobs.map((job) => renderJobCard(job, 'error'))}
              </div>
            </div>
          ) : null}

          <div>
            <div className="pe-drawer-sec-title">
              <span>已完成 / 已停止 ({completedJobs.length})</span>
              <span className="pe-hint">清空不影响贴文库存</span>
            </div>
            {completedJobs.length === 0 ? (
              <div className="pe-hint">暂无历史已完成任务（本地贴文库完好）</div>
            ) : (
              <div className="pe-task-list">
                {completedJobs.map((job) => renderJobCard(job, 'done'))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
};
