import type {
  PostEditedStatus,
  PostOriginType,
  PostTypeLabel,
  UnifiedPostRecord,
} from '../../../../src/shared/plugin-sdk.js';
import type { ExportMode } from '../types.js';
import {
  asArray,
  asFiniteNumber,
  asNonEmptyString,
  isRecord,
  toNonNegInt,
} from './shared-helpers.js';

export interface ParsedIgPost extends UnifiedPostRecord {
  readonly code: string;
  readonly isPinned: boolean;
  readonly fromTimeline: boolean;
  readonly coauthorUsernames: readonly string[];
}

interface MutableIgPost {
  key: string;
  orderIndex: number;
  code: string;
  postId: string;
  postUrl: string;
  publishedAtEpochMs: number | null;
  imageUrls: string[];
  likesCount: number | null;
  commentsCount: number | null;
  sharesCount: number | null;
  viewsCount: number | null;
  contentText: string;
  postType: PostTypeLabel;
  originType: PostOriginType;
  editedStatus: PostEditedStatus;
  authorId: string;
  authorName: string;
  coauthorUsernames: string[];
  isPinned: boolean;
  fromTimeline: boolean;
  rawPacketSource: string;
}

const RESERVED_IG_SEGMENTS = new Set([
  'p',
  'reel',
  'reels',
  'tv',
  'explore',
  'stories',
  'direct',
  'accounts',
  'api',
  'graphql',
  'challenge',
  'legal',
  'about',
  'developer',
]);

export function extractIgShortcodeFromUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const m = /^\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
    if (m?.[1]) return m[1];
  } catch {
    const m = /\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/.exec(targetUrl);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function extractIgUsernameFromUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const first = segments[0]?.trim();
    if (!first || RESERVED_IG_SEGMENTS.has(first.toLowerCase())) {
      return null;
    }
    return first.replace(/^@+/, '');
  } catch {
    return null;
  }
}

function pickBestCandidateUrl(imageVersions2: unknown): string | null {
  if (!isRecord(imageVersions2)) return null;
  const candidates = asArray(imageVersions2.candidates).filter(isRecord);
  if (candidates.length === 0) return null;

  let bestUrl: string | null = null;
  let bestArea = -1;
  for (const c of candidates) {
    const url = asNonEmptyString(c.url);
    if (!url) continue;
    const w = asFiniteNumber(c.width) ?? 0;
    const h = asFiniteNumber(c.height) ?? 0;
    const area = w * h;
    if (bestUrl === null || area > bestArea) {
      bestUrl = url;
      bestArea = area;
    }
  }
  return bestUrl;
}

function extractIgImages(node: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const push = (u: string | null) => {
    if (u && !urls.includes(u)) urls.push(u);
  };

  for (const item of asArray(node.carousel_media)) {
    if (!isRecord(item)) continue;
    push(
      pickBestCandidateUrl(item.image_versions2) ??
        asNonEmptyString(item.display_url) ??
        asNonEmptyString(item.display_uri),
    );
  }

  if (isRecord(node.edge_sidecar_to_children)) {
    for (const edge of asArray(node.edge_sidecar_to_children.edges)) {
      if (!isRecord(edge)) continue;
      const child = isRecord(edge.node) ? edge.node : edge;
      push(
        pickBestCandidateUrl(child.image_versions2) ??
          asNonEmptyString(child.display_url) ??
          asNonEmptyString(child.display_uri) ??
          asNonEmptyString(child.thumbnail_src),
      );
    }
  }

  push(
    pickBestCandidateUrl(node.image_versions2) ??
      asNonEmptyString(node.display_url) ??
      asNonEmptyString(node.display_uri) ??
      asNonEmptyString(node.thumbnail_src),
  );

  return urls;
}

function extractIgCaption(node: Record<string, unknown>): string {
  if (isRecord(node.caption)) {
    const t = asNonEmptyString(node.caption.text);
    if (t) return t;
  } else if (typeof node.caption === 'string' && node.caption.trim()) {
    return node.caption.trim();
  }

  if (isRecord(node.edge_media_to_caption)) {
    for (const edge of asArray(node.edge_media_to_caption.edges)) {
      if (!isRecord(edge) || !isRecord(edge.node)) continue;
      const t = asNonEmptyString(edge.node.text);
      if (t) return t;
    }
  }

  return asNonEmptyString(node.accessibility_caption) ?? '';
}

