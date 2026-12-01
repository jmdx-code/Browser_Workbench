import type {
  BluestacksBumperRunnerPort,
  BsDirectPostInput,
} from '../application/bluestacks/bs-types.js';
import type { CompatibleRepository } from '../domain/persistence.js';
import {
  extractOcrReadableText,
  hasUnsupportedOcrScript,
  resolveEffectiveBsAccountId,
} from '../shared/bluestacks.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import { inferBumperSourceMode, isDirectFacebookPostUrl } from '../shared/google-sheets.js';
import {
  isLocalAvatar,
  isPlaceholderTargetName,
  type BumperScope,
  type BumperSettings,
  type BumperTarget,
} from '../shared/group-bumper.js';
import {
  buildFbLitePageUrl,
  createScreenOps,
  returnToFbLiteHome,
  sha256NumericId,
  type BluestacksDeviceManager,
} from './bluestacks-device-manager.js';
import type { StoryShareState } from './bluestacks-device/story-share-helper.js';
import {
  detectHomeTabBar,
  extractActionBars,
  extractPostCards,
  getRegionSignature,
  makeCanonicalRect,
  resolveSharePostUrl,
  signatureSimilarity,
  type LitePostActionBar,
  type LiteXmlNode,
  type OcrRecognizer,
} from './bluestacks-vision.js';
import {
  isFatalDeviceOrStopError,
  performDirectPostBarInteraction,
  type BluestacksBumperContext,
  type BluestacksBumperRunnerRepo,
  type BluestacksTargetAvatarUpdater,
} from './bluestacks-bumper-runner/bumper-bar-actions.js';
import {
  buildGroupUrl,
  buildPlaceholderTarget,
  decodeGroupIdFromUrl,
  enterAndVerifyGroup,
  enterAndVerifyPage,
  extractPostMatchTokens,
  matchPageTimelinePost,
  matchPostTarget,
  openBumperFeedScreen,
  openPageGroupFeed,
  recoverToFeedIfNeeded,
  runInstByCtx,
  scrollCardToActionBar,
  shuffleItems,
  switchGroupSortToNewest,
} from './bluestacks-bumper-runner/bumper-nav-and-match.js';
import { runFeedBumperFlow } from './bluestacks-bumper-runner/feed-bumper-runner.js';

export * from './bluestacks-bumper-runner/bumper-bar-actions.js';
export * from './bluestacks-bumper-runner/bumper-nav-and-match.js';

type PreparedDirectPost = {
  post: BsDirectPostInput;
  sourceMode: BumperScope;
  normalizedPostId: string;
  matchTokens: Set<string>;
};

const pushToBucket = (
  map: Map<string, PreparedDirectPost[]>,
  key: string,
  item: PreparedDirectPost,
): void => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

