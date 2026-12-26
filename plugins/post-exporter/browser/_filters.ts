import { isRecord, type JsonRecord, type PostPlatform } from './_common.js';
import {
  FB_DROP_KEYS,
  FB_LINE_MARKERS,
  FB_MEDIA_HINT_HOST_SUFFIXES,
  FB_MEDIA_HINT_KEY,
  IG_DROP_KEYS,
  TT_DROP_KEYS,
  YT_DROP_KEYS,
} from './_prune-rules.js';

export const MAX_PACKET_CHARS = 512 * 1024;
const MAX_MEDIA_HINT_URL_LEN = 2048;

const STATIC_ASSET_RE =
  /\.(?:js|mjs|cjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|mp4|m4s|m4a|mp3|webm|mpd|ts|wasm)(?:$|\?)/i;

const PRESERVE_LONG_TEXT_KEYS = new Set([
  'text',
  'message',
  'shortDescription',
  'description',
  'desc',
  'title',
  'accessibility_caption',
  FB_MEDIA_HINT_KEY,
]);

export function matchesInterceptUrl(platform: PostPlatform, rawUrl: string): boolean {
  if (!rawUrl) return false;
  let pathname = rawUrl;
  try {
    const parsed = new URL(rawUrl, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    pathname = parsed.pathname;
  } catch {
    if (/^(?:data|blob|chrome-extension):/i.test(rawUrl)) return false;
  }
  if (STATIC_ASSET_RE.test(pathname)) return false;

  const lowerUrl = rawUrl.toLowerCase();
  const lowerPath = pathname.toLowerCase();
  switch (platform) {
    case 'facebook':
      return lowerPath.includes('/api/graphql') || lowerPath.includes('graphql');
    case 'instagram':
      return (
        lowerUrl.includes('graphql/query') ||
        lowerUrl.includes('/api/graphql') ||
        lowerUrl.includes('/api/v1/feed/') ||
        lowerUrl.includes('web_profile_info') ||
        lowerUrl.includes('/api/v1/media/') ||
        lowerUrl.includes('/api/v1/clips/')
      );
    case 'tiktok':
      return (
        lowerUrl.includes('/api/post/item_list') ||
        lowerUrl.includes('/api/item/detail') ||
        lowerUrl.includes('/api/recommend/item_list') ||
        lowerUrl.includes('/api/explore/item_list') ||
        lowerUrl.includes('/api/challenge/item_list') ||
        lowerUrl.includes('/api/user/detail')
      );
    case 'youtube':
      return (
        lowerUrl.includes('youtubei/v1/browse') ||
        lowerUrl.includes('youtubei/v1/player') ||
        lowerUrl.includes('youtubei/v1/next') ||
        lowerUrl.includes('youtubei/v1/reel/reel_item_watch')
      );
  }
}

function pickTopThumbnails(items: unknown[], limit: number): unknown[] {
  if (items.length <= limit) return items;
  const scored = items
    .filter(isRecord)
    .map((item) => {
      const w = typeof item.width === 'number' ? item.width : 0;
      const h = typeof item.height === 'number' ? item.height : 0;
      return { item, area: w * h };
    })
    .sort((a, b) => b.area - a.area)
    .slice(0, limit)
    .map((entry) => entry.item);
  return scored.length > 0 ? scored : items.slice(0, limit);
}

function pruneFacebookBbox(bbox: JsonRecord, depth: number): JsonRecord | null {
  if (depth > 48) return null;
  const out: JsonRecord = {};
  if (bbox.result !== undefined) {
    out.result = pruneJsonValue('facebook', bbox.result, depth + 1);
  }
  if (bbox.data !== undefined) {
    out.data = pruneJsonValue('facebook', bbox.data, depth + 1);
  }
  if (Array.isArray(bbox.require)) {
    const nestedRequire = pruneFacebookRequire(bbox.require, depth + 1);
    if (nestedRequire.length > 0) {
      out.require = nestedRequire;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function pruneFacebookRequire(requireArr: unknown[], depth: number): unknown[] {
  if (depth > 48) return [];
  const out: unknown[] = [];
  for (const entry of requireArr) {
    if (!Array.isArray(entry)) continue;
    const args = entry[3];
    if (!Array.isArray(args)) continue;
    const keptArgs: unknown[] = [];
    let hasPayload = false;
    for (const arg of args) {
      if (isRecord(arg) && isRecord(arg.__bbox)) {
        const prunedBbox = pruneFacebookBbox(arg.__bbox, depth + 1);
        if (prunedBbox) {
          keptArgs.push({ __bbox: prunedBbox });
          hasPayload = true;
        }
      } else if (
        isRecord(arg) &&
        (arg.result !== undefined ||
          arg.data !== undefined ||
          arg.story !== undefined ||
          arg.feedback !== undefined)
      ) {
        keptArgs.push(pruneJsonValue('facebook', arg, depth + 1));
        hasPayload = true;
      } else if (
        typeof arg === 'string' ||
        typeof arg === 'number' ||
        typeof arg === 'boolean' ||
        arg === null
      ) {
        keptArgs.push(arg);
      }
    }
    if (hasPayload) {
      out.push([entry[0], entry[1], null, keptArgs]);
    }
  }
  return out;
}

function shouldDropKey(platform: PostPlatform, key: string): boolean {
  if (key.startsWith('__module_operation_') || key.startsWith('__module_component_')) {
    return true;
  }
  switch (platform) {
    case 'facebook':
      return FB_DROP_KEYS.has(key);
    case 'instagram':
      return IG_DROP_KEYS.has(key);
    case 'tiktok':
      return TT_DROP_KEYS.has(key);
    case 'youtube':
      return YT_DROP_KEYS.has(key);
  }
}

function pruneSpecialField(
  platform: PostPlatform,
  key: string,
  val: unknown,
  depth: number,
): { handled: boolean; value: unknown } {
  if (platform === 'facebook' && key === 'require' && Array.isArray(val)) {
    return { handled: true, value: pruneFacebookRequire(val, depth) };
  }
  if (platform === 'instagram') {
    if (key === 'video_versions' && Array.isArray(val)) {
      return { handled: true, value: val.length > 0 ? [{}] : [] };
    }
    if (key === 'image_versions2' && isRecord(val) && Array.isArray(val.candidates)) {
      return { handled: true, value: { candidates: pickTopThumbnails(val.candidates, 2) } };
    }
    if (
      (key === 'edge_media_to_comment' ||
        key === 'edge_media_to_parent_comment' ||
        key === 'edge_media_preview_comment' ||
        key === 'edge_media_preview_like' ||
        key === 'edge_liked_by') &&
      isRecord(val)
    ) {
      return { handled: true, value: typeof val.count === 'number' ? { count: val.count } : {} };
    }
  }
  if (platform === 'tiktok') {
    if (key === 'urlList' && Array.isArray(val) && val.length > 1) {
      return { handled: true, value: val.slice(0, 1) };
    }
    if (key === 'video' && isRecord(val)) {
      const compactVideo: JsonRecord = {};
      for (const vk of ['originCover', 'cover', 'dynamicCover']) {
        if (val[vk] !== undefined) compactVideo[vk] = val[vk];
      }
      return { handled: true, value: compactVideo };
    }
  }
  if (platform === 'youtube') {
    if ((key === 'thumbnails' || key === 'sources') && Array.isArray(val)) {
      return { handled: true, value: pickTopThumbnails(val, 2) };
    }
    if (key === 'engagementPanels' && Array.isArray(val)) {
      const kept = val.filter((panel) => {
        if (!isRecord(panel)) return false;
        const renderer = isRecord(panel.engagementPanelSectionListRenderer)
          ? panel.engagementPanelSectionListRenderer
          : panel;
        return (
          renderer.panelIdentifier === 'engagement-panel-comments-section' ||
          renderer.targetId === 'engagement-panel-comments-section'
        );
      });
      return {
        handled: true,
        value: kept.map((item) => pruneJsonValue(platform, item, depth + 1)),
      };
    }
  }
  return { handled: false, value: undefined };
}

function sanitizeBrowserFbMediaHintUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MEDIA_HINT_URL_LEN) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return null;
    const allowed = FB_MEDIA_HINT_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
    return allowed ? parsed.href : null;
  } catch {
    return null;
  }
}

function pickFbProgressiveHintUrl(progressive: unknown): string | null {
  if (!Array.isArray(progressive)) return null;
  let sdFallback: string | null = null;
  for (const item of progressive) {
    if (!isRecord(item)) continue;
    const candidate = sanitizeBrowserFbMediaHintUrl(item.progressive_url);
    if (!candidate) continue;
    const meta = isRecord(item.metadata) ? item.metadata : null;
    const quality = typeof meta?.quality === 'string' ? meta.quality.toUpperCase() : '';
    if (quality === 'HD') return candidate;
    if (!sdFallback) sdFallback = candidate;
  }
  return sdFallback;
}

function extractCompactFbMediaHintUrl(node: JsonRecord, depth = 0): string | null {
  if (depth > 3) return null;
  const existingHint = sanitizeBrowserFbMediaHintUrl(node[FB_MEDIA_HINT_KEY]);
  if (existingHint) return existingHint;

  for (const field of [
    'browser_native_hd_url',
    'browser_native_sd_url',
    'playable_url_quality_hd',
    'playable_url',
  ] as const) {
    const hit = sanitizeBrowserFbMediaHintUrl(node[field]);
    if (hit) return hit;
  }

  const progHit = pickFbProgressiveHintUrl(node.progressive_urls);
  if (progHit) return progHit;

  for (const nestedKey of [
    'videoDeliveryLegacyFields',
    'videoDeliveryResponseFragment',
    'videoDeliveryResponseResult',
    'playback_video',
  ] as const) {
    const nested = node[nestedKey];
    if (isRecord(nested)) {
      const hit = extractCompactFbMediaHintUrl(nested, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function pruneJsonValue(platform: PostPlatform, value: unknown, depth = 0): unknown {
  if (depth > 48 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => pruneJsonValue(platform, item, depth + 1));
  }
  const src = value as JsonRecord;
  const out: JsonRecord = {};
  if (platform === 'facebook') {
    const hintUrl = extractCompactFbMediaHintUrl(src);
    if (hintUrl) {
      out[FB_MEDIA_HINT_KEY] = hintUrl;
    }
  }
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined || shouldDropKey(platform, key)) continue;
    const special = pruneSpecialField(platform, key, val, depth);
    if (special.handled) {
      out[key] = special.value;
      continue;
    }
    out[key] = pruneJsonValue(platform, val, depth + 1);
  }
  return out;
}

function trimOversizedJsonNode(
  value: unknown,
  maxArrayLen: number,
  maxNonTextStrLen: number,
  keyName = '',
  depth = 0,
): unknown {
  if (depth > 40) return null;
  if (typeof value === 'string') {
    if (!PRESERVE_LONG_TEXT_KEYS.has(keyName) && value.length > maxNonTextStrLen) {
      return value.slice(0, maxNonTextStrLen);
    }
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const sliced = value.length > maxArrayLen ? value.slice(0, maxArrayLen) : value;
    return sliced.map((item) =>
      trimOversizedJsonNode(item, maxArrayLen, maxNonTextStrLen, keyName, depth + 1),
    );
  }
  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(value as JsonRecord)) {
    if (v === undefined || (v === null && k !== 'attached_story')) continue;
    out[k] = trimOversizedJsonNode(v, maxArrayLen, maxNonTextStrLen, k, depth + 1);
  }
  return out;
}

function isUsefulFbLine(line: string): boolean {
  return FB_LINE_MARKERS.some((marker) => line.includes(marker));
}

function boundSingleJsonObject(parsed: unknown, serialized: string, maxChars: number): string {
  if (serialized.length <= maxChars) return serialized;
  for (const [arrCap, strCap] of [
    [60, 2048],
    [30, 1024],
    [15, 512],
  ] as const) {
    const trimmed = trimOversizedJsonNode(parsed, arrCap, strCap);
    const next = JSON.stringify(trimmed);
    if (next.length <= maxChars) return next;
  }
  return '';
}

function boundNdjsonLines(lines: readonly string[], maxChars: number): string {
  const kept: string[] = [];
  let total = 0;
  for (const line of lines) {
    const addLen = line.length + (kept.length > 0 ? 1 : 0);
    if (total + addLen > maxChars) break;
    kept.push(line);
    total += addLen;
  }
  return kept.join('\n');
}

export function compactCapturedText(
  platform: PostPlatform,
  rawText: string,
  maxChars = MAX_PACKET_CHARS,
): string {
  const cleaned = rawText.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
  if (!cleaned) return '';

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const pruned = pruneJsonValue(platform, parsed);
      const serialized = JSON.stringify(pruned);
      return boundSingleJsonObject(pruned, serialized, maxChars);
    } catch {
      // Fall through to NDJSON line-by-line parsing
    }
  }

  const lines = cleaned.split(/\r?\n/);
  const compactedLines: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || (!line.startsWith('{') && !line.startsWith('['))) continue;
    if (platform === 'facebook' && !isUsefulFbLine(line)) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const pruned = pruneJsonValue(platform, parsed);
      const serialized = boundSingleJsonObject(pruned, JSON.stringify(pruned), maxChars);
      if (serialized) {
        compactedLines.push(serialized);
      }
    } catch {
      // Ignore partial NDJSON chunk lines
    }
  }

  if (compactedLines.length === 0) return '';
  return boundNdjsonLines(compactedLines, maxChars);
}

