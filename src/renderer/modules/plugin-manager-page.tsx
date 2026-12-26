import { useState, type ReactElement } from 'react';
import { ArrowRight, FolderOpen, Power, RefreshCw, RotateCcw } from 'lucide-react';
import type { PluginStatusSnapshot, PluginsOverview } from '../../shared/plugin-sdk.js';
import { resolveToolboxPluginIcon } from './toolbox/toolbox-icons.js';

const SOURCE_BADGE: Record<PluginStatusSnapshot['source'], { label: string; cls: string }> = {
  builtin: { label: '内置', cls: 'border-white/[0.1] bg-[#18181B] text-[#A1A1AA]' },
  external: { label: '外部热插拔', cls: 'border-[#2E9B77]/30 bg-[#2E9B77]/[0.12] text-[#6EE7B7]' },
  override: { label: '外部覆盖', cls: 'border-[#C98A2E]/35 bg-[#C98A2E]/[0.15] text-[#FCD34D]' },
};

const STATE_BADGE: Record<
  PluginStatusSnapshot['state'],
  { label: string; cls: string; dot: string }
> = {
  active: { label: '已启用', cls: 'bg-[#34A87F]/[0.14] text-[#6EE7B7]', dot: 'bg-[#34A87F]' },
  disabled: { label: '已停用', cls: 'bg-[#18181B] text-[#71717A]', dot: 'bg-[#52525B]' },
  error: { label: '加载异常', cls: 'bg-[#CF4B4B]/[0.15] text-[#FCA5A5]', dot: 'bg-[#CF4B4B]' },
};

export interface PluginManagerPageProps {
  readonly overview: PluginsOverview | null;
  readonly onEnable: (pluginId: string) => Promise<void>;
  readonly onDisable: (pluginId: string) => Promise<void>;
  readonly onReload: (pluginId: string) => Promise<void>;
  readonly onRescan: () => Promise<void>;
  readonly onOpenDir: () => Promise<void>;
  readonly onOpenPlugin: (pluginId: string) => void;
}

