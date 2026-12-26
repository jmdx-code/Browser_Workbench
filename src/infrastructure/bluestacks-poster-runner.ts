import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { BluestacksPosterRunnerPort } from '../application/bluestacks/bs-types.js';
import {
  bluestacksDisplayTitle,
  extractNumericFbIdFromUrl,
  isFacebookShareUrl,
  isValidNumericBsAccountId,
  nameSimilarity,
  resolveDisplayBsNumericId,
  resolveEffectiveBsAccountId,
  type BluestacksInstance,
} from '../shared/bluestacks.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import type { BumperTarget } from '../shared/group-bumper.js';
import {
  canPosterMaterialUseColorBackground,
  formatPosterCaptionPreview,
  type PosterLog,
  type PosterMaterial,
} from '../shared/group-poster.js';
import { switchGroupSortToNewest } from './bluestacks-bumper-runner.js';
import {
  createScreenOps,
  filterClickableNodes,
  navigateInFbLite,
  returnToFbLiteHome,
  type BluestacksDeviceManager,
  type ScreenOps,
} from './bluestacks-device-manager.js';
import {
  compareAvatarToRegion,
  comparePostMediaSimilarity,
  computePostTextSimilarity,
  detectHomeTabBar,
  extractActionBars,
  extractMediaVisualVariants,
  extractPostCards,
  findGroupSortButtonNode,
  findJoinGroupButtonNode,
  findTextInputNode,
  flattenLiteNodes,
  getRegionSignature,
  isSolidBlueButton,
  makeCanonicalRect,
  resolveSharePostUrl,
  signatureSimilarity,
  type LitePostCard,
  type LiteXmlNode,
  type OcrRecognizer,
} from './bluestacks-vision.js';
const POST_ERROR_OCR_RE =
  /无法发布|無法發佈|发帖受限|發帖受限|暂时受限|無法執行|无法执行此操作|发布失败|發佈失敗|重试|couldn'tpost|youcan'tpost|somethingwentwrong|tryagain|errorposting|failedtoupload|无法上传|上傳失敗|မတင်နိုင်|ပို့စ်တင်မရ|ไม่สามารถโพสต์|เกิดข้อผิดพลาด|khôngthểđăng|đãxảyralỗi/i;
const PENDING_APPROVAL_RE =
  /待审核|待審核|等待管理员审核|等待管理員審核|submittedforapproval|pendingapproval|postispending|adminapproval|စိစစ်|ခွင့်ပြု|ဆိုင်းငံ့|chờphêduyệt|đangchờduyệt|รออนุมัติ/i;
const POST_CONFIRM_TOAST_RE =
  /已发布|已發佈|已分享|分享成功|发布成功|發佈成功|posted|shared|yourpostisnowlive|postpublished|မျှဝေပြီး|တင်ပြီး|เผยแพร่แล้ว|แชร์แล้ว|đãđăng|đãchiasẻ/i;
const RECENT_POST_RE =
  /刚刚|剛剛|just\s*now|\bnow\b|[1-5]\s*分钟前|[1-5]\s*m\b|\d+\s*seconds?\s*ago|ယခုလေးတင်|vừa\s*xong|vừaxong|เมื่อสักครู่/i;
