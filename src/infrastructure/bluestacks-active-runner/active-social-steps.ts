import type {
  ActiveStepRuntimeContext,
  BluestacksActiveStepSpec,
  RiskCheckFn,
} from '../bluestacks-active-runner.js';
import {
  leftSec,
  randInt,
  skipStep,
  stepDeadline,
  swipeVertical,
} from '../bluestacks-active-runner.js';
import {
  filterClickableNodes,
  navigateInFbLite,
  returnToFbLiteHome,
  type ScreenOps,
} from '../bluestacks-device-manager.js';
import {
  trySharePostToStory,
  type StoryShareState,
} from '../bluestacks-device/story-share-helper.js';
import {
  detectHomeTabBar,
  extractActionBars,
  findGroupSortButtonNode,
  findJoinGroupButtonNode,
  findTextInputNode,
  flattenLiteNodes,
  getRegionSignature,
  isBottomSheetOpen,
  isDarkScreenOrReelMode,
  isLikeButtonBlue,
  isReactionButtonActive,
  isSolidBlueButton,
  makeCanonicalRect,
  signatureSimilarity,
  type LiteXmlNode,
  type RectBounds,
} from '../bluestacks-vision.js';

export const FRIEND_NEGATIVE_OCR_RE =
  /delete|remove|cancel|reject|decline|删除|刪除|取消|拒绝|拒絕|忽略|ลบ|ยกเลิก|ไม่รับ|xóa|hủy|từchối|ဖျက်|ပယ်ဖျက်|မလက်ခံ/i;
export const FRIEND_CONFIRM_OCR_RE =
  /confirm|accept|确认|確認|同意|接受|အတည်ပြု|လက်ခံ|ยืนยัน|ตกลง|ยอมรับ|xácnhận|chấpnhận|đồngý/i;
export const FRIEND_ADD_OCR_RE =
  /addfriend|加为好友|加好友|添加好友|新增好友|သူငယ်ချင်းထည့်|thêmbạnbè|เพิ่มเพื่อน/i;
export const FRIEND_REQUESTED_RE = /requested|已发送|已加|已请求|cancelrequest|取消请求/i;
export const COMMENT_SHEET_FALLBACK_RE =
  /写评论|寫評論|发表评论|leaveacomment|addacomment|writeacomment|暂无评论|nocommentsyet|抢沙发/i;
export const EXPAND_TEXT_RE = /^(?:查看更多|展开|阅读更多|see\s*more|read\s*more)$/i;
export const GROUP_JOIN_CTA_RE = /^(?:加入|加人|加入小组|加入社团|join|joingroup)$/i;
export const GROUP_JOIN_EXCLUDE_RE =
  /已加入|joined|已申请|已申請|pending|已发送|requested|邀请|邀請|invite|取消|cancel|访问|訪問|visit|创建|create/i;
export const MY_GROUP_EXCLUDE_ROW_RE =
  /^(?:\+?\s*(?:create|创建|新建|建立|discover|发现|推荐|排序|sort|manage|管理|search|搜索|邀请|invite|seeall|查看全部)(?:小组|社团|社團|group)?)$|creategroup|创建小组|新建小组|建立社團|发现小组|discovergroups|你的小组|我的小组|yourgroups/i;
export const GROUP_QUESTIONS_RE =
  /回答问题|回答以下问题|会员问题|加入问题|answerquestions|membershipquestions|groupquestions|小组规则|社團規則|grouprules/i;
export const GROUP_JOINED_CONFIRM_RE = /已加入|joined|已申请|已申請|pending|已发送|requested/i;
export const GROUPS_UNAVAILABLE_RE =
  /内容暂时无法显示|目前无法使用|切换为个人主页|switchprofile|groupsaren'?tavailable|isn'?tavailable/i;
export const MY_GROUPS_TAB_RE = /你的小组|我的小组|yourgroups|joined/i;
export const DISCOVER_GROUPS_TAB_RE = /发现|發現|推荐|推薦|为你推荐|discover|suggestions/i;

export type CommentBrowseState = { enabled: boolean; opened: number; maxOpens: number };

export type TryLikeFn = (
  png: Buffer,
  findBounds: () => Promise<RectBounds | undefined>,
) => Promise<boolean>;

export interface BrowseInteractionState {
  humanLevel: 'standard' | 'light' | 'off';
  commentState: CommentBrowseState;
  shareState: StoryShareState;
}

