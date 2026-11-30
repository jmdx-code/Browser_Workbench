import { randomUUID } from 'node:crypto';
import type { BluestacksBumperRunnerPort } from '../application/bluestacks/bs-types.js';
import type { CompatibleRepository } from '../domain/persistence.js';
import {
  extractOcrReadableText,
  hasUnsupportedOcrScript,
  nameSimilarity,
  resolveEffectiveBsAccountId,
  type BluestacksAccountState,
  type BluestacksInstance,
} from '../shared/bluestacks.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import { inferBumperSourceMode, isDirectFacebookPostUrl } from '../shared/google-sheets.js';
import {
  isLocalAvatar,
  isPlaceholderTargetName,
  type BumperComment,
  type BumperLog,
  type BumperReactionType,
  type BumperScope,
  type BumperSettings,
  type BumperTarget,
} from '../shared/group-bumper.js';
import {
  createScreenOps,
  navigateInFbLite,
  returnToFbLiteHome,
  sha256NumericId,
  type BluestacksDeviceManager,
  type ScreenOps,
} from './bluestacks-device-manager.js';
import {
  compareAvatarToRegion,
  cropToDataUrl,
  detectHomeTabBar,
  detectVideoSpeakerState,
  extractActionBars,
  extractInlineVideoControls,
  extractPostCards,
  extractReactionPopupButtons,
  findGroupSortButtonNode,
  findJoinGroupButtonNode,
  findRelatedGroupsCloseButtonNode,
  findTextInputNode,
  flattenLiteNodes,
  hasPageHeroHeader,
  hasPageTopBar,
  isBottomSheetOpen,
  isDarkScreenOrReelMode,
  isLikeButtonBlue,
  isReactionButtonActive,
  makeCanonicalRect,
  type LiteInlineVideoControls,
  type LitePostActionBar,
  type LitePostCard,
  type LiteXmlNode,
  type OcrRecognizer,
  type RectBounds,
} from './bluestacks-vision.js';
import { runFeedBumperFlow } from './bluestacks-bumper-runner/feed-bumper-runner.js';
export const emitBumperCommentSkipped = (
  reason: string | null,
  data: { instanceId: string; groupId: string; pageId: string; postId: string; commentId?: string },
) =>
  devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_COMMENT_SKIPPED', {
    reason: reason ?? 'unknown',
    data,
  });
