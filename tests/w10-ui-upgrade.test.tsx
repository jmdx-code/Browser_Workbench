// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { api } from '../src/renderer/api.js';
import { FinderTargetList } from '../src/renderer/finder-target-list.js';
import { InviterWorkspacePage } from '../src/renderer/inviter-workspace-page.js';
import { DailyRiskLimitModal } from '../src/renderer/modules/daily-risk-limit-modal.js';
import {
  BREADCRUMB_LABELS,
  buildFeatureNavItems,
} from '../src/renderer/modules/module-contracts.js';
import { PostBumpRecordsPage } from '../src/renderer/modules/post-bump-records-page.js';
import {
  clearGoogleSheetsGridCache,
  GoogleSheetsPage,
} from '../src/renderer/modules/sheets/google-sheets-page.js';
import type { BluestacksState } from '../src/shared/bluestacks.js';
import { DEFAULT_DAILY_RISK_LIMIT_SETTINGS } from '../src/shared/daily-risk-limits.js';
import type { GoogleSheetLink, GoogleSheetsOverview } from '../src/shared/google-sheets.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
import type { GroupInviterState } from '../src/shared/group-inviter.js';
import type { PostBumpRecord } from '../src/shared/post-bump-records.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/renderer/api.js', () => ({
  api: {
    googleSheetsOverview: vi.fn(),
    googleSheetsUpdateLink: vi.fn(),
    googleSheetsReadGrid: vi.fn(),
    googleSheetsImportLibrary: vi.fn(),
    googleSheetsSyncLibrary: vi.fn(),
    targetFolders: vi.fn(),
    postBumpRecords: vi.fn(),
    inviterRecords: vi.fn(),
    activityStats: vi.fn(),
    browserRiskLimits: vi.fn(),
    saveBrowserRiskLimits: vi.fn(),
    bluestacksAction: vi.fn(),
  },
}));

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, val: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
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

function makeOverview(links: GoogleSheetLink[], authorized = true): GoogleSheetsOverview {
  return {
    auth: {
      hasCredentials: true,
      clientIdHint: 'cid',
      authorized,
      authorizedEmail: authorized ? 'ops@example.com' : null,
      scopes: [],
      pendingAuthUrl: null,
      pendingAuthStartedAt: null,
      lastError: null,
    },
    imageHost: {
      preferredHost: 'auto',
      hasGyazoToken: true,
      gyazoTokenPreview: 'tok1••••1111',
      gyazoTokenCount: 1,
      gyazoTokenPreviews: ['tok1••••1111'],
      driveFolderId: null,
      defaultMachineName: '电脑1号',
      cachedImageCount: 0,
    },
    links,
    logs: [],
    runningScheduleCount: 0,
    runningRecordsCount: 0,
    activeProfiles: [],
  };
}