const createBrowseInteractionState = (spec: BluestacksActiveStepSpec): BrowseInteractionState => ({
  humanLevel: spec.humanization ?? 'standard',
  commentState: { enabled: spec.browseComments ?? true, opened: 0, maxOpens: 3 },
  shareState: {
    enabled: Boolean(spec.shareToStoryEnabled),
    probability: spec.shareToStoryProbability ?? 5,
    limitHit: false,
  },
});

const maybeBrowseComments = async (
  ops: ScreenOps,
  commentBounds: RectBounds | undefined,
  deadline: number,
  state: BrowseInteractionState,
  onStatus: (text: string) => void,
): Promise<void> => {
  if (
    commentBounds &&
    state.commentState.enabled &&
    state.humanLevel !== 'off' &&
    state.commentState.opened < state.commentState.maxOpens &&
    Math.random() < (state.humanLevel === 'standard' ? 0.22 : 0.1) &&
    (await browseCommentsReadOnly(ops, commentBounds, deadline, onStatus))
  ) {
    state.commentState.opened++;
  }
};

const createTryLikeLimiter = (
  ops: ScreenOps,
  spec: BluestacksActiveStepSpec,
  onAction: () => void,
  checkRiskLimit?: RiskCheckFn,
  onLimitHit?: (reason: string | null) => void,
) => {
  const maxLikes = Math.max(0, spec.maxLikes ?? 2);
  const likeProb = Math.max(0, Math.min(1, (spec.likeProbability ?? 35) / 100));
  let likes = 0;
  let likeLimitHit = false;
  const tryLike: TryLikeFn = async (png, findBounds) => {
    if (likeLimitHit || likes >= maxLikes || Math.random() >= likeProb) return false;
    const cap = checkRiskLimit ? await checkRiskLimit('like') : { allowed: true, reason: null };
    if (!cap.allowed) {
      likeLimitHit = true;
      onLimitHit?.(cap.reason);
      return false;
    }
    const bounds = await findBounds();
    if (!bounds || !(await tryLikeBounds(ops, png, bounds, randInt(850, 1450), onAction)))
      return false;
    likes++;
    return true;
  };
  return { maxLikes, tryLike, getLikes: () => likes, isLimitHit: () => likeLimitHit };
};

export const extractReelsRightRailButtons = (xml: LiteXmlNode | null): LiteXmlNode[] => {
  const raw = filterClickableNodes(
    xml,
    (n) =>
      n.bounds.x1 >= 750 &&
      n.bounds.x2 <= 900 &&
      n.bounds.y1 >= 720 &&
      n.bounds.y2 <= 1360 &&
      n.bounds.w >= 48 &&
      n.bounds.w <= 145 &&
      n.bounds.h >= 48 &&
      n.bounds.h <= 145,
  );
  const out: LiteXmlNode[] = [];
  for (const n of raw) {
    if (!out.some((k) => Math.abs(k.bounds.cy - n.bounds.cy) <= 36)) out.push(n);
  }
  return out;
};

export async function tryLikeBounds(
  ops: ScreenOps,
  png: Buffer,
  bounds: Parameters<typeof isReactionButtonActive>[1],
  waitMs: number,
  onAction: () => void,
): Promise<boolean> {
  if ((await isReactionButtonActive(png, bounds)) || !(await ops.tapLike(bounds, waitMs)).ok)
    return false;
  onAction();
  return true;
}

export async function tryExpandPostText(
  ops: ScreenOps,
  xml: LiteXmlNode | null,
  png: Buffer,
  deadline: number,
  humanLevel: 'standard' | 'light' | 'off',
): Promise<void> {
  if (humanLevel === 'off' || Date.now() + 2000 >= deadline) return;
  if (Math.random() >= (humanLevel === 'standard' ? 0.22 : 0.1)) return;
  const hadTabBar = detectHomeTabBar(xml) !== null;
  const cands = filterClickableNodes(
    xml,
    (n) =>
      n.bounds.y1 >= 200 &&
      n.bounds.y2 <= 1380 &&
      n.bounds.w >= 65 &&
      n.bounds.w <= 360 &&
      n.bounds.h >= 22 &&
      n.bounds.h <= 68,
  ).slice(0, 8);
  const hit =
    cands.find((n) => EXPAND_TEXT_RE.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, ''))) ??
    (await ops.findOcr(png, cands.slice(0, 3), EXPAND_TEXT_RE))?.node ??
    null;
  if (!hit) return;
  await ops.tap(
    hit.bounds.cx,
    hit.bounds.cy,
    Math.min(Math.max(800, deadline - Date.now()), randInt(1200, 2200)),
  );
  if (hadTabBar && detectHomeTabBar(await ops.xml().catch(() => null)) === null)
    await ops.back(700);
}