function normalizeEpochMs(node: Record<string, unknown>): number | null {
  const candidates = [
    asFiniteNumber(node.taken_at),
    asFiniteNumber(node.taken_at_timestamp),
    isRecord(node.caption) ? asFiniteNumber(node.caption.created_at) : null,
  ];
  for (const val of candidates) {
    if (val === null || val <= 0) continue;
    return val > 1_000_000_000_000 ? Math.round(val) : Math.round(val * 1000);
  }
  return null;
}

function extractNumericPk(node: Record<string, unknown>): string {
  const pk = asNonEmptyString(node.pk) ?? (typeof node.pk === 'number' ? String(node.pk) : null);
  if (pk) return pk;
  const rawId = asNonEmptyString(node.id);
  if (rawId) {
    const prefix = rawId.split('_')[0];
    if (prefix && /^\d+$/.test(prefix)) return prefix;
    return rawId;
  }
  return asNonEmptyString(node.code) ?? asNonEmptyString(node.shortcode) ?? '';
}

function isIgShortVideoNode(node: Record<string, unknown>): boolean {
  const productType = (asNonEmptyString(node.product_type) ?? '').toLowerCase();
  if (productType === 'clips' || productType === 'reels') return true;
  if (
    node.clips_music_attribution_info !== null &&
    node.clips_music_attribution_info !== undefined
  ) {
    return true;
  }
  return false;
}

function classifyIgPostType(
  node: Record<string, unknown>,
  imageUrls: readonly string[],
): PostTypeLabel {
  const mediaType = asFiniteNumber(node.media_type);
  const videoVersions = asArray(node.video_versions);
  if (isIgShortVideoNode(node)) return '短视频';
  if (mediaType === 2 || node.is_video === true || videoVersions.length > 0) return '视频';
  if (
    mediaType === 1 ||
    mediaType === 8 ||
    asArray(node.carousel_media).length > 0 ||
    isRecord(node.edge_sidecar_to_children) ||
    imageUrls.length > 0
  ) {
    return '图文';
  }
  return '其他';
}

function classifyIgOrigin(node: Record<string, unknown>): PostOriginType {
  if (isRecord(node.reshared_story) || isRecord(node.original_media)) {
    return '转贴';
  }
  return '原创贴';
}

function classifyIgEdited(node: Record<string, unknown>): PostEditedStatus {
  if (typeof node.caption_is_edited === 'boolean') {
    return node.caption_is_edited ? '已改贴' : '未改贴';
  }
  return '无法识别';
}

function isMediaCandidateNode(node: Record<string, unknown>): boolean {
  const code = asNonEmptyString(node.code) ?? asNonEmptyString(node.shortcode);
  if (!code) return false;
  const hasId = node.pk !== undefined || node.id !== undefined;
  if (!hasId) return false;
  return (
    node.taken_at !== undefined ||
    node.taken_at_timestamp !== undefined ||
    node.caption !== undefined ||
    node.image_versions2 !== undefined ||
    node.carousel_media !== undefined ||
    node.edge_media_to_caption !== undefined ||
    node.edge_liked_by !== undefined ||
    node.edge_sidecar_to_children !== undefined ||
    node.display_url !== undefined ||
    node.like_count !== undefined
  );
}

