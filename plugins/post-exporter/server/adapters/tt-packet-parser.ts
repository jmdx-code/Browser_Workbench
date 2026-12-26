import type {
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
  parseHumanCount,
} from './shared-helpers.js';

export interface ParsedTikTokPost extends UnifiedPostRecord {
  readonly isPinned: boolean;
  readonly fromAuthorTimeline: boolean;
  readonly authorUniqueId: string;
}

interface MutableTikTokPost {
  key: string;
  orderIndex: number;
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
  authorId: string;
  authorName: string;
  authorUniqueId: string;
  isPinned: boolean;
  fromAuthorTimeline: boolean;
  rawPacketSource: string;
}

export function extractTikTokItemIdFromUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const m = /\/(?:video|photo)\/(\d+)/i.exec(parsed.pathname);
    if (m?.[1]) return m[1];
  } catch {
    const m = /\/(?:video|photo)\/(\d+)/i.exec(targetUrl);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function extractTikTokUsernameFromUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const m = /^\/@([^/?#]+)/.exec(parsed.pathname);
    if (m?.[1]) return m[1].trim();
  } catch {
    const m = /\/@([^/?#]+)/.exec(targetUrl);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

function extractTikTokImages(item: Record<string, unknown>): {
  isPhoto: boolean;
  imageUrls: string[];
} {
  const imageUrls: string[] = [];
  const push = (u: string | null) => {
    if (u && !imageUrls.includes(u)) imageUrls.push(u);
  };

  let isPhoto = false;
  if (isRecord(item.imagePost)) {
    const imgs = asArray(item.imagePost.images);
    if (imgs.length > 0) {
      isPhoto = true;
      for (const img of imgs) {
        if (!isRecord(img) || !isRecord(img.imageURL)) continue;
        const urlList = asArray(img.imageURL.urlList);
        const firstUrl = asNonEmptyString(urlList[0]);
        push(firstUrl);
      }
    }
  }

  if (isRecord(item.video)) {
    push(asNonEmptyString(item.video.originCover));
    push(asNonEmptyString(item.video.cover));
    push(asNonEmptyString(item.video.dynamicCover));
  }

  return { isPhoto, imageUrls };
}

function extractTikTokContent(item: Record<string, unknown>): string {
  const desc = asNonEmptyString(item.desc);
  if (desc) return desc;

  const lines: string[] = [];
  for (const c of asArray(item.contents)) {
    if (!isRecord(c)) continue;
    const line = asNonEmptyString(c.desc);
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

function classifyTikTokOrigin(item: Record<string, unknown>): PostOriginType {
  const duetFrom = isRecord(item.duetInfo) ? asNonEmptyString(item.duetInfo.duetFromId) : null;
  if (duetFrom && duetFrom !== '0') return '转贴';
  const stitchFrom = isRecord(item.stitchInfo)
    ? asNonEmptyString(item.stitchInfo.stitchFromId)
    : null;
  if (stitchFrom && stitchFrom !== '0') return '转贴';
  return '原创贴';
}

function isTikTokItemLike(obj: unknown): obj is Record<string, unknown> {
  if (!isRecord(obj)) return false;
  const id = asNonEmptyString(obj.id);
  if (!id) return false;
  return obj.createTime !== undefined || obj.stats !== undefined || obj.statsV2 !== undefined;
}

export function createTikTokStreamAccumulator(sourceUrl: string, mode: ExportMode) {
  const postsById = new Map<string, MutableTikTokPost>();
  let orderCounter = 0;
  let listHasMore: boolean | null = null;

  const mergeItem = (
    item: Record<string, unknown>,
    rawPacketSource: string,
    fromAuthorTimeline: boolean,
    authorMap?: Record<string, unknown>,
  ): void => {
    const postId =
      asNonEmptyString(item.id) ?? (typeof item.id === 'number' ? String(item.id) : null);
    if (!postId) return;

    const authorObj = isRecord(item.author)
      ? item.author
      : typeof item.author === 'string' && authorMap && isRecord(authorMap[item.author])
        ? (authorMap[item.author] as Record<string, unknown>)
        : null;

    const authorUniqueId = authorObj ? (asNonEmptyString(authorObj.uniqueId) ?? '') : '';
    const authorNickname = authorObj ? (asNonEmptyString(authorObj.nickname) ?? '') : '';
    const authorId =
      (authorObj ? asNonEmptyString(authorObj.id) : null) ?? asNonEmptyString(item.authorId) ?? '';
    const authorName = authorUniqueId || authorNickname;

    const { isPhoto, imageUrls } = extractTikTokImages(item);
    const postUrl = authorUniqueId
      ? `https://www.tiktok.com/@${authorUniqueId}/${isPhoto ? 'photo' : 'video'}/${postId}`
      : sourceUrl;

    const createTimeRaw = asFiniteNumber(item.createTime);
    const publishedAtEpochMs =
      createTimeRaw !== null && createTimeRaw > 0
        ? createTimeRaw > 1_000_000_000_000
          ? Math.round(createTimeRaw)
          : Math.round(createTimeRaw * 1000)
        : null;

    const stats = isRecord(item.stats) ? item.stats : null;
    const statsV2 = isRecord(item.statsV2) ? item.statsV2 : null;
    const readStat = (key: string): number | null => {
      const v1 = stats ? stats[key] : undefined;
      const v2 = statsV2 ? statsV2[key] : undefined;
      const raw = v1 ?? v2;
      if (typeof raw === 'number' || typeof raw === 'string') {
        return parseHumanCount(raw);
      }
      return null;
    };

    const likesCount = readStat('diggCount');
    const commentsCount = readStat('commentCount');
    const sharesCount = readStat('shareCount');
    const viewsCount = readStat('playCount');
    const contentText = extractTikTokContent(item);
    const postType: PostTypeLabel = isPhoto ? '图文' : '短视频';
    const originType = classifyTikTokOrigin(item);
    const isPinned = item.isPinnedItem === true;

    const existing = postsById.get(postId);
    if (!existing) {
      postsById.set(postId, {
        key: postId,
        orderIndex: orderCounter++,
        postId,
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
        authorId,
        authorName,
        authorUniqueId,
        isPinned,
        fromAuthorTimeline,
        rawPacketSource,
      });
      return;
    }

    if (authorUniqueId && !existing.authorUniqueId) {
      existing.authorUniqueId = authorUniqueId;
      existing.postUrl = postUrl;
    }
    if (!existing.authorId && authorId) existing.authorId = authorId;
    if (!existing.authorName && authorName) existing.authorName = authorName;
    if (existing.publishedAtEpochMs === null && publishedAtEpochMs !== null) {
      existing.publishedAtEpochMs = publishedAtEpochMs;
    }
    for (const img of imageUrls) {
      if (!existing.imageUrls.includes(img)) existing.imageUrls.push(img);
    }
    if (likesCount !== null && (existing.likesCount === null || likesCount > existing.likesCount)) {
      existing.likesCount = likesCount;
    }
    if (
      commentsCount !== null &&
      (existing.commentsCount === null || commentsCount > existing.commentsCount)
    ) {
      existing.commentsCount = commentsCount;
    }
    if (
      sharesCount !== null &&
      (existing.sharesCount === null || sharesCount > existing.sharesCount)
    ) {
      existing.sharesCount = sharesCount;
    }
    if (viewsCount !== null && (existing.viewsCount === null || viewsCount > existing.viewsCount)) {
      existing.viewsCount = viewsCount;
    }
    if (contentText.length > existing.contentText.length) {
      existing.contentText = contentText;
    }
    if (isPhoto) existing.postType = '图文';
    if (isPinned) existing.isPinned = true;
    if (fromAuthorTimeline) existing.fromAuthorTimeline = true;
  };

  return {
    ingestJsonObject(payload: unknown, rawPacketSource: string, packetUrl = ''): void {
      if (!isRecord(payload)) return;

      const isPostItemList = packetUrl.includes('/api/post/item_list');
      if (Array.isArray(payload.itemList)) {
        if (typeof payload.hasMore === 'boolean' && (isPostItemList || mode === 'profile')) {
          listHasMore = payload.hasMore;
        }
        for (const item of payload.itemList) {
          if (isTikTokItemLike(item)) {
            mergeItem(item, rawPacketSource, isPostItemList);
          }
        }
      }

      if (isRecord(payload.itemInfo) && isTikTokItemLike(payload.itemInfo.itemStruct)) {
        mergeItem(payload.itemInfo.itemStruct, rawPacketSource, false);
      }

      if (isRecord(payload.__DEFAULT_SCOPE__)) {
        const scope = payload.__DEFAULT_SCOPE__;
        const detail = scope['webapp.video-detail'];
        if (
          isRecord(detail) &&
          isRecord(detail.itemInfo) &&
          isTikTokItemLike(detail.itemInfo.itemStruct)
        ) {
          mergeItem(detail.itemInfo.itemStruct, rawPacketSource, false);
        }
        for (const [k, val] of Object.entries(scope)) {
          if (!isRecord(val)) continue;
          if (Array.isArray(val.itemList)) {
            const fromTimeline = k.includes('user-post') || k.includes('user-detail');
            if (typeof val.hasMore === 'boolean' && fromTimeline) {
              listHasMore = val.hasMore;
            }
            for (const item of val.itemList) {
              if (isTikTokItemLike(item)) {
                mergeItem(item, rawPacketSource, fromTimeline);
              }
            }
          }
        }
      }

      if (isRecord(payload.ItemModule)) {
        const userModule =
          isRecord(payload.UserModule) && isRecord(payload.UserModule.users)
            ? payload.UserModule.users
            : undefined;
        for (const val of Object.values(payload.ItemModule)) {
          if (isTikTokItemLike(val)) {
            mergeItem(val, rawPacketSource, mode === 'profile', userModule);
          }
        }
      }
    },

    ingestUniversalDataText(scriptText: string): number {
      const trimmed = scriptText.trim();
      if (!trimmed || !trimmed.startsWith('{')) return 0;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        this.ingestJsonObject(parsed, 'tt_universal_rehydration');
        return 1;
      } catch {
        return 0;
      }
    },

    ingestSigiStateText(scriptText: string): number {
      const trimmed = scriptText.trim();
      if (!trimmed || !trimmed.startsWith('{')) return 0;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        this.ingestJsonObject(parsed, 'tt_sigi_state');
        return 1;
      } catch {
        return 0;
      }
    },

    hasMore(): boolean | null {
      return listHasMore;
    },

    finalize(): ParsedTikTokPost[] {
      const nowMs = Date.now();
      const ordered = [...postsById.values()].sort((a, b) => a.orderIndex - b.orderIndex);
      return ordered.map((item) => ({
        platform: 'tiktok',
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
        editedStatus: '无法识别',
        authorId: item.authorId,
        authorName: item.authorName,
        sourceType: mode,
        sourceUrl,
        rawPacketSource: item.rawPacketSource,
        capturedAtMs: nowMs,
        isPinned: item.isPinned,
        fromAuthorTimeline: item.fromAuthorTimeline,
        authorUniqueId: item.authorUniqueId,
      }));
    },
  };
}

export function filterTikTokPostsForTarget<T extends ParsedTikTokPost>(
  posts: readonly T[],
  targetUrl: string,
  mode: ExportMode,
  resolvedPageUrl?: string,
): T[] {
  if (mode === 'single' || mode === 'batch') {
    const targetId =
      extractTikTokItemIdFromUrl(targetUrl) ??
      (resolvedPageUrl ? extractTikTokItemIdFromUrl(resolvedPageUrl) : null);
    if (targetId) {
      const matched = posts.filter((p) => p.postId === targetId);
      return matched;
    }
    const first = posts[0];
    return first ? [first] : [];
  }

  const targetUser = (
    extractTikTokUsernameFromUrl(targetUrl) ??
    (resolvedPageUrl ? extractTikTokUsernameFromUrl(resolvedPageUrl) : null)
  )?.toLowerCase();
  const timelinePosts = posts.filter((p) => p.fromAuthorTimeline);
  if (targetUser) {
    const matched = posts.filter(
      (p) =>
        p.authorUniqueId.toLowerCase() === targetUser ||
        p.authorName.toLowerCase() === targetUser ||
        (p.fromAuthorTimeline &&
          (!p.authorUniqueId || p.authorUniqueId.toLowerCase() === targetUser)),
    );
    if (matched.length > 0) return matched;
  }
  if (timelinePosts.length > 0) return timelinePosts;
  return [];
}
