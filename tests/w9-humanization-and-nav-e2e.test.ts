import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { createCanvas } from '@napi-rs/canvas';
import { Window } from 'happy-dom';
import type { Locator, Page, Request, Response } from 'playwright-core';
import type { Core, Peer } from '../src/bridge/core.js';
import type { GroupInviterRepository } from '../src/application/group-inviter-service.js';
import type { BumperRunner } from '../src/application/group-bumper-service.js';
import type { GroupPosterBrowserCallbacks } from '../src/application/group-poster-service.js';
import type { CompatibleRepository } from '../src/domain/persistence.js';
import { emptyProgress, validateProgress } from '../src/domain/tasks.js';
import {
  navigateViaFacebookUI,
  probeFacebookNavCapabilities,
} from '../src/infrastructure/active-account-runtime/facebook-spa-navigator.js';
import {
  browseCommentsReadOnly,
  humanSmoothScroll,
  trySharePostToStory,
} from '../src/infrastructure/active-account-runtime/human-motion-and-micro-actions.js';
import { SqliteActivityStatsRepository } from '../src/infrastructure/activity-stats-store.js';
import { BluestacksActiveRunner } from '../src/infrastructure/bluestacks-active-runner.js';
import { createScreenOps } from '../src/infrastructure/bluestacks-device/runner-helpers.js';
import {
  navigateInFbLite,
  returnToFbLiteHome,
} from '../src/infrastructure/bluestacks-device/runner-helpers.js';
import {
  SqliteBluestacksRepository,
  deterministicBluestacksId,
} from '../src/infrastructure/bluestacks-store.js';
import { parseLiteXml, type OcrRecognizer } from '../src/infrastructure/bluestacks-vision.js';
import type { BrowserSessionLease } from '../src/infrastructure/browser-session-lease.js';
import {
  projectFacebookBrowsePage,
  projectFacebookFeedInputFence,
  readFacebookBrowsePage,
} from '../src/infrastructure/facebook-browse-reader.js';
import { selectActiveMain } from '../src/infrastructure/facebook-browse-reader/browse-surfaces.js';
import { enterBumperGroupSurface } from '../src/infrastructure/group-bumper/bumper-group-setup.js';
import type { BumperSessionRuntime } from '../src/infrastructure/group-bumper/bumper-session.js';
import type {
  BumperGroupFeedContext,
  BumperRunStats,
} from '../src/infrastructure/group-bumper/bumper-core.js';
import type { BumperGroupSurfaceHelpers } from '../src/infrastructure/group-bumper/bumper-group-setup.js';
import type { SqliteGroupBumperRepository } from '../src/infrastructure/group-bumper-store.js';
import { GroupInviterBrowserAdapter } from '../src/infrastructure/group-inviter-runner.js';
import { preparePosterTargetSurface } from '../src/infrastructure/group-poster-runner/poster-flow.js';
import type { KernelBridge } from '../src/infrastructure/kernel-bridge.js';
import type { WorkspaceStorePort } from '../src/infrastructure/persistence-port.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import { CombinationSchema, CreateCombination, type Step } from '../src/shared/contracts.js';
import {
  DEFAULT_DAILY_RISK_LIMIT_SETTINGS,
  computeTotalDailyActions,
  evaluateDailyRiskQuota,
} from '../src/shared/daily-risk-limits.js';
import {
  FACEBOOK_GROUP_JOIN_CSS,
  FACEBOOK_MICRO_COMMENT_BTN_CSS,
  FACEBOOK_MICRO_PHOTO_CSS,
  FACEBOOK_MICRO_SEE_MORE_CSS,
  FACEBOOK_MICRO_SHARE_BTN_CSS,
  FACEBOOK_SPA_NAV_ATTR,
} from '../src/shared/facebook-browse-route.js';
import { type BumperTarget } from '../src/shared/group-bumper.js';
import {
  TaskStepSkip,
  isSuccessfulTaskStep,
  isSurfaceUnavailableSkip,
} from '../src/shared/task-step-outcome.js';

const uid = () => randomUUID();

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-w9-e2e-'));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    });
}

function mockRect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    top,
    left,
    bottom: top + height,
    right: left + width,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function withDomGlobals<T>(win: Window, fn: () => T): T {
  const keys = [
    'window',
    'document',
    'navigator',
    'location',
    'Element',
    'HTMLElement',
    'HTMLAnchorElement',
    'HTMLImageElement',
    'HTMLVideoElement',
    'getComputedStyle',
    'innerWidth',
    'innerHeight',
    'scrollY',
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const winAsRecord = win as unknown as Record<string, unknown>;
  Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: 720 });
  if (!Object.getOwnPropertyDescriptor(win, 'scrollY')) {
    Object.defineProperty(win, 'scrollY', { configurable: true, writable: true, value: 0 });
  }
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === 'window' ? win : winAsRecord[k],
    });
  }
  try {
    return fn();
  } finally {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
    void win.close();
  }
}

interface MockPageControls {
  page: Page;
  gotoCalls: string[];
  goBackCalls: number;
  wheelDeltas: number[];
  mouseMoves: Array<{ x: number; y: number }>;
  mouseClicks: Array<{ x: number; y: number }>;
  keyPresses: string[];
  clickedSelectors: string[];
  setUrl: (nextUrl: string) => void;
  emitRequest: (req: Request) => void;
  emitResponse: (res: Response) => void;
}

