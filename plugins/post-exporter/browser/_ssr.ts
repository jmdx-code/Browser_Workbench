import { isRecord, type PostPlatform } from './_common.js';
import { compactCapturedText, MAX_PACKET_CHARS, pruneJsonValue } from './_filters.js';

interface WindowWithYtGlobals extends Window {
  ytInitialData?: unknown;
  ytInitialPlayerResponse?: unknown;
}

const FB_SSR_KEYWORDS = [
  'creation_story',
  'comet_sections',
  'feedback',
  'attachments',
  'timeline_list_feed_units',
  'group_feed',
  'video_home',
  'short_form_video_context',
  'story',
  'delegate_page',
  'profile_id',
  'userID',
  'pageID',
  'vanity',
] as const;

export const IG_SSR_KEYWORDS = [
  'edge_owner_to_timeline_media',
  'xdt_api__v1__feed',
  'shortcode_media',
  'xdt_shortcode_media',
  'media_type',
  'caption',
  'items',
] as const;

const IG_JSON_SCRIPT_TAG_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"application\/json"|'application\/json')[^>]*>([\s\S]*?)<\/script>/gi;

export function extractIgSsrScriptsFromHtml(html: string): string[] {
  const out: string[] = [];
  const pushRaw = (raw: string | null | undefined) => {
    if (!raw || raw.trim().length <= 2) return;
    if (!IG_SSR_KEYWORDS.some((kw) => raw.includes(kw))) return;
    const compact = compactCapturedText('instagram', raw, MAX_PACKET_CHARS);
    if (compact) out.push(compact);
  };

  if (typeof DOMParser === 'function') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const el of Array.from(doc.querySelectorAll('script[type="application/json"]'))) {
        pushRaw(el.textContent);
      }
      if (out.length > 0) return out;
    } catch {
      // Fall through to regex extraction below
    }
  }

  IG_JSON_SCRIPT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null = IG_JSON_SCRIPT_TAG_RE.exec(html);
  while (match !== null) {
    pushRaw(match[1]);
    match = IG_JSON_SCRIPT_TAG_RE.exec(html);
  }
  return out;
}

function readFilteredJsonScripts(platform: PostPlatform, keywords: readonly string[]): string[] {
  const scripts = Array.from(document.querySelectorAll('script[type="application/json"]'));
  const out: string[] = [];
  for (const el of scripts) {
    const raw = el.textContent;
    if (!raw || raw.trim().length <= 2) continue;
    if (!keywords.some((kw) => raw.includes(kw))) continue;
    const compact = compactCapturedText(platform, raw, MAX_PACKET_CHARS);
    if (compact) out.push(compact);
  }
  return out;
}

function readTikTokSsrScripts(): string[] {
  const out: string[] = [];
  for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
    const raw = document.getElementById(id)?.textContent;
    if (!raw || raw.trim().length <= 2) continue;
    const compact = compactCapturedText('tiktok', raw, MAX_PACKET_CHARS);
    if (compact) out.push(compact);
  }
  return out;
}

export function extractAssignedJson(html: string, marker: string): unknown | null {
  const markerIdx = html.indexOf(marker);
  if (markerIdx < 0) return null;
  let start = html.indexOf('{', markerIdx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1)) as unknown;
        } catch {
          start = html.indexOf('{', i + 1);
          if (start < 0) return null;
          i = start - 1;
          depth = 0;
        }
      }
    }
  }
  return null;
}

function findYtInlineVar(varName: string): unknown | null {
  const scripts = Array.from(document.querySelectorAll('script:not([src])'));
  for (const el of scripts) {
    const text = el.textContent;
    if (!text || !text.includes(varName)) continue;
    const parsed = extractAssignedJson(text, varName);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function compactYtPlayer(raw: unknown): unknown {
  if (!isRecord(raw)) return null;
  const compact: Record<string, unknown> = {};
  if (raw.videoDetails !== undefined) {
    compact.videoDetails = pruneJsonValue('youtube', raw.videoDetails);
  }
  if (raw.microformat !== undefined) {
    compact.microformat = pruneJsonValue('youtube', raw.microformat);
  }
  if (Object.keys(compact).length === 0) {
    return pruneJsonValue('youtube', raw);
  }
  const captionTracks =
    isRecord(raw.captions) &&
    isRecord(raw.captions.playerCaptionsTracklistRenderer) &&
    Array.isArray(raw.captions.playerCaptionsTracklistRenderer.captionTracks)
      ? raw.captions.playerCaptionsTracklistRenderer.captionTracks
      : [];
  compact.hasCaptions = captionTracks.length > 0;
  return compact;
}

function readYouTubeSsrScripts(): string[] {
  const win = window as WindowWithYtGlobals;
  const rawPlayer =
    win.ytInitialPlayerResponse ?? findYtInlineVar('ytInitialPlayerResponse') ?? null;
  const rawInitial = win.ytInitialData ?? findYtInlineVar('ytInitialData') ?? null;

  const ytInitialPlayerResponse = rawPlayer !== null ? compactYtPlayer(rawPlayer) : null;
  const ytInitialData = rawInitial !== null ? pruneJsonValue('youtube', rawInitial) : null;

  if (ytInitialPlayerResponse === null && ytInitialData === null) {
    return [];
  }

  const serialized = JSON.stringify({
    ytInitialPlayerResponse,
    ytInitialData,
  });
  if (serialized.length <= MAX_PACKET_CHARS) {
    return [serialized];
  }

  // Fallback if ytInitialData is unusually large: emit individually under cap
  const out: string[] = [];
  for (const part of [
    ytInitialPlayerResponse !== null ? { ytInitialPlayerResponse } : null,
    ytInitialData !== null ? { ytInitialData } : null,
  ]) {
    if (!part) continue;
    const s = JSON.stringify(part);
    if (s.length <= MAX_PACKET_CHARS) out.push(s);
  }
  return out;
}

export function extractPlatformSsrScripts(platform: PostPlatform): string[] {
  switch (platform) {
    case 'facebook':
      return readFilteredJsonScripts('facebook', FB_SSR_KEYWORDS);
    case 'instagram':
      return readFilteredJsonScripts('instagram', IG_SSR_KEYWORDS);
    case 'tiktok':
      return readTikTokSsrScripts();
    case 'youtube':
      return readYouTubeSsrScripts();
  }
}
