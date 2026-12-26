import type { PostTypeLabel, UnifiedPostRecord } from '../../../../src/shared/plugin-sdk.js';
import type { ExportMode } from '../types.js';
import {
  asArray,
  asFiniteNumber,
  asNonEmptyString,
  extractAssignedJsonObject,
  isRecord,
  parseHumanCount,
  parseRelativeTimeTextToEpochMs,
} from './shared-helpers.js';

export interface YtChannelCandidateStub {
  readonly videoId: string;
  readonly postUrl: string;
  readonly isShort: boolean;
  readonly title: string;
  readonly imageUrls: readonly string[];
  readonly viewsCount: number | null;
  readonly approxPublishedAtEpochMs: number | null;
  readonly authorId: string;
  readonly authorName: string;
}

export function extractYtVideoIdFromUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const vParam = asNonEmptyString(parsed.searchParams.get('v'));
    if (vParam) return vParam;
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      if (seg) return seg;
    }
    const m = /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
    if (m?.[1]) return m[1];
  } catch {
    const m = /(?:v=|youtu\.be\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{6,})/.exec(targetUrl);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function normalizeYtTargetUrl(targetUrl: string, mode: ExportMode): string {
  if (mode !== 'profile') return targetUrl;
  try {
    const parsed = new URL(targetUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/featured$/i.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(/\/featured$/i, '/videos');
      return parsed.toString();
    }
    if (
      /^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)$/i.test(cleanPath) &&
      !cleanPath.endsWith('/videos')
    ) {
      parsed.pathname = `${cleanPath}/videos`;
      return parsed.toString();
    }
  } catch {
    // Keep original URL if malformed
  }
  return targetUrl;
}

function readYtText(node: unknown): string {
  if (typeof node === 'string') return node.trim();
  if (!isRecord(node)) return '';
  const simple = asNonEmptyString(node.simpleText);
  if (simple) return simple;
  const content = asNonEmptyString(node.content);
  if (content) return content;
  const runs = asArray(node.runs)
    .filter(isRecord)
    .map((r) => (typeof r.text === 'string' ? r.text : ''))
    .join('')
    .trim();
  if (runs) return runs;
  const accessibility = isRecord(node.accessibility)
    ? isRecord(node.accessibility.accessibilityData)
      ? asNonEmptyString(node.accessibility.accessibilityData.label)
      : null
    : null;
  return accessibility ?? '';
}

function sortAndDedupeThumbnails(sources: unknown[]): string[] {
  const candidates: Array<{ url: string; area: number }> = [];
  for (const item of sources) {
    if (!isRecord(item)) continue;
    const url = asNonEmptyString(item.url);
    if (!url) continue;
    const w = asFiniteNumber(item.width) ?? 0;
    const h = asFiniteNumber(item.height) ?? 0;
    candidates.push({ url, area: w * h });
  }
  candidates.sort((a, b) => b.area - a.area);
  const out: string[] = [];
  for (const c of candidates) {
    if (!out.includes(c.url)) out.push(c.url);
  }
  return out;
}

const YT_AD_NODE_KEYS = [
  'adSlotRenderer',
  'promotedVideoRenderer',
  'inFeedAdLayoutRenderer',
  'displayAdRenderer',
  'compactPromotedVideoRenderer',
  'promotedSparklesWebRenderer',
  'promotedSparklesTextSearchRenderer',
  'bannerPromoRenderer',
  'statementBannerRenderer',
  'mealbarPromoRenderer',
] as const;

function isYtAdContainer(obj: Record<string, unknown>): boolean {
  for (const key of YT_AD_NODE_KEYS) {
    if (obj[key] !== undefined && obj[key] !== null) return true;
  }
  return false;
}

