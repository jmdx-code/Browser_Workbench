// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { buildLiveRunCards, LiveRunsDrawer } from '../src/renderer/modules/live-runs-drawer.js';
import { BluestacksSidebar } from '../src/renderer/modules/bluestacks-sidebar.js';
import type { BluestacksInstance, BluestacksState } from '../src/shared/bluestacks.js';
import type { Profile } from '../src/shared/contracts.js';
import type { GoogleSheetsOverview } from '../src/shared/google-sheets.js';
import { BumperSettings } from '../src/shared/group-bumper.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/renderer/api.js', () => ({
  api: {
    targetFolders: vi.fn().mockResolvedValue([]),
    bluestacksAction: vi.fn(),
    bluestacksState: vi.fn(),
    bluestacksLoginAccounts: vi.fn().mockResolvedValue({ items: [] }),
  },
}));

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

function makeBsInstance(overrides: Partial<BluestacksInstance> = {}): BluestacksInstance {
  return {
    id: 'bs-19',
    instanceKey: 'Pie64_19',
    displayName: 'BlueStacks App Player 19',
    alias: '',
    folderId: null,
    sortOrder: 0,
    adbPort: 5695,
    serial: '127.0.0.1:5695',
    fbWidth: 900,
    fbHeight: 1600,
    online: true,
    fbLiteInstalled: true,
    accountState: 'logged-in',
    accountId: '61580000123456',
    numericAccountId: '61580000123456',
    accountName: 'Pwint Nilar',
    identityType: 'personal',
    managedIdentities: [],
    avatarUrl: null,
    lastStatus: '',
    updatedAt: 1000,
    fbLiteVersion: '524.0.0',
    androidSdk: 30,
    ...overrides,
  };
}

function makeBsState(instances: BluestacksInstance[]): BluestacksState {
  return {
    instances,
    folders: [],
    config: {
      installDir: 'C:\\Program Files\\BlueStacks_nxt',
      confPath: 'D:\\BlueStacks\\bluestacks.conf',
      detectedInstallDir: null,
      detectedConfPath: null,
      adbReady: true,
      playerReady: true,
      apkPath: 'D:\\fb-lite.apk',
      detectedApkPath: null,
    },
    bumperSettings: BumperSettings.parse({}),
    pageBumperSettings: BumperSettings.parse({}),
    running: false,
    pageBumperRunning: false,
    activeRunning: false,
    posterRunning: false,
    inviterRunning: false,
    launchingIds: [],
    closingIds: [],
    inspectingIds: [],
    statusText: '',
    pageBumperStatusText: '',
    activeStatusText: '',
    posterStatusText: '',
    inviterStatusText: '',
    profileCounts: {},
    pageBumperProfileCounts: {},
    activeProfileCounts: {},
    posterProfileCounts: {},
    inviterProfileCounts: {},
    total: 0,
    pageTotal: 0,
  };
}