describe('W10 UI upgrade suite', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearGoogleSheetsGridCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.mocked(api.targetFolders).mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.clearAllMocks();
  });

  it('1. Cloud Sheets renders ONLY 2 tabs (排贴表, 发帖记录) with no 小组表/专页表 nav or routes', async () => {
    const navItems = buildFeatureNavItems({
      carrier: 'browser',
      activeAccountRunningCount: 0,
      groupInviterRunning: false,
      inviterRunningCount: 0,
      groupBumperRunning: false,
      bumperRunningCount: 0,
    });
    const sheetsNav = navItems.find((n) => n.id === 'sheets-schedule' || n.id === 'sheets-records');
    expect(sheetsNav?.tooltip).toContain('排贴表');
    expect(sheetsNav?.tooltip).toContain('发帖记录');
    expect(sheetsNav?.tooltip).not.toContain('小组表');
    expect(sheetsNav?.tooltip).not.toContain('专页表');
    expect(Object.keys(BREADCRUMB_LABELS)).not.toContain('sheets-groups');
    expect(Object.keys(BREADCRUMB_LABELS)).not.toContain('sheets-pages');

    const sched = makeLink({ id: 'sched-1', kind: 'post_schedule', title: '排贴1' });
    const rec = makeLink({ id: 'rec-1', kind: 'post_records', title: '记录1', sheetId: 102 });
    const overview = makeOverview([sched, rec]);
    vi.mocked(api.googleSheetsReadGrid).mockResolvedValue({
      linkId: 'sched-1',
      spreadsheetId: sched.spreadsheetId,
      spreadsheetTitle: '运营云表',
      sheetName: '排贴1',
      headers: ['发帖专页', '发布状态'],
      rows: [],
      fetchedAt: Date.now(),
      totalRows: 0,
    });

    const onSelectKind = vi.fn();
    await act(async () => {
      root.render(
        <GoogleSheetsPage
          kind="post_schedule"
          overview={overview}
          onOverview={() => {}}
          profileGroups={[]}
          profiles={[]}
          onSelectKind={onSelectKind}
          onOpenAuthMenu={() => {}}
          onNotify={() => {}}
        />,
      );
    });
    await flush();

    const segGroup = host.querySelector(
      '[role="tablist"][aria-label="切换云表类型"]',
    ) as HTMLElement;
    expect(segGroup).toBeTruthy();
    const tabs = Array.from(segGroup.querySelectorAll('[role="tab"]')).map((t) =>
      t.textContent?.trim(),
    );
    expect(tabs.length).toBe(2);
    expect(tabs[0]).toContain('排贴表');
    expect(tabs[1]).toContain('发帖记录');
    expect(host.textContent).not.toContain('小组表');
    expect(host.textContent).not.toContain('专页表');
  });

  it('2. FinderTargetList renders default-collapsed 云表 toggle, lazily fetches & expands 4-way transfer with overwrite ConfirmDialog', async () => {
    const grpLink = makeLink({
      id: 'lib-grp-1',
      kind: 'group_library',
      title: '小组表',
      sheetName: '小组表',
    });
    vi.mocked(api.googleSheetsOverview).mockResolvedValue(makeOverview([grpLink]));
    vi.mocked(api.googleSheetsImportLibrary).mockResolvedValue({
      direction: 'sheet_to_local',
      mode: 'incremental',
      added: 2,
      updated: 0,
      deleted: 0,
      skipped: 0,
      foldersCreated: 0,
      avatarsUploaded: 0,
      metadataRefreshTriggered: false,
      summary: '增量导入完成：新增 2',
    });
    vi.mocked(api.googleSheetsSyncLibrary).mockResolvedValue({
      direction: 'local_to_sheet',
      mode: 'append',
      added: 1,
      updated: 0,
      deleted: 0,
      skipped: 3,
      foldersCreated: 0,
      avatarsUploaded: 0,
      metadataRefreshTriggered: false,
      summary: '追加导出完成：新增 1，保留已有 3',
    });

    const onChanged = vi.fn(async () => {});
    await act(async () => {
      root.render(
        <FinderTargetList
          listKind="shared_groups"
          items={[
            { id: '111', name: 'Group A', folderId: null, sortOrder: 0, avatarUrl: null, count: 1 },
          ]}
          selected={new Set()}
          onSelect={() => {}}
          onDelete={async () => {}}
          onChanged={onChanged}
          title="小组列表"
          countLabel="已发"
        />,
      );
    });
    await flush();

    // Default collapsed: 云表 button exists with aria-expanded=false and overview NOT called yet
    const toggleBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '云表',
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(api.googleSheetsOverview).not.toHaveBeenCalled();
    expect(host.querySelector('.target-sheet-transfer-bar')).toBeNull();

    // Expand -> lazy fetch overview + render 4-way transfer buttons
    await act(async () => {
      toggleBtn.click();
    });
    await flush();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(api.googleSheetsOverview).toHaveBeenCalledTimes(1);
    const bar = host.querySelector('.target-sheet-transfer-bar') as HTMLElement;
    expect(bar).toBeTruthy();
    for (const lbl of ['追加导入', '覆盖导入', '追加导出', '覆盖导出']) {
      expect(bar.textContent).toContain(lbl);
    }

    // 追加导出 calls syncLibrary(id, 'append') directly
    const appendExportBtn = Array.from(bar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('追加导出'),
    ) as HTMLButtonElement;
    await act(async () => {
      appendExportBtn.click();
    });
    await flush();
    expect(api.googleSheetsSyncLibrary).toHaveBeenCalledWith('lib-grp-1', 'append');

    // 覆盖导出 opens ConfirmDialog before calling syncLibrary(id, 'overwrite')
    const overwriteExportBtn = Array.from(bar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('覆盖导出'),
    ) as HTMLButtonElement;
    await act(async () => {
      overwriteExportBtn.click();
    });
    await flush();
    expect(api.googleSheetsSyncLibrary).toHaveBeenCalledTimes(1);
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认覆盖导出',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });
    await flush();
    expect(api.googleSheetsSyncLibrary).toHaveBeenCalledWith('lib-grp-1', 'overwrite');
  });

  it('3. RecordsBumpConfigModal has Group/Page tabs, maxLikesPerPost, bump modes, shareToStoryProbability, and auto-saves immediately', async () => {
    let liveLink = makeLink({
      id: 'rec-w10',
      kind: 'post_records',
      title: '发帖记录',
      sheetId: 102,
      sheetName: '发帖记录',
      recordsConfig: {
        enabled: false,
        machineName: '电脑1号',
        bumperProfileGroupIds: [],
        bumperProfileIds: [],
        bumperBluestacksFolderIds: [],
        bumperBluestacksIds: [],
        includeUngrouped: false,
        bumperSettings: BumperSettings.parse({ maxLikesPerPost: 5, shareToStoryProbability: 0 }),
        groupBumpMode: 'time_sort',
        groupFallbackToDirect: true,
        pageBumperSettings: BumperSettings.parse({
          maxLikesPerPost: 3,
          shareToStoryProbability: 10,
        }),
        pageBumpMode: 'page_timeline',
        pageFallbackToDirect: true,
        commentPool: ['GroupOne'],
        useSeparatePageComments: false,
        pageCommentPool: [],
        collectMetricsOnThisPc: false,
        activePollMinutes: 2,
        semiActivePollMinutes: 10,
        semiActiveAfterIdlePolls: 5,
      },
    });
    const overview = makeOverview([liveLink]);
    vi.mocked(api.googleSheetsOverview).mockResolvedValue(overview);
    vi.mocked(api.googleSheetsReadGrid).mockResolvedValue({
      linkId: 'rec-w10',
      spreadsheetId: liveLink.spreadsheetId,
      spreadsheetTitle: '运营云表',
      sheetName: '发帖记录',
      headers: ['发帖日期', '贴文链接'],
      rows: [],
      fetchedAt: Date.now(),
      totalRows: 0,
    });
    vi.mocked(api.googleSheetsUpdateLink).mockImplementation(async (patch) => {
      const rcPatch = (patch as { recordsConfig?: Record<string, unknown> }).recordsConfig;
      if (rcPatch && liveLink.recordsConfig) {
        liveLink = {
          ...liveLink,
          recordsConfig: {
            ...liveLink.recordsConfig,
            ...(rcPatch as Partial<typeof liveLink.recordsConfig>),
            bumperSettings: rcPatch.bumperSettings
              ? {
                  ...liveLink.recordsConfig.bumperSettings,
                  ...(rcPatch.bumperSettings as Partial<BumperSettings>),
                }
              : liveLink.recordsConfig.bumperSettings,
            pageBumperSettings: rcPatch.pageBumperSettings
              ? {
                  ...liveLink.recordsConfig.pageBumperSettings,
                  ...(rcPatch.pageBumperSettings as Partial<BumperSettings>),
                }
              : liveLink.recordsConfig.pageBumperSettings,
          },
        };
      }
      return liveLink;
    });

    function Wrapper() {
      const [ov, setOv] = React.useState(overview);
      return (
        <GoogleSheetsPage
          kind="post_records"
          overview={ov}
          onOverview={setOv}
          profileGroups={[]}
          profiles={[]}
          onOpenAuthMenu={() => {}}
          onNotify={() => {}}
        />
      );
    }

    await act(async () => {
      root.render(<Wrapper />);
    });
    await flush();

    const bumpBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '顶贴配置',
    ) as HTMLButtonElement;
    await act(async () => {
      bumpBtn.click();
    });
    await flush();

    const dlg = host.querySelector('[role="dialog"][aria-label="顶贴配置"]') as HTMLElement;
    expect(dlg).toBeTruthy();
    expect(dlg.querySelector('[data-testid="gs-autosave-status"]')).toBeTruthy();
    expect(
      Array.from(dlg.querySelectorAll('button')).some((b) => b.textContent?.trim() === '保存'),
    ).toBe(false);

    // Group tab: mode selector + maxLikesPerPost + shareToStoryProbability
    const modeSelect = dlg.querySelector('select[aria-label="顶贴方式"]') as HTMLSelectElement;
    expect(modeSelect).toBeTruthy();
    await act(async () => {
      modeSelect.value = 'page_group_feed';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(api.googleSheetsUpdateLink).toHaveBeenCalledWith({
      id: 'rec-w10',
      recordsConfig: { groupBumpMode: 'page_group_feed' },
    });

    const maxLikesInput = dlg.querySelector(
      'input[aria-label="每个贴文顶几次"]',
    ) as HTMLInputElement;
    expect(maxLikesInput.value).toBe('5');
    await act(async () => {
      maxLikesInput.focus();
      setInputValue(maxLikesInput, '9');
      maxLikesInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();
    expect(api.googleSheetsUpdateLink).toHaveBeenCalledWith({
      id: 'rec-w10',
      recordsConfig: { bumperSettings: { maxLikesPerPost: 9 } },
    });

    const storyProbInput = dlg.querySelector(
      'input[aria-label="分享快拍概率（%）"]',
    ) as HTMLInputElement;
    expect(storyProbInput).toBeTruthy();
    expect(storyProbInput.value).toBe('0');

    // Switch to Page tab -> verify page_timeline / direct + pageBumperSettings auto-save + separate comments
    const pageTab = Array.from(dlg.querySelectorAll('[role="tab"]')).find((t) =>
      t.textContent?.includes('专页贴参数'),
    ) as HTMLButtonElement;
    expect(pageTab).toBeTruthy();
    await act(async () => {
      pageTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      pageTab.click();
    });
    await flush();

    const pageModeSelect = dlg.querySelector('select[aria-label="顶贴方式"]') as HTMLSelectElement;
    expect(Array.from(pageModeSelect.options).map((o) => o.value)).toEqual([
      'page_timeline',
      'direct',
    ]);
    const pageStoryInput = dlg.querySelector(
      'input[aria-label="分享快拍概率（%）"]',
    ) as HTMLInputElement;
    expect(pageStoryInput.value).toBe('10');

    const sepSwitch = dlg.querySelector(
      'button[role="switch"][aria-label="使用独立专页话术"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sepSwitch.click();
    });
    await flush();
    expect(api.googleSheetsUpdateLink).toHaveBeenCalledWith({
      id: 'rec-w10',
      recordsConfig: { useSeparatePageComments: true },
    });
  });

  it('4. PostBumpRecordsPage (发帖记录 & 顶贴记录) renders exact 8 leading headers + standalone 时间', async () => {
    const rec: PostBumpRecord = {
      id: 'pbr-1',
      recordType: 'post',
      carrier: 'browser',
      status: 'success',
      profileId: 'p1',
      windowName: '号1',
      accountId: 'acc-1',
      accountName: 'Acc1',
      accountAvatarUrl: '',
      groupId: 'grp-1',
      groupName: 'Group1',
      groupAvatarUrl: '',
      pageId: 'pg-1',
      pageName: 'Page1',
      pageAvatarUrl: '',
      postId: 'post-1',
      postUrl: 'https://www.facebook.com/groups/grp-1/posts/post-1/',
      liked: false,
      commentText: '',
      storyShared: false,
      captionPreview: '',
      errorReason: '',
      sourceLogId: null,
      createdAt: 1700000000000,
    };
    vi.mocked(api.postBumpRecords).mockResolvedValue({
      records: [rec],
      total: 1,
      hasMore: false,
      statusCounts: { total: 1, confirmed: 1, pending: 0, failed: 0 },
    });

    const expectedLeading = [
      '发帖日期',
      '小组id',
      '小组名字',
      '专页id',
      '专页名字',
      '贴文链接',
      '小组头像',
      '专页头像',
      '时间',
    ];

    await act(async () => {
      root.render(<PostBumpRecordsPage initialTab="posts" onNotify={() => {}} />);
    });
    await flush();

    const postHeaders = Array.from(host.querySelectorAll('thead th'))
      .map((th) => th.textContent?.trim() ?? '')
      .filter(Boolean);
    expect(postHeaders.slice(0, 9)).toEqual(expectedLeading);

    // Switch to 顶贴记录 tab
    const bumpsTab = Array.from(host.querySelectorAll('button, [role="tab"]')).find((b) =>
      b.textContent?.includes('顶贴记录'),
    ) as HTMLButtonElement;
    await act(async () => {
      bumpsTab.click();
    });
    await flush();

    const bumpHeaders = Array.from(host.querySelectorAll('thead th'))
      .map((th) => th.textContent?.trim() ?? '')
      .filter(Boolean);
    expect(bumpHeaders.slice(0, 9)).toEqual(expectedLeading);
    expect(bumpHeaders).toContain('快拍转发');
  });

  it('5. DailyRiskLimitModal shows 200/50/50/300/50/5 and auto-saves immediately; InviterWorkspacePage defaults to 50 & persists inviter-settings', async () => {
    const initialState = {
      settings: { ...DEFAULT_DAILY_RISK_LIMIT_SETTINGS },
      dailyUsage: {
        dateYmd: '2026-12-01',
        totalGroupBumps: 0,
        totalPageBumps: 0,
        totalPosts: 0,
        totalInvites: 0,
        totalActiveLikes: 0,
        totalStoryShares: 0,
        totalGroupJoins: 0,
        totalActions: 0,
        reachedLimitTargets: 0,
        perTarget: {},
      },
    };
    vi.mocked(api.browserRiskLimits).mockResolvedValue(initialState);
    vi.mocked(api.saveBrowserRiskLimits).mockImplementation(async (next) => ({
      settings: next as typeof DEFAULT_DAILY_RISK_LIMIT_SETTINGS,
      dailyUsage: initialState.dailyUsage,
    }));

    await act(async () => {
      root.render(
        <DailyRiskLimitModal
          carrier="browser"
          targets={[{ id: 'p1', title: '号1' }]}
          onClose={() => {}}
        />,
      );
    });
    await flush();

    const expectedByLabel: ReadonlyArray<readonly [string, string]> = [
      ['总动作上限', '200'],
      ['顶贴上限', '50'],
      ['发帖上限', '50'],
      ['邀人上限', '300'],
      ['点赞上限', '50'],
      ['快拍上限', '5'],
    ];
    for (const [label, expected] of expectedByLabel) {
      const inp = host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
      expect(inp).toBeTruthy();
      expect(inp.value).toBe(expected);
    }

    // Toggle protection switch -> auto-saves immediately
    const protSwitch = host.querySelector(
      'button[role="switch"][aria-label="开启日限额保护"]',
    ) as HTMLButtonElement;
    await act(async () => {
      protSwitch.click();
    });
    await flush();
    expect(api.saveBrowserRiskLimits).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    );

    // Edit input -> commits on blur immediately
    const totalInp = host.querySelector('input[aria-label="总动作上限"]') as HTMLInputElement;
    await act(async () => {
      totalInp.focus();
      setInputValue(totalInp, '250');
      totalInp.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();
    expect(api.saveBrowserRiskLimits).toHaveBeenCalledWith(
      expect.objectContaining({ dailyMaxTotalActions: 250 }),
    );

    // InviterWorkspacePage BlueStacks defaults to 50 & persists inviter-settings
    const invState: GroupInviterState = {
      groups: [
        {
          groupId: '99001',
          groupName: 'Group 99',
          avatarUrl: null,
          folderId: null,
          sortOrder: 0,
          totalInvitedCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      invitesPerGroup: 50,
      maxConcurrentProfiles: 4,
      playSoundOnComplete: false,
      closeBrowserOnFinish: false,
      running: false,
      runId: null,
      startedAt: null,
      finishedAt: null,
      statusText: '',
      profileCounts: {},
    };
    const bsState: BluestacksState = {
      instances: [
        {
          id: 'bs-1',
          instanceKey: 'Pie64_1',
          displayName: 'BS-1',
          alias: 'BS-1',
          folderId: null,
          sortOrder: 0,
          adbPort: 5555,
          serial: '127.0.0.1:5555',
          fbWidth: 900,
          fbHeight: 1600,
          online: true,
          fbLiteInstalled: true,
          accountState: 'logged-in',
          accountId: '1001',
          numericAccountId: '1001',
          accountName: 'Personal',
          identityType: 'personal',
          managedIdentities: [],
          avatarUrl: null,
          lastStatus: null,
          updatedAt: 1,
        },
      ],
      folders: [],
      config: {
        installDir: null,
        confPath: null,
        detectedInstallDir: null,
        detectedConfPath: null,
        adbReady: true,
        playerReady: true,
      },
      bumperSettings: BumperSettings.parse({}),
      pageBumperSettings: BumperSettings.parse({}),
      inviterSettings: { invitesPerGroup: 50, closeWindowOnFinish: false },
      running: false,
      pageBumperRunning: false,
      launchingIds: [],
      closingIds: [],
      inspectingIds: [],
      statusText: '',
      pageBumperStatusText: '',
      profileCounts: {},
      pageBumperProfileCounts: {},
      total: 0,
      pageTotal: 0,
    };
    vi.mocked(api.bluestacksAction).mockResolvedValue(bsState);

    await act(async () => {
      root.render(
        <InviterWorkspacePage
          carrier="bluestacks"
          state={invState}
          loaded={true}
          selectedTargetIds={new Set(['bs-1'])}
          bluestacksState={bsState}
          onBluestacksState={() => {}}
          onRefresh={async () => {}}
          onMessage={() => {}}
        />,
      );
    });
    await flush();

    const invitesInput = host.querySelector(
      'input[aria-label="每个小组邀请人数上限"]',
    ) as HTMLInputElement;
    expect(invitesInput).toBeTruthy();
    expect(invitesInput.value).toBe('50');

    await act(async () => {
      invitesInput.focus();
      setInputValue(invitesInput, '75');
      invitesInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();
    expect(api.bluestacksAction).toHaveBeenCalledWith('inviter-settings', {
      invitesPerGroup: 75,
    });
  });
});