function createDomMockPage(
  win: Window,
  opts: {
    initialUrl?: string;
    onClickSelector?: (selector: string, el: Element | null) => void;
    onGoto?: (url: string) => void;
    onPress?: (key: string) => void;
    onMouseWheel?: (dy: number) => void;
  } = {},
): MockPageControls {
  let currentUrl = opts.initialUrl ?? win.location.href;
  const emitter = new EventEmitter();
  const gotoCalls: string[] = [];
  let goBackCalls = 0;
  const wheelDeltas: number[] = [];
  const mouseMoves: Array<{ x: number; y: number }> = [];
  const mouseClicks: Array<{ x: number; y: number }> = [];
  const keyPresses: string[] = [];
  const clickedSelectors: string[] = [];

  const setUrl = (nextUrl: string) => {
    currentUrl = nextUrl;
    win.location.href = nextUrl;
  };

  const makeLocator = (selector: string, index = 0): Locator => {
    const resolveAll = () => Array.from(win.document.querySelectorAll(selector));
    const resolveTarget = () => resolveAll()[index] ?? null;
    const loc: Partial<Locator> = {
      first: () => makeLocator(selector, 0),
      nth: (n: number) => makeLocator(selector, n),
      count: async () => resolveAll().length,
      scrollIntoViewIfNeeded: async () => {},
      waitFor: async () => {},
      evaluate: (async (fn: (el: Element, arg: unknown) => unknown, arg?: unknown) => {
        const el = resolveTarget();
        if (!el) throw Error(`Missing element for ${selector}`);
        return withDomGlobals(win, () => fn(el as unknown as Element, arg));
      }) as unknown as Locator['evaluate'],
      click: async () => {
        clickedSelectors.push(selector);
        const el = resolveTarget();
        if (el) {
          (el as unknown as HTMLElement).click?.();
        }
        opts.onClickSelector?.(selector, el as unknown as Element | null);
      },
    };
    return loc as Locator;
  };

  const page: Partial<Page> = {
    url: () => currentUrl,
    viewportSize: () => ({ width: 1280, height: 720 }),
    goto: async (url: string) => {
      gotoCalls.push(url);
      setUrl(url);
      opts.onGoto?.(url);
      return null;
    },
    goBack: async () => {
      goBackCalls += 1;
      return null;
    },
    waitForURL: async (matcher) => {
      const deadline = Date.now() + 300;
      while (Date.now() < deadline) {
        const u = new URL(currentUrl);
        if (
          typeof matcher === 'function'
            ? matcher(u)
            : matcher instanceof RegExp
              ? matcher.test(currentUrl)
              : typeof matcher === 'string'
                ? currentUrl.includes(matcher)
                : matcher.test(currentUrl)
        ) {
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw Error(`waitForURL timeout: ${currentUrl}`);
    },
    locator: (selector: string) => makeLocator(selector),
    evaluate: async <R, Arg>(fn: (arg: Arg) => R, arg?: Arg) =>
      withDomGlobals(win, () => fn(arg as Arg)),
    mouse: {
      move: async (x: number, y: number) => {
        mouseMoves.push({ x, y });
      },
      click: async (x: number, y: number) => {
        mouseClicks.push({ x, y });
        const hit = win.document.elementFromPoint(x, y);
        if (hit) {
          (hit as unknown as HTMLElement).click?.();
          const marked = (hit as unknown as Element).closest?.(
            `[${FACEBOOK_SPA_NAV_ATTR}="1"], [data-wb-micro-comment="1"], [data-wb-micro-share="1"], [data-wb-bumper-share-story="1"]`,
          );
          if (marked) {
            if (marked.hasAttribute('data-wb-micro-comment')) {
              opts.onClickSelector?.(FACEBOOK_MICRO_COMMENT_BTN_CSS, marked as unknown as Element);
            } else if (marked.hasAttribute('data-wb-micro-share')) {
              opts.onClickSelector?.(FACEBOOK_MICRO_SHARE_BTN_CSS, marked as unknown as Element);
            } else if (marked.hasAttribute('data-wb-bumper-share-story')) {
              opts.onClickSelector?.(
                '[data-wb-bumper-share-story="1"]',
                marked as unknown as Element,
              );
            }
          }
        }
      },
      wheel: async (_dx: number, dy: number) => {
        wheelDeltas.push(dy);
        opts.onMouseWheel?.(dy);
      },
    } as unknown as Page['mouse'],
    keyboard: {
      press: async (key: string) => {
        keyPresses.push(key);
        opts.onPress?.(key);
      },
      insertText: async () => {},
      type: async () => {},
    } as unknown as Page['keyboard'],
    on: ((event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return page as Page;
    }) as Page['on'],
    off: ((event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return page as Page;
    }) as Page['off'],
  };

  return {
    page: page as Page,
    gotoCalls,
    get goBackCalls() {
      return goBackCalls;
    },
    wheelDeltas,
    mouseMoves,
    mouseClicks,
    keyPresses,
    clickedSelectors,
    setUrl,
    emitRequest: (req: Request) => emitter.emit('request', req),
    emitResponse: (res: Response) => emitter.emit('response', res),
  };
}

function makeMockLease(
  page: Page,
  profileId = uid(),
  accountId = '100088990011',
): BrowserSessionLease {
  const ac = new AbortController();
  return {
    profileId,
    accountId,
    peer: { profileId, epoch: 1, online: true, synced: true } as unknown as Peer,
    connection: {} as unknown as BrowserSessionLease['connection'],
    page,
    proof: {
      profileId,
      ownershipId: uid(),
      browserSessionEpoch: uid(),
      tabId: 1,
      targetId: 't1',
    },
    signal: ac.signal,
    guard: () => {
      if (ac.signal.aborted) throw Error('ABORTED');
    },
    setStepId: () => {},
    execOp: async <T>(_label: string, work: () => Promise<T>) => work(),
    reconnectWithFiles: async () => {
      throw Error('NOT_USED');
    },
  };
}

// ============================================================================
// 1. Stage 1 Contracts, Limits & Real SQLite Persistence
// ============================================================================

test('W9-Stage1: groups schema, humanization/entryMode compatibility, TaskProgress monotonicity, unavailable skips & SQLite dailyMaxStoryShares=2 enforcement', async () =>
  withTempDir(async (dir) => {
    // 1.1 groups step schema & backward compatibility
    const parsedGroupsCombo = CreateCombination.parse({
      value: {
        name: 'W9 小组拟人化组合',
        note: '测试 groups + humanization',
        steps: [
          {
            id: uid(),
            type: 'groups',
            durationMinutes: 12,
            maxLikes: 3,
            minLikeCount: 0,
            likeProbability: 40,
            groupBrowseMode: 'mixed',
            visitMyGroupsCount: 4,
            maxJoins: 2,
            humanization: 'standard',
            mixedReactions: true,
            browseComments: true,
            shareToStoryEnabled: true,
            shareToStoryProbability: 15,
          },
          {
            id: uid(),
            type: 'post',
            entryMode: 'profile',
            resourceMode: 'table',
            resourceDirectory: '',
            allowRepeat: false,
            forbidSameAccountRepeat: true,
            archivePublished: false,
            count: 1,
          },
        ],
        randomOrder: false,
        loop: { mode: 'finite', rounds: 1 },
      },
    });
    assert.equal(parsedGroupsCombo.value.steps.length, 2);
    assert.equal(parsedGroupsCombo.value.steps[0]?.type, 'groups');

    // Backward compatibility: legacy combination without humanization or entryMode fields
    const legacyCombo = CombinationSchema.parse({
      name: '旧版兼容组合',
      note: '',
      steps: [
        { id: uid(), type: 'feed', durationMinutes: 5, maxLikes: 2, minLikeCount: 0 },
        { id: uid(), type: 'video', durationMinutes: 5, maxLikes: 2, minLikeCount: 0 },
        {
          id: uid(),
          type: 'post',
          resourceDirectory: 'C:\\legacy',
          allowRepeat: false,
          forbidSameAccountRepeat: true,
          archivePublished: false,
          count: 1,
        },
      ],
      randomOrder: false,
      loop: { mode: 'finite', rounds: 1 },
    });
    assert.equal(legacyCombo.steps.length, 3);

    // Invalid bounds rejected
    assert.throws(() =>
      CreateCombination.parse({
        value: {
          name: '越界测试',
          note: '',
          steps: [
            {
              id: uid(),
              type: 'groups',
              durationMinutes: 5,
              maxLikes: 2,
              minLikeCount: 0,
              visitMyGroupsCount: 11,
            },
          ],
          randomOrder: false,
          loop: { mode: 'finite', rounds: 1 },
        },
      }),
    );

    // 1.2 TaskProgress monotonicity for joinedGroups & storyShares
    const groupsStep: Step = {
      id: uid(),
      type: 'groups',
      durationMinutes: 5,
      maxLikes: 2,
      minLikeCount: 0,
      maxJoins: 2,
    };
    const p0 = emptyProgress();
    const p1 = { ...p0, revision: 1, effectiveMilliseconds: 5000, joinedGroups: 1, storyShares: 1 };
    validateProgress(groupsStep, p0, p1);
    const p2 = { ...p1, revision: 2, effectiveMilliseconds: 9000, joinedGroups: 2, storyShares: 2 };
    validateProgress(groupsStep, p1, p2);
    assert.throws(() => validateProgress(groupsStep, p2, { ...p2, revision: 3, joinedGroups: 1 }), {
      code: 'CHECKPOINT_REGRESSED',
    });
    assert.throws(() => validateProgress(groupsStep, p2, { ...p2, revision: 3, storyShares: 1 }), {
      code: 'CHECKPOINT_REGRESSED',
    });
    assert.throws(() => validateProgress(groupsStep, p2, { ...p2, revision: 3, joinedGroups: 3 }), {
      code: 'CHECKPOINT_OUT_OF_BOUNDS',
    });

    // 1.3 FRIENDS_UNAVAILABLE & GROUPS_UNAVAILABLE skip outcome helpers
    const friendsSkip = TaskStepSkip.parse({
      version: 1,
      kind: 'SKIPPED',
      reason: 'FRIENDS_UNAVAILABLE',
      endedAt: Date.now(),
    });
    const groupsSkip = TaskStepSkip.parse({
      version: 1,
      kind: 'SKIPPED',
      reason: 'GROUPS_UNAVAILABLE',
      endedAt: Date.now(),
    });
    assert.equal(isSurfaceUnavailableSkip('friends', 'SKIPPED', friendsSkip), true);
    assert.equal(isSuccessfulTaskStep('friends', 'SKIPPED', friendsSkip), true);
    assert.equal(isSurfaceUnavailableSkip('groups', 'SKIPPED', groupsSkip), true);
    assert.equal(isSuccessfulTaskStep('groups', 'SKIPPED', groupsSkip), true);

    // 1.4 dailyMaxStoryShares default = 2 in evaluateDailyRiskQuota + computeTotalDailyActions
    assert.equal(DEFAULT_DAILY_RISK_LIMIT_SETTINGS.dailyMaxStoryShares, 2);
    const legacySettingsInput = {
      enabled: true,
      dailyMaxTotalActions: 60,
      dailyMaxBumps: 30,
      dailyMaxPosts: 10,
      dailyMaxInvites: 20,
      dailyMaxActiveLikes: 25,
    };
    const allow1 = evaluateDailyRiskQuota(
      legacySettingsInput,
      {},
      'p1',
      {
        groupBumpsToday: 0,
        pageBumpsToday: 0,
        postsToday: 0,
        invitesToday: 0,
        activeLikesToday: 0,
        activeActionsToday: 1,
        storySharesToday: 1,
      },
      'story-share',
    );
    assert.equal(allow1.allowed, true);
    assert.equal(allow1.effectiveLimits.dailyMaxStoryShares, 2);

    const blockAt2 = evaluateDailyRiskQuota(
      legacySettingsInput,
      {},
      'p1',
      {
        groupBumpsToday: 0,
        pageBumpsToday: 0,
        postsToday: 0,
        invitesToday: 0,
        activeLikesToday: 0,
        activeActionsToday: 2,
        storySharesToday: 2,
      },
      'story-share',
    );
    assert.equal(blockAt2.allowed, false);
    assert.match(blockAt2.reason ?? '', /分享快拍/);
    assert.equal(
      computeTotalDailyActions({
        groupBumpsToday: 1,
        pageBumpsToday: 0,
        postsToday: 1,
        invitesToday: 0,
        activeLikesToday: 2,
        activeFriendsToday: 1,
        storySharesToday: 2,
        groupJoinsToday: 1,
      }),
      8,
    );

    // 1.5 Real SQLite Q.ensureColumns migration & persistence in activity-stats-store + bluestacks-store
    const dbPath = path.join(dir, 'legacy-w9.sqlite');
    const seedStore = await WorkspaceStore.open(dbPath);
    await seedStore.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE account_daily_activity_stats;
      CREATE TABLE account_daily_activity_stats(
        ymd TEXT NOT NULL,
        carrier TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT '',
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        active_likes INTEGER NOT NULL DEFAULT 0,
        active_friends INTEGER NOT NULL DEFAULT 0,
        active_actions INTEGER NOT NULL DEFAULT 0,
        last_active_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(ymd, carrier, profile_id)
      );
      DROP TABLE bluestacks_daily_actions;
      CREATE TABLE bluestacks_daily_actions(
        ymd TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        active_likes INTEGER NOT NULL DEFAULT 0,
        active_actions INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(ymd, instance_id)
      );
    `);
    const bsInstId = deterministicBluestacksId('Pie64_W9');
    raw
      .prepare(
        "INSERT INTO bluestacks_instances(id, instance_key, display_name, account_state, account_id, account_name, updated_at) VALUES(?,?,?,'logged-in','2000123','BS User',?)",
      )
      .run(bsInstId, 'Pie64_W9', 'Pie64_W9', Date.now());
    raw.close();

    // Open via WorkspaceStore + repositories so Q.ensureColumns adds story_shares & group_joins
    const store = await WorkspaceStore.open(dbPath);
    const dbCheck = new DatabaseSync(dbPath);
    const actCols = (
      dbCheck.prepare('PRAGMA table_info(account_daily_activity_stats)').all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    const bsCols = (
      dbCheck.prepare('PRAGMA table_info(bluestacks_daily_actions)').all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    assert.ok(actCols.includes('story_shares'));
    assert.ok(actCols.includes('group_joins'));
    assert.ok(bsCols.includes('story_shares'));
    assert.ok(bsCols.includes('group_joins'));
    dbCheck.close();

    const browserProfileId = uid();
    store.ensureProfileOrders([browserProfileId]);
    store.updateProfileAccountCache(browserProfileId, {
      id: '1000777888',
      name: 'Browser User',
      state: 'logged-in',
      avatar: null,
    });

    const statsRepo = store.activityStats as SqliteActivityStatsRepository;
    const bsRepo = store.bluestacks as SqliteBluestacksRepository;
    const now = Date.now();
    statsRepo.recordDailyActivity({
      carrier: 'browser',
      profileId: browserProfileId,
      accountId: '1000777888',
      storySharesDelta: 1,
      groupJoinsDelta: 1,
      at: now,
    });
    assert.equal(
      statsRepo.checkBrowserRiskLimit(browserProfileId, 'story-share', now).allowed,
      true,
    );
    statsRepo.recordDailyActivity({
      carrier: 'browser',
      profileId: browserProfileId,
      accountId: '1000777888',
      storySharesDelta: 1,
      at: now,
    });
    const browserLimitCheck = statsRepo.checkBrowserRiskLimit(browserProfileId, 'story-share', now);
    assert.equal(browserLimitCheck.allowed, false);
    assert.match(browserLimitCheck.reason ?? '', /分享快拍/);

    bsRepo.recordDailyActiveAction(bsInstId, 'story-share', 1, now);
    bsRepo.recordDailyActiveAction(bsInstId, 'story-share', 1, now);
    bsRepo.recordDailyActiveAction(bsInstId, 'group-join', 1, now);
    const bsOverview = bsRepo.dailyInstanceUsage(now);
    assert.equal(bsOverview.totalStoryShares, 2);
    assert.equal(bsOverview.totalGroupJoins, 1);
    assert.equal(bsOverview.perInstance[bsInstId]?.storySharesToday, 2);
    assert.equal(bsOverview.perInstance[bsInstId]?.groupJoinsToday, 1);

    const statsSummary = statsRepo.queryStats({ carrier: 'all' });
    assert.equal(statsSummary.totals.storyShares, 4);
    assert.equal(statsSummary.totals.groupJoins, 2);
    await store.close();
  }));

// ============================================================================
// 2. Chrome Reader Keep-Alive Fix, Groups Surface & Micro-Actions
// ============================================================================

test('W9-Reader: selectActiveMain, readFacebookBrowsePage & projectFacebookFeedInputFence ignore hidden keep-alive [role="main"], read groups surface & micro targets', async () => {
  // 2.1 selectActiveMain ignores aria-hidden="true" and hidden keep-alive mains
  const winKeepAlive = new Window({ url: 'https://www.facebook.com/groups/discover/' });
  winKeepAlive.document.body.innerHTML = `
    <div id="keepalive-wrap" aria-hidden="true" style="opacity:1;display:block">
      <div id="stale-main" role="main" style="opacity:1;display:block">
        <div role="article"><span>Marketplace unavailable stale text</span></div>
      </div>
    </div>
    <div id="active-wrap" style="opacity:1;display:block">
      <div id="active-main" role="main" style="opacity:1;display:block">
        <div role="button" aria-label="加入小组" style="opacity:1;display:block">加入小组</div>
      </div>
    </div>
    <div role="navigation" id="left-nav" style="opacity:1;display:block">
      <a href="/groups/1122334455/">户外露营交流群</a>
      <a href="/groups/feed/">动态</a>
    </div>
    <div role="dialog" aria-modal="true" id="q-dialog" style="opacity:1;display:block">
      <span>回答问题 Membership questions</span>
      <textarea></textarea>
    </div>
  `;
  const staleMain = winKeepAlive.document.querySelector('#stale-main') as unknown as HTMLElement;
  const activeMain = winKeepAlive.document.querySelector('#active-main') as unknown as HTMLElement;
  const joinBtn = winKeepAlive.document.querySelector('[role="button"]') as unknown as HTMLElement;
  const leftNav = winKeepAlive.document.querySelector('#left-nav') as unknown as HTMLElement;
  const grpLink = winKeepAlive.document.querySelector(
    'a[href="/groups/1122334455/"]',
  ) as unknown as HTMLElement;
  const feedLink = winKeepAlive.document.querySelector(
    'a[href="/groups/feed/"]',
  ) as unknown as HTMLElement;
  const qDialog = winKeepAlive.document.querySelector('#q-dialog') as unknown as HTMLElement;

  staleMain.getBoundingClientRect = () => mockRect(60, 0, 1280, 660);
  activeMain.getBoundingClientRect = () => mockRect(60, 260, 900, 660);
  joinBtn.getBoundingClientRect = () => mockRect(220, 400, 120, 38);
  leftNav.getBoundingClientRect = () => mockRect(60, 0, 250, 660);
  grpLink.getBoundingClientRect = () => mockRect(120, 16, 200, 32);
  feedLink.getBoundingClientRect = () => mockRect(80, 16, 200, 32);
  qDialog.getBoundingClientRect = () => mockRect(100, 300, 500, 320);
  winKeepAlive.document.elementFromPoint = (x: number, y: number) => {
    if (y >= 220 && y <= 258 && x >= 400 && x <= 520) return joinBtn as never;
    return activeMain as never;
  };

  const selected = withDomGlobals(winKeepAlive, () =>
    selectActiveMain((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? r.width * r.height : 0;
    }),
  );
  assert.equal(selected.mains.length, 1);
  assert.equal(selected.main?.id, 'active-main');

  // Re-open window for readFacebookBrowsePage (withDomGlobals closes win on exit)
  const winGroups = new Window({ url: 'https://www.facebook.com/groups/discover/' });
  winGroups.document.body.innerHTML = `
    <div aria-hidden="true" style="opacity:1;display:block">
      <div id="stale-main" role="main" style="opacity:1;display:block">
        <span>Marketplace isn't available to you</span>
      </div>
    </div>
    <div id="active-main" role="main" style="opacity:1;display:block">
      <div role="button" aria-label="Join group" style="opacity:1;display:block">Join group</div>
    </div>
    <div role="navigation" id="left-nav" style="opacity:1;display:block">
      <a href="/groups/9988776655/">Digital Nomads</a>
    </div>
    <div role="dialog" aria-modal="true" id="q-dialog" style="opacity:1;display:block">
      <span>Answer questions before joining</span>
      <input type="text" />
    </div>
  `;
  const gStale = winGroups.document.querySelector('#stale-main') as unknown as HTMLElement;
  const gActive = winGroups.document.querySelector('#active-main') as unknown as HTMLElement;
  const gJoin = winGroups.document.querySelector('[role="button"]') as unknown as HTMLElement;
  const gNav = winGroups.document.querySelector('#left-nav') as unknown as HTMLElement;
  const gLink = winGroups.document.querySelector('a') as unknown as HTMLElement;
  const gDlg = winGroups.document.querySelector('#q-dialog') as unknown as HTMLElement;
  gStale.getBoundingClientRect = () => mockRect(60, 0, 1280, 660);
  gActive.getBoundingClientRect = () => mockRect(60, 260, 900, 660);
  gJoin.getBoundingClientRect = () => mockRect(220, 400, 120, 38);
  gNav.getBoundingClientRect = () => mockRect(60, 0, 250, 660);
  gLink.getBoundingClientRect = () => mockRect(120, 16, 200, 32);
  gDlg.getBoundingClientRect = () => mockRect(100, 300, 500, 320);
  winGroups.document.elementFromPoint = (x: number, y: number) => {
    if (y >= 220 && y <= 258 && x >= 400 && x <= 520) return gJoin as never;
    return gActive as never;
  };
  const groupsMock = createDomMockPage(winGroups);
  const groupsSnap = await readFacebookBrowsePage(groupsMock.page, () => {});
  assert.equal(groupsSnap.marketplaceUnavailable, false);
  assert.equal(groupsSnap.structure?.mainCount, 1);
  assert.equal(groupsSnap.groupJoinCSS, FACEBOOK_GROUP_JOIN_CSS);
  assert.equal(groupsSnap.groupJoinCandidateCount, 1);
  assert.equal(groupsSnap.hasMembershipQuestionsDialog, true);
  assert.equal(groupsSnap.joinedGroups?.[0]?.id, '9988776655');

  // 2.2 projectFacebookFeedInputFence ignores hidden keep-alive main when checking readiness
  const rect = () => ({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 });
  const hiddenParent = {
    hasAttribute: () => false,
    getAttribute: (name: string) => (name === 'aria-hidden' ? 'true' : null),
    parentElement: null as unknown,
  };
  const staleFenceMain = {
    getAttribute: () => null,
    hasAttribute: () => false,
    parentElement: hiddenParent,
    getBoundingClientRect: rect,
  };
  const visibleFenceMain = {
    getAttribute: () => null,
    hasAttribute: () => false,
    parentElement: null,
    getBoundingClientRect: rect,
  };
  const fenceOnlyHidden = runInNewContext('(' + projectFacebookFeedInputFence.toString() + ')()', {
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: {},
      querySelectorAll: (sel: string) => (sel === 'main,[role="main"]' ? [staleFenceMain] : []),
    },
    location: { href: 'https://www.facebook.com/' },
    performance: { timeOrigin: 100 },
    innerWidth: 1280,
    innerHeight: 720,
    scrollY: 0,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  }) as { ready: boolean };
  assert.equal(fenceOnlyHidden.ready, false);

  const fenceWithBoth = runInNewContext('(' + projectFacebookFeedInputFence.toString() + ')()', {
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: {},
      querySelectorAll: (sel: string) =>
        sel === 'main,[role="main"]' ? [staleFenceMain, visibleFenceMain] : [],
    },
    location: { href: 'https://www.facebook.com/' },
    performance: { timeOrigin: 100 },
    innerWidth: 1280,
    innerHeight: 720,
    scrollY: 0,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  }) as { ready: boolean };
  assert.equal(fenceWithBoth.ready, true);

  // 2.3 Micro-action marker detection on visible Home/groups feed post vs sponsored skip for shareBtnCSS
  const buildFeedWin = (sponsored: boolean, url = 'https://www.facebook.com/') => {
    const win = new Window({ url });
    win.document.body.innerHTML = `
      <main id="feed-main" style="opacity:1;display:block">
        <div role="region" aria-label="Stories" style="opacity:1">
          <a href="/stories/111/" style="opacity:1">Story 1</a>
          <a href="/stories/222/" style="opacity:1">Story 2</a>
        </div>
        <div id="post-art" role="article" style="opacity:1;display:block">
          <div data-ad-rendering-role="profile_name"><a href="/alice.user">Alice</a></div>
          ${sponsored ? '<span>Sponsored</span>' : ''}
          <div data-ad-rendering-role="story_message"><span>Hello group friends</span></div>
          <div role="button" id="seemore-btn" style="opacity:1">See more</div>
          <a id="photo-link" href="/photo/?fbid=555" style="opacity:1">
            <img id="post-img" src="https://scontent.xx.fbcdn.net/pic.jpg" style="opacity:1" />
          </a>
          <div role="button" id="like-btn" aria-label="Like" data-ad-rendering-role="like_button" style="opacity:1">Like</div>
          <div role="button" id="comment-btn" aria-label="Comment" data-ad-rendering-role="comment_button" style="opacity:1">Comment</div>
          <div role="button" id="share-btn" aria-label="Share" data-ad-rendering-role="share_button" style="opacity:1">Share</div>
        </div>
      </main>
    `;
    const main = win.document.querySelector('#feed-main') as unknown as HTMLElement;
    const art = win.document.querySelector('#post-art') as unknown as HTMLElement;
    const seeMore = win.document.querySelector('#seemore-btn') as unknown as HTMLElement;
    const photoLink = win.document.querySelector('#photo-link') as unknown as HTMLElement;
    const postImg = win.document.querySelector('#post-img') as unknown as HTMLImageElement;
    const likeBtn = win.document.querySelector('#like-btn') as unknown as HTMLElement;
    const commentBtn = win.document.querySelector('#comment-btn') as unknown as HTMLElement;
    const shareBtn = win.document.querySelector('#share-btn') as unknown as HTMLElement;
    const storyLinks = Array.from(win.document.querySelectorAll('a[href^="/stories/"]'));
    main.getBoundingClientRect = () => mockRect(60, 0, 1280, 660);
    art.getBoundingClientRect = () => mockRect(120, 260, 600, 520);
    seeMore.getBoundingClientRect = () => mockRect(180, 280, 90, 24);
    photoLink.getBoundingClientRect = () => mockRect(220, 280, 420, 260);
    postImg.getBoundingClientRect = () => mockRect(220, 280, 420, 260);
    Object.defineProperty(postImg, 'complete', { configurable: true, value: true });
    Object.defineProperty(postImg, 'naturalWidth', { configurable: true, value: 640 });
    likeBtn.getBoundingClientRect = () => mockRect(520, 280, 120, 36);
    commentBtn.getBoundingClientRect = () => mockRect(520, 420, 120, 36);
    shareBtn.getBoundingClientRect = () => mockRect(520, 560, 120, 36);
    storyLinks.forEach((s, idx) => {
      (s as unknown as HTMLElement).getBoundingClientRect = () =>
        mockRect(70, 300 + idx * 120, 100, 40);
    });
    win.document.elementFromPoint = (x: number, y: number) => {
      if (y >= 70 && y <= 110) {
        if (x >= 420 && storyLinks[1]) return storyLinks[1] as never;
        if (storyLinks[0]) return storyLinks[0] as never;
      }
      if (y >= 180 && y <= 204) return seeMore as never;
      if (y >= 220 && y <= 480) return photoLink as never;
      if (y >= 520 && y <= 556) {
        if (x < 400) return likeBtn as never;
        if (x < 540) return commentBtn as never;
        return shareBtn as never;
      }
      return art as never;
    };
    return win;
  };

  const normalWin = buildFeedWin(false, 'https://www.facebook.com/');
  const normalProj = withDomGlobals(normalWin, () => projectFacebookBrowsePage());
  assert.equal(normalProj.microTargets?.seeMoreCSS, FACEBOOK_MICRO_SEE_MORE_CSS);
  assert.equal(normalProj.microTargets?.photoCSS, FACEBOOK_MICRO_PHOTO_CSS);
  assert.equal(normalProj.microTargets?.commentBtnCSS, FACEBOOK_MICRO_COMMENT_BTN_CSS);
  assert.equal(normalProj.microTargets?.shareBtnCSS, FACEBOOK_MICRO_SHARE_BTN_CSS);
  assert.equal(normalProj.microTargets?.storyItemCount, 2);

  const groupsFeedWin = buildFeedWin(false, 'https://www.facebook.com/groups/feed/');
  const groupsFeedProj = withDomGlobals(groupsFeedWin, () => projectFacebookBrowsePage());
  assert.equal(groupsFeedProj.microTargets?.commentBtnCSS, FACEBOOK_MICRO_COMMENT_BTN_CSS);
  assert.equal(groupsFeedProj.microTargets?.shareBtnCSS, FACEBOOK_MICRO_SHARE_BTN_CSS);

  // Below-fold comment & share buttons on feedLikeSurface still detected without canHitCenter
  const belowFoldWin = buildFeedWin(false, 'https://www.facebook.com/');
  (
    belowFoldWin.document.querySelector('#comment-btn') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(920, 420, 120, 36);
  (
    belowFoldWin.document.querySelector('#share-btn') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(920, 560, 120, 36);
  const belowFoldProj = withDomGlobals(belowFoldWin, () => projectFacebookBrowsePage());
  assert.equal(belowFoldProj.microTargets?.commentBtnCSS, FACEBOOK_MICRO_COMMENT_BTN_CSS);
  assert.equal(belowFoldProj.microTargets?.shareBtnCSS, FACEBOOK_MICRO_SHARE_BTN_CSS);

  const sponsoredWin = buildFeedWin(true, 'https://www.facebook.com/groups/feed/');
  const sponsoredProj = withDomGlobals(sponsoredWin, () => projectFacebookBrowsePage());
  assert.equal(sponsoredProj.likeTarget?.sponsored, true);
  assert.equal(sponsoredProj.microTargets?.shareBtnCSS, null);

  // 2.4 Marketplace itemRoute lightbox modal is NOT flagged as blocking dialog
  const mktWin = new Window({
    url: 'https://www.facebook.com/marketplace/item/1451748429761862/',
  });
  mktWin.document.body.innerHTML = `
    <div id="mkt-dlg" role="dialog" aria-modal="true" style="opacity:1;display:block">
      <h2 id="mkt-title" style="opacity:1">Vintage Camera For Sale</h2>
      <a href="/marketplace/item/1451748429761862/" style="opacity:1">Camera</a>
      <img id="mkt-img" src="https://scontent.xx.fbcdn.net/item.jpg" style="opacity:1" />
      <span>$120</span>
    </div>
  `;
  const mktDlg = mktWin.document.querySelector('#mkt-dlg') as unknown as HTMLElement;
  const mktTitle = mktWin.document.querySelector('#mkt-title') as unknown as HTMLElement;
  const mktImg = mktWin.document.querySelector('#mkt-img') as unknown as HTMLImageElement;
  mktDlg.getBoundingClientRect = () => mockRect(40, 120, 960, 620);
  mktTitle.getBoundingClientRect = () => mockRect(60, 580, 320, 32);
  mktImg.getBoundingClientRect = () => mockRect(80, 140, 420, 420);
  Object.defineProperty(mktImg, 'complete', { configurable: true, value: true });
  Object.defineProperty(mktImg, 'naturalWidth', { configurable: true, value: 420 });
  const mktMock = createDomMockPage(mktWin);
  const mktSnap = await readFacebookBrowsePage(mktMock.page, () => {});
  assert.equal(
    mktSnap.blocked,
    false,
    'Marketplace item lightbox dialog must not mark blocked=true',
  );
  assert.equal(mktSnap.ready, true, 'Marketplace item lightbox must evaluate ready=true');
});

// ============================================================================
// 3. Chrome SPA Navigator & Humanized Micro-Actions
// ============================================================================

test('W9-Chrome-SPA: probeFacebookNavCapabilities, 4-tier navigateViaFacebookUI, zero-goto Page unavailable, humanSmoothScroll, read-only comments & personal-only story share cap', async () =>
  withTempDir(async (dir) => {
    const execOp = async <T>(_label: string, work: () => Promise<T>) => work();
    const ac = new AbortController();

    // 3.1 Personal vs Page capabilities & zero-goto unavailable on marketplace/friends/groups
    const pageWin = new Window({ url: 'https://www.facebook.com/' });
    pageWin.document.body.innerHTML = `
      <div role="banner" style="opacity:1;display:block">
        <a href="/" aria-label="Home" style="opacity:1">Home</a>
        <div role="button" aria-label="Menu" style="opacity:1">Menu</div>
      </div>
      <div role="navigation" id="left-nav" style="opacity:1;display:block">
        <a href="/professional_dashboard/" aria-label="Professional dashboard" style="opacity:1">Professional dashboard</a>
      </div>
    `;
    (
      pageWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
    (
      pageWin.document.querySelector('[role="banner"] a') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(8, 200, 60, 40);
    (
      pageWin.document.querySelector('[role="banner"] [role="button"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(8, 1100, 40, 40);
    (pageWin.document.querySelector('#left-nav') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(56, 0, 260, 600);
    (
      pageWin.document.querySelector('#left-nav a') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(100, 16, 200, 36);

    const pageMock = createDomMockPage(pageWin, {
      onClickSelector: (sel) => {
        if (sel === `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) {
          const btn = pageWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
          if (btn?.getAttribute('aria-label') === 'Menu') {
            // Menu opens without marketplace/friends/groups links
          }
        }
      },
    });
    const pageCaps = await probeFacebookNavCapabilities(pageMock.page);
    assert.equal(pageCaps.onFacebook, true);
    assert.equal(pageCaps.isPageIdentity, true);

    const mkRes = await navigateViaFacebookUI(
      execOp,
      pageMock.page,
      () => {},
      ac.signal,
      'marketplace',
      { capabilities: pageCaps },
    );
    assert.deepEqual(mkRes, {
      status: 'unavailable',
      reason: 'MARKETPLACE_UNAVAILABLE',
      url: 'https://www.facebook.com/',
    });
    const frRes = await navigateViaFacebookUI(
      execOp,
      pageMock.page,
      () => {},
      ac.signal,
      'friends_requests',
      { capabilities: pageCaps },
    );
    assert.deepEqual(frRes, {
      status: 'unavailable',
      reason: 'FRIENDS_UNAVAILABLE',
      url: 'https://www.facebook.com/',
    });
    const grRes = await navigateViaFacebookUI(
      execOp,
      pageMock.page,
      () => {},
      ac.signal,
      'groups',
      { capabilities: pageCaps, timeoutMs: 250 },
    );
    assert.deepEqual(grRes, {
      status: 'unavailable',
      reason: 'GROUPS_UNAVAILABLE',
      url: 'https://www.facebook.com/',
    });
    assert.equal(
      pageMock.gotoCalls.length,
      0,
      'Page unavailable routes must trigger zero page.goto',
    );

    // 3.2 4-tier routing on personal account (with 0x0 wrapper banner ahead of real banner): banner -> left_nav -> menu_popover -> fallback_goto
    const personalWin = new Window({ url: 'https://www.facebook.com/' });
    personalWin.document.body.innerHTML = `
      <div id="zero-banner" role="banner" style="opacity:1;display:block"></div>
      <div id="real-banner" role="banner" style="opacity:1;display:block">
        <a href="/" aria-label="Home" style="opacity:1">Home</a>
        <a href="/reels/" aria-label="Reels" style="opacity:1">Reels</a>
        <input type="search" aria-label="Search Facebook" style="opacity:1" />
        <div id="menu-btn" role="button" aria-label="Menu" style="opacity:1">Menu</div>
      </div>
      <div role="navigation" id="left-nav" style="opacity:1;display:block">
        <a href="/profile.php?id=100088990011" style="opacity:1">My Profile</a>
        <a href="/groups/feed/" style="opacity:1">Groups</a>
      </div>
    `;
    (
      personalWin.document.querySelector('#zero-banner') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 0, 0);
    (
      personalWin.document.querySelector('#real-banner') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
    for (const el of Array.from(
      personalWin.document.querySelectorAll(
        '#real-banner a, #real-banner input, #real-banner [role="button"]',
      ),
    )) {
      (el as unknown as HTMLElement).getBoundingClientRect = () => mockRect(8, 300, 80, 36);
    }
    (
      personalWin.document.querySelector('#left-nav') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(56, 0, 260, 600);
    for (const el of Array.from(personalWin.document.querySelectorAll('#left-nav a'))) {
      (el as unknown as HTMLElement).getBoundingClientRect = () => mockRect(100, 16, 200, 36);
    }

    const personalMock = createDomMockPage(personalWin, {
      onClickSelector: (sel) => {
        if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
        const target = personalWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
        if (!target) return;
        if (target.id === 'menu-btn') {
          const dlg = personalWin.document.createElement('div');
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('style', 'opacity:1;display:block');
          dlg.innerHTML = '<a href="/marketplace/" style="opacity:1">Marketplace</a>';
          (dlg as unknown as HTMLElement).getBoundingClientRect = () => mockRect(56, 900, 320, 400);
          (dlg.querySelector('a') as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(120, 920, 240, 36);
          personalWin.document.body.appendChild(dlg);
          return;
        }
        const href = target.getAttribute('href');
        if (href) {
          personalMock.setUrl(new URL(href, 'https://www.facebook.com').href);
        }
      },
    });
    const personalCaps = await probeFacebookNavCapabilities(personalMock.page);
    assert.equal(personalCaps.onFacebook, true);
    assert.equal(personalCaps.isPageIdentity, false);
    assert.equal(personalCaps.hasTopReels, true);
    assert.match(personalCaps.ownProfileHref ?? '', /id=100088990011/);

    const bannerRes = await navigateViaFacebookUI(
      execOp,
      personalMock.page,
      () => {},
      ac.signal,
      'reels',
      {
        capabilities: personalCaps,
        timeoutMs: 800,
      },
    );
    assert.equal(bannerRes.status, 'navigated');
    assert.equal(bannerRes.method, 'banner');
    assert.equal(personalMock.gotoCalls.length, 0);

    const leftNavRes = await navigateViaFacebookUI(
      execOp,
      personalMock.page,
      () => {},
      ac.signal,
      'groups',
      {
        capabilities: personalCaps,
        timeoutMs: 800,
      },
    );
    assert.equal(leftNavRes.status, 'navigated');
    assert.equal(leftNavRes.method, 'left_nav');
    assert.equal(personalMock.gotoCalls.length, 0);

    const menuRes = await navigateViaFacebookUI(
      execOp,
      personalMock.page,
      () => {},
      ac.signal,
      'marketplace',
      {
        capabilities: personalCaps,
        timeoutMs: 800,
      },
    );
    assert.equal(menuRes.status, 'navigated');
    assert.equal(menuRes.method, 'menu_popover');
    assert.equal(personalMock.gotoCalls.length, 0);

    const fbRes = await navigateViaFacebookUI(
      execOp,
      personalMock.page,
      () => {},
      ac.signal,
      'friends_suggestions',
      { capabilities: personalCaps, timeoutMs: 250 },
    );
    assert.equal(fbRes.status, 'navigated');
    assert.equal(fbRes.method, 'fallback_goto');
    assert.equal(personalMock.gotoCalls.length, 1);

    // 3.3 humanSmoothScroll segments & total delta
    const scrollWin = new Window({ url: 'https://www.facebook.com/' });
    const scrollMock = createDomMockPage(scrollWin, {
      onMouseWheel: (dy) => {
        Object.defineProperty(scrollWin, 'scrollY', {
          configurable: true,
          writable: true,
          value: scrollWin.scrollY + dy,
        });
      },
    });
    const scrollLease = makeMockLease(scrollMock.page);
    await humanSmoothScroll(scrollLease, 480, { allowBacktrack: false });
    assert.ok(scrollMock.wheelDeltas.length >= 3 && scrollMock.wheelDeltas.length <= 6);
    assert.equal(
      scrollMock.wheelDeltas.reduce((a, b) => a + b, 0),
      480,
    );

    // 3.4 browseCommentsReadOnly: strictly read-only & try/finally closes dialog even on error
    const commentWin = new Window({ url: 'https://www.facebook.com/' });
    commentWin.document.body.innerHTML = `
      <main style="opacity:1;display:block">
        <div role="button" id="c-btn" data-wb-micro-comment="1" aria-label="Comment" style="opacity:1">Comment</div>
      </main>
    `;
    const cBtn = commentWin.document.querySelector('#c-btn') as unknown as HTMLElement;
    cBtn.getBoundingClientRect = () => mockRect(420, 420, 100, 36);
    commentWin.document.elementFromPoint = (x: number, y: number) => {
      if (y >= 420 && y <= 456 && x >= 420 && x <= 520) return cBtn as never;
      return commentWin.document.body as never;
    };
    let replyClicks = 0;
    let likeClicks = 0;
    let commentDialogOpen = false;
    const commentMock = createDomMockPage(commentWin, {
      onClickSelector: (sel) => {
        if (sel === FACEBOOK_MICRO_COMMENT_BTN_CSS) {
          commentDialogOpen = true;
          const dlg = commentWin.document.createElement('div');
          dlg.setAttribute('id', 'comment-dlg');
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('aria-modal', 'true');
          dlg.setAttribute('style', 'opacity:1;display:block');
          dlg.innerHTML = `
            <div role="button" id="close-c" aria-label="Close" style="opacity:1">Close</div>
            <div role="button" id="c-like" aria-label="Like" style="opacity:1">Like</div>
            <div role="button" id="c-reply" aria-label="Reply" style="opacity:1">Reply</div>
          `;
          (dlg as unknown as HTMLElement).getBoundingClientRect = () => mockRect(80, 200, 600, 560);
          (dlg.querySelector('#close-c') as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(90, 740, 40, 40);
          (dlg.querySelector('#c-like') as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(200, 240, 60, 28);
          (dlg.querySelector('#c-reply') as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(200, 320, 60, 28);
          dlg.querySelector('#c-like')?.addEventListener('click', () => {
            likeClicks++;
          });
          dlg.querySelector('#c-reply')?.addEventListener('click', () => {
            replyClicks++;
          });
          dlg.querySelector('#close-c')?.addEventListener('click', () => {
            commentDialogOpen = false;
            dlg.remove();
          });
          commentWin.document.body.appendChild(dlg);
        }
      },
    });
    const commentLease = makeMockLease(commentMock.page);
    const commentPageSnap = {
      url: 'https://www.facebook.com/',
      timeOrigin: 100,
      ready: true,
      visible: true,
      blocked: false,
      scrollY: 0,
      scrollMaxY: 2000,
      viewportHeight: 720,
      contentKey: 'post-1',
      microTargets: {
        seeMoreCSS: null,
        photoCSS: null,
        commentBtnCSS: '[data-wb-micro-comment="1"]' as const,
        shareBtnCSS: null,
        storyItemCount: 0,
      },
      video: null,
    };
    const commentReadOk = await browseCommentsReadOnly(commentLease, commentPageSnap, false);
    assert.equal(commentReadOk, true);
    assert.equal(commentDialogOpen, false, 'try/finally must close comment dialog after browsing');
    assert.equal(likeClicks, 0);
    assert.equal(replyClicks, 0);

    // 3.5 trySharePostToStory: personal succeeds, Page skipped, Sponsored skipped, daily cap=2 blocks 3rd
    const dbPath = path.join(dir, 'story-cap.sqlite');
    const store = await WorkspaceStore.open(dbPath);
    const profileId = uid();
    store.ensureProfileOrders([profileId]);
    store.updateProfileAccountCache(profileId, {
      id: '100088990011',
      name: 'Personal Actor',
      state: 'logged-in',
      avatar: null,
    });

    const shareWin = new Window({ url: 'https://www.facebook.com/' });
    shareWin.document.body.innerHTML = `
      <main style="opacity:1;display:block">
        <div role="button" id="share-btn" data-wb-micro-share="1" aria-label="Share" style="opacity:1">Share</div>
      </main>
    `;
    let blockStoryHit = false;
    const sBtn = shareWin.document.querySelector('#share-btn') as unknown as HTMLElement;
    sBtn.getBoundingClientRect = () => mockRect(480, 520, 100, 36);
    shareWin.document.elementFromPoint = (x: number, y: number) => {
      const storyBtn = shareWin.document.querySelector('[data-wb-bumper-share-story="1"]');
      if (storyBtn && y >= 280 && y <= 340) {
        return (blockStoryHit ? shareWin.document.querySelector('main') : storyBtn) as never;
      }
      if (y >= 480 && y <= 516 && x >= 520 && x <= 620) return sBtn as never;
      return shareWin.document.body as never;
    };

    const shareMock = createDomMockPage(shareWin, {
      onClickSelector: (sel) => {
        if (sel === FACEBOOK_MICRO_SHARE_BTN_CSS) {
          const dlg = shareWin.document.createElement('div');
          dlg.setAttribute('id', 'share-dlg');
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('aria-modal', 'true');
          dlg.setAttribute('style', 'opacity:1;display:block');
          dlg.innerHTML = `
            <div role="button" id="story-opt" style="opacity:1">Share to your story</div>
            <div role="button" id="share-close" aria-label="Close" style="opacity:1">Close</div>
          `;
          (dlg as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(120, 320, 480, 420);
          (dlg.querySelector('#story-opt') as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(290, 360, 300, 44);
          (dlg.querySelector('#share-close') as unknown as HTMLElement).getBoundingClientRect =
            () => mockRect(130, 740, 36, 36);
          shareWin.document.body.appendChild(dlg);
          return;
        }
        if (sel === '[data-wb-bumper-share-story="1"]') {
          const req = {
            method: () => 'POST',
            url: () => 'https://www.facebook.com/api/graphql/',
            postData: () =>
              new URLSearchParams({
                fb_api_req_friendly_name: 'CometShareToStoryMutation',
                variables: JSON.stringify({ input: { actor_id: '100088990011' }, post_id: 'p-1' }),
              }).toString(),
          } as unknown as Request;
          const res = {
            request: () => req,
            status: () => 200,
            text: async () => JSON.stringify({ data: { story_share_create: { id: 'st-1' } } }),
          } as unknown as Response;
          shareMock.emitRequest(req);
          shareMock.emitResponse(res);
          shareWin.document.querySelector('#share-dlg')?.remove();
        }
      },
    });
    const shareLease = makeMockLease(shareMock.page, profileId, '100088990011');
    const stepSpec: Extract<Step, { type: 'feed' }> = {
      id: uid(),
      type: 'feed',
      durationMinutes: 5,
      maxLikes: 2,
      minLikeCount: 0,
      shareToStoryEnabled: true,
      shareToStoryProbability: 100,
    };
    const basePage = {
      url: 'https://www.facebook.com/',
      timeOrigin: 100,
      ready: true,
      visible: true,
      blocked: false,
      scrollY: 0,
      scrollMaxY: 2000,
      viewportHeight: 720,
      contentKey: 'post-1',
      likeTarget: {
        css: null,
        liked: false,
        likeCount: 10,
        sponsored: false,
        text: 'Nice post',
      },
      microTargets: {
        seeMoreCSS: null,
        photoCSS: null,
        commentBtnCSS: null,
        shareBtnCSS: '[data-wb-micro-share="1"]' as const,
        storyItemCount: 0,
        postId: 'p-1',
        feedbackId: 'fb-1',
      },
      video: null,
    };

    const sharedIds = new Set<string>();
    const checkStoryRisk = async (kind: 'story-share') =>
      store.activityStats.checkBrowserRiskLimit(profileId, kind);

    // Page identity -> skipped
    const pageIdSkip = await trySharePostToStory({
      lease: shareLease,
      page: basePage,
      store: store as unknown as WorkspaceStorePort,
      spec: stepSpec,
      sessionCtx: { isPageIdentity: true, sharedStoryContentIds: sharedIds },
      contentId: 'c-page',
      checkRisk: checkStoryRisk,
      diag: () => {},
    });
    assert.equal(pageIdSkip, false);

    // Sponsored -> skipped
    const sponsoredSkip = await trySharePostToStory({
      lease: shareLease,
      page: {
        ...basePage,
        likeTarget: { css: null, liked: false, likeCount: 0, sponsored: true, text: 'Ad' },
      },
      store: store as unknown as WorkspaceStorePort,
      spec: stepSpec,
      sessionCtx: { isPageIdentity: false, sharedStoryContentIds: sharedIds },
      contentId: 'c-sponsored',
      checkRisk: checkStoryRisk,
      diag: () => {},
    });
    assert.equal(sponsoredSkip, false);

    // 1st & 2nd personal shares succeed
    const s1 = await trySharePostToStory({
      lease: shareLease,
      page: basePage,
      store: store as unknown as WorkspaceStorePort,
      spec: stepSpec,
      sessionCtx: { isPageIdentity: false, sharedStoryContentIds: sharedIds },
      contentId: 'c-1',
      checkRisk: checkStoryRisk,
      diag: () => {},
    });
    assert.equal(s1, true);
    // 2nd personal share succeeds even when elementFromPoint cannot resolve storyBtn (allowClickFallback=true)
    blockStoryHit = true;
    const s2 = await trySharePostToStory({
      lease: shareLease,
      page: basePage,
      store: store as unknown as WorkspaceStorePort,
      spec: stepSpec,
      sessionCtx: { isPageIdentity: false, sharedStoryContentIds: sharedIds },
      contentId: 'c-2',
      checkRisk: checkStoryRisk,
      diag: () => {},
    });
    assert.equal(s2, true);
    assert.ok(
      shareMock.clickedSelectors.includes('[data-wb-bumper-share-story="1"]'),
      'allowClickFallback must fall back to locator.click when elementFromPoint misses inside Share dialog',
    );

    // 3rd share blocked by dailyMaxStoryShares=2
    const clicksBefore3rd = shareMock.mouseClicks.length;
    const s3 = await trySharePostToStory({
      lease: shareLease,
      page: basePage,
      store: store as unknown as WorkspaceStorePort,
      spec: stepSpec,
      sessionCtx: { isPageIdentity: false, sharedStoryContentIds: sharedIds },
      contentId: 'c-3',
      checkRisk: checkStoryRisk,
      diag: () => {},
    });
    assert.equal(s3, false);
    assert.equal(
      shareMock.mouseClicks.length,
      clicksBefore3rd,
      'Daily cap=2 must stop before clicking Share',
    );
    await store.close();
  }));

// ============================================================================
// 4. Chrome Cross-Module Transitions (Poster, Bumper, Inviter)
// ============================================================================

test('W9-Chrome-Modules: Poster, Bumper & Inviter SPA entry and bounded direct-URL fallbacks preserve group invariants', async () => {
  // 4.1 Group Poster: Page timeline enters Home via banner SPA without goto, Group enters via left_nav without goto
  const posterWin = new Window({ url: 'https://www.facebook.com/groups/other/' });
  posterWin.document.body.innerHTML = `
    <div role="banner" style="opacity:1;display:block">
      <a href="/" aria-label="Home" style="opacity:1">Home</a>
    </div>
    <div role="navigation" id="left-nav" style="opacity:1;display:block">
      <a href="/groups/7788990011/" style="opacity:1">Poster Group 7788</a>
    </div>
    <main style="opacity:1;display:block">
      <div role="button" style="opacity:1">Write something...</div>
    </main>
  `;
  (
    posterWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
  (
    posterWin.document.querySelector('[role="banner"] a') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(8, 200, 60, 40);
  (posterWin.document.querySelector('#left-nav') as unknown as HTMLElement).getBoundingClientRect =
    () => mockRect(56, 0, 260, 600);
  (
    posterWin.document.querySelector('#left-nav a') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(100, 16, 200, 36);
  (posterWin.document.querySelector('main') as unknown as HTMLElement).getBoundingClientRect = () =>
    mockRect(56, 260, 900, 660);

  const posterMock = createDomMockPage(posterWin, {
    onClickSelector: (sel) => {
      if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
      const target = posterWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
      const href = target?.getAttribute('href');
      if (href) {
        posterMock.setUrl(new URL(href, 'https://www.facebook.com').href);
      }
    },
  });
  const origEval = posterMock.page.evaluate.bind(posterMock.page);
  const posterPageWrapped: Page = {
    ...posterMock.page,
    evaluate: (async (fn: unknown, arg?: unknown) => {
      const fnStr = typeof fn === 'function' ? fn.toString() : '';
      if (fnStr.includes('projectGroupBumperEntry')) {
        return {
          url: posterMock.page.url(),
          groupIds: posterMock.page.url().includes('7788990011') ? ['7788990011'] : [],
          pageIds: ['555666777'],
          groupTitle: 'Poster Group 7788',
          avatarUrl: null,
          pageAvatarUrl: null,
          ready: true,
          visible: true,
          restricted: false,
          loading: false,
          groupEntryCSS: null,
          groupJoinState: 'member',
          blockingDialog: false,
          posts: [],
        };
      }
      return origEval(fn as (a: unknown) => unknown, arg);
    }) as Page['evaluate'],
  };

  const posterCallbacks = {
    runId: uid(),
    status: () => {},
    cancelled: () => false,
    claimNextTask: async () => null,
    returnTaskOnRestriction: () => {},
    onTaskPosted: async () => {},
    canContinueAccount: async () => true,
  } as unknown as GroupPosterBrowserCallbacks;
  const posterTimelineRes = await preparePosterTargetSurface({
    getPage: () => posterPageWrapped,
    accountId: '555666777',
    rawGroupId: '-',
    initialEffectiveGroupId: '-',
    initialEffectiveGroupName: 'My Page',
    groupAvatarUrl: null,
    isPageTimeline: true,
    identityMeta: { identityType: 'page', accountAvatar: null },
    paceScale: 0.01,
    bumperRepo: {} as CompatibleRepository<SqliteGroupBumperRepository>,
    callbacks: posterCallbacks,
    guard: () => {},
    paceWait: async () => {},
    execOp: async (_label, work) => work(),
    updateContext: () => {},
  });
  assert.equal(posterTimelineRes.status, 'ready');
  assert.equal(posterMock.gotoCalls.length, 0);
  assert.equal(posterMock.page.url(), 'https://www.facebook.com/');

  const posterGroupRes = await preparePosterTargetSurface({
    getPage: () => posterPageWrapped,
    accountId: '100088990011',
    rawGroupId: '7788990011',
    initialEffectiveGroupId: '7788990011',
    initialEffectiveGroupName: 'Poster Group 7788',
    groupAvatarUrl: null,
    isPageTimeline: false,
    identityMeta: { identityType: 'personal', accountAvatar: null },
    paceScale: 0.01,
    bumperRepo: {} as CompatibleRepository<SqliteGroupBumperRepository>,
    callbacks: posterCallbacks,
    guard: () => {},
    paceWait: async () => {},
    execOp: async (_label, work) => work(),
    updateContext: () => {},
  });
  assert.equal(posterGroupRes.status, 'ready');
  assert.equal(posterMock.gotoCalls.length, 0);
  assert.match(posterMock.page.url(), /\/groups\/7788990011\//);

  // 4.2 Group Bumper: left-rail entry skips session.navigate, and missing left-rail falls back with ?sorting_setting=CHRONOLOGICAL
  const bumperWin = new Window({ url: 'https://www.facebook.com/' });
  bumperWin.document.body.innerHTML = `
    <div role="banner" style="opacity:1;display:block">
      <a href="/" aria-label="Home" style="opacity:1">Home</a>
    </div>
    <div role="navigation" id="left-nav" style="opacity:1;display:block">
      <a href="/groups/3344556677/" style="opacity:1">Bumper Target Group</a>
    </div>
  `;
  (
    bumperWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
  (
    bumperWin.document.querySelector('[role="banner"] a') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(8, 200, 60, 40);
  (bumperWin.document.querySelector('#left-nav') as unknown as HTMLElement).getBoundingClientRect =
    () => mockRect(56, 0, 260, 600);
  (
    bumperWin.document.querySelector('#left-nav a') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(100, 16, 200, 36);

  const bumperNavCalls: string[] = [];
  const bumperMock = createDomMockPage(bumperWin, {
    onClickSelector: (sel) => {
      if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
      const href = bumperWin.document
        .querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`)
        ?.getAttribute('href');
      if (href) bumperMock.setUrl(new URL(href, 'https://www.facebook.com').href);
    },
  });
  const bumperOrigEval = bumperMock.page.evaluate.bind(bumperMock.page);
  const bumperPageWrapped: Page = {
    ...bumperMock.page,
    evaluate: (async (fn: unknown, arg?: unknown) => {
      const fnStr = typeof fn === 'function' ? fn.toString() : '';
      if (fnStr.includes('projectGroupBumperEntry')) {
        return {
          url: bumperMock.page.url(),
          groupIds: ['3344556677'],
          groupTitle: 'Bumper Target Group',
          avatarUrl: null,
          pageAvatarUrl: null,
          ready: true,
          visible: true,
          restricted: false,
          loading: false,
          groupEntryCSS: null,
          groupJoinState: 'member',
          blockingDialog: false,
          posts: [],
        };
      }
      return bumperOrigEval(fn as (a: unknown) => unknown, arg);
    }) as Page['evaluate'],
  };
  const makeBumperSession = (p: Page): BumperSessionRuntime =>
    ({
      runId: uid(),
      accountId: '100088990011',
      getPage: () => p,
      guard: () => {},
      clearNavigationChain: () => {},
      getNavigationChain: () => [],
      setOperationContext: () => {},
      getOperationContext: () => ({ groupId: '3344556677', groupName: 'Bumper Target Group' }),
      updateAvatar: async () => {},
      updateMetadata: async () => {},
      navigate: async (u: string) => {
        bumperNavCalls.push(u);
        bumperMock.setUrl(u);
        return u;
      },
      op: (async <T>(
        _label: string,
        work: () => Promise<T>,
        verify: (v: T) => Promise<boolean>,
      ) => {
        const v = await work();
        await verify(v);
        return v;
      }) as BumperSessionRuntime['op'],
    }) as unknown as BumperSessionRuntime;
  const bumperGroup: BumperTarget = {
    id: '3344556677',
    name: 'Bumper Target Group',
    avatarUrl: null,
    folderId: null,
    sortOrder: 0,
    totalBumpedCount: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  const groupCtx: BumperGroupFeedContext = {
    group: { ...bumperGroup },
    effectiveGroupId: '3344556677',
    effectiveSearchMode: 'time_sort',
    joinRestrictedFallback: false,
    unjoinableFallbackReason: '',
    isPageBumperMode: false,
    sourceMode: 'group',
    pages: [],
  };
  const bumperHelpers: BumperGroupSurfaceHelpers = {
    rejectBlockedGroup: () => {},
    dismissWelcomeDialogIfNeeded: async () => false,
    dismissPostJoinObstructionIfNeeded: async (s) => s,
    activateJoinRestrictedFallback: () => {},
    joinGroupIfNeeded: async () => false,
    waitForFeed: async () => ({
      url: bumperPageWrapped.url(),
      groupIds: ['3344556677'],
      avatarUrl: null,
      pageAvatarUrl: null,
      ready: true,
      visible: true,
      restricted: false,
      loading: false,
      groupEntryCSS: null,
      posts: [
        {
          postId: 'bp-1',
          postUrl: 'https://www.facebook.com/groups/3344556677/posts/101/',
          authorId: '100088990011',
          authorName: 'Author',
          authorAliases: [],
          authorAvatarUrl: null,
          pinned: false,
          ageHours: 1,
          timeText: '1h',
          feedbackId: null,
          liked: false,
          likeCSS: null,
          commentCSS: null,
          commentButtonCSS: null,
          hasVideo: false,
          comments: [],
        },
      ],
    }),
  };
  const bumperStats: BumperRunStats = {
    groupsEntered: 0,
    skippedGroups: 0,
    expectedGroupSkips: 0,
    lastGroupError: '',
    matchedAuthorPosts: 0,
    filteredByAgePosts: 0,
    skippedByQuotaPosts: 0,
    sessionBumped: 0,
    quotaReached: false,
    commentRestrictedInSession: false,
    consecutiveUnconfirmed: 0,
  };
  await enterBumperGroupSurface({
    paceScale: 0.01,
    callbacks: {
      status: () => {},
      cancelled: () => false,
      onBumped: () => {},
    } as unknown as Parameters<BumperRunner['run']>[4],
    session: makeBumperSession(bumperPageWrapped),
    groupCtx,
    helpers: bumperHelpers,
    stats: bumperStats,
  });
  assert.equal(
    bumperNavCalls.length,
    1,
    'time_sort should only navigate once for ?sorting_setting=CHRONOLOGICAL after SPA left-rail entry',
  );
  assert.match(bumperNavCalls[0] ?? '', /\?sorting_setting=CHRONOLOGICAL$/);

  // 4.3 Group Inviter: bounded SPA failure falls back cleanly to page.goto(directGroupUrl) without GROUP_INVITER_GROUP_CHANGED
  const inviterProfileId = uid();
  const inviterWin = new Window({ url: 'https://www.facebook.com/' });
  inviterWin.document.body.innerHTML = `
    <div role="banner" style="opacity:1;display:block">
      <a href="/" aria-label="Home" style="opacity:1">Home</a>
    </div>
    <div role="navigation" id="left-nav" style="opacity:1;display:block"></div>
  `;
  (
    inviterWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
  (
    inviterWin.document.querySelector('[role="banner"] a') as unknown as HTMLElement
  ).getBoundingClientRect = () => mockRect(8, 200, 60, 40);
  (inviterWin.document.querySelector('#left-nav') as unknown as HTMLElement).getBoundingClientRect =
    () => mockRect(56, 0, 260, 600);

  const inviterMock = createDomMockPage(inviterWin);
  const inviterOrigEval = inviterMock.page.evaluate.bind(inviterMock.page);
  const inviterPageWrapped: Page = {
    ...inviterMock.page,
    evaluate: (async (fn: unknown, arg?: unknown) => {
      const fnStr = typeof fn === 'function' ? fn.toString() : '';
      if (
        fnStr.includes('projectGroupInvitationEntry') ||
        fnStr.includes('__wbInvitationScriptUserV1')
      ) {
        return {
          url: inviterMock.page.url(),
          accountId: '100088990011',
          visible: true,
          ready: true,
          dialog: false,
          menu: false,
          dialogCount: 0,
          joined: true,
          items: [],
          timeOrigin: 1,
        };
      }
      if (fnStr.includes('coverSrc') && fnStr.includes('groupTitle')) {
        return { coverSrc: null, groupTitle: 'Group 8877665544' };
      }
      return inviterOrigEval(fn as (a: unknown) => unknown, arg);
    }) as Page['evaluate'],
  };
  const peer = { profileId: inviterProfileId, epoch: 1, online: true, synced: true };
  const proof = {
    profileId: inviterProfileId,
    ownershipId: uid(),
    browserSessionEpoch: uid(),
    tabId: 1,
    targetId: 't1',
  };
  const inviterConn = {
    stopRequestId: uid(),
    taskRendering: true,
    browser: { contexts: () => [{ pages: () => [inviterPageWrapped] }] },
    context: async () => ({
      profileId: inviterProfileId,
      accountId: '100088990011',
      tabId: 1,
      browserSessionEpoch: proof.browserSessionEpoch,
      ownershipId: proof.ownershipId,
      leaseId: uid(),
    }),
    execute: async (
      _binding: unknown,
      work: () => Promise<unknown>,
      fence: () => Promise<void>,
    ) => {
      await fence();
      const value = await work();
      return { value };
    },
    reconcile: async () => {
      cancelAfterEnter = true;
    },
    revokeInput: () => {},
    close: async () => {},
  };
  const inviterKernel = {
    withSummary: async (
      _peer: unknown,
      fn: (summary: {
        inventory: () => { operations: unknown[]; tabs: unknown[]; workspaceMain: null };
      }) => Promise<unknown>,
    ) => fn({ inventory: () => ({ operations: [], tabs: [], workspaceMain: null }) }),
    inspectIdleFacebookPage: async () => ({
      actor: { accountId: '100088990011', name: 'Inviter', type: 'User' },
      proof,
    }),
    connectFacebook: async () => inviterConn,
    revealOwnedFacebookPage: async () => ({}),
    observeExternalPageAccount: async () => {},
  } as unknown as KernelBridge;

  // Let enter-group succeed via direct fallback, then cancel right after syncCanonicalGroupRedirect so test isolates enter-group cleanly
  let cancelAfterEnter = false;
  const inviterAdapter = new GroupInviterBrowserAdapter(
    {} as GroupInviterRepository,
    () => inviterKernel,
    () => ({ peers: new Map([[inviterProfileId, peer]]) }) as unknown as Core,
  );
  await inviterAdapter.inviteForGroup(
    inviterProfileId,
    {
      groupId: '8877665544',
      groupName: '8877665544',
      avatarUrl: null,
      folderId: null,
      sortOrder: 0,
      totalInvitedCount: 0,
      createdAt: 1,
      updatedAt: 1,
    },
    1,
    {
      isCancelled: () => cancelAfterEnter,
      setProfileStatus: () => {},
      addSessionInvited: () => {},
    },
  );
  assert.deepEqual(inviterMock.gotoCalls, ['https://www.facebook.com/groups/8877665544/']);
});

// ============================================================================
// 5. BlueStacks FB Lite Parity
// ============================================================================

test('W9-BlueStacks-Parity: navigateInFbLite, returnToFbLiteHome, groups step (feed + my_groups + discover question-skip), read-only comments & personal-only story share cap=2', async () => {
  const xmlDoc = (inner: string) =>
    parseLiteXml(
      `<hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,0][900,1600]">${inner}</node></hierarchy>`,
      900,
      1600,
    );
  const HOME_TABS =
    '<node index="0" text="首页" content-desc="Home" clickable="true" class="X.0hp" bounds="[0,97][150,169]"/>' +
    '<node index="1" text="好友" content-desc="Friends" clickable="true" class="X.0hp" bounds="[150,97][300,169]"/>' +
    '<node index="2" text="短视频" content-desc="Reels" clickable="true" class="X.0hp" bounds="[300,97][450,169]"/>' +
    '<node index="3" text="通知" content-desc="Notifications" clickable="true" class="X.0hp" bounds="[450,97][600,169]"/>' +
    '<node index="4" text="菜单" content-desc="Menu" clickable="true" class="X.0hp" bounds="[750,97][900,169]"/>';

  const makePng = (
    draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void,
  ): Buffer => {
    const c = createCanvas(900, 1600);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 900, 1600);
    draw?.(ctx);
    return c.toBuffer('image/png');
  };

  const makeInst = (identityType: 'personal' | 'page'): BluestacksInstance => ({
    id: deterministicBluestacksId(`Pie64_W9_${identityType}`),
    instanceKey: `Pie64_W9_${identityType}`,
    displayName: `bs-${identityType}`,
    alias: null,
    folderId: null,
    sortOrder: 0,
    adbPort: 5565,
    serial: '127.0.0.1:5565',
    fbWidth: 900,
    fbHeight: 1600,
    online: true,
    fbLiteInstalled: true,
    accountState: 'logged-in',
    accountId: '1000555666',
    accountName: identityType === 'page' ? 'Brand Page' : 'Personal Lite',
    numericAccountId: '1000555666',
    identityType,
    managedIdentities: [],
    avatarUrl: null,
    lastStatus: null,
    updatedAt: Date.now(),
    fbLiteVersion: '488.0.0.10.107',
  });

  // 5.1 navigateInFbLite (Menu shortcut -> Groups) & returnToFbLiteHome
  let navScreen: 'home' | 'menu' | 'groups' | 'detail' = 'home';
  const navTaps: Array<{ x: number; y: number }> = [];
  const navDevices = {
    ensureReadyAndLoggedIn: async () => makeInst('personal'),
    screencap: async () => makePng(),
    dumpXml: async () => {
      if (navScreen === 'home') return xmlDoc(HOME_TABS);
      if (navScreen === 'menu') {
        return xmlDoc(
          '<node index="0" text="小组" content-desc="Groups" clickable="true" class="X.0hp" bounds="[40,360][420,520]"/>',
        );
      }
      if (navScreen === 'groups') {
        return xmlDoc(
          HOME_TABS +
            '<node index="10" text="为你推荐" content-desc="For you" clickable="true" class="X.0hp" bounds="[30,220][220,280]"/>' +
            '<node index="11" text="你的小组" content-desc="Your groups" clickable="true" class="X.0hp" bounds="[240,220][440,280]"/>',
        );
      }
      return xmlDoc(
        '<node index="0" content-desc="返回" clickable="true" class="X.0hp" bounds="[12,48][88,108]"/>',
      );
    },
    openDeepLink: async () => {},
    tap900: async (_s: string, x: number, y: number) => {
      navTaps.push({ x, y });
      if (navScreen === 'home' && x >= 750 && y <= 170) navScreen = 'menu';
      else if (navScreen === 'menu' && y >= 360 && y <= 520) navScreen = 'groups';
      else if (navScreen === 'detail' && x <= 100 && y <= 130) navScreen = 'groups';
      else if (navScreen === 'groups' && x <= 150 && y <= 170) navScreen = 'home';
    },
    swipe900: async () => {},
    keyevent: async () => {},
    pasteIntoFocused: async () => {},
    detectAbnormalScreen: async () => null,
    cleanupPushedMedia: async () => {},
  } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0];

  const navOcr: OcrRecognizer = {
    recognizeBounds: async (_png, bounds) => {
      if (navScreen === 'menu' && bounds.y1 >= 300) return '小组';
      if (navScreen === 'groups') return '你的小组 为你推荐';
      return '';
    },
    close: async () => {},
  };
  const navOps = createScreenOps(
    navDevices,
    navOcr,
    makeInst('personal'),
    AbortSignal.timeout(10_000),
  );
  const navRes = await navigateInFbLite(navOps, 'groups', { waitMs: 50 });
  assert.equal(navRes.via, 'tab');
  assert.ok(
    navTaps.some((t) => t.x >= 750 && t.y <= 170),
    'Must tap Menu tab first',
  );
  assert.ok(
    navTaps.some((t) => t.y >= 360 && t.y <= 520),
    'Must tap Groups shortcut tile',
  );
  navScreen = 'detail';
  const backHomeOk = await returnToFbLiteHome(navOps, 50);
  assert.equal(backHomeOk, true);
  assert.equal(navScreen, 'home');

  // 5.2 Groups step on Page identity -> skipped cleanly
  const pageRunner = new BluestacksActiveRunner(
    {
      ...navDevices,
      ensureReadyAndLoggedIn: async () => makeInst('page'),
    } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0],
    navOcr,
  );
  const pageGroupsOutcome = await pageRunner.run(
    makeInst('page').id,
    [{ type: 'groups', durationMinutes: 1, maxLikes: 0 }],
    AbortSignal.timeout(10_000),
    { status: () => {}, action: () => {} },
  );
  assert.equal(pageGroupsOutcome.skippedSteps, 1);

  // 5.3 Personal groups step (feed + read-only comments + personal story share + my_groups + discover with question skip & confirmed join)
  let gScreen:
    | 'home'
    | 'menu'
    | 'groups_feed'
    | 'comments_sheet'
    | 'share_sheet'
    | 'story_preview'
    | 'my_groups'
    | 'inside_group'
    | 'discover'
    | 'join_questions' = 'home';
  let commentInputTaps = 0;
  let questionInputTaps = 0;
  let createGroupTaps = 0;
  let enteredRealGroup = false;
  let ocrJoinFailAttempts = 0;
  let discardDismissed = false;
  let joinedSecondGroup = false;
  const actionsRecorded: string[] = [];
  const deltas: Array<{ storySharesDelta?: number; groupJoinsDelta?: number }> = [];

  const ACTION_BAR =
    '<node index="20" text="赞" content-desc="赞" clickable="true" long-clickable="true" class="X.0hp" bounds="[0,1200][300,1270]"/>' +
    '<node index="21" text="评论" content-desc="评论" clickable="true" class="X.0hp" bounds="[300,1200][600,1270]"/>' +
    '<node index="22" text="分享" content-desc="分享" clickable="true" class="X.0hp" bounds="[600,1200][900,1270]"/>';
  const GROUPS_TABS =
    '<node index="10" text="动态" content-desc="For you" clickable="true" class="X.0hp" bounds="[20,180][210,250]"/>' +
    '<node index="11" text="你的小组" content-desc="Your groups" clickable="true" class="X.0hp" bounds="[220,180][450,250]"/>' +
    '<node index="12" text="发现" content-desc="Discover" clickable="true" class="X.0hp" bounds="[460,180][660,250]"/>';

  const origRand = Math.random;
  Math.random = () => 0.05; // Deterministically trigger comments & story share
  try {
    const groupsDevices = {
      ensureReadyAndLoggedIn: async () => makeInst('personal'),
      screencap: async () =>
        gScreen === 'comments_sheet' || gScreen === 'share_sheet'
          ? makePng((c) => {
              c.fillStyle = '#0f172a';
              c.fillRect(0, 0, 900, 650);
            })
          : makePng(),
      dumpXml: async () => {
        if (gScreen === 'home') return xmlDoc(HOME_TABS);
        if (gScreen === 'menu') {
          return xmlDoc(
            '<node index="0" text="小组" content-desc="Groups" clickable="true" class="X.0hp" bounds="[40,360][420,520]"/>',
          );
        }
        if (gScreen === 'groups_feed') {
          return xmlDoc(HOME_TABS + GROUPS_TABS + ACTION_BAR);
        }
        if (gScreen === 'comments_sheet') {
          return xmlDoc(
            '<node index="0" class="com.facebook.lite.TextInputView" text="写评论" clickable="true" bounds="[40,1480][760,1560]"/>',
          );
        }
        if (gScreen === 'share_sheet') {
          return xmlDoc(
            '<node index="0" text="分享到你的快拍" content-desc="分享到你的快拍" clickable="true" class="X.0hp" bounds="[60,760][820,860]"/>',
          );
        }
        if (gScreen === 'story_preview') {
          return xmlDoc(
            '<node index="0" text="立即分享" content-desc="Share now" clickable="true" class="X.0hp" bounds="[560,1440][860,1540]"/>',
          );
        }
        if (gScreen === 'my_groups') {
          return xmlDoc(
            HOME_TABS +
              GROUPS_TABS +
              '<node index="19" text="+创建小组" clickable="true" class="X.0hp" bounds="[40,260][860,318]"/>' +
              '<node index="20" text="我的露营小组" clickable="true" class="X.0hp" bounds="[40,340][860,440]"/>',
          );
        }
        if (gScreen === 'inside_group') {
          return xmlDoc(
            '<node index="0" content-desc="返回" clickable="true" class="X.0hp" bounds="[12,48][88,108]"/>',
          );
        }
        if (gScreen === 'discover') {
          return xmlDoc(
            HOME_TABS +
              GROUPS_TABS +
              '<node index="29" text="" content-desc="" clickable="true" class="X.0hp" bounds="[620,300][850,360]"/>' +
              '<node index="30" text="加入小组" content-desc="" clickable="true" class="X.0hp" bounds="[620,420][850,490]"/>' +
              `<node index="31" text="${joinedSecondGroup ? '已申请' : '加入小组'}" content-desc="" clickable="true" class="X.0hp" bounds="[620,760][850,830]"/>`,
          );
        }
        // join_questions
        return xmlDoc(
          '<node index="0" class="com.facebook.lite.TextInputView" text="回答问题" clickable="true" bounds="[60,500][840,620]"/>' +
            '<node index="1" text="放弃" clickable="true" class="X.0hp" bounds="[500,900][760,980]"/>',
        );
      },
      openDeepLink: async (_s: string, url: string) => {
        if (url.includes('/groups/joins')) gScreen = 'my_groups';
        else if (url.includes('/groups/discover')) gScreen = 'discover';
        else if (url.includes('/groups/')) gScreen = 'groups_feed';
      },
      tap900: async (_s: string, x: number, y: number) => {
        if (gScreen === 'home' && x >= 750 && y <= 170) {
          gScreen = 'menu';
          return;
        }
        if (gScreen === 'menu' && y >= 360 && y <= 520) {
          gScreen = 'groups_feed';
          return;
        }
        if (gScreen === 'groups_feed') {
          if (y >= 180 && y <= 250 && x >= 220 && x <= 450) {
            gScreen = 'my_groups';
            return;
          }
          if (y >= 180 && y <= 250 && x >= 460 && x <= 660) {
            gScreen = 'discover';
            return;
          }
          if (y >= 1200 && y <= 1270 && x >= 300 && x < 600) {
            gScreen = 'comments_sheet';
            return;
          }
          if (y >= 1200 && y <= 1270 && x >= 600) {
            gScreen = 'share_sheet';
            return;
          }
        } else if (gScreen === 'comments_sheet' && y >= 1450) {
          commentInputTaps++;
        } else if (gScreen === 'share_sheet' && y >= 740 && y <= 880) {
          gScreen = 'story_preview';
        } else if (gScreen === 'story_preview' && y >= 1420) {
          gScreen = 'groups_feed';
        } else if (gScreen === 'my_groups') {
          if (y >= 180 && y <= 250 && x >= 460 && x <= 660) gScreen = 'discover';
          else if (y >= 260 && y <= 318) createGroupTaps++;
          else if (y >= 340 && y <= 440) {
            enteredRealGroup = true;
            gScreen = 'inside_group';
          }
        } else if (gScreen === 'inside_group' && x <= 100 && y <= 130) {
          gScreen = 'my_groups';
        } else if (gScreen === 'discover') {
          if (y >= 300 && y <= 360) {
            ocrJoinFailAttempts++;
          } else if (y >= 420 && y <= 490) {
            gScreen = 'join_questions';
          } else if (y >= 760 && y <= 830) {
            joinedSecondGroup = true;
          }
        } else if (gScreen === 'join_questions') {
          if (y >= 480 && y <= 640) questionInputTaps++;
          if (y >= 880 && y <= 1000) {
            discardDismissed = true;
            gScreen = 'discover';
          }
        }
      },
      swipe900: async () => {},
      keyevent: async (_s: string, code: number) => {
        if (code === 4) {
          if (
            gScreen === 'comments_sheet' ||
            gScreen === 'share_sheet' ||
            gScreen === 'story_preview'
          ) {
            gScreen = 'groups_feed';
          } else if (gScreen === 'inside_group') {
            gScreen = 'my_groups';
          } else if (gScreen === 'join_questions') {
            gScreen = 'discover';
          }
        }
      },
      pasteIntoFocused: async () => {},
      detectAbnormalScreen: async () => null,
      cleanupPushedMedia: async () => {},
    } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0];

    const groupsOcr: OcrRecognizer = {
      recognizeBounds: async (_png, bounds) => {
        if (gScreen === 'groups_feed') return '你的小组 发现 小组';
        if (gScreen === 'story_preview') return '';
        if (gScreen === 'join_questions') return '回答入群问题';
        if (gScreen === 'discover' && bounds.y1 >= 750)
          return joinedSecondGroup ? '已申请' : '加入小组';
        if (gScreen === 'discover' && bounds.y1 <= 370) return '加人';
        if (gScreen === 'discover') return '加入小组';
        return '';
      },
      close: async () => {},
    };

    const groupsRunner = new BluestacksActiveRunner(groupsDevices, groupsOcr);
    const groupsOutcome = await groupsRunner.run(
      makeInst('personal').id,
      [
        {
          type: 'groups',
          durationMinutes: 0.8,
          groupBrowseMode: 'mixed',
          visitMyGroupsCount: 1,
          maxJoins: 2,
          maxLikes: 1,
          likeProbability: 100,
          humanization: 'standard',
          browseComments: true,
          shareToStoryEnabled: true,
          shareToStoryProbability: 100,
        },
      ],
      AbortSignal.timeout(75_000),
      {
        status: () => {},
        action: (kind) => actionsRecorded.push(kind ?? 'action'),
        onProgressDelta: (d) => deltas.push(d),
        checkRiskLimit: async () => ({ allowed: true, reason: null }),
      },
    );

    assert.equal(groupsOutcome.skippedSteps, 0);
    assert.equal(createGroupTaps, 0, 'my_groups must skip +创建小组/+Create rows');
    assert.equal(enteredRealGroup, true, 'my_groups must enter real joined group');
    assert.ok(ocrJoinFailAttempts >= 1, 'Discover must try OCR 加人 candidate first');
    assert.equal(commentInputTaps, 0, 'Read-only comment browsing must never tap comment input');
    assert.equal(questionInputTaps, 0, 'Membership questions must never be typed/submitted');
    assert.ok((groupsOutcome.storyShares ?? 0) >= 1, 'Personal groups feed should share to story');
    assert.equal(
      groupsOutcome.groupJoins,
      1,
      'Should retry past unconfirmed/question groups and confirm join',
    );
    assert.ok(actionsRecorded.includes('story-share'));
    assert.ok(actionsRecorded.includes('group-join'));
    assert.ok(deltas.some((d) => (d.groupJoinsDelta ?? 0) === 1));
    void discardDismissed;

    // 5.4 BlueStacks personal-only story share via "More options.", miss overlay dismissal & daily cap = 2
    let storyCount = 0;
    let feedStage: 'feed' | 'share_sheet' | 'share_more_sheet' | 'story_preview' = 'feed';
    const capDevices = {
      ...groupsDevices,
      dumpXml: async () => {
        if (feedStage === 'feed') return xmlDoc(HOME_TABS + ACTION_BAR);
        if (feedStage === 'share_sheet') {
          return xmlDoc(
            '<node index="0" text="More options." content-desc="More options." clickable="true" class="X.0hp" bounds="[60,960][820,1040]"/>',
          );
        }
        if (feedStage === 'share_more_sheet') {
          return xmlDoc(
            '<node index="0" text="Share to your story" content-desc="Share to your story" clickable="true" class="X.0hp" bounds="[60,760][820,860]"/>',
          );
        }
        return xmlDoc(
          '<node index="0" text="立即分享" content-desc="Share now" clickable="true" class="X.0hp" bounds="[560,1440][860,1540]"/>',
        );
      },
      screencap: async () =>
        feedStage === 'share_sheet' || feedStage === 'share_more_sheet'
          ? makePng((c) => {
              c.fillStyle = '#0f172a';
              c.fillRect(0, 0, 900, 650);
            })
          : makePng(),
      tap900: async (_s: string, x: number, y: number) => {
        if (feedStage === 'feed' && y >= 1200 && y <= 1280 && x >= 600) feedStage = 'share_sheet';
        else if (feedStage === 'share_sheet' && y >= 940 && y <= 1060)
          feedStage = 'share_more_sheet';
        else if (feedStage === 'share_more_sheet' && y >= 740 && y <= 880)
          feedStage = 'story_preview';
        else if (feedStage === 'story_preview' && y >= 1420) feedStage = 'feed';
      },
      keyevent: async (_s: string, code: number) => {
        if (code === 4) feedStage = 'feed';
      },
    } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0];

    const capOcr: OcrRecognizer = {
      recognizeBounds: async () => '',
      close: async () => {},
    };

    // Page identity on feed -> 0 story shares
    const bsPageRunner = new BluestacksActiveRunner(
      {
        ...capDevices,
        ensureReadyAndLoggedIn: async () => makeInst('page'),
      } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0],
      capOcr,
    );
    const pageFeedOutcome = await bsPageRunner.run(
      makeInst('page').id,
      [
        {
          type: 'feed',
          durationMinutes: 0.1,
          maxLikes: 0,
          humanization: 'off',
          browseComments: false,
          shareToStoryEnabled: true,
          shareToStoryProbability: 100,
        },
      ],
      AbortSignal.timeout(25_000),
      { status: () => {}, action: () => {} },
    );
    assert.equal(pageFeedOutcome.storyShares, 0);

    // Personal identity with daily risk cap = 2 stops 3rd share
    const bsPersonalRunner = new BluestacksActiveRunner(capDevices, capOcr);
    const capOutcome = await bsPersonalRunner.run(
      makeInst('personal').id,
      [
        {
          type: 'feed',
          durationMinutes: 0.35,
          maxLikes: 0,
          humanization: 'off',
          browseComments: false,
          shareToStoryEnabled: true,
          shareToStoryProbability: 100,
        },
      ],
      AbortSignal.timeout(35_000),
      {
        status: () => {},
        action: (kind) => {
          if (kind === 'story-share') storyCount++;
        },
        checkRiskLimit: async (kind) =>
          kind === 'story-share' && storyCount >= 2
            ? { allowed: false, reason: '今日分享快拍已达上限 2' }
            : { allowed: true, reason: null },
      },
    );
    assert.equal(capOutcome.storyShares, 2);
  } finally {
    Math.random = origRand;
  }
});
