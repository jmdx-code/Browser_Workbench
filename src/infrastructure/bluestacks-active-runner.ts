import { existsSync } from 'node:fs';
import type {
  BluestacksActiveRunnerPort,
  BluestacksActiveStepParam,
} from '../application/bluestacks/bs-types.js';
import { resolveEffectiveBsAccountId, type BluestacksInstance } from '../shared/bluestacks.js';
import {
  createScreenOps,
  extractGalleryGridTiles,
  filterClickableNodes,
  navigateInFbLite,
  returnToFbLiteHome,
  type BluestacksDeviceManager,
  type ScreenOps,
} from './bluestacks-device-manager.js';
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
  isGalleryCameraTile,
  isLikeButtonBlue,
  isReactionButtonActive,
  isSolidBlueButton,
  makeCanonicalRect,
  signatureSimilarity,
  type LiteXmlNode,
  type OcrRecognizer,
  type RectBounds,
} from './bluestacks-vision.js';
type BluestacksActiveStepSpec = BluestacksActiveStepParam;
type RiskCheckFn = NonNullable<Parameters<BluestacksActiveRunnerPort['run']>[3]['checkRiskLimit']>;
type BluestacksActiveRunOutcome = Awaited<ReturnType<BluestacksActiveRunnerPort['run']>>;
const randInt = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
const FRIEND_NEGATIVE_OCR_RE =
  /delete|remove|cancel|reject|decline|删除|刪除|取消|拒绝|拒絕|忽略|ลบ|ยกเลิก|ไม่รับ|xóa|hủy|từchối|ဖျက်|ပယ်ဖျက်|မလက်ခံ/i;
const FRIEND_CONFIRM_OCR_RE =
  /confirm|accept|确认|確認|同意|接受|အတည်ပြု|လက်ခံ|ยืนยัน|ตกลง|ยอมรับ|xácnhận|chấpnhận|đồngý/i;
const FRIEND_ADD_OCR_RE =
  /addfriend|加为好友|加好友|添加好友|新增好友|သူငယ်ချင်းထည့်|thêmbạnbè|เพิ่มเพื่อน/i;
const FRIEND_REQUESTED_RE = /requested|已发送|已加|已请求|cancelrequest|取消请求/i;
const POST_ERROR_OCR_RE =
  /无法发布|無法發佈|发帖受限|發帖受限|暂时受限|無法執行|无法执行此操作|发布失败|發佈失敗|couldn'tpost|youcan'tpost|somethingwentwrong|tryagain|errorposting|failedtoupload|无法上传|上傳失敗|မတင်နိုင်|ပို့စ်တင်မရ|ไม่สามารถโพสต์|เกิดข้อผิดพลาด|khôngthểđăng|đãxảyralỗi/i;
const POST_CONFIRM_TOAST_RE =
  /已发布|已發佈|已分享|分享成功|发布成功|發佈成功|已添加到你的快拍|已新增到你的限時動態|posted|shared|addedtoyourstory|yourpostisnowlive|storyshared|待审核|待審核|等待管理员审核|等待管理員審核|submittedforapproval|pendingapproval|postispending|စိစစ်|ခွင့်ပြု|ဆိုင်းငံ့|မျှဝေပြီး|တင်ပြီး|เผยแพร่แล้ว|แชร์แล้ว|รออนุมัติ|đãđăng|đãchiasẻ|chờphêduyệt/i;
const STORY_READBACK_RE =
  /你的快拍|您的快拍|你的限時動態|yourstory|查看快拍|viewstory|storyshared|已分享.*快拍/i;
const STORY_UPLOADING_RE =
  /addingstory|正在添加|正在发布|正在發佈|正在上传|正在上傳|正在处理|posting|uploading/i;
const STORY_CREATE_RE = /(?:创建|建立|create|addto)(?:快拍|限時動態|story)/i;
const STORY_TEXT_MODE_RE = /(?:aa\s*)?(?:文字|文本|text|စာ|văn\s*bản|ข้อความ)/i;
const STORY_TEXT_EXCLUDE_RE =
  /音乐|音樂|music|相机|相機|camera|选择|選擇|select|图库|相册|gallery/i;
const STORY_SHARE_CTA_RE =
  /分享到快拍|立即分享|分享|发布|發佈|sharetostory|sharenow|share|မျှဝေ|တင်|chiasẻ|แชร์/i;
const SHARE_TO_STORY_OPTION_RE =
  /分享到快拍|分享到你的快拍|分享到限時動態|新增到限時動態|shareto[Yy]?our[Ss]?tory|sharetostory|yourstory|addtostory|添加到快拍/i;
const SHARE_MORE_OPTIONS_RE = /更多选项|更多選項|分享选项|分享選項|moreoptions|shareoptions/i;
const COMMENT_SHEET_FALLBACK_RE =
  /写评论|寫評論|发表评论|leaveacomment|addacomment|writeacomment|暂无评论|nocommentsyet|抢沙发/i;
const EXPAND_TEXT_RE = /^(?:查看更多|展开|阅读更多|see\s*more|read\s*more)$/i;
const pasteWithSignatureCheck = async (
  ops: ScreenOps,
  initialPng: Buffer,
  x: number,
  y: number,
  bounds: RectBounds | null,
  text: string,
): Promise<boolean> => {
  const beforeSig = bounds ? await getRegionSignature(initialPng, bounds).catch(() => null) : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    await ops.paste(x, y, text);
    await ops.wait(900);
    const afterSig =
      beforeSig && bounds
        ? await getRegionSignature(await ops.png(), bounds).catch(() => null)
        : null;
    if (!beforeSig || !afterSig || signatureSimilarity(beforeSig, afterSig) < 0.992) {
      return true;
    }
  }
  return false;
};
const GROUP_JOIN_CTA_RE = /^(?:加入|加人|加入小组|加入社团|join|joingroup)$/i;
const GROUP_JOIN_EXCLUDE_RE =
  /已加入|joined|已申请|已申請|pending|已发送|requested|邀请|邀請|invite|取消|cancel|访问|訪問|visit|创建|create/i;
const MY_GROUP_EXCLUDE_ROW_RE =
  /^(?:\+?\s*(?:create|创建|新建|建立|discover|发现|推荐|排序|sort|manage|管理|search|搜索|邀请|invite|seeall|查看全部)(?:小组|社团|社團|group)?)$|creategroup|创建小组|新建小组|建立社團|发现小组|discovergroups|你的小组|我的小组|yourgroups/i;
const GROUP_QUESTIONS_RE =
  /回答问题|回答以下问题|会员问题|加入问题|answerquestions|membershipquestions|groupquestions|小组规则|社團規則|grouprules/i;
const GROUP_JOINED_CONFIRM_RE = /已加入|joined|已申请|已申請|pending|已发送|requested/i;
const GROUPS_UNAVAILABLE_RE =
  /内容暂时无法显示|目前无法使用|切换为个人主页|switchprofile|groupsaren'?tavailable|isn'?tavailable/i;