export function buildCanonicalYtThumbnails(videoId: string, sources: unknown[]): string[] {
  const cleanId = videoId.trim();
  const parsed = sortAndDedupeThumbnails(sources);
  if (!cleanId) return parsed;
  const canonicalHq = `https://i.ytimg.com/vi/${encodeURIComponent(cleanId)}/hqdefault.jpg`;
  const cleanOwnJpegs = parsed.filter(
    (u) =>
      u.includes(`/vi/${cleanId}/`) &&
      !/[?&]sqp=/i.test(u) &&
      /\.(?:jpg|jpeg)(?:\?|$)/i.test(u) &&
      u !== canonicalHq,
  );
  // Always put clean deterministic JPEG first so YouTube ?sqp= AVIF and ad/expiring thumbnails never break OCR or Sheets
  return [canonicalHq, ...cleanOwnJpegs];
}

function walkYtTree(
  root: unknown,
  visitor: (obj: Record<string, unknown>) => void,
  seen = new Set<object>(),
  depth = 0,
): void {
  if (!root || typeof root !== 'object' || depth > 50 || seen.has(root)) return;
  seen.add(root);
  if (Array.isArray(root)) {
    for (const item of root) walkYtTree(item, visitor, seen, depth + 1);
    return;
  }
  if (!isRecord(root)) return;
  if (isYtAdContainer(root)) return;
  visitor(root);
  for (const val of Object.values(root)) {
    if (val && typeof val === 'object') {
      walkYtTree(val, visitor, seen, depth + 1);
    }
  }
}

function extractYtLikesFromInitialData(roots: readonly unknown[]): number | null {
  let found: number | null = null;
  for (const root of roots) {
    if (!root) continue;
    walkYtTree(root, (obj) => {
      if (found !== null) return;
      if (isRecord(obj.segmentedLikeDislikeButtonViewModel)) {
        const vm = obj.segmentedLikeDislikeButtonViewModel;
        const inner = isRecord(vm.likeButtonViewModel)
          ? isRecord(vm.likeButtonViewModel.likeButtonViewModel)
            ? vm.likeButtonViewModel.likeButtonViewModel
            : vm.likeButtonViewModel
          : null;
        const toggle =
          inner && isRecord(inner.toggleButtonViewModel)
            ? isRecord(inner.toggleButtonViewModel.toggleButtonViewModel)
              ? inner.toggleButtonViewModel.toggleButtonViewModel
              : inner.toggleButtonViewModel
            : null;
        const defBtn =
          toggle && isRecord(toggle.defaultButtonViewModel)
            ? isRecord(toggle.defaultButtonViewModel.buttonViewModel)
              ? toggle.defaultButtonViewModel.buttonViewModel
              : toggle.defaultButtonViewModel
            : null;
        if (defBtn) {
          const titleCount = parseHumanCount(asNonEmptyString(defBtn.title));
          if (titleCount !== null) {
            found = titleCount;
            return;
          }
          const a11yCount = parseHumanCount(asNonEmptyString(defBtn.accessibilityText));
          if (a11yCount !== null) {
            found = a11yCount;
            return;
          }
        }
      }

      if (isRecord(obj.factoidRenderer)) {
        const label = readYtText(obj.factoidRenderer.label).toLowerCase();
        if (label === '赞' || label === 'likes' || label === 'like') {
          const valCount = parseHumanCount(readYtText(obj.factoidRenderer.value));
          if (valCount !== null) {
            found = valCount;
            return;
          }
        }
      }

      if (isRecord(obj.toggleButtonRenderer) && isRecord(obj.toggleButtonRenderer.defaultIcon)) {
        const iconType = asNonEmptyString(obj.toggleButtonRenderer.defaultIcon.iconType);
        if (iconType === 'LIKE') {
          const count = parseHumanCount(readYtText(obj.toggleButtonRenderer.defaultText));
          if (count !== null) {
            found = count;
          }
        }
      }
    });
    if (found !== null) return found;
  }
  return found;
}

