import type { ReactElement } from 'react';
import { ArrowRight, FolderOpen, RotateCw } from 'lucide-react';
import type { PluginStatusSnapshot, PluginsOverview } from '../../../shared/plugin-sdk.js';
import { resolveToolboxPluginIcon } from './toolbox-icons.js';

export interface PluginToolboxHubProps {
  readonly overview: PluginsOverview | null;
  readonly profiles?: ReadonlyArray<{ readonly online: boolean }>;
  readonly onlineProfilesCount?: number;
  readonly onOpenPlugin: (pluginId: string) => void;
  readonly onOpenManager: () => void;
  readonly onOpenExternalDir?: () => Promise<void> | void;
  readonly onRefresh?: () => Promise<void>;
}

const CAPABILITY_PIPELINE_STEPS = [
  { step: '01', label: '贴文采集', detail: 'FB / IG / YT / TK 多模式及目录自动化' },
  { step: '02', label: '图床转存', detail: 'Gyazo / Google Drive 外链固化' },
  { step: '03', label: 'Chrome OCR & 翻译', detail: 'Google Lens 与正文并发译文' },
  { step: '04', label: 'NotebookLM 音频转录', detail: 'Colab / 本地 yt-dlp 提取逐字稿' },
  { step: '05', label: 'AI Studio 文案分类与写回', detail: '清洗整理并精准回填 Sheets' },
] as const;

