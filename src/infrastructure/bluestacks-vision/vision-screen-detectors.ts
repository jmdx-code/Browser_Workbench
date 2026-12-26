import type { BumperReactionType } from '../../shared/group-bumper.js';
import {
  CANONICAL_HEIGHT,
  CANONICAL_WIDTH,
  flattenLiteNodes,
  isVideoWrapperContainer,
  makeCanonicalRect,
  type LiteXmlNode,
  type RectBounds,
} from './vision-xml.js';
export interface LitePostHeader {
  bounds: RectBounds;
  avatarBounds: RectBounds;
  authorNameBounds: RectBounds;
  timestampBounds: RectBounds;
  moreMenuBounds: RectBounds | null;
}
export interface LitePostActionBar {
  y1: number;
  y2: number;
  likeBounds: RectBounds;
  commentBounds: RectBounds;
  shareBounds: RectBounds;
}
export interface LitePostCard {
  header: LitePostHeader;
  actionBar: LitePostActionBar | null;
  cardBounds: RectBounds;
}
export interface LiteInlineVideoControls {
  videoBounds: RectBounds | null;
  soundBounds: RectBounds | null;
  ended: boolean;
}
export const isLiteTextInputClass = (c: string): boolean =>
  c.includes('TextInputView') || c.includes('MultiAutoCompleteTextView') || c.includes('EditText');
export const findAllTextInputNodes = (root: LiteXmlNode | null): LiteXmlNode[] =>
  flattenLiteNodes(root)
    .filter(
      (n) =>
        isLiteTextInputClass(n.className) ||
        (n.focused && n.clickable && n.longClickable && n.bounds.w >= 400 && n.bounds.h <= 140),
    )
    .sort((a, b) => a.bounds.y1 - b.bounds.y1);
export const findTextInputNode = (root: LiteXmlNode | null): LiteXmlNode | null =>
  findAllTextInputNodes(root)[0] ?? null;