export class BluestacksGroupBumperRunner {
  private readonly postClaims = new Set<string>();
  private readonly commentClaims = new Set<string>();
  constructor(
    private readonly repo: CompatibleRepository<BluestacksBumperRunnerRepo>,
    private readonly targetAvatarUpdater: BluestacksTargetAvatarUpdater,
    public readonly devices: BluestacksDeviceManager,
    private readonly ocr: OcrRecognizer,
  ) {}
  private context = (): BluestacksBumperContext => ({
    repo: this.repo,
    targetAvatarUpdater: this.targetAvatarUpdater,
    devices: this.devices,
    ocr: this.ocr,
    postClaims: this.postClaims,
    commentClaims: this.commentClaims,
  });
  runDirectPosts: NonNullable<BluestacksBumperRunnerPort['runDirectPosts']> = async (
    instanceId,
    posts,
    settings,
    commentPool,
    signal,
    callbacks,
    options,
  ) => {
    const ctx = this.context();
    const { status } = callbacks;
    status('正在校验蓝蝶账号与连接…');
    const inst = await ctx.devices.ensureReadyAndLoggedIn(instanceId, signal),
      ops = createScreenOps(ctx.devices, ctx.ocr, inst, signal),
      accountId = resolveEffectiveBsAccountId(inst);
    ops.guard();
    let bumped = 0,
      attempted = 0,
      riskStopTriggered = false,
      liveDisabled = false,
      lastMediaSound: boolean | null = null;
    const stoppedMode = new Set<BumperScope>();
    let liveGroupSettings = settings;
    let livePageSettings = options?.pageSettings ?? settings;
    let liveGroupBumpMode = options?.groupBumpMode ?? 'time_sort';
    let liveGroupFallback = options?.groupFallbackToDirect !== false;
    let livePageBumpMode = options?.pageBumpMode ?? 'page_timeline';
    let livePageFallback = options?.pageFallbackToDirect !== false;
    let liveUseSeparatePageComments = Boolean(
      options?.useSeparatePageComments && options.pageCommentPool,
    );
    let liveIsPostStillNeeded:
      ((postCode: string, postKind: 'group' | 'page') => Promise<boolean> | boolean) | undefined;
    let localGroupComments = [...commentPool];
    let localPageComments = liveUseSeparatePageComments
      ? [...(options?.pageCommentPool ?? [])]
      : localGroupComments;
    let lastSyncedGroupPoolKey = JSON.stringify(commentPool);
    let lastSyncedPagePoolKey = JSON.stringify(options?.pageCommentPool ?? commentPool);
    const knownPageById = new Map<string, BumperTarget>();
    for (const p of options?.knownPages ?? []) {
      const k = p.id.trim().toLowerCase();
      if (k) knownPageById.set(k, p);
    }
    const buildEnrichedPageTarget = (pageId: string, fallbackName: string): BumperTarget => {
      const cleanId = pageId.trim();
      const known = knownPageById.get(cleanId.toLowerCase());
      if (!known) return buildPlaceholderTarget(cleanId, fallbackName || cleanId);
      const resolvedName =
        known.name && !isPlaceholderTargetName(known.name, known.id)
          ? known.name
          : fallbackName || known.name || cleanId;
      return { ...known, name: resolvedName };
    };
    const isReliablePreFilterCandidate = (t: BumperTarget): boolean => {
      if (isLocalAvatar(t.avatarUrl)) return true;
      if (isPlaceholderTargetName(t.name, t.id)) return false;
      return !hasUnsupportedOcrScript(t.name) || extractOcrReadableText(t.name).length >= 10;
    };
    const refreshLiveConfig = async (): Promise<boolean> => {
      if (!options?.resolveLiveConfig) return !liveDisabled;
      const live = await options.resolveLiveConfig().catch(() => null);
      if (!live) return !liveDisabled;
      if (!live.enabled) {
        liveDisabled = true;
        return false;
      }
      liveGroupSettings = live.settings;
      livePageSettings = live.pageSettings;
      liveGroupBumpMode = live.groupBumpMode;
      liveGroupFallback = live.groupFallbackToDirect;
      livePageBumpMode = live.pageBumpMode;
      livePageFallback = live.pageFallbackToDirect;
      liveUseSeparatePageComments = live.useSeparatePageComments;
      liveIsPostStillNeeded = live.isPostStillNeeded;
      const nextGroupKey = JSON.stringify(live.commentPool);
      if (nextGroupKey !== lastSyncedGroupPoolKey) {
        lastSyncedGroupPoolKey = nextGroupKey;
        localGroupComments = [...live.commentPool];
        if (!liveUseSeparatePageComments) localPageComments = localGroupComments;
      }
      const rawPagePool = liveUseSeparatePageComments ? live.pageCommentPool : live.commentPool;
      const nextPageKey = JSON.stringify(rawPagePool);
      if (
        nextPageKey !== lastSyncedPagePoolKey ||
        (!liveUseSeparatePageComments && nextGroupKey === lastSyncedGroupPoolKey)
      ) {
        lastSyncedPagePoolKey = nextPageKey;
        localPageComments = liveUseSeparatePageComments
          ? [...live.pageCommentPool]
          : localGroupComments;
      }
      return true;
    };
    const activeSettingsFor = (mode: BumperScope): BumperSettings =>
      mode === 'page' ? livePageSettings : liveGroupSettings;
    const activeCommentsFor = (mode: BumperScope): string[] =>
      mode === 'page' && liveUseSeparatePageComments ? localPageComments : localGroupComments;
    const shareState: StoryShareState = {
      enabled: inst.identityType !== 'page',
      probability: liveGroupSettings.shareToStoryProbability ?? 0,
      limitHit: false,
    };
    const syncSoundFor = async (effSettings: BumperSettings) => {
      const wantSound = Boolean(effSettings.enableSound);
      if (wantSound !== lastMediaSound && typeof ctx.devices.setMediaSoundEnabled === 'function') {
        await ctx.devices.setMediaSoundEnabled(ops.serial, wantSound, signal).catch(() => {});
        lastMediaSound = wantSound;
      }
      return wantSound;
    };
    const checkPostEligible = async (
      item: PreparedDirectPost,
      effSettings: BumperSettings,
    ): Promise<boolean> => {
      if (liveDisabled || stoppedMode.has(item.sourceMode)) return false;
      if (liveIsPostStillNeeded) {
        const postKey = item.post.postCode || item.normalizedPostId;
        const stillNeeded = await Promise.resolve(
          liveIsPostStillNeeded(postKey, item.sourceMode),
        ).catch(() => true);
        if (!stillNeeded) return false;
      }
      const q = await ctx.repo.eligibility(
        accountId,
        instanceId,
        item.normalizedPostId,
        Date.now(),
        item.sourceMode,
      );
      if (q.today >= effSettings.dailyMaxLikesPerAccount) {
        status(`今日顶贴已达上限 (${q.today}/${effSettings.dailyMaxLikesPerAccount})`);
        stoppedMode.add(item.sourceMode);
        return false;
      }
      if (!q.allowed) {
        if (q.riskLimitReason) {
          status(q.riskLimitReason);
          riskStopTriggered = true;
        }
        return false;
      }
      return true;
    };
    const interactWithMatchedPost = async (
      item: PreparedDirectPost,
      bar: LitePostActionBar,
      xml: LiteXmlNode | null,
      png: Buffer,
      headerBottomY: number,
      headerOnScreen: boolean,
    ): Promise<boolean> => {
      if (!(await refreshLiveConfig())) return false;
      const effSettings = activeSettingsFor(item.sourceMode);
      const activeComments = activeCommentsFor(item.sourceMode);
      const usedPagePool = item.sourceMode === 'page' && liveUseSeparatePageComments;
      if (!(await checkPostEligible(item, effSettings))) return false;
      const wantSound = await syncSoundFor(effSettings);
      const res = await performDirectPostBarInteraction({
        ctx,
        ops,
        inst,
        accountId,
        instanceId,
        post: item.post,
        sourceMode: item.sourceMode,
        normalizedPostId: item.normalizedPostId,
        bar,
        xml,
        png,
        headerBottomY,
        headerOnScreen,
        effSettings,
        activeComments,
        usedPagePool,
        shareState,
        wantSound,
        status,
        onPostDone: callbacks.onPostDone,
      });
      if (res.bumped) bumped++;
      return res.acted;
    };
    const emitDirectSkipped = (
      reason: string,
      item: PreparedDirectPost,
      isFallback: boolean,
      errorMessage?: string,
    ) =>
      devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_DIRECT_SKIPPED', {
        reason,
        data: {
          instanceId,
          postId: item.normalizedPostId,
          sourceMode: item.sourceMode,
          isFallback,
          ...(errorMessage ? { errorMessage } : {}),
        },
      });
    const bumpSinglePostDirect = async (
      item: PreparedDirectPost,
      isFallback = false,
    ): Promise<void> => {
      ops.guard();
      if (!(await refreshLiveConfig())) {
        emitDirectSkipped('live_disabled', item, isFallback);
        return;
      }
      const effSettings = activeSettingsFor(item.sourceMode);
      if (!(await checkPostEligible(item, effSettings))) {
        emitDirectSkipped('not_eligible', item, isFallback);
        return;
      }
      attempted++;
      status(
        `${isFallback ? '云表兜底直达' : '云表直达顶贴'} · ${item.post.pageName || item.post.groupName || item.post.postId}`,
      );
      try {
        let { xml, png } = await openBumperFeedScreen(
          ctx,
          ops,
          inst,
          item.post.postUrl,
          2600,
          signal,
        );
        if (detectHomeTabBar(xml)) {
          emitDirectSkipped('home_tab_bar', item, isFallback);
          return;
        }
        const screenText = await ops
          .ocr(png, makeCanonicalRect(40, 180, 860, 1180))
          .catch(() => '');
        if (
          /此内容目前无法查看|无法查看此内容|contentisn'?tavailable|内容不可用|贴文已删除|linkmaybebroken/i.test(
            screenText,
          )
        ) {
          emitDirectSkipped('content_unavailable', item, isFallback);
          return;
        }
        let bar = extractActionBars(xml)[0] ?? null;
        for (let swStep = 0; swStep < 3 && !bar; swStep++) {
          await ops.swipe(115, 1180, 115, 640, 520, 1400);
          ({ xml, png } = await ops.capture());
          if (detectHomeTabBar(xml)) {
            emitDirectSkipped('home_tab_bar', item, isFallback);
            return;
          }
          bar = extractActionBars(xml)[0] ?? null;
        }
        if (!bar) {
          emitDirectSkipped('no_action_bar', item, isFallback);
          await ops.captureFailureEvidence?.(
            'bumper-direct-no-bar',
            `直达顶贴未找到操作栏: ${item.post.postId}`,
            { xml, png, ocrText: screenText },
          );
          return;
        }
        const firstHeader = extractPostCards(xml)[0]?.header;
        await interactWithMatchedPost(
          item,
          bar,
          xml,
          png,
          firstHeader ? firstHeader.bounds.y2 : 106,
          Boolean(firstHeader),
        );
      } catch (err) {
        if (isFatalDeviceOrStopError(err, signal)) throw err;
        const errText = err instanceof Error ? err.message : String(err);
        emitDirectSkipped('error', item, isFallback, errText.slice(0, 160));
      }
    };
    const runDirectBucket = async (
      items: PreparedDirectPost[],
      mode: BumperScope,
      isFallback: boolean,
    ): Promise<void> => {
      for (const item of items) {
        if (liveDisabled || riskStopTriggered || stoppedMode.has(mode)) break;
        await bumpSinglePostDirect(item, isFallback);
      }
    };
    const scanFeedForBucket = async (
      pending: PreparedDirectPost[],
      expectedFeedUrl: string,
      fallbackTargetId: string,
      sourceMode: BumperScope,
      isTimeSortGroup: boolean,
      label: string,
      preFilter?: { pageTarget?: BumperTarget; allowGroupAuthorFilter?: boolean },
    ): Promise<PreparedDirectPost[]> => {
      const remaining = [...pending];
      const seenCardSigs: Float32Array[] = [];
      const maxScrolls = 8;
      let emptyScrolls = 0;
      for (
        let scrollIdx = 0;
        scrollIdx < maxScrolls && remaining.length > 0 && emptyScrolls < 3;
        scrollIdx++
      ) {
        ops.guard();
        if (!(await refreshLiveConfig())) break;
        if (stoppedMode.has(sourceMode) || riskStopTriggered) break;
        status(`正在${label}扫描匹配贴文 (${scrollIdx + 1}/${maxScrolls})…`);
        const { xml, png, reopened } = await recoverToFeedIfNeeded(ops, expectedFeedUrl, status);
        if (reopened && isTimeSortGroup) await switchGroupSortToNewest(ops);
        const cards = extractPostCards(xml);
        let newCardsInScroll = 0,
          scrolledDuringCards = false;
        for (
          let cardIdx = 0;
          cardIdx < cards.length && remaining.length > 0 && !scrolledDuringCards;
          cardIdx++
        ) {
          ops.guard();
          if (liveDisabled || stoppedMode.has(sourceMode) || riskStopTriggered) break;
          const card = cards[cardIdx];
          if (!card) continue;
          const bodyProbeY1 = Math.max(108, Math.min(1440, card.header.bounds.y2 - 24)),
            bodyProbeY2 = Math.min(1520, card.header.bounds.y2 + 164),
            cardSig =
              bodyProbeY2 - bodyProbeY1 >= 48
                ? await getRegionSignature(
                    png,
                    makeCanonicalRect(18, bodyProbeY1, 882, bodyProbeY2),
                  )
                : null;
          if (cardSig && seenCardSigs.some((prev) => signatureSimilarity(cardSig, prev) >= 0.988))
            continue;
          if (cardSig) seenCardSigs.push(cardSig);
          newCardsInScroll++;
          if (sourceMode === 'page' && preFilter?.pageTarget) {
            if (isReliablePreFilterCandidate(preFilter.pageTarget)) {
              const authorMatch = await matchPageTimelinePost(
                ctx,
                png,
                card,
                preFilter.pageTarget,
                inst.accountName,
              );
              if (!authorMatch) continue;
            }
          } else if (sourceMode === 'group' && preFilter?.allowGroupAuthorFilter) {
            const byPage = new Map<string, BumperTarget>();
            let allHavePageId = true;
            for (const cand of remaining) {
              const pid = cand.post.pageId.trim();
              if (!pid || pid === '-') {
                allHavePageId = false;
                break;
              }
              if (!byPage.has(pid.toLowerCase())) {
                byPage.set(pid.toLowerCase(), buildEnrichedPageTarget(pid, cand.post.pageName));
              }
            }
            const pageCands = [...byPage.values()];
            if (
              allHavePageId &&
              pageCands.length > 0 &&
              pageCands.every(isReliablePreFilterCandidate)
            ) {
              const authorMatch = await matchPostTarget(ctx, png, card, pageCands, false);
              if (!authorMatch) continue;
            }
          }
          const moreBounds = card.header.moreMenuBounds;
          if (!moreBounds) continue;
          let rawClipUrl: string | null = null;
          try {
            rawClipUrl = await ctx.devices.copyLinkFromMoreMenu(
              inst.serial,
              moreBounds,
              inst.fbWidth,
              inst.fbHeight,
              signal,
            );
          } catch (linkErr) {
            if (isFatalDeviceOrStopError(linkErr, signal)) throw linkErr;
          }
          if (!rawClipUrl) continue;
          const resolved = await resolveSharePostUrl(rawClipUrl, fallbackTargetId, sourceMode);
          const clipTokens = new Set<string>([
            ...extractPostMatchTokens('', rawClipUrl),
            ...extractPostMatchTokens(resolved.postId, resolved.postUrl),
          ]);
          const matchedIdx = remaining.findIndex((cand) => {
            for (const tok of cand.matchTokens) {
              if (clipTokens.has(tok)) return true;
            }
            return false;
          });
          if (matchedIdx < 0) continue;
          const [matchedItem] = remaining.splice(matchedIdx, 1);
          if (!matchedItem) continue;
          const aligned = await scrollCardToActionBar(
            ops,
            card,
            xml,
            png,
            expectedFeedUrl,
            status,
            isTimeSortGroup,
          );
          if (!card.actionBar) scrolledDuringCards = true;
          if (aligned.bar) {
            attempted++;
            await interactWithMatchedPost(
              matchedItem,
              aligned.bar,
              aligned.xml,
              aligned.png,
              aligned.headerBottomY,
              aligned.headerOnScreen,
            );
          } else if (sourceMode === 'group' ? liveGroupFallback : livePageFallback) {
            remaining.push(matchedItem);
          }
          if (aligned.reopenedAndSorted) break;
        }
        if (
          remaining.length === 0 ||
          liveDisabled ||
          stoppedMode.has(sourceMode) ||
          riskStopTriggered
        )
          break;
        if (scrolledDuringCards) {
          emptyScrolls = 0;
          continue;
        }
        emptyScrolls = newCardsInScroll === 0 ? emptyScrolls + 1 : 0;
        if (emptyScrolls >= 3) break;
        await ops.swipe(
          115,
          1220 + Math.floor(Math.random() * 60),
          115,
          440 + Math.floor(Math.random() * 80),
          820 + Math.floor(Math.random() * 140),
          1100 + Math.floor(Math.random() * 600),
        );
      }
      return remaining;
    };
    const filterEligibleBucket = async (
      bucket: PreparedDirectPost[],
      effSettings: BumperSettings,
    ): Promise<PreparedDirectPost[]> => {
      const eligible: PreparedDirectPost[] = [];
      for (const item of bucket) {
        if (liveDisabled || riskStopTriggered || stoppedMode.has(item.sourceMode)) break;
        if (await checkPostEligible(item, effSettings)) eligible.push(item);
      }
      return eligible;
    };
    const preparedPosts: PreparedDirectPost[] = [];
    for (const post of posts) {
      if (!isDirectFacebookPostUrl(post.postUrl)) continue;
      const sourceMode = inferBumperSourceMode({
          groupId: post.groupId,
          pageId: post.pageId,
          postUrl: post.postUrl,
        }),
        rawPostKey = post.postId.trim(),
        normalizedPostId = /^\d+$/.test(rawPostKey)
          ? rawPostKey
          : sha256NumericId(rawPostKey || post.postUrl.trim()),
        matchTokens = extractPostMatchTokens(post.postId, post.postUrl);
      matchTokens.add(normalizedPostId.toLowerCase());
      preparedPosts.push({ post, sourceMode, normalizedPostId, matchTokens });
    }
    const groupBucketMap = new Map<string, PreparedDirectPost[]>();
    const pageBucketMap = new Map<string, PreparedDirectPost[]>();
    for (const item of preparedPosts) {
      if (item.sourceMode === 'page') {
        pushToBucket(pageBucketMap, item.post.pageId.trim() || '__direct_page__', item);
      } else {
        const rawGid =
          item.post.groupId && item.post.groupId !== '-'
            ? item.post.groupId.trim()
            : decodeGroupIdFromUrl(item.post.postUrl);
        pushToBucket(groupBucketMap, rawGid || '__direct_group__', item);
      }
    }
    for (const [groupIdKey, rawBucket] of shuffleItems([...groupBucketMap.entries()])) {
      ops.guard();
      if (!(await refreshLiveConfig())) break;
      if (riskStopTriggered || stoppedMode.has('group')) break;
      const eligible = await filterEligibleBucket(rawBucket, liveGroupSettings);
      if (liveDisabled || riskStopTriggered) break;
      if (!eligible.length) continue;
      if (liveGroupBumpMode === 'direct' || groupIdKey === '__direct_group__') {
        await runDirectBucket(eligible, 'group', false);
        if (liveDisabled || riskStopTriggered) break;
        continue;
      }
      const groupTarget = buildPlaceholderTarget(
        groupIdKey,
        eligible[0]?.post.groupName || groupIdKey,
      );
      let unfound: PreparedDirectPost[] = eligible;
      try {
        await syncSoundFor(liveGroupSettings);
        if (liveGroupBumpMode === 'page_group_feed') {
          await enterAndVerifyGroup(ctx, ops, inst, groupTarget, 'page_group_feed', signal, status);
          const byPage = new Map<string, PreparedDirectPost[]>();
          for (const item of eligible)
            pushToBucket(byPage, item.post.pageId.trim() || '__no_page__', item);
          const nextUnfound: PreparedDirectPost[] = [];
          for (const [pKey, subList] of shuffleItems([...byPage.entries()])) {
            if (liveDisabled || riskStopTriggered || stoppedMode.has('group')) break;
            if (pKey === '__no_page__' || pKey === '-') {
              nextUnfound.push(...subList);
              continue;
            }
            const pageTarget = buildEnrichedPageTarget(pKey, subList[0]?.post.pageName || pKey);
            await openPageGroupFeed(ctx, ops, inst, groupTarget, pageTarget, signal, status);
            const expectedUrl = `https://www.facebook.com/groups/${encodeURIComponent(groupTarget.id)}/user/${encodeURIComponent(pageTarget.id)}/`;
            nextUnfound.push(
              ...(await scanFeedForBucket(
                subList,
                expectedUrl,
                groupTarget.id,
                'group',
                false,
                `专页小组贴(${pageTarget.name})`,
              )),
            );
          }
          unfound = nextUnfound;
        } else {
          const verifiedGroup = await enterAndVerifyGroup(
            ctx,
            ops,
            inst,
            groupTarget,
            liveGroupBumpMode,
            signal,
            status,
          );
          if (liveGroupBumpMode === 'time_sort') {
            status(`正在切换最新帖子排序 · ${verifiedGroup.name}`);
            await switchGroupSortToNewest(ops);
          }
          unfound = await scanFeedForBucket(
            eligible,
            buildGroupUrl(verifiedGroup.id, liveGroupBumpMode),
            verifiedGroup.id,
            'group',
            liveGroupBumpMode === 'time_sort',
            `小组(${verifiedGroup.name})`,
            { allowGroupAuthorFilter: true },
          );
        }
      } catch (err) {
        if (isFatalDeviceOrStopError(err, signal)) throw err;
        unfound = eligible;
      }
      if (liveDisabled || riskStopTriggered) break;
      if (liveGroupFallback && !stoppedMode.has('group')) {
        await runDirectBucket(unfound, 'group', true);
        if (liveDisabled || riskStopTriggered) break;
      }
    }
    for (const [pageIdKey, rawBucket] of shuffleItems([...pageBucketMap.entries()])) {
      ops.guard();
      if (!(await refreshLiveConfig())) break;
      if (riskStopTriggered || stoppedMode.has('page')) break;
      const eligible = await filterEligibleBucket(rawBucket, livePageSettings);
      if (liveDisabled || riskStopTriggered) break;
      if (!eligible.length) continue;
      if (livePageBumpMode === 'direct' || pageIdKey === '__direct_page__' || pageIdKey === '-') {
        await runDirectBucket(eligible, 'page', false);
        if (liveDisabled || riskStopTriggered) break;
        continue;
      }
      const pageTarget = buildEnrichedPageTarget(
        pageIdKey,
        eligible[0]?.post.pageName || pageIdKey,
      );
      let unfound: PreparedDirectPost[] = eligible;
      try {
        await syncSoundFor(livePageSettings);
        const verifiedPage = await enterAndVerifyPage(ctx, ops, inst, pageTarget, signal, status);
        unfound = await scanFeedForBucket(
          eligible,
          buildFbLitePageUrl(verifiedPage.id),
          verifiedPage.id,
          'page',
          false,
          `专页(${verifiedPage.name})`,
          { pageTarget: verifiedPage },
        );
      } catch (err) {
        if (isFatalDeviceOrStopError(err, signal)) throw err;
        unfound = eligible;
      }
      if (liveDisabled || riskStopTriggered) break;
      if (livePageFallback && !stoppedMode.has('page')) {
        await runDirectBucket(unfound, 'page', true);
        if (liveDisabled || riskStopTriggered) break;
      }
    }
    if (!signal.aborted) await returnToFbLiteHome(ops);
    return { bumped, attempted };
  };
  run: BluestacksBumperRunnerPort['run'] = async (id, gs, ps, s, sig, cb, mode = 'group', opts) => {
    const ctx = this.context();
    await runFeedBumperFlow(ctx, id, gs, ps, s, sig, cb, mode, opts);
    const usedInst = runInstByCtx.get(ctx);
    if (usedInst && !sig.aborted) {
      await returnToFbLiteHome(createScreenOps(this.devices, this.ocr, usedInst, sig));
    }
  };
}
