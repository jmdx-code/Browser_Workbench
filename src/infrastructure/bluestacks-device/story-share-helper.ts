import type { BluestacksInstance } from '../../shared/bluestacks.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import {
  detectHomeTabBar,
  extractActionBars,
  findGroupSortButtonNode,
  findTextInputNode,
  flattenLiteNodes,
  isBottomSheetOpen,
  isSolidBlueButton,
  makeCanonicalRect,
  type LiteXmlNode,
  type RectBounds,
} from '../bluestacks-vision.js';
import { filterClickableNodes, type ScreenOps } from './runner-helpers.js';
export const POST_ERROR_OCR_RE =
  /无法发布|無法發佈|发帖受限|發帖受限|暂时受限|無法執行|无法执行此操作|发布失败|發佈失敗|couldn'tpost|youcan'tpost|somethingwentwrong|tryagain|errorposting|failedtoupload|无法上传|上傳失敗|မတင်နိုင်|ပို့စ်တင်မရ|ไม่สามารถโพสต์|เกิดข้อผิดพลาด|khôngthểđăng|đãxảyralỗi/i;
export const POST_CONFIRM_TOAST_RE =
  /已发布|已發佈|已分享|分享成功|发布成功|發佈成功|已添加到你的快拍|已新增到你的限時動態|posted|shared|addedtoyourstory|yourpostisnowlive|storyshared|待审核|待審核|等待管理员审核|等待管理員審核|submittedforapproval|pendingapproval|postispending|စိစစ်|ခွင့်ပြု|ဆိုင်းငံ့|မျှဝေပြီး|တင်ပြီး|เผยแพร่แล้ว|แชร์แล้ว|รออนุมัติ|đãđăng|đãchiasẻ|chờphêduyệt/i;
export const STORY_READBACK_RE =
  /你的快拍|您的快拍|你的限時動態|yourstory|查看快拍|viewstory|storyshared|已分享.*快拍/i;
export const STORY_SHARE_CTA_RE =
  /分享到快拍|立即分享|分享|发布|發佈|sharetostory|sharenow|share|မျှဝေ|တင်|chiasẻ|แชร์/i;
export const STORY_SHARING_PROGRESS_RE =
  /正在分享|正在发布|正在發佈|正在上传|正在上傳|sharingtostory|sharingphoto|sharingpost|addingtoyourstory/i;
export const SHARE_TO_STORY_OPTION_RE =
  /^(?:快拍|限時動態|限时动态|story|yourstory)$|分享到快拍|分享到你的快拍|分享到限時動態|新增到限時動態|shareto[Yy]?our[Ss]?tory|sharetostory|yourstory|addtostory|添加到快拍/i;
export const SHARE_MORE_OPTIONS_RE =
  /更多选项|更多選項|分享选项|分享選項|moreoptions|shareoptions|^(?:更多|more)$/i;
export type StoryShareState = {
  enabled: boolean;
  probability: number;
  limitHit: boolean;
};
export type StoryShareRiskCheckFn = (
  kind: 'story-share',
) =>
  | Promise<{ allowed: boolean; reason: string | null }>
  | { allowed: boolean; reason: string | null };