export interface DetectedHomeTabBar {
  identityHint: 'personal' | 'page';
  collapsed: boolean;
  tabs: RectBounds[];
}
export function detectHomeTabBar(root: LiteXmlNode | null): DetectedHomeTabBar | null {
  if (!root) return null;
  const all = flattenLiteNodes(root),
    groupByRow = (nodes: LiteXmlNode[]) => {
      const rows: LiteXmlNode[][] = [];
      for (const n of nodes) {
        const match = rows.find(
          (r) =>
            r[0] &&
            Math.abs(r[0].bounds.y1 - n.bounds.y1) <= 16 &&
            Math.abs(r[0].bounds.h - n.bounds.h) <= 16,
        );
        if (match) {
          if (!match.some((x) => Math.abs(x.bounds.x1 - n.bounds.x1) < 35)) match.push(n);
        } else rows.push([n]);
      }
      return rows;
    };
  const specs = [
    { hint: 'personal' as const, y2Max: 295, wMin: 115, wMax: 195, ok: (n: number) => n >= 5 },
    { hint: 'page' as const, y2Max: 295, wMin: 196, wMax: 265, ok: (n: number) => n === 4 },
  ];
  for (const s of specs) {
    const cands = all.filter(
      (n) =>
        n.clickable &&
        n.bounds.y1 >= 20 &&
        n.bounds.y2 <= s.y2Max &&
        n.bounds.w >= s.wMin &&
        n.bounds.w <= s.wMax &&
        n.bounds.h >= 40 &&
        n.bounds.h <= 135,
    );
    for (const row of groupByRow(cands)) {
      if (!s.ok(row.length)) continue;
      const sorted = [...row].sort((a, b) => a.bounds.x1 - b.bounds.x1);
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      if (!first || !last || last.bounds.x2 - first.bounds.x1 < 660) continue;
      return {
        identityHint: s.hint,
        collapsed: first.bounds.y1 < 75,
        tabs: sorted.map((n) => n.bounds),
      };
    }
  }
  return null;
}
export function isHomeFeedScreenText(rawOcrText: string): boolean {
  const compact = rawOcrText.replace(/\s+/g, '').toLowerCase();
  if (!compact) return false;
  return /what'?sonyourmind|分享新鲜事|分享新鮮事|在想些什么|在想什么|在想些什麼|在想什麼|createstory|创建快拍|建立限時動態|建立限时动态/i.test(
    compact,
  );
}
export function isPostAuthDismissibleScreenText(rawOcrText: string): boolean {
  const compact = rawOcrText.replace(/\s+/g, '').toLowerCase();
  if (!compact) return false;
  return /信任此设备|信任这台设备|记住此设备|始终确认这是|trustthisdevice|alwaysconfirm|savebrowser|recognizethisdevice|保存登录信息|储存登录信息|儲存登入資訊|savelogininfo|saveyourlogininfo|已确认你的身份|已验证你的身份|weconfirmedyouridentity/i.test(
    compact,
  );
}
export function isPostLoginOnboardingScreenText(rawOcrText: string): boolean {
  const compact = rawOcrText.replace(/\s+/g, '').toLowerCase();
  if (!compact) return false;
  return /添加邮箱|是否要为你的账户添加邮箱|添加电子邮件|addan?email|addyouremail|添加手机号|添加手机号码|是否要为你的账户添加手机|addamobilenumber|addaphonenumber|addyourphonenumber|添加好友.*可能认识|addfriends.*peopleyoumayknow|allow.*notifications|允许.*通知|开启通知|turnonnotifications|contactuploading|上传联系人|开启联系人|同步联系人|turnoncontact|addaprofilepicture|添加头像|上传头像|findyourfriends|查找好友|开启定位|locationservices/i.test(
    compact,
  );
}
const RESTRICTED_SCREEN_RE =
  /accountdisabled|youraccount(?:is|hasbeen)disabled|wedisabledyouraccount|suspendedyouraccount|we'vesuspendedyouraccount|wehavedisabled|账号已停用|账户已停用|帐户已停用|帳號已停用|帳戶已停用|已停用你的账户|已停用你的帳戶|已封禁|永久封禁|账户被封|帳號被封|账号受限|账户受限|帐户受限|帳號受限|帳戶受限|账号已被限制|账户已被限制|帳號已被限制|功能受限|已暂停你的账户|我们已暂停你的账户|你的账户已暂停|已暫停你的帳號|違反.{0,6}社群守則|违反.{0,6}社区守则|account(?:is|hasbeen)restricted|restrictedyouraccount|temporarilyrestricted|we'?vesuspended|youraccount(?:hasbeen|is)suspended|communitystandards/i;
const SELFIE_VERIFICATION_SCREEN_RE =
  /上传验证用自拍|上傳驗證用自拍|验证用自拍|驗證用自拍|视频自拍|影片自拍|清楚显示.{0,4}面部|確保照片足夠亮|确保照片足够亮|上传图片或拍照|上傳圖片或拍照|自拍的加密副本|保护facebook远离冒充|存储你自拍|上传.{0,4}自拍|上傳.{0,4}自拍|uploada(?:video)?selfie|videoselfie|clearlyshowsyourface|uploadphotoortakephoto|encryptedcopyofyourselfie|protectfacebookfromimpersonation|storeyourselfie/i;
const GENERAL_VERIFICATION_SCREEN_RE =
  /secureyouraccount|suspiciousactivity|passasecuritycheck|createanewpassword|confirmyouridentity|accountlocked|we'velockedyouraccount|weneedtoconfirm|checkpoint|验证你的身份|驗證你的身分|确认你的身份|確認你的身分|安全检查|安全檢查|保护你的账户|保護你的帳戶|检测到可疑活动|偵測到可疑活動|账户已锁定|账号已锁定|帳號已鎖定|帳戶已鎖定|提出申诉|提出申訴|提交申诉|提交申訴|对决定提出申诉|已提出申诉|申诉被拒|disagreewithdecision|requestareview|上传身份证|上傳身分證|确认是你本人|確認是你本人|上传.{0,4}(?:证件|身份证|證件|身分證)|正在审核你的信息|正在審核你的資訊|我们已收到你的信息|180天内|还有\d+天.{0,6}申诉|confirm(?:it'?s|thatit'?s)you|uploadyourid|we'?rereviewingyourinfo|\d+dayslefttoappeal|submitanappeal|请验证你是真人|驗證你是真人|验证你是真人|请输入图片中的文字|請輸入圖片中的文字|获取新验证码|獲取新驗證碼|听取验证码|verifyyou'?rehuman|confirmyou'?rehuman|enterthetext/i;
