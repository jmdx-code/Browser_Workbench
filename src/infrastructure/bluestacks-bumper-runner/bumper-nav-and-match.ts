import {
  extractOcrReadableText,
  hasUnsupportedOcrScript,
  nameSimilarity,
  type BluestacksInstance,
} from '../../shared/bluestacks.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import {
  isLocalAvatar,
  isPlaceholderTargetName,
  type BumperSettings,
  type BumperTarget,
} from '../../shared/group-bumper.js';
import {
  buildFbLitePageUrl,
  navigateInFbLite,
  type ScreenOps,
} from '../bluestacks-device-manager.js';
import {
  compareAvatarToRegion,
  cropToDataUrl,
  detectHomeTabBar,
  extractActionBars,
  extractPostCards,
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
  makeCanonicalRect,
  type LitePostActionBar,
  type LitePostCard,
  type LiteXmlNode,
} from '../bluestacks-vision.js';
import { AccountCircuitBreakError, type BluestacksBumperContext } from './bumper-bar-actions.js';

export function buildGroupUrl(groupId: string, searchMode: BumperSettings['searchMode']): string {
  const base = `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/`;
  return searchMode === 'time_sort' ? `${base}?sorting_setting=CHRONOLOGICAL` : base;
}

export async function assertBumperScreenHealthy(
  ctx: BluestacksBumperContext,
  ops: ScreenOps,
  inst: BluestacksInstance,
  xml: LiteXmlNode | null,
  png: Buffer,
): Promise<void> {
  const detail =
    typeof ops.abnormalDetail === 'function'
      ? await ops.abnormalDetail(xml, png)
      : await ops
          .abnormal(xml, png)
          .then((state) => (state ? { state, reason: '', ocrText: '', png } : null));
  if (!detail) return;
  const reason =
    detail.reason ||
    (detail.state === 'logged-out'
      ? 'FB Lite 未登录账号'
      : detail.state === 'verification'
        ? '账号需安全验证 (Checkpoint)'
        : '账号已受限或被停用');
  if (typeof ctx.devices.reportAbnormalAccountState === 'function') {
    await ctx.devices
      .reportAbnormalAccountState(inst.id, detail.state, reason, {
        xml,
        png: detail.png ?? png,
        ocrText: detail.ocrText,
        stage: 'bumper-abnormal',
      })
      .catch(() => null);
  } else {
    await Promise.resolve(
      ctx.repo.saveInspectionResult({
        id: inst.id,
        fbLiteInstalled: true,
        accountState: detail.state,
        fbWidth: inst.fbWidth,
        fbHeight: inst.fbHeight,
      }),
    ).catch(() => null);
  }
  throw new AccountCircuitBreakError(reason);
}

export const runInstByCtx = new WeakMap<BluestacksBumperContext, BluestacksInstance>();

