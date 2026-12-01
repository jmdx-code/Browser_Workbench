import { randomUUID } from 'node:crypto';
import type { CompatibleRepository } from '../../domain/persistence.js';
import {
  DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
  evaluateBluestacksRiskQuota,
  hasUnsupportedOcrScript,
  type BluestacksAccountState,
  type BluestacksDailyUsageOverview,
  type BluestacksInstance,
  type BluestacksRiskLimitSettings,
} from '../../shared/bluestacks.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import type {
  BumperComment,
  BumperLog,
  BumperReactionType,
  BumperScope,
  BumperSettings,
} from '../../shared/group-bumper.js';
import type { BluestacksDeviceManager, ScreenOps } from '../bluestacks-device-manager.js';
import {
  POST_ERROR_OCR_RE,
  trySharePostToStory,
  type StoryShareRiskCheckFn,
  type StoryShareState,
} from '../bluestacks-device/story-share-helper.js';
import {
  detectVideoSpeakerState,
  extractActionBars,
  extractInlineVideoControls,
  extractReactionPopupButtons,
  findTextInputNode,
  flattenLiteNodes,
  getRegionSignature,
  isLikeButtonBlue,
  isReactionButtonActive,
  makeCanonicalRect,
  signatureSimilarity,
  type LiteInlineVideoControls,
  type LitePostActionBar,
  type LiteXmlNode,
  type OcrRecognizer,
  type RectBounds,
} from '../bluestacks-vision.js';

export const emitBumperCommentSkipped = (
  reason: string | null,
  data: { instanceId: string; groupId: string; pageId: string; postId: string; commentId?: string },
) =>
  devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_COMMENT_SKIPPED', {
    reason: reason ?? 'unknown',
    data,
  });

export interface ExecuteBarStoryShareOptions {
  inst: Pick<BluestacksInstance, 'identityType'>;
  wantStoryShare: boolean;
  shareState: StoryShareState;
  checkRiskLimit?: StoryShareRiskCheckFn;
  onStatus?: (text: string) => void;
}

export async function executeBarActions(
  ops: ScreenOps,
  bar: Pick<LitePostActionBar, 'likeBounds' | 'commentBounds'> & {
    shareBounds?: RectBounds | null;
  },
  settings: BumperSettings,
  wantLike: boolean,
  commentText: string | null | undefined,
  onStatus?: (mode: 'like' | 'comment' | 'story-share') => void,
  storyShareOpts?: ExecuteBarStoryShareOptions,
): Promise<{
  didLike: boolean;
  didComment: string | null;
  commentSkippedReason: string | null;
  didStoryShare: boolean;
}> {
  let didLike = false,
    didComment: string | null = null,
    commentSkippedReason: string | null = null,
    didStoryShare = false;
  if (wantLike) {
    onStatus?.('like');
    didLike = await applyLikeOrReaction(ops, bar.likeBounds, settings);
  }
  if (
    storyShareOpts &&
    storyShareOpts.wantStoryShare &&
    bar.shareBounds &&
    storyShareOpts.inst.identityType !== 'page' &&
    !storyShareOpts.shareState.limitHit
  ) {
    ops.guard();
    onStatus?.('story-share');
    try {
      didStoryShare = await trySharePostToStory({
        inst: storyShareOpts.inst,
        ops,
        shareBounds: bar.shareBounds,
        shareState: storyShareOpts.shareState,
        checkRiskLimit: storyShareOpts.checkRiskLimit,
        onStatus: storyShareOpts.onStatus,
        skipProbabilityRoll: true,
      });
    } catch (shareErr) {
      const msg = shareErr instanceof Error ? shareErr.message : String(shareErr);
      if (/TASK_STOPPED|device offline|device '.*' not found|closed|ECONNREFUSED/i.test(msg)) {
        throw shareErr;
      }
      devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_STORY_SHARE_OUTCOME', {
        reason: 'exception',
        data: { ok: false, error: msg.slice(0, 160) },
      });
      didStoryShare = false;
    }
  }
  if (commentText) {
    ops.guard();
    onStatus?.('comment');
    let liveCommentBounds = bar.commentBounds;
    if (didStoryShare) {
      const liveXml = await ops.xml().catch(() => null);
      const liveBars = extractActionBars(liveXml);
      if (liveBars.length > 0) {
        const nearest = [...liveBars].sort(
          (a, b) =>
            Math.abs(a.commentBounds.y1 - liveCommentBounds.y1) -
            Math.abs(b.commentBounds.y1 - liveCommentBounds.y1),
        )[0];
        if (nearest) liveCommentBounds = nearest.commentBounds;
      }
    }
    const res = await submitCommentWithReason(ops, liveCommentBounds, commentText);
    if (res.ok) didComment = commentText;
    else commentSkippedReason = res.commentSkippedReason;
  }
  return { didLike, didComment, commentSkippedReason, didStoryShare };
}