export async function browseCommentsReadOnly(
  ops: ScreenOps,
  commentBounds: RectBounds,
  deadline: number,
  onStatus: (text: string) => void,
): Promise<boolean> {
  if (Date.now() + 3500 >= deadline) return false;
  const preXml = await ops.xml().catch(() => null);
  const hadTabBar = detectHomeTabBar(preXml) !== null;
  await ops.tap(commentBounds.cx, commentBounds.cy, 1300);
  const { xml: sheetXml, png: sheetPng } = await ops.capture();
  let sheetOpened =
    (await isBottomSheetOpen(sheetPng).catch(() => false)) ||
    findTextInputNode(sheetXml) !== null ||
    (hadTabBar && detectHomeTabBar(sheetXml) === null);
  if (!sheetOpened) {
    const sheetOcr = await ops.ocr(sheetPng, makeCanonicalRect(0, 820, 900, 1580)).catch(() => '');
    sheetOpened = COMMENT_SHEET_FALLBACK_RE.test(sheetOcr);
  }
  if (!sheetOpened) return false;
  try {
    onStatus('正在浏览评论区（只读）…');
    const totalReadMs = Math.min(Math.max(1200, deadline - Date.now()), randInt(3000, 6000));
    const halfMs = Math.min(totalReadMs, randInt(1400, 2600));
    await ops.wait(halfMs);
    if (Date.now() + 1400 < deadline && totalReadMs - halfMs >= 1200) {
      await ops.swipe(
        450,
        1180,
        450,
        680,
        420,
        Math.min(Math.max(800, deadline - Date.now()), totalReadMs - halfMs),
      );
    }
  } finally {
    await ops.back(850);
    const afterXml = await ops.xml().catch(() => null);
    const afterPng = await ops.png().catch(() => null);
    if (
      findTextInputNode(afterXml) !== null ||
      (hadTabBar && afterXml !== null && detectHomeTabBar(afterXml) === null) ||
      (afterPng && (await isBottomSheetOpen(afterPng).catch(() => false)))
    ) {
      await ops.back(700);
    }
  }
  return true;
}

export async function swipeWithHumanVariation(
  ops: ScreenOps,
  deadline: number,
  humanLevel: 'standard' | 'light' | 'off',
  allowUpward: boolean,
): Promise<void> {
  if (Date.now() >= deadline) return;
  await swipeVertical(ops, 1180, 1280, 430, 540, 740, 920, 850, 1650);
  if (humanLevel !== 'off' && allowUpward && Date.now() + 1800 < deadline) {
    const upChance = humanLevel === 'standard' ? 0.14 : 0.06;
    if (Math.random() < upChance)
      await swipeVertical(ops, 520, 660, 920, 1080, 480, 640, 900, 1700);
  }
}

export async function interactWithVisibleFeedBar(
  ctx: ActiveStepRuntimeContext,
  xml: LiteXmlNode | null,
  png: Buffer,
  deadline: number,
  state: BrowseInteractionState,
  tryLike: TryLikeFn,
): Promise<void> {
  const { inst, ops, checkRiskLimit, onStoryShare, onStatus } = ctx;
  const bar = extractActionBars(xml).find((b) => b.likeBounds.y1 >= 160 && b.likeBounds.y2 <= 1520);
  await tryLike(png, async () => bar?.likeBounds);
  await tryExpandPostText(ops, xml, png, deadline, state.humanLevel);
  await maybeBrowseComments(ops, bar?.commentBounds, deadline, state, onStatus);
  if (bar && Date.now() + 5000 < deadline) {
    await trySharePostToStory({
      inst,
      ops,
      shareBounds: bar.shareBounds,
      checkRiskLimit,
      onStoryShare,
      onStatus,
      shareState: state.shareState,
    });
  }
}

