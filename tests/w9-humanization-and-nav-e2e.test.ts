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
import { observeFacebookComposerSurface } from '../src/domain/facebook-composer-analysis.js';
import { emptyProgress, validateProgress } from '../src/domain/tasks.js';
import { readBrowsePageSafely } from '../src/infrastructure/active-account-runtime/browse-dom-helpers.js';
import { executeBrowseStep } from '../src/infrastructure/active-account-runtime/browse-step-executor.js';
import {
  createSessionNavContext,
  navigateViaFacebookUI,
  performNaturalSearch,
  probeFacebookNavCapabilities,
} from '../src/infrastructure/active-account-runtime/facebook-spa-navigator.js';
import {
  browseCommentsReadOnly,
  humanSmoothScroll,
  scrollActiveMainFallback,
  selectVisibleActiveMain,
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
import { readFacebookComposerAudience } from '../src/infrastructure/facebook-composer-audience.js';
import { executeDirectPostStep } from '../src/infrastructure/facebook-direct-publisher.js';
import { readFacebookReviewContent } from '../src/infrastructure/facebook-review-reader.js';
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
import { KernelRpcSession } from '../src/infrastructure/kernel-bridge/kernel-rpc-session.js';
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
import { devDiag, type DevDiagEntry } from '../src/shared/dev-diagnostics.js';
import {
  FACEBOOK_GROUP_JOIN_CSS,
  FACEBOOK_MICRO_COMMENT_BTN_CSS,
  FACEBOOK_MICRO_PHOTO_CSS,
  FACEBOOK_MICRO_SEE_MORE_CSS,
  FACEBOOK_MICRO_SHARE_BTN_CSS,
  FACEBOOK_SPA_NAV_ATTR,
} from '../src/shared/facebook-browse-route.js';
import { type BumperTarget } from '../src/shared/group-bumper.js';
import { FACEBOOK_COMPOSER_SCOPE } from '../src/shared/facebook-ui.js';
import type { Plan, StepInstance } from '../src/shared/task-contracts.js';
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
    'HTMLInputElement',
    'HTMLVideoElement',
    'Node',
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
  typedTexts: string[];
  clickedSelectors: string[];
  setUrl: (nextUrl: string) => void;
  emitRequest: (req: Request) => void;
  emitResponse: (res: Response) => void;
}