export interface BluestacksBumperRunnerRepo {
  savedSettings?(): {
    bumperSettings: BumperSettings;
    pageBumperSettings?: BumperSettings;
    riskLimitSettings?: BluestacksRiskLimitSettings;
  };
  dailyInstanceUsage?(now?: number): BluestacksDailyUsageOverview;
  eligibility(
    accountId: string,
    instanceId: string,
    postId: string,
    now?: number,
    sourceMode?: BumperScope,
  ): {
    today: number;
    postCount: number;
    duplicate: boolean;
    riskLimitReason?: string | null;
    allowed: boolean;
  };
  pickComment(
    postId: string,
    random?: number,
    excludeIds?: ReadonlyArray<string>,
    scope?: BumperScope,
  ): BumperComment | null;
  recordBump(input: BumperLog, commentId?: string): boolean;
  saveInspectionResult(input: {
    id: string;
    fbLiteInstalled: boolean;
    accountState: BluestacksAccountState;
    accountId?: string;
    accountName?: string;
    avatarUrl?: string | null;
    fbWidth?: number;
    fbHeight?: number;
  }): BluestacksInstance;
}

/** Checks BlueStacks daily risk limit via dailyInstanceUsage + savedSettings. */
export async function checkBumperRiskLimit(
  repo: CompatibleRepository<BluestacksBumperRunnerRepo>,
  instanceId: string,
  actionKind: 'bump' | 'story-share',
): Promise<{ allowed: boolean; reason: string | null }> {
  const [saved, usage] = await Promise.all([
    Promise.resolve()
      .then(() => repo.savedSettings?.())
      .catch(() => null),
    Promise.resolve()
      .then(() => repo.dailyInstanceUsage?.())
      .catch(() => null),
  ]);
  if (saved && usage) {
    const risk = saved.riskLimitSettings ?? DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS;
    if (!risk.enabled) return { allowed: true, reason: null };
    const counts = usage.perInstance[instanceId] ?? {
      groupBumpsToday: 0,
      pageBumpsToday: 0,
      postsToday: 0,
      invitesToday: 0,
      activeLikesToday: 0,
      activeActionsToday: 0,
      storySharesToday: 0,
      groupJoinsToday: 0,
    };
    const res = evaluateBluestacksRiskQuota(risk, instanceId, counts, actionKind);
    return { allowed: res.allowed, reason: res.reason };
  }
  return { allowed: true, reason: null };
}

export interface BluestacksTargetAvatarUpdater {
  applyResolvedTargetMetadata(
    kind: 'groups' | 'pages',
    rawId: string,
    metadata: { canonicalId?: string | null; name?: string | null; avatarUrl?: string | null },
  ): Promise<unknown> | unknown;
}

export interface BluestacksBumperContext {
  readonly repo: CompatibleRepository<BluestacksBumperRunnerRepo>;
  readonly targetAvatarUpdater: BluestacksTargetAvatarUpdater;
  readonly devices: BluestacksDeviceManager;
  readonly ocr: OcrRecognizer;
  readonly postClaims: Set<string>;
  readonly commentClaims: Set<string>;
}

export class AccountCircuitBreakError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountCircuitBreakError';
  }
}

export function isFatalDeviceOrStopError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || err instanceof AccountCircuitBreakError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /TASK_STOPPED|device offline|device '.*' not found|closed|ECONNREFUSED/i.test(msg);
}

export function pickConfiguredReaction(settings: BumperSettings): BumperReactionType {
  const pool =
    settings.reactionTypes && settings.reactionTypes.length > 0
      ? settings.reactionTypes
      : (['like'] as const);
  return pool[Math.floor(Math.random() * pool.length)] ?? 'like';
}