export async function runLikeBrowseLoop(
  ctx: ActiveStepRuntimeContext,
  cfg: {
    minMs?: number;
    navTarget: 'home' | 'reels' | 'groups';
    openUrl: string;
    openWait: [number, number];
    openStatus: string;
    noun: string;
    step: (idx: number, deadline: number, status: string, tryLike: TryLikeFn) => Promise<void>;
    after?: () => Promise<void>;
  },
): Promise<{ likes: number }> {
  const { ops, spec, onStatus, onAction, checkRiskLimit } = ctx;
  const deadline = stepDeadline(spec.durationMinutes ?? 1, cfg.minMs);
  const limiter = createTryLikeLimiter(ops, spec, onAction, checkRiskLimit, (reason) => {
    onStatus(`${reason ?? '今日点赞已达上限'} · 继续${cfg.noun} (${leftSec(deadline)}s)`);
  });
  onStatus(cfg.openStatus);
  await navigateInFbLite(ops, cfg.navTarget, {
    fallbackUrl: cfg.openUrl,
    waitMs: randInt(...cfg.openWait),
  });
  for (let idx = 1; Date.now() < deadline; idx++) {
    ops.guard();
    const status = limiter.isLimitHit()
      ? `已达点赞上限 · 继续${cfg.noun} (${leftSec(deadline)}s)`
      : `正在${cfg.noun} (${leftSec(deadline)}s · 已赞 ${limiter.getLikes()}/${limiter.maxLikes})`;
    onStatus(status);
    await cfg.step(idx, deadline, status, limiter.tryLike);
  }
  await cfg.after?.();
  return { likes: limiter.getLikes() };
}

export function runFeedStep(ctx: ActiveStepRuntimeContext): Promise<{ likes: number }> {
  const { ops, spec } = ctx;
  const state = createBrowseInteractionState(spec);
  return runLikeBrowseLoop(ctx, {
    navTarget: 'home',
    openUrl: 'https://www.facebook.com/',
    openWait: [1900, 2600],
    openStatus: '正在打开首页信息流…',
    noun: '浏览首页',
    step: async (scrollCount, deadline, _st, tryLike) => {
      const { xml, png } = await ops.capture();
      if (scrollCount === 1 || scrollCount % 4 === 0) await ops.healthy(xml, png);
      await interactWithVisibleFeedBar(ctx, xml, png, deadline, state, tryLike);
      await ops.wait(Math.min(Math.max(1400, deadline - Date.now()), randInt(2500, 5400)));
      await swipeWithHumanVariation(ops, deadline, state.humanLevel, scrollCount >= 2);
    },
  });
}

export function runReelsStep(ctx: ActiveStepRuntimeContext): Promise<{ likes: number }> {
  const { inst, ops, spec, onStatus, checkRiskLimit, onStoryShare } = ctx;
  const centerFrameBounds = makeCanonicalRect(120, 260, 780, 1180);
  const state = createBrowseInteractionState(spec);
  return runLikeBrowseLoop(ctx, {
    minMs: 12_000,
    navTarget: 'reels',
    openUrl: 'https://www.facebook.com/reel/',
    openWait: [2600, 3400],
    openStatus: '正在打开 Reels 短视频…',
    noun: '观看 Reels',
    step: async (reelIdx, deadline, _st, tryLike) => {
      const firstPng = await ops.png();
      if (reelIdx === 1) await ops.healthy(await ops.xml(), firstPng);
      const sig1 = await getRegionSignature(firstPng, centerFrameBounds);
      await ops.wait(Math.min(Math.max(1800, deadline - Date.now()), randInt(4400, 9600)));
      const secondPng = await ops.png(),
        sig2 = await getRegionSignature(secondPng, centerFrameBounds),
        reelXml = await ops.xml();
      const railBtns = extractReelsRightRailButtons(reelXml);
      const matchRail = (re: RegExp, fallbackIdx: number) =>
        railBtns.find((n) => re.test(`${n.text} ${n.contentDesc} ${n.resourceId}`)) ??
        railBtns[fallbackIdx];
      if (!sig1 || !sig2 || signatureSimilarity(sig1, sig2) < 0.996) {
        await tryLike(secondPng, async () => matchRail(/赞|讚|like/i, 0)?.bounds);
      }
      await maybeBrowseComments(
        ops,
        matchRail(/评论|評論|comment/i, 1)?.bounds,
        deadline,
        state,
        onStatus,
      );
      const shareBtn = matchRail(/分享|share/i, 2);
      if (shareBtn && Date.now() + 5000 < deadline) {
        await trySharePostToStory({
          inst,
          ops,
          shareBounds: shareBtn.bounds,
          checkRiskLimit,
          onStoryShare,
          onStatus,
          shareState: state.shareState,
        });
      }
      if (Date.now() < deadline)
        await swipeVertical(ops, 1240, 1340, 290, 380, 310, 440, 1100, 2000);
    },
    after: async () => {
      if (!(await returnToFbLiteHome(ops, 700))) {
        const afterXml = await ops.xml().catch(() => null);
        const hasFeedChrome =
          extractActionBars(afterXml).length > 0 ||
          detectHomeTabBar(afterXml) !== null ||
          findGroupSortButtonNode(afterXml) !== null ||
          findJoinGroupButtonNode(afterXml) !== null;
        if (
          !hasFeedChrome &&
          (await isDarkScreenOrReelMode(await ops.png().catch(() => Buffer.alloc(0))).catch(
            () => false,
          ))
        ) {
          await ops.back(700);
        }
      }
    },
  });
}