export async function executeBarActions(
  ops: ScreenOps,
  bar: Pick<LitePostActionBar, 'likeBounds' | 'commentBounds'>,
  settings: BumperSettings,
  wantLike: boolean,
  commentText: string | null | undefined,
  onStatus?: (mode: 'like' | 'comment') => void,
): Promise<{ didLike: boolean; didComment: string | null; commentSkippedReason: string | null }> {
  let didLike = false,
    didComment: string | null = null,
    commentSkippedReason: string | null = null;
  if (wantLike) {
    onStatus?.('like');
    didLike = await applyLikeOrReaction(ops, bar.likeBounds, settings);
  }
  if (commentText) {
    ops.guard();
    onStatus?.('comment');
    const res = await submitCommentWithReason(ops, bar.commentBounds, commentText);
    if (res.ok) didComment = commentText;
    else commentSkippedReason = res.commentSkippedReason;
  }
  return { didLike, didComment, commentSkippedReason };
}
export interface BluestacksBumperRunnerRepo {
  savedSettings?(): { bumperSettings: BumperSettings; pageBumperSettings?: BumperSettings };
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
  return (
    COMMENT_SEND_RE.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, '')) ||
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
    await ops.tap(sendNode.bounds.cx, sendNode.bounds.cy, 2200);
    for (let attempt = 0; attempt < 2 && !sent; attempt++) {
      if (attempt > 0) await ops.wait(1000);
      const { xml: afterXml, png: afterPng } = await ops.capture();
      sent = await hasPostedCommentEvidence(afterXml, commentText, ops, afterPng);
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
  if (lockEnableSound || typeof repo.savedSettings !== 'function')
    return Boolean(fallback.enableSound);
  try {
    const saved = await repo.savedSettings();
    return Boolean(
      sourceMode === 'page'
        ? (saved.pageBumperSettings?.enableSound ?? fallback.enableSound)
        : (saved.bumperSettings.enableSound ?? fallback.enableSound),
    );
  } catch {
    return Boolean(fallback.enableSound);
  }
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
export function buildGroupUrl(groupId: string, searchMode: BumperSettings['searchMode']): string {
  const base = `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/`;
  return searchMode === 'time_sort' ? `${base}?sorting_setting=CHRONOLOGICAL` : base;
}
async function assertBumperScreenHealthy(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  xml: LiteXmlNode | null,
  png: Buffer,
): Promise<void> {
  const abnormal = await ops.abnormal(xml, png);
  if (abnormal) {
    await ctx.repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: abnormal,
      fbWidth: inst.fbWidth,
      fbHeight: inst.fbHeight,
    });
    throw new AccountCircuitBreakError('FB Lite 账号已退出、需验证或受限');
  }
}
const runInstByCtx = new WeakMap<BluestacksBumperContext, BluestacksInstance>();
async function openBumperFeedScreen(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  url: string,
  waitMs: number,
  _signal: AbortSignal,
): Promise<{ xml: LiteXmlNode | null; png: Buffer }> {
  runInstByCtx.set(ctx, inst);
  await ops.open(url, waitMs);
  const { xml, png } = await ops.capture();
  await assertBumperScreenHealthy(ctx, ops, inst, xml, png);
  return { xml, png };
}
export async function recoverToFeedIfNeeded(
  ops: ScreenOps,
  expectedFeedUrl: string,
  status: (text: string) => void,
): Promise<{ xml: LiteXmlNode | null; png: Buffer; reopened: boolean }> {
  let { xml, png } = await ops.capture();
  let reopened = false;
  if (!xml) {
    await ops.swipe(115, 920, 115, 720, 300, 900);
    ({ xml, png } = await ops.capture());
  }
  const hasFeedChrome = (doc: LiteXmlNode | null) =>
    extractPostCards(doc).length > 0 ||
    extractActionBars(doc).length > 0 ||
    findGroupSortButtonNode(doc) !== null ||
    findJoinGroupButtonNode(doc) !== null;
  const sheetOpen = await isBottomSheetOpen(png),
    inReelOrDark = !sheetOpen && !hasFeedChrome(xml) && (await isDarkScreenOrReelMode(png)),
    unexpectedInput = flattenLiteNodes(xml).some(
      (n) => n.focused && n.clickable && n.longClickable && n.bounds.w >= 400 && n.bounds.y1 <= 200,
    );
  if (inReelOrDark || sheetOpen || unexpectedInput) {
    status(inReelOrDark ? '检测到视频/暗色视图，正在返回帖子流…' : '正在关闭弹窗层…');
    await ops.back(1300);
    ({ xml, png } = await ops.capture());
    const afterSheetOpen = await isBottomSheetOpen(png),
      afterInReelOrDark =
        !afterSheetOpen && !hasFeedChrome(xml) && (await isDarkScreenOrReelMode(png));
    if (afterInReelOrDark || !xml || xml.packageName !== 'com.facebook.lite') {
      status('正在重新回到目标小组帖子流…');
      await ops.tap(36, 70, 800).catch(() => null);
      await ops.open(expectedFeedUrl, 2200);
      reopened = true;
      ({ xml, png } = await ops.capture());
    }
  }
  return { xml, png, reopened };
}
export async function enterAndVerifyGroup(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  group: BumperTarget,
  searchMode: BumperSettings['searchMode'],
  _signal: AbortSignal,
  status: (text: string) => void,
): Promise<BumperTarget> {
  runInstByCtx.set(ctx, inst);
  let currentGroup = group;
  const targetUrl = buildGroupUrl(currentGroup.id, searchMode);
  status(`正在进入目标小组 · ${currentGroup.name}`);
  let { xml: groupXml, png: groupPng } = await navigateInFbLite(
    ops,
    { kind: 'group', groupId: currentGroup.id, groupName: currentGroup.name },
    { fallbackUrl: targetUrl, waitMs: 2400 },
  );
  await assertBumperScreenHealthy(ctx, ops, inst, groupXml, groupPng);
  if (detectHomeTabBar(groupXml) !== null) {
    devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_TARGET_UNAVAILABLE', {
      data: { instanceId: inst.id, kind: 'group', targetId: currentGroup.id },
    });
    throw new Error(`小组不可访问或已跳转回首页 (${currentGroup.id})`);
  }
  const joinBtn = searchMode !== 'random_browse' ? findJoinGroupButtonNode(groupXml) : null;
  if (joinBtn && (await isLikeButtonBlue(groupPng, joinBtn.bounds))) {
    status(`检测到尚未加入该小组，正在自动加入 · ${currentGroup.name}`);
    await ops.tap(joinBtn.bounds.cx, joinBtn.bounds.cy, 2400);
    const { xml: afterJoinXml, png: afterJoinPng } = await ops.capture();
    groupXml = afterJoinXml;
    groupPng = afterJoinPng;
    const questionInput = findTextInputNode(afterJoinXml);
    const hasQuestionInput = Boolean(questionInput && questionInput.bounds.y2 <= 1350);
    const joinSheetOpen = await isBottomSheetOpen(afterJoinPng);
    let hasJoinPrompt = hasQuestionInput || joinSheetOpen;
    if (
      !hasJoinPrompt &&
      extractPostCards(afterJoinXml).length === 0 &&
      !findGroupSortButtonNode(afterJoinXml)
    ) {
      const promptText = await ops
        .ocr(afterJoinPng, makeCanonicalRect(0, 60, 900, 1450))
        .catch(() => '');
      hasJoinPrompt =
        /answer\s*questions|membership\s*questions|group\s*rules|pending\s*questions|回答问题|入群问题|小组规则/i.test(
          promptText,
        );
    }
    if (hasJoinPrompt) {
      await ops.back(1200);
      await ops.open(targetUrl, 1800);
      ({ xml: groupXml, png: groupPng } = await ops.capture());
    } else if (detectHomeTabBar(groupXml) !== null) {
      await ops.open(targetUrl, 1800);
      ({ xml: groupXml, png: groupPng } = await ops.capture());
    }
  }
  if (detectHomeTabBar(groupXml) !== null) {
    devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_TARGET_UNAVAILABLE', {
      data: { instanceId: inst.id, kind: 'group', targetId: currentGroup.id },
    });
    throw new Error(`小组不可访问或已跳转回首页 (${currentGroup.id})`);
  }
  const closeCarouselBtn = findRelatedGroupsCloseButtonNode(groupXml);
  if (closeCarouselBtn) await ops.tap(closeCarouselBtn.bounds.cx, closeCarouselBtn.bounds.cy, 1000);
  if (!currentGroup.avatarUrl) {
    const captured = await cropToDataUrl(groupPng, makeCanonicalRect(225, 68, 675, 358), 96);
    if (captured) {
      await Promise.resolve(
        ctx.targetAvatarUpdater.applyResolvedTargetMetadata('groups', currentGroup.id, {
          avatarUrl: captured,
        }),
      ).catch(() => null);
      currentGroup = { ...currentGroup, avatarUrl: captured };
    }
  }
  return currentGroup;
}
const NEW_POSTS_SORT_RE = /新帖子|最新帖子|新貼文|最新貼文|newposts|mostrecent|recentposts/i;
const MOST_RELEVANT_SORT_RE = /最相关|最相關|mostrelevant/i;
export function extractGroupSortSheetRows(sheetXml: LiteXmlNode | null): LiteXmlNode[] {
  if (!sheetXml) return [];
  const all = flattenLiteNodes(sheetXml);
  const feedDescendants = new Set<LiteXmlNode>();
  for (const n of all) {
    if (
      n.className.includes('RecyclerView') &&
      n.scrollable &&
      n.bounds.w >= 840 &&
      n.bounds.h >= 980 &&
      n.bounds.y1 <= 260
    ) {
      for (const ch of n.children) {
        for (const d of flattenLiteNodes(ch)) feedDescendants.add(d);
      }
    }
  }
  const cands = all.filter(
    (n) =>
      n.clickable &&
      n.bounds.x1 <= 60 &&
      n.bounds.x2 >= 800 &&
      n.bounds.y1 >= 1050 &&
      n.bounds.y2 <= 1560 &&
      n.bounds.h >= 45 &&
      n.bounds.h <= 165,
  );
  const outsideFeed = cands.filter((n) => !feedDescendants.has(n));
  const preferred = outsideFeed.length > 0 ? outsideFeed : cands;
  const prefSet = new Set(preferred);
  // Drop outer sheet wrappers that contain a narrower clickable option row inside them.
  const leafRows = preferred.filter(
    (n) => !flattenLiteNodes(n).some((d) => d !== n && prefSet.has(d)),
  );
  return (leafRows.length > 0 ? leafRows : preferred).sort((a, b) => b.bounds.y1 - a.bounds.y1);
}
export async function switchGroupSortToNewest(ops: ScreenOps): Promise<boolean> {
  let { xml, png } = await ops.capture();
  const closeCarouselBtn = findRelatedGroupsCloseButtonNode(xml);
  if (closeCarouselBtn) {
    await ops.tap(closeCarouselBtn.bounds.cx, closeCarouselBtn.bounds.cy, 1000);
    ({ xml, png } = await ops.capture());
  }
  let sortBtn = findGroupSortButtonNode(xml);
  for (let s = 0; s < 2 && !sortBtn && extractPostCards(xml).length === 0; s++) {
    await ops.swipe(115, 1180, 115, 680, 420, 1100);
    ({ xml, png } = await ops.capture());
    sortBtn = findGroupSortButtonNode(xml);
  }
  if (!sortBtn) {
    devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_SORT_SWITCH_UNCONFIRMED', {
      reason: 'sort_button_not_found',
    });
    return false;
  }
  const readSortLabel = async (framePng: Buffer, btn: LiteXmlNode): Promise<string> =>
    (
      await ops.ocr(
        framePng,
        makeCanonicalRect(
          8,
          Math.max(0, btn.bounds.y1 - 12),
          460,
          Math.min(1600, btn.bounds.y2 + 12),
        ),
      )
    ).trim();
  const isNewPostsLabel = (label: string): boolean =>
    NEW_POSTS_SORT_RE.test(label.replace(/\s+/g, ''));
  let sortLabel = await readSortLabel(png, sortBtn);
  if (isNewPostsLabel(sortLabel)) return true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const activeBtn = attempt === 0 ? sortBtn : (findGroupSortButtonNode(xml) ?? sortBtn);
    await ops.tap(activeBtn.bounds.cx, activeBtn.bounds.cy, 1500);
    const { xml: sheetXml, png: sheetPng } = await ops.capture();
    const sheetOpen = await isBottomSheetOpen(sheetPng);
    const rows = extractGroupSortSheetRows(sheetXml);
    let matchedY: number | null = null;
    let sawMostRelevant = false;
    for (const row of rows) {
      const rowText = (await ops.ocr(sheetPng, row.bounds)).replace(/\s+/g, '');
      if (MOST_RELEVANT_SORT_RE.test(rowText)) {
        sawMostRelevant = true;
        continue;
      }
      if (NEW_POSTS_SORT_RE.test(rowText)) {
        matchedY = row.bounds.cy;
        break;
      }
    }
    const hasSortOptions = matchedY !== null || sawMostRelevant;
    const targetY = matchedY ?? (sheetOpen ? 1458 : null);
    if (targetY !== null) {
      await ops.tap(450, targetY, 2400);
      const { xml: afterXml, png: afterPng } = await ops.capture();
      xml = afterXml;
      const afterSortBtn = findGroupSortButtonNode(afterXml) ?? activeBtn;
      sortLabel = await readSortLabel(afterPng, afterSortBtn);
      if (isNewPostsLabel(sortLabel)) return true;
      continue;
    }
    const hasFeedChrome =
      extractPostCards(sheetXml).length > 0 ||
      extractActionBars(sheetXml).length > 0 ||
      findGroupSortButtonNode(sheetXml) !== null;
    if (hasSortOptions || !hasFeedChrome) {
      await ops.back(700);
      ({ xml } = await ops.capture());
    } else if (attempt === 0) {
      await ops.wait(500);
      xml = await ops.xml();
    } else {
      break;
    }
  }
  devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_SORT_SWITCH_UNCONFIRMED', {
    data: { sortLabel },
  });
  return false;
}
export async function openPageGroupFeed(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  group: BumperTarget,
  page: BumperTarget,
  signal: AbortSignal,
  status: (text: string) => void,
): Promise<BumperTarget> {
  status(`正在打开专页小组贴 · ${group.name} · ${page.name}`);
  const { xml: feedXml } = await openBumperFeedScreen(
    ctx,
    ops,
    inst,
    `https://www.facebook.com/groups/${encodeURIComponent(group.id)}/user/${encodeURIComponent(page.id)}/`,
    2200,
    signal,
  );
  if (extractPostCards(feedXml).length === 0) {
    if (extractActionBars(feedXml).length > 0) {
      await ops.swipe(450, 360, 450, 1260, 450, 1200);
      if (extractPostCards(await ops.xml()).length === 0)
        await ops.swipe(115, 1180, 115, 760, 450, 1100);
    } else await ops.swipe(115, 1180, 115, 760, 450, 1200);
  }
  return page;
}
export async function enterAndVerifyPage(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  page: BumperTarget,
  _signal: AbortSignal,
  status: (text: string) => void,
): Promise<BumperTarget> {
  runInstByCtx.set(ctx, inst);
  status(`正在进入目标专页 · ${page.name}`);
  let { xml: pageXml, png: pagePng } = await navigateInFbLite(
    ops,
    { kind: 'page', pageId: page.id, pageName: page.name },
    { fallbackUrl: `https://www.facebook.com/${encodeURIComponent(page.id)}`, waitMs: 2400 },
  );
  await assertBumperScreenHealthy(ctx, ops, inst, pageXml, pagePng);
  if (detectHomeTabBar(pageXml) !== null) {
    devDiag.emit('WARN', 'TASK_RUNNER', 'BLUESTACKS_BUMPER_TARGET_UNAVAILABLE', {
      data: { instanceId: inst.id, kind: 'page', targetId: page.id },
    });
    throw new Error(`专页不可访问或已跳转回首页 (${page.id})`);
  }
  const closeCarouselBtn = findRelatedGroupsCloseButtonNode(pageXml);
  if (closeCarouselBtn) {
    await ops.tap(closeCarouselBtn.bounds.cx, closeCarouselBtn.bounds.cy, 900);
    pageXml = await ops.xml();
  }
  for (
    let pullStep = 0;
    pullStep < 3 && hasPageTopBar(pageXml) && !hasPageHeroHeader(pageXml);
    pullStep++
  ) {
    await ops.swipe(450, 300, 450, 1400, 320, 1050);
    pageXml = await ops.xml();
  }
  if (extractPostCards(pageXml).length === 0) await ops.swipe(115, 1280, 115, 360, 650, 1350);
  return page;
}
export async function matchPageTimelinePost(
  ctx: BluestacksBumperContext,
  png: Buffer,
  card: LitePostCard,
  page: BumperTarget,
  actingAccountName: string,
): Promise<{ target: BumperTarget; authorName: string } | null> {
  const cleanPageName = page.name.replace(/\s*\|.*$/, '').trim() || page.name.trim(),
    ocrName = await ctx.ocr.recognizeBounds(png, card.header.authorNameBounds),
    ocrAuthorOnly = ocrName.replace(/关注|關注|follow/gi, '').trim(),
    ocrReadable = extractOcrReadableText(ocrAuthorOnly),
    nameSim = Math.max(
      nameSimilarity(ocrAuthorOnly, cleanPageName),
      nameSimilarity(ocrAuthorOnly, page.name),
      nameSimilarity(ocrAuthorOnly, page.id),
    ),
    avatarSim = isLocalAvatar(page.avatarUrl)
      ? await compareAvatarToRegion(png, card.header.avatarBounds, page.avatarUrl)
      : 0,
    cleanActing = actingAccountName.trim();
  if (
    cleanActing.length >= 2 &&
    ocrReadable.length >= 3 &&
    nameSimilarity(ocrAuthorOnly, cleanActing) >= 0.78 &&
    nameSim < 0.45 &&
    avatarSim < 0.85
  )
    return null;
  const candReadable = extractOcrReadableText(cleanPageName),
    candPureOcrScript =
      !isPlaceholderTargetName(page.name, page.id) &&
      candReadable.length >= 3 &&
      !hasUnsupportedOcrScript(cleanPageName);
  if (candPureOcrScript && ocrReadable.length >= 5 && nameSim < 0.2 && avatarSim < 0.85)
    return null;
  if (
    !isPlaceholderTargetName(page.name, page.id) &&
    candReadable.length === 0 &&
    ocrReadable.length >= 5 &&
    avatarSim < 0.85
  )
    return null;
  if (avatarSim > 0 && avatarSim < 0.65 && nameSim < 0.45) return null;
  return { target: page, authorName: ocrAuthorOnly || cleanPageName || page.name };
}
export function isCleanOcrAuthorText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !/[a-z]{3,}|[\u4e00-\u9fa5]{2,}/i.test(trimmed)) return false;
  const nonSpace = trimmed.replace(/\s+/g, '');
  if (!nonSpace) return false;
  if (/[A-Za-z0-9].*[^A-Za-z0-9\s.'&|,\-()（）\u4e00-\u9fa5].*[A-Za-z0-9]/.test(trimmed))
    return false;
  if (/[()[\]{}•€§¥£°±×÷ß]/.test(trimmed) && !/\([A-Za-z\u4e00-\u9fa5]{2,}\)$/.test(trimmed))
    return false;
  if (/[\u4e00-\u9fa5]/.test(trimmed) && !/[\u4e00-\u9fa5]{2,}/.test(trimmed)) return false;
  const readableChars = nonSpace.match(/[A-Za-z\u4e00-\u9fa5]/g)?.length ?? 0;
  return readableChars / nonSpace.length >= 0.65;
}
export async function matchPostTarget(
  ctx: BluestacksBumperContext,
  png: Buffer,
  card: LitePostCard,
  candidates: readonly BumperTarget[],
  isDedicatedMemberFeed: boolean,
): Promise<{ target: BumperTarget; authorName: string } | null> {
  if (isDedicatedMemberFeed) {
    const only = candidates[0];
    if (!only) return null;
    if (only.avatarUrl) {
      const sim = await compareAvatarToRegion(png, card.header.avatarBounds, only.avatarUrl);
      if (sim > 0 && sim < 0.72) return null;
    }
    return { target: only, authorName: only.name };
  }
  const ocrName = await ctx.ocr.recognizeBounds(png, card.header.authorNameBounds),
    ocrAuthorOnly = ocrName.replace(/关注|關注|follow/gi, '').trim(),
    ocrReadable = extractOcrReadableText(ocrAuthorOnly),
    ocrHasReadableText = ocrReadable.length >= 3,
    ocrIsClean = isCleanOcrAuthorText(ocrAuthorOnly);
  let best: { target: BumperTarget; score: number } | null = null;
  for (const candidate of candidates) {
    const candReadable = extractOcrReadableText(candidate.name),
      candHasUnsupported = hasUnsupportedOcrScript(candidate.name),
      candPureOcrScript = candReadable.length >= 3 && !candHasUnsupported,
      nameSim = Math.max(
        nameSimilarity(ocrAuthorOnly, candidate.name),
        nameSimilarity(ocrAuthorOnly, candidate.id),
      ),
      avatarSim = candidate.avatarUrl
        ? await compareAvatarToRegion(png, card.header.avatarBounds, candidate.avatarUrl)
        : 0;
    if (candPureOcrScript && ocrReadable.length >= 4 && nameSim < 0.25 && avatarSim < 0.92)
      continue;
    if (candReadable.length === 0 && ocrIsClean && ocrReadable.length >= 5 && avatarSim < 0.92)
      continue;
    let bestBilingualSim = 0;
    if (candHasUnsupported && candReadable.length >= 10 && ocrReadable.length >= 8) {
      const candSegments = candidate.name
        .split(/[-|｜]+/)
        .map((s) => s.trim())
        .filter((s) => !hasUnsupportedOcrScript(s) && extractOcrReadableText(s).length >= 10);
      const ocrParts = [
        ocrAuthorOnly,
        ...ocrAuthorOnly
          .split(/[-|｜]+/)
          .map((s) => s.trim())
          .filter((s) => extractOcrReadableText(s).length >= 8),
      ];
      for (const seg of candSegments) {
        const segReadable = extractOcrReadableText(seg);
        for (const part of ocrParts) {
          bestBilingualSim = Math.max(bestBilingualSim, nameSimilarity(part, seg));
        }
        if (ocrReadable.length > segReadable.length && segReadable.length >= 12) {
          bestBilingualSim = Math.max(
            bestBilingualSim,
            nameSimilarity(ocrReadable.slice(-segReadable.length), segReadable),
          );
        }
      }
    }
    const matchedByName = candPureOcrScript && ocrHasReadableText && nameSim >= 0.52,
      matchedByBilingualName =
        candHasUnsupported &&
        candReadable.length >= 10 &&
        ocrReadable.length >= 8 &&
        bestBilingualSim >= 0.78 &&
        (!candidate.avatarUrl || avatarSim >= 0.72),
      matchedByAvatar = Boolean(candidate.avatarUrl) && avatarSim >= 0.86,
      score = Math.max(
        matchedByName ? nameSim : 0,
        matchedByBilingualName ? bestBilingualSim : 0,
        matchedByAvatar ? avatarSim : 0,
      );
    if (
      (matchedByName || matchedByBilingualName || matchedByAvatar) &&
      (!best || score > best.score)
    )
      best = { target: candidate, score };
  }
  return best ? { target: best.target, authorName: ocrName || best.target.name } : null;
}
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
  ) => {
    const ctx = this.context();
    callbacks.status('正在校验蓝蝶账号与连接…');
    const inst = await ctx.devices.ensureReadyAndLoggedIn(instanceId, signal),
      ops = createScreenOps(ctx.devices, ctx.ocr, inst, signal),
      accountId = resolveEffectiveBsAccountId(inst);
    ops.guard();
    let bumped = 0,
      attempted = 0;
    const localComments = [...commentPool];
    for (const post of posts) {
      ops.guard();
      if (!isDirectFacebookPostUrl(post.postUrl)) continue;
      const sourceMode = inferBumperSourceMode({ groupId: post.groupId, postUrl: post.postUrl }),
        rawPostKey = post.postId.trim(),
        normalizedPostId = /^\d+$/.test(rawPostKey)
          ? rawPostKey
          : sha256NumericId(rawPostKey || post.postUrl.trim()),
        q = await ctx.repo.eligibility(
          accountId,
          instanceId,
          normalizedPostId,
          Date.now(),
          sourceMode,
        );
      if (q.today >= settings.dailyMaxLikesPerAccount) {
        callbacks.status(`今日顶贴已达上限 (${q.today}/${settings.dailyMaxLikesPerAccount})`);
        break;
      }
      if (!q.allowed) {
        if (q.riskLimitReason) return (callbacks.status(q.riskLimitReason), { bumped, attempted });
        continue;
      }
      attempted++;
      callbacks.status(`云表直达顶贴 · ${post.pageName || post.groupName || post.postId}`);
      try {
        let { xml, png } = await openBumperFeedScreen(ctx, ops, inst, post.postUrl, 2600, signal);
        if (detectHomeTabBar(xml)) continue;
        const screenText = await ops
          .ocr(png, makeCanonicalRect(40, 180, 860, 1180))
          .catch(() => '');
        if (
          /此内容目前无法查看|无法查看此内容|contentisn'?tavailable|内容不可用|贴文已删除|linkmaybebroken/i.test(
            screenText,
          )
        )
          continue;
        let bar = extractActionBars(xml)[0] ?? null;
        if (!bar) {
          await ops.swipe(115, 1180, 115, 520, 520, 1400);
          ({ xml, png } = await ops.capture());
          if (detectHomeTabBar(xml)) continue;
          bar = extractActionBars(xml)[0] ?? null;
        }
        if (!bar) {
          await ops.captureFailureEvidence?.(
            'bumper-direct-no-bar',
            `直达顶贴未找到操作栏: ${post.postId}`,
            { xml, png, ocrText: screenText },
          );
          continue;
        }
        const wantLike =
          !(await isReactionButtonActive(png, bar.likeBounds)) &&
          Math.random() * 100 < settings.likeProbability;
        let chosenCommentIdx = -1,
          chosenText: string | null = null;
        if (localComments.length > 0 && Math.random() * 100 < settings.commentProbability) {
          chosenCommentIdx = Math.floor(Math.random() * localComments.length);
          chosenText = localComments[chosenCommentIdx] ?? null;
        }
        if (!wantLike && !chosenText) continue;
        const { didLike, didComment, commentSkippedReason } = await executeBarActions(
          ops,
          bar,
          settings,
          wantLike,
          chosenText,
        );
        if (chosenText && !didComment)
          emitBumperCommentSkipped(commentSkippedReason, {
            instanceId,
            groupId: post.groupId,
            pageId: post.pageId,
            postId: normalizedPostId,
          });
        if (didLike || didComment) {
          await ctx.repo.recordBump({
            id: randomUUID(),
            profileId: instanceId,
            accountId,
            groupId: post.groupId || '-',
            groupName: post.groupName || '云表直达',
            pageId: post.pageId || '-',
            pageName: post.pageName || '云表帖子',
            postId: normalizedPostId,
            postUrl: post.postUrl,
            liked: didLike,
            commentText: didComment,
            bumpedAt: Date.now(),
            sourceMode,
          });
          if (didComment && settings.consumeCommentOnUse && chosenCommentIdx >= 0)
            localComments.splice(chosenCommentIdx, 1);
          bumped++;
          await callbacks.onPostDone?.({
            postId: post.postId,
            liked: didLike,
            commented: Boolean(didComment),
            commentText: didComment,
          });
        }
        await ops.wait(1500 + Math.floor(Math.random() * 1500));
      } catch (err) {
        if (isFatalDeviceOrStopError(err, signal)) throw err;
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
