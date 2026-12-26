import React from 'react';
import type { NotebookLmLogRecord, WorkspacePipelineStatus } from '../server/types.js';

export const UiIcon: React.FC<{
  kind: 'chevron' | 'play' | 'pause' | 'terminal' | 'expand' | 'copy';
  rotated?: boolean;
}> = ({ kind, rotated }) => {
  if (kind === 'play') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M6 4.75a1.25 1.25 0 0 1 1.9-.1l11.2 7.25a1.25 1.25 0 0 1 0 2.1L7.9 21.25A1.25 1.25 0 0 1 6 20.2V4.75Z" />
      </svg>
    );
  }
  const common = {
    width: 12,
    height: 12,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };
  if (kind === 'chevron') {
    return (
      <svg {...common} className={`nlm-chevron ${rotated ? 'is-open' : ''}`}>
        <path d="m6 9 6 6 6-6" />
      </svg>
    );
  }
  if (kind === 'pause') {
    return (
      <svg {...common}>
        <rect x="6" y="4" width="4" height="16" rx="1" />
        <rect x="14" y="4" width="4" height="16" rx="1" />
      </svg>
    );
  }
  if (kind === 'expand') {
    return (
      <svg {...common}>
        <polyline points="15 3 21 3 21 9" />
        <polyline points="9 21 3 21 3 15" />
        <line x1="21" y1="3" x2="14" y2="10" />
        <line x1="3" y1="21" x2="10" y2="14" />
      </svg>
    );
  }
  if (kind === 'copy') {
    return (
      <svg {...common}>
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
};

export const PipelineMetricsBar: React.FC<{
  pipeline: WorkspacePipelineStatus;
  paused: boolean;
}> = ({ pipeline, paused }) => {
  const counters: ReadonlyArray<readonly [string, number]> = [
    ['下载', pipeline.downloading],
    ['待上传', pipeline.downloadedBuffer],
    ['上传', pipeline.uploading],
    ['转录', pipeline.transcribing],
    ['翻译', pipeline.translating],
  ];
  return (
    <div className="nlm-pipeline-bar" data-testid="nlm-pipeline-bar">
      <div className="nlm-pipeline-metrics">
        <span className="nlm-pipeline-lead">
          <span className={`nlm-dot ${paused ? 'is-warn' : 'is-preparing'}`} />
          <span>{paused ? '已暂停' : '流水线执行中'}</span>
        </span>
        {counters.map(([label, val]) => (
          <span key={label} className="nlm-metric-chip">
            {label} <strong className="nlm-mono">{val}</strong>
          </span>
        ))}
        <span className="nlm-metric-chip is-ok">
          完成{' '}
          <strong className="nlm-mono">
            {pipeline.completedRows}/{pipeline.totalRows}
          </strong>
        </span>
        {pipeline.notebooks.map((nb) => (
          <span
            key={`${nb.profileId}::${nb.notebookId}`}
            className={`nlm-metric-chip ${nb.full ? 'is-warn' : ''}`}
          >
            {nb.displayName}{' '}
            <span className="nlm-mono">
              {nb.sourceCount}/{nb.maxSources}
            </span>
          </span>
        ))}
      </div>
      {!paused ? <div className="nlm-pipeline-shimmer" aria-hidden="true" /> : null}
      {pipeline.waitingForQuota ? (
        <div className="nlm-backpressure-banner">
          <UiIcon kind="pause" />
          <span>{pipeline.backpressureReason || '笔记本已满，等待翻译释放空间'}</span>
        </div>
      ) : null}
    </div>
  );
};

export const LogDrawer: React.FC<{
  logs: readonly NotebookLmLogRecord[];
  onClose: () => void;
}> = ({ logs, onClose }) => (
  <div className="nlm-log-drawer">
    <div className="nlm-log-drawer-hd">
      <span className="nlm-mono">操作日志 ({logs.length})</span>
      <button type="button" className="nlm-btn nlm-btn-xs" onClick={onClose}>
        收起
      </button>
    </div>
    <div className="nlm-log-box">
      {logs.length === 0 ? (
        <div>暂无操作日志</div>
      ) : (
        logs.map((log) => (
          <div key={log.id} className="nlm-log-line">
            <span className="nlm-log-ts">[{log.createdAt.slice(11, 19)}]</span>{' '}
            <span className={`nlm-log-lvl is-${log.level}`}>[{log.level.toUpperCase()}]</span>{' '}
            <span>{log.message}</span>
          </div>
        ))
      )}
    </div>
  </div>
);

export const RecordPreviewModal: React.FC<{
  title: string;
  content: string;
  onClose: () => void;
}> = ({ title, content, onClose }) => (
  <div className="nlm-modal-backdrop" onClick={onClose}>
    <div className="nlm-modal" onClick={(e) => e.stopPropagation()}>
      <div className="nlm-modal-hd">
        <strong className="nlm-drawer-title">{title}</strong>
        <button type="button" className="nlm-btn nlm-btn-xs" onClick={onClose}>
          关闭
        </button>
      </div>
      <pre className="nlm-modal-pre">{content}</pre>
    </div>
  </div>
);