function extractCommentCountFromReelActionBar(roots: readonly unknown[]): number | null {
  let found: number | null = null;
  for (const root of roots) {
    if (!root) continue;
    walkYtTree(root, (obj) => {
      if (found !== null) return;
      if (!isRecord(obj.reelActionBarViewModel)) return;
      const bar = obj.reelActionBarViewModel;
      for (const entry of asArray(bar.buttonViewModels)) {
        if (found !== null || !isRecord(entry)) continue;
        const btn = isRecord(entry.buttonViewModel) ? entry.buttonViewModel : entry;
        const iconName = (asNonEmptyString(btn.iconName) ?? '').toLowerCase();
        const targetId = (asNonEmptyString(btn.targetId) ?? '').toLowerCase();
        const a11yId = (asNonEmptyString(btn.accessibilityId) ?? '').toLowerCase();
        const a11yText = asNonEmptyString(btn.accessibilityText) ?? '';
        const looksLikeCommentBtn =
          iconName.includes('comment') ||
          targetId.includes('comment') ||
          a11yId.includes('comment') ||
          /\bcomments?\b|评论/i.test(a11yText);
        if (!looksLikeCommentBtn) continue;
        const count = parseHumanCount(asNonEmptyString(btn.title)) ?? parseHumanCount(a11yText);
        if (count !== null) {
          found = count;
          return;
        }
      }
    });
    if (found !== null) return found;
  }
  return found;
}

function extractYtCommentsFromPayloads(roots: readonly unknown[]): number | null {
  let found: number | null = null;
  for (const root of roots) {
    if (!root) continue;
    walkYtTree(root, (obj) => {
      if (found !== null) return;
      if (isRecord(obj.commentsEntryPointHeaderRenderer)) {
        const count = parseHumanCount(
          readYtText(obj.commentsEntryPointHeaderRenderer.commentCount),
        );
        if (count !== null) {
          found = count;
          return;
        }
      }
      if (isRecord(obj.commentsHeaderRenderer)) {
        const count =
          parseHumanCount(readYtText(obj.commentsHeaderRenderer.commentsCount)) ??
          parseHumanCount(readYtText(obj.commentsHeaderRenderer.countText));
        if (count !== null) {
          found = count;
          return;
        }
      }
      if (
        obj.targetId === 'engagement-panel-comments-section' ||
        obj.panelIdentifier === 'engagement-panel-comments-section'
      ) {
        walkYtTree(obj, (sub) => {
          if (found !== null) return;
          if (isRecord(sub.engagementPanelTitleHeaderRenderer)) {
            const count = parseHumanCount(
              readYtText(sub.engagementPanelTitleHeaderRenderer.contextualInfo),
            );
            if (count !== null) {
              found = count;
            }
          }
        });
      }
    });
    if (found !== null) return found;
  }
  return extractCommentCountFromReelActionBar(roots);
}

export function extractYtHasCaptions(ytPlayer: unknown): boolean {
  if (!isRecord(ytPlayer)) return false;
  if (typeof ytPlayer.hasCaptions === 'boolean') return ytPlayer.hasCaptions;
  if (
    isRecord(ytPlayer.captions) &&
    isRecord(ytPlayer.captions.playerCaptionsTracklistRenderer) &&
    Array.isArray(ytPlayer.captions.playerCaptionsTracklistRenderer.captionTracks)
  ) {
    return ytPlayer.captions.playerCaptionsTracklistRenderer.captionTracks.length > 0;
  }
  return false;
}

export function extractYtBrowseContinuationToken(payload: unknown): string | null {
  let token: string | null = null;
  walkYtTree(payload, (obj) => {
    if (token !== null) return;
    if (!isRecord(obj.continuationItemRenderer)) return;
    const cir = obj.continuationItemRenderer;
    const endpoint = isRecord(cir.continuationEndpoint) ? cir.continuationEndpoint : null;
    const cmd =
      endpoint && isRecord(endpoint.continuationCommand) ? endpoint.continuationCommand : null;
    const nextTok = cmd ? asNonEmptyString(cmd.token) : null;
    if (nextTok) {
      token = nextTok;
    }
  });
  return token;
}