const URL_IN_NODE_RE = /https?:\/\/(?:www\.|m\.|mbasic\.)?facebook\.com\/[^\s"'<>]+/i;
export interface BluestacksPosterLogSink {
  recordPost(input: PosterLog): Promise<boolean> | boolean;
}
type AbnormalState = 'logged-out' | 'verification' | 'restricted';
type AbnormalEvidence = {
  xml?: LiteXmlNode | null;
  png?: Buffer;
  ocrText?: string;
  stage?: string;
};
type AbnormalDeviceExt = BluestacksDeviceManager & {
  reportAbnormalAccountState?: (
    instanceId: string,
    accountState: AbnormalState,
    detailReason?: string,
    evidence?: AbnormalEvidence,
  ) => Promise<unknown>;
};
type ComposerSubmitOutcome = {
  submitted: boolean;
  pendingApproval?: boolean;
  postId?: string;
  postUrl?: string;
  note?: string;
};
const matchNodeXmlOrOcr = async (
  ops: ScreenOps,
  png: Buffer,
  cands: readonly LiteXmlNode[],
  re: RegExp,
  includeRid = false,
): Promise<LiteXmlNode | null> =>
  cands.find((n) =>
    re.test(`${n.text} ${n.contentDesc} ${includeRid ? n.resourceId : ''}`.replace(/\s+/g, '')),
  ) ??
  (await ops.findOcr(png, cands, re))?.node ??
  null;
export class BluestacksGroupPosterRunner {
  constructor(
    public readonly devices: BluestacksDeviceManager,
    private readonly ocr: OcrRecognizer,
    private readonly logSink?: BluestacksPosterLogSink,
  ) {}
  private async handleAbnormalDetected(
    ops: ScreenOps,
    instanceId: string,
    state: AbnormalState,
    stage: string,
    message: string,
    cached?: { xml?: LiteXmlNode | null; png?: Buffer; ocrText?: string },
  ): Promise<never> {
    await (this.devices as AbnormalDeviceExt)
      .reportAbnormalAccountState?.(instanceId, state, message, { ...cached, stage })
      .catch(() => null);
    await ops.captureFailureEvidence?.(stage, message, cached);
    throw new Error(message);
  }
  private async captureTopCardBaseline(
    xml: LiteXmlNode | null,
    png: Buffer,
  ): Promise<Float32Array | null> {
    const topCard = extractPostCards(xml)[0];
    if (!topCard) return null;
    return getRegionSignature(png, topCard.cardBounds).catch(() => null);
  }
  private async readCardTimestampText(png: Buffer, ops: ScreenOps, card: LitePostCard) {
    return this.ocr.recognizeShortLine
      ? this.ocr.recognizeShortLine(png, card.header.timestampBounds).catch(() => '')
      : ops.ocr(png, card.header.timestampBounds).catch(() => '');
  }
  private async openGroupAndEnterComposer(
    ops: ScreenOps,
    group: BumperTarget,
    onStatus: (text: string) => void,
  ): Promise<{ opened: boolean; preTopCardSig: Float32Array | null }> {
    onStatus(`正在进入小组 · ${group.name}`);
    let { xml, png } = await navigateInFbLite(
      ops,
      { kind: 'group', groupId: group.id, groupName: group.name },
      { waitMs: 2600, inspectHealthy: true },
    );
    const joinBtn = findJoinGroupButtonNode(xml);
    if (joinBtn && (await isSolidBlueButton(png, joinBtn.bounds))) {
      const xmlJoinLabel = (joinBtn.text.trim() || joinBtn.contentDesc.trim()).replace(/\s+/g, '');
      const joinLabel = (xmlJoinLabel || (await ops.ocr(png, joinBtn.bounds))).replace(/\s+/g, '');
      const isExcludedJoin =
        /邀请|邀請|invite|已加入|joined|已申请|已申請|pending|访问|訪問|visit|ဖိတ်/i.test(
          joinLabel,
        );
      if (
        !isExcludedJoin &&
        (/加入|j[o0]in|ပါဝင်|thamgia/i.test(joinLabel) ||
          (!xmlJoinLabel && joinBtn.bounds.w >= 836))
      ) {
        onStatus(`正在自动加入小组 · ${group.name}`);
        await ops.tap(joinBtn.bounds.cx, joinBtn.bounds.cy, 2600);
        ({ xml, png } = await ops.capture());
        const afterJoinTxt =
          findTextInputNode(xml) === null
            ? (await ops.ocr(png, makeCanonicalRect(0, 100, 900, 1480)).catch(() => '')).replace(
                /\s+/g,
                '',
              )
            : '';
        if (
          findTextInputNode(xml) !== null ||
          /回答问题|回答以下问题|会员问题|加入问题|answerquestions|membershipquestions|groupquestions|小组规则|社團規則|grouprules/i.test(
            afterJoinTxt,
          )
        ) {
          await ops.dismissDiscard().catch(() => null);
          return { opened: false, preTopCardSig: null };
        }
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const composerBars = filterClickableNodes(
          xml,
          (n) =>
            n.bounds.w >= 360 &&
            n.bounds.h >= 46 &&
            n.bounds.h <= 115 &&
            n.bounds.y1 >= 340 &&
            n.bounds.y2 <= 1280,
        ),
        hit = await matchNodeXmlOrOcr(
          ops,
          png,
          composerBars,
          /写点什么|寫點什麼|分享新鲜事|分享新鮮事|发帖|發帖|说点什么|說點什麼|writesomething|createapublicpost|တစ်ခုခုရေး|bạnđangnghĩgì/i,
        ),
        fallbackBar = composerBars.find(
          (n) =>
            n.bounds.x1 >= 60 &&
            n.bounds.x1 <= 165 &&
            n.bounds.x2 >= 740 &&
            n.bounds.x2 <= 885 &&
            n.bounds.w >= 560 &&
            n.bounds.h >= 44 &&
            n.bounds.h <= 110 &&
            n.bounds.y1 >= 420 &&
            n.bounds.y2 <= 1220,
        ),
        targetBar = hit ?? fallbackBar;
      if (targetBar) {
        const preTopCardSig = await this.captureTopCardBaseline(xml, png);
        await ops.tap(targetBar.bounds.cx, targetBar.bounds.cy, 1800);
        if (await ops.waitForComposerReady(8000)) return { opened: true, preTopCardSig };
      }
      await ops.swipe(450, 960, 450, 560, 420, 1200);
      ({ xml, png } = await ops.capture());
    }
    return { opened: false, preTopCardSig: null };
  }
  private async openOwnTimelineComposer(
    ops: ScreenOps,
    onStatus: (text: string) => void,
  ): Promise<{ opened: boolean; preTopCardSig: Float32Array | null }> {
    onStatus('正在打开个人/专页时间线发帖框…');
    await navigateInFbLite(ops, 'home', { waitMs: 2200, inspectHealthy: true }).catch((e) => {
      if (e instanceof Error && e.message.startsWith('FB Lite 账号'))
        throw new Error(`账号异常 (${e.message})，已停止本机发帖`);
      throw e;
    });
    await ops.tapHomeTab0(1500);
    const { xml, png } = await ops.capture();
    const preTopCardSig = await this.captureTopCardBaseline(xml, png);
    if (findTextInputNode(xml)) return { opened: true, preTopCardSig };
    const cands = filterClickableNodes(
      xml,
      (n) =>
        n.bounds.y1 >= 110 &&
        n.bounds.y2 <= 620 &&
        n.bounds.w >= 260 &&
        n.bounds.h >= 38 &&
        n.bounds.h <= 135,
    );
    const hit = await matchNodeXmlOrOcr(
      ops,
      png,
      cands,
      /分享新鲜事|分享新鮮事|写点什么|寫點什麼|说点什么|說點什麼|what'?sonyourmind|createpost|发布帖子|發佈貼文|တစ်ခုခုရေး|bạnđangnghĩgì/i,
    );
    for (const [x, y] of [
      ...(hit ? [[hit.bounds.cx, hit.bounds.cy] as [number, number]] : []),
      [420, 218] as [number, number],
      [420, 272] as [number, number],
      [420, 310] as [number, number],
    ]) {
      await ops.tap(x, y, 1800);
      if (await ops.waitForComposerReady(14000)) return { opened: true, preTopCardSig };
      if (detectHomeTabBar(await ops.xml()) === null) break;
    }
    if (detectHomeTabBar(await ops.xml()) === null) await ops.back(600);
    return { opened: false, preTopCardSig: null };
  }
  private async attachNewestGalleryMedia(
    ops: ScreenOps,
    mediaKind: PosterMaterial['mediaKind'],
    _signal: AbortSignal,
  ): Promise<boolean> {
    return ops.attachMedia(true, mediaKind === 'video' ? 'video' : 'image');
  }
  private async extractPostUrlFromScreen(
    xml: LiteXmlNode | null,
    targetInfo: { isTimeline: boolean; groupId: string },
    ops: ScreenOps,
    signal: AbortSignal,
    targetCard?: LitePostCard,
  ): Promise<{ postId: string; postUrl: string; pendingApproval?: boolean } | null> {
    if (!xml) return null;
    const mode = targetInfo.isTimeline ? 'page' : 'group',
      tryResolve = (raw: string) =>
        isFacebookShareUrl(raw)
          ? resolveSharePostUrl(raw, targetInfo.groupId, mode).catch(() => null)
          : Promise.resolve(null);
    if (!targetCard) {
      for (const n of flattenLiteNodes(xml)) {
        const m = URL_IN_NODE_RE.exec(`${n.text} ${n.contentDesc}`);
        if (m?.[0]) {
          const res = await tryResolve(m[0]);
          if (res?.postUrl) return res;
        }
      }
    }
    const topMore = (targetCard ?? extractPostCards(xml)[0])?.header.moreMenuBounds;
    const rawClip =
      topMore && typeof this.devices.copyLinkFromMoreMenu === 'function'
        ? await this.devices
            .copyLinkFromMoreMenu(ops.serial, topMore, ops.sw, ops.sh, signal)
            .catch(() => null)
        : null;
    const res = rawClip ? await tryResolve(rawClip) : null;
    return res?.postUrl ? res : null;
  }
  private async openOwnProfileTimelineWithFirstPost(ops: ScreenOps): Promise<{
    xml: LiteXmlNode | null;
    png: Buffer;
  } | null> {
    let prof = await ops.openOwnProfileTimeline?.().catch(() => null);
    if (!prof) return null;
    const hasOwnPostCard = (xml: LiteXmlNode | null) =>
      extractPostCards(xml).some((c) => c.header.bounds.y1 >= 220);
    for (let s = 0; s < 2 && !hasOwnPostCard(prof.xml); s++) {
      await ops.swipe(450, 1120, 450, 560, 420, 1200);
      prof = await ops.capture();
    }
    return prof;
  }
  private async verifyByCheckingLatestOwnPost(
    ops: ScreenOps,
    inst: BluestacksInstance,
    material: PosterMaterial,
    targetInfo: { isTimeline: boolean; groupId: string },
    preTopCardSig: Float32Array | null,
    mediaRefVariants: Float32Array[] | null,
    signal: AbortSignal,
    onStatus: (text: string) => void,
  ): Promise<
    | { status: 'matched'; outcome: ComposerSubmitOutcome }
    | { status: 'pending'; note: string }
    | { status: 'error'; note: string }
    | { status: 'none' }
  > {
    onStatus('未收到明确发布回执，正在主动回查最新贴文…');
    const effectiveAccountId = resolveEffectiveBsAccountId(inst);
    const accountName = (inst.accountName || bluestacksDisplayTitle(inst)).trim();
    const captionTrimmed = material.caption.trim();
    const captionCompactLen = captionTrimmed.replace(/\s+/g, '').length;
    const inspectScreen = async (
      xml: LiteXmlNode | null,
      png: Buffer,
    ): Promise<
      | { status: 'matched'; outcome: ComposerSubmitOutcome }
      | { status: 'pending'; note: string }
      | { status: 'error'; note: string }
      | { status: 'none' }
    > => {
      const abn = await ops.abnormal(xml, png);
      if (abn) {
        await this.handleAbnormalDetected(
          ops,
          inst.id,
          abn,
          'poster-abnormal',
          `账号异常 (${abn})，已中止主动核验`,
          { xml, png },
        );
      }
      const screenCompact = (
        await ops.ocr(png, makeCanonicalRect(0, 120, 900, 1480)).catch(() => '')
      ).replace(/\s+/g, '');
      if (POST_ERROR_OCR_RE.test(screenCompact)) {
        return { status: 'error', note: '该小组发帖受限或发布失败' };
      }
      if (!targetInfo.isTimeline && PENDING_APPROVAL_RE.test(screenCompact)) {
        return { status: 'pending', note: '已提交（等待小组管理员审核）' };
      }
      const cards = extractPostCards(xml).slice(0, 2);
      for (const card of cards) {
        let notSamePreTopCard = true;
        if (preTopCardSig) {
          const curSig = await getRegionSignature(png, card.cardBounds).catch(() => null);
          if (curSig && signatureSimilarity(preTopCardSig, curSig) >= 0.96) {
            notSamePreTopCard = false;
            continue;
          }
        }
        const tsText = await this.readCardTimestampText(png, ops, card);
        const isRecent = RECENT_POST_RE.test(tsText.trim());
        let authorMatched = targetInfo.isTimeline;
        if (!targetInfo.isTimeline) {
          const headerOcr = await ops.ocr(png, card.header.authorNameBounds).catch(() => '');
          const nameSim = accountName ? nameSimilarity(headerOcr, accountName) : 0;
          const avatarSim = inst.avatarUrl
            ? await compareAvatarToRegion(png, card.header.avatarBounds, inst.avatarUrl).catch(
                () => 0,
              )
            : 0;
          authorMatched = nameSim >= 0.5 || avatarSim >= 0.68;
          if (!authorMatched) continue;
        }
        const bodyTop = card.header.bounds.y2;
        const bodyBot = card.actionBar ? card.actionBar.y1 : card.cardBounds.y2;
        const bodyRect = makeCanonicalRect(0, bodyTop, 900, Math.max(bodyTop + 24, bodyBot));
        const bodyOcr = captionTrimmed ? await ops.ocr(png, bodyRect).catch(() => '') : '';
        const captionSim = captionTrimmed ? computePostTextSimilarity(captionTrimmed, bodyOcr) : 0;
        const mediaRect = makeCanonicalRect(20, bodyTop, 880, Math.max(bodyTop + 24, bodyBot));
        const mediaSim = mediaRefVariants?.length
          ? await comparePostMediaSimilarity(mediaRefVariants, png, mediaRect).catch(() => 0)
          : 0;
        const textMatch =
          captionCompactLen >= 4 && captionSim >= 0.62 && (isRecent || notSamePreTopCard);
        const mediaMatch =
          Boolean(mediaRefVariants?.length) &&
          mediaSim >= (isRecent ? 0.74 : 0.84) &&
          notSamePreTopCard;
        let extracted: { postId: string; postUrl: string; pendingApproval?: boolean } | null = null;
        let copiedLinkIsNew = false;
        if (textMatch || mediaMatch) {
          extracted = await this.extractPostUrlFromScreen(xml, targetInfo, ops, signal, card);
        } else if (authorMatched && isRecent && notSamePreTopCard) {
          extracted = await this.extractPostUrlFromScreen(xml, targetInfo, ops, signal, card);
          copiedLinkIsNew = Boolean(extracted?.postUrl);
        }
        if (textMatch || mediaMatch || copiedLinkIsNew) {
          devDiag.emit('INFO', 'TASK_RUNNER', 'BLUESTACKS_POSTER_VERIFY_SIMILARITY_MATCH', {
            profileId: inst.id,
            data: {
              groupId: targetInfo.groupId,
              isTimeline: targetInfo.isTimeline,
              isRecent,
              authorMatched,
              captionSim: Number(captionSim.toFixed(3)),
              mediaSim: Number(mediaSim.toFixed(3)),
              copiedLinkIsNew,
              hasUrl: Boolean(extracted?.postUrl),
              pendingApproval: Boolean(extracted?.pendingApproval),
            },
          });
          if (extracted?.pendingApproval && !targetInfo.isTimeline) {
            return {
              status: 'matched',
              outcome: {
                submitted: true,
                pendingApproval: true,
                postId: extracted.postId || 'pending_approval',
                postUrl: extracted.postUrl,
                note: '已提交（等待小组管理员审核）',
              },
            };
          }
          return {
            status: 'matched',
            outcome: {
              submitted: true,
              pendingApproval: targetInfo.isTimeline ? false : !extracted?.postUrl,
              ...(extracted?.postId ? { postId: extracted.postId } : {}),
              ...(extracted?.postUrl ? { postUrl: extracted.postUrl } : {}),
              ...(!extracted?.postUrl
                ? {
                    note: targetInfo.isTimeline
                      ? '已发布至时间线，暂未提取到贴文链接'
                      : '已提交发布，未提取到帖子链接（待审核/待核验）',
                  }
                : {}),
            },
          };
        }
      }
      return { status: 'none' };
    };
    if (targetInfo.isTimeline) {
      const prof = await this.openOwnProfileTimelineWithFirstPost(ops);
      if (prof) return inspectScreen(prof.xml, prof.png);
      return { status: 'none' };
    }
    await ops.open(
      `https://www.facebook.com/groups/${encodeURIComponent(targetInfo.groupId)}/?sorting_setting=CHRONOLOGICAL`,
      2600,
    );
    let { xml, png } = await ops.capture();
    if (findGroupSortButtonNode(xml)) {
      await switchGroupSortToNewest(ops);
      ({ xml, png } = await ops.capture());
    }
    const groupRes = await inspectScreen(xml, png);
    if (groupRes.status !== 'none') return groupRes;
    if (isValidNumericBsAccountId(effectiveAccountId)) {
      await ops.open(
        `https://www.facebook.com/groups/${encodeURIComponent(targetInfo.groupId)}/user/${encodeURIComponent(effectiveAccountId)}/`,
        2600,
      );
      ({ xml, png } = await ops.capture());
      const userRes = await inspectScreen(xml, png);
      if (userRes.status !== 'none') return userRes;
    }
    return this.verifyByCheckingPendingContent(
      ops,
      inst,
      material,
      targetInfo,
      mediaRefVariants,
      signal,
      onStatus,
    );
  }
  private async verifyByCheckingPendingContent(
    ops: ScreenOps,
    inst: BluestacksInstance,
    material: PosterMaterial,
    targetInfo: { isTimeline: boolean; groupId: string },
    mediaRefVariants: Float32Array[] | null,
    signal: AbortSignal,
    onStatus: (text: string) => void,
  ): Promise<
    | { status: 'matched'; outcome: ComposerSubmitOutcome }
    | { status: 'error'; note: string }
    | { status: 'none' }
  > {
    if (targetInfo.isTimeline) return { status: 'none' };
    onStatus('未在小组动态匹配到新帖，正在核对我的待审核内容…');
    const pendingContentUrl = `https://www.facebook.com/groups/${encodeURIComponent(targetInfo.groupId)}/my_pending_content`;
    await ops.open(pendingContentUrl, 2600);
    const { xml, png } = await ops.capture();
    const abn = await ops.abnormal(xml, png);
    if (abn) {
      await this.handleAbnormalDetected(
        ops,
        inst.id,
        abn,
        'poster-abnormal',
        `账号异常 (${abn})，已中止待审核内容核验`,
        { xml, png },
      );
    }
    const rawOcr = await ops.ocr(png, makeCanonicalRect(0, 120, 900, 1480)).catch(() => '');
    const compactOcr = rawOcr.replace(/\s+/g, '');
    if (POST_ERROR_OCR_RE.test(compactOcr)) {
      return { status: 'error', note: '该小组发帖受限或发布失败' };
    }
    const xmlCompact = flattenLiteNodes(xml)
      .map((n) => `${n.text}${n.contentDesc}`)
      .join('')
      .replace(/\s+/g, '');
    const captionTrimmed = material.caption.trim();
    const captionNorm = captionTrimmed.replace(/\s+/g, '').slice(0, 14);
    const captionCompactLen = captionTrimmed.replace(/\s+/g, '').length;
    const cards = extractPostCards(xml).slice(0, 3);
    let matchedCard: LitePostCard | undefined;
    let matched = false;
    for (const card of cards) {
      const bodyTop = card.header.bounds.y2;
      const bodyBot = card.actionBar ? card.actionBar.y1 : card.cardBounds.y2;
      const bodyRect = makeCanonicalRect(0, bodyTop, 900, Math.max(bodyTop + 24, bodyBot));
      const bodyOcr = captionTrimmed ? await ops.ocr(png, bodyRect).catch(() => '') : '';
      const captionSim = captionTrimmed ? computePostTextSimilarity(captionTrimmed, bodyOcr) : 0;
      const mediaRect = makeCanonicalRect(20, bodyTop, 880, Math.max(bodyTop + 24, bodyBot));
      const mediaSim = mediaRefVariants?.length
        ? await comparePostMediaSimilarity(mediaRefVariants, png, mediaRect).catch(() => 0)
        : 0;
      const tsText = await this.readCardTimestampText(png, ops, card);
      const isRecent = RECENT_POST_RE.test(tsText.trim());
      if (
        (captionCompactLen >= 4 && captionSim >= 0.55) ||
        (Boolean(mediaRefVariants?.length) && mediaSim >= 0.74) ||
        (isRecent && PENDING_APPROVAL_RE.test(compactOcr))
      ) {
        matched = true;
        matchedCard = card;
        break;
      }
    }
    if (!matched) {
      const wholeTextSim = captionTrimmed ? computePostTextSimilarity(captionTrimmed, rawOcr) : 0;
      if (
        (captionNorm.length >= 4 &&
          (compactOcr.includes(captionNorm) || xmlCompact.includes(captionNorm))) ||
        (captionCompactLen >= 4 && wholeTextSim >= 0.55)
      ) {
        matched = true;
      }
    }
    if (!matched) return { status: 'none' };
    const extracted = await this.extractPostUrlFromScreen(
      xml,
      targetInfo,
      ops,
      signal,
      matchedCard,
    ).catch(() => null);
    const finalUrl = extracted?.postUrl || pendingContentUrl;
    const finalPostId = extracted?.postId || 'pending_approval';
    devDiag.emit('INFO', 'TASK_RUNNER', 'BLUESTACKS_POSTER_PENDING_CONTENT_MATCH', {
      profileId: inst.id,
      data: {
        groupId: targetInfo.groupId,
        postId: finalPostId,
        postUrl: finalUrl,
      },
    });
    return {
      status: 'matched',
      outcome: {
        submitted: true,
        pendingApproval: true,
        postId: finalPostId,
        postUrl: finalUrl,
        note: '已提交（在小组待审核内容中确认，等待管理员审核）',
      },
    };
  }
  private async fillAndSubmitComposer(
    ops: ScreenOps,
    inst: BluestacksInstance,
    material: PosterMaterial,
    targetInfo: { isTimeline: boolean; groupId: string },
    preTopCardSig: Float32Array | null,
    signal: AbortSignal,
    onStatus: (text: string) => void,
  ): Promise<ComposerSubmitOutcome> {
    const pushedRemote: string[] = [];
    let lastCaptured: { xml?: LiteXmlNode | null; png?: Buffer; ocrText?: string } = {};
    const abortComposer = async (note: string, stage = 'poster-abort') => {
      await ops.captureFailureEvidence?.(stage, note, lastCaptured);
      await ops.dismissDiscard();
      return { submitted: false as const, note };
    };
    try {
      const expectsMedia = material.mediaSource.trim().length > 0,
        candidateMediaPath =
          material.localFilePath?.trim() ||
          (expectsMedia && !/^https?:\/\//i.test(material.mediaSource.trim())
            ? material.mediaSource.trim()
            : ''),
        hasLocalMedia = Boolean(candidateMediaPath && existsSync(candidateMediaPath));
      if (expectsMedia && !hasLocalMedia)
        return await abortComposer('媒体文件缺失或下载缓存失败，已中止发布防发出纯文字/空帖');
      if (hasLocalMedia && candidateMediaPath) {
        onStatus('正在将发帖素材推送至模拟器相册…');
        pushedRemote.push(
          await this.devices.pushMediaToGallery(ops.serial, candidateMediaPath, signal),
        );
      }
      let { xml: compXml, png: compPng } = await ops.capture();
      lastCaptured = { xml: compXml, png: compPng };
      const inputNode = findTextInputNode(compXml);
      if (!inputNode) {
        await ops.captureFailureEvidence?.('poster-no-input', '未检测到发帖输入框', lastCaptured);
        return { submitted: false, note: '未检测到发帖输入框' };
      }
      if (
        !hasLocalMedia &&
        canPosterMaterialUseColorBackground({
          caption: material.caption,
          mediaSource: material.mediaSource,
          background: material.background,
        })
      ) {
        const swatches = filterClickableNodes(
            compXml,
            (n) =>
              n.bounds.w >= 40 &&
              n.bounds.w <= 95 &&
              n.bounds.h >= 40 &&
              n.bounds.h <= 95 &&
              n.bounds.y1 >= 500 &&
              n.bounds.y2 <= 1040,
            (a, b) => a.bounds.x1 - b.bounds.x1,
          ),
          pickedSwatch =
            swatches[1 + Math.floor(Math.random() * Math.max(1, Math.min(4, swatches.length - 1)))];
        if (pickedSwatch) await ops.tap(pickedSwatch.bounds.cx, pickedSwatch.bounds.cy, 700);
      }
      if (material.caption.trim()) {
        onStatus('正在填入发帖文案…');
        const sigOf = (p: Buffer) => getRegionSignature(p, inputNode.bounds).catch(() => null);
        const beforePasteSig = await sigOf(compPng);
        let captionVerified = false;
        for (let pasteAttempt = 0; pasteAttempt < 2; pasteAttempt++) {
          await ops.paste(inputNode.bounds.cx, inputNode.bounds.cy, material.caption.trim());
          await ops.wait(900);
          const afterPasteSig = beforePasteSig ? await sigOf(await ops.png()) : null;
          if (
            !beforePasteSig ||
            !afterPasteSig ||
            signatureSimilarity(beforePasteSig, afterPasteSig) < 0.992
          ) {
            captionVerified = true;
            break;
          }
        }
        if (!captionVerified && !hasLocalMedia)
          return await abortComposer('未能确认发帖文案已粘贴进输入框，已取消防发空帖');
      }
      if (pushedRemote.length > 0) {
        onStatus('正在从相册附加图片/视频…');
        const MEDIA_RE =
          /照片|视频|相片|影片|图库|相册|photo|video|gallery|media|image|ဓာတ်ပုံ|ဗီဒီယို|ảnh/i;
        const findMediaBtn = async () => {
          ({ xml: compXml, png: compPng } = await ops.capture());
          const cands = filterClickableNodes(
            compXml,
            (n) =>
              n.bounds.y1 >= 420 &&
              n.bounds.y2 <= 1560 &&
              n.bounds.w >= 40 &&
              n.bounds.h >= 36 &&
              n.bounds.h <= 130,
            (a, b) => b.bounds.w - a.bounds.w || a.bounds.y1 - b.bounds.y1,
          );
          return matchNodeXmlOrOcr(ops, compPng, cands, MEDIA_RE, true);
        };
        const mediaBtn = (await findMediaBtn()) ?? (await ops.back(700), await findMediaBtn());
        const mediaAttached = mediaBtn
          ? (await ops.tap(mediaBtn.bounds.cx, mediaBtn.bounds.cy, 2500),
            await this.attachNewestGalleryMedia(ops, material.mediaKind, signal))
          : false;
        if (!mediaAttached)
          return await abortComposer('未能从模拟器相册附加图片/视频，已取消发布防发空帖');
      }
      ({ xml: compXml, png: compPng } = await ops.capture());
      lastCaptured = { xml: compXml, png: compPng };
      const currentInput = findTextInputNode(compXml);
      if (currentInput === null)
        return await abortComposer('未回到发帖编辑框，已取消发布', 'poster-composer-lost');
      const postBtns = filterClickableNodes(
        compXml,
        ({ bounds: b }) =>
          (b.x2 >= 800 && b.x1 >= 440 && b.y1 <= 155 && b.h >= 34 && b.h <= 115) ||
          (b.w >= 450 && b.y1 >= 880 && b.y2 <= 1585 && b.h >= 40 && b.h <= 135),
        (a, b) => b.bounds.y1 - a.bounds.y1,
      );
      let submitBtn: LiteXmlNode | null = null;
      for (const pb of postBtns) {
        const xmlPt = (pb.text.trim() || pb.contentDesc.trim()).replace(/\s+/g, '');
        const pt = xmlPt || (await ops.ocr(compPng, pb.bounds));
        if (
          /发布|發佈|post|တင်|đăng|โพสต์/i.test(pt) ||
          (((pb.bounds.y1 <= 155 && pb.bounds.x2 >= 800) ||
            (pb.bounds.w >= 450 && pb.bounds.y1 >= 880)) &&
            (await isSolidBlueButton(compPng, pb.bounds)))
        ) {
          submitBtn = pb;
          break;
        }
      }
      if (!submitBtn) return await abortComposer('未找到有效的发布按钮');
      let mediaRefVariants: Float32Array[] | null = null;
      if (hasLocalMedia && candidateMediaPath && material.mediaKind !== 'video') {
        const buf = await readFile(candidateMediaPath).catch(() => null);
        if (buf) mediaRefVariants = await extractMediaVisualVariants(buf).catch(() => null);
      }
      if (hasLocalMedia) {
        const previewY1 = currentInput.bounds.y2 + 8;
        const previewY2 =
          submitBtn.bounds.y1 > previewY1 + 60 ? Math.min(1380, submitBtn.bounds.y1 - 12) : 1380;
        if (previewY2 - previewY1 >= 48) {
          const previewVariants = await extractMediaVisualVariants({
            png: compPng,
            bounds: makeCanonicalRect(40, previewY1, 860, previewY2),
          }).catch(() => null);
          if (previewVariants?.length) {
            mediaRefVariants = mediaRefVariants?.length
              ? [...mediaRefVariants, ...previewVariants]
              : previewVariants;
          }
        }
      }
      onStatus('正在提交发布并验证结果…');
      const submitTapX =
        submitBtn.bounds.y1 <= 155 && submitBtn.bounds.w > 180
          ? Math.min(868, Math.max(submitBtn.bounds.cx, submitBtn.bounds.x2 - 52))
          : submitBtn.bounds.cx;
      await ops.tap(submitTapX, submitBtn.bounds.cy, 1100);
      const captionNorm = material.caption.replace(/\s+/g, '').slice(0, 14);
      const ok = (note?: string, pending = false, postId?: string, postUrl?: string) => ({
        submitted: true,
        pendingApproval: pending,
        ...(postId ? { postId } : {}),
        ...(postUrl ? { postUrl } : {}),
        ...(note ? { note } : {}),
      });
      const hasReadbackEvidence = async (
        xml: LiteXmlNode | null,
        png: Buffer,
        compactText: string,
      ): Promise<boolean> => {
        if (!xml || findTextInputNode(xml) !== null) return false;
        const xmlCompact = flattenLiteNodes(xml)
          .map((n) => `${n.text}${n.contentDesc}`)
          .join('')
          .replace(/\s+/g, '');
        if (
          captionNorm.length >= 4 &&
          (compactText.includes(captionNorm) || xmlCompact.includes(captionNorm))
        )
          return true;
        for (const card of extractPostCards(xml).slice(0, 2)) {
          const tsText = await this.readCardTimestampText(png, ops, card);
          if (RECENT_POST_RE.test(tsText.trim())) return true;
        }
        return (
          (RECENT_POST_RE.test(compactText) || RECENT_POST_RE.test(xmlCompact)) &&
          (extractPostCards(xml).length > 0 || extractActionBars(xml).length > 0)
        );
      };
      const verifyDeadline =
        Date.now() +
        (hasLocalMedia && material.mediaKind === 'video'
          ? 45_000
          : hasLocalMedia
            ? 24_000
            : 12_000);
      let sawNullXml = false,
        sawInputPresent = false,
        didScrollTimeline = false,
        didSwitchGroupSort = false,
        didRefreshGroupVideo = false,
        didCheckOwnTimeline = false;
      for (;;) {
        ops.guard();
        const { xml: afterXml, png: afterPng } = await ops.capture(),
          postAbnormal = await ops.abnormal(afterXml, afterPng);
        lastCaptured = { xml: afterXml, png: afterPng };
        if (postAbnormal) {
          await this.handleAbnormalDetected(
            ops,
            inst.id,
            postAbnormal,
            'poster-abnormal',
            `账号异常 (${postAbnormal})，已中止发帖`,
            lastCaptured,
          );
        }
        const afterCompact = (
          await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1480))
        ).replace(/\s+/g, '');
        lastCaptured.ocrText = afterCompact;
        if (POST_ERROR_OCR_RE.test(afterCompact))
          return await abortComposer('该小组发帖受限或发布失败', 'poster-error-ocr');
        if (!targetInfo.isTimeline && PENDING_APPROVAL_RE.test(afterCompact))
          return ok('已提交（等待小组管理员审核）', true);
        sawNullXml ||= afterXml === null;
        sawInputPresent = afterXml !== null && findTextInputNode(afterXml) !== null;
        let hasToast = POST_CONFIRM_TOAST_RE.test(afterCompact),
          readbackXml = afterXml,
          hasFeedReadback = await hasReadbackEvidence(afterXml, afterPng, afterCompact);
        const onFeedScreen =
          afterXml !== null &&
          !sawInputPresent &&
          (detectHomeTabBar(afterXml) !== null ||
            extractPostCards(afterXml).length > 0 ||
            extractActionBars(afterXml).length > 0);
        if (
          targetInfo.isTimeline &&
          onFeedScreen &&
          !hasToast &&
          !hasFeedReadback &&
          !didScrollTimeline &&
          !/正在发布|正在發佈|正在上传|正在上傳|posting|uploading/i.test(afterCompact) &&
          Date.now() + 2500 < verifyDeadline
        ) {
          didScrollTimeline = true;
          await ops.swipe(450, 980, 450, 440, 580, 1400);
          continue;
        }
        if (
          !targetInfo.isTimeline &&
          onFeedScreen &&
          !hasToast &&
          !hasFeedReadback &&
          !didSwitchGroupSort &&
          !/正在发布|正在發佈|正在上传|正在上傳|posting|uploading/i.test(afterCompact) &&
          Date.now() + 4500 < verifyDeadline
        ) {
          didSwitchGroupSort = true;
          if (material.mediaKind === 'video') await ops.wait(2800);
          await switchGroupSortToNewest(ops);
          continue;
        }
        if (
          !targetInfo.isTimeline &&
          material.mediaKind === 'video' &&
          onFeedScreen &&
          didSwitchGroupSort &&
          !didRefreshGroupVideo &&
          !hasToast &&
          !hasFeedReadback &&
          Date.now() + 4500 < verifyDeadline
        ) {
          didRefreshGroupVideo = true;
          await ops.wait(3500);
          await ops.swipe(450, 420, 450, 1280, 420, 2200);
          continue;
        }
        if (!hasFeedReadback && (onFeedScreen || hasToast) && Date.now() + 1200 < verifyDeadline) {
          await ops.wait(1200);
          const { xml: feedXml, png: feedPng } = await ops.capture(),
            feedAbnormal = await ops.abnormal(feedXml, feedPng);
          if (feedAbnormal) {
            await this.handleAbnormalDetected(
              ops,
              inst.id,
              feedAbnormal,
              'poster-abnormal',
              `账号异常 (${feedAbnormal})，已中止发帖核验`,
              { xml: feedXml, png: feedPng },
            );
          }
          const feedCompact = (
            await ops.ocr(feedPng, makeCanonicalRect(0, 120, 900, 1480))
          ).replace(/\s+/g, '');
          if (POST_ERROR_OCR_RE.test(feedCompact))
            return await abortComposer('该小组发帖受限或发布失败');
          if (!targetInfo.isTimeline && PENDING_APPROVAL_RE.test(feedCompact))
            return ok('已提交（等待小组管理员审核）', true);
          hasToast ||= POST_CONFIRM_TOAST_RE.test(feedCompact);
          readbackXml = feedXml ?? readbackXml;
          hasFeedReadback = await hasReadbackEvidence(feedXml, feedPng, feedCompact);
        }
        if (
          targetInfo.isTimeline &&
          onFeedScreen &&
          !hasToast &&
          !hasFeedReadback &&
          !didCheckOwnTimeline &&
          !/正在发布|正在發佈|正在上传|正在上傳|posting|uploading/i.test(afterCompact)
        ) {
          didCheckOwnTimeline = true;
          const ownProf = await this.openOwnProfileTimelineWithFirstPost(ops);
          if (ownProf) {
            const profAbnormal = await ops.abnormal(ownProf.xml, ownProf.png);
            if (profAbnormal) {
              await this.handleAbnormalDetected(
                ops,
                inst.id,
                profAbnormal,
                'poster-abnormal',
                `账号异常 (${profAbnormal})，已中止时间线核验`,
                { xml: ownProf.xml, png: ownProf.png },
              );
            }
            const profCompact = (
              await ops.ocr(ownProf.png, makeCanonicalRect(0, 120, 900, 1480))
            ).replace(/\s+/g, '');
            lastCaptured = { xml: ownProf.xml, png: ownProf.png, ocrText: profCompact };
            if (POST_ERROR_OCR_RE.test(profCompact))
              return await abortComposer('时间线发帖受限或发布失败', 'poster-error-ocr');
            if (await hasReadbackEvidence(ownProf.xml, ownProf.png, profCompact)) {
              readbackXml = ownProf.xml;
              hasFeedReadback = true;
            }
          }
        }
        if (hasToast || hasFeedReadback) {
          let extracted =
            targetInfo.isTimeline &&
            !didCheckOwnTimeline &&
            typeof this.devices.openOwnProfileTimeline === 'function'
              ? null
              : await this.extractPostUrlFromScreen(readbackXml, targetInfo, ops, signal);
          if (!extracted?.postUrl && targetInfo.isTimeline && !didCheckOwnTimeline) {
            didCheckOwnTimeline = true;
            const ownProf = await this.openOwnProfileTimelineWithFirstPost(ops);
            if (ownProf?.xml) {
              const profCompact = (
                await ops.ocr(ownProf.png, makeCanonicalRect(0, 120, 900, 1480))
              ).replace(/\s+/g, '');
              if ((await hasReadbackEvidence(ownProf.xml, ownProf.png, profCompact)) || hasToast) {
                extracted = await this.extractPostUrlFromScreen(
                  ownProf.xml,
                  targetInfo,
                  ops,
                  signal,
                );
              }
            }
          }
          if (!extracted?.postUrl && targetInfo.isTimeline) {
            extracted = await this.extractPostUrlFromScreen(readbackXml, targetInfo, ops, signal);
          }
          if (extracted?.pendingApproval && !targetInfo.isTimeline) {
            return ok(
              '已提交（等待小组管理员审核）',
              true,
              extracted.postId || 'pending_approval',
              extracted.postUrl,
            );
          }
          return extracted?.postUrl
            ? ok(undefined, false, extracted.postId, extracted.postUrl)
            : targetInfo.isTimeline
              ? ok('已发布至时间线，暂未提取到贴文链接', false, extracted?.postId)
              : ok('已提交发布，未提取到帖子链接（待审核/待核验）', true);
        }
        if (Date.now() >= verifyDeadline) break;
        await ops.wait(2200);
      }
      if (sawInputPresent)
        return await abortComposer('发帖框未关闭，未能确认发布成功', 'poster-composer-unclosed');
      const activeRes = await this.verifyByCheckingLatestOwnPost(
        ops,
        inst,
        material,
        targetInfo,
        preTopCardSig,
        mediaRefVariants,
        signal,
        onStatus,
      );
      if (activeRes.status === 'matched') return activeRes.outcome;
      if (activeRes.status === 'pending' && !targetInfo.isTimeline) return ok(activeRes.note, true);
      if (activeRes.status === 'error') {
        await ops.captureFailureEvidence?.('poster-error-ocr', activeRes.note, lastCaptured);
        return { submitted: false, note: activeRes.note };
      }
      const unconfirmedNote = sawNullXml
        ? 'UNKNOWN: 未获取到界面节点树，未能确认发布结果'
        : 'UNKNOWN: 主动回查时间线/小组最新贴文未匹配到本次内容，请人工核对';
      await ops.captureFailureEvidence?.('poster-unconfirmed', unconfirmedNote, lastCaptured);
      return {
        submitted: false,
        note: unconfirmedNote,
      };
    } finally {
      if (pushedRemote.length > 0)
        await this.devices.cleanupPushedMedia?.(ops.serial, pushedRemote)?.catch(() => {});
    }
  }
  run: BluestacksPosterRunnerPort['run'] = async (
    instanceId,
    materials,
    groups,
    options,
    signal,
    callbacks,
  ) => {
    const outcome = { posted: 0, skipped: 0, notes: [] as string[] };
    if (materials.length === 0) return outcome;
    callbacks.status('正在校验蓝蝶连接与 FB Lite 账号…');
    const inst: BluestacksInstance = await this.devices.ensureReadyAndLoggedIn(instanceId, signal),
      ops = createScreenOps(this.devices, this.ocr, inst, signal),
      identityType: 'page' | 'personal' = inst.identityType === 'page' ? 'page' : 'personal';
    const executeOneTarget = async (
      target: { kind: 'timeline' } | { kind: 'group'; group: BumperTarget },
      material: PosterMaterial,
    ): Promise<boolean> => {
      if (
        target.kind === 'group' &&
        options.hasGroupPostedMaterial &&
        (await Promise.resolve(options.hasGroupPostedMaterial(target.group.id, material.id)))
      ) {
        outcome.skipped++;
        outcome.notes.push(`${target.group.name}: 已发过该素材，已自动跳过防重`);
        return false;
      }
      const isTimeline = target.kind === 'timeline',
        label = isTimeline ? '个人/专页时间线' : target.group.name,
        failTarget = async (reason: string) => {
          outcome.skipped++;
          outcome.notes.push(`${label}: ${reason}`);
          await callbacks.onTargetFailed?.({
            groupId: isTimeline ? '' : target.group.id,
            groupName: label,
            isTimeline,
            material,
            reason,
          });
          return false;
        };
      const entry = isTimeline
        ? await this.openOwnTimelineComposer(ops, callbacks.status)
        : await this.openGroupAndEnterComposer(ops, target.group, callbacks.status);
      if (!entry.opened) {
        await ops.captureFailureEvidence?.(
          'poster-open-entry',
          isTimeline ? '未能打开时间线发帖入口' : `未能打开小组发帖入口: ${target.group.id}`,
        );
        return failTarget(isTimeline ? '未能打开时间线发帖入口' : '未能打开小组发帖入口');
      }
      const groupId = isTimeline ? '__page_timeline__' : target.group.id;
      const res = await this.fillAndSubmitComposer(
        ops,
        inst,
        material,
        { isTimeline, groupId },
        entry.preTopCardSig,
        signal,
        callbacks.status,
      );
      if (!res.submitted) return failTarget(res.note ?? '发布未确认');
      outcome.posted++;
      if (res.note) outcome.notes.push(`${label}: ${res.note}`);
      let effectiveAccountId = resolveEffectiveBsAccountId(inst);
      if (isTimeline && res.postUrl) {
        const observedId = extractNumericFbIdFromUrl(res.postUrl);
        if (observedId) {
          if (observedId !== resolveDisplayBsNumericId(inst)) {
            await this.devices
              .recordObservedNumericAccountId?.(inst.id, observedId)
              .catch(() => null);
          }
          effectiveAccountId = observedId;
        }
      }
      const posterLog: PosterLog = {
        id: randomUUID(),
        profileId: inst.id,
        accountId: effectiveAccountId,
        accountName: inst.accountName || bluestacksDisplayTitle(inst),
        accountAvatar: inst.avatarUrl,
        identityType,
        groupId,
        groupName: label,
        groupAvatar: isTimeline ? null : target.group.avatarUrl,
        materialId: material.id,
        captionPreview: formatPosterCaptionPreview(
          material.caption,
          material.mediaSource,
          material.mediaKind,
        ),
        postId: res.postId || (isTimeline ? '' : 'pending_approval'),
        postUrl: res.postUrl ?? '',
        postedAt: Date.now(),
      };
      if (this.logSink)
        await Promise.resolve(this.logSink.recordPost(posterLog)).catch(() => false);
      callbacks.posted();
      await callbacks.onPostLog?.(posterLog, isTimeline);
      return true;
    };
    const gapWait = () => ops.wait(2500 + Math.floor(Math.random() * 2000));
    if (options.claimNextGroupJob) {
      let executed = 0;
      if (options.postToTimeline && materials[0]) {
        ops.guard();
        await executeOneTarget({ kind: 'timeline' }, materials[0]);
        executed++;
      }
      for (let count = 0; count < Math.max(0, options.maxGroupsPerInstance); count++) {
        ops.guard();
        const job = await Promise.resolve(options.claimNextGroupJob());
        if (!job) break;
        if (executed > 0) await gapWait();
        let ok = false;
        try {
          ok = await executeOneTarget(
            job.group.id === '__page_timeline__'
              ? { kind: 'timeline' }
              : { kind: 'group', group: job.group },
            job.material,
          );
        } finally {
          options.releaseGroupJob?.(job.group.id, job.material.id, ok);
        }
        executed++;
      }
      if (!signal.aborted) await returnToFbLiteHome(ops);
      return outcome;
    }
    const targets: Array<{ kind: 'timeline' } | { kind: 'group'; group: BumperTarget }> = [
        ...(options.postToTimeline ? [{ kind: 'timeline' as const }] : []),
        ...groups
          .slice(0, Math.max(0, options.maxGroupsPerInstance))
          .map((group) => ({ kind: 'group' as const, group })),
      ],
      matsPerGroup = Math.min(
        materials.length,
        Math.max(1, Math.floor(options.materialsPerGroup ?? 1)),
      ),
      jobs = targets.flatMap((target, idx) =>
        Array.from({ length: target.kind === 'timeline' ? 1 : matsPerGroup }, (_, mOff) => ({
          target,
          material: materials[(idx + mOff) % materials.length],
        })).filter((j): j is { target: (typeof targets)[number]; material: PosterMaterial } =>
          Boolean(j.material),
        ),
      );
    for (let idx = 0; idx < jobs.length; idx++) {
      ops.guard();
      const job = jobs[idx];
      if (job) await executeOneTarget(job.target, job.material);
      if (idx + 1 < jobs.length) await gapWait();
    }
    if (!signal.aborted) await returnToFbLiteHome(ops);
    return outcome;
  };
}