const switchGroupsSubTab = async (
  ops: ScreenOps,
  pattern: RegExp,
  fallbackUrl: string,
): Promise<boolean> => {
  const { xml, png } = await ops.capture();
  const pills = filterClickableNodes(
    xml,
    (n) =>
      n.bounds.y1 >= 90 &&
      n.bounds.y2 <= 390 &&
      n.bounds.w >= 70 &&
      n.bounds.w <= 420 &&
      n.bounds.h >= 34 &&
      n.bounds.h <= 115,
  );
  const hit =
    pills.find((n) => pattern.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, ''))) ??
    (await ops.findOcr(png, pills, pattern))?.node ??
    null;
  if (hit) {
    await ops.tap(hit.bounds.cx, hit.bounds.cy, 2000);
    return true;
  }
  await ops.open(fallbackUrl, 2000);
  return true;
};

const safeBackInGroups = async (ops: ScreenOps) => {
  let xml = await ops.xml().catch(() => null);
  if (xml === null) {
    await ops.wait(400);
    xml = await ops.xml().catch(() => null);
  }
  if (detectHomeTabBar(xml) === null) await ops.back(900);
};

async function discoverAndJoinGroups(
  ops: ScreenOps,
  deadline: number,
  humanLevel: 'standard' | 'light' | 'off',
  maxJoins: number,
  onStatus: (text: string) => void,
  onGroupJoin: () => void,
  checkRiskLimit?: RiskCheckFn,
): Promise<number> {
  onStatus('正在浏览推荐小组 (Discover)…');
  await switchGroupsSubTab(
    ops,
    DISCOVER_GROUPS_TAB_RE,
    'https://www.facebook.com/groups/discover/',
  );
  let joined = 0,
    joinLimitHit = false;
  for (let dIdx = 1; Date.now() < deadline; dIdx++) {
    ops.guard();
    const { xml: discXml, png: discPng } = await ops.capture();
    if (maxJoins > 0 && joined < maxJoins && !joinLimitHit) {
      const cap = checkRiskLimit
        ? await checkRiskLimit('group-join')
        : { allowed: true, reason: null };
      if (!cap.allowed) joinLimitHit = true;
      else {
        const joinCands = filterClickableNodes(
          discXml,
          (n) =>
            n.bounds.y1 >= 260 &&
            n.bounds.y2 <= 1420 &&
            n.bounds.w >= 90 &&
            n.bounds.h >= 34 &&
            n.bounds.h <= 115,
        ).slice(0, 16);
        let attemptsThisScroll = 0;
        for (const btn of joinCands) {
          if (joined >= maxJoins || Date.now() >= deadline || attemptsThisScroll >= 3) break;
          const xmlLabel = `${btn.text} ${btn.contentDesc}`.replace(/\s+/g, '');
          const label =
            xmlLabel || (await ops.ocr(discPng, btn.bounds).catch(() => '')).replace(/\s+/g, '');
          if (!label || GROUP_JOIN_EXCLUDE_RE.test(label) || !GROUP_JOIN_CTA_RE.test(label))
            continue;
          attemptsThisScroll++;
          const wasBlue = await isLikeButtonBlue(discPng, btn.bounds);
          const beforeBtnSig = await getRegionSignature(discPng, btn.bounds);
          onStatus(`正在加入推荐小组 (${joined + 1}/${maxJoins})…`);
          await ops.tap(btn.bounds.cx, btn.bounds.cy, 2000);
          const { xml: afterXml, png: afterPng } = await ops.capture();
          const afterTxt = (
            await ops.ocr(afterPng, makeCanonicalRect(0, 100, 900, 1480)).catch(() => '')
          ).replace(/\s+/g, '');
          if (findTextInputNode(afterXml) !== null || GROUP_QUESTIONS_RE.test(afterTxt)) {
            onStatus('检测到入群问答，安全跳过不提交…');
            await safeBackInGroups(ops);
            await ops.dismissDiscard().catch(() => null);
            continue;
          }
          const postBtnTxt = (await ops.ocr(afterPng, btn.bounds).catch(() => '')).replace(
            /\s+/g,
            '',
          );
          const afterBtnSig = await getRegionSignature(afterPng, btn.bounds);
          const btnChanged =
            (wasBlue && !(await isLikeButtonBlue(afterPng, btn.bounds))) ||
            Boolean(
              beforeBtnSig && afterBtnSig && signatureSimilarity(beforeBtnSig, afterBtnSig) < 0.97,
            );
          if (GROUP_JOINED_CONFIRM_RE.test(postBtnTxt) || btnChanged) {
            joined++;
            onGroupJoin();
            break;
          }
          const leftDiscover = flattenLiteNodes(afterXml).some(
            (n) =>
              n.clickable &&
              n.bounds.x1 <= 16 &&
              n.bounds.x2 <= 96 &&
              n.bounds.y1 >= 24 &&
              n.bounds.y1 <= 68 &&
              n.bounds.y2 <= 142,
          );
          if (leftDiscover && !DISCOVER_GROUPS_TAB_RE.test(afterTxt)) await safeBackInGroups(ops);
        }
      }
    }
    await ops.wait(Math.min(Math.max(1100, deadline - Date.now()), randInt(1800, 3600)));
    await swipeWithHumanVariation(ops, deadline, humanLevel, dIdx >= 2);
  }
  return joined;
}