function buildYtContentText(title: string, description: string): string {
  const t = title.trim();
  const d = description.trim();
  if (t && d) {
    if (d.startsWith(t)) return d;
    return `${t}\n\n${d}`;
  }
  return d || t;
}

export function parseYtWatchPayloads(input: {
  readonly ytPlayer: unknown;
  readonly ytInitialData: unknown;
  readonly nextPayloads?: readonly unknown[];
  readonly targetUrl: string;
  readonly mode: ExportMode;
  readonly sourceUrl?: string;
  readonly rawPacketSource?: string;
}): UnifiedPostRecord | null {
  const player = isRecord(input.ytPlayer) ? input.ytPlayer : null;
  const videoDetails = player && isRecord(player.videoDetails) ? player.videoDetails : null;
  const microformat =
    player && isRecord(player.microformat) && isRecord(player.microformat.playerMicroformatRenderer)
      ? player.microformat.playerMicroformatRenderer
      : null;

  if (!videoDetails && !microformat) {
    return null;
  }

  const postId =
    (videoDetails ? asNonEmptyString(videoDetails.videoId) : null) ??
    (microformat ? asNonEmptyString(microformat.externalVideoId) : null) ??
    extractYtVideoIdFromUrl(input.targetUrl);
  if (!postId) return null;

  const lengthSec = videoDetails ? asFiniteNumber(videoDetails.lengthSeconds) : null;
  const canonicalUrl = microformat ? asNonEmptyString(microformat.canonicalUrl) : null;
  const isShort =
    input.targetUrl.includes('/shorts/') ||
    Boolean(canonicalUrl?.includes('/shorts/')) ||
    (microformat?.isShortsEligible === true && lengthSec !== null && lengthSec <= 185);
  const isLive = videoDetails?.isLiveContent === true;
  const postType: PostTypeLabel = isLive ? '直播' : isShort ? '短视频' : '视频';

  const postUrl = isShort
    ? `https://www.youtube.com/shorts/${postId}`
    : (canonicalUrl ?? `https://www.youtube.com/watch?v=${postId}`);

  const dateStr =
    (microformat ? asNonEmptyString(microformat.publishDate) : null) ??
    (microformat ? asNonEmptyString(microformat.uploadDate) : null);
  let publishedAtEpochMs: number | null = null;
  let publishedAtIso: string | null = null;
  if (dateStr) {
    const parsedMs = Date.parse(dateStr);
    if (Number.isFinite(parsedMs)) {
      publishedAtEpochMs = parsedMs;
      publishedAtIso = new Date(parsedMs).toISOString();
    }
  }

  const thumbSources: unknown[] = [];
  if (videoDetails && isRecord(videoDetails.thumbnail)) {
    thumbSources.push(...asArray(videoDetails.thumbnail.thumbnails));
  }
  if (microformat && isRecord(microformat.thumbnail)) {
    thumbSources.push(...asArray(microformat.thumbnail.thumbnails));
  }
  const imageUrls = buildCanonicalYtThumbnails(postId, thumbSources);

  const extraRoots: unknown[] = [input.ytInitialData, ...(input.nextPayloads ?? [])];
  const likesCount =
    (microformat ? parseHumanCount(asNonEmptyString(microformat.likeCount)) : null) ??
    extractYtLikesFromInitialData(extraRoots);
  const commentsCount = extractYtCommentsFromPayloads(extraRoots);
  const viewsCount =
    (videoDetails ? parseHumanCount(asNonEmptyString(videoDetails.viewCount)) : null) ??
    (microformat ? parseHumanCount(asNonEmptyString(microformat.viewCount)) : null);

  const title =
    (videoDetails ? asNonEmptyString(videoDetails.title) : null) ??
    (microformat ? readYtText(microformat.title) : '') ??
    '';
  const description =
    (videoDetails ? asNonEmptyString(videoDetails.shortDescription) : null) ??
    (microformat ? readYtText(microformat.description) : '') ??
    '';
  const contentText = buildYtContentText(title, description);

  const authorId =
    (videoDetails ? asNonEmptyString(videoDetails.channelId) : null) ??
    (microformat ? asNonEmptyString(microformat.externalChannelId) : null) ??
    '';
  const authorName =
    (videoDetails ? asNonEmptyString(videoDetails.author) : null) ??
    (microformat ? asNonEmptyString(microformat.ownerChannelName) : null) ??
    '';

  return {
    platform: 'youtube',
    postId,
    postUrl,
    publishedAtIso,
    publishedAtEpochMs,
    imageUrls,
    hostedImageUrl: null,
    likesCount,
    commentsCount,
    sharesCount: null,
    viewsCount,
    contentText,
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType,
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId,
    authorName,
    sourceType: input.mode,
    sourceUrl: input.sourceUrl ?? input.targetUrl,
    rawPacketSource: input.rawPacketSource ?? 'yt_initial_player_response',
    capturedAtMs: Date.now(),
  };
}

