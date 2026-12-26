import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Window } from 'happy-dom';
import type { Page } from 'playwright-core';
import type { Peer } from '../src/bridge/core.js';
import {
  GroupBumperService,
  type BumperRepository,
} from '../src/application/group-bumper-service.js';
import { PosterAccountRestrictedError } from '../src/application/group-poster-service.js';
import { handleFeatureModuleRoutes } from '../src/http/routes/feature-module-routes.js';
import { createBumperDomRuntime } from '../src/infrastructure/group-bumper-effects/bumper-surface-meta.js';
import { extractBumperPostControls } from '../src/infrastructure/group-bumper-effects/bumper-post-controls.js';
import { SqliteGroupBumperRepository } from '../src/infrastructure/group-bumper-store.js';
import { recheckPendingBumperOperation } from '../src/infrastructure/group-bumper/bumper-pending-recheck.js';
import { runBumperPostLike } from '../src/infrastructure/group-bumper/bumper-post-browse-like.js';
import { runBumperPostComment } from '../src/infrastructure/group-bumper/bumper-post-comment-share.js';
import { SqliteGroupPosterRepository } from '../src/infrastructure/group-poster-store.js';
import { waitMediaAndSubmitPost } from '../src/infrastructure/group-poster-runner/poster-publish.js';
import type { KernelBridge } from '../src/infrastructure/kernel-bridge.js';
import { createDomEvalRuntime } from '../src/infrastructure/shared-dom-eval-runtime.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
import type { Binding } from '../src/shared/task-execution.js';

function mkBinding(profileId: string, accountId = '100088'): Binding {
  return {
    operationId: randomUUID(),
    profileId,
    accountId,
    connectionEpoch: randomUUID(),
    leaseId: randomUUID(),
    generation: 1,
    jobId: randomUUID(),
    stepId: randomUUID(),
    actionDigest: createHash('sha256').update(randomUUID()).digest('hex'),
  };
}

function withFastClock<T>(advanceOnTick: () => number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  Date.now = () => realNow() + advanceOnTick();
  return fn().finally(() => {
    Date.now = realNow;
  });
}

function makeBasePost(overrides: Record<string, unknown> = {}) {
  return {
    postId: '77788899',
    postUrl: 'https://www.facebook.com/groups/111/posts/77788899/',
    feedbackId: 'feedback:77788899',
    authorId: '61501',
    authorAliases: [],
    liked: false,
    reactionState: 'none' as const,
    likeCSS: '[data-wb-bumper-like="77788899"]',
    commentButtonCSS: null,
    commentCSS: '[data-wb-bumper-comment="77788899"]',
    shareButtonCSS: null,
    videoCSS: null,
    postCSS: '[data-wb-post="77788899"]',
    hasVideo: false,
    timeText: '1m',
    ageHours: 0.02,
    comments: [],
    ...overrides,
  };
}

function makeBumperTargets() {
  return {
    group: {
      id: '111',
      name: 'Test Group',
      avatarUrl: null,
      folderId: null,
      sortOrder: 0,
      totalBumpedCount: 0,
      createdAt: 0,
      updatedAt: 0,
    },
    target: {
      id: '61501',
      name: 'Test Page',
      avatarUrl: null,
      folderId: null,
      sortOrder: 0,
      totalBumpedCount: 0,
      createdAt: 0,
      updatedAt: 0,
    },
  };
}

function makePostState(profileId: string, opts: { wantLike: boolean; commentText?: string }) {
  return {
    postId: '77788899',
    wantLike: opts.wantLike,
    wantShareToStory: false,
    chosen: opts.commentText
      ? { id: 'c-1', text: opts.commentText, usedCount: 0, createdAt: 1, scope: 'group' as const }
      : null,
    record: {
      id: randomUUID(),
      profileId,
      accountId: '100088',
      groupId: '111',
      groupName: 'Test Group',
      pageId: '61501',
      pageName: 'Test Page',
      postId: '77788899',
      postUrl: 'https://www.facebook.com/groups/111/posts/77788899/',
      liked: false,
      commentText: null,
      bumpedAt: Date.now(),
      sourceMode: 'group' as const,
    },
    credited: false,
    browseDone: true,
    likeProgress: opts.wantLike ? ('NOT_SENT' as const) : ('SKIPPED' as const),
    commentProgress: opts.commentText ? ('NOT_SENT' as const) : ('SKIPPED' as const),
    storyShareProgress: 'SKIPPED' as const,
  };
}

