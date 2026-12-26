// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkbenchTopbar } from '../src/renderer/workbench-topbar.js';
import { RecordsAccountGroupDropdown } from '../src/renderer/modules/sheets/sheet-config-modal.js';
import { BluestacksSidebarDialogs } from '../src/renderer/modules/bluestacks-config-dialog.js';
import { bluestacksDisplayTitle, type BluestacksInstance } from '../src/shared/bluestacks.js';
import type { Profile } from '../src/shared/contracts.js';
import type { GoogleSheetLink } from '../src/shared/google-sheets.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await Promise.resolve();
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

function makeInstance(overrides: Partial<BluestacksInstance> = {}): BluestacksInstance {
  return {
    id: 'bs-19',
    instanceKey: 'Pie64_19',
    displayName: 'BlueStacks App Player 19',
    alias: '',
    folderId: null,
    adbPort: 5695,
    serial: '127.0.0.1:5695',
    online: true,
    fbLiteInstalled: true,
    fbWidth: 900,
    fbHeight: 1600,
    accountState: 'logged-in',
    accountId: '61580000123456',
    numericAccountId: '61580000123456',
    accountName: 'Pwint Nilar',
    identityType: 'personal',
    managedIdentities: [],
    avatarUrl: null,
    lastStatus: '',
    lastCheckedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

describe('W15 Naming & Topbar Concurrency Portal UI Suite', () => {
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
    document.body
      .querySelectorAll('.topbar-concurrency-popover, .popover-panel')
      .forEach((n) => n.remove());
  });

  it('GlobalConcurrencyPopover portals to document.body with fixed z-[140], header uses z-40, and closes on outside click, Escape, and resize', async () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });

    try {
      await act(async () =>
        root.render(
          <WorkbenchTopbar
            runningCount={2}
            queuedCount={5}
            onOpenLiveRuns={vi.fn()}
            version="0.1.283"
            breadcrumbText="活跃账号"
            busy={false}
            error={null}
            carrier="browser"
            onlineCount={2}
            totalProfilesCount={4}
            updateStatus={null}
            updateError=""
            schedulerSettings={{ browserConcurrency: 15, bluestacksConcurrency: 5 }}
            onSaveGlobalConcurrency={vi.fn(async () => true)}
            onOpenMenu={vi.fn()}
            onOpenUpdateMenu={vi.fn()}
            onApplyUpdate={vi.fn(async () => {})}
          />,
        ),
      );
      await flush();

      const header = host.querySelector('header');
      expect(header).toBeTruthy();
      expect(header?.textContent).toContain('运行中 2 · 排队 5');
      expect(header?.className).toContain('z-40');
      expect(header?.className).not.toContain('z-10');

      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="全局并发设置"]');
      expect(trigger).toBeTruthy();
      if (trigger?.parentElement) {
        vi.spyOn(trigger.parentElement, 'getBoundingClientRect').mockReturnValue({
          left: 720,
          right: 880,
          top: 10,
          bottom: 38,
          width: 160,
          height: 28,
          x: 720,
          y: 10,
          toJSON: () => ({}),
        });
      }

      // Open popover -> must be portaled directly under document.body, NOT inside <header>
      await click(trigger);
      const bodyPanel = document.body.querySelector<HTMLElement>(
        ':scope > .topbar-concurrency-popover',
      );
      expect(bodyPanel).toBeTruthy();
      expect(header?.querySelector('.topbar-concurrency-popover')).toBeNull();
      expect(bodyPanel?.className).toContain('fixed');
      expect(bodyPanel?.className).toContain('z-[140]');
      expect(Number.parseInt(bodyPanel?.style.top || '-1', 10)).toBeGreaterThan(0);
      expect(Number.parseInt(bodyPanel?.style.left || '-1', 10)).toBeGreaterThanOrEqual(8);

      // 1. Outside pointerdown closes
      await act(async () => {
        document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(document.body.querySelector('.topbar-concurrency-popover')).toBeNull();

      // 2. Reopen & Escape closes with stopPropagation
      await click(trigger);
      expect(document.body.querySelector('.topbar-concurrency-popover')).toBeTruthy();
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      const stopSpy = vi.spyOn(esc, 'stopPropagation');
      await act(async () => {
        document.dispatchEvent(esc);
      });
      expect(stopSpy).toHaveBeenCalled();
      expect(document.body.querySelector('.topbar-concurrency-popover')).toBeNull();

      // 3. Reopen & window resize closes cleanly
      await click(trigger);
      expect(document.body.querySelector('.topbar-concurrency-popover')).toBeTruthy();
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(document.body.querySelector('.topbar-concurrency-popover')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });

  it('UI naming avoids [蓝蝶] double prefix, raw BlueStacks App Player, synthetic Chrome aliases, and duplicate device · account labels', async () => {
    const bs = makeInstance({ alias: '', displayName: 'BlueStacks App Player 19' });
    expect(`[蓝蝶] ${bluestacksDisplayTitle(bs)}`).not.toBe(bluestacksDisplayTitle(bs));
    expect(bluestacksDisplayTitle(bs)).toBe('蓝蝶 #19');

    // BluestacksSidebarDialogs shows '蓝蝶 #19' instead of raw 'BlueStacks App Player 19'
    await act(async () =>
      root.render(
        <BluestacksSidebarDialogs
          state={null}
          onChange={vi.fn()}
          selected={new Set()}
          onSelect={vi.fn()}
          dialog={{ kind: 'login', instance: bs }}
          onClose={vi.fn()}
        />,
      ),
    );
    await flush();
    expect(document.body.textContent).toContain('蓝蝶 #19');
    expect(document.body.textContent).not.toContain('BlueStacks App Player 19');

    // RecordsAccountGroupDropdown deduplicates identical device · account names and ignores synthetic Chrome alias
    const profiles: Profile[] = [
      {
        id: '1a761215-0000-4000-8000-000000000001',
        alias: 'Chrome 1a761215',
        browserName: 'Pwint Nilar',
        groupId: null,
        order: 0,
        online: true,
        phase: 'PAUSED',
        synced: true,
        unresolved: 0,
        extensionVersion: '0.3.99',
        capabilities: [],
        account: { state: 'logged-in', id: '10001', name: 'Pwint Nilar', avatar: null },
      },
    ];
    const link: GoogleSheetLink = {
      id: 'link-rec',
      kind: 'bumper_records',
      title: '记录表',
      spreadsheetId: 'sheet-1',
      spreadsheetTitle: 'Sheet',
      sheetId: 1,
      sheetName: 'Records',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-1/edit#gid=1',
      sortOrder: 0,
      enabled: true,
      recordsConfig: {
        bumperProfileGroupIds: [],
        bumperProfileIds: ['1a761215-0000-4000-8000-000000000001'],
        includeUngrouped: false,
        bumperBluestacksFolderIds: [],
        bumperBluestacksIds: [],
      },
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
    };

    await act(async () =>
      root.render(
        <RecordsAccountGroupDropdown
          link={link}
          profileGroups={[]}
          profiles={profiles}
          onChange={vi.fn()}
        />,
      ),
    );
    await flush();
    await click(host.querySelector('button[aria-label="下拉选择顶贴账号组"]'));
    await flush();
    const popoverText = document.body.textContent ?? '';
    expect(popoverText).toContain('Pwint Nilar');
    expect(popoverText).not.toContain('Chrome 1a761215');
    expect(popoverText).not.toContain('Pwint Nilar · Pwint Nilar');
  });
});