export function parseYtWatchHtml(
  html: string,
  targetUrl: string,
  mode: ExportMode,
  sourceUrl?: string,
): UnifiedPostRecord | null {
  const ytPlayer =
    extractAssignedJsonObject(html, 'var ytInitialPlayerResponse =') ??
    extractAssignedJsonObject(html, 'ytInitialPlayerResponse =');
  const ytInitialData =
    extractAssignedJsonObject(html, 'var ytInitialData =') ??
    extractAssignedJsonObject(html, 'ytInitialData =');

  return parseYtWatchPayloads({
    ytPlayer,
    ytInitialData,
    targetUrl,
    mode,
    sourceUrl: sourceUrl ?? targetUrl,
    rawPacketSource: 'yt_watch_html',
  });
}

function parseLockupMetadataRows(
  metadataObj: unknown,
  nowMs: number,
): { viewsCount: number | null; approxPublishedAtEpochMs: number | null } {
  let viewsCount: number | null = null;
  let approxPublishedAtEpochMs: number | null = null;
  if (!isRecord(metadataObj) || !isRecord(metadataObj.contentMetadataViewModel)) {
    return { viewsCount, approxPublishedAtEpochMs };
  }
  for (const row of asArray(metadataObj.contentMetadataViewModel.metadataRows)) {
    if (!isRecord(row)) continue;
    for (const part of asArray(row.metadataParts)) {
      if (!isRecord(part)) continue;
      const label =
        asNonEmptyString(part.accessibilityLabel) ??
        (isRecord(part.text) ? asNonEmptyString(part.text.content) : null) ??
        '';
      if (!label) continue;
      const relTime = parseRelativeTimeTextToEpochMs(label, nowMs);
      if (relTime !== null && approxPublishedAtEpochMs === null) {
        approxPublishedAtEpochMs = relTime;
        continue;
      }
      if (
        viewsCount === null &&
        (/观看|views?|次|PLAY_ARROW/i.test(label) ||
          (isRecord(part.leadingIcon) && part.leadingIcon.name === 'PLAY_ARROW_OUTLINED'))
      ) {
        const parsed = parseHumanCount(label);
        if (parsed !== null) viewsCount = parsed;
      }
    }
  }
  return { viewsCount, approxPublishedAtEpochMs };
}