test('runBumperPostComment re-checks native.confirmed() after checkRestriction(true) and after checkPost()', async () => {
  for (const emitStage of ['during_restriction', 'during_readback'] as const) {
    const profileId = randomUUID();
    const commentText = 'Great post!';
    const reqListeners = new Set<(req: unknown) => void>();
    const respListeners = new Set<(resp: unknown) => void>();
    const submissionCalls = { mousePress: 0, enter: 0 };
    let pendingReq: unknown = null;
    let fakeClockOffset = 0;

    const emitCommentConfirmed = () => {
      if (!pendingReq) return;
      const req = pendingReq;
      pendingReq = null;
      for (const fn of respListeners) {
        fn({
          request: () => req,
          status: () => 200,
          text: async () =>
            JSON.stringify({
              data: {
                comment_create: {
                  feedback: { id: 'feedback:77788899' },
                  feedback_comment_edge: {
                    node: {
                      id: 'comment:555',
                      author: { id: '100088' },
                      body: { text: commentText },
                    },
                  },
                },
              },
            }),
        });
      }
    };

    let readSurfaceCalls = 0;
    const mockPage = {
      on: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'request') reqListeners.add(fn);
        if (ev === 'response') respListeners.add(fn);
      },
      off: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'request') reqListeners.delete(fn);
        if (ev === 'response') respListeners.delete(fn);
      },
      evaluate: async () => {
        readSurfaceCalls += 1;
        // First readGroupBumper is inside pollWithGuard tick 1; advance clock to exit poll + waitForEvidence quickly.
        if (readSurfaceCalls === 1) {
          fakeClockOffset += 15_000;
        } else if (readSurfaceCalls === 2 && emitStage === 'during_restriction') {
          emitCommentConfirmed();
        }
        return {
          url: 'https://www.facebook.com/groups/111/',
          accountId: '100088',
          visible: true,
          ready: true,
          restricted: false,
          blockingDialog: false,
          joinRestrictionDismissCSS: null,
          groupIds: ['111'],
          posts: [makeBasePost()],
        };
      },
      keyboard: {
        type: async () => {},
        insertText: async () => {},
        press: async () => {},
      },
      locator: () => ({
        first: () => ({
          innerText: async () => commentText,
          click: async () => {},
          press: async (key: string) => {
            if (key === 'Enter') {
              submissionCalls.enter += 1;
              const req = {
                method: () => 'POST',
                url: () => 'https://www.facebook.com/api/graphql/',
                postData: () =>
                  new URLSearchParams({
                    fb_api_req_friendly_name: 'CometUFICreateCommentMutation',
                    variables: JSON.stringify({
                      input: {
                        actor_id: '100088',
                        feedback_id: 'feedback:77788899',
                        message: { text: commentText },
                      },
                    }),
                  }).toString(),
              };
              pendingReq = req;
              for (const fn of reqListeners) fn(req);
            }
          },
          evaluate: async () => false,
          pressSequentially: async () => {},
        }),
      }),
    };

    const { group, target } = makeBumperTargets();
    const activePostState = makePostState(profileId, { wantLike: false, commentText });
    const stats = { consecutiveUnconfirmed: 2, commentRestrictedInSession: false };
    let persistedOutcome = '';
    let checkPostCalls = 0;

    await withFastClock(
      () => fakeClockOffset,
      async () => {
        await runBumperPostComment(
          {
            profileId,
            paceScale: 0,
            effectiveGroupId: '111',
            group,
            target,
            post: makeBasePost() as never,
            todayCount: 0,
            settings: BumperSettings.parse({ likeProbability: 100, commentProbability: 100 }),
            callbacks: { cancelled: () => false, status: () => {}, added: () => {} } as never,
            session: {
              accountId: '100088',
              getPage: () => mockPage as never,
              getConn: () => ({ submissionCalls }) as never,
              guard: () => {
                if (readSurfaceCalls >= 1) fakeClockOffset += 3_000;
              },
              paceWait: async () => {},
              op: async (
                label: string,
                work: () => Promise<unknown>,
                verify: (v: unknown) => Promise<boolean>,
                persist?: (
                  v: unknown,
                  b: Binding,
                  r: { id: string; outcome: 'VERIFIED'; evidenceDigest: string },
                ) => Promise<{ outcome: string } | undefined>,
              ) => {
                const v = await work();
                const verified = await verify(v);
                assert.equal(verified, true, `${label} verify should return true (${emitStage})`);
                if (persist) {
                  const res = await persist(v, mkBinding(profileId), {
                    id: randomUUID(),
                    outcome: 'VERIFIED',
                    evidenceDigest: 'd',
                  });
                  if (res) persistedOutcome = res.outcome;
                }
                return v;
              },
              assertIdentity: async () => {},
              resolveActionProgressOnOpExit: async () => 'VERIFIED',
              resetNoProgressRecoveries: () => {},
            } as never,
            groupHelpers: {
              dismissWelcomeDialogIfNeeded: async () => {},
              dismissPostJoinObstructionIfNeeded: async () => {},
            } as never,
            activePostState,
            stats: stats as never,
            checkPost: async () => {
              checkPostCalls += 1;
              if (emitStage === 'during_readback' && checkPostCalls >= 4) {
                emitCommentConfirmed();
              }
              return makeBasePost() as never;
            },
            persist: async (_v, _b, r) => r,
          },
          makeBasePost() as never,
          false,
        );
      },
    );

    assert.equal(activePostState.record.commentText, commentText);
    assert.equal(activePostState.commentProgress, 'VERIFIED');
    assert.equal(persistedOutcome, 'VERIFIED');
    assert.equal(stats.consecutiveUnconfirmed, 0);
  }
});

