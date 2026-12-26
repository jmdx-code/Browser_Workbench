import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { PluginsOverview } from '../../../shared/plugin-sdk.js';
import {
  PluginRegistryIcon,
  ReturnWorkbenchIcon,
  ToolboxEmblemIcon,
  ToolboxHomeIcon,
  resolveToolboxPluginIcon,
} from './toolbox-icons.js';

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'wb_toolbox_sidebar_collapsed_v1';

function readInitialCollapsed(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      window.localStorage?.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1'
    );
  } catch {
    return false;
  }
}

export type ToolboxActiveTarget = 'hub' | 'manager' | `plugin:${string}`;

export interface PluginToolboxShellProps {
  readonly activeTarget: ToolboxActiveTarget;
  readonly overview: PluginsOverview | null;
  readonly onlineProfilesCount: number;
  readonly isIframeMode: boolean;
  readonly onSelectHub: () => void;
  readonly onSelectManager: () => void;
  readonly onSelectPlugin: (pluginId: string) => void;
  readonly onExitToolbox: () => void;
  readonly children: ReactNode;
}

export function PluginToolboxShell({
  activeTarget,
  overview,
  onlineProfilesCount,
  isIframeMode,
  onSelectHub,
  onSelectManager,
  onSelectPlugin,
  onExitToolbox,
  children,
}: PluginToolboxShellProps): ReactElement {
  const uiPlugins = (overview?.plugins ?? []).filter((pl) => pl.hasUi);
  const [collapsed, setCollapsed] = useState<boolean>(readInitialCollapsed);

  useEffect(() => {
    try {
      window.localStorage?.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {}
  }, [collapsed]);

  return (
    <div
      className={`obsidian-toolbox-shell flex min-h-0 min-w-0 flex-1 overflow-hidden ${
        isIframeMode ? 'bg-transparent' : 'bg-[#111113] text-[#F4F4F5]'
      }`}
      data-testid="obsidian-toolbox-shell"
      data-immersive-plugin={isIframeMode ? 'true' : 'false'}
    >
      {!isIframeMode && (
        <aside
          data-testid="toolbox-sidebar"
          data-collapsed={collapsed ? 'true' : 'false'}
          className={`flex min-h-0 shrink-0 flex-col border-r border-white/[0.08] bg-[#141417] select-none ${
            collapsed ? 'w-[56px]' : 'w-[200px] max-[1120px]:w-[184px]'
          }`}
          aria-label="扩展工具箱导航"
        >
          <div
            className={`flex h-[58px] shrink-0 items-center border-b border-white/[0.08] ${
              collapsed ? 'justify-center px-2' : 'justify-between gap-2 px-3'
            }`}
          >
            {!collapsed && (
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="inline-grid h-7 w-7 shrink-0 place-content-center rounded-[6px] border border-white/[0.12] bg-[#18181B] text-[#2E9B77]">
                  <ToolboxEmblemIcon size={15} />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold tracking-[-0.02em] text-[#F4F4F5]">
                    扩展工具箱
                  </div>
                  <div className="truncate text-[10.5px] text-[#71717A]">独立热插拔工作区</div>
                </div>
              </div>
            )}
            <button
              type="button"
              data-testid="toolbox-sidebar-toggle"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? '展开扩展工具箱导航栏' : '收起扩展工具箱导航栏以扩大画布'}
              aria-label={collapsed ? '展开扩展工具箱导航栏' : '收起扩展工具箱导航栏'}
              className="inline-grid h-7 w-7 shrink-0 place-content-center rounded-[6px] border border-white/[0.1] bg-[#18181B] text-[#A1A1AA] transition-colors hover:border-white/[0.2] hover:bg-[#202024] hover:text-[#F4F4F5]"
            >
              {collapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
            </button>
          </div>

          <div
            className={`flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto py-3.5 ${
              collapsed ? 'px-2' : 'px-2.5'
            }`}
          >
            <div className="flex flex-col gap-0.5">
              <button
                type="button"
                data-testid="toolbox-nav-hub"
                onClick={onSelectHub}
                title="工具箱主页"
                className={`relative flex h-9 min-w-0 items-center rounded-[6px] border-0 text-left text-[12.5px] font-medium transition-colors duration-150 ${
                  collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeTarget === 'hub'
                    ? 'bg-[#2E9B77]/[0.12] text-[#F4F4F5] shadow-[inset_2px_0_0_#2E9B77]'
                    : 'bg-transparent text-[#A1A1AA] hover:bg-[#202024] hover:text-[#F4F4F5]'
                }`}
              >
                <ToolboxHomeIcon
                  size={15}
                  className={activeTarget === 'hub' ? 'shrink-0 text-[#2E9B77]' : 'shrink-0'}
                />
                {!collapsed && <span className="min-w-0 flex-1 truncate">工具箱主页</span>}
              </button>
            </div>

            <div className="h-px bg-white/[0.08]" role="separator" />

            <div className="flex flex-col gap-0.5">
              {!collapsed && (
                <div className="px-2.5 pb-1 text-[10.5px] font-medium tracking-[0.04em] text-[#71717A]">
                  已安装工具
                </div>
              )}
              {uiPlugins.map((pl) => {
                const targetKey = `plugin:${pl.id}`;
                const isActive = activeTarget === targetKey;
                return (
                  <button
                    key={pl.id}
                    type="button"
                    data-testid={`toolbox-nav-plugin-${pl.id}`}
                    onClick={() => onSelectPlugin(pl.id)}
                    className={`relative flex h-9 min-w-0 items-center rounded-[6px] border-0 text-left text-[12.5px] font-medium transition-colors duration-150 ${
                      collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                    } ${
                      isActive
                        ? 'bg-[#2E9B77]/[0.12] text-[#F4F4F5] shadow-[inset_2px_0_0_#2E9B77]'
                        : 'bg-transparent text-[#A1A1AA] hover:bg-[#202024] hover:text-[#F4F4F5]'
                    } ${!pl.enabled ? 'opacity-45' : ''}`}
                    title={pl.name}
                  >
                    <span className={isActive ? 'shrink-0 text-[#2E9B77]' : 'shrink-0'}>
                      {resolveToolboxPluginIcon(pl.id, pl.icon, { size: 15 })}
                    </span>
                    {!collapsed && <span className="min-w-0 flex-1 truncate">{pl.name}</span>}
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        collapsed ? 'absolute right-1.5 top-1.5' : ''
                      } ${
                        pl.running
                          ? 'animate-pulse bg-[#2E9B77]'
                          : pl.state === 'active'
                            ? 'bg-[#34A87F]'
                            : pl.state === 'error'
                              ? 'bg-[#CF4B4B]'
                              : 'bg-[#52525B]'
                      }`}
                      title={
                        pl.running
                          ? '执行中'
                          : pl.state === 'active'
                            ? '已启用'
                            : pl.state === 'error'
                              ? '加载异常'
                              : '已停用'
                      }
                    />
                  </button>
                );
              })}
            </div>

            <div className="h-px bg-white/[0.08]" role="separator" />

            <div className="flex flex-col gap-0.5">
              {!collapsed && (
                <div className="px-2.5 pb-1 text-[10.5px] font-medium tracking-[0.04em] text-[#71717A]">
                  系统与治理
                </div>
              )}
              <button
                type="button"
                data-testid="toolbox-nav-manager"
                onClick={onSelectManager}
                title="插件管理与总线"
                className={`relative flex h-9 min-w-0 items-center rounded-[6px] border-0 text-left text-[12.5px] font-medium transition-colors duration-150 ${
                  collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeTarget === 'manager'
                    ? 'bg-[#2E9B77]/[0.12] text-[#F4F4F5] shadow-[inset_2px_0_0_#2E9B77]'
                    : 'bg-transparent text-[#A1A1AA] hover:bg-[#202024] hover:text-[#F4F4F5]'
                }`}
              >
                <PluginRegistryIcon
                  size={15}
                  className={activeTarget === 'manager' ? 'shrink-0 text-[#2E9B77]' : 'shrink-0'}
                />
                {!collapsed && <span className="min-w-0 flex-1 truncate">插件管理与总线</span>}
              </button>
            </div>
          </div>

          <div
            className={`flex shrink-0 flex-col gap-2 border-t border-white/[0.08] ${
              collapsed ? 'items-center p-2' : 'p-3'
            }`}
          >
            <div
              className={`flex items-center text-[11px] text-[#71717A] ${
                collapsed ? 'justify-center gap-1' : 'justify-between gap-2 px-1'
              }`}
              title={`在线 Chrome：${onlineProfilesCount}`}
            >
              <span className="inline-flex items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    onlineProfilesCount > 0 ? 'bg-[#34A87F]' : 'bg-[#52525B]'
                  }`}
                />
                {!collapsed && <span>在线 Chrome</span>}
              </span>
              <span className="font-mono text-[#F4F4F5] tabular-nums">{onlineProfilesCount}</span>
            </div>
            <button
              type="button"
              data-testid="toolbox-return-main-btn"
              onClick={onExitToolbox}
              title="返回主工作台"
              className={`inline-flex h-8 items-center justify-center rounded-[6px] border border-white/[0.12] bg-transparent text-[12px] font-medium text-[#A1A1AA] transition-colors hover:border-white/[0.2] hover:bg-[#202024] hover:text-[#F4F4F5] active:translate-y-px ${
                collapsed ? 'w-8 px-0' : 'w-full gap-1.5 px-3'
              }`}
            >
              <ReturnWorkbenchIcon size={13} />
              {!collapsed && <span>返回主工作台</span>}
            </button>
          </div>
        </aside>
      )}

      <main
        className={`min-h-0 min-w-0 flex-1 ${
          isIframeMode
            ? 'flex flex-col overflow-hidden bg-transparent p-0'
            : 'overflow-y-auto bg-[#111113] px-8 py-7 max-[1080px]:px-5 max-[1080px]:py-5'
        }`}
      >
        {children}
      </main>
    </div>
  );
}