export async function applyLikeOrReaction(
  ops: ScreenOps,
  likeBounds: RectBounds,
  settings: BumperSettings,
): Promise<boolean> {
  const chosenReaction = settings.useLongPressReaction ? pickConfiguredReaction(settings) : 'like';
  if (settings.useLongPressReaction && chosenReaction !== 'like') {
    await ops.swipe(likeBounds.cx, likeBounds.cy, likeBounds.cx, likeBounds.cy, 750, 650);
    const popupMap = extractReactionPopupButtons(await ops.xml(), likeBounds);
    const targetRect = popupMap[chosenReaction] ?? popupMap.love ?? popupMap.like;
    if (targetRect) {
      await ops.tap(targetRect.cx, targetRect.cy, 1400);
      if (await isReactionButtonActive(await ops.png(), likeBounds)) return true;
    } else await ops.back(500);
  }
  return (await ops.tapLike(likeBounds, 1400)).ok;
}

const COMMENT_SEND_RE = /^(?:发送|發送|send|submit|ပို့|gửi|ส่ง)$/i;

export function findCommentSendButtonNode(
  root: LiteXmlNode | null,
  inputNode: LiteXmlNode | null,
): LiteXmlNode | null {
  if (!root) return null;
  const all = flattenLiteNodes(root).filter((n) => n.clickable && n !== inputNode);
  const inInputBand = (n: LiteXmlNode) =>
    inputNode
      ? (n.bounds.cy >= inputNode.bounds.y1 - 28 && n.bounds.cy <= inputNode.bounds.y2 + 28) ||
        Math.abs(n.bounds.cy - inputNode.bounds.cy) <= 90
      : Math.abs(n.bounds.cy - 1480) <= 90;
  const explicit = all.find(
    (n) =>
      n.bounds.x1 >= 580 &&
      n.bounds.w >= 28 &&
      n.bounds.h >= 28 &&
      inInputBand(n) &&
      isSendNodeExplicit(n),
  );
  if (explicit) return explicit;
  if (!inputNode) return null;
  const maxCyDelta = Math.max(36, Math.round(inputNode.bounds.h * 0.85));
  return (
    all
      .filter(
        (n) =>
          n.bounds.x1 >= Math.max(660, inputNode.bounds.x2 - 20) &&
          n.bounds.x2 <= 900 &&
          Math.abs(n.bounds.cy - inputNode.bounds.cy) <= maxCyDelta &&
          n.bounds.cy >= inputNode.bounds.y1 - 16 &&
          n.bounds.cy <= inputNode.bounds.y2 + 16 &&
          n.bounds.w >= 30 &&
          n.bounds.w <= 150 &&
          n.bounds.h >= 30 &&
          n.bounds.h <= 130,
      )
      .sort(
        (a, b) =>
          Math.abs(a.bounds.cy - inputNode.bounds.cy) -
            Math.abs(b.bounds.cy - inputNode.bounds.cy) || b.bounds.x2 - a.bounds.x2,
      )[0] ?? null
  );
}

function isSendNodeExplicit(n: LiteXmlNode): boolean {
  const cleanText = n.text.replace(/\s+/g, '');
  const cleanDesc = n.contentDesc.replace(/\s+/g, '');
  return (
    (cleanText.length > 0 && COMMENT_SEND_RE.test(cleanText)) ||
    (cleanDesc.length > 0 && COMMENT_SEND_RE.test(cleanDesc)) ||
    /send/i.test(n.resourceId)
  );
}

const normCommentTxt = (s: string) => s.replace(/[\s\uFE00-\uFE0F\u200D]+/g, '').toLowerCase();
const sliceCp = (s: string, max: number) => Array.from(s).slice(0, max).join('');

async function hasPostedCommentEvidence(
  xml: LiteXmlNode | null,
  commentText: string,
  ops: ScreenOps,
  png: Buffer,
): Promise<boolean> {
  if (!xml) return false;
  const fullNorm = normCommentTxt(commentText);
  if (!fullNorm) return false;
  const lineNeedles = commentText
    .split(/\r?\n/)
    .map((l) => normCommentTxt(l.replace(/[\p{Extended_Pictographic}\p{Emoji_Component}]/gu, '')))
    .filter((l) => Array.from(l).length >= 4)
    .map((l) => sliceCp(l, 16));
  const fullNeedle = sliceCp(fullNorm, 16);
  const xmlNeedles = [...new Set([fullNeedle, ...lineNeedles].filter(Boolean))];
  const ocrNeedles = lineNeedles.length > 0 ? [...new Set(lineNeedles)] : [fullNeedle];
  const all = flattenLiteNodes(xml),
    afterInput = findTextInputNode(xml),
    inputNorm = afterInput ? normCommentTxt(`${afterInput.text} ${afterInput.contentDesc}`) : '';
  if (inputNorm && xmlNeedles.some((nd) => inputNorm.includes(nd))) return false;
  const threadNodes = all.filter(
    (n) => n !== afterInput && !/TextInputView|EditText/i.test(n.className),
  );
  const nodeNorms = threadNodes.map((n) => normCommentTxt(`${n.text} ${n.contentDesc}`));
  const joinedThread = nodeNorms.join('');
  if (xmlNeedles.some((nd) => nodeNorms.some((t) => t.includes(nd)) || joinedThread.includes(nd)))
    return true;
  if (
    threadNodes.some((n) => (n.text || n.contentDesc).trim().length > 0) &&
    !ocrNeedles.some((nd) => Array.from(nd).length >= 4)
  )
    return false;
  const ocrText = normCommentTxt(
    await ops.ocr(
      png,
      makeCanonicalRect(0, 120, 900, Math.max(200, (afterInput?.bounds.y1 ?? 1440) - 8)),
    ),
  );
  return ocrNeedles.some((nd) => ocrText.includes(nd));
}