test('runBumperPostLike reads reaction state BEFORE hovering, accepts any active server reaction, and marks NOT_APPLIED when no GraphQL request was emitted', async () => {
  // 1. Pre-hover readReactionPost() ordering + fresh.state === 'none' with zero GraphQL request -> NOT_APPLIED
  {
    const profileId = randomUUID();
    const events: string[] = [];
    const reqListeners = new Set<(req: unknown) => void>();
    const submissionCalls = { mousePress: 0, enter: 0 };
    let fakeClockOffset = 0;
    let clickDispatched = false;
    let checkPostCall = 0;

    const mockPage = {
      on: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'request') reqListeners.add(fn);
      },
      off: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'request') reqListeners.delete(fn);
      },
      evaluate: async (fn: unknown) => {
        const s = String(fn);
        if (s.includes('projectBumperReactionRead')) {
          events.push('serverRead');
          if (events.filter((e) => e === 'serverRead').length >= 2) {
            return { state: 'none', feedbackId: 'feedback:77788899' };
          }
          return { state: 'none', feedbackId: 'feedback:77788899' };
        }
        if (s.includes('projectBumperReactionTarget')) {
          events.push('projectTarget');
          return '[data-wb-bumper-reaction="love"]';
        }
        return false;
      },
      locator: (sel: string) => ({
        first: () => ({
          hover: async () => {
            events.push(`hover:${sel}`);
          },
          click: async () => {
            events.push(`click:${sel}`);
            submissionCalls.mousePress += 1;
            // No GraphQL ReactMutation request emitted (simulates click on closed dock)
            clickDispatched = true;
          },
          evaluate: async () => false,
        }),
      }),
    };

    const { group, target } = makeBumperTargets();
    const activePostState = makePostState(profileId, { wantLike: true });
    const stats = { consecutiveUnconfirmed: 0 };
    let persistedOutcome = '';

    const res = await withFastClock(
      () => fakeClockOffset,
      async () =>
        runBumperPostLike({
          profileId,
          paceScale: 0,
          effectiveGroupId: '111',
          group,
          target,
          post: makeBasePost({ reactionState: 'unknown' }) as never,
          todayCount: 0,
          settings: BumperSettings.parse({ useLongPressReaction: true, reactionTypes: ['love'] }),
          callbacks: { cancelled: () => false, status: () => {}, added: () => {} } as never,
          session: {
            accountId: '100088',
            getPage: () => mockPage as never,
            getConn: () => ({ submissionCalls }) as never,
            guard: () => {
              if (clickDispatched) fakeClockOffset += 15_000;
            },
            paceWait: async () => {},
            op: async (
              _label: string,
              work: () => Promise<unknown>,
              verify: (v: unknown) => Promise<boolean>,
              persist?: (
                v: unknown,
                b: Binding,
                r: { id: string; outcome: 'VERIFIED'; evidenceDigest: string },
              ) => Promise<{ outcome: string } | undefined>,
            ) => {
              const v = await work();
              assert.equal(await verify(v), true);
              const r = await persist?.(v, mkBinding(profileId), {
                id: randomUUID(),
                outcome: 'VERIFIED',
                evidenceDigest: 'd',
              });
              if (r) persistedOutcome = r.outcome;
              return v;
            },
            assertIdentity: async () => {},
            resolveActionProgressOnOpExit: async () => 'NOT_SENT',
            resetNoProgressRecoveries: () => {},
          } as never,
          groupHelpers: { dismissWelcomeDialogIfNeeded: async () => {} } as never,
          activePostState,
          stats: stats as never,
          checkPost: async () => {
            checkPostCall += 1;
            events.push(`checkPost:${checkPostCall}`);
            return makeBasePost({ reactionState: 'unknown' }) as never;
          },
          persist: async (_v, _b, r) => r,
        }),
    );

    const hoverIdx = events.findIndex((e) => e.startsWith('hover:'));
    const clickIdx = events.findIndex((e) => e.startsWith('click:'));
    assert.ok(hoverIdx > 0, 'hover should occur after pre-hover readReactionPost');
    assert.ok(clickIdx > hoverIdx, 'click should occur after hover');
    const betweenHoverAndClick = events.slice(hoverIdx + 1, clickIdx);
    assert.equal(
      betweenHoverAndClick.some((e) => e.startsWith('checkPost:') || e === 'serverRead'),
      false,
      `Must not run readReactionPost() while reaction dock is hovered open; got: ${betweenHoverAndClick.join(',')}`,
    );
    assert.equal(persistedOutcome, 'NOT_APPLIED');
    assert.equal(activePostState.record.liked, false);
    assert.equal(activePostState.likeProgress, 'NOT_SENT');
    assert.equal(res.doLike, false);
    assert.equal(stats.consecutiveUnconfirmed, 0);
  }

  // 2. fresh.state === 'active' even when FB settled on a fallback reactionId -> confirm liked cleanly
  {
    const profileId = randomUUID();
    const submissionCalls = { mousePress: 0, enter: 0 };
    let fakeClockOffset = 0;
    let clickDispatched = false;

    const mockPage = {
      on: () => {},
      off: () => {},
      evaluate: async (fn: unknown) => {
        const s = String(fn);
        if (s.includes('projectBumperReactionRead')) {
          return {
            state: 'active',
            reactionId: '1635855486666999', // FB settled on Like instead of configured Care
            feedbackId: 'feedback:77788899',
          };
        }
        if (s.includes('projectBumperReactionTarget')) {
          return '[data-wb-bumper-reaction="care"]';
        }
        return false;
      },
      locator: () => ({
        first: () => ({
          hover: async () => {},
          click: async () => {
            submissionCalls.mousePress += 1;
            clickDispatched = true;
          },
          evaluate: async () => false,
        }),
      }),
    };

    const { group, target } = makeBumperTargets();
    const activePostState = makePostState(profileId, { wantLike: true });
    const stats = { consecutiveUnconfirmed: 1 };
    let persistedOutcome = '';

    const res = await withFastClock(
      () => fakeClockOffset,
      async () =>
        runBumperPostLike({
          profileId,
          paceScale: 0,
          effectiveGroupId: '111',
          group,
          target,
          post: makeBasePost() as never,
          todayCount: 0,
          settings: BumperSettings.parse({ useLongPressReaction: true, reactionTypes: ['care'] }),
          callbacks: { cancelled: () => false, status: () => {}, added: () => {} } as never,
          session: {
            accountId: '100088',
            getPage: () => mockPage as never,
            getConn: () => ({ submissionCalls }) as never,
            guard: () => {
              if (clickDispatched) fakeClockOffset += 15_000;
            },
            paceWait: async () => {},
            op: async (
              _label: string,
              work: () => Promise<unknown>,
              verify: (v: unknown) => Promise<boolean>,
              persist?: (
                v: unknown,
                b: Binding,
                r: { id: string; outcome: 'VERIFIED'; evidenceDigest: string },
              ) => Promise<{ outcome: string } | undefined>,
            ) => {
              const v = await work();
              assert.equal(await verify(v), true);
              const r = await persist?.(v, mkBinding(profileId), {
                id: randomUUID(),
                outcome: 'VERIFIED',
                evidenceDigest: 'd',
              });
              if (r) persistedOutcome = r.outcome;
              return v;
            },
            assertIdentity: async () => {},
            resolveActionProgressOnOpExit: async () => 'VERIFIED',
            resetNoProgressRecoveries: () => {},
          } as never,
          groupHelpers: { dismissWelcomeDialogIfNeeded: async () => {} } as never,
          activePostState,
          stats: stats as never,
          checkPost: async () => makeBasePost() as never,
          persist: async (_v, _b, r) => r,
        }),
    );

    assert.equal(persistedOutcome, 'VERIFIED');
    assert.equal(activePostState.record.liked, true);
    assert.equal(activePostState.likeProgress, 'VERIFIED');
    assert.equal(res.doLike, true);
    assert.equal(stats.consecutiveUnconfirmed, 0);
  }
});