export async function runGroupsStep(
  ctx: ActiveStepRuntimeContext,
): Promise<{ likes: number; joined: number; skipped: boolean; note?: string }> {
  const { inst, ops, spec, onStatus, onAction, onGroupJoin, checkRiskLimit } = ctx;
  if (inst.identityType === 'page')
    return {
      likes: 0,
      joined: 0,
      ...skipStep(onStatus, '跳过小组浏览：当前为专页身份，Facebook 专页不支持个人小组浏览/加群'),
    };
  const mode = spec.groupBrowseMode ?? 'mixed';
  const deadline = stepDeadline(spec.durationMinutes ?? 1);
  const visitTargetCount =
    mode === 'feed_only' || mode === 'discover' ? 0 : Math.max(0, spec.visitMyGroupsCount ?? 2);
  const maxJoins =
    mode === 'feed_only' || mode === 'my_groups' ? 0 : Math.max(0, spec.maxJoins ?? 0);
  const state = createBrowseInteractionState(spec);
  const limiter = createTryLikeLimiter(ops, spec, onAction, checkRiskLimit);
  let joined = 0;
  onStatus('正在打开 Groups 小组…');
  const nav = await navigateInFbLite(ops, 'groups', {
    fallbackUrl: 'https://www.facebook.com/groups/feed/',
    waitMs: 2400,
  });
  await ops.healthy(nav.xml, nav.png);
  const initText = await ops.ocr(nav.png, makeCanonicalRect(0, 120, 900, 1100));
  if (GROUPS_UNAVAILABLE_RE.test(initText))
    return {
      likes: 0,
      joined: 0,
      ...skipStep(onStatus, '跳过小组浏览：当前账号/专页无权访问小组'),
    };
  if (mode === 'feed_only' || mode === 'mixed') {
    const feedDeadline =
      mode === 'feed_only'
        ? deadline
        : Math.min(
            deadline,
            Date.now() + Math.max(10_000, Math.round((deadline - Date.now()) * 0.4)),
          );
    for (let idx = 1; Date.now() < feedDeadline; idx++) {
      ops.guard();
      onStatus(
        `正在浏览小组动态 (${leftSec(deadline)}s · 已赞 ${limiter.getLikes()}/${limiter.maxLikes})`,
      );
      const { xml, png } = await ops.capture();
      await interactWithVisibleFeedBar(ctx, xml, png, feedDeadline, state, limiter.tryLike);
      await ops.wait(Math.min(Math.max(1200, feedDeadline - Date.now()), randInt(2200, 4400)));
      await swipeWithHumanVariation(ops, feedDeadline, state.humanLevel, idx >= 2);
    }
  }
  if (visitTargetCount > 0 && Date.now() < deadline) {
    onStatus('正在打开已加入的小组列表…');
    await switchGroupsSubTab(ops, MY_GROUPS_TAB_RE, 'https://www.facebook.com/groups/joins/');
    const visitedKeys = new Set<string>();
    const findRows = (x: LiteXmlNode | null) =>
      filterClickableNodes(
        x,
        (n) =>
          n.bounds.y1 >= 210 &&
          n.bounds.y2 <= 1460 &&
          n.bounds.w >= 260 &&
          n.bounds.h >= 54 &&
          n.bounds.h <= 185,
      ).slice(0, 12);
    for (let gIdx = 0; gIdx < visitTargetCount && Date.now() < deadline; gIdx++) {
      ops.guard();
      let { xml: listXml, png: listPng } = await ops.capture();
      let rows = findRows(listXml);
      if (gIdx > 0 && rows.length === 0) {
        await switchGroupsSubTab(ops, MY_GROUPS_TAB_RE, 'https://www.facebook.com/groups/joins/');
        ({ xml: listXml, png: listPng } = await ops.capture());
        rows = findRows(listXml);
      }
      let pickedRow: LiteXmlNode | null = null,
        pickedLabel = '';
      for (const row of rows) {
        const rawLabel =
          `${row.text} ${row.contentDesc}`.trim() ||
          (await ops.ocr(listPng, row.bounds).catch(() => '')).trim();
        const compactLabel = rawLabel.replace(/\s+/g, '');
        if (
          compactLabel &&
          (MY_GROUP_EXCLUDE_ROW_RE.test(compactLabel) ||
            MY_GROUPS_TAB_RE.test(compactLabel) ||
            DISCOVER_GROUPS_TAB_RE.test(compactLabel))
        )
          continue;
        const key = rawLabel.toLowerCase() || `${row.bounds.y1}`;
        if (visitedKeys.has(key)) continue;
        visitedKeys.add(key);
        pickedRow = row;
        pickedLabel = rawLabel || `小组 #${gIdx + 1}`;
        break;
      }
      if (!pickedRow) break;
      onStatus(`正在进入已加入小组 · ${pickedLabel.slice(0, 24)}`);
      await ops.tap(pickedRow.bounds.cx, pickedRow.bounds.cy, 2100);
      const insideDeadline = Math.min(deadline, Date.now() + randInt(9_000, 16_000));
      for (let s = 1; s <= 3 && Date.now() < insideDeadline; s++) {
        ops.guard();
        const { xml: gXml, png: gPng } = await ops.capture();
        await interactWithVisibleFeedBar(ctx, gXml, gPng, insideDeadline, state, limiter.tryLike);
        await ops.wait(Math.min(Math.max(1000, insideDeadline - Date.now()), randInt(1600, 3200)));
        await swipeWithHumanVariation(ops, insideDeadline, state.humanLevel, s >= 2);
      }
      await safeBackInGroups(ops);
    }
  }
  if ((mode === 'discover' || mode === 'mixed') && Date.now() < deadline) {
    joined += await discoverAndJoinGroups(
      ops,
      deadline,
      state.humanLevel,
      maxJoins,
      onStatus,
      () => onGroupJoin?.(),
      checkRiskLimit,
    );
  }
  return { likes: limiter.getLikes(), joined, skipped: false };
}