const MY_GROUPS_TAB_RE = /你的小组|我的小组|yourgroups|joined/i;
const DISCOVER_GROUPS_TAB_RE = /发现|發現|推荐|推薦|为你推荐|discover|suggestions/i;
const VIDEO_FILE_RE = /\.(?:mp4|mov|m4v|webm|mkv|avi)$/i;
const stepDeadline = (mins: number, minMs = 10_000) =>
    Date.now() + Math.max(minMs, Math.round(mins * 60_000)),
  leftSec = (deadline: number) => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)),
  skipStep = (onStatus: (text: string) => void, note: string) => (
    onStatus(note),
    { skipped: true, note }
  ),
  swipeVertical = (
    ops: ScreenOps,
    y1Min: number,
    y1Max: number,
    y2Min: number,
    y2Max: number,
    durMin: number,
    durMax: number,
    waitMin: number,
    waitMax: number,
  ) =>
    ops.swipe(
      randInt(425, 475),
      randInt(y1Min, y1Max),
      randInt(425, 475),
      randInt(y2Min, y2Max),
      randInt(durMin, durMax),
      randInt(waitMin, waitMax),
    );
type StoryShareState = {
  enabled: boolean;
  probability: number;
  limitHit: boolean;
};
type CommentBrowseState = {
  enabled: boolean;
  opened: number;
  maxOpens: number;
};
const extractReelsRightRailButtons = (xml: LiteXmlNode | null): LiteXmlNode[] => {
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
export class BluestacksActiveRunner {
  constructor(
    public readonly devices: BluestacksDeviceManager,
    private readonly ocr: OcrRecognizer,
  ) {}
  private async tryLikeBounds(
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
  private async tryExpandPostText(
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
    if (hadTabBar && detectHomeTabBar(await ops.xml().catch(() => null)) === null) {
      await ops.back(700);
    }
  }
  private async browseCommentsReadOnly(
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
      const sheetOcr = await ops
        .ocr(sheetPng, makeCanonicalRect(0, 820, 900, 1580))
        .catch(() => '');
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
  private async trySharePostToStory(
    inst: BluestacksInstance,
    ops: ScreenOps,
    shareBounds: RectBounds,
    checkRiskLimit: RiskCheckFn | undefined,
    onStoryShare: (() => void) | undefined,
    onStatus: (text: string) => void,
    shareState: StoryShareState,
  ): Promise<boolean> {
    if (!shareState.enabled || inst.identityType === 'page' || shareState.limitHit) return false;
    if (Math.random() * 100 >= shareState.probability) return false;
    if (checkRiskLimit) {
      const cap = await checkRiskLimit('story-share');
      if (!cap.allowed) {
        shareState.limitHit = true;
        return false;
      }
    }
    const preXml = await ops.xml().catch(() => null);
    const hadTabBar = detectHomeTabBar(preXml) !== null;
    const preHadActionBars = extractActionBars(preXml).length > 0;
    await ops.tap(shareBounds.cx, shareBounds.cy, 1400);
    const { xml: sheetXml, png: sheetPng } = await ops.capture();
    const findSheetOption = async (
      sXml: LiteXmlNode | null,
      sPng: Buffer,
      pattern: RegExp,
    ): Promise<LiteXmlNode | null> => {
      const wideCands = filterClickableNodes(
        sXml,
        (n) =>
          n.bounds.y1 >= 520 &&
          n.bounds.y2 <= 1580 &&
          n.bounds.w >= 300 &&
          n.bounds.h >= 36 &&
          n.bounds.h <= 170,
        (a, b) => b.bounds.y1 - a.bounds.y1 || a.bounds.x1 - b.bounds.x1,
      ).slice(0, 20);
      const wideHit =
        wideCands.find((n) => pattern.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, ''))) ??
        (await ops.findOcr(sPng, wideCands, pattern))?.node ??
        null;
      if (wideHit) return wideHit;
      const tileCands = filterClickableNodes(
        sXml,
        (n) =>
          n.bounds.y1 >= 880 &&
          n.bounds.y2 <= 1560 &&
          n.bounds.w >= 120 &&
          n.bounds.w < 300 &&
          n.bounds.h >= 36 &&
          n.bounds.h <= 170,
        (a, b) => b.bounds.y1 - a.bounds.y1 || a.bounds.x1 - b.bounds.x1,
      ).slice(0, 10);
      return (
        tileCands.find((n) => pattern.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, ''))) ??
        (await ops.findOcr(sPng, tileCands, pattern))?.node ??
        null
      );
    };
    let prefetchedStoryOption: LiteXmlNode | null = null;
    let prefetchedMoreOption: LiteXmlNode | null = null;
    let sheetOpened =
      (await isBottomSheetOpen(sheetPng).catch(() => false)) ||
      (hadTabBar && detectHomeTabBar(sheetXml) === null) ||
      findTextInputNode(sheetXml) !== null;
    if (!sheetOpened) {
      prefetchedStoryOption = await findSheetOption(sheetXml, sheetPng, SHARE_TO_STORY_OPTION_RE);
      if (prefetchedStoryOption) {
        sheetOpened = true;
      } else {
        prefetchedMoreOption = await findSheetOption(sheetXml, sheetPng, SHARE_MORE_OPTIONS_RE);
        if (prefetchedMoreOption) sheetOpened = true;
      }
    }
    if (!sheetOpened) return false;
    const dismissShareOverlay = async () => {
      for (let b = 0; b < 3; b++) {
        const curPng = await ops.png().catch(() => null);
        const curXml = await ops.xml().catch(() => null);
        const stillOverlay =
          (curPng && (await isBottomSheetOpen(curPng).catch(() => false))) ||
          (hadTabBar && curXml !== null && detectHomeTabBar(curXml) === null) ||
          findTextInputNode(curXml) !== null ||
          (preHadActionBars &&
            curXml !== null &&
            extractActionBars(curXml).length === 0 &&
            findGroupSortButtonNode(curXml) === null);
        if (!stillOverlay) break;
        await ops.back(750);
        await ops.dismissDiscard().catch(() => null);
      }
    };
    let storyOption =
      prefetchedStoryOption ??
      (await findSheetOption(sheetXml, sheetPng, SHARE_TO_STORY_OPTION_RE));
    if (!storyOption) {
      const moreOption =
        prefetchedMoreOption ?? (await findSheetOption(sheetXml, sheetPng, SHARE_MORE_OPTIONS_RE));
      if (moreOption) {
        await ops.tap(moreOption.bounds.cx, moreOption.bounds.cy, 1500);
        const { xml: subXml, png: subPng } = await ops.capture();
        storyOption = await findSheetOption(subXml, subPng, SHARE_TO_STORY_OPTION_RE);
      }
    }
    if (!storyOption) {
      await dismissShareOverlay();
      return false;
    }
    onStatus('正在将帖子分享到个人快拍…');
    await ops.tap(storyOption.bounds.cx, storyOption.bounds.cy, 1800);
    const { xml: prevXml, png: prevPng } = await ops.capture();
    const inPreview =
      detectHomeTabBar(prevXml) === null && !(await isBottomSheetOpen(prevPng).catch(() => false));
    if (inPreview) {
      const prevCompact = (
        await ops.ocr(prevPng, makeCanonicalRect(0, 120, 900, 1520)).catch(() => '')
      ).replace(/\s+/g, '');
      if (POST_CONFIRM_TOAST_RE.test(prevCompact) || STORY_READBACK_RE.test(prevCompact)) {
        onStoryShare?.();
        return true;
      }
      const shareCands = filterClickableNodes(
        prevXml,
        (n) =>
          (n.bounds.y1 >= 1150 && n.bounds.w >= 120 && n.bounds.h >= 38) ||
          (n.bounds.y1 <= 180 && n.bounds.x1 >= 520 && n.bounds.h >= 34 && n.bounds.h <= 125),
        (a, b) => b.bounds.y1 - a.bounds.y1 || b.bounds.x2 - a.bounds.x2,
      );
      let confirmBtn =
        shareCands.find((n) =>
          STORY_SHARE_CTA_RE.test(`${n.text}${n.contentDesc}`.replace(/\s+/g, '')),
        ) ??
        (await ops.findOcr(prevPng, shareCands, STORY_SHARE_CTA_RE))?.node ??
        null;
      if (!confirmBtn) {
        for (const cand of shareCands) {
          if (cand.bounds.y1 >= 1250 && (await isSolidBlueButton(prevPng, cand.bounds))) {
            confirmBtn = cand;
            break;
          }
        }
      }
      if (!confirmBtn) {
        await dismissShareOverlay();
        return false;
      }
      await ops.tap(confirmBtn.bounds.cx, confirmBtn.bounds.cy, 1400);
    }
    for (let tick = 0; tick < 5; tick++) {
      const { xml: afterXml, png: afterPng } = await ops.capture();
      const compact = (
        await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1480)).catch(() => '')
      ).replace(/\s+/g, '');
      if (POST_ERROR_OCR_RE.test(compact)) {
        await dismissShareOverlay();
        return false;
      }
      if (
        POST_CONFIRM_TOAST_RE.test(compact) ||
        STORY_READBACK_RE.test(compact) ||
        (inPreview && detectHomeTabBar(afterXml) !== null)
      ) {
        onStoryShare?.();
        return true;
      }
      await ops.wait(1600);
    }
    await dismissShareOverlay();
    return false;
  }
  private async swipeWithHumanVariation(
    ops: ScreenOps,
    deadline: number,
    humanLevel: 'standard' | 'light' | 'off',
    allowUpward: boolean,
  ): Promise<void> {
    if (Date.now() >= deadline) return;
    await swipeVertical(ops, 1180, 1280, 430, 540, 740, 920, 850, 1650);
    if (humanLevel !== 'off' && allowUpward && Date.now() + 1800 < deadline) {
      const upChance = humanLevel === 'standard' ? 0.14 : 0.06;
      if (Math.random() < upChance) {
        await swipeVertical(ops, 520, 660, 920, 1080, 480, 640, 900, 1700);
      }
    }
  }
  private async interactWithVisibleFeedBar(
    inst: BluestacksInstance,
    ops: ScreenOps,
    xml: LiteXmlNode | null,
    png: Buffer,
    deadline: number,
    humanLevel: 'standard' | 'light' | 'off',
    commentState: CommentBrowseState,
    shareState: StoryShareState,
    tryLike: (png: Buffer, findBounds: () => Promise<RectBounds | undefined>) => Promise<boolean>,
    checkRiskLimit: RiskCheckFn | undefined,
    onStoryShare: (() => void) | undefined,
    onStatus: (text: string) => void,
  ): Promise<void> {
    const bar = extractActionBars(xml).find(
      (b) => b.likeBounds.y1 >= 160 && b.likeBounds.y2 <= 1520,
    );
    await tryLike(png, async () => bar?.likeBounds);
    await this.tryExpandPostText(ops, xml, png, deadline, humanLevel);
    if (
      bar &&
      commentState.enabled &&
      humanLevel !== 'off' &&
      commentState.opened < commentState.maxOpens &&
      Math.random() < (humanLevel === 'standard' ? 0.22 : 0.1) &&
      (await this.browseCommentsReadOnly(ops, bar.commentBounds, deadline, onStatus))
    ) {
      commentState.opened++;
    }
    if (bar && Date.now() + 5000 < deadline) {
      await this.trySharePostToStory(
        inst,
        ops,
        bar.shareBounds,
        checkRiskLimit,
        onStoryShare,
        onStatus,
        shareState,
      );
    }
  }
  private async runLikeBrowseLoop(
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
    onAction: () => void,
    checkRiskLimit: RiskCheckFn | undefined,
    cfg: {
      minMs?: number;
      navTarget: 'home' | 'reels' | 'groups';
      openUrl: string;
      openWait: [number, number];
      openStatus: string;
      noun: string;
      step: (
        idx: number,
        deadline: number,
        status: string,
        tryLike: (
          png: Buffer,
          findBounds: () => Promise<RectBounds | undefined>,
        ) => Promise<boolean>,
      ) => Promise<void>;
      after?: () => Promise<void>;
    },
  ): Promise<{ likes: number }> {
    const deadline = stepDeadline(spec.durationMinutes ?? 1, cfg.minMs),
      maxLikes = Math.max(0, spec.maxLikes ?? 2),
      likeProb = Math.max(0, Math.min(1, (spec.likeProbability ?? 35) / 100));
    let likes = 0,
      likeLimitHit = false;
    onStatus(cfg.openStatus);
    await navigateInFbLite(ops, cfg.navTarget, {
      fallbackUrl: cfg.openUrl,
      waitMs: randInt(...cfg.openWait),
    });
    for (let idx = 1; Date.now() < deadline; idx++) {
      ops.guard();
      const status = likeLimitHit
        ? `已达点赞上限 · 继续${cfg.noun} (${leftSec(deadline)}s)`
        : `正在${cfg.noun} (${leftSec(deadline)}s · 已赞 ${likes}/${maxLikes})`;
      onStatus(status);
      await cfg.step(idx, deadline, status, async (png, findBounds) => {
        if (likeLimitHit || likes >= maxLikes || Math.random() >= likeProb) return false;
        const cap = checkRiskLimit ? await checkRiskLimit('like') : { allowed: true, reason: null };
        if (!cap.allowed) {
          likeLimitHit = true;
          onStatus(`${cap.reason ?? '今日点赞已达上限'} · 继续${cfg.noun} (${leftSec(deadline)}s)`);
          return false;
        }
        const bounds = await findBounds();
        if (!bounds || !(await this.tryLikeBounds(ops, png, bounds, randInt(850, 1450), onAction)))
          return false;
        likes++;
        return true;
      });
    }
    await cfg.after?.();
    return { likes };
  }
  private runFeedStep(
    inst: BluestacksInstance,
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
    onAction: () => void,
    checkRiskLimit?: RiskCheckFn,
    onStoryShare?: () => void,
  ) {
    const humanLevel = spec.humanization ?? 'standard';
    const commentState: CommentBrowseState = {
      enabled: spec.browseComments ?? true,
      opened: 0,
      maxOpens: 3,
    };
    const shareState: StoryShareState = {
      enabled: Boolean(spec.shareToStoryEnabled),
      probability: spec.shareToStoryProbability ?? 5,
      limitHit: false,
    };
    return this.runLikeBrowseLoop(ops, spec, onStatus, onAction, checkRiskLimit, {
      navTarget: 'home',
      openUrl: 'https://www.facebook.com/',
      openWait: [1900, 2600],
      openStatus: '正在打开首页信息流…',
      noun: '浏览首页',
      step: async (scrollCount, deadline, _st, tryLike) => {
        const { xml, png } = await ops.capture();
        if (scrollCount === 1 || scrollCount % 4 === 0) await ops.healthy(xml, png);
        await this.interactWithVisibleFeedBar(
          inst,
          ops,
          xml,
          png,
          deadline,
          humanLevel,
          commentState,
          shareState,
          tryLike,
          checkRiskLimit,
          onStoryShare,
          onStatus,
        );
        await ops.wait(Math.min(Math.max(1400, deadline - Date.now()), randInt(2500, 5400)));
        await this.swipeWithHumanVariation(ops, deadline, humanLevel, scrollCount >= 2);
      },
    });
  }
  private runReelsStep(
    inst: BluestacksInstance,
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
    onAction: () => void,
    checkRiskLimit?: RiskCheckFn,
    onStoryShare?: () => void,
  ) {
    const centerFrameBounds = makeCanonicalRect(120, 260, 780, 1180);
    const humanLevel = spec.humanization ?? 'standard';
    const commentState: CommentBrowseState = {
      enabled: spec.browseComments ?? true,
      opened: 0,
      maxOpens: 3,
    };
    const shareState: StoryShareState = {
      enabled: Boolean(spec.shareToStoryEnabled),
      probability: spec.shareToStoryProbability ?? 5,
      limitHit: false,
    };
    return this.runLikeBrowseLoop(ops, spec, onStatus, onAction, checkRiskLimit, {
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
        const commentBtn = matchRail(/评论|評論|comment/i, 1);
        if (
          commentBtn &&
          commentState.enabled &&
          humanLevel !== 'off' &&
          commentState.opened < commentState.maxOpens &&
          Math.random() < (humanLevel === 'standard' ? 0.22 : 0.1) &&
          (await this.browseCommentsReadOnly(ops, commentBtn.bounds, deadline, onStatus))
        ) {
          commentState.opened++;
        }
        const shareBtn = matchRail(/分享|share/i, 2);
        if (shareBtn && Date.now() + 5000 < deadline) {
          await this.trySharePostToStory(
            inst,
            ops,
            shareBtn.bounds,
            checkRiskLimit,
            onStoryShare,
            onStatus,
            shareState,
          );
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
  private async runGroupsStep(
    inst: BluestacksInstance,
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
    onLike: () => void,
    onGroupJoin: () => void,
    onStoryShare: () => void,
    checkRiskLimit?: RiskCheckFn,
  ): Promise<{ likes: number; joined: number; skipped: boolean; note?: string }> {
    if (inst.identityType === 'page')
      return {
        likes: 0,
        joined: 0,
        ...skipStep(onStatus, '跳过小组浏览：当前为专页身份，Facebook 专页不支持个人小组浏览/加群'),
      };
    const mode = spec.groupBrowseMode ?? 'mixed';
    const deadline = stepDeadline(spec.durationMinutes ?? 1);
    const maxLikes = Math.max(0, spec.maxLikes ?? 2);
    const likeProb = Math.max(0, Math.min(1, (spec.likeProbability ?? 35) / 100));
    const humanLevel = spec.humanization ?? 'standard';
    const visitTargetCount =
      mode === 'feed_only' || mode === 'discover' ? 0 : Math.max(0, spec.visitMyGroupsCount ?? 2);
    const maxJoins =
      mode === 'feed_only' || mode === 'my_groups' ? 0 : Math.max(0, spec.maxJoins ?? 0);
    const commentState: CommentBrowseState = {
      enabled: spec.browseComments ?? true,
      opened: 0,
      maxOpens: 3,
    };
    const shareState: StoryShareState = {
      enabled: Boolean(spec.shareToStoryEnabled),
      probability: spec.shareToStoryProbability ?? 5,
      limitHit: false,
    };
    let likes = 0,
      joined = 0,
      likeLimitHit = false;
    const tryLikePost = async (png: Buffer, findBounds: () => Promise<RectBounds | undefined>) => {
      if (likeLimitHit || likes >= maxLikes || Math.random() >= likeProb) return false;
      const cap = checkRiskLimit ? await checkRiskLimit('like') : { allowed: true, reason: null };
      if (!cap.allowed) {
        likeLimitHit = true;
        return false;
      }
      const bounds = await findBounds();
      if (!bounds || !(await this.tryLikeBounds(ops, png, bounds, randInt(850, 1450), onLike)))
        return false;
      likes++;
      return true;
    };
    const switchGroupsSubTab = async (pattern: RegExp, fallbackUrl: string): Promise<boolean> => {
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
    const safeBackInGroups = async () => {
      let xml = await ops.xml().catch(() => null);
      if (xml === null) {
        await ops.wait(400);
        xml = await ops.xml().catch(() => null);
      }
      if (detectHomeTabBar(xml) === null) await ops.back(900);
    };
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
        onStatus(`正在浏览小组动态 (${leftSec(deadline)}s · 已赞 ${likes}/${maxLikes})`);
        const { xml, png } = await ops.capture();
        await this.interactWithVisibleFeedBar(
          inst,
          ops,
          xml,
          png,
          feedDeadline,
          humanLevel,
          commentState,
          shareState,
          tryLikePost,
          checkRiskLimit,
          onStoryShare,
          onStatus,
        );
        await ops.wait(Math.min(Math.max(1200, feedDeadline - Date.now()), randInt(2200, 4400)));
        await this.swipeWithHumanVariation(ops, feedDeadline, humanLevel, idx >= 2);
      }
    }
    if (visitTargetCount > 0 && Date.now() < deadline) {
      onStatus('正在打开已加入的小组列表…');
      await switchGroupsSubTab(MY_GROUPS_TAB_RE, 'https://www.facebook.com/groups/joins/');
      const visitedKeys = new Set<string>();
      for (let gIdx = 0; gIdx < visitTargetCount && Date.now() < deadline; gIdx++) {
        ops.guard();
        let { xml: listXml, png: listPng } = await ops.capture();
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
        let rows = findRows(listXml);
        if (gIdx > 0 && rows.length === 0) {
          await switchGroupsSubTab(MY_GROUPS_TAB_RE, 'https://www.facebook.com/groups/joins/');
          ({ xml: listXml, png: listPng } = await ops.capture());
          rows = findRows(listXml);
        }
        let pickedRow: LiteXmlNode | null = null;
        let pickedLabel = '';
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
          ) {
            continue;
          }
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
          await this.interactWithVisibleFeedBar(
            inst,
            ops,
            gXml,
            gPng,
            insideDeadline,
            humanLevel,
            commentState,
            shareState,
            tryLikePost,
            checkRiskLimit,
            onStoryShare,
            onStatus,
          );
          await ops.wait(
            Math.min(Math.max(1000, insideDeadline - Date.now()), randInt(1600, 3200)),
          );
          await this.swipeWithHumanVariation(ops, insideDeadline, humanLevel, s >= 2);
        }
        await safeBackInGroups();
      }
    }
    if ((mode === 'discover' || mode === 'mixed') && Date.now() < deadline) {
      onStatus('正在浏览推荐小组 (Discover)…');
      await switchGroupsSubTab(DISCOVER_GROUPS_TAB_RE, 'https://www.facebook.com/groups/discover/');
      let joinLimitHit = false;
      for (let dIdx = 1; Date.now() < deadline; dIdx++) {
        ops.guard();
        const { xml: discXml, png: discPng } = await ops.capture();
        if (maxJoins > 0 && joined < maxJoins && !joinLimitHit) {
          const cap = checkRiskLimit
            ? await checkRiskLimit('group-join')
            : { allowed: true, reason: null };
          if (!cap.allowed) {
            joinLimitHit = true;
          } else {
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
                xmlLabel ||
                (await ops.ocr(discPng, btn.bounds).catch(() => '')).replace(/\s+/g, '');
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
                await safeBackInGroups();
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
                  beforeBtnSig &&
                  afterBtnSig &&
                  signatureSimilarity(beforeBtnSig, afterBtnSig) < 0.97,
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
              if (leftDiscover && !DISCOVER_GROUPS_TAB_RE.test(afterTxt)) {
                await safeBackInGroups();
              }
            }
          }
        }
        await ops.wait(Math.min(Math.max(1100, deadline - Date.now()), randInt(1800, 3600)));
        await this.swipeWithHumanVariation(ops, deadline, humanLevel, dIdx >= 2);
      }
    }
    return { likes, joined, skipped: false };
  }
  private async runMarketplaceStep(
    inst: BluestacksInstance,
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
  ): Promise<{ skipped: boolean; note?: string }> {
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
  private async runFriendsStep(
    inst: BluestacksInstance,
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    onStatus: (text: string) => void,
    onAction: () => void,
    checkRiskLimit?: RiskCheckFn,
  ): Promise<{ accepted: number; skipped: boolean; note?: string }> {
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
        } else if (!FRIEND_CONFIRM_OCR_RE.test(btnCompact)) {
          continue;
        }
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
  private async verifyPublishOutcome(
    ops: ScreenOps,
    opts: {
      timeoutMs: number;
      abortLabel: string;
      errReason: string;
      unconfirmedReason: string;
      timeoutReason: string;
      homeWaitMs: number;
      homeRect: ReturnType<typeof makeCanonicalRect>;
      checkHome: (homeText: string, homeXml: Awaited<ReturnType<ScreenOps['xml']>>) => boolean;
      allowHomeUploadingPoll?: boolean;
      onHomeUnconfirmed?: () => Promise<boolean>;
    },
  ): Promise<{ ok: boolean; reason?: string }> {
    for (const deadline = Date.now() + opts.timeoutMs; Date.now() < deadline;) {
      await ops.wait(1200);
      const { xml: afterXml, png: afterPng } = await ops.capture();
      const abn = await ops.abnormal(afterXml, afterPng);
      if (abn) throw new Error(`账号异常 (${abn})，已中止${opts.abortLabel}`);
      const bodyText = (await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1480))).replace(
        /\s+/g,
        '',
      );
      if (POST_ERROR_OCR_RE.test(bodyText)) {
        await ops.captureFailureEvidence?.('active-publish-err', opts.errReason, {
          xml: afterXml,
          png: afterPng,
          ocrText: bodyText,
        });
        return { ok: false, reason: opts.errReason };
      }
      if (POST_CONFIRM_TOAST_RE.test(bodyText)) return { ok: true };
      if (detectHomeTabBar(afterXml)) {
        await ops.wait(opts.homeWaitMs);
        const { xml: homeXml, png: homePng } = await ops.capture();
        const homeAbn = await ops.abnormal(homeXml, homePng);
        if (homeAbn) {
          await ops.captureFailureEvidence?.('active-abnormal', `账号异常: ${homeAbn}`, {
            xml: homeXml,
            png: homePng,
          });
          throw new Error(`账号异常 (${homeAbn})，已中止${opts.abortLabel}核验`);
        }
        const homeText = (await ops.ocr(homePng, opts.homeRect)).replace(/\s+/g, '');
        if (POST_ERROR_OCR_RE.test(homeText)) {
          await ops.captureFailureEvidence?.('active-publish-err', opts.errReason, {
            xml: homeXml,
            png: homePng,
            ocrText: homeText,
          });
          return { ok: false, reason: opts.errReason };
        }
        if (
          opts.allowHomeUploadingPoll &&
          STORY_UPLOADING_RE.test(homeText) &&
          Date.now() + 2500 < deadline
        ) {
          await ops.wait(1800);
          continue;
        }
        if (POST_CONFIRM_TOAST_RE.test(homeText) || opts.checkHome(homeText, homeXml))
          return { ok: true };
        if (opts.onHomeUnconfirmed && (await opts.onHomeUnconfirmed())) return { ok: true };
        await ops.captureFailureEvidence?.('active-unconfirmed', opts.unconfirmedReason, {
          xml: homeXml,
          png: homePng,
          ocrText: homeText,
        });
        return { ok: false, reason: opts.unconfirmedReason };
      }
    }
    await ops.captureFailureEvidence?.('active-timeout', opts.timeoutReason);
    return { ok: false, reason: opts.timeoutReason };
  }
  private async runPostOrStoryStep(
    ops: ScreenOps,
    spec: BluestacksActiveStepSpec,
    signal: AbortSignal,
    onStatus: (text: string) => void,
    onAction: () => void,
  ): Promise<{ published: number; skipped: boolean; attempted: boolean; note?: string }> {
    const caption = spec.caption?.trim() ?? '',
      mediaPath = spec.mediaPath?.trim() ?? '',
      hasMedia = Boolean(mediaPath && existsSync(mediaPath)),
      isVideo = hasMedia && VIDEO_FILE_RE.test(mediaPath);
    if (!caption && !hasMedia)
      return {
        published: 0,
        attempted: false,
        ...skipStep(onStatus, '跳过发布步骤：未提供有效文案或本地媒体文件'),
      };
    const pushedRemote: string[] = [],
      safeBack = async () => {
        if (detectHomeTabBar(await ops.xml()) === null) await ops.back(0);
      };
    let published = false;
    try {
      if (hasMedia) {
        onStatus('正在推送媒体文件到模拟器相册…');
        pushedRemote.push(await this.devices.pushMediaToGallery(ops.serial, mediaPath, signal));
      }
      onStatus(spec.type === 'story' ? '正在打开发布快拍入口…' : '正在打开时间线发帖编辑页…');
      await navigateInFbLite(ops, 'home', {
        fallbackUrl: 'https://www.facebook.com/',
        waitMs: 2200,
      });
      if (spec.type === 'story') {
        const pickCard1 = async (xml: Awaited<ReturnType<ScreenOps['xml']>>, png: Buffer) => {
          const cands = filterClickableNodes(
            xml,
            (n) =>
              n.bounds.x1 <= 80 &&
              n.bounds.w >= 140 &&
              n.bounds.w <= 340 &&
              n.bounds.y1 >= 180 &&
              n.bounds.y2 <= 880 &&
              n.bounds.h >= 200,
            (a, b) => a.bounds.x1 - b.bounds.x1,
          );
          return (await ops.findOcr(png, cands, STORY_CREATE_RE))?.node ?? cands[0] ?? null;
        };
        let { xml: homeXml, png: homePng } = await ops.capture();
        let storyCard = await pickCard1(homeXml, homePng);
        let enteredStory = false;
        for (let attempt = 0; attempt < 3 && storyCard; attempt++) {
          const tapX = storyCard.bounds.cx;
          const tapY =
            attempt === 0
              ? storyCard.bounds.cy
              : attempt === 1
                ? Math.min(
                    storyCard.bounds.y2 - 40,
                    storyCard.bounds.y1 + Math.round(storyCard.bounds.h * 0.68),
                  )
                : storyCard.bounds.y1 + Math.round(storyCard.bounds.h * 0.55);
          await ops.tap(tapX, tapY, attempt === 2 ? 2600 : 2400);
          await ops.dismissMediaPermissions?.();
          const afterXml = await ops.xml();
          if (afterXml && detectHomeTabBar(afterXml) === null) {
            enteredStory = true;
            break;
          }
          if (attempt === 1) {
            ({ xml: homeXml, png: homePng } = await ops.capture());
            storyCard = await pickCard1(homeXml, homePng);
          }
        }
        if (!enteredStory) {
          await ops.captureFailureEvidence?.(
            'active-story-entry',
            storyCard ? '点击创建快拍卡片后仍停留在首页' : '未找到首页创建快拍入口',
            { xml: homeXml, png: homePng },
          );
          return {
            published: 0,
            skipped: true,
            attempted: false,
            note: storyCard
              ? '未能进入快拍创建页，已安全退出'
              : '未找到首页创建快拍入口，已安全退出',
          };
        }
        if (pushedRemote.length > 0) {
          onStatus('正在选择快拍媒体…');
          let gridTiles: ReturnType<typeof extractGalleryGridTiles> = [];
          let pickerPng: Buffer | null = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await ops.wait(900);
            const { xml: pXml, png: pPng } = await ops.capture();
            pickerPng = pPng;
            const strictGrid = extractGalleryGridTiles(pXml).filter((t) => t.bounds.y1 >= 310);
            gridTiles =
              strictGrid.length > 0
                ? strictGrid
                : flattenLiteNodes(pXml)
                    .filter(
                      (n) =>
                        n.bounds.y1 >= 310 &&
                        n.bounds.y2 <= 1540 &&
                        n.bounds.w >= 160 &&
                        n.bounds.w <= 460 &&
                        n.bounds.h >= 180 &&
                        n.bounds.h <= 720,
                    )
                    .sort(
                      (a, b) =>
                        Math.round(a.bounds.y1 / 120) - Math.round(b.bounds.y1 / 120) ||
                        a.bounds.x1 - b.bounds.x1,
                    );
            if (gridTiles.length > 0) break;
          }
          let pickedTile: (typeof gridTiles)[number] | null = null;
          if (pickerPng) {
            for (let i = 0; i < Math.min(8, gridTiles.length); i++) {
              const tile = gridTiles[i];
              if (!tile) continue;
              const tTxt = (await ops.ocr(pickerPng, tile.bounds).catch(() => '')).replace(
                /\s+/g,
                '',
              );
              const nTxt = `${tile.text} ${tile.contentDesc}`.replace(/\s+/g, '');
              if (/相机|相機|camera|拍照|录像|錄影/i.test(tTxt + nTxt)) continue;
              if (i === 0 && (await isGalleryCameraTile(pickerPng, tile.bounds))) continue;
              if (isVideo && /\d+:\d{2}/.test(tTxt + nTxt)) {
                pickedTile = tile;
                break;
              }
              pickedTile ??= tile;
              if (!isVideo) break;
            }
          }
          if (!pickedTile) {
            await ops.captureFailureEvidence?.('active-story-gallery', '未在快拍相册找到媒体格');
            return (
              await safeBack(),
              {
                published: 0,
                skipped: true,
                attempted: false,
                note: '未在快拍相册找到可用图片/视频，已安全退出',
              }
            );
          }
          await ops.tap(pickedTile.bounds.cx, pickedTile.bounds.cy, 2200);
          await ops.dismissMediaPermissions?.();
        } else if (caption) {
          onStatus('正在进入纯文字快拍编辑页…');
          const { xml: entryXml, png: entryPng } = await ops.capture();
          const modeCands = filterClickableNodes(
            entryXml,
            (n) =>
              n.bounds.y1 >= 90 &&
              n.bounds.y2 <= 460 &&
              n.bounds.w >= 90 &&
              n.bounds.w <= 380 &&
              n.bounds.h >= 56 &&
              n.bounds.h <= 340,
            (a, b) => a.bounds.x1 - b.bounds.x1 || a.bounds.y1 - b.bounds.y1,
          );
          let textMode: (typeof modeCands)[number] | null = null;
          for (const mc of modeCands) {
            const label = (
              `${mc.text}${mc.contentDesc}` || (await ops.ocr(entryPng, mc.bounds).catch(() => ''))
            ).replace(/\s+/g, '');
            if (STORY_TEXT_EXCLUDE_RE.test(label)) continue;
            if (STORY_TEXT_MODE_RE.test(label)) {
              textMode = mc;
              break;
            }
          }
          textMode ??=
            modeCands.find((n) => n.bounds.x1 <= 80 && n.bounds.w >= 180 && n.bounds.h >= 90) ??
            null;
          if (!textMode) {
            await ops.captureFailureEvidence?.('active-story-text-entry', '未找到文字快拍入口', {
              xml: entryXml,
              png: entryPng,
            });
            return (
              await safeBack(),
              {
                published: 0,
                skipped: true,
                attempted: false,
                note: '未找到文字快拍入口，已安全退出',
              }
            );
          }
          await ops.tap(textMode.bounds.cx, textMode.bounds.cy, 1900);
          const { xml: textXml, png: textPng } = await ops.capture();
          const textInput = findTextInputNode(textXml);
          await pasteWithSignatureCheck(
            ops,
            textPng,
            textInput?.bounds.cx ?? 450,
            textInput?.bounds.cy ?? 720,
            textInput?.bounds ?? null,
            caption,
          );
          const { xml: doneXml, png: donePng } = await ops.capture();
          const doneCands = filterClickableNodes(
            doneXml,
            (n) =>
              n.bounds.y1 <= 200 && n.bounds.x1 >= 580 && n.bounds.h >= 24 && n.bounds.h <= 125,
          );
          const doneBtn = await ops.findOcr(
            donePng,
            doneCands,
            /^(?:完成|确定|done|ok|finished|ပြီးပြီ|xong|เสร็จสิ้น)$/i,
          );
          if (doneBtn) await ops.tap(doneBtn.node.bounds.cx, doneBtn.node.bounds.cy, 1500);
        }
        const { xml: storyXml, png: storyPng } = await ops.capture(),
          shareCands = filterClickableNodes(
            storyXml,
            (n) =>
              (n.bounds.y1 >= 1200 && n.bounds.w >= 120 && n.bounds.h >= 38) ||
              (n.bounds.y1 <= 180 && n.bounds.x1 >= 520 && n.bounds.h >= 34 && n.bounds.h <= 125),
            (a, b) => b.bounds.y1 - a.bounds.y1 || b.bounds.x2 - a.bounds.x2,
          );
        let shareBtn =
          shareCands.find((n) =>
            STORY_SHARE_CTA_RE.test(`${n.text}${n.contentDesc}`.replace(/\s+/g, '')),
          ) ??
          (await ops.findOcr(storyPng, shareCands, STORY_SHARE_CTA_RE))?.node ??
          null;
        if (!shareBtn) {
          for (const cand of shareCands) {
            if (cand.bounds.y1 >= 1280 && (await isSolidBlueButton(storyPng, cand.bounds))) {
              shareBtn = cand;
              break;
            }
          }
        }
        if (shareBtn) {
          onStatus('正在发布快拍…');
          await ops.tap(shareBtn.bounds.cx, shareBtn.bounds.cy);
          const check = await this.verifyPublishOutcome(ops, {
            timeoutMs: isVideo ? 45_000 : 32_000,
            abortLabel: '快拍发布',
            errReason: '快拍发布受限或失败',
            unconfirmedReason:
              'UNKNOWN: UNCONFIRMED 快拍提交后未观察到明确发布成功提示或快拍栏回读证据',
            timeoutReason: 'UNKNOWN: UNCONFIRMED 未能确认快拍发布完成，已安全退出',
            homeWaitMs: 1800,
            homeRect: makeCanonicalRect(0, 140, 900, 860),
            allowHomeUploadingPoll: true,
            checkHome: (t) => STORY_READBACK_RE.test(t),
          });
          if (check.ok)
            return (
              (published = true),
              onAction(),
              { published: 1, skipped: false, attempted: true }
            );
          return (
            await safeBack(),
            {
              published: 0,
              skipped: true,
              attempted: true,
              note: check.reason ?? 'UNKNOWN: UNCONFIRMED 快拍未确认',
            }
          );
        }
        await ops.captureFailureEvidence?.('active-story-no-share', '未找到快拍分享按钮', {
          xml: storyXml,
          png: storyPng,
        });
        return (
          await safeBack(),
          { published: 0, skipped: true, attempted: true, note: '未找到快拍分享按钮，已安全退出' }
        );
      }
      const { xml: homeXml, png: homePng } = await ops.capture();
      let openedComposer = findTextInputNode(homeXml) !== null;
      if (!openedComposer) {
        const cands = filterClickableNodes(
          homeXml,
          (n) =>
            n.bounds.y1 >= 110 &&
            n.bounds.y2 <= 620 &&
            n.bounds.w >= 260 &&
            n.bounds.h >= 38 &&
            n.bounds.h <= 135,
        );
        const hit =
          cands.find((n) =>
            /分享新鲜事|分享新鮮事|写点什么|寫點什麼|说点什么|說點什麼|what'?sonyourmind|createpost|တစ်ခုခုရေး|bạnđangnghĩgì/i.test(
              `${n.text} ${n.contentDesc}`.replace(/\s+/g, ''),
            ),
          ) ??
          (
            await ops.findOcr(
              homePng,
              cands,
              /分享新鲜事|分享新鮮事|写点什么|寫點什麼|说点什么|說點什麼|what'?sonyourmind|createpost|发布帖子|發佈貼文|တစ်ခုခုရေး|bạnđangnghĩgì/i,
            )
          )?.node ??
          null;
        for (const [x, y] of [
          ...(hit ? [[hit.bounds.cx, hit.bounds.cy] as [number, number]] : []),
          [420, 218] as [number, number],
          [420, 272] as [number, number],
        ]) {
          await ops.tap(x, y, 1800);
          if (await ops.waitForComposerReady(14000)) {
            openedComposer = true;
            break;
          }
          if (detectHomeTabBar(await ops.xml()) === null) break;
        }
      }
      let { xml: compXml, png: compPng } = await ops.capture();
      const inputNode = findTextInputNode(compXml);
      if (!openedComposer || !inputNode)
        return (
          await safeBack(),
          {
            published: 0,
            skipped: true,
            attempted: false,
            note: '未能打开时间线发帖编辑框，已安全退出',
          }
        );
      if (caption) {
        onStatus('正在输入帖子文案…');
        const captionVerified = await pasteWithSignatureCheck(
          ops,
          compPng,
          inputNode.bounds.cx,
          inputNode.bounds.cy,
          inputNode.bounds,
          caption,
        );
        if (!captionVerified && !hasMedia) {
          await ops.dismissDiscard().catch(() => null);
          return {
            published: 0,
            skipped: true,
            attempted: false,
            note: '未能确认帖子文案已粘贴进输入框，已取消防发空帖',
          };
        }
      }
      if (pushedRemote.length > 0) {
        onStatus('正在选择相册媒体…');
        const MEDIA_RE =
          /照片|视频|相片|影片|图库|相册|photo|video|gallery|media|image|ဓာတ်ပုံ|ဗီဒီယို|ảnh/i;
        const findMediaNode = async () => {
          ({ xml: compXml, png: compPng } = await ops.capture());
          const rows = filterClickableNodes(
            compXml,
            (n) =>
              n.bounds.y1 >= 420 &&
              n.bounds.y2 <= 1560 &&
              n.bounds.w >= 40 &&
              n.bounds.h >= 36 &&
              n.bounds.h <= 130,
            (a, b) => b.bounds.w - a.bounds.w || a.bounds.y1 - b.bounds.y1,
          );
          return (
            rows.find((n) =>
              MEDIA_RE.test(`${n.text} ${n.contentDesc} ${n.resourceId}`.replace(/\s+/g, '')),
            ) ??
            (await ops.findOcr(compPng, rows, MEDIA_RE))?.node ??
            null
          );
        };
        const mediaNode = (await findMediaNode()) ?? (await ops.back(700), await findMediaNode());
        const attached = mediaNode
          ? (await ops.tap(mediaNode.bounds.cx, mediaNode.bounds.cy, 2400),
            await ops.attachMedia(true, isVideo ? 'video' : 'image'))
          : false;
        if (!attached)
          return (
            await ops.dismissDiscard(),
            {
              published: 0,
              skipped: true,
              attempted: false,
              note: '未能从模拟器相册附加图片/视频，已取消发布',
            }
          );
      }
      ({ xml: compXml, png: compPng } = await ops.capture());
      const postBtnCands = filterClickableNodes(
        compXml,
        (n) =>
          (n.bounds.x2 >= 800 &&
            n.bounds.x1 >= 440 &&
            n.bounds.y1 <= 155 &&
            n.bounds.h >= 34 &&
            n.bounds.h <= 115) ||
          (n.bounds.w >= 450 && n.bounds.y1 >= 880 && n.bounds.y2 <= 1585 && n.bounds.h >= 40),
        (a, b) => b.bounds.y1 - a.bounds.y1,
      );
      for (const pb of postBtnCands) {
        const pt = await ops.ocr(compPng, pb.bounds);
        if (
          /发布|發佈|post|တင်|đăng|โพสต์/i.test(pt) ||
          (await isSolidBlueButton(compPng, pb.bounds))
        ) {
          onStatus('正在提交发布…');
          await ops.tap(pb.bounds.cx, pb.bounds.cy, 1500);
          const captionNorm = caption.replace(/\s+/g, '').slice(0, 14);
          const check = await this.verifyPublishOutcome(ops, {
            timeoutMs: pushedRemote.length > 0 ? (isVideo ? 45_000 : 24_000) : 14_000,
            abortLabel: '发帖',
            errReason: '时间线发帖受限或失败',
            unconfirmedReason: 'UNKNOWN: UNCONFIRMED 贴文提交后未确认到成功提示或信息流回读证据',
            timeoutReason: 'UNKNOWN: UNCONFIRMED 发帖结果未确认',
            homeWaitMs: 1500,
            homeRect: makeCanonicalRect(0, 160, 900, 1480),
            checkHome: (t, x) =>
              (captionNorm.length >= 4 && t.includes(captionNorm)) ||
              (/刚刚|剛剛|justnow|1分钟前|1m\b|ယခုလေးတင်|vừaxong|เมื่อสักครู่/i.test(t) &&
                extractActionBars(x).length > 0),
            onHomeUnconfirmed: async () => {
              const ownProf = await ops.openOwnProfileTimeline?.().catch(() => null);
              if (!ownProf) return false;
              const abn = await ops.abnormal(ownProf.xml, ownProf.png);
              if (abn) throw new Error(`账号异常 (${abn})，已中止时间线核验`);
              const profText = (
                await ops.ocr(ownProf.png, makeCanonicalRect(0, 120, 900, 1480))
              ).replace(/\s+/g, '');
              return (
                POST_CONFIRM_TOAST_RE.test(profText) ||
                (captionNorm.length >= 4 && profText.includes(captionNorm)) ||
                (/刚刚|剛剛|justnow|1分钟前|1m\b|ယခုလေးတင်|vừaxong|เมื่อสักครู่/i.test(profText) &&
                  extractActionBars(ownProf.xml).length > 0)
              );
            },
          });
          if (check.ok)
            return (
              (published = true),
              onAction(),
              { published: 1, skipped: false, attempted: true }
            );
          return (
            await safeBack(),
            {
              published: 0,
              skipped: true,
              attempted: true,
              note: check.reason ?? 'UNKNOWN: UNCONFIRMED 发帖未确认',
            }
          );
        }
      }
      return (
        await safeBack(),
        { published: 0, skipped: true, attempted: true, note: '未能确认发布按钮或发布结果' }
      );
    } finally {
      if (pushedRemote.length > 0 && !published)
        await this.devices.cleanupPushedMedia(ops.serial, pushedRemote).catch(() => {});
    }
  }
  run: BluestacksActiveRunnerPort['run'] = async (instanceId, steps, signal, callbacks) => {
    const outcome: BluestacksActiveRunOutcome = {
      completedSteps: 0,
      skippedSteps: 0,
      likes: 0,
      acceptedFriends: 0,
      published: 0,
      storyShares: 0,
      groupJoins: 0,
      notes: [],
    };
    if (steps.length === 0) return outcome;
    callbacks.status('正在校验蓝蝶连接与 FB Lite 账号身份…');
    const inst = await this.devices.ensureReadyAndLoggedIn(instanceId, signal),
      ops = createScreenOps(this.devices, this.ocr, inst, signal),
      recordSkipped = (r: { skipped: boolean; note?: string }) => {
        if (r.skipped) {
          outcome.skippedSteps++;
          if (r.note) outcome.notes.push(r.note);
        } else outcome.completedSteps++;
      };
    for (let i = 0; i < steps.length; i++) {
      ops.guard();
      const step = steps[i];
      if (!step) continue;
      callbacks.onStepChange?.(i);
      const stepStart = Date.now();
      let stepFriends = 0;
      let stepStoryShares = 0;
      let stepGroupJoins = 0;
      const onStoryShare = () => {
        stepStoryShares++;
        outcome.storyShares = (outcome.storyShares ?? 0) + 1;
        callbacks.action('story-share');
      };
      const onGroupJoin = () => {
        stepGroupJoins++;
        outcome.groupJoins = (outcome.groupJoins ?? 0) + 1;
        callbacks.action('group-join');
      };
      const prefix = steps.length > 1 ? `[${i + 1}/${steps.length}] ` : '',
        status = (t: string) => callbacks.status(prefix + t);
      try {
        if (step.type === 'feed') {
          if (step.feedMode && step.feedMode !== 'home')
            outcome.notes.push('蓝蝶暂不支持串门/搜专页浏览，已按首页 Feed 模式执行');
          outcome.likes += (
            await this.runFeedStep(
              inst,
              ops,
              step,
              status,
              () => callbacks.action('like'),
              callbacks.checkRiskLimit,
              onStoryShare,
            )
          ).likes;
          outcome.completedSteps++;
        } else if (step.type === 'video') {
          outcome.likes += (
            await this.runReelsStep(
              inst,
              ops,
              step,
              status,
              () => callbacks.action('like'),
              callbacks.checkRiskLimit,
              onStoryShare,
            )
          ).likes;
          outcome.completedSteps++;
        } else if (step.type === 'groups') {
          const r = await this.runGroupsStep(
            inst,
            ops,
            step,
            status,
            () => callbacks.action('like'),
            onGroupJoin,
            onStoryShare,
            callbacks.checkRiskLimit,
          );
          outcome.likes += r.likes;
          recordSkipped(r);
        } else if (step.type === 'marketplace') {
          recordSkipped(await this.runMarketplaceStep(inst, ops, step, status));
        } else if (step.type === 'friends') {
          const r = await this.runFriendsStep(
            inst,
            ops,
            step,
            status,
            () => callbacks.action('action'),
            callbacks.checkRiskLimit,
          );
          stepFriends = r.accepted;
          outcome.acceptedFriends += r.accepted;
          recordSkipped(r);
        } else if (step.type === 'post' || step.type === 'story') {
          const targetCount =
            step.sourceMode === 'resource-table' ? Math.max(1, step.count ?? 1) : 1;
          const accountId = resolveEffectiveBsAccountId(inst);
          const accountName = inst.accountName || inst.displayName || '';
          for (let pubIdx = 0; pubIdx < targetCount; pubIdx++) {
            if (callbacks.checkRiskLimit) {
              const cap = await callbacks.checkRiskLimit('post');
              if (!cap.allowed) {
                const reason = cap.reason ?? '今日已达蓝蝶发帖或总操作上限，跳过发布';
                status(reason);
                outcome.skippedSteps++;
                outcome.notes.push(reason);
                break;
              }
            }
            let effectiveStep: BluestacksActiveStepSpec = step;
            let lease: Awaited<
              ReturnType<NonNullable<typeof callbacks.acquireActiveResourceMaterial>>
            > | null = null;
            if (step.sourceMode === 'resource-table') {
              if (!step.combinationId || !callbacks.acquireActiveResourceMaterial) {
                recordSkipped({ skipped: true, note: '跳过：当前环境未接入组合资源表读取服务' });
                break;
              }
              lease = await callbacks.acquireActiveResourceMaterial({
                combinationId: step.combinationId,
                accountId,
                allowRepeat: Boolean(step.allowRepeat),
                destination: step.type === 'story' ? 'story' : 'post',
                signal,
              });
              if (!lease) {
                recordSkipped({ skipped: true, note: '组合资源表暂无可发素材，已安全跳过' });
                break;
              }
              effectiveStep = {
                ...step,
                caption: lease.caption,
                ...(lease.mediaPath ? { mediaPath: lease.mediaPath } : {}),
                ...(lease.background ? { background: lease.background } : {}),
              };
            }
            const captionPreview = (effectiveStep.caption ?? '').trim().slice(0, 80);
            try {
              const r = await this.runPostOrStoryStep(ops, effectiveStep, signal, status, () =>
                callbacks.action('post'),
              );
              outcome.published += r.published;
              recordSkipped(r);
              if (r.published > 0) {
                await lease?.commitSuccess(`bs_${Date.now()}_${pubIdx + 1}`);
                await callbacks.recordPostResult?.({
                  status: 'success',
                  isStory: step.type === 'story',
                  captionPreview,
                  accountId,
                  accountName,
                });
              } else if (r.attempted) {
                await callbacks.recordPostResult?.({
                  status: 'failed',
                  isStory: step.type === 'story',
                  captionPreview,
                  errorReason: (r.note ?? 'UNKNOWN: UNCONFIRMED').slice(0, 120),
                  accountId,
                  accountName,
                });
              }
            } finally {
              await lease?.cleanup().catch(() => {});
            }
          }
        }
      } finally {
        const elapsed = Math.max(0, Date.now() - stepStart);
        if (elapsed > 0 || stepFriends > 0 || stepStoryShares > 0 || stepGroupJoins > 0)
          callbacks.onProgressDelta?.({
            durationMsDelta: elapsed,
            friendsDelta: stepFriends,
            ...(stepStoryShares > 0 ? { storySharesDelta: stepStoryShares } : {}),
            ...(stepGroupJoins > 0 ? { groupJoinsDelta: stepGroupJoins } : {}),
            accountId: resolveEffectiveBsAccountId(inst),
          });
      }
    }
    if (!signal.aborted) await returnToFbLiteHome(ops);
    callbacks.onStepChange?.(steps.length);
    return outcome;
  };
}