test('extractBumperPostControls filters out hidden and aria-hidden="true" react and share buttons', async () => {
  const win = new Window({ url: 'https://www.facebook.com/groups/111/' });
  const keys = [
    'window',
    'document',
    'location',
    'Element',
    'HTMLElement',
    'getComputedStyle',
    'innerWidth',
    'innerHeight',
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const winRec = win as unknown as Record<string, unknown>;
  Object.defineProperty(win, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: 800 });
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === 'window' ? win : winRec[k],
    });
  }

  try {
    win.document.body.innerHTML = `
      <div role="article" id="art">
        <div role="button" id="like-hidden" data-ad-rendering-role="like_button" aria-hidden="true">Like</div>
        <div role="button" id="like-zero" data-ad-rendering-role="like_button">Like</div>
        <div role="button" id="share-hidden-fiber" aria-hidden="true">Share</div>
        <div role="button" id="share-hidden-role" data-ad-rendering-role="share_button" style="display:none">Share</div>
        <div role="button" id="share-visible" data-ad-rendering-role="share_button">Share</div>
      </div>
    `;
    const rect = (w: number, h: number): DOMRect =>
      ({
        top: 100,
        left: 100,
        bottom: 100 + h,
        right: 100 + w,
        width: w,
        height: h,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    const article = win.document.getElementById('art') as unknown as HTMLElement;
    const likeHidden = win.document.getElementById('like-hidden') as unknown as HTMLElement;
    const likeZero = win.document.getElementById('like-zero') as unknown as HTMLElement;
    const shareHiddenFiber = win.document.getElementById(
      'share-hidden-fiber',
    ) as unknown as HTMLElement;
    const shareHiddenRole = win.document.getElementById(
      'share-hidden-role',
    ) as unknown as HTMLElement;
    const shareVisible = win.document.getElementById('share-visible') as unknown as HTMLElement;

    likeHidden.getBoundingClientRect = () => rect(60, 32);
    likeZero.getBoundingClientRect = () => rect(0, 0);
    shareHiddenFiber.getBoundingClientRect = () => rect(60, 32);
    shareHiddenRole.getBoundingClientRect = () => rect(60, 32);
    shareVisible.getBoundingClientRect = () => rect(60, 32);

    const attachFiber = (el: HTMLElement, name: string) => {
      Object.defineProperty(el, '__reactFiber$test', {
        configurable: true,
        enumerable: true,
        value: { type: { displayName: name }, memoizedProps: {}, return: null },
      });
    };
    attachFiber(likeHidden, 'CometUFIReactButtonBase');
    attachFiber(likeZero, 'CometUFIReactButtonBase');
    attachFiber(shareHiddenFiber, 'CometUFIShareAction');

    const rt = createBumperDomRuntime(createDomEvalRuntime, { groupId: '111' }, undefined);
    const controls = [likeHidden, likeZero, shareHiddenFiber, shareHiddenRole, shareVisible];
    const marked: Record<string, Element> = {};
    const out = extractBumperPostControls(rt, {
      article,
      controls,
      frames: [],
      single: undefined,
      primaryCard: undefined,
      storyKey: 'story-1',
      postId: '77788899',
      feedbackId: null,
      targetPostId: undefined,
      markerRank: 1,
      belongsToStory: () => true,
      mark: (el, attr) => {
        if (el) marked[attr] = el;
      },
    });

    assert.equal(out.like, undefined, 'Hidden/aria-hidden like buttons must be ignored');
    assert.equal(out.share, shareVisible, 'Visible non-aria-hidden share button must be selected');
    assert.equal(marked['data-wb-bumper-like'], undefined);
    assert.equal(marked['data-wb-bumper-share'], shareVisible);
  } finally {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
    await win.happyDOM.close();
  }
});