const LOGGED_OUT_SCREEN_RE =
  /手机号或邮箱.*密码.*登录|手機號碼或電子郵件|创建新账户|创建新账号|建立新帳號|建立新帳戶|createnewaccount|forgotpassword\?|忘记密码了|忘記密碼/i;
export function classifyAbnormalScreenDetail(
  rawOcrText: string,
): { state: 'logged-out' | 'verification' | 'restricted'; reason: string } | null {
  const compact = rawOcrText.replace(/\s+/g, '').toLowerCase();
  if (!compact) return null;
  if (isHomeFeedScreenText(compact) || isPostAuthDismissibleScreenText(compact)) return null;
  if (RESTRICTED_SCREEN_RE.test(compact)) {
    return { state: 'restricted', reason: '账号已受限或被停用' };
  }
  if (SELFIE_VERIFICATION_SCREEN_RE.test(compact)) {
    return { state: 'verification', reason: '账号触发自拍验证 (Selfie Checkpoint)' };
  }
  if (GENERAL_VERIFICATION_SCREEN_RE.test(compact)) {
    return { state: 'verification', reason: '账号需安全验证 (Checkpoint)' };
  }
  if (LOGGED_OUT_SCREEN_RE.test(compact)) {
    return { state: 'logged-out', reason: 'FB Lite 未登录账号' };
  }
  return null;
}
export function classifyAbnormalScreenText(
  rawOcrText: string,
): 'logged-out' | 'verification' | 'restricted' | null {
  return classifyAbnormalScreenDetail(rawOcrText)?.state ?? null;
}
export function extractReactionPopupButtons(
  root: LiteXmlNode | null,
  likeBounds: RectBounds,
): Partial<Record<BumperReactionType, RectBounds>> {
  const result: Partial<Record<BumperReactionType, RectBounds>> = {};
  if (!root) return result;
  const candidates = flattenLiteNodes(root).filter(
      (n) =>
        n.clickable &&
        n.bounds.w >= 64 &&
        n.bounds.w <= 190 &&
        n.bounds.h >= 64 &&
        n.bounds.h <= 185 &&
        n.bounds.y1 >= Math.max(0, likeBounds.y1 - 360) &&
        n.bounds.y2 <= likeBounds.y1 + 24,
    ),
    unique: LiteXmlNode[] = [];
  for (const c of candidates)
    if (
      !unique.some(
        (u) => Math.abs(u.bounds.cx - c.bounds.cx) < 40 && Math.abs(u.bounds.cy - c.bounds.cy) < 40,
      )
    )
      unique.push(c);
  const rows: LiteXmlNode[][] = [];
  for (const n of unique) {
    const r = rows.find((row) => row[0] && Math.abs(row[0].bounds.cy - n.bounds.cy) <= 45);
    if (r) r.push(n);
    else rows.push([n]);
  }
  rows.sort((a, b) => (a[0]?.bounds.cy ?? 0) - (b[0]?.bounds.cy ?? 0));
  for (const row of rows) row.sort((a, b) => a.bounds.x1 - b.bounds.x1);
  if (rows.length >= 2) {
    const topRow = rows[0] ?? [],
      bottomRow = rows[1] ?? [];
    if (topRow.length === 3 && bottomRow.length === 4) {
      (['like', 'love', 'care'] as BumperReactionType[]).forEach((t, i) => {
        const b = topRow[i]?.bounds;
        if (b) result[t] = b;
      });
      (['haha', 'wow', 'sad', 'angry'] as BumperReactionType[]).forEach((t, i) => {
        const b = bottomRow[i]?.bounds;
        if (b) result[t] = b;
      });
      return result;
    }
  }
  const widestRow = rows.find((r) => r.length >= 6);
  if (widestRow) {
    const seq: BumperReactionType[] =
      widestRow.length >= 7
        ? ['like', 'love', 'care', 'haha', 'wow', 'sad', 'angry']
        : ['like', 'love', 'haha', 'wow', 'sad', 'angry'];
    seq.forEach((t, i) => {
      const b = widestRow[i]?.bounds;
      if (b) result[t] = b;
    });
  }
  return result;
}
function makeRect(x1: number, y1: number, x2: number, y2: number): RectBounds {
  const b = makeCanonicalRect(x1, y1, x2, y2);
  if (b.w >= 1 && b.h >= 1) return b;
  return makeCanonicalRect(
    b.x1,
    b.y1,
    Math.min(CANONICAL_WIDTH, b.x1 + Math.max(1, b.w)),
    Math.min(CANONICAL_HEIGHT, b.y1 + Math.max(1, b.h)),
  );
}
function selectMainFeedScope(root: LiteXmlNode | null): {
  feedNodes: LiteXmlNode[];
  maxSafeY: number;
} {
  if (!root) return { feedNodes: [], maxSafeY: 1528 };
  const rawAll = flattenLiteNodes(root),
    candidates = rawAll.filter(
      (n) =>
        n.className.includes('RecyclerView') &&
        n.scrollable &&
        n.bounds.w >= 840 &&
        n.bounds.h >= 980 &&
        n.bounds.y1 <= 260 &&
        !isVideoWrapperContainer(n),
    ),
    strictDescendants = new Set<LiteXmlNode>();
  for (const cand of candidates) {
    for (const ch of cand.children) {
      for (const d of flattenLiteNodes(ch)) strictDescendants.add(d);
    }
  }
  const mainRecycler = candidates.filter((c) => !strictDescendants.has(c)).at(-1),
    feedNodes = mainRecycler ? flattenLiteNodes(mainRecycler) : rawAll,
    feedNodeSet = new Set<LiteXmlNode>(feedNodes);
  let maxSafeY = 1528;
  for (const n of rawAll) {
    if (
      !feedNodeSet.has(n) &&
      n.clickable &&
      n.bounds.w >= 780 &&
      n.bounds.h >= 44 &&
      n.bounds.h <= 78 &&
      n.bounds.y1 >= 1420 &&
      n.bounds.y2 <= 1535
    )
      maxSafeY = Math.min(maxSafeY, n.bounds.y1 - 4);
  }
  return { feedNodes, maxSafeY };
}
export function extractActionBars(root: LiteXmlNode | null): LitePostActionBar[] {
  if (!root) return [];
  const { feedNodes: all, maxSafeY } = selectMainFeedScope(root),
    actionBars: LitePostActionBar[] = [],
    likeCandidates = all.filter(
      (n) =>
        (n.clickable || n.longClickable) &&
        n.bounds.x1 <= 36 &&
        span(n.bounds.x2, 240, 340) &&
        span(n.bounds.h, 36, 118) &&
        n.bounds.y1 >= 100 &&
        n.bounds.y2 <= maxSafeY,
    );
  for (const like of likeCandidates) {
    const findPeer = (x1Min: number, x1Max: number, x2Min: number, x2Max: number) =>
      all.find(
        (n) =>
          n.clickable &&
          n !== like &&
          Math.abs(n.bounds.y1 - like.bounds.y1) <= 12 &&
          Math.abs(n.bounds.h - like.bounds.h) <= 14 &&
          span(n.bounds.x1, x1Min, x1Max) &&
          span(n.bounds.x2, x2Min, x2Max),
      );
    const comment = findPeer(260, 345, 555, 640),
      share = findPeer(560, 645, 855, 900);
    if (!comment || !share) continue;
    const widths = [like.bounds.w, comment.bounds.w, share.bounds.w],
      isBalancedTriad =
        Math.max(...widths) - Math.min(...widths) <= 24 &&
        comment.bounds.x1 - like.bounds.x2 <= 14 &&
        share.bounds.x1 - comment.bounds.x2 <= 14 &&
        share.bounds.x2 - like.bounds.x1 >= 840,
      hasLikeCue = like.longClickable || /赞|讚|like/i.test(`${like.contentDesc} ${like.text}`);
    if (
      (hasLikeCue || isBalancedTriad) &&
      !actionBars.some((ab) => Math.abs(ab.y1 - like.bounds.y1) < 20)
    )
      actionBars.push({
        y1: like.bounds.y1,
        y2: like.bounds.y2,
        likeBounds: like.bounds,
        commentBounds: comment.bounds,
        shareBounds: share.bounds,
      });
  }
  return actionBars.sort((a, b) => a.y1 - b.y1);
}
function findCardAvatarNode(headerNode: LiteXmlNode): LiteXmlNode | undefined {
  const isAvatar = (c: LiteXmlNode) =>
    c.bounds.x1 <= 48 &&
    span(c.bounds.x2, 62, 164) &&
    span(c.bounds.w, 38, 138) &&
    span(c.bounds.h, 38, 138) &&
    Math.abs(c.bounds.w - c.bounds.h) <= 22 &&
    c.bounds.y1 >= 80 &&
    c.bounds.cy >= 106;
  const direct = headerNode.children.find(isAvatar);
  if (direct) return direct;
  for (const child of headerNode.children) {
    if (child.bounds.x1 <= 48 && child.bounds.x2 <= 172) {
      const nested = child.children.find(isAvatar);
      if (nested) return nested;
    }
  }
  return undefined;
}
function findCardMoreMenuNode(
  headerNode: LiteXmlNode,
  avatarNode: LiteXmlNode,
  second: LiteXmlNode,
): LiteXmlNode | null {
  const secondSet = new Set(flattenLiteNodes(second));
  const isMoreCand = (c: LiteXmlNode) =>
    c !== headerNode &&
    c !== avatarNode &&
    !secondSet.has(c) &&
    c.clickable &&
    c.bounds.x1 >= 700 &&
    c.bounds.x2 <= 900 &&
    c.bounds.w <= 145 &&
    c.bounds.h <= 135 &&
    c.bounds.cy >= 106;
  const direct = headerNode.children.filter(isMoreCand);
  const cands = direct.length > 0 ? direct : flattenLiteNodes(headerNode).filter(isMoreCand);
  if (cands.length === 0) return null;
  const semantic = cands.find((c) =>
    /more|更多|选项|菜單|菜单|menu/i.test(`${c.contentDesc} ${c.text}`),
  );
  if (semantic) return semantic;
  // When both "..." and "X" sit side-by-side in FB Lite 524 headers, "..." sits left of "X".
  return [...cands].sort((a, b) => a.bounds.x1 - b.bounds.x1)[0] ?? null;
}
export function extractPostCards(root: LiteXmlNode | null): LitePostCard[] {
  if (!root) return [];
  const { feedNodes: all, maxSafeY } = selectMainFeedScope(root),
    homeTabBottom = detectHomeTabBar(root)?.tabs[0]?.y2 ?? -1,
    headers: LitePostHeader[] = [];
  for (const node of all) {
    const b = node.bounds;
    if (
      b.x1 > 24 ||
      b.x2 < 876 ||
      !span(b.h, 58, 190) ||
      b.y1 < 72 ||
      b.y2 > maxSafeY ||
      node.children.length < 2
    )
      continue;
    const avatarNode = findCardAvatarNode(node);
    const second = avatarNode
      ? node.children.find(
          (c) =>
            c !== avatarNode &&
            c.bounds.x1 >= avatarNode.bounds.x2 - 4 &&
            c.bounds.x1 <= Math.max(175, avatarNode.bounds.x2 + 28) &&
            c.bounds.w >= 140,
        )
      : undefined;
    if (avatarNode && second) {
      const moreNode = findCardMoreMenuNode(node, avatarNode, second);
      if (!moreNode) continue;
      const sortedSub = flattenLiteNodes(second)
        .filter((c) => c !== second)
        .sort((a, bSub) => a.bounds.y1 - bSub.bounds.y1);
      if (homeTabBottom > 0 && b.y1 <= homeTabBottom + 40 && sortedSub.length <= 1) continue;
      const nameNode =
          sortedSub.find(
            (c) =>
              c.clickable &&
              c.bounds.x1 <= Math.max(175, second.bounds.x1 + 20) &&
              c.bounds.y1 <= second.bounds.y1 + 28,
          ) ?? sortedSub[0],
        authorNameBounds = nameNode
          ? makeRect(
              Math.max(80, nameNode.bounds.x1 - 4),
              Math.max(b.y1, nameNode.bounds.y1 - 4),
              Math.min(820, nameNode.bounds.x2 + 12),
              Math.min(b.y2, nameNode.bounds.y2 + 6),
            )
          : makeRect(88, b.y1 + 14, 520, b.y1 + 52),
        tsNode = sortedSub.findLast((c) => c.bounds.y1 >= second.bounds.y1 + 18),
        tsY1 = tsNode ? tsNode.bounds.y1 - 4 : nameNode ? nameNode.bounds.y2 - 2 : b.y1 + 46,
        tsY2 = tsNode ? tsNode.bounds.y2 + 4 : tsY1 + 44,
        tsX1 = tsNode
          ? Math.max(avatarNode.bounds.x2 + 4, tsNode.bounds.x1 - 4)
          : Math.max(88, avatarNode.bounds.x2 + 6),
        tsX2 = tsNode
          ? Math.min(760, Math.max(tsX1 + 280, tsNode.bounds.x2 + 180))
          : Math.max(tsX1 + 280, 440),
        timestampBounds = makeRect(tsX1, tsY1, tsX2, Math.min(b.y2 + 6, tsY2));
      if (!headers.some((h) => Math.abs(h.bounds.y1 - b.y1) < 25))
        headers.push({
          bounds: b,
          avatarBounds: avatarNode.bounds,
          authorNameBounds,
          timestampBounds,
          moreMenuBounds: moreNode.bounds,
        });
    }
  }
  headers.sort((a, b) => a.bounds.y1 - b.bounds.y1);
  const actionBars = extractActionBars(root),
    usedBars = new Set<LitePostActionBar>();
  return headers.map((header, i) => {
    const nextHeaderY = headers[i + 1]?.bounds.y1 ?? CANONICAL_HEIGHT,
      bar =
        actionBars.find(
          (ab) => !usedBars.has(ab) && ab.y1 > header.bounds.y2 && ab.y1 < nextHeaderY,
        ) ?? null;
    if (bar) usedBars.add(bar);
    return {
      header,
      actionBar: bar,
      cardBounds: makeRect(
        0,
        header.bounds.y1,
        CANONICAL_WIDTH,
        bar ? bar.y2 : Math.min(1528, nextHeaderY),
      ),
    };
  });
}
function span(v: number, min: number, max: number): boolean {
  return v >= min && v <= max;
}
const isRightCornerCloseBtn = (c: LiteXmlNode) =>
  c.clickable &&
  span(c.bounds.x1, 825, 896) &&
  c.bounds.x2 <= 896 &&
  span(c.bounds.w, 24, 55) &&
  span(c.bounds.h, 24, 55);
