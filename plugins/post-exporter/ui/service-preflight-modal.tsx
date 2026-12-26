import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BrowserServiceId,
  BrowserServiceMatrixSnapshot,
} from '../../../src/shared/plugin-sdk.js';
import { BrowserServiceMatrix } from '../../_shared/service-matrix.js';
import {
  evaluatePreflightItemsAgainstSnapshot,
  evaluateServicePreflight,
  type PreflightServiceGap,
  type ServicePreflightInput,
  type ServicePreflightResult,
} from './service-preflight.js';
import { CARRIER_SCHEMES_STORAGE_KEY, PLUGIN_ID, SHARED_SERVICES } from './types.js';

export interface ServicePreflightModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly result: ServicePreflightResult | null;
  readonly servicesNeeded: readonly BrowserServiceId[];
  readonly presetsStorageKey?: string;
  readonly preflightInput?: ServicePreflightInput | null;
  readonly onClose: () => void;
  readonly onConfirmLaunch: () => void;
  readonly onSkipOptionalLaunch?: () => void;
}

const PREFLIGHT_MODAL_CSS = `
.pe-pf-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.42);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  z-index: 80;
}
.pe-pf-modal {
  width: 100%;
  max-width: 880px;
  max-height: calc(100vh - 40px);
  background: var(--bg-surface, #FFFFFF);
  color: var(--text-primary, #111827);
  border: 1px solid var(--border-subtle, rgba(15, 23, 42, 0.08));
  border-radius: 16px;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.18), 0 0 0 1px rgba(15, 23, 42, 0.06);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
}
.pe-pf-head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle, rgba(15, 23, 42, 0.08));
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  background: #FFFFFF;
}
.pe-pf-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  color: #111827;
  display: flex;
  align-items: center;
  gap: 8px;
}
.pe-pf-sub {
  font-size: 12px;
  color: #6B7280;
  margin-top: 3px;
}
.pe-pf-body {
  padding: 16px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
  min-height: 0;
  background: #F6F7F9;
}
.pe-pf-gap {
  padding: 11px 14px;
  border-radius: 10px;
  background: #FFFFFF;
  border: 1px solid rgba(15, 23, 42, 0.08);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.pe-pf-gap.is-blocking {
  background: #FEF2F2;
  border-color: rgba(220, 38, 38, 0.25);
}
.pe-pf-gap.is-optional {
  background: #FFFBEB;
  border-color: rgba(217, 119, 6, 0.25);
}
.pe-pf-gap.is-ready {
  background: #ECFDF5;
  border-color: rgba(5, 150, 105, 0.24);
}
.pe-pf-gap-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: #111827;
}
.pe-pf-gap-count {
  font-size: 11.5px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 6px;
  background: #FFFFFF;
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #4B5563;
  font-variant-numeric: tabular-nums;
}
.pe-pf-gap-desc {
  font-size: 12px;
  color: #4B5563;
  margin-top: 4px;
  line-height: 1.5;
}
.pe-pf-gap-tag {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}
.pe-pf-gap-tag.is-blocking { color: #B91C1C; }
.pe-pf-gap-tag.is-optional { color: #B45309; }
.pe-pf-gap-tag.is-ready { color: #047857; }
.pe-pf-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
}
.pe-pf-dot.is-ok { background: #10B981; }
.pe-pf-dot.is-warn { background: #D97706; }
.pe-pf-dot.is-err { background: #DC2626; }
.pe-pf-matrix-card {
  background: #FFFFFF;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 12px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  --rail: #F6F7F9;
  --surface: #FFFFFF;
  --surface-3: #EBEEF3;
  --line: rgba(15, 23, 42, 0.08);
  --line-strong: rgba(15, 23, 42, 0.15);
  --text: #111827;
  --text-2: #4B5563;
  --text-3: #8B95A5;
  --brand: #059669;
  --brand-soft: #ECFDF5;
  --accent-border: rgba(5, 150, 105, 0.24);
  --err: #DC2626;
}
.pe-pf-matrix-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: #4B5563;
}
.pe-pf-foot {
  padding: 12px 18px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
  background: #F8FAFC;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.pe-pf-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid rgba(15, 23, 42, 0.15);
  background: #FFFFFF;
  color: #111827;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.pe-pf-btn:hover:not(:disabled) {
  background: #F1F3F6;
  border-color: rgba(15, 23, 42, 0.24);
}
.pe-pf-btn:disabled {
  background: #E5E7EB;
  border-color: #D1D5DB;
  color: #6B7280;
  cursor: not-allowed;
  opacity: 1;
}
.pe-pf-btn-primary {
  height: 34px;
  padding: 0 14px;
  background: #059669;
  border-color: #059669;
  color: #FFFFFF;
  font-weight: 600;
}
.pe-pf-btn-primary:hover:not(:disabled) {
  background: #047857;
  border-color: #047857;
}
.pe-pf-btn-primary:disabled {
  background: #E5E7EB;
  border-color: #D1D5DB;
  color: #6B7280;
  opacity: 1;
}
.pe-pf-btn-close {
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  background: transparent;
  color: #4B5563;
}
.pe-pf-btn-close:hover {
  background: #F1F3F6;
  color: #111827;
}
`;