export function extractYtChannelListCandidates(
  payload: unknown,
  channelFallback: { readonly authorId: string; readonly authorName: string } = {
    authorId: '',
    authorName: '',
  },
  _sourceUrl = '',
  nowMs: number = Date.now(),
): {
  channelMeta: { authorId: string; authorName: string };
  candidates: YtChannelCandidateStub[];
} {
  let authorId = channelFallback.authorId;
  let authorName = channelFallback.authorName;

  if (
    isRecord(payload) &&
    isRecord(payload.metadata) &&
    isRecord(payload.metadata.channelMetadataRenderer)
  ) {
    const cm = payload.metadata.channelMetadataRenderer;
    authorId = asNonEmptyString(cm.externalId) ?? authorId;
    authorName = asNonEmptyString(cm.title) ?? authorName;
  }

  const byId = new Map<string, YtChannelCandidateStub>();
  const addCandidate = (stub: YtChannelCandidateStub) => {
    if (!stub.videoId || byId.has(stub.videoId)) return;
    byId.set(stub.videoId, stub);
  };

  walkYtTree(payload, (obj) => {
    if (isRecord(obj.lockupViewModel)) {
      const lvm = obj.lockupViewModel;
      const videoId = asNonEmptyString(lvm.contentId);
      if (!videoId) return;
      const cmdUrl =
        isRecord(lvm.rendererContext) &&
        isRecord(lvm.rendererContext.commandContext) &&
        isRecord(lvm.rendererContext.commandContext.onTap) &&
        isRecord(lvm.rendererContext.commandContext.onTap.innertubeCommand) &&
        isRecord(lvm.rendererContext.commandContext.onTap.innertubeCommand.commandMetadata) &&
        isRecord(
          lvm.rendererContext.commandContext.onTap.innertubeCommand.commandMetadata
            .webCommandMetadata,
        )
          ? asNonEmptyString(
              lvm.rendererContext.commandContext.onTap.innertubeCommand.commandMetadata
                .webCommandMetadata.url,
            )
          : null;
      const isShort = Boolean(cmdUrl?.includes('/shorts/'));
      const postUrl = isShort
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`;

      const metaVm =
        isRecord(lvm.metadata) && isRecord(lvm.metadata.lockupMetadataViewModel)
          ? lvm.metadata.lockupMetadataViewModel
          : null;
      const title =
        metaVm && isRecord(metaVm.title) ? (asNonEmptyString(metaVm.title.content) ?? '') : '';
      const sources =
        isRecord(lvm.contentImage) &&
        isRecord(lvm.contentImage.thumbnailViewModel) &&
        isRecord(lvm.contentImage.thumbnailViewModel.image)
          ? asArray(lvm.contentImage.thumbnailViewModel.image.sources)
          : [];
      const imageUrls = buildCanonicalYtThumbnails(videoId, sources);
      const { viewsCount, approxPublishedAtEpochMs } = parseLockupMetadataRows(
        metaVm?.metadata,
        nowMs,
      );

      addCandidate({
        videoId,
        postUrl,
        isShort,
        title,
        imageUrls,
        viewsCount,
        approxPublishedAtEpochMs,
        authorId,
        authorName,
      });
      return;
    }

    const legacyRenderer = isRecord(obj.videoRenderer)
      ? obj.videoRenderer
      : isRecord(obj.gridVideoRenderer)
        ? obj.gridVideoRenderer
        : isRecord(obj.playlistVideoRenderer)
          ? obj.playlistVideoRenderer
          : null;
    if (legacyRenderer) {
      const videoId = asNonEmptyString(legacyRenderer.videoId);
      if (!videoId) return;
      const title = readYtText(legacyRenderer.title);
      const thumbSources = isRecord(legacyRenderer.thumbnail)
        ? asArray(legacyRenderer.thumbnail.thumbnails)
        : [];
      const imageUrls = buildCanonicalYtThumbnails(videoId, thumbSources);
      const viewsCount = parseHumanCount(readYtText(legacyRenderer.viewCountText));
      const approxPublishedAtEpochMs = parseRelativeTimeTextToEpochMs(
        readYtText(legacyRenderer.publishedTimeText),
        nowMs,
      );
      addCandidate({
        videoId,
        postUrl: `https://www.youtube.com/watch?v=${videoId}`,
        isShort: false,
        title,
        imageUrls,
        viewsCount,
        approxPublishedAtEpochMs,
        authorId,
        authorName,
      });
      return;
    }

    if (isRecord(obj.shortsLockupViewModel)) {
      const svm = obj.shortsLockupViewModel;
      const navUrl =
        isRecord(svm.onTap) &&
        isRecord(svm.onTap.innertubeCommand) &&
        isRecord(svm.onTap.innertubeCommand.commandMetadata) &&
        isRecord(svm.onTap.innertubeCommand.commandMetadata.webCommandMetadata)
          ? asNonEmptyString(svm.onTap.innertubeCommand.commandMetadata.webCommandMetadata.url)
          : null;
      const videoId = navUrl ? extractYtVideoIdFromUrl(`https://www.youtube.com${navUrl}`) : null;
      if (!videoId) return;
      const title =
        isRecord(svm.overlayMetadata) && isRecord(svm.overlayMetadata.primaryText)
          ? (asNonEmptyString(svm.overlayMetadata.primaryText.content) ?? '')
          : '';
      const sources = isRecord(svm.thumbnail)
        ? asArray(svm.thumbnail.sources)
        : isRecord(svm.thumbnailViewModel) &&
            isRecord(svm.thumbnailViewModel.thumbnailViewModel) &&
            isRecord(svm.thumbnailViewModel.thumbnailViewModel.image)
          ? asArray(svm.thumbnailViewModel.thumbnailViewModel.image.sources)
          : [];
      const imageUrls = buildCanonicalYtThumbnails(videoId, sources);
      const viewsCount =
        isRecord(svm.overlayMetadata) && isRecord(svm.overlayMetadata.secondaryText)
          ? parseHumanCount(asNonEmptyString(svm.overlayMetadata.secondaryText.content))
          : null;
      addCandidate({
        videoId,
        postUrl: `https://www.youtube.com/shorts/${videoId}`,
        isShort: true,
        title,
        imageUrls,
        viewsCount,
        approxPublishedAtEpochMs: null,
        authorId,
        authorName,
      });
      return;
    }

    if (isRecord(obj.reelItemRenderer)) {
      const rir = obj.reelItemRenderer;
      const videoId = asNonEmptyString(rir.videoId);
      if (!videoId) return;
      const title = readYtText(rir.headline);
      const thumbSources = isRecord(rir.thumbnail) ? asArray(rir.thumbnail.thumbnails) : [];
      const imageUrls = buildCanonicalYtThumbnails(videoId, thumbSources);
      const viewsCount = parseHumanCount(readYtText(rir.viewCountText));
      addCandidate({
        videoId,
        postUrl: `https://www.youtube.com/shorts/${videoId}`,
        isShort: true,
        title,
        imageUrls,
        viewsCount,
        approxPublishedAtEpochMs: null,
        authorId,
        authorName,
      });
    }
  });

  return {
    channelMeta: { authorId, authorName },
    candidates: [...byId.values()],
  };
}

export function stubToUnifiedFallbackRecord(
  stub: YtChannelCandidateStub,
  mode: ExportMode,
  sourceUrl: string,
): UnifiedPostRecord {
  return {
    platform: 'youtube',
    postId: stub.videoId,
    postUrl: stub.postUrl,
    publishedAtIso:
      stub.approxPublishedAtEpochMs !== null
        ? new Date(stub.approxPublishedAtEpochMs).toISOString()
        : null,
    publishedAtEpochMs: stub.approxPublishedAtEpochMs,
    imageUrls: [...stub.imageUrls],
    hostedImageUrl: null,
    likesCount: null,
    commentsCount: null,
    sharesCount: null,
    viewsCount: stub.viewsCount,
    contentText: stub.title,
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: stub.isShort ? '短视频' : '视频',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: stub.authorId,
    authorName: stub.authorName,
    sourceType: mode,
    sourceUrl,
    rawPacketSource: 'yt_channel_list_stub',
    capturedAtMs: Date.now(),
  };
}