export function createIgStreamAccumulator(sourceUrl: string, mode: ExportMode) {
  const postsByKey = new Map<string, MutableIgPost>();
  const codeToKey = new Map<string, string>();
  const idToKey = new Map<string, string>();
  let orderCounter = 0;
  let timelineHasNextPage: boolean | null = null;

  const mergeMediaNode = (
    node: Record<string, unknown>,
    rawPacketSource: string,
    fromTimeline: boolean,
  ): void => {
    const code = asNonEmptyString(node.code) ?? asNonEmptyString(node.shortcode) ?? '';
    const numericPk = extractNumericPk(node);
    const key = code ? `code:${code}` : numericPk ? `id:${numericPk}` : '';
    if (!key) return;

    const existingKey =
      (code ? codeToKey.get(code) : undefined) ??
      (numericPk ? idToKey.get(numericPk) : undefined) ??
      key;

    let entry = postsByKey.get(existingKey);
    const imageUrls = extractIgImages(node);
    const isShort = isIgShortVideoNode(node);
    const postUrl = code
      ? isShort
        ? `https://www.instagram.com/reel/${code}/`
        : `https://www.instagram.com/p/${code}/`
      : sourceUrl;
    const publishedAtEpochMs = normalizeEpochMs(node);
    const likesDisabled = node.like_and_view_counts_disabled === true;
    const rawLikesCount =
      toNonNegInt(node.like_count) ??
      (isRecord(node.edge_liked_by) ? toNonNegInt(node.edge_liked_by.count) : null) ??
      (isRecord(node.edge_media_preview_like)
        ? toNonNegInt(node.edge_media_preview_like.count)
        : null);
    const likesCount =
      likesDisabled && (rawLikesCount === null || rawLikesCount <= 0) ? null : rawLikesCount;
    const commentsCount =
      toNonNegInt(node.comment_count) ??
      (isRecord(node.edge_media_to_parent_comment)
        ? toNonNegInt(node.edge_media_to_parent_comment.count)
        : isRecord(node.edge_media_to_comment)
          ? toNonNegInt(node.edge_media_to_comment.count)
          : null);
    const sharesCount =
      toNonNegInt(node.reshare_count) ?? toNonNegInt(node.media_repost_count) ?? null;
    const viewsCount =
      toNonNegInt(node.play_count) ??
      toNonNegInt(node.ig_play_count) ??
      toNonNegInt(node.view_count) ??
      toNonNegInt(node.video_view_count) ??
      null;
    const contentText = extractIgCaption(node);
    const postType = classifyIgPostType(node, imageUrls);
    const originType = classifyIgOrigin(node);
    const editedStatus = classifyIgEdited(node);

    const userObj = isRecord(node.user) ? node.user : isRecord(node.owner) ? node.owner : undefined;
    const authorId = userObj
      ? (asNonEmptyString(userObj.pk) ??
        asNonEmptyString(userObj.id) ??
        (typeof userObj.pk === 'number' ? String(userObj.pk) : ''))
      : (asNonEmptyString(node.owner_id) ?? '');
    const authorName = userObj
      ? (asNonEmptyString(userObj.username) ?? asNonEmptyString(userObj.full_name) ?? '')
      : '';

    const coauthors: string[] = [];
    for (const ca of asArray(node.coauthor_producers)) {
      if (!isRecord(ca)) continue;
      const uname = asNonEmptyString(ca.username);
      if (uname && !coauthors.includes(uname.toLowerCase())) {
        coauthors.push(uname.toLowerCase());
      }
    }

    const pinnedIds = asArray(node.timeline_pinned_user_ids);
    const pinnedUsers = asArray(node.pinned_for_users);
    const isPinned = pinnedIds.length > 0 || pinnedUsers.length > 0;

    if (!entry) {
      entry = {
        key: existingKey,
        orderIndex: orderCounter++,
        code,
        postId: numericPk || code,
        postUrl,
        publishedAtEpochMs,
        imageUrls: [...imageUrls],
        likesCount,
        commentsCount,
        sharesCount,
        viewsCount,
        contentText,
        postType,
        originType,
        editedStatus,
        authorId,
        authorName,
        coauthorUsernames: [...coauthors],
        isPinned,
        fromTimeline,
        rawPacketSource,
      };
      postsByKey.set(existingKey, entry);
    } else {
      if (code && !entry.code) entry.code = code;
      if (numericPk && /^\d+$/.test(numericPk) && !/^\d+$/.test(entry.postId)) {
        entry.postId = numericPk;
      }
      if (isShort && entry.postUrl.includes('/p/') && code) {
        entry.postUrl = `https://www.instagram.com/reel/${code}/`;
      }
      if (entry.publishedAtEpochMs === null && publishedAtEpochMs !== null) {
        entry.publishedAtEpochMs = publishedAtEpochMs;
      }
      for (const img of imageUrls) {
        if (!entry.imageUrls.includes(img)) entry.imageUrls.push(img);
      }
      if (likesCount !== null && (entry.likesCount === null || likesCount > entry.likesCount)) {
        entry.likesCount = likesCount;
      }
      if (
        commentsCount !== null &&
        (entry.commentsCount === null || commentsCount > entry.commentsCount)
      ) {
        entry.commentsCount = commentsCount;
      }
      if (sharesCount !== null && (entry.sharesCount === null || sharesCount > entry.sharesCount)) {
        entry.sharesCount = sharesCount;
      }
      if (viewsCount !== null && (entry.viewsCount === null || viewsCount > entry.viewsCount)) {
        entry.viewsCount = viewsCount;
      }
      if (contentText.length > entry.contentText.length) {
        entry.contentText = contentText;
      }
      if (entry.postType === '其他' && postType !== '其他') {
        entry.postType = postType;
      } else if (postType === '短视频') {
        entry.postType = '短视频';
      }
      if (entry.editedStatus === '无法识别' && editedStatus !== '无法识别') {
        entry.editedStatus = editedStatus;
      }
      if (!entry.authorId && authorId) entry.authorId = authorId;
      if (!entry.authorName && authorName) entry.authorName = authorName;
      for (const ca of coauthors) {
        if (!entry.coauthorUsernames.includes(ca)) entry.coauthorUsernames.push(ca);
      }
      if (isPinned) entry.isPinned = true;
      if (fromTimeline) entry.fromTimeline = true;
    }

    if (code) codeToKey.set(code, existingKey);
    if (numericPk) idToKey.set(numericPk, existingKey);
  };

  const ingestTimelineConnection = (conn: unknown, rawPacketSource: string): void => {
    if (!isRecord(conn)) return;
    if (isRecord(conn.page_info) && typeof conn.page_info.has_next_page === 'boolean') {
      timelineHasNextPage = conn.page_info.has_next_page;
    }
    for (const edge of asArray(conn.edges)) {
      if (!isRecord(edge)) continue;
      const candidate = isRecord(edge.node)
        ? isRecord(edge.node.media)
          ? edge.node.media
          : edge.node
        : edge;
      if (isRecord(candidate) && isMediaCandidateNode(candidate)) {
        mergeMediaNode(candidate, rawPacketSource, true);
      }
    }
    for (const item of asArray(conn.items)) {
      if (isRecord(item) && isMediaCandidateNode(item)) {
        mergeMediaNode(item, rawPacketSource, true);
      }
    }
  };

  const walkGeneric = (
    node: unknown,
    rawPacketSource: string,
    seen = new Set<object>(),
    depth = 0,
  ): void => {
    if (!node || typeof node !== 'object' || depth > 45 || seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walkGeneric(item, rawPacketSource, seen, depth + 1);
      return;
    }

    if (!isRecord(node)) return;

    if (isRecord(node.xdt_api__v1__feed__user_timeline_graphql_connection)) {
      ingestTimelineConnection(
        node.xdt_api__v1__feed__user_timeline_graphql_connection,
        rawPacketSource,
      );
      return;
    }
    if (isRecord(node.xdt_api__v1__clips__user__connection_v2)) {
      ingestTimelineConnection(node.xdt_api__v1__clips__user__connection_v2, rawPacketSource);
      return;
    }
    if (isRecord(node.edge_owner_to_timeline_media)) {
      ingestTimelineConnection(node.edge_owner_to_timeline_media, rawPacketSource);
      return;
    }
    if (isRecord(node.xdt_shortcode_media) && isMediaCandidateNode(node.xdt_shortcode_media)) {
      mergeMediaNode(node.xdt_shortcode_media, rawPacketSource, false);
    }
    if (isRecord(node.xdt_api__v1__media__shortcode__web_info)) {
      for (const it of asArray(node.xdt_api__v1__media__shortcode__web_info.items)) {
        if (isRecord(it) && isMediaCandidateNode(it)) {
          mergeMediaNode(it, rawPacketSource, false);
        }
      }
    }

    if (isMediaCandidateNode(node)) {
      mergeMediaNode(node, rawPacketSource, false);
      return;
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        walkGeneric(val, rawPacketSource, seen, depth + 1);
      }
    }
  };

  return {
    ingestJsonObject(payload: unknown, rawPacketSource: string, packetUrl = ''): void {
      if (isRecord(payload)) {
        const isV1UserFeed = packetUrl.includes('/api/v1/feed/user/');
        if (isV1UserFeed) {
          if (typeof payload.more_available === 'boolean') {
            timelineHasNextPage = payload.more_available;
          }
          for (const item of asArray(payload.items)) {
            if (isRecord(item) && isMediaCandidateNode(item)) {
              mergeMediaNode(item, rawPacketSource, true);
            }
          }
        }
        const isV1MediaInfo = packetUrl.includes('/api/v1/media/');
        if (isV1MediaInfo) {
          for (const item of asArray(payload.items)) {
            if (isRecord(item) && isMediaCandidateNode(item)) {
              mergeMediaNode(item, rawPacketSource, false);
            }
          }
        }
      }
      walkGeneric(payload, rawPacketSource);
    },

    ingestSsrScriptText(scriptText: string): number {
      const trimmed = scriptText.trim();
      if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return 0;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        this.ingestJsonObject(parsed, 'ig_ssr_script');
        return 1;
      } catch {
        return 0;
      }
    },

    ingestResponseText(responseText: string, packetUrl = ''): number {
      const trimmed = responseText.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
      if (!trimmed) return 0;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        this.ingestJsonObject(parsed, 'ig_graphql', packetUrl);
        return 1;
      } catch {
        let count = 0;
        for (const line of trimmed.split(/\r?\n/)) {
          const lineTrim = line.trim();
          if (!lineTrim || (!lineTrim.startsWith('{') && !lineTrim.startsWith('['))) continue;
          try {
            const parsed: unknown = JSON.parse(lineTrim);
            this.ingestJsonObject(parsed, 'ig_graphql_ndjson', packetUrl);
            count += 1;
          } catch {
            // Ignore incomplete chunks
          }
        }
        return count;
      }
    },

    hasNextPage(): boolean | null {
      return timelineHasNextPage;
    },

    finalize(): ParsedIgPost[] {
      const nowMs = Date.now();
      const ordered = [...postsByKey.values()].sort((a, b) => a.orderIndex - b.orderIndex);
      return ordered.map((item) => ({
        platform: 'instagram',
        postId: item.postId,
        postUrl: item.postUrl,
        publishedAtIso:
          item.publishedAtEpochMs !== null ? new Date(item.publishedAtEpochMs).toISOString() : null,
        publishedAtEpochMs: item.publishedAtEpochMs,
        imageUrls: item.imageUrls,
        hostedImageUrl: null,
        likesCount: item.likesCount,
        commentsCount: item.commentsCount,
        sharesCount: item.sharesCount,
        viewsCount: item.viewsCount,
        contentText: item.contentText,
        contentTextTranslated: '',
        ocrText: '',
        ocrTextTranslated: '',
        audioText: '',
        audioTextTranslated: '',
        postType: item.postType,
        originType: item.originType,
        editedStatus: item.editedStatus,
        authorId: item.authorId,
        authorName: item.authorName,
        sourceType: mode,
        sourceUrl,
        rawPacketSource: item.rawPacketSource,
        capturedAtMs: nowMs,
        code: item.code,
        isPinned: item.isPinned,
        fromTimeline: item.fromTimeline,
        coauthorUsernames: item.coauthorUsernames,
      }));
    },
  };
}

export function filterIgPostsForTarget<T extends ParsedIgPost>(
  posts: readonly T[],
  targetUrl: string,
  mode: ExportMode,
): T[] {
  if (mode === 'single' || mode === 'batch') {
    const targetCode = extractIgShortcodeFromUrl(targetUrl);
    if (targetCode) {
      const matched = posts.filter((p) => p.code === targetCode || p.postId === targetCode);
      if (matched.length > 0) return matched;
      return [];
    }
    const first = posts[0];
    return first ? [first] : [];
  }

  const targetUser = extractIgUsernameFromUrl(targetUrl)?.toLowerCase() ?? null;
  const timelinePosts = posts.filter((p) => p.fromTimeline);
  if (targetUser) {
    const matched = posts.filter(
      (p) =>
        p.fromTimeline ||
        p.authorName.toLowerCase() === targetUser ||
        p.coauthorUsernames.includes(targetUser),
    );
    if (matched.length > 0) return matched;
  }
  if (timelinePosts.length > 0) return timelinePosts;
  return [];
}