describe('W15 Wave 2 Live Queue, Dual Stop & BS Sidebar Sheets Badges', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('buildLiveRunCards maps BS & Chrome Cloud Sheets activeProfiles and queuedJobs cleanly', () => {
    const chromeId = '1a761215-0000-4000-8000-000000000001';
    const bsInst = makeBsInstance();
    const bsState = makeBsState([bsInst]);
    const profiles: Profile[] = [
      {
        id: chromeId,
        alias: 'Chrome 1a761215',
        browserName: '用户9',
        groupId: null,
        order: 0,
        online: true,
        phase: 'PAUSED',
        synced: true,
        unresolved: 0,
        extensionVersion: '0.3.99',
        capabilities: [],
        account: { state: 'logged-in', id: '1001', name: 'Mawi Lee', avatar: null },
      },
    ];
    const googleSheets: GoogleSheetsOverview = {
      auth: {
        hasCredentials: true,
        clientIdHint: 'client',
        authorized: true,
        authorizedEmail: 'ops@example.com',
        lastError: null,
      },
      imageHost: { mode: 'drive', hasGyazoToken: false, maskedGyazoToken: '', gyazoTokenCount: 0 },
      links: [],
      logs: [],
      runningScheduleCount: 1,
      runningRecordsCount: 1,
      activeProfiles: [
        {
          profileId: 'bs-19',
          linkId: 'link-sched',
          kind: 'post_schedule',
          title: '早班排贴表',
          status: '发布第 2/5 群',
          carrier: 'bluestacks',
          deviceLabel: '蓝蝶 #19',
          accountName: 'Pwint Nilar',
          state: 'running',
          progress: '2/5 群',
          currentTarget: 'Myanmar Prayer Group',
          steps: [
            { label: '发布时间线', status: 'done' },
            { label: '群组发布 2/5', status: 'running' },
          ],
        },
        {
          profileId: chromeId,
          linkId: 'link-rec',
          kind: 'post_records',
          title: '顶贴回写表',
          status: '顶贴第 1/3 贴',
          carrier: 'chrome',
          state: 'running',
          progress: '1/3 贴',
        },
      ],
      queuedJobs: [
        {
          id: 'q-1',
          linkId: 'link-sched',
          kind: 'post_schedule',
          title: '早班排贴表',
          carrier: 'bluestacks',
          targetId: 'bs-20',
          deviceLabel: '蓝蝶 #20',
          accountName: '蓝蝶 #20',
          status: '等待并发槽位',
          progress: '排队第 1 位',
          resourceCode: 'RES-2026-08',
        },
      ],
    };

    const cards = buildLiveRunCards({
      profiles,
      runtime: null,
      combinations: [],
      autoScheduler: null,
      groupBumper: null,
      groupPoster: null,
      groupInviter: null,
      googleSheets,
      bluestacks: bsState,
    });

    expect(cards.length).toBe(3);

    const bsCard = cards.find((c) => c.targetId === 'bs-19');
    expect(bsCard).toBeTruthy();
    expect(bsCard?.carrier).toBe('bluestacks');
    expect(bsCard?.state).toBe('running');
    expect(bsCard?.targetName).toBe('蓝蝶 #19 · Pwint Nilar');
    expect(bsCard?.stopKind).toBe('google-sheets-device');
    expect(bsCard?.linkId).toBe('link-sched');
    expect(bsCard?.progressText).toBe('2/5 群');
    expect(bsCard?.currentTarget).toBe('Myanmar Prayer Group');
    expect(bsCard?.steps.map((s) => s.state)).toEqual(['done', 'running']);

    const chromeCard = cards.find((c) => c.targetId === chromeId);
    expect(chromeCard).toBeTruthy();
    expect(chromeCard?.carrier).toBe('browser');
    expect(chromeCard?.targetName).toBe('用户9 · Mawi Lee');
    expect(chromeCard?.stopKind).toBe('google-sheets-device');

    const queuedCard = cards.find((c) => c.key === 'gs-queued:q-1');
    expect(queuedCard).toBeTruthy();
    expect(queuedCard?.carrier).toBe('bluestacks');
    expect(queuedCard?.state).toBe('queued');
    expect(queuedCard?.targetName).toBe('蓝蝶 #20');
    expect(queuedCard?.resourceCode).toBe('RES-2026-08');
  });

  it('LiveRunsDrawer renders summary bar, filter chips, BS 显示窗口, dual stop buttons, and detail toggle', async () => {
    const cards = buildLiveRunCards({
      profiles: [
        {
          id: 'p-1',
          alias: '',
          browserName: '用户1',
          groupId: null,
          order: 0,
          online: true,
          phase: 'PAUSED',
          synced: true,
          unresolved: 0,
          extensionVersion: '0.3.99',
          capabilities: [],
          account: { state: 'logged-in', id: '1', name: 'Alice', avatar: null },
        },
      ],
      runtime: null,
      combinations: [],
      autoScheduler: null,
      groupBumper: null,
      groupPoster: null,
      groupInviter: null,
      bluestacks: makeBsState([makeBsInstance()]),
      googleSheets: {
        auth: {
          hasCredentials: true,
          clientIdHint: 'c',
          authorized: true,
          authorizedEmail: 'ops@example.com',
          lastError: null,
        },
        imageHost: {
          mode: 'drive',
          hasGyazoToken: false,
          maskedGyazoToken: '',
          gyazoTokenCount: 0,
        },
        links: [],
        logs: [],
        runningScheduleCount: 1,
        runningRecordsCount: 0,
        activeProfiles: [
          {
            profileId: 'bs-19',
            linkId: 'link-sched',
            kind: 'post_schedule',
            title: '排贴主表',
            status: '发帖中',
            carrier: 'bluestacks',
            deviceLabel: '蓝蝶 #19',
            accountName: 'Pwint Nilar',
            state: 'running',
            progress: '3/6 群',
            currentTarget: 'Group Alpha',
          },
        ],
        queuedJobs: [
          {
            id: 'q-chrome',
            linkId: 'link-rec',
            kind: 'post_records',
            title: '顶贴表',
            carrier: 'chrome',
            targetId: 'p-1',
            deviceLabel: '用户1',
            accountName: 'Alice',
            status: '排队等待槽位',
            progress: '第 1 位',
            resourceCode: 'RES-99',
          },
        ],
      },
    });

    const onShowBrowser = vi.fn();
    const onShowBluestacks = vi.fn();
    const onStopCard = vi.fn();
    const onStopGoogleSheetsLink = vi.fn();
    const onStopAll = vi.fn();

    await act(async () =>
      root.render(
        <LiveRunsDrawer
          open={true}
          onClose={vi.fn()}
          cards={cards}
          pendingPosts={Array.from({ length: 4 }, (_, i) => ({
            id: String(i),
            profileId: 'p-1',
            accountId: 'Alice',
            groupId: 'g1',
            groupName: '示例小组',
            materialId: null,
            reason: '回执未确认',
            updatedAt: i + 1000,
          }))}
          busy={false}
          onShowBrowser={onShowBrowser}
          onShowBluestacks={onShowBluestacks}
          onStopCard={onStopCard}
          onStopGoogleSheetsLink={onStopGoogleSheetsLink}
          onStopAll={onStopAll}
        />,
      ),
    );
    await flush();

    // Summary bar
    const summaryEl = host.querySelector('[aria-label="实时任务汇总"]');
    expect(summaryEl?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '运行中 1 · 排队中 1 · 待核对 4',
    );

    // BS 显示窗口 routes to onShowBluestacks, not onShowBrowser
    const showBtns = [...host.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('显示窗口'),
    );
    await click(showBtns[0]);
    expect(onShowBluestacks).toHaveBeenCalledWith('bs-19');
    expect(onShowBrowser).not.toHaveBeenCalled();

    // Dual stop buttons on running Cloud Sheets card
    const stopDeviceBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('停此设备'),
    );
    const stopLinkBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('停整表任务'),
    );
    expect(stopDeviceBtn).toBeTruthy();
    expect(stopLinkBtn).toBeTruthy();
    await click(stopDeviceBtn);
    expect(onStopCard).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'bs-19' }));
    await click(stopLinkBtn);
    expect(onStopGoogleSheetsLink).toHaveBeenCalledWith('link-sched', '云表排贴 · 排贴主表');

    // Expand/collapse detail toggle hides and restores progress/target/resource details
    expect(host.textContent).toContain('进度：3/6 群');
    expect(host.textContent).toContain('目标：Group Alpha');
    expect(host.textContent).toContain('资源：RES-99');
    const toggleBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('收起详情'),
    );
    await click(toggleBtn);
    expect(host.textContent).not.toContain('进度：3/6 群');
    expect(host.textContent).not.toContain('目标：Group Alpha');

    // Filter chips work (queued -> only Chrome queued card)
    const queuedChip = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('排队中'),
    );
    await click(queuedChip);
    expect(host.textContent).toContain('用户1 · Alice');
    expect(host.textContent).not.toContain('蓝蝶 #19 · Pwint Nilar');
    const button = (label: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    await click(button('全局停止'));
    expect(onStopAll).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      '浏览器 1 项、蓝蝶 1 项',
    );
    await click(button('取消'));
    expect(onStopAll).not.toHaveBeenCalled();
    await click(button('待核对'));
    expect(host.querySelectorAll('[aria-label="待核对明细"] li')).toHaveLength(4);
    expect(host.textContent).toContain('回执未确认');
    expect(button('全局停止')).toBeUndefined();
    await click(button('全部任务'));
    await click(button('全局停止'));
    await click(button('确认停止全部'));
    expect(onStopAll).toHaveBeenCalledTimes(1);
  });

  it('keeps a dense queue expandable and refuses a stale global confirmation', async () => {
    const stop = vi.fn();
    const cards = Array.from({ length: 6 }, (_, i) => ({
      key: String(i),
      targetId: String(i),
      targetName: '窗口 ' + i,
      title: '排班',
      subtitle: '等待',
      statusText: '排队中',
      carrier: 'browser' as const,
      state: 'queued' as const,
      stopKind: 'scheduler' as const,
      schedulerRunId: 'run',
      steps: [{ label: '子任务 ' + i, state: 'pending' as const }],
    }));
    const show = async () =>
      act(async () =>
        root.render(
          <LiveRunsDrawer
            open
            cards={cards}
            busy={false}
            onClose={vi.fn()}
            onShowBrowser={vi.fn()}
            onStopCard={vi.fn()}
            onStopAll={stop}
          />,
        ),
      );
    await show();
    const button = (label: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    expect(host.querySelectorAll('article')).toHaveLength(6);
    expect(host.textContent).not.toContain('子任务 0');
    await click(button('展开详情'));
    expect(host.textContent).toContain('子任务 0');
    await click(button('全局停止'));
    cards.splice(0, 1);
    await show();
    await click(button('确认停止全部'));
    expect(stop).not.toHaveBeenCalled();
    expect(host.textContent).toContain('任务范围已变化');
  });

  it('BluestacksSidebar displays active Cloud Sheets job pills on corresponding instance rows', async () => {
    const inst1 = makeBsInstance({ id: 'bs-19', displayName: 'BlueStacks App Player 19' });
    const inst2 = makeBsInstance({
      id: 'bs-20',
      instanceKey: 'Pie64_20',
      displayName: 'BlueStacks App Player 20',
      accountName: 'Mawi Lee',
      adbPort: 5697,
      serial: '127.0.0.1:5697',
    });

    await act(async () =>
      root.render(
        <BluestacksSidebar
          mode="bluestacks-group-poster"
          state={makeBsState([inst1, inst2])}
          googleSheetsActiveProfiles={[
            {
              profileId: 'bs-19',
              linkId: 'link-sched',
              kind: 'post_schedule',
              title: '排贴表',
              status: '发布中',
              carrier: 'bluestacks',
              progress: '2/4 群',
            },
            {
              profileId: 'bs-20',
              linkId: 'link-rec',
              kind: 'post_records',
              title: '顶贴表',
              status: '正在顶贴',
              carrier: 'bluestacks',
            },
          ]}
          onChange={vi.fn()}
          selected={new Set(['bs-19'])}
          onSelect={vi.fn()}
          onError={vi.fn()}
        />,
      ),
    );
    await flush();

    expect(host.textContent).toContain('云表排贴中 · 2/4 群');
    expect(host.textContent).toContain('云表顶贴中 · 正在顶贴');

    const selBar = host.querySelector('[aria-label="已选蓝蝶窗口操作"]');
    expect(selBar).toBeTruthy();
    const selButtons = [...(selBar?.querySelectorAll('button') ?? [])];
    const closeBtn = selButtons.find((b) => b.textContent?.trim() === '关闭');
    const inspectBtn = selButtons.find((b) => b.textContent?.trim() === '识别');
    const stopBtn = selButtons.find((b) => b.textContent?.trim() === '停止');
    expect(closeBtn?.disabled).toBe(true);
    expect(inspectBtn?.disabled).toBe(true);
    expect(stopBtn?.disabled).toBe(false);
  });
});