export async function runMarketplaceStep(
  ctx: ActiveStepRuntimeContext,
): Promise<{ skipped: boolean; note?: string }> {
  const { inst, ops, spec, onStatus } = ctx;
  if (inst.identityType === 'page')
    return skipStep(onStatus, '跳过商城浏览：当前为专页身份，Facebook 专页不支持 Marketplace');
  const deadline = stepDeadline(spec.durationMinutes ?? 1);
  onStatus('正在打开 Marketplace 商城…');
  const { png: initPng } = await ops.openInspect(
      'https://www.facebook.com/marketplace/',
      randInt(2300, 3000),
    ),
    initText = await ops.ocr(initPng, makeCanonicalRect(0, 120, 900, 1100));
  if (/内容暂时无法显示|目前无法使用|isn'tavailable|marketplaceisn'tavailable/i.test(initText))
    return skipStep(onStatus, '跳过商城浏览：当前账号/专页无权访问 Marketplace');
  for (let openedDetails = 0; Date.now() < deadline;) {
    ops.guard();
    onStatus(`正在浏览 Marketplace 商城 (${leftSec(deadline)}s)`);
    await swipeVertical(ops, 1190, 1300, 420, 520, 680, 860, 1700, 2700);
    if (Date.now() >= deadline) break;
    if (openedDetails < 2 && Math.random() < 0.45) {
      await ops.tap(
        Math.random() < 0.5 ? randInt(200, 260) : randInt(640, 700),
        randInt(560, 840),
        Math.min(Math.max(1500, deadline - Date.now()), randInt(2400, 3900)),
      );
      openedDetails++;
      await ops.back(randInt(950, 1450));
    }
  }
  return { skipped: false };
}