const COMMENT_ERROR_OCR_RE =
  /无法评论|無法評論|评论失败|評論失敗|发送失败|發送失敗|commentfailed|can'?tcomment|unabletocomment|restricted|temporarilyblocked/i;

export async function submitCommentWithReason(
  ops: ScreenOps,
  commentBounds: RectBounds,
  commentText: string,
): Promise<{ ok: boolean; commentSkippedReason: string | null }> {
  await ops.tap(commentBounds.cx, commentBounds.cy, 1800);
  const openXml = await ops.xml();
  const inputNode = findTextInputNode(openXml);
  if (!inputNode) {
    if (openXml && findTextInputNode(openXml) === null) await ops.back(600);
    return { ok: false, commentSkippedReason: 'input_not_found' };
  }
  await ops.paste(inputNode.bounds.cx, inputNode.bounds.cy, commentText);
  await ops.wait(800);
  let { xml: typedXml, png: typedPng } = await ops.capture();
  let liveInput = findTextInputNode(typedXml) ?? inputNode;
  let sendNode = findCommentSendButtonNode(typedXml, liveInput);
  if (
    sendNode &&
    !isSendNodeExplicit(sendNode) &&
    !(await isLikeButtonBlue(typedPng, sendNode.bounds))
  ) {
    await ops.tap(liveInput.bounds.cx, liveInput.bounds.cy, 250);
    await ops.paste(liveInput.bounds.cx, liveInput.bounds.cy, commentText);
    await ops.wait(600);
    ({ xml: typedXml, png: typedPng } = await ops.capture());
    liveInput = findTextInputNode(typedXml) ?? liveInput;
    sendNode = findCommentSendButtonNode(typedXml, liveInput);
  }
  let sent = false;
  let commentSkippedReason: string | null = null;
  if (!sendNode) commentSkippedReason = 'send_button_not_found';
  else if (!isSendNodeExplicit(sendNode) && !(await isLikeButtonBlue(typedPng, sendNode.bounds)))
    commentSkippedReason = 'send_button_not_ready';
  else {
    const threadBox = makeCanonicalRect(18, 120, 882, Math.max(220, liveInput.bounds.y1 - 24));
    const beforeThreadSig =
      threadBox.h >= 60 ? await getRegionSignature(typedPng, threadBox).catch(() => null) : null;
    const beforeThreadNodesCount = typedXml
      ? flattenLiteNodes(typedXml).filter(
          (n) => n !== liveInput && n !== sendNode && n.bounds.y2 <= liveInput.bounds.y1 - 10,
        ).length
      : 0;
    const hadBlueSendBefore = await isLikeButtonBlue(typedPng, sendNode.bounds).catch(() => false);
    const normFull = normCommentTxt(commentText);
    const readableCharsCount = normFull.replace(/[^a-z0-9\u4e00-\u9fa5]/gi, '').length;
    const needsNonOcrFallback =
      normFull.length > 0 && (hasUnsupportedOcrScript(commentText) || readableCharsCount < 4);
    await ops.tap(sendNode.bounds.cx, sendNode.bounds.cy, 2200);
    for (let attempt = 0; attempt < 2 && !sent; attempt++) {
      if (attempt > 0) await ops.wait(1000);
      const { xml: afterXml, png: afterPng } = await ops.capture();
      sent = await hasPostedCommentEvidence(afterXml, commentText, ops, afterPng);
      if (!sent && needsNonOcrFallback) {
        const afterInput = findTextInputNode(afterXml);
        const afterInputNorm = afterInput
          ? normCommentTxt(`${afterInput.text} ${afterInput.contentDesc}`)
          : '';
        const inputCleared =
          !afterInput ||
          (!afterInputNorm.includes(sliceCp(normFull, 16)) &&
            !afterInputNorm.includes(sliceCp(normFull, 4)));
        const afterSendNode = findCommentSendButtonNode(afterXml, afterInput ?? liveInput);
        const sendReset =
          !afterSendNode ||
          !(await isLikeButtonBlue(afterPng, afterSendNode.bounds).catch(() => false));
        const pageCompact = (
          await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1500)).catch(() => '')
        ).replace(/\s+/g, '');
        const hasErrBanner =
          POST_ERROR_OCR_RE.test(pageCompact) || COMMENT_ERROR_OCR_RE.test(pageCompact);
        const afterThreadSig =
          threadBox.h >= 60
            ? await getRegionSignature(afterPng, threadBox).catch(() => null)
            : null;
        const sigSim =
          beforeThreadSig && afterThreadSig
            ? signatureSimilarity(beforeThreadSig, afterThreadSig)
            : 1;
        const afterThreadNodesCount = afterXml
          ? flattenLiteNodes(afterXml).filter(
              (n) =>
                n !== afterInput &&
                n !== afterSendNode &&
                n.bounds.y2 <= (afterInput?.bounds.y1 ?? liveInput.bounds.y1) - 10,
            ).length
          : 0;
        const threadChanged = sigSim < 0.992 || afterThreadNodesCount > beforeThreadNodesCount;
        if (
          inputCleared &&
          (hadBlueSendBefore ? sendReset : true) &&
          !hasErrBanner &&
          threadChanged
        ) {
          devDiag.emit(
            'INFO',
            'TASK_RUNNER',
            'BLUESTACKS_BUMPER_COMMENT_CONFIRMED_NON_OCR_SCRIPT',
            {
              data: {
                commentLength: Array.from(commentText).length,
                sigSim: Number(sigSim.toFixed(4)),
                beforeThreadNodesCount,
                afterThreadNodesCount,
              },
            },
          );
          sent = true;
        }
      }
    }
    if (!sent) commentSkippedReason = 'post_evidence_unconfirmed';
  }
  await ops.back(950);
  if (findTextInputNode(await ops.xml())) await ops.back(1100);
  return { ok: sent, commentSkippedReason };
}

