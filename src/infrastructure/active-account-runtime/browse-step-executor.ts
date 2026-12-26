import { createHash } from 'node:crypto';
import { sleepAbortable } from '../../application/workboard.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import {
  classifyFacebookAbnormalUrl,
  facebookBrowseSurfaceForStep,
  facebookFeedDetourEnabled,
  facebookFriendsRouteMatches,
  facebookMarketplaceItemURL,
  facebookMarketplaceUnavailableURL,
  facebookPostStoryLandingURL,
  FACEBOOK_BROWSE_DIALOG_DISMISS_CSS,
  FACEBOOK_REEL_NEXT_CSS,
  MARKETPLACE_HOME,
} from '../../shared/facebook-browse-route.js';
import type { Plan, Progress, StepInstance } from '../../shared/task-contracts.js';
import type { BrowserSessionLease } from '../browser-session-lease.js';
import type { WorkspaceStorePort } from '../persistence-port.js';
import {
  clickSelector,
  defaultBrowseUrl,
  defaultSpaDestination,
  navigateBrowseUrl,
  readBrowsePageSafely,
} from './browse-dom-helpers.js';
import {
  handleBrowseLike,
  handleFeedDetour,
  handleFriendsSurface,
  handleGroupsSurface,
  handleMarketplaceSurface,
  jitterCooldownMs,
  safeUrlPath,
  type BrowseIterationState,
  type BrowseSurfaceStepContext,
  type FeedDetourState,
  type GroupsStepState,
} from './browse-surface-handlers.js';
import {
  createSessionNavContext,
  navigateViaFacebookUI,
  performNaturalSearch,
  probeFacebookNavCapabilities,
  type FacebookSpaDestination,
  type SessionNavContext,
} from './facebook-spa-navigator.js';
import {
  backtrackOneReel,
  browseCommentsReadOnly,
  expandSeeMore,
  glanceNotifications,
  humanHoverAndClick,
  humanSmoothScroll,
  peekFriendStory,
  peekPostPhotoLightbox,
  safeCloseTopDialog,
  scrollActiveMainFallback,
  toggleReelFollowingTab,
  trySharePostToStory,
} from './human-motion-and-micro-actions.js';

const isTransientContextError = (err: unknown): boolean =>
  /Execution context was destroyed|Cannot find context|frame was detached/i.test(
    err instanceof Error ? err.message : String(err ?? ''),
  );
const hashKey = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

async function navigateSpaOrFallback(
  lease: BrowserSessionLease,
  plan: Plan,
  stepId: string,
  sessionCtx: SessionNavContext,
  destination: FacebookSpaDestination,
  fallbackUrl: string,
  expectedUrlMatch?: RegExp,
) {
  return navigateViaFacebookUI(
    lease.execOp,
    () => lease.page,
    lease.guard,
    lease.signal,
    destination,
    {
      fallbackUrl,
      ...(expectedUrlMatch ? { expectedUrlMatch } : {}),
      capabilities: sessionCtx.capabilities ?? undefined,
      profileId: lease.profileId,
      planId: plan.id,
      stepId,
    },
  );
}

export async function executeBrowseStep(
  store: WorkspaceStorePort,
  plan: Plan,
  step: StepInstance,
  lease: BrowserSessionLease,
  sessionCtxInput?: SessionNavContext,
): Promise<
  | { kind: 'COMPLETED'; progress: Progress }
  | {
      kind: 'SKIPPED';
      reason: 'MARKETPLACE_UNAVAILABLE' | 'FRIENDS_UNAVAILABLE' | 'GROUPS_UNAVAILABLE';
    }
