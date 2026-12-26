import { useEffect, useState, type ReactElement } from 'react';
import {
  fetchBackfillBatchDetailApi,
  formatBackfillFieldChip,
  formatBackfillResultStatusLabel,
  type BackfillRowOutcomeDetail,
} from './library-backfill-api.js';
import { IconRefresh } from './library-icons.js';

export interface BackfillRowResultsPanelProps {
  readonly batchId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly refreshToken: number;
  readonly onLocateRow?: (target: {
    readonly pageId: string;
    readonly pageName: string;
    readonly sourceRecordId: string;
    readonly postId: string;
    readonly sheetRowNumber: number | null;
  }) => void;
}

export function BackfillRowResultsPanel({
  batchId,
  pageId,
  pageName,
  refreshToken,
  onLocateRow,
}: BackfillRowResultsPanelProps): ReactElement {
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<readonly BackfillRowOutcomeDetail[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void fetchBackfillBatchDetailApi(batchId)
      .then((res) => {
        if (active) setRows(res.rows);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [batchId, refreshToken]);

  if (loading && rows.length === 0) {
    return (
      <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', padding: '6px 0' }}>
        <IconRefresh spinning /> 正在加载逐行回填结果...
      </div>
    );
  }

  if (error) {
    return (
      <div className="pl-state-warn" style={{ fontSize: 11.5 }}>
        {error}
      </div>
    );
  }

  if (rows.length === 0) {
    return <div style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>暂无逐行明细记录。</div>;
  }

  return (
    <div className="pl-backfill-row-list" data-testid={`pl-backfill-results-${batchId}`}>
      {rows.map((row, idx) => (
        <div
          key={`${row.rowNumber ?? 'x'}_${row.postId}_${idx}`}
          className="pl-backfill-row-item"
          data-testid={`pl-backfill-row-outcome-${row.rowNumber ?? idx}`}
        >
          <div className="pl-backfill-row-top">
            <span className="pl-backfill-row-num">
              {row.rowNumber !== null ? `#${row.rowNumber}` : '#?'}
            </span>
            <span className="pl-backfill-row-id">{row.postId || '无 ID'}</span>
            <span className="pl-backfill-row-copy">{row.shortCopy || row.summaryText}</span>
            {onLocateRow && row.sourceRecordId ? (
              <button
                type="button"
                className="pl-btn pl-btn-ghost pl-btn-sm"
                data-testid={`pl-backfill-locate-row-${row.rowNumber ?? idx}`}
                style={{ marginLeft: 'auto', padding: '1px 6px', fontSize: 11 }}
                onClick={() =>
                  onLocateRow({
                    pageId,
                    pageName,
                    sourceRecordId: row.sourceRecordId,
                    postId: row.postId,
                    sheetRowNumber: row.rowNumber,
                  })
                }
              >
                定位原行
              </button>
            ) : null}
          </div>

          <div className="pl-backfill-row-meta">
            <span
              className={
                row.overallStatus === 'confirmed'
                  ? 'pl-state-ok'
                  : row.overallStatus === 'skipped'
                    ? 'pl-backfill-note'
                    : 'pl-state-warn'
              }
            >
              {row.summaryText}
            </span>
          </div>

          {row.fields.length > 0 ? (
            <div className="pl-backfill-chips" style={{ marginTop: 4 }}>
              {row.fields.map((f) => {
                const chipClass =
                  f.status === 'confirmed'
                    ? 'is-ok'
                    : f.status === 'skipped'
                      ? 'is-skip'
                      : f.status === 'conflict' ||
                          f.status === 'service_failed' ||
                          f.status === 'quarantined' ||
                          f.status === 'submitted_unknown'
                        ? 'is-warn'
                        : 'is-plan';
                return (
                  <span
                    key={f.targetId}
                    className={`pl-backfill-chip ${chipClass}`}
                    title={f.errorOrReason ?? f.generatedPreview ?? undefined}
                  >
                    {formatBackfillFieldChip(f.fieldKey)} ·{' '}
                    {formatBackfillResultStatusLabel(f.status)}
                    {f.errorOrReason ? `（${f.errorOrReason.slice(0, 36)}）` : ''}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