test('waitMediaAndSubmitPost does NOT mark PENDING_REVIEW on restriction, GraphQL rejection, or pre-dispatch failure, and marks PENDING_REVIEW only when dispatched with unknown verdict', async () => {
  const runCase = async (
    mode: 'restricted' | 'gql_reject' | 'pre_dispatch_err' | 'unknown_dispatched',
  ) => {
    const db = new DatabaseSync(':memory:');
    const posterRepo = new SqliteGroupPosterRepository(db);
    const profileId = randomUUID();
    const respListeners = new Set<(resp: unknown) => void>();
    const submissionCalls = { mousePress: 0, enter: 0 };
    let composerEvalCount = 0;

    const mockPage = {
      on: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'response') respListeners.add(fn);
      },
      off: (ev: string, fn: (x: unknown) => void) => {
        if (ev === 'response') respListeners.delete(fn);
      },
      url: () => 'https://www.facebook.com/groups/123/',
      evaluate: async (fn: Function) => {
        const s = fn.toString();
        if (s.includes('data-wb-poster-submit')) return { kind: 'post', label: 'Post' };
        if (s.includes('Pending approval')) return [];
        if (s.includes('transcoding')) return { candidates: [], transcoding: false };
        if (s.includes('/pending_posts/')) return [];
        if (s.includes('hasComposer')) {
          composerEvalCount += 1;
          return { hasComposer: composerEvalCount < 1, restrictedDialog: false };
        }
        return true;
      },
      locator: () => ({
        first: () => ({
          evaluate: async () => {},
          click: async () => {
            if (mode === 'pre_dispatch_err') {
              throw new Error('Target submit button detached before click');
            }
            submissionCalls.mousePress += 1;
            if (mode === 'restricted' || mode === 'gql_reject') {
              const body =
                mode === 'restricted'
                  ? JSON.stringify({
                      errors: [
                        { code: 368, summary: 'Temporarily Blocked', message: 'Restricted' },
                      ],
                    })
                  : JSON.stringify({
                      errors: [
                        { code: 1675004, summary: 'Cannot publish', message: 'Post rejected' },
                      ],
                    });
              for (const fn of respListeners) {
                fn({
                  url: () => 'https://www.facebook.com/api/graphql/',
                  text: async () => body,
                });
              }
            }
          },
        }),
      }),
    } as unknown as Page;

    const conn = {
      context: async () => ({
        profileId,
        accountId: 'acc1',
        leaseId: randomUUID(),
        connectionEpoch: randomUUID(),
        generation: 1,
        tabId: 1,
      }),
      submissionCalls,
      execute: async (_binding: unknown, fn: () => Promise<unknown>) => ({ value: await fn() }),
      reconcile: async () => {},
    } as never;

    const markedPendingReviewRef = { value: false };
    let caughtError: unknown = null;
    try {
      await waitMediaAndSubmitPost({
        profileId,
        getPage: () => mockPage,
        getConn: () => conn,
        peer: { online: true, synced: true } as unknown as Peer,
        kernel: {} as KernelBridge,
        core: undefined,
        accountId: 'acc1',
        accountName: 'Acc',
        jobId: randomUUID(),
        stepId: randomUUID(),
        effectiveGroupId: '123',
        effectiveGroupName: 'Group 123',
        isPageTimeline: false,
        groupAvatarUrl: null,
        resolvedGroupAvatar: null,
        surface: { avatarUrl: null } as never,
        material: {
          id: 'mat-1',
          caption: 'hello',
          mediaSource: '',
          background: 'plain',
          aiLabel: 'default',
          localFilePath: null,
          mediaKind: 'none',
          cacheStatus: 'ready',
          cacheError: null,
          selected: true,
          usedCount: 0,
          sortOrder: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        identityMeta: { identityType: 'personal', accountAvatar: null },
        paceScale: 0,
        posterRepo: posterRepo as never,
        callbacks: {
          runId: randomUUID(),
          cancelled: () => false,
          status: () => {},
          onTaskPosted: async () => {},
        } as never,
        markedPendingReviewRef,
        guard: () => {},
        assertIdentity: async () => {},
        execOp: async (_l, work) => work(),
        stopProfile: async () => {},
        reconnectAfterUncertainOp: async () => {},
      });
    } catch (err) {
      caughtError = err;
    }

    const pending = posterRepo.pendingReviewOperations();
    const ops = posterRepo.listOperationsByProfile(profileId, true);
    db.close();
    return { caughtError, markedPendingReviewRef, pending, ops };
  };

  const restrictedRes = await runCase('restricted');
  assert.ok(restrictedRes.caughtError instanceof PosterAccountRestrictedError);
  assert.equal(restrictedRes.markedPendingReviewRef.value, false);
  assert.equal(restrictedRes.pending.length, 0);
  assert.equal(restrictedRes.ops.at(-1)?.status, 'NOT_APPLIED');

  const gqlRejectRes = await runCase('gql_reject');
  assert.ok(gqlRejectRes.caughtError instanceof Error);
  assert.equal(gqlRejectRes.markedPendingReviewRef.value, false);
  assert.equal(gqlRejectRes.pending.length, 0);
  assert.equal(gqlRejectRes.ops.at(-1)?.status, 'NOT_APPLIED');

  const preDispatchRes = await runCase('pre_dispatch_err');
  assert.ok(preDispatchRes.caughtError instanceof Error);
  assert.equal(preDispatchRes.markedPendingReviewRef.value, false);
  assert.equal(preDispatchRes.pending.length, 0);
  assert.equal(preDispatchRes.ops.at(-1)?.status, 'NOT_APPLIED');

  const unknownDispatchedRes = await runCase('unknown_dispatched');
  assert.ok(unknownDispatchedRes.caughtError instanceof Error);
  assert.equal(unknownDispatchedRes.markedPendingReviewRef.value, true);
  assert.equal(unknownDispatchedRes.pending.length, 1);
  assert.equal(unknownDispatchedRes.ops.at(-1)?.status, 'PENDING_REVIEW');
});

test('SqliteGroupBumperRepository.pendingReviewOperations returns postUrl and commentText when stored', () => {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteGroupBumperRepository(db);
  const profileId = randomUUID();
  const commentBinding = mkBinding(profileId);
  const likeBinding = mkBinding(profileId);

  repo.prepareOperation({
    binding: commentBinding,
    runId: randomUUID(),
    actionKind: 'submit_comment',
    groupId: '111',
    groupName: 'Test Group',
    pageId: '61501',
    pageName: 'Test Page',
    postId: '99887766',
    postUrl: 'https://www.facebook.com/groups/111/posts/99887766/',
    commentText: 'Hello world comment',
    status: 'PREPARED',
    reason: '',
    resolution: null,
  });
  repo.markOperationReview(commentBinding.operationId, 'Comment receipt unconfirmed');

  repo.prepareOperation({
    binding: likeBinding,
    runId: randomUUID(),
    actionKind: 'submit_like',
    groupId: '111',
    groupName: 'Test Group',
    pageId: '61501',
    pageName: 'Test Page',
    postId: '99887767',
    postUrl: '',
    status: 'PREPARED',
    reason: '',
    resolution: null,
  });
  repo.markOperationReview(likeBinding.operationId, 'Like receipt unconfirmed');

  const rows = repo.pendingReviewOperations();
  const commentRow = rows.find((r) => r.id === commentBinding.operationId);
  const likeRow = rows.find((r) => r.id === likeBinding.operationId);

  assert.equal(commentRow?.postUrl, 'https://www.facebook.com/groups/111/posts/99887766/');
  assert.equal(commentRow?.commentText, 'Hello world comment');
  assert.equal(likeRow?.postUrl, undefined);
  assert.equal(likeRow?.commentText, undefined);
  db.close();
});

