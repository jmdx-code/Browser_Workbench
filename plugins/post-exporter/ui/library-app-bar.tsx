import type { ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { HostShellNav } from './host-shell-nav.js';
import type { LibraryBootstrapPayload, LibraryPreIndexStatus } from './library-api.js';
import { IconActivity, LibEmblemIcon } from './library-icons.js';
import type { LibraryReadingSessionRecord } from './library-reading-api.js';
import type { Stage2ASandboxStatus, WriteBatchRecord } from './library-write-api.js';
import { countReadyNodes } from './types.js';

export interface LibraryAppBarProps {
  readonly bootstrap: LibraryBootstrapPayload | null;
  readonly activeDirId: string | null;
  readonly activeViewLabel?: string;
  readonly sandboxWritable: boolean;
  readonly sandboxStatus: Stage2ASandboxStatus | null;
  readonly lastReadingSession?: LibraryReadingSessionRecord | null;
  readonly resumingSession?: boolean;
  readonly onlineServiceCount: number;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly activeTaskCount: number;
  readonly activeWriteBatch: WriteBatchRecord | null;
  readonly preIndex: LibraryPreIndexStatus | null;
  readonly errorTaskCount: number;
  readonly onSwitchDirectory?: (nextDirId: string) => void;
  readonly onResumeLastReading?: () => void;
  readonly onClearLastReading?: () => void;
  readonly onSwitchToLegacy: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenTasks: () => void;
  readonly onOpenInstantCrawl?: () => void;
}

const CAPSULE_SERVICES: ReadonlyArray<{
  readonly id: string;
  readonly shortLabel: string;
}> = [
  { id: 'facebook', shortLabel: 'FB' },
  { id: 'instagram', shortLabel: 'IG' },
  { id: 'youtube', shortLabel: 'YT' },
  { id: 'google-lens', shortLabel: 'Lens' },
  { id: 'ai-studio', shortLabel: 'AI' },
  { id: 'colab', shortLabel: 'Colab' },
  { id: 'notebooklm', shortLabel: 'NLM' },
];

export function LibraryAppBar({
  bootstrap,
  sandboxWritable,
  sandboxStatus,
  onlineServiceCount,
  serviceSnapshot = null,
  activeTaskCount,
  activeWriteBatch,
  preIndex,
  errorTaskCount,
  onSwitchToLegacy,
  onOpenSettings,
  onOpenTasks,
  onOpenInstantCrawl,
}: LibraryAppBarProps): ReactElement {
  return (
    <header className="pl-appbar">
      <HostShellNav />
      <div className="pl-brand">
        <span className="pl-emblem" aria-hidden="true">
          <LibEmblemIcon />
        </span>
        <span>贴文库</span>
      </div>

      {sandboxWritable ? (
        <span className="pl-pill-sandbox" data-testid="pl-sandbox-badge">
          {sandboxStatus?.badgeLabel || '测试副本'} · 单页可写
        </span>
      ) : null}

      {bootstrap?.authState === 'network_degraded' ? (
        <span className="pl-pill-warn" title={bootstrap.authError ?? ''}>
          网络波动 · 仅本地快照
        </span>
      ) : null}

      <div className="pl-grow" />

      <button
        type="button"
        className="pl-carrier-capsule"
        data-testid="pl-open-services-btn"
        style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
        title={`点击配置浏览器与 AI 服务载体（当前在线 ${onlineServiceCount}）`}
        onClick={onOpenSettings}
      >
        {serviceSnapshot ? (
          <>
            <span
              className={onlineServiceCount > 0 ? 'pl-dot dot-ok' : 'pl-dot dot-warn'}
              style={{ flexShrink: 0 }}
              aria-hidden="true"
            />
            {CAPSULE_SERVICES.map((svc, idx) => {
              const count = countReadyNodes(serviceSnapshot, svc.id);
              const dotCls = count > 0 ? 'pl-dot dot-ok' : 'pl-dot dot-neutral';
              return (
                <span
                  key={svc.id}
                  className="pl-hide-narrow"
                  style={{ whiteSpace: 'nowrap' }}
                  title={`${svc.shortLabel}: ${count} 个就绪载体`}
                >
                  {idx > 0 ? (
                    <span style={{ color: 'var(--pl-faint)', margin: '0 3px' }}>·</span>
                  ) : null}
                  <span
                    className={dotCls}
                    style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: 3 }}
                  />
                  <span>{svc.shortLabel}</span>
                </span>
              );
            })}
          </>
        ) : (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className={onlineServiceCount > 0 ? 'pl-dot dot-ok' : 'pl-dot dot-warn'} />
            <span>载体就绪 {onlineServiceCount}</span>
          </span>
        )}
        <span className="pl-capsule-cta" style={{ whiteSpace: 'nowrap' }}>
          配置载体 ▾
        </span>
      </button>

      <button
        type="button"
        className="pl-btn pl-btn-ghost pl-btn-sm"
        data-testid="pl-open-tasks-btn"
        onClick={onOpenTasks}
      >
        <IconActivity />
        <span>任务中心</span>
        {activeTaskCount > 0 || Boolean(activeWriteBatch) || preIndex?.running ? (
          <span className="pl-dot dot-ok dot-pulse" />
        ) : errorTaskCount > 0 ? (
          <span className="pl-dot dot-warn" />
        ) : null}
      </button>

      <button
        type="button"
        className="pl-btn pl-btn-sm"
        data-testid="pl-switch-legacy-btn"
        title="切回旧版工作台执行全平台导贴文、精准回填与即时导出"
        onClick={onSwitchToLegacy}
      >
        工作台模式
      </button>

      {onOpenInstantCrawl ? (
        <button
          type="button"
          className="pl-btn pl-btn-primary pl-btn-sm"
          data-testid="pl-open-instant-crawl-btn"
          title="粘贴任意贴文或主页链接即时采集并自动入库"
          onClick={onOpenInstantCrawl}
        >
          <span>+ 即时采链接</span>
        </button>
      ) : null}
    </header>
  );
}