export function hasPageTopBar(root: LiteXmlNode | null): boolean {
  if (!root) return false;
  const all = flattenLiteNodes(root),
    barBtn = (n: LiteXmlNode) =>
      n.clickable && n.bounds.y1 >= 24 && n.bounds.y1 <= 68 && n.bounds.y2 <= 142;
  return (
    all.some((n) => barBtn(n) && n.bounds.x1 <= 12 && n.bounds.x2 <= 96) &&
    all.some((n) => barBtn(n) && n.bounds.x1 >= 730 && n.bounds.x2 <= 900)
  );
}
export function extractInlineVideoControls(
  root: LiteXmlNode | null,
  minY: number,
  maxY: number,
  headerOnScreen = true,
): LiteInlineVideoControls {
  if (!root || maxY <= minY) return { videoBounds: null, soundBounds: null, ended: false };
  let videoBounds: RectBounds | null = null,
    soundBounds: RectBounds | null = null,
    ended = false;
  const matchesCardVerticalSpan = (b: RectBounds): boolean =>
    headerOnScreen
      ? b.y1 >= minY - 110 && b.y2 > minY + 32 && b.y1 < maxY - 24 && b.y2 <= maxY + 80
      : b.y2 > 140 && b.y1 < maxY - 24 && b.y2 <= maxY + 80;
  for (const n of flattenLiteNodes(root)) {
    if (
      /(?:^|:id\/)video_view$/i.test(n.resourceId) &&
      n.bounds.h >= 160 &&
      matchesCardVerticalSpan(n.bounds) &&
      (!videoBounds || n.bounds.h > videoBounds.h)
    )
      videoBounds = n.bounds;
    if (
      /(?:^|:id\/)(?:carbon_)?sound_image_view$/i.test(n.resourceId) &&
      n.bounds.w >= 32 &&
      n.bounds.h >= 32 &&
      n.bounds.x1 >= 720 &&
      n.bounds.y1 >= Math.max(108, headerOnScreen ? minY - 12 : 108) &&
      n.bounds.y2 <= Math.min(1492, maxY + 24)
    )
      soundBounds = n.bounds;
    if (
      /(?:^|:id\/)end_of_video_cta$/i.test(n.resourceId) &&
      n.bounds.h >= 120 &&
      matchesCardVerticalSpan(n.bounds)
    )
      ended = true;
  }
  return { videoBounds, soundBounds, ended };
}
export function hasPageHeroHeader(root: LiteXmlNode | null): boolean {
  if (!root) return false;
  const { feedNodes } = selectMainFeedScope(root);
  if (
    feedNodes.some(
      (n) =>
        span(n.bounds.w, 180, 360) &&
        span(n.bounds.h, 180, 360) &&
        Math.abs(n.bounds.cx - 450) <= 45 &&
        span(n.bounds.y1, 160, 460),
    )
  )
    return true;
  const cta = (pred: (n: LiteXmlNode) => boolean) =>
    feedNodes.some(
      (n) =>
        n.clickable &&
        span(n.bounds.h, 40, 80) &&
        n.bounds.y1 >= 420 &&
        n.bounds.y2 <= 1050 &&
        pred(n),
    );
  return (
    cta((n) => n.bounds.x1 <= 32 && Math.abs(n.bounds.x2 - 444) <= 26) &&
    cta((n) => Math.abs(n.bounds.x1 - 456) <= 26 && n.bounds.x2 >= 868)
  );
}
export const findSeeMoreButtonNode = (root: LiteXmlNode | null): LiteXmlNode | null =>
  flattenLiteNodes(root).find((n) => {
    const onlyChild = n.children[0];
    return (
      n.clickable &&
      n.bounds.x1 <= 4 &&
      n.bounds.x2 >= 896 &&
      span(n.bounds.h, 46, 70) &&
      n.bounds.y1 >= 300 &&
      n.bounds.y2 <= 1525 &&
      n.children.length === 1 &&
      Boolean(onlyChild && span(onlyChild.bounds.x1, 345, 555) && onlyChild.bounds.x2 <= 555)
    );
  }) ?? null;
