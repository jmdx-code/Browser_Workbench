import { sleepAbortable } from '../../application/workboard.js';
import { FRIENDS_EXHAUSTED_CURSOR } from '../../domain/tasks.js';
import type { Step } from '../../shared/contracts.js';
import {
  facebookFeedDetourURL,
  facebookMarketplaceItemURL,
  facebookPageDirectURL,
  facebookSearchPagesURL,
  FACEBOOK_BROWSE_DIALOG_DISMISS_CSS,
  FACEBOOK_BROWSE_LIKE_CSS,
  FACEBOOK_DETOUR_LINK_ATTR,
  FACEBOOK_FRIEND_ADD_CSS,
  FACEBOOK_FRIEND_CONFIRM_CSS,
  FACEBOOK_GROUP_JOIN_CSS,
} from '../../shared/facebook-browse-route.js';
import type { Progress } from '../../shared/task-contracts.js';
import type { BrowserSessionLease } from '../browser-session-lease.js';
import type { BrowsePage } from '../facebook-browse-reader.js';
import type { WorkspaceStorePort } from '../persistence-port.js';
import { clickSelector, navigateBrowseUrl, readBrowsePageSafely } from './browse-dom-helpers.js';
import {
  navigateViaFacebookUI,
  performNaturalSearch,
  type FacebookSpaDestination,
} from './facebook-spa-navigator.js';
import {
  humanHoverAndClick,
  humanSmoothScroll,
  peekMarketplaceCategoryOrGallery,
  performMixedReactionLike,
  safeCloseTopDialog,
} from './human-motion-and-micro-actions.js';

export interface FeedDetourState {
  phase: 'home' | 'search' | 'detour';
  detourUrl?: string;
  detourStartedAt?: number;
  detourDurationMs?: number;
  nextDetourCooldownMs: number;
  lastDetourEndedAt: number;
  searchTargetIndex: number;
  searchEnteredAt?: number;
  searchExhausted: boolean;
  failedSearchIndices: Set<number>;
  visitedUrls: Set<string>;
  evaluatedHomeContentIds: Set<string>;
}

export interface GroupsStepState {
  mode: 'mixed' | 'feed_only' | 'my_groups' | 'discover';
  phase: 'feed' | 'my_groups' | 'discover';
  visitTarget: number;
  maxJoins: number;
  knownJoinedGroups: Map<string, { url: string; id: string; name: string }>;
  visitedGroupIds: Set<string>;
  checkedJoinsPage: boolean;
  phaseStartedAt: number;
  phaseDwellMs: number;
  discoverAttempts: number;
}

export interface BrowseIterationState {
  likes: number;
  accepted: number;
  joinedGroups: number;
  storyShares: number;
  cursor: Progress['cursor'];
  dwellContentId: string;
  browserLikeLimited: boolean;
  lastLikeAt: number;
  nextLikeGapMs: number;
  likeCooldownUntil: number;
  likeSkipCandidatesRemaining: number;
  consecutiveFailedLikes: number;
  consecutiveFailedFriends: number;
  gateLogsEmitted: number;
  evaluatedLikeIds: Set<string>;
  evaluatedMicroIds: Set<string>;
  viewedMarketplaceItems: Set<string>;
}

export interface BrowseSurfaceStepContext {
  store: WorkspaceStorePort;
  accountId: string;
  spec: Exclude<Step, { type: 'post' }>;
  lease: BrowserSessionLease;
  page: BrowsePage;
  humanization: 'standard' | 'light' | 'off';
  contentId: string;
  dwell: number;
  dwellTargetMs: number;
  dwellObservations: number;
  now: number;
  state: BrowseIterationState;
  diag: (
    event: string,
    extra?: { level?: 'INFO' | 'WARN'; reason?: string; data?: Record<string, unknown> },
  ) => void;
  checkRisk: (
    kind: 'active-like' | 'active-friend' | 'story-share' | 'group-join',
  ) => Promise<{ allowed: boolean; reason: string | null }>;
  flushProgress: (force?: boolean) => Promise<void>;
  navigateSpa: (
    destination: FacebookSpaDestination,
    fallbackUrl: string,
    expectedUrlMatch?: RegExp,
  ) => ReturnType<typeof navigateViaFacebookUI>;
  exitMarketplaceItem: () => Promise<void>;
}