function createDomMockPage(
  win: Window,
  opts: {
    initialUrl?: string;
    onBeforeClickSelector?: (selector: string) => void;
    onClickSelector?: (selector: string, el: Element | null) => void;
    onGoto?: (url: string) => void;
    onGoBack?: () => void;
    onPress?: (key: string) => void;
    onType?: (text: string) => void;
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
  const typedTexts: string[] = [];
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
        opts.onBeforeClickSelector?.(selector);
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
      opts.onGoBack?.();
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
      type: async (text: string) => {
        typedTexts.push(text);
        opts.onType?.(text);
      },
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
    typedTexts,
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

    // 1.4 dailyMaxStoryShares default = 5 in evaluateDailyRiskQuota + computeTotalDailyActions
    assert.equal(DEFAULT_DAILY_RISK_LIMIT_SETTINGS.dailyMaxStoryShares, 5);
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
    assert.equal(allow1.effectiveLimits.dailyMaxStoryShares, 5);

    const blockAtCap = evaluateDailyRiskQuota(
      legacySettingsInput,
      {},
      'p1',
      {
        groupBumpsToday: 0,
        pageBumpsToday: 0,
        postsToday: 0,
        invitesToday: 0,
        activeLikesToday: 0,
        activeActionsToday: 5,
        storySharesToday: 5,
      },
      'story-share',
    );
    assert.equal(blockAtCap.allowed, false);
    assert.match(blockAtCap.reason ?? '', /分享快拍/);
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
      storySharesDelta: 4,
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
    assert.equal(statsSummary.totals.storyShares, 7);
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
    store.activityStats.saveBrowserRiskLimits({
      ...store.activityStats.getBrowserRiskLimits(),
      dailyMaxStoryShares: 2,
    });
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

// ============================================================================
// 6. D1-D7 Runtime Regressions (Marketplace exit, Reels/Friends/Search SPA,
//    Groups discover/joins & prob=0 story share, Active main fallback scroll,
//    and Browse Stagnation Guard)
// ============================================================================

test('W9-D1-D7-Regressions: Marketplace item exit, Reels->Friends menu & narrow main nav, 0x0 banner search, Groups discover/joins & prob=0 story guard, visible main scroll & stagnation recovery', async () => {
  const execOp = async <T>(_label: string, work: () => Promise<T>) => work();
  const ac = new AbortController();
  const makeMockPlan = (profileId: string): Plan =>
    ({
      id: uid(),
      profileId,
      accountId: '100088990011',
      status: 'RUNNING',
      steps: [],
    }) as unknown as Plan;

  const makeMockBrowseStore = (onProgress?: (p: { effectiveMilliseconds: number }) => void) =>
    ({
      tasks: {
        updateStepProgress: async (
          _planId: string,
          _stepId: string,
          progress: { effectiveMilliseconds: number },
        ) => {
          onProgress?.(progress);
        },
        hasAccountLiked: async () => false,
        recordAccountLike: async () => {},
      },
    }) as unknown as WorkspaceStorePort;

  const attachBrowseEval = (
    mock: MockPageControls,
    getSnapshot: () => Record<string, unknown>,
  ): void => {
    const baseEval = mock.page.evaluate.bind(mock.page) as unknown as (
      fn: unknown,
      arg?: unknown,
    ) => Promise<unknown>;
    mock.page.evaluate = (async <R, Arg>(fn: (arg: Arg) => R, arg?: Arg) => {
      if (
        (fn as unknown) === projectFacebookBrowsePage ||
        (typeof fn === 'function' && fn.name === 'projectBrowsePage')
      ) {
        return getSnapshot() as unknown as R;
      }
      return (await baseEval(fn, arg)) as R;
    }) as Page['evaluate'];
  };

  // --------------------------------------------------------------------------
  // 6.1 D1: /marketplace/item/<id>/ is NOT matched as 'marketplace' already_there,
  //     same-URL 'back' emits 0 SPA_NAV_UI_CLICKED, and exitMarketplaceItem
  //     cascades safeCloseTopDialog -> back -> 'marketplace' -> baseUrl cleanly.
  // --------------------------------------------------------------------------
  {
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      const itemUrl = 'https://www.facebook.com/marketplace/item/1668351198291241/';
      const d1Win = new Window({ url: itemUrl });
      d1Win.document.body.innerHTML = `
        <div role="banner" style="opacity:1;display:block">
          <a id="mk-banner" href="/marketplace/" aria-label="Marketplace" style="opacity:1">Marketplace</a>
        </div>
      `;
      (
        d1Win.document.querySelector('[role="banner"]') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
      (d1Win.document.querySelector('#mk-banner') as unknown as HTMLElement).getBoundingClientRect =
        () => mockRect(8, 320, 90, 40);

      const d1Mock = createDomMockPage(d1Win, {
        initialUrl: itemUrl,
        onClickSelector: (sel) => {
          if (sel === `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) {
            const target = d1Win.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
            const href = target?.getAttribute('href');
            if (href) d1Mock.setUrl(new URL(href, 'https://www.facebook.com').href);
          }
        },
      });

      // 6.1a: same-URL back emits ZERO SPA_NAV_UI_CLICKED
      const noopBackRes = await navigateViaFacebookUI(
        execOp,
        d1Mock.page,
        () => {},
        ac.signal,
        { kind: 'back' },
        { profileId: 'p-d1', planId: 'pl-d1', stepId: 'st-d1' },
      );
      assert.equal(noopBackRes.status, 'navigated');
      assert.equal(noopBackRes.method, 'back');
      assert.equal(noopBackRes.url, itemUrl);
      assert.equal(d1Mock.goBackCalls, 1);
      assert.equal(
        diagEntries.filter((e) => e.event === 'SPA_NAV_UI_CLICKED').length,
        0,
        'Same-URL goBack must emit zero SPA_NAV_UI_CLICKED events',
      );

      // 6.1b: /marketplace/item/<id>/ must NOT match 'marketplace' as already_there
      const mkExitRes = await navigateViaFacebookUI(
        execOp,
        d1Mock.page,
        () => {},
        ac.signal,
        'marketplace',
        { timeoutMs: 800, profileId: 'p-d1', planId: 'pl-d1', stepId: 'st-d1' },
      );
      assert.equal(mkExitRes.status, 'navigated');
      assert.notEqual(
        mkExitRes.method,
        'already_there',
        '/marketplace/item/<id>/ must not short-circuit as already_there',
      );
      assert.equal(mkExitRes.method, 'banner');
      assert.equal(mkExitRes.url, 'https://www.facebook.com/marketplace/');
      assert.equal(d1Mock.gotoCalls.length, 0);
    } finally {
      devDiag.setSink(null);
    }
  }

  // 6.1c: executeBrowseStep exitMarketplaceItem Tier 1 (safeCloseTopDialog) and Tier 2->3->4 cascade
  {
    const realDateNow = Date.now;
    let fakeOffsetMs = 0;
    Date.now = () => realDateNow() + fakeOffsetMs;
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      // Sub-case A: safeCloseTopDialog exits /marketplace/item/... without goBack or goto
      const itemUrl = 'https://www.facebook.com/marketplace/item/1668351198291241/';
      let dlgClosedByBtn = false;
      const dlgWin = new Window({ url: 'https://www.facebook.com/marketplace/' });
      dlgWin.document.body.innerHTML = `
        <div role="banner" style="opacity:1;display:block">
          <a id="mk-b" href="/marketplace/" style="opacity:1">Marketplace</a>
        </div>
        <div role="main" style="opacity:1;display:block">
          <a id="mk-item-link" href="/marketplace/item/1668351198291241/" style="opacity:1">Item</a>
        </div>
      `;
      (
        dlgWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
      (dlgWin.document.querySelector('#mk-b') as unknown as HTMLElement).getBoundingClientRect =
        () => mockRect(8, 300, 90, 40);
      (
        dlgWin.document.querySelector('[role="main"]') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(60, 0, 900, 600);
      (
        dlgWin.document.querySelector('#mk-item-link') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(120, 40, 200, 120);

      const dlgMock = createDomMockPage(dlgWin, {
        initialUrl: 'https://www.facebook.com/marketplace/',
        onClickSelector: (sel) => {
          if (sel.includes('/marketplace/item/1668351198291241/')) {
            dlgMock.setUrl(itemUrl);
            const dlg = dlgWin.document.createElement('div');
            dlg.id = 'mk-item-dlg';
            dlg.setAttribute('role', 'dialog');
            dlg.setAttribute('aria-modal', 'true');
            dlg.setAttribute('style', 'opacity:1;display:block');
            dlg.innerHTML =
              '<div id="mk-close" role="button" aria-label="Close" style="opacity:1">Close</div>';
            (dlg as unknown as HTMLElement).getBoundingClientRect = () =>
              mockRect(40, 80, 1000, 640);
            const closeBtn = dlg.querySelector('#mk-close') as unknown as HTMLElement;
            closeBtn.getBoundingClientRect = () => mockRect(50, 1020, 36, 36);
            closeBtn.addEventListener('click', () => {
              dlgClosedByBtn = true;
              dlg.remove();
              dlgMock.setUrl('https://www.facebook.com/marketplace/');
            });
            dlgWin.document.body.appendChild(dlg);
          }
        },
      });
      attachBrowseEval(dlgMock, () => {
        fakeOffsetMs += 2_000;
        const cur = dlgMock.page.url();
        const isItem = cur.includes('/marketplace/item/');
        return {
          url: cur,
          timeOrigin: 100,
          ready: true,
          visible: true,
          blocked: false,
          scrollY: 0,
          scrollMaxY: 1200,
          viewportHeight: 720,
          contentKey: isItem ? 'mk-item-1' : 'mk-list-1',
          recommendedDwellMs: 1400,
          marketplaceItems: isItem ? [] : [itemUrl],
          marketplaceCategories: [],
          likeTarget: null,
          microTargets: {
            seeMoreCSS: null,
            photoCSS: null,
            commentBtnCSS: null,
            shareBtnCSS: null,
            storyItemCount: 0,
          },
          video: null,
        };
      });

      const profId = uid();
      const mkLease = makeMockLease(dlgMock.page, profId);
      const mkCtx = createSessionNavContext();
      mkCtx.capabilities = {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: false,
        hasSearchBox: false,
        hasMenuButton: false,
        hasNotificationsButton: false,
        ownProfileHref: null,
      };
      const mkStep: StepInstance = {
        id: uid(),
        round: 1,
        position: 0,
        status: 'RUNNING',
        spec: { id: uid(), type: 'marketplace', keyword: '', durationMinutes: 0.25 },
        progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
      } as unknown as StepInstance;

      const origRand = Math.random;
      Math.random = () => 0.99;
      try {
        const resA = await executeBrowseStep(
          makeMockBrowseStore(),
          makeMockPlan(profId),
          mkStep,
          mkLease,
          mkCtx,
        );
        assert.equal(resA.kind, 'COMPLETED');
      } finally {
        Math.random = origRand;
      }
      assert.equal(
        dlgClosedByBtn,
        true,
        'safeCloseTopDialog must close the item dialog to exit /marketplace/item/',
      );
      assert.equal(
        dlgMock.goBackCalls,
        0,
        'safeCloseTopDialog exit must not fall through to goBack',
      );
      assert.equal(dlgMock.gotoCalls.length, 0);

      // Sub-case B: safeCloseTopDialog & goBack keep URL on item -> zero same-URL back SPA_NAV_UI_CLICKED -> falls through to 'marketplace' -> baseUrl
      diagEntries.length = 0;
      const casWin = new Window({ url: 'https://www.facebook.com/marketplace/' });
      casWin.document.body.innerHTML = `
        <div role="main" style="opacity:1;display:block">
          <a id="cas-item-link" href="/marketplace/item/1668351198291241/" style="opacity:1">Item</a>
        </div>
      `;
      (
        casWin.document.querySelector('[role="main"]') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(60, 0, 900, 600);
      (
        casWin.document.querySelector('#cas-item-link') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(120, 40, 200, 120);

      const casMock = createDomMockPage(casWin, {
        initialUrl: 'https://www.facebook.com/marketplace/',
        onClickSelector: (sel) => {
          if (sel.includes('/marketplace/item/1668351198291241/')) {
            casMock.setUrl(itemUrl);
          }
        },
        // onGoBack intentionally leaves URL unchanged on itemUrl
      });
      attachBrowseEval(casMock, () => {
        fakeOffsetMs += 2_000;
        const cur = casMock.page.url();
        const isItem = cur.includes('/marketplace/item/');
        return {
          url: cur,
          timeOrigin: 100,
          ready: true,
          visible: true,
          blocked: false,
          scrollY: 0,
          scrollMaxY: 1200,
          viewportHeight: 720,
          contentKey: isItem ? 'cas-item-1' : 'cas-list-1',
          recommendedDwellMs: 1400,
          marketplaceItems: isItem ? [] : [itemUrl],
          marketplaceCategories: [],
          likeTarget: null,
          microTargets: {
            seeMoreCSS: null,
            photoCSS: null,
            commentBtnCSS: null,
            shareBtnCSS: null,
            storyItemCount: 0,
          },
          video: null,
        };
      });

      const casLease = makeMockLease(casMock.page, profId);
      const origRand2 = Math.random;
      Math.random = () => 0.99;
      try {
        const resB = await executeBrowseStep(
          makeMockBrowseStore(),
          makeMockPlan(profId),
          mkStep,
          casLease,
          mkCtx,
        );
        assert.equal(resB.kind, 'COMPLETED');
      } finally {
        Math.random = origRand2;
      }
      assert.ok(casMock.goBackCalls >= 1, 'exitMarketplaceItem must try goBack after dialog close');
      assert.equal(
        diagEntries.filter((e) => e.event === 'SPA_NAV_UI_CLICKED' && e.actionKind === 'back')
          .length,
        0,
        'Same-URL goBack in exitMarketplaceItem must emit zero back SPA_NAV_UI_CLICKED events',
      );
      assert.ok(
        casMock.gotoCalls.includes('https://www.facebook.com/marketplace/'),
        'Cascade must reach marketplace/baseUrl exit when dialog close & back do not leave item',
      );
    } finally {
      Date.now = realDateNow;
      devDiag.setSink(null);
    }
  }

  // --------------------------------------------------------------------------
  // 6.2 D2: Menu popover menuKind='friends' from /reel/123 -> /friends/ ->
  //     /friends/requests/; narrow-viewport main link resolution; performNaturalSearch
  //     with 0x0 [role="banner"] wrapper first.
  // --------------------------------------------------------------------------
  {
    // 6.2a: /reel/123 -> Menu popover ('friends') -> /friends/ -> trySubTab('friends_requests')
    const reelMenuWin = new Window({ url: 'https://www.facebook.com/reel/123' });
    reelMenuWin.document.body.innerHTML = `
      <div role="banner" style="opacity:1;display:block">
        <div id="reel-menu-btn" role="button" aria-label="Menu" style="opacity:1">Menu</div>
      </div>
    `;
    (
      reelMenuWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
    (
      reelMenuWin.document.querySelector('#reel-menu-btn') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(8, 1180, 40, 40);

    const reelMenuMock = createDomMockPage(reelMenuWin, {
      initialUrl: 'https://www.facebook.com/reel/123',
      onClickSelector: (sel) => {
        if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
        const target = reelMenuWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
        if (!target) return;
        if (target.id === 'reel-menu-btn') {
          const dlg = reelMenuWin.document.createElement('div');
          dlg.id = 'menu-popover-dlg';
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('style', 'opacity:1;display:block');
          dlg.innerHTML = '<a id="popover-friends" href="/friends/" style="opacity:1">Friends</a>';
          (dlg as unknown as HTMLElement).getBoundingClientRect = () => mockRect(56, 900, 320, 400);
          (dlg.querySelector('#popover-friends') as unknown as HTMLElement).getBoundingClientRect =
            () => mockRect(120, 920, 220, 36);
          reelMenuWin.document.body.appendChild(dlg);
          return;
        }
        const href = target.getAttribute('href');
        if (href === '/friends/') {
          reelMenuMock.setUrl('https://www.facebook.com/friends/');
          reelMenuWin.document.querySelector('#menu-popover-dlg')?.remove();
          const mainEl = reelMenuWin.document.createElement('div');
          mainEl.setAttribute('role', 'main');
          mainEl.setAttribute('style', 'opacity:1;display:block');
          mainEl.innerHTML =
            '<a id="main-fr-req" href="/friends/requests/" style="opacity:1">Friend Requests</a>';
          (mainEl as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(60, 0, 900, 620);
          (mainEl.querySelector('#main-fr-req') as unknown as HTMLElement).getBoundingClientRect =
            () => mockRect(120, 40, 220, 38);
          reelMenuWin.document.body.appendChild(mainEl);
          return;
        }
        if (href) {
          reelMenuMock.setUrl(new URL(href, 'https://www.facebook.com').href);
        }
      },
    });
    const reelFriendsRes = await navigateViaFacebookUI(
      execOp,
      reelMenuMock.page,
      () => {},
      ac.signal,
      'friends_requests',
      { timeoutMs: 900 },
    );
    assert.equal(reelFriendsRes.status, 'navigated');
    assert.equal(reelFriendsRes.method, 'menu_popover');
    assert.equal(reelFriendsRes.url, 'https://www.facebook.com/friends/requests/');
    assert.equal(reelMenuMock.gotoCalls.length, 0);

    // 6.2b: Narrow-viewport main link resolution finds friends_requests & friends_suggestions
    const narrowWin = new Window({ url: 'https://www.facebook.com/friends/' });
    narrowWin.document.body.innerHTML = `
      <div role="banner" style="opacity:1;display:block">
        <a id="nb-home" href="/" aria-label="Home" style="opacity:1">Home</a>
      </div>
      <div role="main" style="opacity:1;display:block">
        <a id="nb-req" href="/friends/requests/" style="opacity:1">Friend Requests</a>
        <a id="nb-sug" href="/friends/suggestions/" style="opacity:1">People You May Know</a>
      </div>
    `;
    (
      narrowWin.document.querySelector('[role="banner"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 900, 56);
    (narrowWin.document.querySelector('#nb-home') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(8, 20, 60, 36);
    (
      narrowWin.document.querySelector('[role="main"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(60, 0, 900, 620);
    (narrowWin.document.querySelector('#nb-req') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(100, 24, 240, 36);
    (narrowWin.document.querySelector('#nb-sug') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(150, 24, 240, 36);

    const narrowMock = createDomMockPage(narrowWin, {
      initialUrl: 'https://www.facebook.com/friends/',
      onClickSelector: (sel) => {
        if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
        const target = narrowWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
        const href = target?.getAttribute('href');
        if (href) narrowMock.setUrl(new URL(href, 'https://www.facebook.com').href);
      },
    });
    const narrowReqRes = await navigateViaFacebookUI(
      execOp,
      narrowMock.page,
      () => {},
      ac.signal,
      'friends_requests',
      { timeoutMs: 800 },
    );
    assert.equal(narrowReqRes.status, 'navigated');
    assert.equal(narrowReqRes.method, 'left_nav');
    assert.equal(narrowReqRes.url, 'https://www.facebook.com/friends/requests/');

    narrowMock.setUrl('https://www.facebook.com/friends/');
    const narrowSugRes = await navigateViaFacebookUI(
      execOp,
      narrowMock.page,
      () => {},
      ac.signal,
      'friends_suggestions',
      { timeoutMs: 800 },
    );
    assert.equal(narrowSugRes.status, 'navigated');
    assert.equal(narrowSugRes.method, 'left_nav');
    assert.equal(narrowSugRes.url, 'https://www.facebook.com/friends/suggestions/');
    assert.equal(narrowMock.gotoCalls.length, 0);

    // 6.2c: performNaturalSearch finds Search button even with 0x0 [role="banner"] wrapper first
    const searchWin = new Window({ url: 'https://www.facebook.com/' });
    searchWin.document.body.innerHTML = `
      <div id="zero-banner" role="banner" style="opacity:1;display:block"></div>
      <div id="real-banner" role="banner" style="opacity:1;display:block">
        <div id="search-btn" role="button" aria-label="Search Facebook" style="opacity:1"></div>
      </div>
    `;
    (
      searchWin.document.querySelector('#zero-banner') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 0, 0);
    (
      searchWin.document.querySelector('#real-banner') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
    (
      searchWin.document.querySelector('#search-btn') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(8, 120, 44, 40);

    const searchMock = createDomMockPage(searchWin, {
      initialUrl: 'https://www.facebook.com/',
      onClickSelector: (sel) => {
        if (sel !== `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) return;
        const target = searchWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
        if (target?.id === 'search-btn') {
          const inp = searchWin.document.createElement('input');
          inp.id = 'search-input';
          inp.type = 'search';
          inp.setAttribute('aria-label', 'Search Facebook');
          inp.setAttribute('style', 'opacity:1;display:block');
          (inp as unknown as HTMLElement).getBoundingClientRect = () => mockRect(8, 120, 240, 36);
          searchWin.document.querySelector('#real-banner')?.appendChild(inp);
        }
      },
      onPress: (key) => {
        if (key === 'Enter') {
          searchMock.setUrl('https://www.facebook.com/search/pages/?q=camping');
        }
      },
    });
    const searched = await performNaturalSearch(
      execOp,
      searchMock.page,
      () => {},
      ac.signal,
      'global',
      'camping',
    );
    assert.equal(searched, true);
    assert.equal(searchMock.typedTexts.join(''), 'camping');
    assert.equal(searchMock.page.url(), 'https://www.facebook.com/search/pages/?q=camping');
  }

  // --------------------------------------------------------------------------
  // 6.3 D3: groups step on /groups/discover and /groups/joins does NOT trigger
  //     trySharePostToStory / no_share_btn; trySharePostToStory with prob=0
  //     returns false silently BEFORE checking shareBtnCSS (0 no_share_btn logs).
  // --------------------------------------------------------------------------
  {
    const zeroProbWin = new Window({ url: 'https://www.facebook.com/' });
    const zeroProbMock = createDomMockPage(zeroProbWin);
    const zeroProbLease = makeMockLease(zeroProbMock.page);
    const directDiags: Array<{ event: string; reason?: string }> = [];
    const zeroProbStore = makeMockBrowseStore();
    const zeroProbRes = await trySharePostToStory({
      lease: zeroProbLease,
      page: {
        url: 'https://www.facebook.com/',
        timeOrigin: 100,
        ready: true,
        visible: true,
        blocked: false,
        scrollY: 0,
        scrollMaxY: 1200,
        viewportHeight: 720,
        contentKey: 'post-prob-0',
        likeTarget: {
          css: null,
          liked: false,
          likeCount: 12,
          sponsored: false,
          text: 'Hello',
        },
        microTargets: {
          seeMoreCSS: null,
          photoCSS: null,
          commentBtnCSS: null,
          shareBtnCSS: null,
          storyItemCount: 0,
        },
        video: null,
      },
      store: zeroProbStore,
      spec: {
        id: uid(),
        type: 'feed',
        durationMinutes: 2,
        maxLikes: 0,
        minLikeCount: 0,
        shareToStoryEnabled: true,
        shareToStoryProbability: 0,
      },
      sessionCtx: { isPageIdentity: false, sharedStoryContentIds: new Set<string>() },
      contentId: 'c-prob-0',
      checkRisk: async () => ({ allowed: true, reason: null }),
      diag: (event, extra) => {
        directDiags.push({ event, reason: extra?.reason });
      },
    });
    assert.equal(zeroProbRes, false);
    assert.equal(
      directDiags.filter((d) => d.event === 'BROWSE_STORY_SHARE_SKIP').length,
      0,
      'prob=0 must return false before checking shareBtnCSS (0 no_share_btn logs)',
    );

    // /groups/discover and /groups/joins in executeBrowseStep
    for (const routeCase of [
      {
        url: 'https://www.facebook.com/groups/discover/',
        groupBrowseMode: 'discover' as const,
      },
      {
        url: 'https://www.facebook.com/groups/joins/',
        groupBrowseMode: 'my_groups' as const,
      },
    ]) {
      const realDateNow = Date.now;
      let fakeOffsetMs = 0;
      Date.now = () => realDateNow() + fakeOffsetMs;
      const diagEntries: DevDiagEntry[] = [];
      devDiag.setSink((e) => diagEntries.push(e));
      const origRand = Math.random;
      Math.random = () => 0.01;
      try {
        const gWin = new Window({ url: routeCase.url });
        const gMock = createDomMockPage(gWin, { initialUrl: routeCase.url });
        attachBrowseEval(gMock, () => {
          fakeOffsetMs += 2_000;
          return {
            url: gMock.page.url(),
            timeOrigin: 100,
            ready: true,
            visible: true,
            blocked: false,
            scrollY: 0,
            scrollMaxY: 1200,
            viewportHeight: 720,
            contentKey: `groups-route-${routeCase.groupBrowseMode}`,
            recommendedDwellMs: 4000,
            likeTarget: null,
            microTargets: {
              seeMoreCSS: null,
              photoCSS: null,
              commentBtnCSS: null,
              shareBtnCSS: null,
              storyItemCount: 0,
            },
            video: null,
          };
        });
        const profId = uid();
        const gLease = makeMockLease(gMock.page, profId);
        const gCtx = createSessionNavContext();
        gCtx.capabilities = {
          onFacebook: true,
          isPageIdentity: false,
          hasTopHome: true,
          hasTopReels: true,
          hasTopMarketplace: true,
          hasTopGroups: true,
          hasSearchBox: false,
          hasMenuButton: false,
          hasNotificationsButton: false,
          ownProfileHref: null,
        };
        const gStep: StepInstance = {
          id: uid(),
          round: 1,
          position: 0,
          status: 'RUNNING',
          spec: {
            id: uid(),
            type: 'groups',
            durationMinutes: 0.08,
            groupBrowseMode: routeCase.groupBrowseMode,
            visitMyGroupsCount: 0,
            maxJoins: 0,
            maxLikes: 0,
            minLikeCount: 0,
            humanization: 'standard',
            browseComments: false,
            shareToStoryEnabled: true,
            shareToStoryProbability: 100,
          },
          progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
        } as unknown as StepInstance;

        const gRes = await executeBrowseStep(
          makeMockBrowseStore(),
          makeMockPlan(profId),
          gStep,
          gLease,
          gCtx,
        );
        assert.equal(gRes.kind, 'COMPLETED');
        assert.equal(
          diagEntries.filter((e) => e.event === 'BROWSE_STORY_SHARE_SKIP').length,
          0,
          `${routeCase.url} must never trigger trySharePostToStory / no_share_btn`,
        );
      } finally {
        Math.random = origRand;
        Date.now = realDateNow;
        devDiag.setSink(null);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 6.4 D5: selectVisibleActiveMain & scrollActiveMainFallback skip hidden /
  //     aria-hidden="true" keep-alive [role="main"] and scroll the visible main.
  // --------------------------------------------------------------------------
  {
    const buildMainDom = (win: Window) => {
      win.document.body.innerHTML = `
        <div aria-hidden="true" style="opacity:1;display:block">
          <div id="stale-aria-main" role="main" style="opacity:1;display:block">
            <div id="stale-aria-scroller" style="overflow-y:auto;display:block"></div>
          </div>
        </div>
        <div id="stale-hidden-main" role="main" hidden style="opacity:1;display:block">
          <div id="stale-hidden-scroller" style="overflow-y:auto;display:block"></div>
        </div>
        <div id="stale-none-main" role="main" style="display:none">
          <div id="stale-none-scroller" style="overflow-y:auto;display:block"></div>
        </div>
        <div id="active-main" role="main" style="opacity:1;display:block">
          <div id="active-scroller" style="overflow-y:auto;display:block"></div>
        </div>
      `;
      for (const mainId of [
        'stale-aria-main',
        'stale-hidden-main',
        'stale-none-main',
        'active-main',
      ]) {
        const el = win.document.getElementById(mainId) as unknown as HTMLElement;
        el.getBoundingClientRect = () => mockRect(60, 0, 960, 640);
      }
      for (const scrollerId of [
        'stale-aria-scroller',
        'stale-hidden-scroller',
        'stale-none-scroller',
        'active-scroller',
      ]) {
        const el = win.document.getElementById(scrollerId) as unknown as HTMLElement;
        Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2400 });
        Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 });
        Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: 0 });
      }
    };

    const pickWin = new Window({ url: 'https://www.facebook.com/' });
    buildMainDom(pickWin);
    const pickedId = withDomGlobals(pickWin, () => selectVisibleActiveMain()?.id ?? null);
    assert.equal(pickedId, 'active-main');

    const scrollDomWin = new Window({ url: 'https://www.facebook.com/' });
    buildMainDom(scrollDomWin);
    scrollDomWin.scrollBy = () => {};
    const scrollDomMock = createDomMockPage(scrollDomWin);
    await scrollDomMock.page.evaluate(scrollActiveMainFallback, 360);
    assert.equal(
      (scrollDomWin.document.getElementById('active-scroller') as unknown as HTMLElement).scrollTop,
      360,
    );
    assert.equal(
      (scrollDomWin.document.getElementById('stale-aria-scroller') as unknown as HTMLElement)
        .scrollTop,
      0,
    );
    assert.equal(
      (scrollDomWin.document.getElementById('stale-hidden-scroller') as unknown as HTMLElement)
        .scrollTop,
      0,
    );
    assert.equal(
      (scrollDomWin.document.getElementById('stale-none-scroller') as unknown as HTMLElement)
        .scrollTop,
      0,
    );
  }

  // --------------------------------------------------------------------------
  // 6.5 D6: Stagnation Guard (BROWSE_STAGNATION_RECOVERY) pauses effectiveMs
  //     accrual and runs recovery when URL + scrollY + contentKey stay frozen
  //     past 25s after dwell >= dwellTargetMs, then resumes once unfrozen.
  // --------------------------------------------------------------------------
  {
    const realDateNow = Date.now;
    let fakeOffsetMs = 0;
    Date.now = () => realDateNow() + fakeOffsetMs;
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      const stagWin = new Window({ url: 'https://www.facebook.com/' });
      const stagMock = createDomMockPage(stagWin, { initialUrl: 'https://www.facebook.com/' });
      let evalCalls = 0;
      let frozen = true;
      let scrollPhase = 0;
      const progressHistory: number[] = [];

      attachBrowseEval(stagMock, () => {
        evalCalls += 1;
        fakeOffsetMs += 7_000;
        // Freeze on iterations 1..6 (stagnation crosses 25s at iter 5, stays frozen on iter 6),
        // then unfreeze starting at iter 7 after recovery runs.
        if (evalCalls >= 7) {
          frozen = false;
          scrollPhase += 520;
        }
        return {
          url: 'https://www.facebook.com/',
          timeOrigin: 100,
          ready: true,
          visible: true,
          blocked: false,
          scrollY: frozen ? 0 : scrollPhase,
          scrollMaxY: 3000,
          viewportHeight: 720,
          contentKey: frozen ? 'frozen-post-1' : `unfrozen-post-${evalCalls}`,
          recommendedDwellMs: 4500,
          likeTarget: null,
          microTargets: {
            seeMoreCSS: null,
            photoCSS: null,
            commentBtnCSS: null,
            shareBtnCSS: null,
            storyItemCount: 0,
          },
          video: null,
        };
      });

      const profId = uid();
      const stagLease = makeMockLease(stagMock.page, profId);
      const stagCtx = createSessionNavContext();
      stagCtx.capabilities = {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: true,
        hasSearchBox: false,
        hasMenuButton: false,
        hasNotificationsButton: false,
        ownProfileHref: null,
      };
      const stagStep: StepInstance = {
        id: uid(),
        round: 1,
        position: 0,
        status: 'RUNNING',
        spec: {
          id: uid(),
          type: 'feed',
          durationMinutes: 0.35,
          maxLikes: 0,
          minLikeCount: 0,
          humanization: 'off',
        },
        progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
      } as unknown as StepInstance;

      const stagRes = await executeBrowseStep(
        makeMockBrowseStore((p) => progressHistory.push(p.effectiveMilliseconds)),
        makeMockPlan(profId),
        stagStep,
        stagLease,
        stagCtx,
      );
      assert.equal(stagRes.kind, 'COMPLETED');
      const recoveryLog = diagEntries.find((e) => e.event === 'BROWSE_STAGNATION_RECOVERY');
      assert.ok(recoveryLog, 'Must emit BROWSE_STAGNATION_RECOVERY when frozen >= 25s past dwell');
      assert.equal(recoveryLog.level, 'WARN');
      assert.equal(recoveryLog.data?.attempt, 1);
      assert.ok(
        stagMock.wheelDeltas.some((dy) => dy > 0),
        'Attempt 1 stagnation recovery on feed must run humanSmoothScroll',
      );
      // Before stagnation cleared, effectiveMs froze around 12_000 (4 capped 3_000ms steps + <50ms iter-1 jitter)
      // and did NOT advance during frozen iterations 5-6 before resuming to 21_000.
      const preResumeMax = Math.max(...progressHistory.filter((ms) => ms < 15_000));
      assert.ok(
        preResumeMax >= 12_000 && preResumeMax < 12_500,
        `effectiveMs accrual must pause around 12_000 while isStagnant is true (got ${preResumeMax})`,
      );
    } finally {
      Date.now = realDateNow;
      devDiag.setSink(null);
    }
  }

  // --------------------------------------------------------------------------
  // 6.6 Wave 1 Bug 1: /groups/discover unhandled post-join blocking dialog
  //     (dialogDismissCSS: null) is dismissed via safeCloseTopDialog instead of
  //     spinning 90s into FACEBOOK_BROWSE_BLOCKED_TIMEOUT; rules-only [role="radio"]
  //     dialog is detected by hasMembershipQuestionsDialog.
  // --------------------------------------------------------------------------
  {
    const rulesWin = new Window({ url: 'https://www.facebook.com/groups/discover/' });
    rulesWin.document.body.innerHTML = `
      <div id="active-main" role="main" style="opacity:1;display:block"></div>
      <div id="rules-dlg" role="dialog" aria-modal="true" style="opacity:1;display:block">
        <span>Group rules - Agree to the rules</span>
        <div role="radio" aria-checked="false" style="opacity:1;display:block">I agree</div>
      </div>
    `;
    (
      rulesWin.document.querySelector('#active-main') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(60, 0, 900, 620);
    (
      rulesWin.document.querySelector('#rules-dlg') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(100, 260, 500, 340);
    const rulesMock = createDomMockPage(rulesWin);
    const rulesSnap = await readFacebookBrowsePage(rulesMock.page, () => {});
    assert.equal(
      rulesSnap.hasMembershipQuestionsDialog,
      true,
      'Rules-only [role="radio"] dialog must match hasMembershipQuestionsDialog',
    );

    const realDateNow = Date.now;
    let fakeOffsetMs = 0;
    Date.now = () => realDateNow() + fakeOffsetMs;
    try {
      const blkWin = new Window({ url: 'https://www.facebook.com/groups/discover/' });
      let modalOpen = true;
      let notNowClicked = false;
      blkWin.document.body.innerHTML = `
        <div id="post-join-dlg" role="dialog" aria-modal="true" style="opacity:1;display:block">
          <div id="not-now-btn" role="button" aria-label="Not Now" style="opacity:1">Not Now</div>
        </div>
      `;
      (
        blkWin.document.querySelector('#post-join-dlg') as unknown as HTMLElement
      ).getBoundingClientRect = () => mockRect(80, 200, 480, 320);
      const notNowEl = blkWin.document.querySelector('#not-now-btn') as unknown as HTMLElement;
      notNowEl.getBoundingClientRect = () => mockRect(300, 320, 120, 36);
      notNowEl.addEventListener('click', () => {
        notNowClicked = true;
        modalOpen = false;
        blkWin.document.querySelector('#post-join-dlg')?.remove();
      });

      const blkMock = createDomMockPage(blkWin, {
        initialUrl: 'https://www.facebook.com/groups/discover/',
      });
      attachBrowseEval(blkMock, () => {
        fakeOffsetMs += 2_500;
        return {
          url: 'https://www.facebook.com/groups/discover/',
          timeOrigin: 100,
          ready: true,
          visible: true,
          blocked: modalOpen,
          dialogDismissCSS: null,
          scrollY: 0,
          scrollMaxY: 1200,
          viewportHeight: 720,
          contentKey: 'groups-discover-post-join',
          recommendedDwellMs: 4000,
          likeTarget: null,
          microTargets: {
            seeMoreCSS: null,
            photoCSS: null,
            commentBtnCSS: null,
            shareBtnCSS: null,
            storyItemCount: 0,
          },
          video: null,
        };
      });

      const profId = uid();
      const blkLease = makeMockLease(blkMock.page, profId);
      const blkCtx = createSessionNavContext();
      blkCtx.capabilities = {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: true,
        hasSearchBox: false,
        hasMenuButton: false,
        hasNotificationsButton: false,
        ownProfileHref: null,
      };
      const blkStep: StepInstance = {
        id: uid(),
        round: 1,
        position: 0,
        status: 'RUNNING',
        spec: {
          id: uid(),
          type: 'groups',
          durationMinutes: 0.08,
          groupBrowseMode: 'discover',
          visitMyGroupsCount: 0,
          maxJoins: 0,
          maxLikes: 0,
          minLikeCount: 0,
          humanization: 'off',
        },
        progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
      } as unknown as StepInstance;

      const blkRes = await executeBrowseStep(
        makeMockBrowseStore(),
        makeMockPlan(profId),
        blkStep,
        blkLease,
        blkCtx,
      );
      assert.equal(blkRes.kind, 'COMPLETED');
      assert.equal(notNowClicked, true, 'safeCloseTopDialog must dismiss unhandled Not Now dialog');
      assert.equal(modalOpen, false);
    } finally {
      Date.now = realDateNow;
    }
  }

  // --------------------------------------------------------------------------
  // 6.7 Wave 1 Bug 2: Marketplace /search/?query=car stagnation attempt>=2
  //     escapes to MARKETPLACE_HOME instead of looping already_there;
  //     scrollActiveMainFallback picks largest container (>=200x200) over
  //     small sidebar scroller.
  // --------------------------------------------------------------------------
  {
    // 6.7a: scrollActiveMainFallback prefers large >=200x200 container over tiny sidebar scroller
    const sizeWin = new Window({ url: 'https://www.facebook.com/marketplace/singapore/search/' });
    sizeWin.document.body.innerHTML = `
      <div id="mk-main" role="main" style="opacity:1;display:block">
        <div id="tiny-sidebar" style="overflow-y:auto;display:block"></div>
        <div id="large-feed" style="overflow-y:auto;display:block"></div>
      </div>
    `;
    (sizeWin.document.querySelector('#mk-main') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(60, 0, 1280, 660);
    const tinySidebar = sizeWin.document.querySelector('#tiny-sidebar') as unknown as HTMLElement;
    tinySidebar.getBoundingClientRect = () => mockRect(60, 0, 80, 180);
    Object.defineProperty(tinySidebar, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(tinySidebar, 'clientHeight', { configurable: true, value: 180 });
    Object.defineProperty(tinySidebar, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    const largeFeed = sizeWin.document.querySelector('#large-feed') as unknown as HTMLElement;
    largeFeed.getBoundingClientRect = () => mockRect(60, 280, 960, 620);
    Object.defineProperty(largeFeed, 'scrollHeight', { configurable: true, value: 3000 });
    Object.defineProperty(largeFeed, 'clientHeight', { configurable: true, value: 620 });
    Object.defineProperty(largeFeed, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    sizeWin.scrollBy = () => {};
    const sizeMock = createDomMockPage(sizeWin);
    await sizeMock.page.evaluate(scrollActiveMainFallback, 420);
    assert.equal(largeFeed.scrollTop, 420);
    assert.equal(tinySidebar.scrollTop, 0);

    // 6.7b: Stagnation attempt >= 2 on /marketplace/singapore/search/?query=car escapes to MARKETPLACE_HOME
    const realDateNow = Date.now;
    let fakeOffsetMs = 0;
    Date.now = () => realDateNow() + fakeOffsetMs;
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      const searchSubUrl = 'https://www.facebook.com/marketplace/singapore/search/?query=car';
      const mkStagWin = new Window({ url: searchSubUrl });
      const mkStagMock = createDomMockPage(mkStagWin, { initialUrl: searchSubUrl });
      attachBrowseEval(mkStagMock, () => {
        fakeOffsetMs += 7_000;
        const cur = mkStagMock.page.url();
        const isHome = /^https:\/\/www\.facebook\.com\/marketplace\/?$/i.test(cur);
        return {
          url: cur,
          timeOrigin: 100,
          ready: true,
          visible: true,
          blocked: false,
          scrollY: 0,
          scrollMaxY: 2000,
          viewportHeight: 720,
          contentKey: isHome ? 'mk-home-fresh' : 'mk-search-frozen',
          recommendedDwellMs: 4500,
          marketplaceItems: [],
          marketplaceCategories: [],
          likeTarget: null,
          microTargets: {
            seeMoreCSS: null,
            photoCSS: null,
            commentBtnCSS: null,
            shareBtnCSS: null,
            storyItemCount: 0,
          },
          video: null,
        };
      });

      const profId = uid();
      const mkStagLease = makeMockLease(mkStagMock.page, profId);
      const mkStagCtx = createSessionNavContext();
      mkStagCtx.capabilities = {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: true,
        hasSearchBox: false,
        hasMenuButton: false,
        hasNotificationsButton: false,
        ownProfileHref: null,
      };
      const mkStagStep: StepInstance = {
        id: uid(),
        round: 1,
        position: 0,
        status: 'RUNNING',
        spec: {
          id: uid(),
          type: 'marketplace',
          keyword: 'car',
          durationMinutes: 0.35,
        },
        progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
      } as unknown as StepInstance;

      const origRand = Math.random;
      Math.random = () => 0.99;
      try {
        const mkStagRes = await executeBrowseStep(
          makeMockBrowseStore(),
          makeMockPlan(profId),
          mkStagStep,
          mkStagLease,
          mkStagCtx,
        );
        assert.equal(mkStagRes.kind, 'COMPLETED');
      } finally {
        Math.random = origRand;
      }

      const attempts = diagEntries
        .filter((e) => e.event === 'BROWSE_STAGNATION_RECOVERY')
        .map((e) => e.data?.attempt);
      assert.ok(attempts.includes(1), 'Must emit attempt 1 stagnation recovery');
      assert.ok(attempts.includes(2), 'Must escalate to attempt 2 stagnation recovery');
      assert.ok(
        mkStagMock.gotoCalls.includes('https://www.facebook.com/marketplace/'),
        'Attempt 2 on stuck marketplace search subroute must escape to MARKETPLACE_HOME',
      );
      assert.equal(
        mkStagMock.page.url(),
        'https://www.facebook.com/marketplace/',
        'Step must end on MARKETPLACE_HOME rather than reloading ?query=car',
      );
    } finally {
      Date.now = realDateNow;
      devDiag.setSink(null);
    }
  }

  // --------------------------------------------------------------------------
  // 6.8 Wave 1 Bug 3: readFacebookBrowsePage extracts & validates up to 24
  //     marketplaceItems (>8) without FacebookBrowsePage Zod too_big failure.
  // --------------------------------------------------------------------------
  {
    const mkCapWin = new Window({
      url: 'https://www.facebook.com/marketplace/singapore/search/?query=car',
    });
    const itemLinks = Array.from({ length: 26 }, (_, idx) => {
      const itemId = `16683511982912${String(idx).padStart(2, '0')}`;
      return idx === 0
        ? `<a id="mk-0" href="/marketplace/item/${itemId}/" style="opacity:1;display:block"><img id="mk-0-img" src="https://scontent.xx.fbcdn.net/v/item0.jpg" style="opacity:1;display:block" /></a>`
        : `<a class="mk-norm" href="/marketplace/item/${itemId}/" style="opacity:1;display:block">Item ${idx}</a>`;
    }).join('');
    mkCapWin.document.body.innerHTML = `
      <div id="mk-cap-main" role="main" style="opacity:1;display:block">
        ${itemLinks}
      </div>
    `;
    (
      mkCapWin.document.querySelector('#mk-cap-main') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(60, 0, 960, 620);
    // Anchor #0 has 0x0 rect but visible <img> child; remaining anchors have non-zero rects.
    (mkCapWin.document.querySelector('#mk-0') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(0, 0, 0, 0);
    (mkCapWin.document.querySelector('#mk-0-img') as unknown as HTMLElement).getBoundingClientRect =
      () => mockRect(100, 40, 180, 180);
    Array.from(mkCapWin.document.querySelectorAll('.mk-norm')).forEach((el, idx) => {
      (el as unknown as HTMLElement).getBoundingClientRect = () =>
        mockRect(100 + (idx % 4) * 40, 240, 180, 32);
    });
    const mkCapMock = createDomMockPage(mkCapWin);
    const mkCapSnap = await readFacebookBrowsePage(mkCapMock.page, () => {});
    assert.equal(
      mkCapSnap.marketplaceItems?.length,
      24,
      'readFacebookBrowsePage must allow 24 marketplaceItems (>8) through Zod validation',
    );
    assert.equal(
      mkCapSnap.marketplaceItems?.[0],
      'https://www.facebook.com/marketplace/item/1668351198291200/',
    );
  }

  // --------------------------------------------------------------------------
  // 6.9 Wave 2 Bug 1: Nested profile.php composer dialogs resolve to 1 leaf
  //     dialog via FACEBOOK_COMPOSER_SCOPE, readFacebookComposerAudience handles
  //     English "Edit audience. Currently sharing with ..." & zh-CN
  //     "编辑隐私设置。分享对象：...", and readFacebookReviewContent reads nested
  //     "帖子设置" review dialog cleanly.
  // --------------------------------------------------------------------------
  {
    const profileUrl = 'https://www.facebook.com/profile.php?id=100088990011';
    const buildNestedComposerDom = (
      win: Window,
      opts: { ariaLabel: string; btnText: string; withReview?: boolean },
    ) => {
      win.document.body.innerHTML = `
        <div id="outer-dlg" role="dialog" style="opacity:1;display:block">
          <div id="leaf-dlg" role="dialog" style="opacity:1;display:block">
            <form>
              <div id="composer-edit" role="textbox" contenteditable="true" style="opacity:1;display:block">${opts.withReview ? 'Hello self post' : ''}</div>
              <div id="priv-btn" role="button" aria-label="${opts.ariaLabel}" style="opacity:1;display:block">${opts.btnText}</div>
            </form>
            ${
              opts.withReview
                ? `
              <div id="preview-wrap">
                <span dir="auto" style="opacity:1;display:block">帖子预览</span>
                <div id="preview-text" style="opacity:1;display:block">Hello self post</div>
              </div>
              <div id="review-dlg" role="dialog" aria-label="帖子设置" style="opacity:1;display:block">
                <h2 style="opacity:1;display:block">帖子设置</h2>
                <div id="review-submit" role="button" aria-label="发布" style="opacity:1;display:block">发布</div>
              </div>
            `
                : ''
            }
          </div>
        </div>
      `;
      for (const id of ['outer-dlg', 'leaf-dlg', 'composer-edit', 'priv-btn']) {
        const el = win.document.getElementById(id) as unknown as HTMLElement;
        el.getBoundingClientRect = () => mockRect(80, 120, 480, 320);
      }
      if (opts.withReview) {
        for (const id of ['preview-text', 'review-dlg', 'review-submit']) {
          const el = win.document.getElementById(id) as unknown as HTMLElement;
          el.getBoundingClientRect = () => mockRect(100, 140, 320, 44);
        }
        const h2 = win.document.querySelector('#review-dlg h2') as unknown as HTMLElement;
        h2.getBoundingClientRect = () => mockRect(105, 145, 120, 24);
        const lblSpan = win.document.querySelector(
          '#preview-wrap span[dir="auto"]',
        ) as unknown as HTMLElement;
        lblSpan.getBoundingClientRect = () => mockRect(95, 140, 100, 20);
        const editEl = win.document.getElementById('composer-edit') as unknown as HTMLElement;
        Object.defineProperty(editEl, 'innerText', {
          configurable: true,
          value: 'Hello self post',
        });
      }
    };

    const enAudWin = new Window({ url: profileUrl });
    buildNestedComposerDom(enAudWin, {
      ariaLabel: 'Edit audience. Currently sharing with Only me.',
      btnText: 'Only me',
    });
    const scopeMatches = withDomGlobals(
      enAudWin,
      () => enAudWin.document.querySelectorAll(FACEBOOK_COMPOSER_SCOPE).length,
    );
    assert.equal(
      scopeMatches,
      1,
      'FACEBOOK_COMPOSER_SCOPE must match only the 1 leaf composer dialog when nested',
    );

    const enAudWin2 = new Window({ url: profileUrl });
    buildNestedComposerDom(enAudWin2, {
      ariaLabel: 'Edit audience. Currently sharing with Only me.',
      btnText: 'Only me',
    });
    const enAudMock = createDomMockPage(enAudWin2, { initialUrl: profileUrl });
    const enAudReading = await readFacebookComposerAudience(enAudMock.page, () => {});
    assert.equal(enAudReading.phase, 'COMPOSER');
    assert.equal(enAudReading.audience, 'SELF');
    assert.equal(enAudReading.openEnabled, true);

    const zhPubWin = new Window({ url: profileUrl });
    buildNestedComposerDom(zhPubWin, {
      ariaLabel: '编辑隐私设置。分享对象：公开。',
      btnText: '公开',
    });
    const zhPubMock = createDomMockPage(zhPubWin, { initialUrl: profileUrl });
    const zhPubReading = await readFacebookComposerAudience(zhPubMock.page, () => {});
    assert.equal(zhPubReading.phase, 'COMPOSER');
    assert.equal(zhPubReading.audience, null);
    assert.equal(zhPubReading.openEnabled, true);

    const zhSelfWin = new Window({ url: profileUrl });
    buildNestedComposerDom(zhSelfWin, {
      ariaLabel: '编辑隐私设置。分享对象：仅限自己。',
      btnText: '仅限自己',
    });
    const zhSelfMock = createDomMockPage(zhSelfWin, { initialUrl: profileUrl });
    const zhSelfReading = await readFacebookComposerAudience(zhSelfMock.page, () => {});
    assert.equal(zhSelfReading.phase, 'COMPOSER');
    assert.equal(zhSelfReading.audience, 'SELF');
    assert.equal(zhSelfReading.openEnabled, true);

    const revWin = new Window({ url: profileUrl });
    buildNestedComposerDom(revWin, {
      ariaLabel: '编辑隐私设置。分享对象：仅限自己。',
      btnText: '仅限自己',
      withReview: true,
    });
    const revMock = createDomMockPage(revWin, { initialUrl: profileUrl });
    const revReading = await readFacebookReviewContent(revMock.page, () => {});
    assert.equal(revReading.found, true);
    assert.equal(revReading.composer?.text, 'Hello self post');
    assert.equal(revReading.composer?.submitEnabled, true);

    // Header-only [role="dialog"][aria-label="帖子设置"] (button:发帖 + 帖子分享对象 公开 in outer FACEBOOK_COMPOSER_SCOPE)
    const hdrWin = new Window({ url: profileUrl });
    hdrWin.document.body.innerHTML = `
      <div id="outer-dlg" role="dialog" style="opacity:1;display:block">
        <div id="leaf-dlg" role="dialog" style="opacity:1;display:block">
          <form>
            <div id="hdr-edit" role="textbox" contenteditable="true" style="opacity:1;display:block">Hello creator review</div>
          </form>
          <div id="hdr-preview-wrap">
            <span dir="auto" style="opacity:1;display:block">帖子预览</span>
            <div id="hdr-preview-text" style="opacity:1;display:block">Hello creator review</div>
          </div>
          <div id="hdr-review-dlg" role="dialog" aria-label="帖子设置" style="opacity:1;display:block">
            <h2 style="opacity:1;display:block">帖子设置</h2>
            <div id="hdr-back-btn" role="button" aria-label="返回" style="opacity:1;display:block">返回</div>
          </div>
          <div id="hdr-aud-btn" role="button" aria-label="帖子分享对象 公开" style="opacity:1;display:block">帖子分享对象 公开</div>
          <div id="hdr-submit" role="button" aria-label="发帖" style="opacity:1;display:block">发帖</div>
        </div>
      </div>
    `;
    for (const id of [
      'outer-dlg',
      'leaf-dlg',
      'hdr-edit',
      'hdr-preview-text',
      'hdr-review-dlg',
      'hdr-back-btn',
      'hdr-aud-btn',
      'hdr-submit',
    ]) {
      const el = hdrWin.document.getElementById(id) as unknown as HTMLElement;
      el.getBoundingClientRect = () => mockRect(90, 120, 420, 48);
    }
    (
      hdrWin.document.querySelector('#leaf-dlg form') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(90, 120, 420, 48);
    (
      hdrWin.document.querySelector('#hdr-review-dlg h2') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(95, 130, 120, 24);
    (
      hdrWin.document.querySelector('#hdr-preview-wrap span[dir="auto"]') as unknown as HTMLElement
    ).getBoundingClientRect = () => mockRect(95, 130, 100, 20);
    Object.defineProperty(
      hdrWin.document.getElementById('hdr-edit') as unknown as HTMLElement,
      'innerText',
      { configurable: true, value: 'Hello creator review' },
    );
    const hdrMock = createDomMockPage(hdrWin, { initialUrl: profileUrl });
    const hdrReview = await readFacebookReviewContent(hdrMock.page, () => {});
    assert.equal(hdrReview.found, true);
    assert.equal(hdrReview.composer?.text, 'Hello creator review');
    assert.equal(hdrReview.composer?.submitEnabled, true);

    const makeHdrProjection = (disabled: boolean) => ({
      url: profileUrl,
      timeOrigin: 100,
      ready: 'complete' as const,
      visibility: 'visible' as const,
      rows: [
        { key: 'loginForm', nodes: [] },
        {
          key: 'composerDialogs',
          nodes: [{ tag: 'div', role: 'dialog', visible: true, text: '', attributes: {} }],
        },
        {
          key: 'composerForms',
          nodes: [{ tag: 'form', role: null, visible: true, text: '', attributes: {} }],
        },
        {
          key: 'composerTextboxes',
          nodes: [{ tag: 'div', role: 'textbox', visible: true, text: '', attributes: {} }],
        },
        { key: 'composerAllFiles', nodes: [] },
        { key: 'composerMediaFiles', nodes: [] },
        {
          key: 'composerSubmits',
          nodes: [
            {
              tag: 'div',
              role: 'button',
              visible: true,
              text: '',
              attributes: { 'aria-label': '发帖' },
            },
          ],
        },
        { key: 'composerAdvances', nodes: [] },
        {
          key: 'composerDisabledActions',
          nodes: disabled
            ? [
                {
                  tag: 'div',
                  role: 'button',
                  visible: true,
                  text: '',
                  attributes: { 'aria-label': '发帖' },
                },
              ]
            : [],
        },
        {
          key: 'composerReviewDialogs',
          nodes: [
            {
              tag: 'div',
              role: 'dialog',
              visible: true,
              text: '',
              attributes: { 'aria-label': '帖子设置' },
            },
          ],
        },
        {
          key: 'composerReviewHeadings',
          nodes: [{ tag: 'h2', role: null, visible: true, text: '帖子设置', attributes: {} }],
        },
        { key: 'composerReviewSubmits', nodes: [] },
        { key: 'composerReviewDisabled', nodes: [] },
      ],
    });
    const hdrSurfaceEnabled = observeFacebookComposerSurface(makeHdrProjection(false), 'zh_CN');
    assert.equal(hdrSurfaceEnabled?.phase, 'review-before-submit');
    assert.equal(hdrSurfaceEnabled?.submit?.enabled, true);
    assert.equal(hdrSurfaceEnabled?.submit?.scope, FACEBOOK_COMPOSER_SCOPE);
    const hdrSurfaceDisabled = observeFacebookComposerSurface(makeHdrProjection(true), 'zh_CN');
    assert.equal(hdrSurfaceDisabled?.phase, 'review-before-submit');
    assert.equal(hdrSurfaceDisabled?.submit?.enabled, false);
  }

  // --------------------------------------------------------------------------
  // 6.10 Wave 2 Bug 2: readBrowsePageSafely & executeBrowseStep abort
  //      immediately on closed/fenced Target.*closed without spinning 90s in
  //      TRANSIENT_CONTEXT_LOST.
  // --------------------------------------------------------------------------
  {
    const closedWin = new Window({ url: 'https://www.facebook.com/' });
    const closedMock = createDomMockPage(closedWin);
    (closedMock.page as unknown as { isClosed: () => boolean }).isClosed = () => true;
    closedMock.page.evaluate = (async () => {
      throw Error('Target page, context or browser has been closed');
    }) as Page['evaluate'];
    const closedLease = makeMockLease(closedMock.page);

    await assert.rejects(
      () => readBrowsePageSafely(closedLease),
      /Target page, context or browser has been closed/,
      'readBrowsePageSafely must rethrow Target.*closed when page.isClosed() is true',
    );

    const fencedWin = new Window({ url: 'https://www.facebook.com/' });
    const fencedMock = createDomMockPage(fencedWin);
    (fencedMock.page as unknown as { isClosed: () => boolean }).isClosed = () => false;
    fencedMock.page.evaluate = (async () => {
      throw Error('Target page, context or browser has been closed');
    }) as Page['evaluate'];
    const fencedLease = makeMockLease(fencedMock.page);
    let evalCount = 0;
    let fencedAfterEval = false;
    fencedMock.page.evaluate = (async () => {
      evalCount += 1;
      fencedAfterEval = true;
      throw Error('Target page, context or browser has been closed');
    }) as Page['evaluate'];
    fencedLease.guard = () => {
      if (fencedAfterEval) throw Error('FACEBOOK_EXECUTION_CONTEXT_LOST');
    };
    await assert.rejects(
      () => readBrowsePageSafely(fencedLease),
      /FACEBOOK_EXECUTION_CONTEXT_LOST/,
      'readBrowsePageSafely must call lease.guard() in catch before returning null',
    );
    assert.equal(evalCount, 1);

    // executeBrowseStep aborts on first closed read with zero BROWSE_CONTEXT_RETRY spins
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      const stepWin = new Window({ url: 'https://www.facebook.com/' });
      const stepMock = createDomMockPage(stepWin);
      (stepMock.page as unknown as { isClosed: () => boolean }).isClosed = () => true;
      let stepEvalCount = 0;
      stepMock.page.evaluate = (async () => {
        stepEvalCount += 1;
        throw Error('Target page, context or browser has been closed');
      }) as Page['evaluate'];
      const profId = uid();
      const stepLease = makeMockLease(stepMock.page, profId);
      const stepCtx = createSessionNavContext();
      stepCtx.capabilities = {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: true,
        hasSearchBox: false,
        hasMenuButton: false,
        hasNotificationsButton: false,
        ownProfileHref: null,
      };
      const feedStep: StepInstance = {
        id: uid(),
        round: 1,
        position: 0,
        status: 'RUNNING',
        spec: {
          id: uid(),
          type: 'feed',
          durationMinutes: 0.2,
          maxLikes: 0,
          minLikeCount: 0,
          humanization: 'off',
        },
        progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
      } as unknown as StepInstance;

      await assert.rejects(
        () =>
          executeBrowseStep(
            makeMockBrowseStore(),
            makeMockPlan(profId),
            feedStep,
            stepLease,
            stepCtx,
          ),
        /Target page, context or browser has been closed/,
      );
      assert.equal(stepEvalCount, 1);
      assert.equal(
        diagEntries.filter((e) => e.event === 'BROWSE_CONTEXT_RETRY').length,
        0,
        'Closed page must abort immediately without TRANSIENT_CONTEXT_LOST retries',
      );
    } finally {
      devDiag.setSink(null);
    }
  }

  // --------------------------------------------------------------------------
  // 6.11 Wave 2b: KernelRpcSession.record('rpc-error:KERNEL_INITIAL_DOCUMENT_PENDING')
  //      logs WARN (not ERROR), while genuine rpc-error logs ERROR.
  // --------------------------------------------------------------------------
  {
    const diagEntries: DevDiagEntry[] = [];
    devDiag.setSink((e) => diagEntries.push(e));
    try {
      const rpcPeer = {
        profileId: uid(),
        epoch: uid(),
        online: true,
        synced: true,
      } as unknown as Peer;
      let seq = 0;
      const rpcSession = new KernelRpcSession(rpcPeer, 'active-runtime', () => ++seq);
      rpcSession.record('rpc-error:KERNEL_INITIAL_DOCUMENT_PENDING');
      rpcSession.record('rpc-error:UNEXPECTED_KERNEL_FAILURE');

      const pendingEntry = diagEntries.find(
        (e) =>
          e.event === 'KERNEL_SESSION_TRACE' &&
          e.reason === 'rpc-error:KERNEL_INITIAL_DOCUMENT_PENDING',
      );
      const failureEntry = diagEntries.find(
        (e) =>
          e.event === 'KERNEL_SESSION_TRACE' && e.reason === 'rpc-error:UNEXPECTED_KERNEL_FAILURE',
      );
      assert.equal(
        pendingEntry?.level,
        'WARN',
        'KERNEL_INITIAL_DOCUMENT_PENDING must log at WARN level, not ERROR',
      );
      assert.equal(failureEntry?.level, 'ERROR');
    } finally {
      devDiag.setSink(null);
    }
  }

  // --------------------------------------------------------------------------
  // 6.12 Wave 2b: profile.php innermost opener click timeout falls back cleanly
  //      to open-composer-dom-fallback and then open-composer-home-fallback
  //      (instead of failing at locator.click: Timeout 10000ms exceeded).
  // --------------------------------------------------------------------------
  await withTempDir(async (dir) => {
    const profileUrl = 'https://www.facebook.com/profile.php?id=100088990011';
    const postWin = new Window({ url: profileUrl });
    let domFallbackTargetId: string | null = null;
    let homeFallbackOpenedComposer = false;

    postWin.document.body.innerHTML = `
      <div role="banner" style="opacity:1;display:block">
        <a id="post-home-link" href="/" aria-label="Home" style="opacity:1;display:block">Home</a>
      </div>
      <main id="post-main" style="opacity:1;display:block">
        <div id="outer-opener" role="button" style="opacity:1;display:block">
          <div id="inner-opener" role="button" style="opacity:1;display:block">What's on your mind?</div>
        </div>
      </main>
    `;
    const syncPostDom = () => {
      const banner = postWin.document.querySelector('[role="banner"]') as unknown as HTMLElement;
      if (banner) banner.getBoundingClientRect = () => mockRect(0, 0, 1280, 56);
      const homeLink = postWin.document.querySelector('#post-home-link') as unknown as HTMLElement;
      if (homeLink) homeLink.getBoundingClientRect = () => mockRect(8, 200, 60, 40);
      const main = postWin.document.querySelector('#post-main') as unknown as HTMLElement;
      if (main) main.getBoundingClientRect = () => mockRect(60, 0, 960, 620);
      const outer = postWin.document.querySelector('#outer-opener') as unknown as HTMLElement;
      if (outer) outer.getBoundingClientRect = () => mockRect(200, 100, 400, 60);
      const inner = postWin.document.querySelector('#inner-opener') as unknown as HTMLElement;
      if (inner) {
        inner.getBoundingClientRect = () => mockRect(206, 120, 340, 44);
        inner.addEventListener('click', () => {
          domFallbackTargetId = 'inner-opener';
        });
      }
      postWin.document.elementFromPoint = () => (inner ?? postWin.document.body) as never;
    };
    syncPostDom();

    const postMock = createDomMockPage(postWin, {
      initialUrl: profileUrl,
      onBeforeClickSelector: (sel) => {
        if (sel.includes('composer-opener')) {
          throw Error('locator.click: Timeout 10000ms exceeded');
        }
      },
      onClickSelector: (sel) => {
        if (sel === `[${FACEBOOK_SPA_NAV_ATTR}="1"]`) {
          const target = postWin.document.querySelector(`[${FACEBOOK_SPA_NAV_ATTR}="1"]`);
          if (target?.id === 'post-home-link') {
            postMock.setUrl('https://www.facebook.com/');
            const main = postWin.document.querySelector('#post-main');
            if (main) {
              main.innerHTML = `
                <div id="home-region" role="region" aria-label="Create a post" style="opacity:1;display:block">
                  <a id="home-tl" role="link" href="/profile.php?id=100088990011" aria-label="Actor's Timeline" style="opacity:1;display:block">Actor</a>
                  <div id="home-prompt" role="button" style="opacity:1;display:block">What's on your mind, Actor?</div>
                </div>
              `;
              (main.querySelector('#home-region') as unknown as HTMLElement).getBoundingClientRect =
                () => mockRect(80, 120, 500, 140);
              (main.querySelector('#home-tl') as unknown as HTMLElement).getBoundingClientRect =
                () => mockRect(90, 130, 44, 44);
              (main.querySelector('#home-prompt') as unknown as HTMLElement).getBoundingClientRect =
                () => mockRect(90, 184, 400, 44);
            }
          }
          return;
        }
        if (sel.includes('Create a post') && sel.includes('[role="button"]:not([aria-label])')) {
          homeFallbackOpenedComposer = true;
          const dlg = postWin.document.createElement('div');
          dlg.id = 'home-aud-menu';
          dlg.setAttribute('role', 'dialog');
          dlg.setAttribute('style', 'opacity:1;display:block');
          dlg.innerHTML = `
            <h2 style="opacity:1;display:block">Post audience</h2>
            <div id="aud-group" role="radiogroup" style="opacity:1;display:block">
              <label for="pub-radio" style="opacity:1;display:block">Public</label>
              <input id="pub-radio" type="radio" name="aud" checked />
            </div>
            <div role="button" aria-label="Done" style="opacity:1;display:block">Done</div>
          `;
          (dlg as unknown as HTMLElement).getBoundingClientRect = () =>
            mockRect(100, 260, 440, 320);
          for (const el of Array.from(
            dlg.querySelectorAll('h2, #aud-group, label, [role="button"]'),
          )) {
            (el as unknown as HTMLElement).getBoundingClientRect = () =>
              mockRect(120, 280, 220, 32);
          }
          postWin.document.body.appendChild(dlg);
        }
      },
    });

    const profId = uid();
    const execOpLabels: string[] = [];
    const postLease = makeMockLease(postMock.page, profId);
    postLease.execOp = async <T>(label: string, work: () => Promise<T>) => {
      execOpLabels.push(label);
      return work();
    };
    const postCtx = createSessionNavContext();
    postCtx.capabilities = {
      onFacebook: true,
      isPageIdentity: false,
      hasTopHome: true,
      hasTopReels: true,
      hasTopMarketplace: true,
      hasTopGroups: true,
      hasSearchBox: false,
      hasMenuButton: false,
      hasNotificationsButton: false,
      ownProfileHref: profileUrl,
    };

    const postPlan = makeMockPlan(profId);
    postPlan.combinationId = uid();
    const postStep: StepInstance = {
      id: uid(),
      round: 1,
      position: 0,
      status: 'RUNNING',
      spec: {
        id: uid(),
        type: 'post',
        resourceMode: 'table',
        destination: 'post',
        entryMode: 'profile',
        audience: 'self',
        count: 1,
        allowRepeat: true,
      },
      progress: { revision: 0, effectiveMilliseconds: 0, likes: 0, published: 0 },
    } as unknown as StepInstance;

    const postStore = {
      tasks: {
        resources: {
          snapshot: async () => ({
            binding: { resourceRevision: 1 },
            table: {
              rows: [
                {
                  id: uid(),
                  purpose: 'post',
                  text: 'Profile fallback regression test',
                  media: [],
                  background: 'plain',
                },
              ],
            },
          }),
        },
        isMaterialSourceUsed: async () => false,
        hasAccountPublishedFingerprint: async () => false,
        recordDirectPublication: async () => {},
      },
      resourceTables: { removePublishedRow: async () => {} },
      activityStats: {
        checkBrowserRiskLimit: async () => ({ allowed: true, reason: null }),
        recordDailyActivity: async () => {},
      },
      postBumpRecords: { insert: async () => {} },
    } as unknown as WorkspaceStorePort;

    await assert.rejects(
      () =>
        executeDirectPostStep({
          plan: postPlan,
          step: postStep,
          lease: postLease,
          store: postStore,
          dataDirectory: dir,
          uploadCacheRoot: dir,
          claimedSourceKeys: new Set<string>(),
          sessionCtx: postCtx,
        }),
      /POST_SELF_AUDIENCE_UNAVAILABLE/,
      'Should recover past profile opener timeout -> dom fallback -> home fallback and enforce POST_SELF_AUDIENCE_UNAVAILABLE',
    );
    assert.equal(
      domFallbackTargetId,
      'inner-opener',
      'findProfileTimelineComposerOpener must select innermost matching button for DOM fallback',
    );
    assert.ok(execOpLabels.includes('open-composer-dom-fallback'));
    assert.ok(execOpLabels.includes('open-composer-home-fallback'));
    assert.equal(homeFallbackOpenedComposer, true);
    assert.equal(postMock.page.url(), 'https://www.facebook.com/');
    assert.equal(postMock.gotoCalls.length, 0);
  });

  // --------------------------------------------------------------------------
  // 6.13 Wave 2b Creator Mode "帖子设置": hidden Step-1 editable (innerText=''
  //      with multi-block textContent) + wrapped preview header & following
  //      preview sibling matches readFacebookReviewContent, while mismatched
  //      preview still returns composer=null.
  // --------------------------------------------------------------------------
  {
    const profileUrl = 'https://www.facebook.com/profile.php?id=100088990011';
    const buildCreatorReviewDom = (previewBodyText: string) => {
      const win = new Window({ url: profileUrl });
      win.document.body.innerHTML = `
        <div id="cr-dlg" role="dialog" style="opacity:1;display:block">
          <form id="cr-form" style="opacity:1;display:block">
            <div id="cr-edit" role="textbox" contenteditable="true" style="opacity:1;display:block"><p>Warm starlight</p><p>over peaceful hills</p></div>
          </form>
          <div id="cr-review-hdr" role="dialog" aria-label="帖子设置" style="opacity:1;display:block">
            <h2 style="opacity:1;display:block">帖子设置</h2>
            <div id="cr-back" role="button" aria-label="返回" style="opacity:1;display:block">返回</div>
          </div>
          <div id="cr-section" style="opacity:1;display:block">
            <div id="cr-prev-hdr" style="opacity:1;display:block"><span id="cr-prev-lbl" style="opacity:1;display:block">帖子预览</span></div>
            <div id="cr-prev-body" style="opacity:1;display:block">${previewBodyText}</div>
            <div id="cr-aud-row" style="opacity:1;display:block">帖子分享对象 公开</div>
          </div>
          <div id="cr-submit" role="button" aria-label="发帖" style="opacity:1;display:block">发帖</div>
        </div>
      `;
      for (const el of Array.from(win.document.querySelectorAll('*'))) {
        (el as unknown as HTMLElement).getBoundingClientRect = () => mockRect(90, 120, 420, 48);
      }
      // Step-1 textbox is hidden/offscreen during "帖子设置", so innerText is "" while textContent holds paragraphs.
      Object.defineProperty(
        win.document.getElementById('cr-edit') as unknown as HTMLElement,
        'innerText',
        { configurable: true, value: '' },
      );
      return win;
    };

    const crWin = buildCreatorReviewDom('Warm starlight\nover peaceful hills');
    const crMock = createDomMockPage(crWin, { initialUrl: profileUrl });
    const crReading = await readFacebookReviewContent(crMock.page, () => {});
    assert.equal(crReading.found, true);
    assert.equal(crReading.composer?.text, 'Warm starlight\nover peaceful hills');
    assert.equal(crReading.composer?.submitEnabled, true);

    const mismatchWin = buildCreatorReviewDom('Different text');
    const mismatchMock = createDomMockPage(mismatchWin, { initialUrl: profileUrl });
    const mismatchReading = await readFacebookReviewContent(mismatchMock.page, () => {});
    assert.equal(mismatchReading.found, true);
    assert.equal(
      mismatchReading.composer,
      null,
      'Hidden Step-1 draft text alone must never authorize submit when preview does not match',
    );
  }
});