function ToolHairlineRow({
  plugin,
  index,
  onOpen,
}: {
  readonly plugin: PluginStatusSnapshot;
  readonly index: number;
  readonly onOpen: (pluginId: string) => void;
}): ReactElement {
  const interactive = plugin.state === 'active' && plugin.hasUi;
  const statusColor = plugin.running
    ? 'bg-[#2E9B77]'
    : plugin.state === 'active'
      ? 'bg-[#34A87F]'
      : plugin.state === 'error'
        ? 'bg-[#CF4B4B]'
        : 'bg-[#52525B]';

  return (
    <button
      type="button"
      data-testid={`toolbox-card-${plugin.id}`}
      disabled={!interactive}
      onClick={() => onOpen(plugin.id)}
      style={{ animationDelay: `${index * 45}ms` }}
      className="group flex w-full items-center justify-between gap-4 border-0 border-b border-white/[0.08] bg-transparent px-2 py-5 text-left transition-colors duration-150 first:border-t hover:bg-[#202024]/70 disabled:cursor-not-allowed disabled:opacity-45"
    >
      <div className="flex min-w-0 items-start gap-3.5">
        <span className="mt-0.5 inline-grid h-8 w-8 shrink-0 place-content-center rounded-[6px] border border-white/[0.1] bg-[#18181B] text-[#A1A1AA] transition-colors group-hover:border-[#2E9B77]/40 group-hover:text-[#2E9B77]">
          {resolveToolboxPluginIcon(plugin.id, plugin.icon, { size: 16 })}
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-[15px] font-semibold tracking-[-0.01em] text-[#F4F4F5]">
              {plugin.name}
            </span>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusColor}`} />
            {plugin.running && <span className="font-mono text-[11px] text-[#2E9B77]">运行中</span>}
          </div>
          <p className="mt-1 line-clamp-1 max-w-[65ch] text-[13px] leading-relaxed text-[#A1A1AA]">
            {plugin.description || '独立隔离插件工作台'}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-3 text-[#71717A]">
        <span className="font-mono text-[12px] tabular-nums">v{plugin.version}</span>
        <ArrowRight
          size={14}
          className="transition-transform duration-200 group-hover:translate-x-[3px] group-hover:text-[#F4F4F5]"
        />
      </div>
    </button>
  );
}

export function PluginToolboxHub({
  overview,
  profiles = [],
  onlineProfilesCount,
  onOpenPlugin,
  onOpenManager,
  onOpenExternalDir,
  onRefresh,
}: PluginToolboxHubProps): ReactElement {
  const plugins = overview?.plugins ?? [];
  const uiPlugins = plugins.filter((p) => p.hasUi);
  const auxCount = plugins.length - uiPlugins.length;
  const capabilitiesCount = overview?.capabilities.length ?? 0;
  const activeCount = plugins.filter((p) => p.state === 'active').length;
  const computedOnlineCount = onlineProfilesCount ?? profiles.filter((p) => p.online).length;

  return (
    <div className="mx-auto w-full max-w-[1360px] text-[#F4F4F5]">
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1.62fr)_minmax(0,1fr)] lg:gap-10">
        {/* Left 62%: Editorial Header + Hairline Interactive Rows */}
        <section className="min-w-0">
          <header className="flex flex-wrap items-end justify-between gap-4 pb-6">
            <div className="min-w-0">
              <h1 className="text-[clamp(1.375rem,1.8vw,1.75rem)] font-bold tracking-[-0.025em] text-[#F4F4F5]">
                扩展工具箱
              </h1>
              <p className="mt-1.5 max-w-[65ch] text-[13.5px] leading-[1.6] text-[#A1A1AA]">
                与主工作台业务隔离的多载体自动化工具集，按需复用在线 Chrome 与 Google Sheets 通道
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {onRefresh ? (
                <button
                  type="button"
                  onClick={() => void onRefresh()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-white/[0.14] bg-transparent px-3 text-[12px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5] active:translate-y-px"
                  title="刷新插件目录与能力总线状态"
                >
                  <RotateCw size={12} />
                  <span>刷新状态</span>
                </button>
              ) : null}
              {onOpenExternalDir ? (
                <button
                  type="button"
                  onClick={() => void onOpenExternalDir()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-white/[0.14] bg-transparent px-3 text-[12px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5] active:translate-y-px"
                  title="打开外部插件目录"
                >
                  <FolderOpen size={12} />
                  <span>外部插件目录</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={onOpenManager}
                className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-white/[0.14] bg-transparent px-3 text-[12px] font-medium text-[#F4F4F5] transition-colors hover:bg-[#202024] active:translate-y-px"
              >
                <span>管理与热重载</span>
              </button>
            </div>
          </header>

          {uiPlugins.length === 0 ? (
            <div className="border-t border-b border-white/[0.08] py-10 text-center">
              <p className="text-[13.5px] font-medium text-[#F4F4F5]">尚未检测到可用插件</p>
              <p className="mt-1 text-[12.5px] text-[#71717A]">
                可前往「管理与热重载」重新扫描内置与外部插件目录。
              </p>
            </div>
          ) : (
            <div className="flex flex-col">
              {uiPlugins.map((pl, idx) => (
                <ToolHairlineRow key={pl.id} plugin={pl} index={idx} onOpen={onOpenPlugin} />
              ))}
            </div>
          )}
        </section>

        {/* Right 38%: 5-Step Pipeline Index + Runtime Carrier Ledger */}
        <aside className="flex min-w-0 flex-col gap-8 border-t border-white/[0.08] pt-6 lg:border-t-0 lg:border-l lg:border-white/[0.08] lg:pl-8 lg:pt-1">
          <section>
            <div className="pb-3 text-[12px] font-semibold tracking-[0.02em] text-[#A1A1AA]">
              跨插件协作链路
            </div>
            <ol className="m-0 flex list-none flex-col p-0">
              {CAPABILITY_PIPELINE_STEPS.map((item) => (
                <li
                  key={item.step}
                  className="flex items-baseline gap-3.5 border-t border-white/[0.08] py-3 first:border-t"
                >
                  <span className="font-mono text-[11.5px] text-[#2E9B77] tabular-nums">
                    {item.step}
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[#F4F4F5]">{item.label}</div>
                    <div className="mt-0.5 text-[12px] text-[#71717A]">{item.detail}</div>
                  </div>
                </li>
              ))}
            </ol>
          </section>

          <section>
            <div className="pb-3 text-[12px] font-semibold tracking-[0.02em] text-[#A1A1AA]">
              载体与运行时台账
            </div>
            <div className="flex flex-col border-t border-b border-white/[0.08]">
              <div className="flex items-center justify-between border-b border-white/[0.08] py-2.5 text-[12.5px]">
                <span className="text-[#A1A1AA]">在线 Chrome 载体</span>
                <span className="inline-flex items-center gap-1.5 font-mono text-[#F4F4F5] tabular-nums">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      computedOnlineCount > 0 ? 'bg-[#34A87F]' : 'bg-[#52525B]'
                    }`}
                  />
                  {computedOnlineCount} 个可用
                </span>
              </div>
              <div className="flex items-center justify-between border-b border-white/[0.08] py-2.5 text-[12.5px]">
                <span className="text-[#A1A1AA]">交互工作台 / 后台辅助</span>
                <span className="font-mono text-[#F4F4F5] tabular-nums">
                  {uiPlugins.length} 交互 · {auxCount} 辅助 ({activeCount}/{plugins.length} 启用)
                </span>
              </div>
              <div className="flex items-center justify-between py-2.5 text-[12.5px]">
                <span className="text-[#A1A1AA]">已注册原子能力</span>
                <span className="font-mono text-[#2E9B77] tabular-nums">
                  {capabilitiesCount} 项
                </span>
              </div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
