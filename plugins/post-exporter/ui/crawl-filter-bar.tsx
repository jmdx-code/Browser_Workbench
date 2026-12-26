import React from 'react';
import type { CrawlLimitMode, DuplicateRowPolicy } from './types.js';

export interface CrawlFilterBarProps {
  readonly testIdPrefix: 'pe-dir' | 'pe-quick';
  readonly limitMode: CrawlLimitMode;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly onlyReels: boolean;
  readonly minLikes: number;
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly skipExportedToday?: boolean;
  readonly onChangeLimitMode: (mode: CrawlLimitMode) => void;
  readonly onChangeRecentDays: (days: number) => void;
  readonly onChangeMaxCount: (count: number) => void;
  readonly onToggleOnlyReels: (next: boolean) => void;
  readonly onChangeMinLikes: (likes: number) => void;
  readonly onChangeDuplicatePolicy: (policy: DuplicateRowPolicy) => void;
  readonly onToggleSkipExportedToday?: (next: boolean) => void;
}

const DAY_QUICK_PICKS = [3, 7, 15, 30] as const;
const COUNT_QUICK_PICKS = [20, 50, 100] as const;

export const CrawlFilterBar: React.FC<CrawlFilterBarProps> = ({
  testIdPrefix,
  limitMode,
  recentDays,
  maxCount,
  onlyReels,
  minLikes,
  duplicatePolicy,
  skipExportedToday,
  onChangeLimitMode,
  onChangeRecentDays,
  onChangeMaxCount,
  onToggleOnlyReels,
  onChangeMinLikes,
  onChangeDuplicatePolicy,
  onToggleSkipExportedToday,
}) => {
  return (
    <>
      <div className="pe-seg" role="group" aria-label="采集上限方式">
        <button
          type="button"
          data-testid={`${testIdPrefix}-limit-days`}
          className={`pe-seg-btn ${limitMode === 'recent_days' ? 'is-active' : ''}`}
          onClick={() => onChangeLimitMode('recent_days')}
        >
          按天数
        </button>
        <button
          type="button"
          data-testid={`${testIdPrefix}-limit-count`}
          className={`pe-seg-btn ${limitMode === 'max_count' ? 'is-active' : ''}`}
          onClick={() => onChangeLimitMode('max_count')}
        >
          按条数
        </button>
      </div>

      {limitMode === 'recent_days' ? (
        <div className="pe-days-cluster">
          <span className="pe-label">近</span>
          <input
            type="number"
            min={1}
            max={365}
            data-testid={`${testIdPrefix}-recent-days`}
            className="wb-input pe-compact-input pe-mono pe-num-xs"
            value={recentDays}
            onChange={(e) =>
              onChangeRecentDays(Math.max(1, Math.min(365, Number(e.target.value) || 7)))
            }
          />
          <span className="pe-label">天</span>
          <div className="pe-quick-picks">
            {DAY_QUICK_PICKS.map((d) => (
              <button
                key={d}
                type="button"
                className={`pe-quick-chip pe-mono ${recentDays === d ? 'is-active' : ''}`}
                onClick={() => onChangeRecentDays(d)}
              >
                {d}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="pe-days-cluster">
          <span className="pe-label">上限</span>
          <input
            type="number"
            min={1}
            max={5000}
            data-testid={`${testIdPrefix}-max-count`}
            className="wb-input pe-compact-input pe-mono pe-num-xs"
            value={maxCount}
            onChange={(e) =>
              onChangeMaxCount(Math.max(1, Math.min(5000, Number(e.target.value) || 30)))
            }
          />
          <span className="pe-label">条</span>
          <div className="pe-quick-picks">
            {COUNT_QUICK_PICKS.map((c) => (
              <button
                key={c}
                type="button"
                className={`pe-quick-chip pe-mono ${maxCount === c ? 'is-active' : ''}`}
                onClick={() => onChangeMaxCount(c)}
              >
                {c}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="pe-filter-right">
        <button
          type="button"
          data-testid={`${testIdPrefix}-only-reels`}
          aria-pressed={onlyReels}
          className={`pe-toggle-pill ${onlyReels ? 'is-on' : ''}`}
          onClick={() => onToggleOnlyReels(!onlyReels)}
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <rect
              x="1.5"
              y="2.5"
              width="11"
              height="9"
              rx="1.8"
              stroke="currentColor"
              strokeWidth="1.25"
            />
            <path d="M5.7 5.2L9.2 7L5.7 8.8V5.2Z" fill="currentColor" />
          </svg>
          仅 Reels
        </button>

        {onToggleSkipExportedToday ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-skip-exported-today`}
            aria-pressed={Boolean(skipExportedToday)}
            title="跳过母表「最后导出贴文日期」为今日的专页/小组行，便于当日断续补跑"
            className={`pe-toggle-pill ${skipExportedToday ? 'is-on' : ''}`}
            onClick={() => onToggleSkipExportedToday(!skipExportedToday)}
          >
            跳过今日已导
          </button>
        ) : null}

        <div className="pe-likes-inline">
          <span className="pe-label">点赞 ≥</span>
          <input
            type="number"
            min={0}
            data-testid={`${testIdPrefix}-min-likes`}
            className="wb-input pe-compact-input pe-mono pe-num-xs"
            value={minLikes}
            onChange={(e) => onChangeMinLikes(Math.max(0, Number(e.target.value) || 0))}
          />
        </div>

        <div className="pe-likes-inline">
          <span className="pe-label">重复</span>
          <select
            data-testid={`${testIdPrefix}-duplicate-policy`}
            className={`wb-select pe-compact-input pe-dup-select ${
              duplicatePolicy === 'overwrite_all' ? 'is-warn' : ''
            }`}
            title={
              duplicatePolicy === 'update_metrics'
                ? '已存在贴文仅刷新点赞/评论/分享/播放量，跳过耗时识图与翻译'
                : duplicatePolicy === 'overwrite_all'
                  ? '已存在贴文原地覆写正文/OCR/翻译与互动（新值为空时不擦除旧值）'
                  : '已存在贴文直接跳过，仅追加新贴'
            }
            value={duplicatePolicy}
            onChange={(e) => onChangeDuplicatePolicy(e.target.value as DuplicateRowPolicy)}
          >
            <option value="update_metrics">仅刷互动</option>
            <option value="overwrite_all">覆盖全部</option>
            <option value="skip">跳过重复</option>
          </select>
        </div>
      </div>
    </>
  );
};
