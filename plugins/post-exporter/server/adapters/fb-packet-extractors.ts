import { parseSafeRemoteHttpUrl } from '../../../../src/shared/plugin-sdk.js';

export interface FeedbackAggregate {
  likesCount: number | null;
  commentsCount: number | null;
  sharesCount: number | null;
  viewsCount?: number | null;
}

const FB_MEDIA_HINT_CDN_SUFFIXES = ['fbcdn.net', 'facebook.com', 'fbsbx.com'] as const;
const MAX_FB_MEDIA_HINT_LEN = 2048;

export function sanitizeFbMediaHintUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_FB_MEDIA_HINT_LEN) return null;
  const parsed = parseSafeRemoteHttpUrl(trimmed);
  if (!parsed || parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return null;
  const allowed = FB_MEDIA_HINT_CDN_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
  return allowed ? parsed.href : null;
}

export function extractFbMediaHintFromNode(node: unknown, depth = 0): string | null {
  if (depth > 4 || !isRecord(node)) return null;
  const directHint = sanitizeFbMediaHintUrl(node.__wb_media_hint_url);
  if (directHint) return directHint;

  for (const field of [
    'browser_native_hd_url',
    'browser_native_sd_url',
    'playable_url_quality_hd',
    'playable_url',
  ] as const) {
    const hit = sanitizeFbMediaHintUrl(node[field]);
    if (hit) return hit;
  }

  if (Array.isArray(node.progressive_urls)) {
    let sdFallback: string | null = null;
    for (const item of node.progressive_urls) {
      if (!isRecord(item)) continue;
      const candidate = sanitizeFbMediaHintUrl(item.progressive_url);
      if (!candidate) continue;
      const meta = isRecord(item.metadata) ? item.metadata : null;
      const quality = asString(meta?.quality)?.toUpperCase() ?? '';
      if (quality === 'HD') return candidate;
      if (!sdFallback) sdFallback = candidate;
    }
    if (sdFallback) return sdFallback;
  }

  for (const nestedKey of [
    'videoDeliveryLegacyFields',
    'videoDeliveryResponseFragment',
    'videoDeliveryResponseResult',
    'playback_video',
  ] as const) {
    const nested = node[nestedKey];
    if (isRecord(nested)) {
      const hit = extractFbMediaHintFromNode(nested, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function asNonEmptyString(value: unknown): string | null {
  const s = asString(value);
  if (!s) return null;
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

export function asNonNegInt(value: unknown): number | null {
  const n = asInt(value);
  return n !== null && n >= 0 ? n : null;
}

export function parseCompactCount(value: unknown): number | null {
  const direct = asNonNegInt(value);
  if (direct !== null) return direct;
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/,/g, '');
  const m = /^(\d+(?:\.\d+)?)\s*([KkMmWw万]?)$/.exec(clean);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base < 0) return null;
  const suffix = (m[2] ?? '').toUpperCase();
  if (suffix === 'K') return Math.round(base * 1_000);
  if (suffix === 'M') return Math.round(base * 1_000_000);
  if (suffix === 'W' || suffix === '万') return Math.round(base * 10_000);
  return Math.round(base);
}

export function decodeFeedbackPfbid(feedbackId: string | null): string | null {
  if (!feedbackId) return null;
  try {
    const decoded = Buffer.from(feedbackId, 'base64').toString('utf8');
    if (decoded.startsWith('feedback:')) {
      const rest = decoded.slice('feedback:'.length).trim();
      return rest.length > 0 ? rest : null;
    }
  } catch {
    // Ignore non-base64 feedback ids
  }
  return null;
}

export function parseTrackingJson(raw: unknown): JsonRecord | null {
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function collectFeedbackFromNode(
  node: JsonRecord,
  feedbackMap: Map<string, FeedbackAggregate>,
): void {
  const fbId = asNonEmptyString(node.id);
  if (!fbId) return;

  const existing = feedbackMap.get(fbId) ?? {
    likesCount: null,
    commentsCount: null,
    sharesCount: null,
    viewsCount: null,
  };

  let likes = existing.likesCount;
  if (isRecord(node.reaction_count)) {
    const c = asNonNegInt(node.reaction_count.count);
    if (c !== null) likes = c;
  }
  if (likes === null && isRecord(node.likers)) {
    const c = asNonNegInt(node.likers.count);
    if (c !== null) likes = c;
  }
  if (likes === null && isRecord(node.unified_reactors)) {
    const c = asNonNegInt(node.unified_reactors.count);
    if (c !== null) likes = c;
  }
  if (likes === null && isRecord(node.top_reactions)) {
    const edges = asArray(node.top_reactions.edges);
    if (edges.length > 0) {
      let sum = 0;
      let sawCount = false;
      for (const edge of edges) {
        if (!isRecord(edge)) continue;
        const c = asNonNegInt(edge.reaction_count);
        if (c !== null) {
          sum += c;
          sawCount = true;
        }
      }
      if (sawCount) likes = sum;
    }
  }

  let comments = existing.commentsCount;
  if (
    isRecord(node.comment_rendering_instance) &&
    isRecord(node.comment_rendering_instance.comments)
  ) {
    const c = asNonNegInt(node.comment_rendering_instance.comments.total_count);
    if (c !== null) comments = c;
  }
  if (comments === null) {
    const c = asNonNegInt(node.total_comment_count);
    if (c !== null) comments = c;
  }

  let shares = existing.sharesCount;
  if (isRecord(node.share_count)) {
    const c = asNonNegInt(node.share_count.count);
    if (c !== null) shares = c;
  }
  if (shares === null && node.share_count_reduced !== undefined) {
    const c = parseCompactCount(node.share_count_reduced);
    if (c !== null) shares = c;
  }

  let views = existing.viewsCount ?? null;
  const fbViews =
    asNonNegInt(node.video_view_count) ??
    asNonNegInt(node.play_count) ??
    parseCompactCount(node.video_view_count_reduced) ??
    parseCompactCount(node.play_count_reduced);
  if (fbViews !== null && (views === null || fbViews > views)) {
    views = fbViews;
  }

  if (likes !== null || comments !== null || shares !== null || views !== null) {
    feedbackMap.set(fbId, {
      likesCount: likes,
      commentsCount: comments,
      sharesCount: shares,
      viewsCount: views,
    });
  }
}

export function walkFeedbacks(node: unknown, feedbackMap: Map<string, FeedbackAggregate>): void {
  if (Array.isArray(node)) {
    for (const item of node) walkFeedbacks(item, feedbackMap);
    return;
  }
  if (!isRecord(node)) return;

  const id = asNonEmptyString(node.id);
  const looksLikeFeedback =
    node.__typename === 'Feedback' ||
    (id !== null && id.startsWith('ZmVlZGJhY2s6')) ||
    node.reaction_count !== undefined ||
    node.likers !== undefined ||
    node.unified_reactors !== undefined ||
    node.comment_rendering_instance !== undefined ||
    node.total_comment_count !== undefined ||
    node.share_count !== undefined ||
    node.share_count_reduced !== undefined ||
    node.video_view_count !== undefined ||
    node.play_count !== undefined;

  if (looksLikeFeedback && id) {
    collectFeedbackFromNode(node, feedbackMap);
  }

  for (const val of Object.values(node)) {
    if (val !== null && typeof val === 'object') {
      walkFeedbacks(val, feedbackMap);
    }
  }
}

export function pushUniqueUrl(list: string[], url: string | null): void {
  if (!url) return;
  const trimmed = url.trim();
  if (!trimmed || list.includes(trimmed)) return;
  list.push(trimmed);
}

export function extractUriFromMediaImage(obj: unknown): string | null {
  if (!isRecord(obj)) return null;
  return asNonEmptyString(obj.uri) ?? asNonEmptyString(obj.url);
}

export function extractMediaHints(
  media: JsonRecord,
  outImages: string[],
  outUrls: string[],
  outVideoIds: string[],
): {
  isReel: boolean;
  isLive: boolean;
  isVideo: boolean;
  isPhoto: boolean;
  ownerId: string | null;
  ownerName: string | null;
  viewsCount: number | null;
  mediaHintUrl: string | null;
} {
  const typename = asString(media.__typename);
  const mediaId = asNonEmptyString(media.id);
  if (mediaId) outVideoIds.push(mediaId);

  const shareableUrl = asNonEmptyString(media.shareable_url);
  const permalinkUrl = asNonEmptyString(media.permalink_url);
  if (permalinkUrl) outUrls.push(permalinkUrl);
  if (shareableUrl) outUrls.push(shareableUrl);

  pushUniqueUrl(outImages, asNonEmptyString(media.first_frame_thumbnail));
  if (isRecord(media.preferred_thumbnail)) {
    pushUniqueUrl(outImages, extractUriFromMediaImage(media.preferred_thumbnail.image));
  }
  pushUniqueUrl(outImages, extractUriFromMediaImage(media.photo_image));
  pushUniqueUrl(outImages, extractUriFromMediaImage(media.image));
  pushUniqueUrl(outImages, extractUriFromMediaImage(media.large_share_image));
  pushUniqueUrl(outImages, extractUriFromMediaImage(media.thumbnailImage));

  let ownerId: string | null = null;
  let ownerName: string | null = null;
  if (isRecord(media.owner)) {
    ownerId = asNonEmptyString(media.owner.id);
    ownerName = asNonEmptyString(media.owner.name);
  }

  const viewsCount =
    asNonNegInt(media.video_view_count) ??
    asNonNegInt(media.play_count) ??
    parseCompactCount(media.play_count_reduced);

  const isLive = media.is_live_streaming === true;
  const isVideo = typename === 'Video';
  const isPhoto =
    typename === 'Photo' ||
    media.photo_image !== undefined ||
    media.image !== undefined ||
    media.large_share_image !== undefined;
  const isReel =
    Boolean(shareableUrl?.includes('/reel/')) || Boolean(permalinkUrl?.includes('/reel/'));
  const mediaHintUrl = extractFbMediaHintFromNode(media);

  return { isReel, isLive, isVideo, isPhoto, ownerId, ownerName, viewsCount, mediaHintUrl };
}

export function extractAttachmentsDetails(attachments: unknown): {
  imageUrls: string[];
  candidateUrls: string[];
  videoIds: string[];
  hasReel: boolean;
  hasLive: boolean;
  hasVideo: boolean;
  hasPhoto: boolean;
  hasExternalLink: boolean;
  fallbackText: string | null;
  fallbackIsReshare: boolean | null;
  fallbackOwnerId: string | null;
  fallbackOwnerName: string | null;
  fallbackCreationTimeSec: number | null;
  fallbackFeedbackId: string | null;
  fallbackViewsCount: number | null;
  mediaHintUrl: string | null;
} {
  const imageUrls: string[] = [];
  const candidateUrls: string[] = [];
  const videoIds: string[] = [];
  let hasReel = false;
  let hasLive = false;
  let hasVideo = false;
  let hasPhoto = false;
  let hasExternalLink = false;
  let fallbackText: string | null = null;
  let fallbackIsReshare: boolean | null = null;
  let fallbackOwnerId: string | null = null;
  let fallbackOwnerName: string | null = null;
  let fallbackCreationTimeSec: number | null = null;
  let fallbackFeedbackId: string | null = null;
  let fallbackViewsCount: number | null = null;
  let mediaHintUrl: string | null = null;
  const bumpViews = (v: number | null) => {
    if (v !== null && (fallbackViewsCount === null || v > fallbackViewsCount)) {
      fallbackViewsCount = v;
    }
  };

  for (const rawAtt of asArray(attachments)) {
    if (!isRecord(rawAtt)) continue;
    if (isRecord(rawAtt.media)) {
      const m = extractMediaHints(rawAtt.media, imageUrls, candidateUrls, videoIds);
      hasReel = hasReel || m.isReel;
      hasLive = hasLive || m.isLive;
      hasVideo = hasVideo || m.isVideo;
      hasPhoto = hasPhoto || m.isPhoto;
      if (!fallbackOwnerId && m.ownerId) fallbackOwnerId = m.ownerId;
      if (!fallbackOwnerName && m.ownerName) fallbackOwnerName = m.ownerName;
      if (!mediaHintUrl && m.mediaHintUrl) mediaHintUrl = m.mediaHintUrl;
      bumpViews(m.viewsCount);
    }

    const styles = isRecord(rawAtt.styles) ? rawAtt.styles : null;
    const styleAttachment = styles && isRecord(styles.attachment) ? styles.attachment : null;
    const targetsToInspect: JsonRecord[] = [];
    if (styleAttachment) targetsToInspect.push(styleAttachment);
    targetsToInspect.push(rawAtt);

    for (const target of targetsToInspect) {
      if (isRecord(target.media)) {
        const m = extractMediaHints(target.media, imageUrls, candidateUrls, videoIds);
        hasReel = hasReel || m.isReel;
        hasLive = hasLive || m.isLive;
        hasVideo = hasVideo || m.isVideo;
        hasPhoto = hasPhoto || m.isPhoto;
        if (!fallbackOwnerId && m.ownerId) fallbackOwnerId = m.ownerId;
        if (!fallbackOwnerName && m.ownerName) fallbackOwnerName = m.ownerName;
        if (!mediaHintUrl && m.mediaHintUrl) mediaHintUrl = m.mediaHintUrl;
        bumpViews(m.viewsCount);
      }

      if (isRecord(target.all_subattachments)) {
        for (const subNode of asArray(target.all_subattachments.nodes)) {
          if (isRecord(subNode) && isRecord(subNode.media)) {
            const m = extractMediaHints(subNode.media, imageUrls, candidateUrls, videoIds);
            hasReel = hasReel || m.isReel;
            hasLive = hasLive || m.isLive;
            hasVideo = hasVideo || m.isVideo;
            hasPhoto = hasPhoto || m.isPhoto;
            if (!mediaHintUrl && m.mediaHintUrl) mediaHintUrl = m.mediaHintUrl;
          }
        }
      }

      for (const styleInfo of asArray(target.style_infos)) {
        if (!isRecord(styleInfo)) continue;
        const siType = asString(styleInfo.__typename);
        if (siType?.includes('FbShorts') || siType?.includes('FBShorts')) {
          hasReel = true;
        }
        if (isRecord(styleInfo.fb_shorts_story)) {
          const shorts = styleInfo.fb_shorts_story;
          if (!fallbackText && isRecord(shorts.message)) {
            fallbackText = asNonEmptyString(shorts.message.text);
          }
          if (fallbackIsReshare === null && typeof shorts.is_reshare === 'boolean') {
            fallbackIsReshare = shorts.is_reshare;
          }
          if (fallbackCreationTimeSec === null) {
            fallbackCreationTimeSec = asNonNegInt(shorts.creation_time);
          }
          if (isRecord(shorts.feedback) && !fallbackFeedbackId) {
            fallbackFeedbackId = asNonEmptyString(shorts.feedback.id);
          }
          const inner = extractAttachmentsDetails(shorts.attachments);
          for (const u of inner.imageUrls) pushUniqueUrl(imageUrls, u);
          for (const u of inner.candidateUrls) pushUniqueUrl(candidateUrls, u);
          for (const vid of inner.videoIds) {
            if (!videoIds.includes(vid)) videoIds.push(vid);
          }
          hasReel = hasReel || inner.hasReel;
          hasLive = hasLive || inner.hasLive;
          hasVideo = hasVideo || inner.hasVideo;
          hasPhoto = hasPhoto || inner.hasPhoto;
          hasExternalLink = hasExternalLink || inner.hasExternalLink;
          if (!mediaHintUrl && inner.mediaHintUrl) mediaHintUrl = inner.mediaHintUrl;
        }
        if (isRecord(styleInfo.containing_story)) {
          const cs = styleInfo.containing_story;
          if (isRecord(cs.feedback) && !fallbackFeedbackId) {
            fallbackFeedbackId = asNonEmptyString(cs.feedback.id);
          }
          const inner = extractAttachmentsDetails(cs.attachments);
          for (const u of inner.imageUrls) pushUniqueUrl(imageUrls, u);
          for (const u of inner.candidateUrls) pushUniqueUrl(candidateUrls, u);
          for (const vid of inner.videoIds) {
            if (!videoIds.includes(vid)) videoIds.push(vid);
          }
          hasReel = hasReel || inner.hasReel;
          hasLive = hasLive || inner.hasLive;
          hasVideo = hasVideo || inner.hasVideo;
          hasPhoto = hasPhoto || inner.hasPhoto;
          if (!mediaHintUrl && inner.mediaHintUrl) mediaHintUrl = inner.mediaHintUrl;
        }
      }

      if (
        asString(target.__typename)?.includes('ExternalWebLink') ||
        (styles && asString(styles.__typename)?.includes('External')) ||
        (isRecord(target.target) && asString(target.target.__typename)?.includes('ExternalUrl'))
      ) {
        hasExternalLink = true;
      }
    }
  }

  return {
    imageUrls,
    candidateUrls,
    videoIds,
    hasReel,
    hasLive,
    hasVideo,
    hasPhoto,
    hasExternalLink,
    fallbackText,
    fallbackIsReshare,
    fallbackOwnerId,
    fallbackOwnerName,
    fallbackCreationTimeSec,
    fallbackFeedbackId,
    fallbackViewsCount,
    mediaHintUrl,
  };
}