export const findJoinGroupButtonNode = (root: LiteXmlNode | null): LiteXmlNode | null =>
  flattenLiteNodes(root).find(
    (n) =>
      n.clickable &&
      n.bounds.x1 <= 32 &&
      n.bounds.x2 >= 868 &&
      n.bounds.w >= 836 &&
      span(n.bounds.h, 44, 74) &&
      n.bounds.y1 >= 555 &&
      n.bounds.y2 <= 925,
  ) ?? null;
export function findRelatedGroupsCloseButtonNode(root: LiteXmlNode | null): LiteXmlNode | null {
  for (const n of flattenLiteNodes(root)) {
    if (
      n.bounds.x1 <= 4 &&
      n.bounds.x2 >= 896 &&
      n.bounds.h >= 350 &&
      n.bounds.y1 >= 635 &&
      n.bounds.y2 <= 1355 &&
      n.children.some((c) => c.className.includes('RecyclerView'))
    ) {
      const closeBtn = n.children.find(
        (c) => isRightCornerCloseBtn(c) && c.bounds.x2 <= 895 && c.bounds.y1 <= n.bounds.y1 + 74,
      );
      if (closeBtn) return closeBtn;
    }
  }
  return null;
}
const isGroupSortRightBtn = (c: LiteXmlNode) =>
  c.clickable &&
  span(c.bounds.x1, 720, 896) &&
  c.bounds.x2 <= 896 &&
  span(c.bounds.w, 24, 190) &&
  span(c.bounds.h, 24, 88);