export const submitCommentOnActionBar = async (
  ops: ScreenOps,
  commentBounds: RectBounds,
  commentText: string,
): Promise<boolean> => (await submitCommentWithReason(ops, commentBounds, commentText)).ok;

export async function resolveLiveEnableSound(
  repo: CompatibleRepository<BluestacksBumperRunnerRepo>,
  fallback: BumperSettings,
  sourceMode: BumperScope,
  lockEnableSound = false,
): Promise<boolean> {
  if (lockEnableSound) return Boolean(fallback.enableSound);
  const saved = await Promise.resolve()
    .then(() => repo.savedSettings?.())
    .catch(() => null);
  if (!saved) return Boolean(fallback.enableSound);
  return Boolean(
    sourceMode === 'page'
      ? (saved.pageBumperSettings?.enableSound ?? fallback.enableSound)
      : (saved.bumperSettings.enableSound ?? fallback.enableSound),
  );
}

export async function syncVideoSpeakerIfVisible(
  ops: ScreenOps,
  xml: LiteXmlNode | null,
  png: Buffer,
  minY: number,
  maxY: number,
  headerOnScreen: boolean,
  wantSound: boolean,
): Promise<{ png: Buffer; controls: LiteInlineVideoControls }> {
  const controls = extractInlineVideoControls(xml, minY, maxY, headerOnScreen);
  if (!controls.soundBounds) return { png, controls };
  let currentPng = png;
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await detectVideoSpeakerState(currentPng, controls.soundBounds);
    if (!((wantSound && state === 'muted') || (!wantSound && state === 'unmuted'))) break;
    await ops.tap(controls.soundBounds.cx, controls.soundBounds.cy, attempt === 0 ? 600 : 450);
    currentPng = await ops.png();
  }
  return { png: currentPng, controls };
}