export const ServicePreflightModal: React.FC<ServicePreflightModalProps> = ({
  open,
  title,
  subtitle,
  result,
  servicesNeeded,
  presetsStorageKey = CARRIER_SCHEMES_STORAGE_KEY,
  preflightInput,
  onClose,
  onConfirmLaunch,
  onSkipOptionalLaunch,
}) => {
  const [liveSnapshot, setLiveSnapshot] = useState<BrowserServiceMatrixSnapshot | null>(null);

  useEffect(() => {
    setLiveSnapshot(null);
  }, [open, result]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose]);

  const handleSnapshotChange = useCallback((next: BrowserServiceMatrixSnapshot) => {
    if (next.updatedAtMs > 0 || next.browsers.length > 0) {
      setLiveSnapshot(next);
    }
  }, []);

  const effectiveResult = useMemo<ServicePreflightResult | null>(() => {
    if (!result) return null;
    if (!liveSnapshot) return result;
    if (preflightInput) {
      return evaluateServicePreflight({ ...preflightInput, snapshot: liveSnapshot });
    }
    return evaluatePreflightItemsAgainstSnapshot(result.items, liveSnapshot);
  }, [liveSnapshot, preflightInput, result]);

  const matrixServices = useMemo<readonly BrowserServiceId[]>(() => {
    if (servicesNeeded.length > 0) return servicesNeeded;
    if (effectiveResult && effectiveResult.neededServices.length > 0) {
      return effectiveResult.neededServices;
    }
    return [...SHARED_SERVICES];
  }, [effectiveResult, servicesNeeded]);

  if (!open || !effectiveResult) return null;

  const missingCount =
    effectiveResult.missingRequired.length + effectiveResult.missingOptional.length;
  const allReady = effectiveResult.ok;
  const hasBlockingGaps = effectiveResult.hasBlockingGaps;
  const canSkipOptional = !hasBlockingGaps && effectiveResult.hasOptionalGaps;

  const headerDotClass = allReady ? 'is-ok' : hasBlockingGaps ? 'is-err' : 'is-warn';
  const headerHeading = allReady
    ? `${title} — 全部就绪`
    : `${title} — 发现 ${missingCount} 项未就绪服务`;

  return (
    <div
      className="pe-pf-backdrop"
      data-testid="pe-service-preflight-modal"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>{PREFLIGHT_MODAL_CSS}</style>
      <div className="pe-pf-modal" role="dialog" aria-modal="true" aria-label={headerHeading}>
        <div className="pe-pf-head">
          <div>
            <h2 className="pe-pf-title">
              <span className={`pe-pf-dot ${headerDotClass}`} />
              <span>{headerHeading}</span>
            </h2>
            <div className="pe-pf-sub">
              {subtitle || '请直接在下方矩阵勾选并就绪所需浏览器载体，或显式确认跳过可选项。'}
            </div>
          </div>
          <button
            type="button"
            className="pe-pf-btn pe-pf-btn-close"
            data-testid="pe-pf-close"
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="pe-pf-body">
          {effectiveResult.items.map((item: PreflightServiceGap) => {
            const stateClass =
              item.severity === 'ready'
                ? 'is-ready'
                : item.severity === 'required'
                  ? 'is-blocking'
                  : 'is-optional';
            const dotClass =
              item.severity === 'ready'
                ? 'is-ok'
                : item.severity === 'required'
                  ? 'is-err'
                  : 'is-warn';
            const tagClass =
              item.severity === 'ready'
                ? 'is-ready'
                : item.severity === 'required'
                  ? 'is-blocking'
                  : 'is-optional';
            const tagText =
              item.severity === 'ready'
                ? `已就绪 ${item.readyCount} 窗口`
                : item.severity === 'required'
                  ? '必选 · 阻塞启动'
                  : '建议开启 · 可跳过';

            return (
              <div
                key={String(item.serviceId)}
                className={`pe-pf-gap ${stateClass}`}
                data-testid={`pe-pf-gap-${String(item.serviceId)}`}
                data-severity={item.severity}
              >
                <div>
                  <div className="pe-pf-gap-title">
                    <span className={`pe-pf-dot ${dotClass}`} />
                    <span>{item.label}</span>
                    <span className="pe-pf-gap-count">
                      {item.readyCount > 0 ? `就绪 ${item.readyCount}` : '当前就绪 0'}
                    </span>
                  </div>
                  <div className="pe-pf-gap-desc">
                    {item.severity === 'ready'
                      ? '服务已在线就绪，可正常执行。'
                      : `${item.reason} ${item.consequence}`.trim()}
                  </div>
                </div>
                <span className={`pe-pf-gap-tag ${tagClass}`}>{tagText}</span>
              </div>
            );
          })}

          <div className="pe-pf-matrix-card">
            <div className="pe-pf-matrix-hint">
              <strong>就地快捷勾选浏览器载体</strong>
              <span>勾选后上方状态实时变绿并自动解锁启动按钮</span>
            </div>
            <BrowserServiceMatrix
              pluginId={PLUGIN_ID}
              title="所需载体矩阵"
              services={matrixServices}
              compactSummary={false}
              defaultCollapsed={false}
              showColumnSelectAll
              layout="table"
              collapsible={false}
              hideHeader={true}
              presetsStorageKey={presetsStorageKey}
              onSnapshotChange={handleSnapshotChange}
            />
          </div>
        </div>

        <div className="pe-pf-foot">
          <button
            type="button"
            className="pe-pf-btn"
            data-testid="pe-pf-skip-optional"
            disabled={!canSkipOptional}
            onClick={() => {
              if (onSkipOptionalLaunch) {
                onSkipOptionalLaunch();
              } else {
                onConfirmLaunch();
              }
            }}
          >
            确认跳过可选缺口继续
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="pe-pf-btn"
              data-testid="pe-pf-cancel"
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="pe-pf-btn pe-pf-btn-primary"
              data-testid="pe-pf-confirm"
              disabled={hasBlockingGaps}
              onClick={onConfirmLaunch}
            >
              {hasBlockingGaps
                ? '等待必选服务就绪'
                : allReady
                  ? '全部就绪，立即启动'
                  : '忽略可选项并启动'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