const isGroupSortLeftLabel = (c: LiteXmlNode) =>
  !c.clickable &&
  span(c.bounds.x1, 8, 48) &&
  c.bounds.x2 <= 500 &&
  span(c.bounds.w, 24, 492) &&
  span(c.bounds.h, 16, 80) &&
  span(c.bounds.y1, 345, 1560) &&
  c.bounds.y2 <= 1560 &&
  !c.children.some((ch) => ch.clickable);
const isAvatarLikeRowNode = (n: LiteXmlNode) =>
  n.bounds.x1 <= 48 &&
  span(n.bounds.x2, 62, 164) &&
  span(n.bounds.w, 38, 138) &&
  span(n.bounds.h, 38, 138) &&
  Math.abs(n.bounds.w - n.bounds.h) <= 22;
function buildNodeAncestorsMap(root: LiteXmlNode): Map<LiteXmlNode, LiteXmlNode[]> {
  const map = new Map<LiteXmlNode, LiteXmlNode[]>();
  const walk = (node: LiteXmlNode, path: LiteXmlNode[]) => {
    map.set(node, path);
    const nextPath = [...path, node];
    for (const ch of node.children) walk(ch, nextPath);
  };
  walk(root, []);
  return map;
}
export function findGroupSortButtonNode(root: LiteXmlNode | null): LiteXmlNode | null {
  if (!root) return null;
  const all = flattenLiteNodes(root);
  const rightBtns = all
    .filter((c) => isGroupSortRightBtn(c) && span(c.bounds.y1, 345, 1560) && c.bounds.y2 <= 1560)
    .sort((a, b) => a.bounds.y1 - b.bounds.y1);
  if (rightBtns.length === 0) return null;
  const leftLabels = all.filter(isGroupSortLeftLabel);
  if (leftLabels.length === 0) return null;
  const postHeaders = extractPostCards(root).map((c) => c.header);
  const ancestorsByNode = buildNodeAncestorsMap(root);
  for (const rightBtn of rightBtns) {
    if (
      postHeaders.some(
        (h) => rightBtn.bounds.cy >= h.bounds.y1 - 8 && rightBtn.bounds.cy <= h.bounds.y2 + 8,
      )
    ) {
      continue;
    }
    if (
      all.some((n) => Math.abs(n.bounds.cy - rightBtn.bounds.cy) <= 32 && isAvatarLikeRowNode(n))
    ) {
      continue;
    }
    const pairedLabel = leftLabels.find((leftLabel) => {
      if (Math.abs(rightBtn.bounds.cy - leftLabel.bounds.cy) > 18) return false;
      const leftAncs = new Set(ancestorsByNode.get(leftLabel) ?? []);
      const inCarouselCard = (ancestorsByNode.get(rightBtn) ?? []).some(
        (anc) =>
          anc.bounds.h <= 750 &&
          leftAncs.has(anc) &&
          leftLabel.bounds.y1 <= anc.bounds.y1 + 74 &&
          flattenLiteNodes(anc).some(
            (d) =>
              d.className.includes('RecyclerView') &&
              d.bounds.h >= 90 &&
              d.bounds.h < 900 &&
              d.bounds.y1 >= leftLabel.bounds.y1,
          ),
      );
      return !inCarouselCard;
    });
    if (pairedLabel) return rightBtn;
  }
  return null;
}