const safeParseUrl = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};
export const safeUrlPath = (url: string): string => safeParseUrl(url)?.pathname ?? '';
export const jitterCooldownMs = (mode: string): number =>
  mode === 'home'
    ? 16_000 + Math.floor(Math.random() * 18_000)
    : 6_000 + Math.floor(Math.random() * 8_000);
const jitterDetourMs = (baseSeconds?: number) =>
  Math.max(8_000, Math.round((baseSeconds ?? 25) * 1000 * (0.75 + Math.random() * 0.5)));
const parseKeywordList = (raw?: string) =>
  (raw ?? '')
    .split(/[,，\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
const tryClickWithHumanization = (
  ctx: Pick<BrowseSurfaceStepContext, 'lease' | 'humanization'>,
  label: string,
  selector: string,
): Promise<boolean> =>
  (ctx.humanization === 'off'
    ? clickSelector(ctx.lease, label, selector)
    : humanHoverAndClick(ctx.lease, label, selector)
  ).then(
    () => true,
    () => false,
  );
const isLikeVerified = (after: BrowsePage | null, beforeCount: number): boolean =>
  after?.likeTarget?.liked === true ||
  Boolean(after?.likeTarget && after.likeTarget.likeCount > beforeCount);
const pauseContinue = async (lease: BrowserSessionLease, ms: number): Promise<'continue'> => {
  await sleepAbortable(ms, lease.signal);
  return 'continue';
};

export async function handleFeedDetour(
  ctx: BrowseSurfaceStepContext,
  spec: Extract<Step, { type: 'feed' }>,
  detour: FeedDetourState,
): Promise<boolean> {
  const { lease, page, now } = ctx;
  const parsedPath = safeUrlPath(page.url);
  if (!parsedPath) return false;
  const isSearchPages = /^\/search\/pages\/?$/i.test(parsedPath);
  const isDetourTimeline = !isSearchPages && facebookFeedDetourURL(page.url);
  const detourDurationMs = detour.detourDurationMs ?? jitterDetourMs(spec.detourDwellSeconds);

  const markDetour = (url: string) => {
    detour.phase = 'detour';
    detour.detourUrl = url;
    detour.detourStartedAt = now;
    detour.detourDurationMs = jitterDetourMs(spec.detourDwellSeconds);
  };

  if (spec.feedMode === 'search_pages' && !detour.searchExhausted && spec.targetPages?.length) {
    const targets = spec.targetPages;
    const curIdx = detour.searchTargetIndex % targets.length;
    const activeTarget = targets[curIdx];
    const nextSearchTarget = async (skipCurrent: boolean) => {
      for (let i = 1; i <= targets.length; i++) {
        const nextIdx = (curIdx + i) % targets.length;
        const t = targets[nextIdx];
        if (!detour.failedSearchIndices.has(nextIdx) && t && (!skipCurrent || nextIdx !== curIdx)) {
          detour.searchTargetIndex = nextIdx;
          detour.phase = 'search';
          detour.detourStartedAt = undefined;
          detour.detourDurationMs = undefined;
          const searched = await performNaturalSearch(
            lease.execOp,
            () => lease.page,
            lease.guard,
            lease.signal,
            'global',
            t.name,
          ).catch(() => false);
          const u =
            searched && typeof lease.page.url === 'function'
              ? safeParseUrl(lease.page.url())
              : null;
          const onSearchPages = Boolean(
            u &&
            u.origin === 'https://www.facebook.com' &&
            /^\/search\/pages\/?$/i.test(u.pathname) &&
            u.searchParams.get('q')?.trim(),
          );
          if (!onSearchPages) await navigateBrowseUrl(lease, facebookSearchPagesURL(t.name));
          return true;
        }
      }
      return false;
    };
    const enterDetour = async (url: string) => {
      markDetour(url);
      await navigateBrowseUrl(lease, url);
      return true;
    };
    if (isSearchPages && activeTarget) {
      detour.searchEnteredAt ??= now;
      const searchElapsed = now - detour.searchEnteredAt;
      const matches = page.searchPageMatches ?? [];
      const tName = activeTarget.name.trim().toLowerCase();
      const tId = activeTarget.id?.trim().toLowerCase() ?? '';
      const matched =
        (tId ? matches.find((m) => m.id?.toLowerCase() === tId) : undefined) ??
        matches.find((m) => m.name.trim().toLowerCase() === tName) ??
        matches[0];
      if (matched && searchElapsed >= 1500 + Math.floor(Math.random() * 900)) {
        detour.searchEnteredAt = undefined;
        return enterDetour(matched.url);
      }
      if (!matched && searchElapsed >= 4500 + Math.floor(Math.random() * 1400)) {
        detour.searchEnteredAt = undefined;
        const direct = activeTarget.id?.trim() ? facebookPageDirectURL(activeTarget.id) : '';
        if (direct && facebookFeedDetourURL(direct)) return enterDetour(direct);
        detour.failedSearchIndices.add(curIdx);
        if (await nextSearchTarget(false)) return true;
        detour.searchExhausted = true;
        detour.phase = 'home';
        await ctx.navigateSpa('home', 'https://www.facebook.com/');
        return true;
      }
      return false;
    }
    if (isDetourTimeline) {
      detour.detourStartedAt ??= now;
      if (now - detour.detourStartedAt >= detourDurationMs && targets.length > 1)
        return nextSearchTarget(true);
      return false;
    }
  }

  if (isDetourTimeline) {
    detour.detourStartedAt ??= now;
    if (now - detour.detourStartedAt >= detourDurationMs) {
      detour.phase = 'home';
      detour.detourUrl = undefined;
      detour.detourStartedAt = undefined;
      detour.detourDurationMs = undefined;
      detour.lastDetourEndedAt = now;
      detour.nextDetourCooldownMs = jitterCooldownMs(spec.feedMode ?? 'home');
      await ctx.navigateSpa('home', 'https://www.facebook.com/');
      return true;
    }
    return false;
  }

  if (
    parsedPath === '/' &&
    ctx.dwell >= Math.min(ctx.dwellTargetMs, 1800 + Math.floor(Math.random() * 1400)) &&
    page.feedDetourTargets?.length &&
    !detour.evaluatedHomeContentIds.has(ctx.contentId)
  ) {
    if (detour.evaluatedHomeContentIds.size >= 128) detour.evaluatedHomeContentIds.clear();
    detour.evaluatedHomeContentIds.add(ctx.contentId);
    const mode = spec.feedMode ?? 'home';
    if (now - detour.lastDetourEndedAt < detour.nextDetourCooldownMs) return false;
    const ownId = ctx.accountId.trim();
    const unvisited = page.feedDetourTargets.filter(
      (t) =>
        !detour.visitedUrls.has(t.url) &&
        (!ownId || (!t.url.includes('id=' + ownId) && !t.url.endsWith('/' + ownId + '/'))),
    );
    const pick = <T>(arr: T[]) =>
      arr.length ? arr[Math.floor(Math.random() * arr.length)] : undefined;
    const [profiles, pagesList] = [
      unvisited.filter((t) => t.kind === 'profile'),
      unvisited.filter((t) => t.kind === 'page'),
    ];
    const pChance = (spec.randomProfileVisitChance ?? 0) / 100;
    const gChance = (spec.randomPageVisitChance ?? 0) / 100;
    const picked =
      mode === 'random_profile'
        ? pick(profiles)
        : mode === 'random_page'
          ? pick(pagesList)
          : profiles.length && pChance > 0 && Math.random() < pChance
            ? pick(profiles)
            : pagesList.length && gChance > 0 && Math.random() < gChance
              ? pick(pagesList)
              : undefined;
    if (picked) {
      markDetour(picked.url);
      if (detour.visitedUrls.size >= 64) detour.visitedUrls.clear();
      detour.visitedUrls.add(picked.url);
      if (ctx.humanization === 'off') {
        await navigateBrowseUrl(lease, picked.url);
        return true;
      }
      const escaped = picked.url.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await ctx.navigateSpa(
        {
          kind: 'selector',
          selector: `a[${FACEBOOK_DETOUR_LINK_ATTR}="${escaped}"]`,
          fallbackUrl: picked.url,
        },
        picked.url,
      );
      return true;
    }
  }
  return false;
}

export async function handleFriendsSurface(
  ctx: BrowseSurfaceStepContext,
  spec: Extract<Step, { type: 'friends' }>,
): Promise<'completed' | 'continue'> {
  const { lease, page, state } = ctx;
  const isAdd = spec.friendAction === 'add_suggested';
  const expectedCss = isAdd ? FACEBOOK_FRIEND_ADD_CSS : FACEBOOK_FRIEND_CONFIRM_CSS;
  const readFriendTarget = (p: BrowsePage) => ({
    css: isAdd ? p.friendAddCSS : p.friendConfirmCSS,
    count: isAdd ? (p.friendSuggestedCount ?? 0) : (p.friendPendingCount ?? 0),
  });
  const { css: btnCss, count: beforeCount } = readFriendTarget(page);
  if (
    btnCss === expectedCss &&
    ctx.dwell >= Math.min(ctx.dwellTargetMs, 2500) &&
    state.consecutiveFailedFriends < 3
  ) {
    const risk = await ctx.checkRisk('active-friend');
    if (!risk.allowed) {
      ctx.diag('BROWSE_FRIEND_DAILY_LIMIT_SKIP', {
        level: 'INFO',
        reason: risk.reason ?? 'DAILY_RISK_LIMIT',
        data: { friendAction: spec.friendAction },
      });
      await ctx.flushProgress(true);
      return 'completed';
    }
    const friendClickOk = await tryClickWithHumanization(
      ctx,
      isAdd ? 'friend-add' : 'friend-confirm',
      expectedCss,
    );
    let friendVerified = false;
    if (friendClickOk) {
      for (const waitMs of [900, 900]) {
        await sleepAbortable(waitMs, lease.signal);
        const afterFriend = await readBrowsePageSafely(lease);
        if (!afterFriend) continue;
        const afterTarget = readFriendTarget(afterFriend);
        if (
          afterFriend.contentKey !== page.contentKey ||
          afterTarget.css !== expectedCss ||
          afterTarget.count < beforeCount
        ) {
          friendVerified = true;
          break;
        }
      }
    }
    if (friendVerified) {
      state.consecutiveFailedFriends = 0;
      state.accepted =
        spec.acceptMode === 'count'
          ? Math.min(spec.maxAccepts, state.accepted + 1)
          : state.accepted + 1;
      await ctx.flushProgress(true);
      if (spec.acceptMode === 'count' && state.accepted >= spec.maxAccepts) return 'completed';
    } else {
      const fails = (state.consecutiveFailedFriends += 1);
      ctx.diag('BROWSE_FRIEND_ACTION_UNVERIFIED', {
        level: 'WARN',
        reason: friendClickOk ? 'POST_CLICK_STATE_UNCHANGED' : 'CLICK_FAILED',
        data: { friendAction: spec.friendAction, beforeCount, consecutiveFailedFriends: fails },
      });
      if (fails >= 3) {
        ctx.diag('BROWSE_FRIENDS_ENDED_EARLY', {
          level: 'WARN',
          reason: 'CONSECUTIVE_FRIEND_FAILURES',
          data: { accepted: state.accepted, consecutiveFailedFriends: fails },
        });
        await ctx.flushProgress(true);
        return 'completed';
      }
      await humanSmoothScroll(lease, 260 + Math.floor(Math.random() * 140), {
        allowBacktrack: false,
      });
    }
    state.dwellContentId = '';
    return pauseContinue(lease, 900);
  }
  if (
    (page.contentKey === 'FRIENDS_REQUESTS_EXHAUSTED' ||
      page.contentKey === 'FRIENDS_SUGGESTIONS_EXHAUSTED') &&
    ctx.dwell >= 6000 &&
    ctx.dwellObservations >= 2
  ) {
    state.cursor = FRIENDS_EXHAUSTED_CURSOR;
    await ctx.flushProgress(true);
    return 'completed';
  }
  return pauseContinue(lease, 1200);
}

export async function handleGroupsSurface(
  ctx: BrowseSurfaceStepContext,
  groupsState: GroupsStepState,
): Promise<'continue' | 'proceed'> {
  const { lease, page, now, state } = ctx;
  for (const g of page.joinedGroups ?? []) {
    const k = g.id.toLowerCase();
    if (!groupsState.knownJoinedGroups.has(k)) groupsState.knownJoinedGroups.set(k, g);
  }
  const curPath = safeUrlPath(page.url);
  const onDiscover = /^\/groups\/discover\/?$/i.test(curPath);
  const onJoins = /^\/groups\/joins\/?$/i.test(curPath);
  const phaseElapsed = now - groupsState.phaseStartedAt;

  const navSleep = (dest: FacebookSpaDestination, url: string, ms = 1000) =>
    ctx.navigateSpa(dest, url).then(() => pauseContinue(lease, ms));
  const switchPhase = (phase: 'discover' | 'feed', phaseDwellMs: number) => {
    groupsState.phase = phase;
    groupsState.phaseStartedAt = now;
    groupsState.phaseDwellMs = phaseDwellMs;
    return navSleep(
      phase === 'discover' ? 'groups_discover' : 'groups',
      phase === 'discover'
        ? 'https://www.facebook.com/groups/discover/'
        : 'https://www.facebook.com/groups/feed/',
    );
  };

  if (
    groupsState.phase === 'feed' &&
    groupsState.mode === 'mixed' &&
    phaseElapsed >= groupsState.phaseDwellMs
  ) {
    if (groupsState.visitTarget > 0) {
      groupsState.phase = 'my_groups';
      groupsState.phaseStartedAt = now;
      groupsState.phaseDwellMs = 16_000 + Math.floor(Math.random() * 14_000);
    } else if (groupsState.maxJoins > 0 && state.joinedGroups < groupsState.maxJoins) {
      return switchPhase('discover', 30_000);
    }
  }

  if (groupsState.phase === 'my_groups') {
    const needMoreGroups = groupsState.visitedGroupIds.size < groupsState.visitTarget;
    const nextGroup = [...groupsState.knownJoinedGroups.values()].find(
      (g) => !groupsState.visitedGroupIds.has(g.id.toLowerCase()),
    );
    const onSpecificGroup = /^\/groups\/(?!feed|discover|joins)[^/]+\/?$/i.test(curPath);
    if (
      needMoreGroups &&
      nextGroup &&
      (!onSpecificGroup || phaseElapsed >= groupsState.phaseDwellMs)
    ) {
      groupsState.visitedGroupIds.add(nextGroup.id.toLowerCase());
      groupsState.phaseStartedAt = now;
      groupsState.phaseDwellMs = 18_000 + Math.floor(Math.random() * 14_000);
      state.dwellContentId = '';
      const dest: FacebookSpaDestination = {
        kind: 'group_target',
        groupId: nextGroup.id,
        groupName: nextGroup.name,
        directUrl: nextGroup.url,
      };
      return navSleep(dest, nextGroup.url, 1100);
    }
    if (needMoreGroups && !nextGroup && !groupsState.checkedJoinsPage && !onJoins) {
      groupsState.checkedJoinsPage = true;
      return navSleep('groups_joins', 'https://www.facebook.com/groups/joins/', 1100);
    }
    if (
      (!needMoreGroups || !nextGroup) &&
      (phaseElapsed >= groupsState.phaseDwellMs || !onSpecificGroup)
    ) {
      if (
        groupsState.mode === 'mixed' &&
        groupsState.maxJoins > 0 &&
        state.joinedGroups < groupsState.maxJoins
      ) {
        return switchPhase('discover', 35_000);
      }
      return switchPhase('feed', 24_000);
    }
  }

  if (groupsState.phase === 'discover') {
    if (!onDiscover) {
      return navSleep('groups_discover', 'https://www.facebook.com/groups/discover/');
    }
    if (page.hasMembershipQuestionsDialog) {
      await lease
        .execOp('dismiss-group-questions', () => lease.page.keyboard.press('Escape'))
        .catch(() => {});
      return pauseContinue(lease, 500);
    }
    if (
      groupsState.maxJoins > 0 &&
      state.joinedGroups < groupsState.maxJoins &&
      groupsState.discoverAttempts < groupsState.maxJoins + 3 &&
      page.groupJoinCSS === FACEBOOK_GROUP_JOIN_CSS &&
      ctx.dwell >= 1500
    ) {
      const joinRisk = await ctx.checkRisk('group-join');
      if (!joinRisk.allowed) {
        ctx.diag('BROWSE_GROUP_JOIN_DAILY_LIMIT_SKIP', {
          reason: joinRisk.reason ?? 'DAILY_RISK_LIMIT',
        });
        groupsState.discoverAttempts = groupsState.maxJoins + 3;
      } else {
        groupsState.discoverAttempts += 1;
        const joinClickOk = await tryClickWithHumanization(
          ctx,
          'group-join',
          FACEBOOK_GROUP_JOIN_CSS,
        );
        await sleepAbortable(1400, lease.signal);
        const afterJoin = await readBrowsePageSafely(lease);
        if (afterJoin?.hasMembershipQuestionsDialog || afterJoin?.blocked) {
          if (afterJoin.dialogDismissCSS === FACEBOOK_BROWSE_DIALOG_DISMISS_CSS) {
            await clickSelector(
              lease,
              'dismiss-group-questions',
              FACEBOOK_BROWSE_DIALOG_DISMISS_CSS,
            ).catch(() => {});
          }
          await safeCloseTopDialog(lease);
          ctx.diag('BROWSE_GROUP_JOIN_QUESTIONS_SKIPPED');
          await sleepAbortable(600, lease.signal);
        } else if (
          joinClickOk &&
          afterJoin &&
          ((afterJoin.groupJoinCandidateCount ?? 0) < (page.groupJoinCandidateCount ?? 0) ||
            afterJoin.groupJoinCSS !== FACEBOOK_GROUP_JOIN_CSS ||
            afterJoin.contentKey !== page.contentKey)
        ) {
          state.joinedGroups += 1;
          await ctx.flushProgress(true);
          ctx.diag('BROWSE_GROUP_JOIN_CONFIRMED', {
            data: { joinedGroups: state.joinedGroups, maxJoins: groupsState.maxJoins },
          });
        }
        await humanSmoothScroll(lease, 340 + Math.floor(Math.random() * 220), {
          allowBacktrack: false,
        });
        state.dwellContentId = '';
        return pauseContinue(lease, 1800 + Math.floor(Math.random() * 1200));
      }
    }
    if (
      groupsState.mode === 'mixed' &&
      (state.joinedGroups >= groupsState.maxJoins ||
        groupsState.discoverAttempts >= groupsState.maxJoins + 3 ||
        phaseElapsed >= groupsState.phaseDwellMs)
    ) {
      return switchPhase('feed', 30_000);
    }
  }
  return 'proceed';
}

export async function handleMarketplaceSurface(
  ctx: BrowseSurfaceStepContext,
): Promise<'continue' | 'proceed'> {
  const { lease, page, humanization, contentId, dwell, state } = ctx;
  const detail = facebookMarketplaceItemURL(page.url);
  if (detail) {
    state.viewedMarketplaceItems.add(detail);
    if (humanization !== 'off' && !state.evaluatedMicroIds.has(contentId)) {
      state.evaluatedMicroIds.add(contentId);
      if (Math.random() < (humanization === 'standard' ? 0.22 : 0.08)) {
        await peekMarketplaceCategoryOrGallery(lease, 'gallery');
      }
    }
    const itemDwellTarget = page.recommendedDwellMs ?? 4_500 + Math.floor(Math.random() * 5_500);
    if (dwell >= itemDwellTarget) {
      await ctx.exitMarketplaceItem();
      return pauseContinue(lease, 850 + Math.floor(Math.random() * 700));
    }
    return 'proceed';
  }
  if (
    humanization !== 'off' &&
    !state.evaluatedMicroIds.has(contentId) &&
    (page.marketplaceCategories?.length ?? 0) > 0
  ) {
    state.evaluatedMicroIds.add(contentId);
    if (Math.random() < (humanization === 'standard' ? 0.14 : 0.05)) {
      await peekMarketplaceCategoryOrGallery(lease, 'category');
      return pauseContinue(lease, 900);
    }
  }
  const candidates = (page.marketplaceItems ?? []).filter(
    (item) => facebookMarketplaceItemURL(item) === item && !state.viewedMarketplaceItems.has(item),
  );
  const listDwellTarget = page.recommendedDwellMs ?? 3_500 + Math.floor(Math.random() * 4_000);
  if (candidates.length === 0 && dwell >= Math.min(listDwellTarget, 2_500)) {
    await humanSmoothScroll(lease, 460 + Math.floor(Math.random() * 220), {
      allowBacktrack: false,
    });
    state.dwellContentId = '';
    return pauseContinue(lease, 850);
  }
  if (candidates.length > 0 && dwell >= listDwellTarget) {
    const nextItem = candidates[Math.floor(Math.random() * candidates.length)];
    if (nextItem) {
      const itemPath = safeUrlPath(nextItem);
      await ctx.navigateSpa(
        itemPath
          ? {
              kind: 'selector',
              selector: `a[href*="${itemPath}"]`,
              fallbackUrl: nextItem,
              expectedUrlMatch: /\/marketplace\/item\/\d+/,
            }
          : 'marketplace',
        nextItem,
      );
      return pauseContinue(lease, 900 + Math.floor(Math.random() * 700));
    }
  }
  return 'proceed';
}

export async function handleBrowseLike(
  ctx: BrowseSurfaceStepContext,
): Promise<'continue' | 'proceed'> {
  const { spec, page, lease, store, contentId, now, state } = ctx;
  if (
    state.browserLikeLimited ||
    (spec.type !== 'feed' && spec.type !== 'video' && spec.type !== 'groups') ||
    spec.maxLikes <= 0 ||
    state.likes >= spec.maxLikes ||
    ctx.dwell <
      Math.min(Math.round(ctx.dwellTargetMs * 0.5), 1400 + Math.floor(Math.random() * 600)) ||
    (page.contentKey && state.evaluatedLikeIds.has(contentId))
  )
    return 'proceed';

  const emitGateLog = (data: Record<string, unknown>) => {
    if (state.gateLogsEmitted >= 8) return;
    state.gateLogsEmitted += 1;
    ctx.diag('BROWSE_LIKE_GATE', { data });
  };
  if (state.evaluatedLikeIds.size >= 256) state.evaluatedLikeIds.clear();
  if (page.contentKey) state.evaluatedLikeIds.add(contentId);
  if (!page.contentKey || page.likeTarget?.css !== FACEBOOK_BROWSE_LIKE_CSS) {
    emitGateLog({
      url: page.url,
      hasContentKey: Boolean(page.contentKey),
      hasLikeTargetCss: page.likeTarget?.css === FACEBOOK_BROWSE_LIKE_CSS,
      liked: page.likeTarget?.liked ?? null,
      likeCount: page.likeTarget?.likeCount ?? null,
      sponsored: page.likeTarget?.sponsored ?? null,
    });
    return 'proceed';
  }
  if (state.likeSkipCandidatesRemaining > 0) {
    state.likeSkipCandidatesRemaining -= 1;
    return 'proceed';
  }
  if (now < state.likeCooldownUntil || now - state.lastLikeAt < state.nextLikeGapMs)
    return 'proceed';

  const target = page.likeTarget;
  const { liked, likeCount, sponsored } = target;
  const sponsoredOk = !((spec.skipSponsored ?? true) && sponsored);
  const countOk = likeCount >= spec.minLikeCount;
  const textLower = target.text.toLowerCase();
  const [inc, exc] = [
    parseKeywordList(spec.includeKeywords),
    parseKeywordList(spec.excludeKeywords),
  ];
  const includeOk = inc.length === 0 || inc.some((kw) => textLower.includes(kw));
  const excludeOk = exc.length === 0 || !exc.some((kw) => textLower.includes(kw));
  const notLiked = !liked && !(await store.tasks.hasAccountLiked(lease.accountId, contentId));
  const rolled = Math.random() < (spec.likeProbability ?? 35) / 100;
  emitGateLog({
    likes: state.likes,
    maxLikes: spec.maxLikes,
    likeCount,
    minLikeCount: spec.minLikeCount,
    liked,
    sponsored,
    sponsoredOk,
    countOk,
    includeOk,
    excludeOk,
    notLiked,
    rolled,
  });
  if (!(sponsoredOk && countOk && includeOk && excludeOk && notLiked && rolled)) return 'proceed';

  const cap = await ctx.checkRisk('active-like');
  if (!cap.allowed) {
    state.browserLikeLimited = true;
    ctx.diag('BROWSE_LIKE_DAILY_LIMIT_SKIP', { reason: cap.reason ?? undefined });
    return 'proceed';
  }

  state.lastLikeAt = now;
  state.nextLikeGapMs = 6_500 + Math.floor(Math.random() * 5_500);
  let clickErr: string | null = null;
  const clickOpts = { skipScrollIntoView: spec.type === 'video' };
  const reactionUsed = await (
    ctx.humanization === 'off'
      ? clickSelector(lease, 'browse-like', FACEBOOK_BROWSE_LIKE_CSS, clickOpts).then(() => 'like')
      : performMixedReactionLike(
          lease,
          FACEBOOK_BROWSE_LIKE_CSS,
          spec.mixedReactions ?? true,
          clickOpts,
        ).then((r) => r.usedReaction)
  ).catch((err) => {
    clickErr = err instanceof Error ? err.message : String(err ?? '');
    return 'like';
  });

  const pollDelays = clickErr ? [600] : [900, 850, 850];
  let after: BrowsePage | null = null;
  let verified = false;
  for (const pollMs of pollDelays) {
    await sleepAbortable(pollMs, lease.signal);
    after = await readBrowsePageSafely(lease);
    verified = isLikeVerified(after, likeCount);
    if (verified) break;
  }
  if (verified) {
    await store.tasks.recordAccountLike(lease.accountId, contentId);
    state.likes += 1;
    state.consecutiveFailedLikes = 0;
    ctx.diag('BROWSE_LIKE_CONFIRMED', {
      data: {
        likes: state.likes,
        maxLikes: spec.maxLikes,
        observedLikeCount: likeCount,
        reaction: reactionUsed,
      },
    });
    await ctx.flushProgress(true);
  } else {
    state.consecutiveFailedLikes += 1;
    const afterTarget = after?.likeTarget;
    ctx.diag('BROWSE_LIKE_UNVERIFIED', {
      level: 'WARN',
      reason: clickErr ?? 'POST_CLICK_STATE_UNCHANGED',
      data: {
        beforeLiked: liked,
        beforeLikeCount: likeCount,
        afterLiked: afterTarget?.liked ?? null,
        afterLikeCount: afterTarget?.likeCount ?? null,
        afterHasLikeTarget: Boolean(afterTarget),
        afterHasVideo: Boolean(after?.video),
        afterVisibleVideos: after?.structure?.visibleVideos ?? null,
        afterBlocked: after?.blocked ?? null,
        afterUrl: after?.url ?? null,
        afterContentKeySame: after ? after.contentKey === page.contentKey : null,
        consecutiveFailedLikes: state.consecutiveFailedLikes,
      },
    });
    if (state.consecutiveFailedLikes >= 3) {
      state.likeCooldownUntil = Date.now() + 60_000;
      state.likeSkipCandidatesRemaining = 2;
      state.consecutiveFailedLikes = 0;
      ctx.diag('BROWSE_LIKE_COOLDOWN', {
        level: 'WARN',
        reason: 'CONSECUTIVE_LIKE_FAILURES',
        data: { cooldownMs: 60_000, skipCandidates: 2 },
      });
    }
  }
  return 'continue';
}