const YT_PRUNE_AD_KEYS = [
  'adSlotRenderer',
  'promotedVideoRenderer',
  'inFeedAdLayoutRenderer',
  'displayAdRenderer',
  'compactPromotedVideoRenderer',
  'promotedSparklesWebRenderer',
  'promotedSparklesTextSearchRenderer',
] as const;

function isYtPruneAdNode(obj: JsonRecord): boolean {
  for (const key of YT_PRUNE_AD_KEYS) {
    if (obj[key] !== undefined && obj[key] !== null) return true;
  }
  return false;
}

function filterYtCommentPanels(panels: unknown): unknown[] {
  if (!Array.isArray(panels)) return [];
  const kept: unknown[] = [];
  for (const panel of panels) {
    if (!isRecord(panel)) continue;
    const renderer = isRecord(panel.engagementPanelSectionListRenderer)
      ? panel.engagementPanelSectionListRenderer
      : panel;
    if (
      renderer.panelIdentifier === 'engagement-panel-comments-section' ||
      renderer.targetId === 'engagement-panel-comments-section'
    ) {
      kept.push(pruneJsonValue('youtube', panel));
    }
  }
  return kept;
}

function collectYtEngagementNodes(root: unknown, includeReelActionBar: boolean): JsonRecord[] {
  const matched: JsonRecord[] = [];
  const seen = new Set<object>();

  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 40 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isRecord(node) || isYtPruneAdNode(node)) return;

    if (isRecord(node.segmentedLikeDislikeButtonViewModel)) {
      matched.push({
        segmentedLikeDislikeButtonViewModel: pruneJsonValue(
          'youtube',
          node.segmentedLikeDislikeButtonViewModel,
        ),
      });
    }
    if (isRecord(node.factoidRenderer)) {
      matched.push({ factoidRenderer: pruneJsonValue('youtube', node.factoidRenderer) });
    }
    if (isRecord(node.commentsEntryPointHeaderRenderer)) {
      matched.push({
        commentsEntryPointHeaderRenderer: pruneJsonValue(
          'youtube',
          node.commentsEntryPointHeaderRenderer,
        ),
      });
    }
    if (isRecord(node.commentsHeaderRenderer)) {
      matched.push({
        commentsHeaderRenderer: pruneJsonValue('youtube', node.commentsHeaderRenderer),
      });
    }
    if (
      isRecord(node.toggleButtonRenderer) &&
      isRecord(node.toggleButtonRenderer.defaultIcon) &&
      node.toggleButtonRenderer.defaultIcon.iconType === 'LIKE'
    ) {
      matched.push({
        toggleButtonRenderer: pruneJsonValue('youtube', node.toggleButtonRenderer),
      });
    }
    if (includeReelActionBar && isRecord(node.reelActionBarViewModel)) {
      matched.push({
        reelActionBarViewModel: pruneJsonValue('youtube', node.reelActionBarViewModel),
      });
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        walk(val, depth + 1);
      }
    }
  };

  walk(root, 0);
  return matched;
}

