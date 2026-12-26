// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { api } from '../src/renderer/api.js';
import { BumperAdvancedPopover } from '../src/renderer/group-bumper-controls.js';
import {
  clearGoogleSheetsGridCache,
  GoogleSheetsPage,
} from '../src/renderer/modules/sheets/google-sheets-page.js';
import {
  RecordsBumpConfigModal,
  RecordsFrequencyModal,
} from '../src/renderer/modules/sheets/sheet-config-modal.js';
import { SheetDataGrid } from '../src/renderer/modules/sheets/sheet-data-grid.js';
import { SheetManualDispatchModal } from '../src/renderer/modules/sheets/sheet-manual-dispatch-modal.js';
import {
  DEFAULT_DAILY_RISK_LIMIT_SETTINGS,
  type DailyRiskLimitSettings,
} from '../src/shared/daily-risk-limits.js';
import type { BluestacksState } from '../src/shared/bluestacks.js';
import type { Group, Profile } from '../src/shared/contracts.js';
import type {
  GoogleSheetLink,
  GoogleSheetsOverview,
  SheetGridSnapshot,
} from '../src/shared/google-sheets.js';
import { BumperSettings, type BumperTarget } from '../src/shared/group-bumper.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/renderer/api.js', () => ({
  api: {
    googleSheetsOverview: vi.fn(),
    googleSheetsUpdateLink: vi.fn(),
    googleSheetsReadGrid: vi.fn(),
    googleSheetsPollSchedule: vi.fn(),
    googleSheetsManualDispatch: vi.fn(),
    targetFolders: vi.fn(),
    posterState: vi.fn(),
    posterAction: vi.fn(),
  },
}));

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeLink(overrides: Partial<GoogleSheetLink>): GoogleSheetLink {
  return {
    id: 'link-1',
    kind: 'post_schedule',
    title: '排贴表1',
    spreadsheetId: '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U',
    spreadsheetTitle: '运营云表',
    sheetId: 101,
    sheetName: '排贴表1',
    spreadsheetUrl:
      'https://docs.google.com/spreadsheets/d/1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U/edit#gid=101',
    sortOrder: 0,
    enabled: true,
    runtime: {
      lastSyncedAt: null,
      lastSyncSummary: '',
      lastError: null,
      pollingMode: 'idle',
      consecutiveIdlePolls: 0,
      nextPollAt: null,
      activeJobText: '',
      activeRunningCount: 0,
      totalRowCount: 0,
      lastMetricsRunAt: null,
    },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeOverview(links: GoogleSheetLink[]): GoogleSheetsOverview {
  return {
    auth: {
      hasCredentials: true,
      clientIdHint: 'client',
      authorized: true,
      authorizedEmail: 'ops@example.com',
      lastError: null,
    },
    imageHost: { mode: 'drive', hasGyazoToken: false, maskedGyazoToken: '', gyazoTokenCount: 0 },
    links,
    logs: [],
    activeProfiles: [],
    globalMaxConcurrency: 8,
    globalBluestacksMaxConcurrency: 4,
  };
}

const makeProfile = (id: string, name: string, online: boolean): Profile => ({
  id,
  name,
  alias: name,
  browserName: name,
  groupId: 'grp-1',
  order: 0,
  online,
  phase: online ? 'READY' : 'OFFLINE',
  synced: online,
  unresolved: 0,
  extensionVersion: '0.3.93',
  capabilities: [],
  account: { state: 'logged-in', id: `fb-${id}`, name: `${name}-FB`, avatar: null },
});

const emptyRisk = (): { carrier: 'browser' | 'bluestacks'; settings: DailyRiskLimitSettings } => ({
  carrier: 'browser',
  settings: { ...DEFAULT_DAILY_RISK_LIMIT_SETTINGS },
});

describe('W14 UI: Unified Bumper/Records Limits, Google Sheets Switcher & Manual Dispatch Modal', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearGoogleSheetsGridCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.clearAllMocks();
    vi.mocked(api.targetFolders).mockResolvedValue([]);
    vi.mocked(api.posterState).mockResolvedValue({
      groups: [],
      materials: [],
      settings: { maxConcurrentProfiles: 4, maxPostsPerAccount: 10, materialsPerGroup: 1 },
      total: 0,
      running: false,
      statusText: '',
      profileCounts: {},
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = '';
    void emptyRisk;
  });

  it('1. BumperAdvancedPopover omits dailyMaxLikesPerAccount and exposes 去设置 -> shortcut to global risk limits', async () => {
    const onOpenRiskLimits = vi.fn();
    await act(async () => {
      root.render(
        <BumperAdvancedPopover
          settings={BumperSettings.parse({})}
          bsMode={false}
          pageMode={false}
          onUpdate={() => {}}
          onOpenRiskLimits={onOpenRiskLimits}
        />,
      );
    });
    const advBtn = host.querySelector('button[aria-label="高级参数"]') as HTMLButtonElement;
    await act(async () => {
      advBtn.click();
    });
    await flush();

    const panel = document.body.querySelector('.bumper-advanced-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.querySelector('input[aria-label="dailyMaxLikesPerAccount"]')).toBeNull();
    expect(panel.textContent).toContain('单号每日上限由全局「风控限额」控制');

    const goBtn = [...panel.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('去设置'),
    ) as HTMLButtonElement;
    expect(goBtn).toBeTruthy();
    await act(async () => {
      goBtn.click();
    });
    expect(onOpenRiskLimits).toHaveBeenCalledTimes(1);
  });

  it('2. RecordsBumpConfigModal unifies group/page config & risk shortcuts; RecordsFrequencyModal is 监听频率 with 3 inputs', async () => {
    const onOpenRiskLimits = vi.fn();
    const recLink = makeLink({
      id: 'rec-u14',
      kind: 'post_records',
      title: '发帖记录A',
      recordsConfig: {
        enabled: true,
        machineName: '本机',
        collectMetricsOnThisPc: false,
        bumperProfileGroupIds: [],
        bumperProfileIds: [],
        bumperBluestacksFolderIds: [],
        bumperBluestacksIds: [],
        includeUngrouped: false,
        groupBumpMode: 'time_sort',
        groupFallbackToDirect: true,
        pageBumpMode: 'page_timeline',
        pageFallbackToDirect: true,
        bumperSettings: BumperSettings.parse({ maxLikesPerPost: 15 }),
        commentPool: ['Amen'],
        activePollMinutes: 2,
        semiActivePollMinutes: 10,
        semiActiveAfterIdlePolls: 5,
      },
    });

    await act(async () => {
      root.render(
        <RecordsBumpConfigModal
          link={recLink}
          onClose={() => {}}
          onAutoSavePatch={async () => {}}
          onOpenRiskLimits={onOpenRiskLimits}
        />,
      );
    });
    const bumpDlg = host.querySelector('[role="dialog"][aria-label="顶贴配置"]') as HTMLElement;
    expect(bumpDlg.querySelector('[role="tab"]')).toBeNull();
    expect(bumpDlg.querySelector('select[aria-label="小组贴查找方式"]')).toBeTruthy();
    expect(bumpDlg.querySelector('select[aria-label="专页贴查找方式"]')).toBeTruthy();
    expect(bumpDlg.querySelector('input[aria-label="单帖顶贴上限"]')).toBeTruthy();
    expect(bumpDlg.querySelector('input[aria-label="dailyMaxLikesPerAccount"]')).toBeNull();
    expect(bumpDlg.querySelector('button[aria-label="使用独立专页话术"]')).toBeNull();

    const browserRiskBtn = [...bumpDlg.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('浏览器风控'),
    ) as HTMLButtonElement;
    const bsRiskBtn = [...bumpDlg.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('蓝蝶风控'),
    ) as HTMLButtonElement;
    await act(async () => {
      browserRiskBtn.click();
    });
    expect(onOpenRiskLimits).toHaveBeenCalledWith('browser');
    await act(async () => {
      bsRiskBtn.click();
    });
    expect(onOpenRiskLimits).toHaveBeenCalledWith('bluestacks');

    await act(async () => {
      root.render(
        <RecordsFrequencyModal
          link={recLink}
          globalMaxConcurrency={10}
          onClose={() => {}}
          onAutoSavePatch={async () => {}}
        />,
      );
    });
    const freqDlg = host.querySelector('[role="dialog"][aria-label="监听频率"]') as HTMLElement;
    expect(freqDlg).toBeTruthy();
    expect(freqDlg.querySelectorAll('input').length).toBe(3);
    expect(freqDlg.textContent).not.toContain('单帖本机上限');
    expect(freqDlg.textContent).not.toContain('每号每日');
  });

  it('3. GoogleSheetsPage upgrades switcher bar, puts 扫描到期排贴 in ⋯ 更多, and 立即发选中贴 pre-fills table rows and sidebar accounts', async () => {
    const schedLink = makeLink({
      id: 'sched-14',
      kind: 'post_schedule',
      title: '主排贴表',
      scheduleConfig: {
        enabled: true,
        targetRecordLinkId: 'rec-14',
        pollIntervalMinutes: 5,
        overdueMinutes: 60,
        failureBackoffMinutes: 30,
        maxRetries: 2,
        executionCarrier: 'browser',
        autoWakeBumper: true,
        closeBrowserOnFinish: true,
        closeBluestacksOnFinish: true,
        bluestacksFolderIds: [],
        bluestacksIds: [],
      },
    });
    const recLink = makeLink({
      id: 'rec-14',
      kind: 'post_records',
      title: '主记录表',
    });
    const gridSnap: SheetGridSnapshot = {
      linkId: 'sched-14',
      spreadsheetId: schedLink.spreadsheetId,
      spreadsheetTitle: '运营云表',
      sheetName: '排贴表1',
      headers: [
        '日期',
        '时间',
        '专页ID',
        '文案',
        '素材',
        '缩略图',
        '发时间线',
        '目标小组',
        '发布状态',
      ],
      rows: [
        {
          rowNumber: 2,
          isHintRow: true,
          values: ['填写日期', '填写时间', '示例说明行', '模板说明文案', '', '', '', '', ''],
          displayValues: ['填写日期', '填写时间', '示例说明行', '模板说明文案', '', '', '', '', ''],
        },
        {
          rowNumber: 3,
          isHintRow: false,
          values: [
            '',
            '',
            'pg-1',
            '测试手动排贴文案',
            'https://drive.google.com/file/d/abc/view',
            '=IMAGE("https://example.com/thumb3.jpg")',
            '',
            '',
            '待发布',
          ],
          displayValues: [
            '',
            '',
            'pg-1',
            '测试手动排贴文案',
            'https://drive.google.com/file/d/abc/view',
            'https://example.com/thumb3.jpg',
            '',
            '',
            '待发布',
          ],
        },
        {
          rowNumber: 4,
          isHintRow: false,
          values: ['2026-12-01', '10:00', 'pg-2', '已完成旧贴复用', '', '', '', '', '已完成'],
          displayValues: [
            '2026-12-01',
            '10:00',
            'pg-2',
            '已完成旧贴复用',
            '',
            '',
            '',
            '',
            '已完成',
          ],
        },
      ],
      fetchedAt: Date.now(),
      totalRows: 3,
    };
    const sharedGroups: BumperTarget[] = [
      {
        id: '111222',
        name: 'Shared Group A',
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 5,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const profiles = [makeProfile('p-online', '号1', true), makeProfile('p-other', '号2', true)];
    const profileGroups: Group[] = [{ id: 'grp-1', name: '组1', color: '#3b82f6', order: 0 }];
    const bluestacksState = {
      instances: [
        {
          id: 'bs-1',
          instanceKey: 'Pie64_1',
          displayName: '蓝蝶 #1',
          alias: '蓝蝶测试1',
          folderId: null,
          online: true,
          accountName: 'BS Account 1',
          accountId: 'bs-fb-1',
        },
      ],
      folders: [],
    } as unknown as BluestacksState;

    vi.mocked(api.googleSheetsReadGrid).mockResolvedValue(gridSnap);
    vi.mocked(api.googleSheetsPollSchedule).mockResolvedValue({
      summary: '扫描到期 0 条',
      dispatchedCount: 0,
      skippedCount: 0,
    });
    vi.mocked(api.googleSheetsManualDispatch).mockResolvedValue({
      started: true,
      summary: '已启动手动发帖：1 条贴文 · 1 个Chrome账号 · 1 个小组 + 时间线（后台执行中）',
      postedCount: 0,
      timelinePostedCount: 0,
      failedCount: 0,
    });

    const onNotify = vi.fn();
    await act(async () => {
      root.render(
        <GoogleSheetsPage
          kind="post_schedule"
          overview={makeOverview([schedLink, recLink])}
          onOverview={() => {}}
          profileGroups={profileGroups}
          profiles={profiles}
          bluestacksState={bluestacksState}
          sharedGroups={sharedGroups}
          activeCarrier="browser"
          selectedProfileIds={new Set(['p-online'])}
          selectedBluestacksIds={new Set(['bs-1'])}
          onSelectKind={() => {}}
          onOpenAuthMenu={() => {}}
          onNotify={onNotify}
        />,
      );
    });
    await flush();

    // Top switcher displays counts and tabs clearly
    const tablist = host.querySelector('[role="tablist"][aria-label="切换云表类型"]');
    expect(tablist).toBeTruthy();
    expect(tablist?.textContent).toContain('排贴表');
    expect(tablist?.textContent).toContain('发帖记录');

    // 扫描到期排贴 inside ⋯ 更多 menu triggers googleSheetsPollSchedule
    const moreBtn = host.querySelector('button[aria-label="更多排贴操作"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
    });
    const scanItem = [...document.body.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('扫描到期排贴'),
    ) as HTMLButtonElement;
    expect(scanItem).toBeTruthy();
    await act(async () => {
      scanItem.click();
    });
    await flush();
    expect(api.googleSheetsPollSchedule).toHaveBeenCalledWith('sched-14');

    // Clicking 立即发选中贴 with 0 rows selected shows toast guidance instead of opening modal
    const sendEmptyBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '立即发选中贴',
    ) as HTMLButtonElement;
    expect(sendEmptyBtn).toBeTruthy();
    await act(async () => {
      sendEmptyBtn.click();
    });
    expect(onNotify).toHaveBeenCalledWith('请先在下方排贴表中勾选要发布的贴文行');
    expect(host.querySelector('[role="dialog"][aria-label="立即发选中贴"]')).toBeNull();

    // Hint row has no selection checkbox
    expect(host.querySelector('input[aria-label="选择第 2 行"]')).toBeNull();

    // Check Row 3 in table -> count updates in toolbar & topbar button
    const row3Chk = host.querySelector('input[aria-label="选择第 3 行"]') as HTMLInputElement;
    expect(row3Chk).toBeTruthy();
    await act(async () => {
      row3Chk.click();
    });
    await flush();
    expect(host.textContent).toContain('已选 1 条');

    const sendSelectedBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '立即发选中贴 (1)',
    ) as HTMLButtonElement;
    expect(sendSelectedBtn).toBeTruthy();
    await act(async () => {
      sendSelectedBtn.click();
    });
    await flush();

    // 2-pane confirmation modal opens without row picker, showing thumbnail + caption for row 3
    const modal = host.querySelector('[role="dialog"][aria-label="立即发选中贴"]') as HTMLElement;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain('测试手动排贴文案');
    expect(modal.textContent).not.toContain('已完成旧贴复用');
    expect(modal.textContent).not.toContain('1. 选择贴文行');
    expect(modal.textContent).toContain('1. 确认执行账号');
    expect(modal.textContent).toContain('2. 选择目标小组');
    const thumbImg = modal.querySelector('img[src="https://example.com/thumb3.jpg"]');
    expect(thumbImg).toBeTruthy();

    // Sidebar Chrome profile is pre-checked without choosing other profiles
    const profOnlineChk = modal.querySelector(
      'input[aria-label="选择浏览器 号1"]',
    ) as HTMLInputElement;
    const profOtherChk = modal.querySelector(
      'input[aria-label="选择浏览器 号2"]',
    ) as HTMLInputElement;
    expect(profOnlineChk.checked).toBe(true);
    expect(profOtherChk.checked).toBe(false);

    const groupChk = modal.querySelector(
      '[data-finder-id="111222"] input[type="checkbox"]',
    ) as HTMLInputElement;
    if (!groupChk) {
      const grpRow = modal.querySelector('[data-finder-id="111222"]') as HTMLElement;
      await act(async () => {
        grpRow.click();
      });
    } else {
      await act(async () => {
        groupChk.click();
      });
    }
    const tlSwitch = modal.querySelector(
      'button[role="switch"][aria-label="同时发时间线"]',
    ) as HTMLButtonElement;
    await act(async () => {
      tlSwitch.click();
    });

    const submitBtn = [...modal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '立即开始发帖',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    await flush();

    expect(api.googleSheetsManualDispatch).toHaveBeenCalledWith({
      id: 'sched-14',
      rowNumbers: [3],
      carrier: 'browser',
      accountIds: ['p-online'],
      groupIds: ['111222'],
      postToTimeline: true,
      closeOnFinish: true,
    });
    expect(onNotify).toHaveBeenCalledWith(
      '已启动手动发帖：1 条贴文 · 1 个Chrome账号 · 1 个小组 + 时间线（后台执行中）',
    );
    // Table selection clears after dispatch
    expect(host.textContent).not.toContain('立即发选中贴 (1)');

    // While submit is in flight, close/cancel buttons remain enabled so user is never locked inside modal
    let resolvePendingDispatch: (v: {
      started: boolean;
      summary: string;
      postedCount: number;
      timelinePostedCount: number;
      failedCount: number;
    }) => void = () => {};
    vi.mocked(api.googleSheetsManualDispatch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingDispatch = resolve;
        }),
    );
    const onCloseWhilePending = vi.fn();
    await act(async () => {
      root.render(
        <SheetManualDispatchModal
          key="pending-modal-check"
          link={schedLink}
          gridSnapshot={gridSnap}
          selectedRowNumbers={[3]}
          activeCarrier="browser"
          selectedProfileIds={new Set(['p-online'])}
          profiles={profiles}
          profileGroups={profileGroups}
          bluestacksState={bluestacksState}
          sharedGroups={sharedGroups}
          onDispatched={() => {}}
          onClose={onCloseWhilePending}
        />,
      );
    });
    await flush();
    const pendingModal = host.querySelector(
      '[role="dialog"][aria-label="立即发选中贴"]',
    ) as HTMLElement;
    const pendingGrp = pendingModal.querySelector(
      '[data-finder-id="111222"] input[type="checkbox"]',
    ) as HTMLInputElement;
    if (pendingGrp) {
      await act(async () => {
        pendingGrp.click();
      });
    }
    const pendingSubmit = [...pendingModal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '立即开始发帖',
    ) as HTMLButtonElement;
    await act(async () => {
      pendingSubmit.click();
    });
    const closeBtn = pendingModal.querySelector(
      'button[aria-label="关闭弹窗"]',
    ) as HTMLButtonElement;
    const cancelBtn = [...pendingModal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '取消',
    ) as HTMLButtonElement;
    expect(pendingModal.textContent).toContain('启动中…');
    expect(closeBtn.disabled).toBe(false);
    expect(cancelBtn.disabled).toBe(false);
    await act(async () => {
      cancelBtn.click();
    });
    expect(onCloseWhilePending).toHaveBeenCalledTimes(1);
    resolvePendingDispatch({
      started: true,
      summary: 'ok',
      postedCount: 0,
      timelinePostedCount: 0,
      failedCount: 0,
    });
    await flush();

    // BlueStacks sidebar selection pre-fills BlueStacks carrier & instance in direct modal render
    await act(async () => {
      root.render(
        <SheetManualDispatchModal
          key="bs-prefill-check"
          link={schedLink}
          gridSnapshot={gridSnap}
          selectedRowNumbers={[3]}
          activeCarrier="bluestacks"
          selectedProfileIds={new Set(['p-online'])}
          selectedBluestacksIds={new Set(['bs-1'])}
          profiles={profiles}
          profileGroups={profileGroups}
          bluestacksState={bluestacksState}
          sharedGroups={sharedGroups}
          onDispatched={() => {}}
          onClose={() => {}}
        />,
      );
    });
    await flush();
    const bsModal = host.querySelector('[role="dialog"][aria-label="立即发选中贴"]') as HTMLElement;
    expect(bsModal).toBeTruthy();
    const bsTab = bsModal.querySelector('button[role="tab"][aria-selected="true"]');
    expect(bsTab?.textContent).toContain('蓝蝶');
    const bsChk = bsModal.querySelector(
      'input[aria-label="选择蓝蝶 蓝蝶测试1"]',
    ) as HTMLInputElement;
    expect(bsChk.checked).toBe(true);
  });

  it('4. SheetDataGrid supports column resizing, persists widths in localStorage without triggering sort, and resets on double-click', async () => {
    window.localStorage.clear();
    const resizeSnap: SheetGridSnapshot = {
      linkId: 'grid-resize-1',
      spreadsheetId: 'sp-resize-1',
      spreadsheetTitle: '运营云表',
      sheetName: '排贴表1',
      headers: ['日期', '文案', '发布状态'],
      rows: [
        {
          rowNumber: 2,
          isHintRow: false,
          values: ['2026-12-01', '第一条测试文案', '待发布'],
          displayValues: ['2026-12-01', '第一条测试文案', '待发布'],
        },
        {
          rowNumber: 3,
          isHintRow: false,
          values: ['2026-12-02', '第二条测试文案', '已完成'],
          displayValues: ['2026-12-02', '第二条测试文案', '已完成'],
        },
      ],
      fetchedAt: Date.now(),
      totalRows: 2,
    };

    await act(async () => {
      root.render(
        <SheetDataGrid snapshot={resizeSnap} loading={false} emptyTitle="空" emptyHint="无数据" />,
      );
    });
    await flush();

    const getHeaderByText = (text: string) =>
      [...host.querySelectorAll('[role="columnheader"]')].find((el) =>
        el.textContent?.includes(text),
      ) as HTMLElement;

    const captionHeader = getHeaderByText('文案');
    expect(captionHeader).toBeTruthy();
    expect(captionHeader.style.minWidth).toBe('240px');

    const resizer = captionHeader.querySelector(
      '[role="separator"][aria-label="调整 文案 列宽"]',
    ) as HTMLElement;
    expect(resizer).toBeTruthy();

    await act(async () => {
      resizer.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 300 }),
      );
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 380 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 380 }));
      // Simulate trailing click fired on header/resizer by browser right after drag
      captionHeader.click();
    });
    await flush();

    expect(captionHeader.style.width).toBe('320px');
    expect(captionHeader.style.minWidth).toBe('320px');
    expect(captionHeader.textContent).not.toContain('▲');
    expect(captionHeader.textContent).not.toContain('▼');
    expect(
      JSON.parse(window.localStorage.getItem('wb.sheet-grid.col-widths.v1.grid-resize-1') ?? '{}'),
    ).toEqual({ 文案: 320 });
    expect(
      [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '重置列宽'),
    ).toBe(true);

    // Double-click resizer resets width to default 240px and clears localStorage entry
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(captionHeader.style.minWidth).toBe('240px');
    expect(window.localStorage.getItem('wb.sheet-grid.col-widths.v1.grid-resize-1')).toBeNull();
    expect(
      [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '重置列宽'),
    ).toBe(false);

    // Unmount and re-mount with persisted width restores 410px
    await act(async () => {
      root.unmount();
    });
    window.localStorage.setItem(
      'wb.sheet-grid.col-widths.v1.grid-resize-1',
      JSON.stringify({ 文案: 410 }),
    );
    root = createRoot(host);
    await act(async () => {
      root.render(
        <SheetDataGrid snapshot={resizeSnap} loading={false} emptyTitle="空" emptyHint="无数据" />,
      );
    });
    await flush();
    const restoredHeader = getHeaderByText('文案');
    expect(restoredHeader.style.width).toBe('410px');
    window.localStorage.clear();
  });

  it('7. SheetDataGrid opens status detail popover with full status, timeline, group count, resource code, and guidance', async () => {
    const snap: SheetGridSnapshot = {
      linkId: 'grid-status-1',
      spreadsheetTitle: '运营云表',
      sheetName: '排贴表1',
      fetchedAt: Date.now(),
      headers: [
        '发帖专页',
        '发帖日期',
        '发帖时间',
        '是否发时间线',
        '发多少小组',
        '资源编号',
        '发布状态',
        '已发小组数量',
      ],
      rows: [
        {
          rowNumber: 5,
          isHintRow: false,
          values: [
            '615800001111',
            '2026-12-03',
            '14:00',
            '是',
            '3',
            'RES-2026-005',
            '部分完成(时间线已发·手动发 0/3 组：账号受限)',
            '0',
          ],
          displayValues: [
            '615800001111',
            '2026-12-03',
            '14:00',
            '是',
            '3',
            'RES-2026-005',
            '部分完成(时间线已发·手动发 0/3 组：账号受限)',
            '0',
          ],
        },
      ],
    };

    await act(async () => {
      root.render(
        <SheetDataGrid
          snapshot={snap}
          loading={false}
          emptyTitle="空"
          emptyHint="无数据"
          enableStatusFilter
        />,
      );
    });
    await flush();

    const statusBtn = host.querySelector(
      'button[aria-label="查看第 5 行完整发布状态"]',
    ) as HTMLElement | null;
    expect(statusBtn).toBeTruthy();
    await act(async () => {
      statusBtn?.click();
    });
    await flush();

    expect(document.body.textContent).toContain('第 5 行 · 发布状态详情');
    expect(document.body.textContent).toContain('部分完成(时间线已发·手动发 0/3 组：账号受限)');
    expect(document.body.textContent).toContain('RES-2026-005');
    expect(document.body.textContent).toContain('0（目标：3）');
    expect(document.body.textContent).toContain('部分目标已发布成功');
  });
});