test('recheckPendingBumperOperation is strictly read-only across like, comment, missing URL, and offline/busy states', async () => {
  const profileId = randomUUID();
  const baseOp = {
    id: randomUUID(),
    profileId,
    accountId: '100088',
    groupId: '111',
    groupName: 'Test Group',
    pageId: '61501',
    pageName: 'Test Page',
    postId: '99887766',
    postUrl: 'https://www.facebook.com/groups/111/posts/99887766/',
    actionKind: 'like' as const,
    reason: 'unconfirmed',
    updatedAt: Date.now(),
  };

  // 1. Missing postUrl -> inconclusive
  const missingUrl = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => ({ peers: new Map() }) as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
    },
    { ...baseOp, postUrl: undefined },
  );
  assert.equal(missingUrl.verdict, 'inconclusive');

  // 2. Offline / busy -> inconclusive
  const offline = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => ({ peers: new Map() }) as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
    },
    baseOp,
  );
  assert.equal(offline.verdict, 'inconclusive');

  const onlineCore = {
    peers: new Map([[profileId, { profileId, online: true, synced: true, epoch: 'ep-1' }]]),
  };
  const busy = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => onlineCore as never,
      isBusy: async () => true,
      hasControl: () => false,
      isReadingProfile: () => false,
    },
    baseOp,
  );
  assert.equal(busy.verdict, 'inconclusive');

  // 3. Strictly read-only page verification for like + comment (no clicks/hovers/presses/types!)
  const mutations: string[] = [];
  const visitedUrls: string[] = [];
  const makeReadOnlySession =
    () => async (_deps: unknown, _opts: unknown, fn: (lease: unknown) => Promise<unknown>) => {
      const page = {
        goto: async (url: string) => {
          visitedUrls.push(url);
        },
        click: async () => mutations.push('page.click'),
        hover: async () => mutations.push('page.hover'),
        keyboard: {
          press: async () => mutations.push('keyboard.press'),
          type: async () => mutations.push('keyboard.type'),
          insertText: async () => mutations.push('keyboard.insertText'),
        },
        locator: () => ({
          first: () => ({
            click: async () => mutations.push('locator.click'),
            hover: async () => mutations.push('locator.hover'),
            press: async () => mutations.push('locator.press'),
          }),
        }),
      };
      return fn({
        profileId,
        accountId: '100088',
        page,
        guard: () => {},
      } as never);
    };

  const likeActive = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => onlineCore as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
      pollTimeoutMs: 20,
      withSession: makeReadOnlySession() as never,
      readSurface: async () =>
        ({
          ready: true,
          checkpointRestricted: false,
          restrictionReason: null,
          posts: [makeBasePost({ postId: '99887766', liked: true, reactionState: 'active' })],
        }) as never,
    },
    baseOp,
  );
  assert.equal(likeActive.verdict, 'confirmed');

  const likeUnknownFallbackNotApplied = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => onlineCore as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
      pollTimeoutMs: 20,
      withSession: makeReadOnlySession() as never,
      readSurface: async () =>
        ({
          ready: true,
          checkpointRestricted: false,
          restrictionReason: null,
          posts: [makeBasePost({ postId: '99887766', liked: false, reactionState: 'unknown' })],
        }) as never,
      readServerReaction: async () => ({ state: 'none', feedbackId: 'feedback:99887766' }),
    },
    baseOp,
  );
  assert.equal(likeUnknownFallbackNotApplied.verdict, 'not_applied');

  const commentConfirmed = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => onlineCore as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
      pollTimeoutMs: 20,
      withSession: makeReadOnlySession() as never,
      readSurface: async () =>
        ({
          ready: true,
          checkpointRestricted: false,
          restrictionReason: null,
          posts: [
            makeBasePost({
              postId: '99887766',
              comments: [{ id: 'c-900', authorId: '100088', text: 'Support  post!' }],
            }),
          ],
        }) as never,
    },
    { ...baseOp, actionKind: 'comment', commentText: 'Support post!' },
  );
  assert.equal(commentConfirmed.verdict, 'confirmed');

  const commentNotApplied = await recheckPendingBumperOperation(
    {
      kernel: () => ({}) as never,
      core: () => onlineCore as never,
      isBusy: async () => false,
      hasControl: () => false,
      isReadingProfile: () => false,
      pollTimeoutMs: 20,
      withSession: makeReadOnlySession() as never,
      readSurface: async () =>
        ({
          ready: true,
          checkpointRestricted: false,
          restrictionReason: null,
          posts: [makeBasePost({ postId: '99887766', comments: [] })],
        }) as never,
    },
    { ...baseOp, actionKind: 'comment', commentText: 'Support post!' },
  );
  assert.equal(commentNotApplied.verdict, 'not_applied');
  assert.equal(
    mutations.length,
    0,
    `Read-only recheck must never mutate DOM: ${mutations.join(',')}`,
  );
  assert.equal(visitedUrls.length, 4);
});

