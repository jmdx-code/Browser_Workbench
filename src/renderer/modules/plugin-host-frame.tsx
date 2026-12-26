import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ArrowLeft, LayoutGrid, PanelTop, RefreshCw, RotateCcw } from 'lucide-react';
import { profileDisplayName, type Profile } from '../../shared/contracts.js';
import type { PluginsOverview, PluginStatusSnapshot } from '../../shared/plugin-sdk.js';
import { resolveToolboxPluginIcon } from './toolbox/toolbox-icons.js';

const SOURCE_LABEL: Record<PluginStatusSnapshot['source'], string> = {
  builtin: '内置',
  external: '外部热插拔',
  override: '外部覆盖',
};

const LIGHT_IMMERSIVE_PLUGIN_IDS = new Set<string>(['post-exporter']);

export interface PluginHostFrameProps {
  readonly plugin: PluginStatusSnapshot | null;
  readonly overview?: PluginsOverview | null;
  readonly profiles: readonly Profile[];
  readonly selectedProfileIds: ReadonlySet<string>;
  readonly onlineProfilesCount?: number;
  readonly totalProfilesCount?: number;
  readonly pendingReviewCount?: number;
  readonly hostChromeVisible?: boolean;
  readonly onToggleHostChrome?: () => void;
  readonly onExitToolbox?: () => void;
  readonly onSelectHub?: () => void;
  readonly onSelectManager?: () => void;
  readonly onSelectPlugin?: (pluginId: string) => void;
  readonly onReload: (pluginId: string) => Promise<void>;
  readonly onNotify: (message: string) => void;
}