export function pruneYtNextPayload(raw: unknown): JsonRecord {
  if (!isRecord(raw)) return {};
  const engagementPanels = filterYtCommentPanels(raw.engagementPanels);
  const matchedNodes = collectYtEngagementNodes(raw, false);
  return {
    engagementPanels,
    matchedNodes,
  };
}

export function pruneYtReelWatchPayload(raw: unknown): JsonRecord {
  if (!isRecord(raw)) return {};
  const engagementPanels = filterYtCommentPanels(raw.engagementPanels);
  const matchedNodes = collectYtEngagementNodes(raw, true);
  return {
    engagementPanels,
    matchedNodes,
  };
}

export function extractYtBrowseContinuationTokenBrowser(raw: unknown): string | null {
  const seen = new Set<object>();
  let found: string | null = null;

  const walk = (node: unknown, depth: number): void => {
    if (found !== null || !node || typeof node !== 'object' || depth > 48 || seen.has(node)) {
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isRecord(node) || isYtPruneAdNode(node)) return;

    if (isRecord(node.continuationItemRenderer)) {
      const cir = node.continuationItemRenderer;
      const endpoint = isRecord(cir.continuationEndpoint) ? cir.continuationEndpoint : null;
      const cmd =
        endpoint && isRecord(endpoint.continuationCommand) ? endpoint.continuationCommand : null;
      if (cmd && typeof cmd.token === 'string' && cmd.token.trim().length > 0) {
        found = cmd.token.trim();
        return;
      }
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        walk(val, depth + 1);
      }
    }
  };

  walk(raw, 0);
  return found;
}