test('GroupBumperService & feature-module-routes support pending-operations/recheck and resolve-batch cleanly', async () => {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteGroupBumperRepository(db);
  const profileId = randomUUID();
  const opConfirmed = mkBinding(profileId);
  const opNotApplied = mkBinding(profileId);
  const opInconclusive = mkBinding(profileId);

  for (const [idx, binding] of [opConfirmed, opNotApplied, opInconclusive].entries()) {
    repo.prepareOperation({
      binding,
      runId: randomUUID(),
      actionKind: idx === 1 ? 'submit_comment' : 'submit_like',
      groupId: '111',
      groupName: 'Group 111',
      pageId: '61501',
      pageName: 'Page 61501',
      postId: `9900${idx}`,
      postUrl: `https://www.facebook.com/groups/111/posts/9900${idx}/`,
      ...(idx === 1 ? { commentText: 'Test comment' } : {}),
      status: 'PREPARED',
      reason: '',
      resolution: null,
    });
    repo.markOperationReview(binding.operationId, `Pending ${idx}`);
  }

  const service = new GroupBumperService(
    repo as unknown as BumperRepository,
    {
      ready: () => true,
      busy: async () => false,
      run: async () => {},
      stop: async () => {},
      recheckPendingOperation: async (op) => {
        if (op.id === opConfirmed.operationId) {
          return { operationId: op.id, verdict: 'confirmed', detail: '已点赞' };
        }
        if (op.id === opNotApplied.operationId) {
          return { operationId: op.id, verdict: 'not_applied', detail: '未检测到留言' };
        }
        return { operationId: op.id, verdict: 'inconclusive', detail: '页面未加载' };
      },
    },
    async () => ({ comments: [], total: 0 }),
  );

  const invokeRoute = async (route: string, body: unknown) => {
    let statusCode = 0;
    let payload: unknown = null;
    const res = new PassThrough();
    const handled = await handleFeatureModuleRoutes({
      req: { method: 'POST', url: route, headers: {} } as never,
      res: res as never,
      route,
      input: body,
      json: (_r, status, data) => {
        statusCode = status;
        payload = data;
      },
      service: {} as never,
      groupBumper: service,
    });
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    return payload;
  };

  try {
    const recheckRes = (await invokeRoute(
      '/api/workspace/group-bumper/pending-operations/recheck',
      {},
    )) as {
      confirmedCount: number;
      notAppliedCount: number;
      inconclusiveCount: number;
      state: { pendingReviewOperations?: Array<{ id: string }> };
    };
    assert.equal(recheckRes.confirmedCount, 1);
    assert.equal(recheckRes.notAppliedCount, 1);
    assert.equal(recheckRes.inconclusiveCount, 1);
    assert.deepEqual(
      recheckRes.state.pendingReviewOperations?.map((x) => x.id),
      [opInconclusive.operationId],
    );

    const batchRes = (await invokeRoute(
      '/api/workspace/group-bumper/pending-operations/resolve-batch',
      {
        operationIds: [opInconclusive.operationId],
        resolution: 'not_applied',
      },
    )) as { pendingReviewOperations?: Array<{ id: string }> };
    assert.equal(batchRes.pendingReviewOperations?.length, 0);
    assert.equal(repo.getOperation(opConfirmed.operationId)?.resolution?.outcome, 'VERIFIED');
    assert.equal(repo.getOperation(opNotApplied.operationId)?.resolution?.outcome, 'NOT_APPLIED');
    assert.equal(repo.getOperation(opInconclusive.operationId)?.resolution?.outcome, 'NOT_APPLIED');
  } finally {
    await service.shutdown();
    db.close();
  }
});

test('GroupBumperService delayed single-pass AUTO_RECONCILE confirms, unlocks, leaves inconclusive once, never re-submits, and clears timers on stop', async () => {
  const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteGroupBumperRepository(db);
  const profileId = randomUUID();
  const opConfirm = mkBinding(profileId);
  const opUnlock = mkBinding(profileId);
  const opInconclusive = mkBinding(profileId);

  for (const [idx, binding] of [opConfirm, opUnlock, opInconclusive].entries()) {
    repo.prepareOperation({
      binding,
      runId: randomUUID(),
      actionKind: idx === 1 ? 'submit_comment' : 'submit_like',
      groupId: '111',
      groupName: 'Group 111',
      pageId: '61501',
      pageName: 'Page 61501',
      postId: `8800${idx}`,
      postUrl: `https://www.facebook.com/groups/111/posts/8800${idx}/`,
      ...(idx === 1 ? { commentText: 'Auto reconcile comment' } : {}),
      status: 'PREPARED',
      reason: '',
      resolution: null,
    });
    repo.markOperationReview(binding.operationId, `Pending ${idx}`);
  }

  let runCalls = 0;
  const recheckCounts = new Map<string, number>();
  const service = new GroupBumperService(
    repo as unknown as BumperRepository,
    {
      ready: () => true,
      busy: async () => false,
      run: async () => {
        runCalls += 1;
      },
      stop: async () => {},
      recheckPendingOperation: async (op) => {
        recheckCounts.set(op.id, (recheckCounts.get(op.id) ?? 0) + 1);
        if (op.id === opConfirm.operationId) {
          return { operationId: op.id, verdict: 'confirmed', detail: '自动复查已确认点赞' };
        }
        if (op.id === opUnlock.operationId) {
          return { operationId: op.id, verdict: 'not_applied', detail: '自动复查未见留言，已解锁' };
        }
        return { operationId: op.id, verdict: 'inconclusive', detail: '页面仍未确认' };
      },
    },
    async () => ({ comments: [], total: 0 }),
    undefined,
    undefined,
    1,
    undefined,
    { autoReconcileDelayMs: 10 },
  );

  // Trigger single-pass AUTO_RECONCILE scheduling
  await service.state();
  await waitMs(60);

  assert.equal(runCalls, 0, 'AUTO_RECONCILE must never re-submit via runner.run');
  assert.equal(repo.getOperation(opConfirm.operationId)?.resolution?.outcome, 'VERIFIED');
  assert.equal(repo.getOperation(opUnlock.operationId)?.resolution?.outcome, 'NOT_APPLIED');
  assert.equal(repo.getOperation(opInconclusive.operationId)?.status, 'PENDING_REVIEW');

  // Subsequent state() refreshes must NEVER schedule a second AUTO_RECONCILE on the inconclusive item
  await service.state();
  await waitMs(40);
  assert.equal(recheckCounts.get(opConfirm.operationId), 1);
  assert.equal(recheckCounts.get(opUnlock.operationId), 1);
  assert.equal(recheckCounts.get(opInconclusive.operationId), 1);
  await service.shutdown();

  // Verify timers are cleared cleanly on stop()
  const db2 = new DatabaseSync(':memory:');
  const repo2 = new SqliteGroupBumperRepository(db2);
  const opStop = mkBinding(profileId);
  repo2.prepareOperation({
    binding: opStop,
    runId: randomUUID(),
    actionKind: 'submit_like',
    groupId: '111',
    groupName: 'Group 111',
    pageId: '61501',
    pageName: 'Page 61501',
    postId: '880099',
    postUrl: 'https://www.facebook.com/groups/111/posts/880099/',
    status: 'PREPARED',
    reason: '',
    resolution: null,
  });
  repo2.markOperationReview(opStop.operationId, 'Pending stop test');

  let stopRecheckCalls = 0;
  const service2 = new GroupBumperService(
    repo2 as unknown as BumperRepository,
    {
      ready: () => true,
      busy: async () => false,
      run: async () => {},
      stop: async () => {},
      recheckPendingOperation: async (op) => {
        stopRecheckCalls += 1;
        return { operationId: op.id, verdict: 'confirmed', detail: 'confirmed' };
      },
    },
    async () => ({ comments: [], total: 0 }),
    undefined,
    undefined,
    1,
    undefined,
    { autoReconcileDelayMs: 40 },
  );

  await service2.state();
  assert.equal(service2.getPendingAutoReconcileCount(), 1);
  await service2.stop();
  assert.equal(service2.getPendingAutoReconcileCount(), 0);
  await waitMs(80);
  assert.equal(stopRecheckCalls, 0, 'Cleared timer must not fire after stop()');
  assert.equal(repo2.getOperation(opStop.operationId)?.status, 'PENDING_REVIEW');
  await service2.shutdown();

  db.close();
  db2.close();
});