export interface DirectPostBarInteractionInput {
  ctx: BluestacksBumperContext;
  ops: ScreenOps;
  inst: Pick<BluestacksInstance, 'identityType'>;
  accountId: string;
  instanceId: string;
  post: {
    postId: string;
    groupId: string;
    groupName: string;
    pageId: string;
    pageName: string;
    postUrl: string;
  };
  sourceMode: BumperScope;
  normalizedPostId: string;
  bar: LitePostActionBar;
  xml: LiteXmlNode | null;
  png: Buffer;
  headerBottomY: number;
  headerOnScreen: boolean;
  effSettings: BumperSettings;
  activeComments: string[];
  usedPagePool: boolean;
  shareState: StoryShareState;
  wantSound: boolean;
  status: (text: string) => void;
  onPostDone?: (res: {
    postId: string;
    liked: boolean;
    commented: boolean;
    commentText: string | null;
    storyShared: boolean;
    usedPagePool: boolean;
  }) => Promise<void> | void;
}

export async function performDirectPostBarInteraction(
  input: DirectPostBarInteractionInput,
): Promise<{ acted: boolean; bumped: boolean }> {
  const {
    ctx,
    ops,
    inst,
    accountId,
    instanceId,
    post,
    sourceMode,
    normalizedPostId,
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
    onPostDone,
  } = input;
  const syncedVideo = await syncVideoSpeakerIfVisible(
    ops,
    xml,
    png,
    headerBottomY,
    bar.y1 + 16,
    headerOnScreen,
    wantSound,
  );
  const workingPng = syncedVideo.png;
  const label = post.pageName || post.groupName || post.postId;
  if (syncedVideo.controls.videoBounds && !syncedVideo.controls.ended) {
    status(`正在观看视频 · ${label}`);
    await ops.wait(wantSound ? 2800 : 1100);
  }
  const wantLike =
    !(await isReactionButtonActive(workingPng, bar.likeBounds)) &&
    Math.random() * 100 < effSettings.likeProbability;
  let chosenCommentIdx = -1,
    chosenText: string | null = null;
  if (activeComments.length > 0 && Math.random() * 100 < effSettings.commentProbability) {
    chosenCommentIdx = Math.floor(Math.random() * activeComments.length);
    chosenText = activeComments[chosenCommentIdx] ?? null;
  }
  const shareProb = effSettings.shareToStoryProbability ?? 0;
  const wantStoryShare =
    inst.identityType !== 'page' &&
    !shareState.limitHit &&
    shareProb > 0 &&
    Math.random() * 100 < shareProb;
  if (!wantLike && !chosenText && !wantStoryShare) return { acted: false, bumped: false };
  shareState.enabled = inst.identityType !== 'page' && shareProb > 0;
  shareState.probability = shareProb;
  const { didLike, didComment, commentSkippedReason, didStoryShare } = await executeBarActions(
    ops,
    bar,
    effSettings,
    wantLike,
    chosenText,
    (mode) =>
      status(
        `${
          mode === 'like'
            ? effSettings.useLongPressReaction
              ? '正在长按表情互动'
              : '正在点赞'
            : mode === 'story-share'
              ? '正在分享快拍'
              : '正在留言'
        } · ${label}`,
      ),
    wantStoryShare
      ? {
          inst,
          wantStoryShare: true,
          shareState,
          checkRiskLimit: (kind) => checkBumperRiskLimit(ctx.repo, instanceId, kind),
          onStatus: status,
        }
      : undefined,
  );
  if (chosenText && !didComment)
    emitBumperCommentSkipped(commentSkippedReason, {
      instanceId,
      groupId: post.groupId,
      pageId: post.pageId,
      postId: normalizedPostId,
    });
  let bumped = false;
  if (didLike || didComment || didStoryShare) {
    await ctx.repo.recordBump({
      id: randomUUID(),
      profileId: instanceId,
      accountId,
      groupId: sourceMode === 'page' ? '-' : post.groupId || '-',
      groupName: sourceMode === 'page' ? '' : post.groupName || '云表顶贴',
      pageId: post.pageId || '-',
      pageName: post.pageName || '云表帖子',
      postId: normalizedPostId,
      postUrl: post.postUrl,
      liked: didLike,
      commentText: didComment,
      storyShared: didStoryShare,
      bumpedAt: Date.now(),
      sourceMode,
    });
    if (didComment && effSettings.consumeCommentOnUse && chosenCommentIdx >= 0)
      activeComments.splice(chosenCommentIdx, 1);
    bumped = true;
    await onPostDone?.({
      postId: post.postId,
      liked: didLike,
      commented: Boolean(didComment),
      commentText: didComment,
      storyShared: didStoryShare,
      usedPagePool,
    });
  }
  await ops.wait(1500 + Math.floor(Math.random() * 1500));
  return { acted: true, bumped };
}