> {
  const spec = step.spec;
  if (spec.type === 'post') throw Error('BROWSE_STEP_REQUIRED');
  const sessionCtx = sessionCtxInput ?? createSessionNavContext();
  const humanization: 'standard' | 'light' | 'off' =
    spec.type === 'feed' || spec.type === 'video' || spec.type === 'groups'
      ? (spec.humanization ?? 'standard')
      : 'standard';

  const targetDurationMs = spec.durationMinutes * 60_000;
  let baseUrl = defaultBrowseUrl(spec);
  if (spec.type === 'marketplace' && spec.keyword.trim()) {
    const searchUrl = new URL('https://www.facebook.com/marketplace/search/');
    searchUrl.searchParams.set('query', spec.keyword.trim());
    baseUrl = searchUrl.href;
  }

  let effectiveMs = step.progress.effectiveMilliseconds;
  const state: BrowseIterationState = {
    likes: step.progress.likes,
    accepted: step.progress.accepted ?? 0,
    joinedGroups: step.progress.joinedGroups ?? 0,
    storyShares: step.progress.storyShares ?? 0,
    cursor: step.progress.cursor,
    dwellContentId: '',
    browserLikeLimited: false,
    lastLikeAt: -Infinity,
    nextLikeGapMs: 6_500 + Math.floor(Math.random() * 5_500),
    likeCooldownUntil: 0,
    likeSkipCandidatesRemaining: 0,
    consecutiveFailedLikes: 0,
    consecutiveFailedFriends: 0,
    gateLogsEmitted: 0,
    evaluatedLikeIds: new Set<string>(),
    evaluatedMicroIds: new Set<string>(),
    viewedMarketplaceItems: new Set<string>(),
  };
  let toggledReelFollowing = false;

  const buildProgress = (): Progress => ({
    revision: step.progress.revision,
    effectiveMilliseconds: effectiveMs,
    likes: state.likes,
    published: 0,
    ...(spec.type === 'friends' ? { accepted: state.accepted } : {}),
    ...(spec.type === 'groups' ? { joinedGroups: state.joinedGroups } : {}),
    ...(state.storyShares > 0 ? { storyShares: state.storyShares } : {}),
    cursor: state.cursor,
  });

  const diag: BrowseSurfaceStepContext['diag'] = (event, extra) =>
    devDiag.record({
      level: extra?.level ?? 'INFO',
      category: 'TASK_RUNNER',
      event,
      profileId: lease.profileId,
      planId: plan.id,
      stepId: step.id,
      stepType: spec.type,
      ...(extra?.reason ? { reason: extra.reason } : {}),
      ...(extra?.data ? { data: extra.data } : {}),
    });

  const checkRisk = async (kind: 'active-like' | 'active-friend' | 'story-share' | 'group-join') =>
    store.activityStats
      ? await Promise.resolve(
          store.activityStats.checkBrowserRiskLimit(lease.profileId, kind),
        ).catch(() => ({ allowed: true, reason: null }))
      : { allowed: true, reason: null };

  const safeNav = async (url: string) => {
    try {
      await navigateBrowseUrl(lease, url);
    } catch (err) {
      if (!isTransientContextError(err)) throw err;
      diag('BROWSE_CONTEXT_RETRY', { level: 'INFO', reason: 'TRANSIENT_NAV_CONTEXT_LOST' });
    }
  };
  const navAndSleep = async (url: string, ms = 1000) => {
    await safeNav(url);
    await sleepAbortable(ms, lease.signal);
  };
  const navigateSpa = (
    destination: FacebookSpaDestination,
    fallbackUrl: string,
    expectedUrlMatch?: RegExp,
  ) =>
    navigateSpaOrFallback(
      lease,
      plan,
      step.id,
      sessionCtx,
      destination,
      fallbackUrl,
      expectedUrlMatch,
    );

  const probeNavCapsSafely = async () => {
    try {
      const probed = await probeFacebookNavCapabilities(() => lease.page);
      sessionCtx.capabilities = probed;
      sessionCtx.isPageIdentity = probed.isPageIdentity;
    } catch (err) {
      if (!isTransientContextError(err)) return;
      diag('BROWSE_CONTEXT_RETRY', { level: 'INFO', reason: 'TRANSIENT_NAV_CONTEXT_LOST' });
    }
  };

  if (!sessionCtx.capabilities || !sessionCtx.capabilities.onFacebook) {
    await probeNavCapsSafely();
  }

  if (spec.type === 'feed' && spec.feedMode === 'search_pages' && spec.targetPages?.[0]) {
    await navAndSleep(baseUrl);
  } else {
    const initialNav = await navigateSpa(defaultSpaDestination(spec), baseUrl);
    if (initialNav.status === 'unavailable') {
      diag('BROWSE_STEP_SKIPPED', { reason: initialNav.reason });
      return { kind: 'SKIPPED', reason: initialNav.reason };
    }
    await sleepAbortable(950, lease.signal);
    if (!sessionCtx.capabilities || !sessionCtx.capabilities.onFacebook) {
      await probeNavCapsSafely();
    }
    if (spec.type === 'marketplace' && spec.keyword.trim()) {
      const beforeSearchUrl = typeof lease.page.url === 'function' ? lease.page.url() : '';
      const searched = await performNaturalSearch(
        lease.execOp,
        () => lease.page,
        lease.guard,
        lease.signal,
        'marketplace',
        spec.keyword.trim(),
      ).catch(() => false);
      const afterSearchUrl = typeof lease.page.url === 'function' ? lease.page.url() : '';
      if (searched && afterSearchUrl && afterSearchUrl !== beforeSearchUrl) {
        baseUrl = afterSearchUrl;
        await sleepAbortable(900, lease.signal);
      } else {
        await navAndSleep(baseUrl, 900);
      }
    }
  }

  let contextRetryCount = 0;
  let lastLoopAt = Date.now();
  let lastCheckpointAt = lastLoopAt;
  let lastProgressWrite = effectiveMs;
  let lastActivityFlushedMs = effectiveMs;
  let lastActivityFlushedLikes = state.likes;
  let lastActivityFlushedFriends = state.accepted;
  let lastActivityFlushedGroupJoins = state.joinedGroups;
  let stuckStartedAt = lastLoopAt;
  let totalStuckStartedAt = lastLoopAt;
  let recoverNavCount = 0;
  let blockedDismissAttempts = 0;
  let dwellSince = lastLoopAt;
  let dwellTargetMs = 5_000;
  let dwellObservations = 0;
  let lastReelScrollCheckKey = '';
  let lastReelScrollY = -1;
  let lastProgressSig = '';
  let stagnationSince = lastLoopAt;
  let lastStagnationRecoveryAt = 0;
  let stagnationRecoveryAttempt = 0;
  const safeLeaseUrl = () => (typeof lease.page.url === 'function' ? lease.page.url() : '');
  const exitMarketplaceItem = async () => {
    await safeCloseTopDialog(lease);
    await sleepAbortable(450, lease.signal);
    if (facebookMarketplaceItemURL(safeLeaseUrl())) {
      await navigateSpa({ kind: 'back' }, baseUrl);
    }
    if (facebookMarketplaceItemURL(safeLeaseUrl())) {
      await navigateSpa('marketplace', baseUrl);
    }
    if (facebookMarketplaceItemURL(safeLeaseUrl())) {
      await navAndSleep(baseUrl, 900);
    }
    state.dwellContentId = '';
  };

  const feedDetour: FeedDetourState | null =
    spec.type === 'feed' && facebookFeedDetourEnabled(spec)
      ? {
          phase: spec.feedMode === 'search_pages' ? 'search' : 'home',
          lastDetourEndedAt: -Infinity,
          nextDetourCooldownMs: jitterCooldownMs(spec.feedMode ?? 'home'),
          searchTargetIndex: 0,
          searchExhausted: false,
          failedSearchIndices: new Set<number>(),
          visitedUrls: new Set<string>(),
          evaluatedHomeContentIds: new Set<string>(),
        }
      : null;

  const groupsMode = spec.type === 'groups' ? (spec.groupBrowseMode ?? 'mixed') : 'mixed';
  const groupsState: GroupsStepState | null =
    spec.type === 'groups'
      ? {
          mode: groupsMode,
          phase:
            groupsMode === 'discover'
              ? 'discover'
              : groupsMode === 'my_groups'
                ? 'my_groups'
                : 'feed',
          visitTarget: spec.visitMyGroupsCount ?? 2,
          maxJoins: spec.maxJoins ?? 0,
          knownJoinedGroups: new Map<string, { url: string; id: string; name: string }>(),
          visitedGroupIds: new Set<string>(),
          checkedJoinsPage: false,
          phaseStartedAt: lastLoopAt,
          phaseDwellMs: 18_000 + Math.floor(Math.random() * 10_000),
          discoverAttempts: 0,
        }
      : null;

  const flushProgress = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastCheckpointAt < 5_000 && effectiveMs === lastProgressWrite) {
      return;
    }
    lastCheckpointAt = now;
    lastProgressWrite = effectiveMs;
    const durDelta = Math.max(0, effectiveMs - lastActivityFlushedMs);
    const likesDelta = Math.max(0, state.likes - lastActivityFlushedLikes);
    const friendsDelta = Math.max(0, state.accepted - lastActivityFlushedFriends);
    const groupJoinsDelta = Math.max(0, state.joinedGroups - lastActivityFlushedGroupJoins);
    if (durDelta > 0 || likesDelta > 0 || friendsDelta > 0 || groupJoinsDelta > 0) {
      try {
        await store.activityStats?.recordDailyActivity({
          carrier: 'browser',
          profileId: lease.profileId,
          accountId: lease.accountId,
          durationMsDelta: durDelta,
          likesDelta,
          friendsDelta,
          ...(groupJoinsDelta > 0 ? { groupJoinsDelta } : {}),
          at: now,
        });
        lastActivityFlushedMs = effectiveMs;
        lastActivityFlushedLikes = state.likes;
        lastActivityFlushedFriends = state.accepted;
        lastActivityFlushedGroupJoins = state.joinedGroups;
      } catch {}
    }
    try {
      await store.tasks.updateStepProgress(plan.id, step.id, buildProgress());
    } catch {}
  };

  try {
    while (!lease.signal.aborted && effectiveMs < targetDurationMs) {
      lease.guard();
      const now = Date.now();
      const rawDelta = Math.max(0, Math.min(3_000, now - lastLoopAt));
      lastLoopAt = now;
      const page = await readBrowsePageSafely(lease);
      if (!page) {
        if (now - totalStuckStartedAt > 90_000) throw Error('FACEBOOK_BROWSE_CONTEXT_STUCK');
        if (contextRetryCount++ === 0 || contextRetryCount % 5 === 0) {
          diag('BROWSE_CONTEXT_RETRY', {
            level: 'INFO',
            reason: 'TRANSIENT_CONTEXT_LOST',
            data: { contextRetryCount },
          });
        }
        await sleepAbortable(900, lease.signal);
        continue;
      }
      contextRetryCount = 0;
      const abnormal = classifyFacebookAbnormalUrl(page.url);
      if (abnormal) throw Error(abnormal);

      if (
        spec.type === 'marketplace' &&
        (facebookMarketplaceUnavailableURL(page.url) || page.marketplaceUnavailable === true)
      ) {
        diag('BROWSE_STEP_SKIPPED', { reason: 'MARKETPLACE_UNAVAILABLE' });
        return { kind: 'SKIPPED', reason: 'MARKETPLACE_UNAVAILABLE' };
      }
      if (facebookPostStoryLandingURL(page.url) && !page.blocked) {
        await navigateSpa(defaultSpaDestination(spec), baseUrl);
        await sleepAbortable(900, lease.signal);
        continue;
      }

      const onSurface = facebookBrowseSurfaceForStep(page.url, spec) === spec.type;
      const friendsMismatch =
        spec.type === 'friends' &&
        onSurface &&
        !facebookFriendsRouteMatches(page.url, spec.friendAction);
      if (!onSurface || friendsMismatch) {
        if (now - totalStuckStartedAt > 75_000) throw Error('FACEBOOK_BROWSE_ROUTE_TIMEOUT');
        const backoffMs = Math.min(30_000, 5_000 * Math.pow(2, recoverNavCount));
        if (now - stuckStartedAt >= backoffMs) {
          const rec = await navigateSpa(defaultSpaDestination(spec), baseUrl);
          if (rec.status === 'unavailable') {
            diag('BROWSE_STEP_SKIPPED', { reason: rec.reason });
            return { kind: 'SKIPPED', reason: rec.reason };
          }
          stuckStartedAt = Date.now();
          recoverNavCount = Math.min(4, recoverNavCount + 1);
        }
        await sleepAbortable(1000, lease.signal);
        continue;
      }

      if (page.blocked || !page.ready) {
        if (page.ready && page.blocked) {
          if (
            page.dialogDismissCSS === FACEBOOK_BROWSE_DIALOG_DISMISS_CSS &&
            blockedDismissAttempts < 2
          ) {
            blockedDismissAttempts += 1;
            await clickSelector(lease, 'dismiss-dialog', FACEBOOK_BROWSE_DIALOG_DISMISS_CSS).catch(
              () => {},
            );
            await sleepAbortable(600, lease.signal);
            continue;
          }
          if (blockedDismissAttempts < 4) {
            blockedDismissAttempts += 1;
            await safeCloseTopDialog(lease);
            await sleepAbortable(600, lease.signal);
            continue;
          }
        }
        if (now - totalStuckStartedAt > 90_000) throw Error('FACEBOOK_BROWSE_BLOCKED_TIMEOUT');
        const blockedBackoffMs = Math.min(30_000, 15_000 + recoverNavCount * 10_000);
        if (now - stuckStartedAt >= blockedBackoffMs) {
          await safeCloseTopDialog(lease);
          const rec = await navigateSpa(defaultSpaDestination(spec), baseUrl);
          if (rec.status === 'navigated' && rec.method === 'already_there') {
            await navAndSleep(baseUrl, 900);
          }
          blockedDismissAttempts = 0;
          stuckStartedAt = Date.now();
          recoverNavCount = Math.min(4, recoverNavCount + 1);
        }
        await sleepAbortable(1000, lease.signal);
        continue;
      }

      if (!page.visible) {
        await lease.execOp('bring-to-front', async () => {
          await lease.page.bringToFront().catch(() => {});
        });
      }

      if (spec.type === 'video' && page.video?.paused && !page.video.ended && page.video.css) {
        const videoCss = page.video.css;
        await lease.execOp('video-play', async () => {
          await lease.page
            .locator(videoCss)
            .first()
            .evaluate((el) => {
              if (el instanceof HTMLVideoElement) void el.play().catch(() => {});
            })
            .catch(() => {});
        });
      }

      stuckStartedAt = now;
      totalStuckStartedAt = now;
      recoverNavCount = 0;
      blockedDismissAttempts = 0;

      const contentId = hashKey(
        spec.type === 'video'
          ? page.contentKey || page.video?.source || page.url
          : page.contentKey || page.url + '|' + page.scrollY,
      );
      if (contentId !== state.dwellContentId) {
        state.dwellContentId = contentId;
        dwellSince = now;
        dwellObservations = 1;
        dwellTargetMs =
          page.recommendedDwellMs ??
          (spec.type === 'video'
            ? 6_000 + Math.floor(Math.random() * 6_000)
            : 4_500 + Math.floor(Math.random() * 4_500));
      } else dwellObservations = Math.min(10, dwellObservations + 1);
      const dwell = now - dwellSince;

      const progressSig = `${page.url}|${contentId}|${Math.floor(page.scrollY / 80)}`;
      if (progressSig !== lastProgressSig) {
        lastProgressSig = progressSig;
        stagnationSince = now;
        lastStagnationRecoveryAt = 0;
        stagnationRecoveryAttempt = 0;
      }
      const stagnationMs = now - stagnationSince;
      const isStagnant =
        spec.type !== 'friends' && dwell >= dwellTargetMs && stagnationMs >= 25_000;

      const surfaceHealthy =
        spec.type === 'video'
          ? Boolean(page.video && !page.video.failed && !page.video.buffering && !page.video.paused)
          : Boolean(
              page.contentKey ||
              spec.type === 'feed' ||
              spec.type === 'friends' ||
              spec.type === 'groups',
            );
      if (surfaceHealthy && !isStagnant) {
        effectiveMs = Math.min(targetDurationMs, effectiveMs + rawDelta);
        await flushProgress(false);
        if (effectiveMs >= targetDurationMs) break;
      }

      if (
        isStagnant &&
        (stagnationRecoveryAttempt === 0 || now - lastStagnationRecoveryAt >= 25_000)
      ) {
        stagnationRecoveryAttempt += 1;
        lastStagnationRecoveryAt = now;
        const attempt = stagnationRecoveryAttempt;
        diag('BROWSE_STAGNATION_RECOVERY', {
          level: 'WARN',
          data: { url: page.url, scrollY: page.scrollY, stagnationMs, attempt },
        });
        if (attempt >= 2) {
          await safeCloseTopDialog(lease);
          const curPath = safeUrlPath(page.url);
          const isStuckMarketplaceSubroute =
            spec.type === 'marketplace' && Boolean(curPath) && !/^\/marketplace\/?$/i.test(curPath);
          if (isStuckMarketplaceSubroute) {
            baseUrl = MARKETPLACE_HOME;
            const rec = await navigateSpa(
              'marketplace',
              MARKETPLACE_HOME,
              /^https:\/\/www\.facebook\.com\/marketplace\/?(?:[?#].*)?$/i,
            );
            if (
              (rec.status === 'navigated' && rec.method === 'already_there') ||
              safeLeaseUrl() === page.url
            ) {
              await navAndSleep(MARKETPLACE_HOME, 900);
            }
          } else {
            const rec = await navigateSpa(defaultSpaDestination(spec), baseUrl);
            if (
              (rec.status === 'navigated' && rec.method === 'already_there') ||
              safeLeaseUrl() === page.url
            ) {
              await navAndSleep(baseUrl, 900);
            }
          }
          stagnationSince = Date.now();
          lastStagnationRecoveryAt = 0;
          stagnationRecoveryAttempt = 0;
          state.dwellContentId = '';
        } else {
          await safeCloseTopDialog(lease);
          if (facebookMarketplaceItemURL(safeLeaseUrl() || page.url)) {
            await exitMarketplaceItem();
          } else if (spec.type === 'video') {
            if (page.nextReelCSS === FACEBOOK_REEL_NEXT_CSS) {
              await clickSelector(lease, 'stagnation-next-reel', FACEBOOK_REEL_NEXT_CSS).catch(
                () => {},
              );
            } else {
              await lease
                .execOp('stagnation-reel-arrow', () => lease.page.keyboard.press('ArrowDown'))
                .catch(() => {});
            }
          } else {
            await humanSmoothScroll(lease, 520, { allowBacktrack: false });
          }
        }
        await sleepAbortable(900, lease.signal);
        continue;
      }

      const ctx: BrowseSurfaceStepContext = {
        store,
        accountId: plan.accountId ?? '',
        spec,
        lease,
        page,
        humanization,
        contentId,
        dwell,
        dwellTargetMs,
        dwellObservations,
        now,
        state,
        diag,
        checkRisk,
        flushProgress,
        navigateSpa,
        exitMarketplaceItem,
      };

      if (spec.type === 'friends') {
        if ((await handleFriendsSurface(ctx, spec)) === 'completed') {
          return { kind: 'COMPLETED', progress: buildProgress() };
        }
        continue;
      }
      if (spec.type === 'groups' && groupsState) {
        if ((await handleGroupsSurface(ctx, groupsState)) === 'continue') continue;
      }
      if (spec.type === 'feed' && feedDetour) {
        if (await handleFeedDetour(ctx, spec, feedDetour)) {
          await sleepAbortable(1200, lease.signal);
          continue;
        }
      }
      if (spec.type === 'marketplace') {
        if ((await handleMarketplaceSurface(ctx)) === 'continue') continue;
      }

      if (
        humanization !== 'off' &&
        (spec.type === 'feed' || spec.type === 'video' || spec.type === 'groups') &&
        !(
          spec.type === 'groups' && /^\/groups\/(discover|joins)\/?$/i.test(safeUrlPath(page.url))
        ) &&
        page.contentKey &&
        !state.evaluatedMicroIds.has(contentId) &&
        dwell >= 1200
      ) {
        if (state.evaluatedMicroIds.size >= 256) state.evaluatedMicroIds.clear();
        state.evaluatedMicroIds.add(contentId);
        const isStd = humanization === 'standard';
        const micro = page.microTargets;
        if (micro?.seeMoreCSS && Math.random() < (isStd ? 0.28 : 0.1)) {
          await expandSeeMore(lease, micro.seeMoreCSS);
        }
        if (spec.type !== 'video' && micro?.photoCSS && Math.random() < (isStd ? 0.12 : 0.04)) {
          await peekPostPhotoLightbox(lease, micro.photoCSS);
        }
        if (
          (spec.browseComments ?? true) &&
          micro?.commentBtnCSS &&
          Math.random() < (isStd ? (spec.type === 'video' ? 0.14 : 0.18) : 0.06)
        ) {
          await browseCommentsReadOnly(lease, page, spec.type === 'video', (info) =>
            diag('BROWSE_COMMENTS_READ', {
              data: { isReel: spec.type === 'video', expandedReplies: info.expandedReplies },
            }),
          );
        }
        if (
          spec.type === 'feed' &&
          !sessionCtx.peekedStory &&
          (micro?.storyItemCount ?? 0) > 0 &&
          Math.random() < (isStd ? 0.22 : 0.08)
        ) {
          sessionCtx.peekedStory = true;
          await peekFriendStory(lease);
        }
        if (
          !sessionCtx.glancedNotifications &&
          sessionCtx.capabilities?.hasNotificationsButton &&
          Math.random() < (isStd ? 0.18 : 0.05)
        ) {
          sessionCtx.glancedNotifications = true;
          await glanceNotifications(lease);
        }
        if (spec.type === 'video' && isStd) {
          if (!toggledReelFollowing && Math.random() < 0.08) {
            toggledReelFollowing = true;
            await toggleReelFollowingTab(lease);
          } else if (Math.random() < 0.06) {
            await backtrackOneReel(lease);
          }
        }
        if (spec.shareToStoryEnabled === true) {
          const shared = await trySharePostToStory({
            lease,
            page,
            store,
            spec,
            sessionCtx,
            contentId,
            checkRisk: (k) => checkRisk(k),
            diag,
          });
          if (shared) {
            state.storyShares += 1;
            await flushProgress(true);
          }
        }
      }
      if ((await handleBrowseLike(ctx)) === 'continue') continue;

      if (spec.type === 'video' && page.video && (page.video.ended || dwell >= dwellTargetMs)) {
        if (page.scrollY >= 28_000) {
          await navigateSpa('reels', 'https://www.facebook.com/reels/');
        } else if (page.nextReelCSS === FACEBOOK_REEL_NEXT_CSS) {
          const clickNext =
            humanization === 'off'
              ? clickSelector(lease, 'next-reel', FACEBOOK_REEL_NEXT_CSS)
              : humanHoverAndClick(lease, 'next-reel', FACEBOOK_REEL_NEXT_CSS);
          await clickNext.catch(() => {});
        } else {
          const stuckAtSameReel =
            lastReelScrollCheckKey === contentId && Math.abs(lastReelScrollY - page.scrollY) < 20;
          lastReelScrollCheckKey = contentId;
          lastReelScrollY = page.scrollY;
          const reelDelta =
            (page.nextScrollDeltaY ?? 600) + Math.round((Math.random() - 0.5) * 140);
          if (humanization === 'off') {
            await lease.execOp('reel-scroll', async () => {
              const vp = lease.page.viewportSize();
              await lease.page.mouse
                .move(
                  Math.round((vp?.width ?? 1280) / 2),
                  Math.round((vp?.height ?? page.viewportHeight) / 2),
                )
                .catch(() => {});
              await lease.page.mouse.wheel(0, reelDelta).catch((err) => {
                if (!isTransientContextError(err)) throw err;
              });
              if (stuckAtSameReel) await lease.page.keyboard.press('ArrowDown').catch(() => {});
            });
          } else {
            await humanSmoothScroll(lease, reelDelta, { allowBacktrack: false });
            if (stuckAtSameReel) {
              await lease
                .execOp('reel-arrow-next', () => lease.page.keyboard.press('ArrowDown'))
                .catch(() => {});
            }
          }
        }
        state.dwellContentId = '';
        await sleepAbortable(900 + Math.floor(Math.random() * 600), lease.signal);
        continue;
      }

      if (spec.type !== 'video' && dwell >= dwellTargetMs) {
        const baseDelta =
          page.nextScrollDeltaY ??
          Math.max(180, Math.min(1080, Math.floor(page.viewportHeight * 0.78)));
        const delta = Math.max(140, Math.round(baseDelta * (0.82 + Math.random() * 0.36)));
        if (humanization === 'off') {
          await lease.execOp('browse-scroll', async () => {
            const beforeY = await lease.page.evaluate(() => window.scrollY).catch(() => 0);
            await lease.page.mouse.wheel(0, delta).catch((err) => {
              if (!isTransientContextError(err)) throw err;
            });
            const afterY = await lease.page.evaluate(() => window.scrollY).catch(() => 0);
            if (Math.abs(afterY - beforeY) < 40) {
              await lease.page.evaluate(scrollActiveMainFallback, delta).catch(() => {});
            }
          });
        } else {
          await humanSmoothScroll(lease, delta, { allowBacktrack: true });
        }
        state.dwellContentId = '';
        await sleepAbortable(800 + Math.floor(Math.random() * 600), lease.signal);
        continue;
      }

      if (spec.type === 'video' && !page.video && page.videoEntry && page.videoEntry !== page.url) {
        await navigateSpa(
          {
            kind: 'selector',
            selector: `a[href*="/reel/"]`,
            fallbackUrl: page.videoEntry,
            expectedUrlMatch: /\/reel\/\d+/,
          },
          page.videoEntry,
        );
      }
      await sleepAbortable(900 + Math.floor(Math.random() * 650), lease.signal);
    }
    return { kind: 'COMPLETED', progress: buildProgress() };
  } finally {
    await flushProgress(true);
  }
}