test('runBumperPostLike dismisses open reaction dock before retry checkPost and before throwing dock-not-ready error', async () => {
  const profileId = randomUUID();
  const events: string[] = [];
  const submissionCalls = { mousePress: 0, enter: 0 };
  let targetAttempts = 0;

  const mockPage = {
    on: () => {},
    off: () => {},
    mouse: {
      move: async (x: number, y: number) => {
        events.push(`mouseMove:${x},${y}`);
      },
    },
    evaluate: async (fn: unknown) => {
      const s = String(fn);
      if (s.includes('projectBumperReactionTarget')) {
        targetAttempts += 1;
        events.push(`projectTarget:${targetAttempts}`);
        return targetAttempts >= 2 ? '[data-wb-bumper-reaction="love"]' : null;
      }
      if (s.includes('CometUFIReactionsMenuDock') && s.includes('mouseleave')) {
        events.push('dismissDockEval');
        return undefined;
      }
      if (s.includes('CometUFIReactionsMenuDock')) {
        events.push('checkDockOpen');
        return true;
      }
      if (s.includes('projectBumperReactionRead')) {
        events.push('serverRead');
        return { state: 'active', reactionId: '1635855486666999', feedbackId: 'feedback:77788899' };
      }
      return false;
    },
    locator: (sel: string) => ({
      first: () => ({
        hover: async () => {
          events.push(`hover:${sel}`);
        },
        click: async () => {
          events.push(`click:${sel}`);
          submissionCalls.mousePress += 1;
          clickDispatched = true;
        },
        evaluate: async () => false,
      }),
    }),
  };

  const { group, target } = makeBumperTargets();
  const activePostState = makePostState(profileId, { wantLike: true });
  const stats = { consecutiveUnconfirmed: 0 };
  let checkPostCount = 0;
  let fakeClockOffset = 0;
  let clickDispatched = false;

  await withFastClock(
    () => fakeClockOffset,
    async () =>
      runBumperPostLike({
        profileId,
        paceScale: 0,
        effectiveGroupId: '111',
        group,
        target,
        post: makeBasePost() as never,
        todayCount: 0,
        settings: BumperSettings.parse({ useLongPressReaction: true, reactionTypes: ['love'] }),
        callbacks: { cancelled: () => false, status: () => {}, added: () => {} } as never,
        session: {
          accountId: '100088',
          getPage: () => mockPage as never,
          getConn: () => ({ submissionCalls }) as never,
          guard: () => {
            if (clickDispatched) fakeClockOffset += 15_000;
          },
          paceWait: async () => {},
          op: async (
            _label: string,
            work: () => Promise<unknown>,
            verify: (v: unknown) => Promise<boolean>,
            persist?: (
              v: unknown,
              b: Binding,
              r: { id: string; outcome: 'VERIFIED'; evidenceDigest: string },
            ) => Promise<{ outcome: string } | undefined>,
          ) => {
            const v = await work();
            assert.equal(await verify(v), true);
            await persist?.(v, mkBinding(profileId), {
              id: randomUUID(),
              outcome: 'VERIFIED',
              evidenceDigest: 'd',
            });
            return v;
          },
          assertIdentity: async () => {},
          resolveActionProgressOnOpExit: async () => 'VERIFIED',
          resetNoProgressRecoveries: () => {},
        } as never,
        groupHelpers: { dismissWelcomeDialogIfNeeded: async () => {} } as never,
        activePostState,
        stats: stats as never,
        checkPost: async () => {
          checkPostCount += 1;
          events.push(`checkPost:${checkPostCount}`);
          return makeBasePost() as never;
        },
        persist: async (_v, _b, r) => r,
      }),
  );

  const checkDockIdx = events.indexOf('checkDockOpen');
  const firstDismissIdx = events.indexOf('mouseMove:2,2');
  const retryCheckPostIdx = events.findIndex(
    (e) => e.startsWith('checkPost:') && events.indexOf(e) > checkDockIdx,
  );
  assert.ok(checkDockIdx >= 0, 'Should detect dockOpen on first attempt');
  assert.ok(firstDismissIdx > checkDockIdx, 'Should dismiss dock right after dockOpen');
  assert.ok(retryCheckPostIdx > firstDismissIdx, 'Retry checkPost must occur after dock dismissal');
  assert.ok(events.includes('click:[data-wb-bumper-reaction="love"]'));
  assert.equal(activePostState.record.liked, true);
});
