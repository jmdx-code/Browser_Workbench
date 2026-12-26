import { useEffect, useRef, useState, type ReactElement } from 'react';

export interface HostShellOtherPlugin {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  readonly state: string;
  readonly enabled: boolean;
}

export interface HostShellContextInfo {
  readonly embedded: boolean;
  readonly immersive: boolean;
  readonly pluginId: string;
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly onlineProfilesCount: number;
  readonly totalProfilesCount: number;
  readonly pendingReviewCount: number;
  readonly hostChromeVisible: boolean;
  readonly otherPlugins: readonly HostShellOtherPlugin[];
}

function isInsideHostIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

function postToWorkbenchHost(payload: Record<string, unknown>): void {
  try {
    if (typeof window === 'undefined' || window.self === window.top) return;
    window.parent.postMessage(payload, window.location.origin);
  } catch {
    // ignore cross-origin or detached parent errors
  }
}

function parseHostShellContext(raw: unknown): HostShellContextInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.embedded !== true) return null;
  const rawOthers = Array.isArray(obj.otherPlugins) ? obj.otherPlugins : [];
  const otherPlugins: HostShellOtherPlugin[] = [];
  for (const item of rawOthers) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.name !== 'string') continue;
    otherPlugins.push({
      id: rec.id,
      name: rec.name,
      running: Boolean(rec.running),
      state: typeof rec.state === 'string' ? rec.state : 'active',
      enabled: rec.enabled !== false,
    });
  }
  return {
    embedded: true,
    immersive: obj.immersive === true,
    pluginId: typeof obj.pluginId === 'string' ? obj.pluginId : '',
    pluginName: typeof obj.pluginName === 'string' ? obj.pluginName : '',
    pluginVersion: typeof obj.pluginVersion === 'string' ? obj.pluginVersion : '',
    onlineProfilesCount:
      typeof obj.onlineProfilesCount === 'number' && Number.isFinite(obj.onlineProfilesCount)
        ? obj.onlineProfilesCount
        : 0,
    totalProfilesCount:
      typeof obj.totalProfilesCount === 'number' && Number.isFinite(obj.totalProfilesCount)
        ? obj.totalProfilesCount
        : 0,
    pendingReviewCount:
      typeof obj.pendingReviewCount === 'number' && Number.isFinite(obj.pendingReviewCount)
        ? obj.pendingReviewCount
        : 0,
    hostChromeVisible: obj.hostChromeVisible === true,
    otherPlugins,
  };
}

export function HostShellNav({
  compact = false,
}: {
  readonly compact?: boolean;
}): ReactElement | null {
  const [embedded] = useState<boolean>(isInsideHostIframe);
  const [hostInfo, setHostInfo] = useState<HostShellContextInfo | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!embedded) return;
    postToWorkbenchHost({ type: 'workbench:claim-immersive-chrome' });
    postToWorkbenchHost({ type: 'workbench:plugin-ready' });

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const msg = ev.data as { type?: unknown; payload?: { hostShell?: unknown } } | null;
      if (!msg || msg.type !== 'workbench:context') return;
      const parsed = parseHostShellContext(msg.payload?.hostShell);
      if (parsed) setHostInfo(parsed);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [embedded]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  if (!embedded) return null;

  const onlineCount = hostInfo?.onlineProfilesCount ?? 0;
  const totalCount = hostInfo?.totalProfilesCount ?? 0;
  const pendingReview = hostInfo?.pendingReviewCount ?? 0;
  const hostChromeVisible = hostInfo?.hostChromeVisible ?? false;
  const otherPlugins = hostInfo?.otherPlugins ?? [];

  return (
    <div
      ref={wrapRef}
      className={`pl-host-nav ${compact ? 'is-compact' : ''}`}
      data-testid="pl-host-shell-nav"
    >
      <button
        type="button"
        className="pl-host-back-btn"
        data-testid="pl-host-return-main-btn"
        title="返回浏览器工作台主界面"
        onClick={() => postToWorkbenchHost({ type: 'workbench:navigate-host', target: 'main' })}
      >
        <span aria-hidden="true">←</span>
        <span>工作台</span>
      </button>

      <button
        type="button"
        className={`pl-host-menu-btn ${menuOpen ? 'is-open' : ''}`}
        data-testid="pl-host-menu-trigger"
        aria-expanded={menuOpen}
        title="切换其他插件、展开工作台顶栏或热重载插件"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <span>工具</span>
        <span className="pl-host-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {menuOpen ? (
        <div className="pl-host-popover" role="menu" data-testid="pl-host-menu-popover">
          <div className="pl-host-pop-meta">
            <span>
              <span
                className={`pl-dot ${onlineCount > 0 ? 'dot-ok' : 'dot-neutral'}`}
                style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: 5 }}
              />
              在线 Chrome {onlineCount}/{totalCount}
            </span>
            {pendingReview > 0 ? (
              <span className="pl-host-pop-warn">待核对 {pendingReview}</span>
            ) : null}
          </div>

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-main"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:navigate-host', target: 'main' });
            }}
          >
            <span>返回主工作台</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-hub"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:navigate-host', target: 'hub' });
            }}
          >
            <span>扩展工具箱主页</span>
          </button>

          {otherPlugins.length > 0 ? (
            <>
              <div className="pl-host-pop-sep" />
              <div className="pl-host-pop-label">切换其他工具</div>
              {otherPlugins.map((pl) => (
                <button
                  key={pl.id}
                  type="button"
                  role="menuitem"
                  disabled={!pl.enabled}
                  className="pl-host-pop-item"
                  onClick={() => {
                    setMenuOpen(false);
                    postToWorkbenchHost({
                      type: 'workbench:navigate-host',
                      target: 'plugin',
                      pluginId: pl.id,
                    });
                  }}
                >
                  <span className="pl-host-pop-name">{pl.name}</span>
                  {pl.running ? <span className="pl-host-pop-tag">运行中</span> : null}
                </button>
              ))}
            </>
          ) : null}

          <div className="pl-host-pop-sep" />

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-toggle-chrome"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:toggle-host-chrome' });
            }}
          >
            <span>{hostChromeVisible ? '隐藏顶部工作台栏' : '显示顶部工作台栏'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-refresh-ui"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:reload-plugin', mode: 'ui' });
            }}
          >
            <span>刷新插件界面</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-reload-full"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:reload-plugin', mode: 'full' });
            }}
          >
            <span>热重载插件</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="pl-host-pop-item"
            data-testid="pl-host-menu-manager"
            onClick={() => {
              setMenuOpen(false);
              postToWorkbenchHost({ type: 'workbench:navigate-host', target: 'manager' });
            }}
          >
            <span>插件管理与总线</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