export async function openBumperFeedScreen(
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

const NEW_POSTS_SORT_RE =
  /新帖[子芊]|最新帖[子芊]|新貼文|最新貼文|newposts|mostrecent|recentposts/i;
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
  for (
    let s = 0;
    s < 2 && !sortBtn && (extractPostCards(xml)[0]?.header.bounds.y1 ?? 1600) >= 600;
    s++
  ) {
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
  const readSortLabel = async (framePng: Buffer, btn: LiteXmlNode): Promise<string> => {
    const focused = (
      await ops.ocr(
        framePng,
        makeCanonicalRect(
          10,
          Math.max(0, btn.bounds.y1 - 8),
          260,
          Math.min(1600, btn.bounds.y2 + 8),
        ),
      )
    ).trim();
    if (focused) return focused;
    return (
      await ops.ocr(
        framePng,
        makeCanonicalRect(
          0,
          Math.max(0, btn.bounds.y1 - 45),
          600,
          Math.min(1600, btn.bounds.y2 + 40),
        ),
      )
    ).trim();
  };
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
    { fallbackUrl: buildFbLitePageUrl(page.id), waitMs: 2400 },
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

export function shuffleItems<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    if (tmp !== undefined && arr[j] !== undefined) {
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  }
  return arr;
}

export function buildPlaceholderTarget(id: string, name: string): BumperTarget {
  return {
    id,
    name: name || id,
    avatarUrl: null,
    folderId: null,
    sortOrder: 0,
    totalBumpedCount: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

export function decodeGroupIdFromUrl(postUrl: string): string {
  const raw = postUrl ? (/\/groups\/([^/?#]+)\//i.exec(postUrl)?.[1]?.trim() ?? '') : '';
  if (!raw) return '';
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw;
  }
}

export function extractPostMatchTokens(rawPostId: string, rawUrl: string): Set<string> {
  const tokens = new Set<string>();
  const add = (val: string | null | undefined) => {
    const clean = val?.trim().toLowerCase() ?? '';
    if (clean) tokens.add(clean);
  };
  add(rawPostId);
  const trimmedUrl = rawUrl.trim();
  if (!trimmedUrl) return tokens;
  try {
    const u = new URL(trimmedUrl);
    const storyFbid = u.searchParams.get('story_fbid');
    const fbid = u.searchParams.get('fbid');
    const vParam = u.searchParams.get('v');
    add(storyFbid);
    add(fbid);
    add(vParam);
    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    if (cleanPath && cleanPath !== '/') {
      add(
        `${u.origin.toLowerCase()}${cleanPath}${storyFbid ? `?story_fbid=${storyFbid.toLowerCase()}` : ''}`,
      );
    }
    add(/\/groups\/[^/]+\/(?:posts|permalink)\/([^/?#]+)/i.exec(u.pathname)?.[1]);
    add(/^\/(?:[^/]+\/)?(?:posts|permalink)\/([^/?#]+)/i.exec(u.pathname)?.[1]);
    add(/^\/reel\/(\d+)/i.exec(u.pathname)?.[1]);
    add(/^\/(?:[^/]+\/)?videos\/(?:[^/]+\/)?(\d+)/i.exec(u.pathname)?.[1]);
    add(/^\/share\/(?:p|r|v)\/([^/?#]+)/i.exec(u.pathname)?.[1]);
    add(/pcb\.(\d+)/i.exec(u.href)?.[1]);
  } catch {
    add(trimmedUrl);
  }
  return tokens;
}

export async function scrollCardToActionBar(
  ops: ScreenOps,
  card: LitePostCard,
  xml: LiteXmlNode | null,
  png: Buffer,
  expectedFeedUrl: string,
  status: (text: string) => void,
  isTimeSortGroup: boolean,
): Promise<{
  bar: LitePostActionBar | null;
  xml: LiteXmlNode | null;
  png: Buffer;
  headerBottomY: number;
  headerOnScreen: boolean;
  reopenedAndSorted: boolean;
}> {
  if (card.actionBar) {
    return {
      bar: card.actionBar,
      xml,
      png,
      headerBottomY: card.header.bounds.y2,
      headerOnScreen: true,
      reopenedAndSorted: false,
    };
  }
  let currentHeaderY = card.header.bounds.y1,
    prevStepBars = extractActionBars(xml),
    headerBottomY = card.header.bounds.y2,
    headerOnScreen = true;
  for (let alignStep = 0; alignStep < 5; alignStep++) {
    await ops.swipe(115, 1120, 115, 420, 900, 1350);
    const {
      xml: nextXml,
      png: nextPng,
      reopened,
    } = await recoverToFeedIfNeeded(ops, expectedFeedUrl, status);
    if (reopened) {
      if (isTimeSortGroup) await switchGroupSortToNewest(ops);
      return {
        bar: null,
        xml: nextXml,
        png: nextPng,
        headerBottomY: 106,
        headerOnScreen: false,
        reopenedAndSorted: true,
      };
    }
    const nextCards = extractPostCards(nextXml),
      nextBars = extractActionBars(nextXml),
      hadBarAboveBefore = prevStepBars.some((b) => b.y1 < currentHeaderY),
      cand = nextCards.find(
        (nc) =>
          nc.header.bounds.y1 <= currentHeaderY - 180 &&
          nc.header.bounds.y1 >= currentHeaderY - 920,
      ),
      topBar = nextBars[0],
      hasBarAbove = Boolean(
        cand && topBar && topBar.y1 >= 115 && topBar.y1 < cand.header.bounds.y1,
      );
    if (cand && (hadBarAboveBefore || currentHeaderY >= 960 || !hasBarAbove)) {
      currentHeaderY = cand.header.bounds.y1;
      prevStepBars = nextBars;
      headerBottomY = cand.header.bounds.y2;
      headerOnScreen = true;
      if (cand.actionBar) {
        return {
          bar: cand.actionBar,
          xml: nextXml,
          png: nextPng,
          headerBottomY,
          headerOnScreen,
          reopenedAndSorted: false,
        };
      }
      continue;
    }
    prevStepBars = nextBars;
    if (currentHeaderY >= 960) {
      currentHeaderY -= 680;
      continue;
    }
    headerBottomY = 106;
    headerOnScreen = false;
    if (topBar && topBar.y1 >= 115 && topBar.y1 < (nextCards[0]?.header.bounds.y1 ?? 1600)) {
      return {
        bar: topBar,
        xml: nextXml,
        png: nextPng,
        headerBottomY,
        headerOnScreen,
        reopenedAndSorted: false,
      };
    }
    currentHeaderY = -100;
  }
  return {
    bar: null,
    xml,
    png,
    headerBottomY,
    headerOnScreen,
    reopenedAndSorted: false,
  };
}