export function PluginManagerPage({
  overview,
  onEnable,
  onDisable,
  onReload,
  onRescan,
  onOpenDir,
  onOpenPlugin,
}: PluginManagerPageProps): ReactElement {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const plugins = overview?.plugins ?? [];
  const capabilities = overview?.capabilities ?? [];

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-8 text-[#F4F4F5]">
      <header className="flex flex-col gap-4 border-b border-white/[0.08] pb-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-[clamp(1.25rem,1.6vw,1.6rem)] font-bold tracking-[-0.025em] text-[#F4F4F5]">
                热插拔插件管理
              </h2>
              <span className="rounded-[5px] border border-white/[0.1] bg-[#18181B] px-2 py-0.5 font-mono text-[11px] text-[#A1A1AA]">
                SDK v1
              </span>
            </div>
            <p className="mt-1.5 max-w-[65ch] text-[13px] text-[#A1A1AA]">
              插件工具箱与主工作台核心业务保持隔离，支持外部热插拔、同名覆盖与运行时一键热重载。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onOpenDir()}
              title={overview?.externalDir || '打开外部热插拔插件目录'}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-white/[0.14] bg-transparent px-3 text-[12px] font-medium text-[#F4F4F5] transition-colors hover:bg-[#202024] active:translate-y-px"
            >
              <FolderOpen size={13} />
              <span>打开外部目录</span>
            </button>
            <button
              type="button"
              disabled={scanning}
              onClick={async () => {
                setScanning(true);
                try {
                  await onRescan();
                } finally {
                  setScanning(false);
                }
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[#2E9B77] bg-[#2E9B77] px-3.5 text-[12px] font-semibold text-[#F4F4F5] transition-colors hover:border-[#36B087] hover:bg-[#36B087] active:translate-y-px disabled:opacity-45"
            >
              <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
              <span>{scanning ? '扫描中…' : '重新扫描插件目录'}</span>
            </button>
          </div>
        </div>
        {overview?.externalDir && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-white/[0.08] bg-[#18181B] px-3.5 py-2 text-[11.5px] text-[#71717A]">
            <code className="min-w-0 break-all font-mono text-[11px] text-[#A1A1AA]">
              {overview.externalDir}
            </code>
            <span>放入同 ID 插件包并重新扫描即可热覆盖内置版本</span>
          </div>
        )}
      </header>

      {plugins.length === 0 ? (
        <div className="border-b border-white/[0.08] py-8 text-center text-[13px] text-[#71717A]">
          暂无已发现的插件，可点击右上角「重新扫描插件目录」或放入外部插件包。
        </div>
      ) : (
        <div className="flex flex-col">
          {plugins.map((pl) => {
            const srcBadge = SOURCE_BADGE[pl.source];
            const stBadge = STATE_BADGE[pl.state];
            const isBusy = busyId === pl.id;
            return (
              <section
                key={pl.id}
                className="flex flex-col gap-4 border-b border-white/[0.08] py-5 first:pt-0"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="inline-grid h-8 w-8 shrink-0 place-content-center rounded-[6px] border border-white/[0.1] bg-[#18181B] text-[#2E9B77]">
                      {resolveToolboxPluginIcon(pl.id, pl.icon, { size: 16 })}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[15px] font-semibold text-[#F4F4F5]">{pl.name}</h3>
                        <span
                          className={`rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-medium ${srcBadge.cls}`}
                        >
                          {srcBadge.label}
                        </span>
                        {!pl.hasUi && (
                          <span className="rounded-[5px] border border-white/[0.1] bg-[#18181B] px-1.5 py-0.5 text-[10.5px] font-medium text-[#A1A1AA]">
                            后台辅助
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10.5px] font-medium ${stBadge.cls}`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${stBadge.dot}`} />
                          {stBadge.label}
                        </span>
                        {pl.running && (
                          <span className="rounded-[5px] bg-[#2E9B77]/[0.14] px-2 py-0.5 text-[10.5px] font-medium text-[#6EE7B7]">
                            执行中
                          </span>
                        )}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[#71717A]">
                        {pl.id} · v{pl.version} · SDK v{pl.sdkVersion}
                      </div>
                      {pl.description && (
                        <p className="mt-1.5 max-w-[65ch] text-[12.5px] leading-relaxed text-[#A1A1AA]">
                          {pl.description}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {pl.state === 'active' && pl.hasUi && (
                      <button
                        type="button"
                        onClick={() => onOpenPlugin(pl.id)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[#2E9B77]/40 bg-[#2E9B77]/[0.12] px-3 text-[12px] font-medium text-[#6EE7B7] transition-colors hover:bg-[#2E9B77]/[0.2] active:translate-y-px"
                      >
                        <span>打开工作区</span>
                        <ArrowRight size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void runAction(pl.id, () => onReload(pl.id))}
                      className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-white/[0.14] bg-transparent px-2.5 text-[12px] font-medium text-[#F4F4F5] transition-colors hover:bg-[#202024] active:translate-y-px disabled:opacity-45"
                    >
                      <RotateCcw size={12} />
                      <span>热重载</span>
                    </button>
                    {pl.enabled ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(pl.id, () => onDisable(pl.id))}
                        className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-white/[0.14] bg-transparent px-2.5 text-[12px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#202024] hover:text-[#F4F4F5] active:translate-y-px disabled:opacity-45"
                      >
                        <Power size={12} />
                        <span>停用</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void runAction(pl.id, () => onEnable(pl.id))}
                        className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-[#2E9B77] bg-[#2E9B77] px-2.5 text-[12px] font-semibold text-[#F4F4F5] transition-colors hover:bg-[#36B087] active:translate-y-px disabled:opacity-45"
                      >
                        <Power size={12} />
                        <span>启用</span>
                      </button>
                    )}
                  </div>
                </div>

                {pl.lastError && (
                  <div className="rounded-[6px] border border-[#CF4B4B]/40 bg-[#CF4B4B]/[0.12] px-3 py-2 text-[11.5px] break-all text-[#FCA5A5]">
                    {pl.lastError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pl-11">
                  {pl.permissions.map((perm) => (
                    <span
                      key={perm}
                      className="rounded-[5px] border border-white/[0.08] bg-[#18181B] px-2 py-0.5 font-mono text-[10.5px] text-[#71717A]"
                    >
                      {perm}
                    </span>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {capabilities.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-[14px] font-semibold text-[#F4F4F5]">
                已注册原子能力总线 (Capability Registry)
              </h3>
              <p className="mt-0.5 text-[12px] text-[#71717A]">
                已启用插件通过 capabilities:invoke 暴露标准化原子能力，支持跨插件组合复用。
              </p>
            </div>
            <span className="font-mono text-[11.5px] text-[#2E9B77] tabular-nums">
              {capabilities.length} 项就绪
            </span>
          </div>
          <div className="overflow-x-auto border-t border-b border-white/[0.08]">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-white/[0.08] bg-[#18181B] text-[11px] text-[#71717A]">
                  <th className="px-4 py-2.5 font-medium">能力标识 (Capability ID)</th>
                  <th className="px-4 py-2.5 font-medium">所属插件</th>
                  <th className="px-4 py-2.5 font-medium">能力说明</th>
                  <th className="px-4 py-2.5 text-right font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {capabilities.map((c) => (
                  <tr
                    key={c.id}
                    className="border-b border-white/[0.08] transition-colors last:border-b-0 hover:bg-[#202024]/60"
                  >
                    <td className="px-4 py-2.5 font-mono text-[11.5px] font-medium text-[#F4F4F5]">
                      {c.id}
                    </td>
                    <td className="px-4 py-2.5 text-[#A1A1AA]">{c.pluginName}</td>
                    <td className="px-4 py-2.5 text-[#A1A1AA]">{c.summary}</td>
                    <td className="px-4 py-2.5 text-right">
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#34A87F]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#34A87F]" />
                        就绪
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
