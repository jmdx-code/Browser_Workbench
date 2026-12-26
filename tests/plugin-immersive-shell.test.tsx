// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../src/shared/contracts.js';
import type { PluginsOverview, PluginStatusSnapshot } from '../src/shared/plugin-sdk.js';
import { PluginHostFrame } from '../src/renderer/modules/plugin-host-frame.js';
import { PluginToolboxShell } from '../src/renderer/modules/toolbox/plugin-toolbox-shell.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

function mount(node: React.ReactElement): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mountedRoots.push(root);
  act(() => {
    root.render(node);
  });
  return host;
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const r = mountedRoots.pop();
    act(() => {
      r?.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function makePlugin(id: string, name: string): PluginStatusSnapshot {
  return {
    id,
    name,
    version: '1.3.0',
    description: `${name} desc`,
    icon: 'grid',
    source: 'builtin',
    enabled: true,
    hasUi: true,
    uiUrl: `/api/plugins/${id}/ui/`,
    state: 'active',
    running: false,
    loadedAt: 1700000000000,
    lastError: null,
    capabilities: [],
  };
}

const SAMPLE_OVERVIEW: PluginsOverview = {
  externalDir: '',
  plugins: [
    makePlugin('post-exporter', '全平台贴文库'),
    makePlugin('ai-studio-workbench', 'AI Studio 文案工作台'),
  ],
  capabilities: [],
};

const SAMPLE_PROFILES: readonly Profile[] = [];

describe('Immersive Plugin Shell (PluginToolboxShell + PluginHostFrame)', () => {
  it('hides the dark left toolbox sidebar in plugin iframe mode and keeps it on hub/manager', () => {
    const hubHost = mount(
      <PluginToolboxShell
        activeTarget="hub"
        overview={SAMPLE_OVERVIEW}
        onlineProfilesCount={2}
        isIframeMode={false}
        onSelectHub={() => undefined}
        onSelectManager={() => undefined}
        onSelectPlugin={() => undefined}
        onExitToolbox={() => undefined}
      >
        <div>hub content</div>
      </PluginToolboxShell>,
    );
    expect(hubHost.querySelector('[data-testid="toolbox-sidebar"]')).toBeTruthy();

    const pluginHost = mount(
      <PluginToolboxShell
        activeTarget="plugin:post-exporter"
        overview={SAMPLE_OVERVIEW}
        onlineProfilesCount={2}
        isIframeMode={true}
        onSelectHub={() => undefined}
        onSelectManager={() => undefined}
        onSelectPlugin={() => undefined}
        onExitToolbox={() => undefined}
      >
        <div>plugin content</div>
      </PluginToolboxShell>,
    );
    expect(pluginHost.querySelector('[data-testid="toolbox-sidebar"]')).toBeNull();
    expect(
      pluginHost
        .querySelector('[data-testid="obsidian-toolbox-shell"]')
        ?.getAttribute('data-immersive-plugin'),
    ).toBe('true');
  });

  it('gives post-exporter 100% full-canvas chrome (zero dark top bar) and routes host postMessage actions', () => {
    const onExitToolbox = vi.fn();
    const onSelectHub = vi.fn();
    const onSelectPlugin = vi.fn();
    const onToggleHostChrome = vi.fn();
    const onReload = vi.fn(async () => undefined);

    const host = mount(
      <PluginHostFrame
        plugin={SAMPLE_OVERVIEW.plugins[0] ?? null}
        overview={SAMPLE_OVERVIEW}
        profiles={SAMPLE_PROFILES}
        selectedProfileIds={new Set()}
        onlineProfilesCount={1}
        totalProfilesCount={61}
        pendingReviewCount={1}
        hostChromeVisible={false}
        onToggleHostChrome={onToggleHostChrome}
        onExitToolbox={onExitToolbox}
        onSelectHub={onSelectHub}
        onSelectPlugin={onSelectPlugin}
        onReload={onReload}
        onNotify={() => undefined}
      />,
    );

    const frameWrap = host.querySelector('[data-testid="plugin-host-frame"]');
    expect(frameWrap?.getAttribute('data-immersive-claimed')).toBe('true');
    expect(host.querySelector('[data-testid="plugin-frame-return-main-btn"]')).toBeNull();

    const iframe = host.querySelector('iframe');
    expect(iframe).toBeTruthy();
    const fakeSource = iframe?.contentWindow;

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeSource,
          data: { type: 'workbench:navigate-host', target: 'main' },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeSource,
          data: { type: 'workbench:navigate-host', target: 'hub' },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeSource,
          data: {
            type: 'workbench:navigate-host',
            target: 'plugin',
            pluginId: 'ai-studio-workbench',
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeSource,
          data: { type: 'workbench:toggle-host-chrome' },
        }),
      );
    });

    expect(onExitToolbox).toHaveBeenCalledTimes(1);
    expect(onSelectHub).toHaveBeenCalledTimes(1);
    expect(onSelectPlugin).toHaveBeenCalledWith('ai-studio-workbench');
    expect(onToggleHostChrome).toHaveBeenCalledTimes(1);
  });

  it('renders a single slim bar with return-to-workbench and toolbox buttons for dark-mode plugins', () => {
    const onExitToolbox = vi.fn();
    const onSelectHub = vi.fn();
    const onToggleHostChrome = vi.fn();

    const host = mount(
      <PluginHostFrame
        plugin={SAMPLE_OVERVIEW.plugins[1] ?? null}
        overview={SAMPLE_OVERVIEW}
        profiles={SAMPLE_PROFILES}
        selectedProfileIds={new Set()}
        onlineProfilesCount={3}
        totalProfilesCount={61}
        hostChromeVisible={false}
        onToggleHostChrome={onToggleHostChrome}
        onExitToolbox={onExitToolbox}
        onSelectHub={onSelectHub}
        onReload={async () => undefined}
        onNotify={() => undefined}
      />,
    );

    const frameWrap = host.querySelector('[data-testid="plugin-host-frame"]');
    expect(frameWrap?.getAttribute('data-immersive-claimed')).toBe('false');

    const mainBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-frame-return-main-btn"]',
    );
    const hubBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-frame-return-hub-btn"]',
    );
    const topbarBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-frame-toggle-topbar-btn"]',
    );
    expect(mainBtn).toBeTruthy();
    expect(hubBtn).toBeTruthy();
    expect(topbarBtn).toBeTruthy();

    act(() => {
      mainBtn?.click();
      hubBtn?.click();
      topbarBtn?.click();
    });

    expect(onExitToolbox).toHaveBeenCalledTimes(1);
    expect(onSelectHub).toHaveBeenCalledTimes(1);
    expect(onToggleHostChrome).toHaveBeenCalledTimes(1);
  });
});