export function PluginHostFrame({
  plugin,
  overview = null,
  profiles,
  selectedProfileIds,
  onlineProfilesCount,
  totalProfilesCount,
  pendingReviewCount = 0,
  hostChromeVisible = false,
  onToggleHostChrome,
  onExitToolbox,
  onSelectHub,
  onSelectManager,
  onSelectPlugin,
  onReload,
  onNotify,
}: PluginHostFrameProps): ReactElement {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [frameRevision, setFrameRevision] = useState(0);
  const [reloading, setReloading] = useState(false);
  const defaultImmersive = Boolean(plugin && LIGHT_IMMERSIVE_PLUGIN_IDS.has(plugin.id));
  const [immersiveClaimed, setImmersiveClaimed] = useState<boolean>(defaultImmersive);

  useEffect(() => {
    setImmersiveClaimed(Boolean(plugin && LIGHT_IMMERSIVE_PLUGIN_IDS.has(plugin.id)));
  }, [plugin?.id]);

  const resolvedOnlineCount = useMemo(
    () => onlineProfilesCount ?? profiles.filter((p) => p.online).length,
    [onlineProfilesCount, profiles],
  );
  const resolvedTotalCount = totalProfilesCount ?? profiles.length;

  const otherPlugins = useMemo(
    () =>
      (overview?.plugins ?? [])
        .filter((pl) => pl.hasUi && pl.id !== plugin?.id)
        .map((pl) => ({
          id: pl.id,
          name: pl.name,
          running: pl.running,
          state: pl.state,
          enabled: pl.enabled,
        })),
    [overview?.plugins, plugin?.id],
  );

  const contextPayload = useMemo(
    () => ({
      selectedProfileIds: [...selectedProfileIds],
      profiles: profiles.map((p) => ({
        id: p.id,
        displayName: profileDisplayName(p),
        online: p.online,
        readyForTasks: p.online && p.synced && p.phase === 'PAUSED' && p.unresolved === 0,
        accountName: p.account.name,
        accountState: p.account.state,
      })),
      hostShell: {
        embedded: true,
        immersive: true,
        pluginId: plugin?.id ?? '',
        pluginName: plugin?.name ?? '',
        pluginVersion: plugin?.version ?? '',
        onlineProfilesCount: resolvedOnlineCount,
        totalProfilesCount: resolvedTotalCount,
        pendingReviewCount,
        hostChromeVisible,
        otherPlugins,
      },
    }),
    [
      profiles,
      selectedProfileIds,
      plugin?.id,
      plugin?.name,
      plugin?.version,
      resolvedOnlineCount,
      resolvedTotalCount,
      pendingReviewCount,
      hostChromeVisible,
      otherPlugins,
    ],
  );

  const postContextToFrame = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(
        { type: 'workbench:context', payload: contextPayload },
        window.location.origin,
      );
    } catch {}
  }, [contextPayload]);

  const triggerReloadPlugin = useCallback(async () => {
    if (!plugin || reloading) return;
    setReloading(true);
    try {
      await onReload(plugin.id);
      setFrameRevision((n) => n + 1);
      onNotify(`已热重载插件：${plugin.name}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '热重载失败');
    } finally {
      setReloading(false);
    }
  }, [plugin, reloading, onReload, onNotify]);

  useEffect(() => {
    postContextToFrame();
  }, [postContextToFrame]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const msg = ev.data as {
        type?: unknown;
        message?: unknown;
        target?: unknown;
        pluginId?: unknown;
        mode?: unknown;
      } | null;
      if (!msg) return;
      if (msg.type === 'workbench:plugin-ready') {
        postContextToFrame();
      } else if (msg.type === 'workbench:claim-immersive-chrome') {
        setImmersiveClaimed(true);
        postContextToFrame();
      } else if (msg.type === 'workbench:toast' && typeof msg.message === 'string' && msg.message) {
        onNotify(msg.message);
      } else if (msg.type === 'workbench:toggle-host-chrome') {
        onToggleHostChrome?.();
      } else if (msg.type === 'workbench:navigate-host') {
        if (msg.target === 'main') {
          onExitToolbox?.();
        } else if (msg.target === 'hub') {
          onSelectHub?.();
        } else if (msg.target === 'manager') {
          onSelectManager?.();
        } else if (msg.target === 'plugin' && typeof msg.pluginId === 'string' && msg.pluginId) {
          onSelectPlugin?.(msg.pluginId);
        }
      } else if (msg.type === 'workbench:reload-plugin') {
        if (msg.mode === 'full') {
          void triggerReloadPlugin();
        } else {
          setFrameRevision((n) => n + 1);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    postContextToFrame,
    onNotify,
    onToggleHostChrome,
    onExitToolbox,
    onSelectHub,
    onSelectManager,
    onSelectPlugin,
    triggerReloadPlugin,
  ]);

  if (!plugin || !plugin.hasUi || !plugin.uiUrl) {
    return (
      <div className="flex h-full items-center justify-center bg-[#F6F7F9] p-8">
        <div className="max-w-md rounded-xl border border-slate-200 bg-white px-7 py-6 text-center shadow-xs">
          <h3 className="text-sm font-semibold text-slate-900">插件界面未就绪</h3>
          <p className="mt-1.5 text-xs text-slate-500">
            {plugin?.lastError || '该插件未启用、未提供前端界面或已被移除。'}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            {onSelectHub ? (
              <button
                type="button"
                onClick={onSelectHub}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <LayoutGrid size={12} />
                <span>返回工具箱主页</span>
              </button>
            ) : null}
            {onExitToolbox ? (
              <button
                type="button"
                onClick={onExitToolbox}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                <ArrowLeft size={12} />
                <span>返回主工作台</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const iframeSrc = `${plugin.uiUrl}?rev=${plugin.loadedAt ?? 0}_${frameRevision}`;

  return (
    <div
      className={`flex h-full min-h-0 flex-col ${
        immersiveClaimed ? 'bg-[#F6F7F9]' : 'bg-[#111113]'
      }`}
      data-testid="plugin-host-frame"
      data-immersive-claimed={immersiveClaimed ? 'true' : 'false'}
    >
      {!immersiveClaimed && (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-white/[0.08] bg-[#141417] px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            {onExitToolbox ? (
              <button
                type="button"
                data-testid="plugin-frame-return-main-btn"
                onClick={onExitToolbox}
                title="返回主工作台"
                className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.12] bg-white/[0.04] px-2 text-[11.5px] font-medium text-[#D4D4D8] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5]"
              >
                <ArrowLeft size={12} />
                <span>工作台</span>
              </button>
            ) : null}
            {onSelectHub ? (
              <button
                type="button"
                data-testid="plugin-frame-return-hub-btn"
                onClick={onSelectHub}
                title="返回工具箱主页切换其他工具"
                className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.1] bg-transparent px-2 text-[11.5px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5]"
              >
                <LayoutGrid size={12} />
                <span>工具箱</span>
              </button>
            ) : null}
            <span className="h-3.5 w-px bg-white/[0.1]" aria-hidden="true" />
            <span className="inline-grid h-6 w-6 shrink-0 place-content-center rounded-[5px] border border-white/[0.12] bg-[#18181B] text-[#2E9B77]">
              {resolveToolboxPluginIcon(plugin.id, plugin.icon, { size: 13 })}
            </span>
            <span className="truncate text-[13px] font-semibold text-[#F4F4F5]">{plugin.name}</span>
            <span className="font-mono text-[11px] text-[#71717A] tabular-nums">
              v{plugin.version}
            </span>
            <span className="rounded-[5px] border border-white/[0.08] bg-[#18181B] px-1.5 py-0.5 text-[10.5px] font-medium text-[#A1A1AA]">
              {SOURCE_LABEL[plugin.source]}
            </span>
            {plugin.running && (
              <span className="inline-flex items-center gap-1 rounded-[5px] bg-[#2E9B77]/[0.14] px-2 py-0.5 text-[10.5px] font-medium text-[#34A87F]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#34A87F]" />
                运行中
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className="hidden items-center gap-1.5 rounded-[5px] border border-white/[0.08] bg-[#18181B] px-2 py-1 text-[11px] text-[#A1A1AA] tabular-nums sm:inline-flex"
              title={`在线 Chrome：${resolvedOnlineCount}/${resolvedTotalCount}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  resolvedOnlineCount > 0 ? 'bg-[#34A87F]' : 'bg-[#52525B]'
                }`}
              />
              <span>
                在线 {resolvedOnlineCount}/{resolvedTotalCount}
              </span>
            </span>
            {onToggleHostChrome ? (
              <button
                type="button"
                data-testid="plugin-frame-toggle-topbar-btn"
                onClick={onToggleHostChrome}
                title={hostChromeVisible ? '隐藏顶部工作台导航栏' : '临时展开顶部工作台导航栏'}
                className={`inline-flex h-7 items-center gap-1 rounded-[6px] border px-2 text-[11.5px] font-medium transition-colors ${
                  hostChromeVisible
                    ? 'border-[#2E9B77]/50 bg-[#2E9B77]/15 text-[#34A87F]'
                    : 'border-white/[0.12] bg-transparent text-[#A1A1AA] hover:bg-[#202024] hover:text-[#F4F4F5]'
                }`}
              >
                <PanelTop size={11} />
                <span>{hostChromeVisible ? '收起顶栏' : '顶栏'}</span>
              </button>
            ) : null}
            <button
              type="button"
              disabled={reloading}
              onClick={() => setFrameRevision((n) => n + 1)}
              title="仅刷新插件前端视图"
              className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.14] bg-transparent px-2.5 text-[11.5px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5] active:translate-y-px disabled:opacity-45"
            >
              <RefreshCw size={11} />
              <span>刷新界面</span>
            </button>
            <button
              type="button"
              disabled={reloading}
              onClick={() => void triggerReloadPlugin()}
              title="热重载插件后端与前端"
              className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.14] bg-transparent px-2.5 text-[11.5px] font-medium text-[#F4F4F5] transition-colors hover:bg-[#202024] active:translate-y-px disabled:opacity-45"
            >
              <RotateCcw size={11} />
              <span>{reloading ? '重载中…' : '热重载插件'}</span>
            </button>
          </div>
        </div>
      )}
      <iframe
        ref={iframeRef}
        key={`${plugin.id}-${frameRevision}-${plugin.loadedAt ?? 0}`}
        src={iframeSrc}
        title={plugin.name}
        allow="clipboard-read; clipboard-write"
        className={`min-h-0 w-full flex-1 border-0 ${
          immersiveClaimed ? 'bg-[#F6F7F9]' : 'bg-[#111113]'
        }`}
        onLoad={postContextToFrame}
      />
    </div>
  );
}