export async function runFriendsStep(
  ctx: ActiveStepRuntimeContext,
): Promise<{ accepted: number; skipped: boolean; note?: string }> {
  const { inst, ops, spec, onStatus, onAction, checkRiskLimit } = ctx;
  if (inst.identityType === 'page')
    return {
      accepted: 0,
      ...skipStep(onStatus, '跳过好友操作：当前为专页身份，仅个人账号支持好友功能'),
    };
  const isSuggest = spec.friendAction === 'add_suggested';
  const maxCount = Math.max(1, spec.maxAccepts ?? 5),
    deadline = stepDeadline(spec.durationMinutes ?? 15, 30_000);
  let accepted = 0;
  onStatus(isSuggest ? '正在打开「可能认识的人」推荐好友列表…' : '正在打开好友请求列表…');
  let { xml, png } = isSuggest
    ? await ops.openInspect('https://www.facebook.com/friends/suggestions/', 2600)
    : await navigateInFbLite(ops, 'friends', {
        fallbackUrl: 'https://www.facebook.com/friends/requests/',
        waitMs: 2600,
        inspectHealthy: true,
      });
  let emptyScrolls = 0;
  for (
    let iter = 0;
    iter < Math.max(18, maxCount * 3) &&
    accepted < maxCount &&
    emptyScrolls < 3 &&
    Date.now() < deadline;
    iter++
  ) {
    ops.guard();
    const blueBtns = filterClickableNodes(
      xml,
      (n) =>
        n.bounds.w >= 120 &&
        n.bounds.w <= 460 &&
        n.bounds.h >= 36 &&
        n.bounds.h <= 98 &&
        n.bounds.y1 >= 180 &&
        n.bounds.y2 <= 1500,
    );
    let actedThisScreen = 0;
    for (const btn of blueBtns) {
      if (accepted >= maxCount || Date.now() >= deadline) break;
      if (!(await isSolidBlueButton(png, btn.bounds))) continue;
      const btnCompact = (await ops.ocr(png, btn.bounds)).replace(/\s+/g, '');
      if (!btnCompact || FRIEND_NEGATIVE_OCR_RE.test(btnCompact)) continue;
      if (isSuggest) {
        if (
          FRIEND_REQUESTED_RE.test(btnCompact) ||
          FRIEND_CONFIRM_OCR_RE.test(btnCompact) ||
          !FRIEND_ADD_OCR_RE.test(btnCompact)
        )
          continue;
      } else if (!FRIEND_CONFIRM_OCR_RE.test(btnCompact)) continue;
      if (checkRiskLimit) {
        const cap = await checkRiskLimit('action');
        if (!cap.allowed) {
          const msg =
            cap.reason ??
            `今日已达蓝蝶风控安全上限，停止${isSuggest ? '添加推荐好友' : '接受好友请求'}`;
          onStatus(msg);
          return { accepted, skipped: accepted === 0, note: msg };
        }
      }
      onStatus(
        isSuggest
          ? `正在添加推荐好友 (${accepted + 1}/${maxCount})…`
          : `正在接受好友请求 (${accepted + 1}/${maxCount})…`,
      );
      await ops.tap(btn.bounds.cx, btn.bounds.cy, 1500);
      const afterPng = await ops.png();
      if (!(await isSolidBlueButton(afterPng, btn.bounds))) {
        accepted++;
        actedThisScreen++;
        onAction();
        png = afterPng;
        xml = await ops.xml();
        break;
      }
    }
    if (actedThisScreen === 0) {
      emptyScrolls++;
      if (emptyScrolls >= 3 || Date.now() >= deadline) break;
      await ops.swipe(450, 1180, 450, 540, 720, randInt(1200, 1800));
      ({ xml, png } = await ops.capture());
    } else emptyScrolls = 0;
  }
  return { accepted, skipped: false };
}