export interface TrySharePostToStoryInput {
  inst: Pick<BluestacksInstance, 'identityType'>;
  ops: ScreenOps;
  shareBounds: RectBounds;
  shareState: StoryShareState;
  checkRiskLimit?: StoryShareRiskCheckFn;
  onStoryShare?: () => void;
  onStatus?: (text: string) => void;
  skipProbabilityRoll?: boolean;
}
/** Shares a visible FB Lite post to personal Story (488+524 verified); hard-blocked on Page identities. */
export async function trySharePostToStory(input: TrySharePostToStoryInput): Promise<boolean> {
  const { inst, ops, shareBounds, shareState, checkRiskLimit, onStoryShare, onStatus } = input;
  if (!shareState.enabled || inst.identityType === 'page' || shareState.limitHit) return false;
  if (!input.skipProbabilityRoll && Math.random() * 100 >= shareState.probability) return false;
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
  const emitStoryOutcome = (ok: boolean, reason: string, extra: Record<string, unknown> = {}) => {
    devDiag.emit(ok ? 'INFO' : 'WARN', 'TASK_RUNNER', 'BLUESTACKS_STORY_SHARE_OUTCOME', {
      reason,
      data: { ok, hadTabBar, preHadActionBars, ...extra },
    });
  };
  await ops.tap(shareBounds.cx, shareBounds.cy, 1400);
  const { xml: sheetXml, png: sheetPng } = await ops.capture();
  const resolveSheetSearchRoot = (sXml: LiteXmlNode | null): LiteXmlNode | null => {
    if (!sXml) return null;
    const allNodes = flattenLiteNodes(sXml).filter(
      (n) =>
        n !== sXml &&
        n.bounds.y1 >= 250 &&
        n.bounds.y2 <= 1600 &&
        n.bounds.w >= 760 &&
        !(n.bounds.y1 <= 40 && n.bounds.h >= 1450),
    );
    const fullSheetContainers = allNodes.filter((n) => n.bounds.h >= 600 && n.bounds.y2 >= 1300);
    if (fullSheetContainers.length > 0) return fullSheetContainers.at(-1) ?? sXml;
    const tallest = allNodes
      .filter((n) => n.bounds.h >= 300)
      .sort((a, b) => b.bounds.h - a.bounds.h)[0];
    return tallest ?? sXml;
  };
  const findSheetOption = async (
    sXml: LiteXmlNode | null,
    sPng: Buffer,
    pattern: RegExp,
  ): Promise<LiteXmlNode | null> => {
    const searchRoot = resolveSheetSearchRoot(sXml);
    const matchesText = (txt: string) => pattern.test(txt.replace(/\s+/g, ''));
    const wideCands = filterClickableNodes(
      searchRoot,
      (n) =>
        n.bounds.y1 >= 520 &&
        n.bounds.y2 <= 1580 &&
        n.bounds.w >= 300 &&
        n.bounds.h >= 36 &&
        n.bounds.h <= 170,
      (a, b) => b.bounds.y1 - a.bounds.y1 || a.bounds.x1 - b.bounds.x1,
    ).slice(0, 20);
    const wideHit =
      wideCands.find((n) => matchesText(`${n.text} ${n.contentDesc}`)) ??
      (await ops.findOcr(sPng, wideCands, pattern))?.node ??
      null;
    if (wideHit) return wideHit;
    const tileCands = filterClickableNodes(
      searchRoot,
      (n) =>
        n.bounds.y1 >= 650 &&
        n.bounds.y2 <= 1580 &&
        n.bounds.w >= 70 &&
        n.bounds.w <= 300 &&
        n.bounds.h >= 55 &&
        n.bounds.h <= 280,
      (a, b) => b.bounds.y1 - a.bounds.y1 || a.bounds.x1 - b.bounds.x1,
    ).slice(0, 20);
    for (const tile of tileCands) {
      const xmlTxt = `${tile.text} ${tile.contentDesc}`.replace(/\s+/g, '');
      if (xmlTxt && pattern.test(xmlTxt)) return tile;
      const ocrRects =
        tile.bounds.h <= 145
          ? [
              makeCanonicalRect(
                Math.max(0, tile.bounds.x1 - 28),
                tile.bounds.y1,
                Math.min(900, tile.bounds.x2 + 28),
                Math.min(1590, tile.bounds.y2 + 82),
              ),
            ]
          : [
              makeCanonicalRect(
                Math.max(0, tile.bounds.x1 - 28),
                tile.bounds.y1 + Math.round(tile.bounds.h * 0.52),
                Math.min(900, tile.bounds.x2 + 28),
                Math.min(1590, tile.bounds.y2 + 40),
              ),
              tile.bounds,
            ];
      for (const rect of ocrRects) {
        const ocrTxt = (await ops.ocr(sPng, rect).catch(() => '')).replace(/\s+/g, '');
        if (ocrTxt && pattern.test(ocrTxt)) return tile;
      }
    }
    return null;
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
  if (!sheetOpened) {
    emitStoryOutcome(false, 'share_sheet_not_opened');
    return false;
  }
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
    prefetchedStoryOption ?? (await findSheetOption(sheetXml, sheetPng, SHARE_TO_STORY_OPTION_RE));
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
    emitStoryOutcome(false, 'story_option_not_found');
    await dismissShareOverlay();
    return false;
  }
  onStatus?.('正在将帖子分享到个人快拍…');
  await ops.tap(storyOption.bounds.cx, storyOption.bounds.cy, 1800);
  const { xml: prevXml, png: prevPng } = await ops.capture();
  const prevReturnedToFeedOrPost =
    detectHomeTabBar(prevXml) !== null ||
    (preHadActionBars &&
      (extractActionBars(prevXml).length > 0 || findGroupSortButtonNode(prevXml) !== null));
  const prevSheetStillOpen = await isBottomSheetOpen(prevPng).catch(() => false);
  const inPreview = !prevReturnedToFeedOrPost && !prevSheetStillOpen;
  const prevCompact = (
    await ops.ocr(prevPng, makeCanonicalRect(0, 120, 900, 1590)).catch(() => '')
  ).replace(/\s+/g, '');
  if (POST_ERROR_OCR_RE.test(prevCompact)) {
    emitStoryOutcome(false, 'error_banner', { inPreview, stage: 'preview' });
    await dismissShareOverlay();
    return false;
  }
  let sawSharingProgress = STORY_SHARING_PROGRESS_RE.test(prevCompact);
  if (POST_CONFIRM_TOAST_RE.test(prevCompact) || STORY_READBACK_RE.test(prevCompact)) {
    emitStoryOutcome(true, inPreview ? 'confirmed_preview_toast' : 'confirmed_direct_toast', {
      inPreview,
    });
    onStoryShare?.();
    return true;
  }
  if (inPreview) {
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
      emitStoryOutcome(false, 'confirm_btn_not_found', { inPreview });
      await dismissShareOverlay();
      return false;
    }
    await ops.tap(confirmBtn.bounds.cx, confirmBtn.bounds.cy, 1400);
  }
  for (let tick = 0; tick < 5; tick++) {
    const { xml: afterXml, png: afterPng } = await ops.capture();
    const compact = (
      await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1590)).catch(() => '')
    ).replace(/\s+/g, '');
    if (POST_ERROR_OCR_RE.test(compact)) {
      emitStoryOutcome(false, 'error_banner', { inPreview, tick });
      await dismissShareOverlay();
      return false;
    }
    if (STORY_SHARING_PROGRESS_RE.test(compact)) sawSharingProgress = true;
    const returnedToFeedOrPost =
      detectHomeTabBar(afterXml) !== null ||
      (preHadActionBars &&
        (extractActionBars(afterXml).length > 0 || findGroupSortButtonNode(afterXml) !== null));
    const stillOnSheet = await isBottomSheetOpen(afterPng).catch(() => false);
    const hasBottomStoryCta =
      inPreview &&
      filterClickableNodes(
        afterXml,
        (n) => n.bounds.y1 >= 1250 && n.bounds.w >= 140 && n.bounds.h >= 42,
      ).some((n) => STORY_SHARE_CTA_RE.test(`${n.text}${n.contentDesc}`.replace(/\s+/g, '')));
    if (
      POST_CONFIRM_TOAST_RE.test(compact) ||
      STORY_READBACK_RE.test(compact) ||
      (inPreview && !stillOnSheet && !hasBottomStoryCta && returnedToFeedOrPost) ||
      (!inPreview &&
        sawSharingProgress &&
        !stillOnSheet &&
        returnedToFeedOrPost &&
        (!STORY_SHARING_PROGRESS_RE.test(compact) || tick >= 2))
    ) {
      emitStoryOutcome(true, 'confirmed', {
        inPreview,
        tick,
        returnedToFeedOrPost,
        sawSharingProgress,
      });
      onStoryShare?.();
      return true;
    }
    await ops.wait(1600);
  }
  emitStoryOutcome(false, 'unconfirmed_timeout', { inPreview });
  await dismissShareOverlay();
  return false;
}
