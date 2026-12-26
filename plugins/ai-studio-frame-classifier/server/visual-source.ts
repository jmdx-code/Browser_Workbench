import { parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';
import { parseFrameCellPayload } from '../../_shared/sheet-batch-filter.js';
import { extractUrlFromSheetCell } from '../../_shared/sheets-kit.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface DownloadedImage {
  readonly base64: string;
  readonly mimeType: string;
  readonly ext: string;
  readonly bytes: number;
}

export function extractThumbnailUrl(formatted: string, formula: string): string {
  const f = formula.trim();
  if (f.startsWith('=')) {
    const imgMatch = f.match(/=\s*IMAGE\s*\(\s*["']([^"']+)["']/i);
    if (imgMatch?.[1]) {
      const safeFormulaUrl = parseSafeRemoteHttpUrl(imgMatch[1].trim());
      return safeFormulaUrl &&
        (safeFormulaUrl.protocol === 'https:' || safeFormulaUrl.protocol === 'http:')
        ? safeFormulaUrl.href
        : '';
    }
  }
  const url = extractUrlFromSheetCell(formatted, formula).trim();
  const safe = parseSafeRemoteHttpUrl(url);
  return safe && (safe.protocol === 'https:' || safe.protocol === 'http:') ? safe.href : '';
}

const VIDEO_LINK_RE =
  /(?:\/(?:reel|reels|videos?|shorts|watch)\b|fb\.watch\/|youtu\.be\/|tiktok\.com\/@[^/]+\/video\/|\.(?:mp4|mov|webm|m4v|mkv)(?:[?#]|$))/i;

const VIDEO_POST_TYPE_RE = /短视频|视频|直播|reel|video|short|live/i;
const IMAGE_POST_TYPE_RE = /^(?:图文|图文贴|图片|彩贴|合成图|photo|image|album)$/i;

export function isKnownVideoPost(params: {
  readonly postTypeFormatted: string;
  readonly videoLinkUrl: string;
  readonly framesFormatted: string;
}): boolean {
  const pt = params.postTypeFormatted.trim();
  if (pt) {
    if (VIDEO_POST_TYPE_RE.test(pt)) return true;
    if (IMAGE_POST_TYPE_RE.test(pt)) return false;
  }
  if (params.framesFormatted.trim()) {
    return true;
  }
  if (params.videoLinkUrl && VIDEO_LINK_RE.test(params.videoLinkUrl)) {
    return true;
  }
  return false;
}

export type VisualSourceDecision =
  | {
      readonly ok: true;
      readonly kind: 'video_frames_with_thumb' | 'video_frames_only' | 'image_only';
      readonly primaryImageUrl: string;
      readonly secondaryImageUrl: string;
      readonly frameCols: number;
      readonly frameMs: readonly number[];
    }
  | {
      readonly ok: false;
      readonly kind: 'missing_frame' | 'no_visual';
      readonly reason: string;
    };

/**
 * Pure implementation of all 5 visual source selection rules:
 * 1. Video with valid frame JSON + thumbnail -> frame collage primary, thumbnail secondary.
 * 2. Video with valid frame JSON only (missing thumbnail) -> frame collage primary.
 * 3. Non-video (image post) without frames + valid thumbnail -> thumbnail directly.
 * 4. Known video missing valid frame JSON (or malformed JSON) -> `missing_frame` (NEVER falls back to cover!).
 * 5. Neither column usable -> `no_visual`.
 */
export function resolveVisualSourceForRow(input: {
  readonly framesFormatted: string;
  readonly framesFormula?: string;
  readonly thumbnailFormatted: string;
  readonly thumbnailFormula: string;
  readonly postTypeFormatted: string;
  readonly videoLinkUrl: string;
}): VisualSourceDecision {
  const thumbUrl = extractThumbnailUrl(input.thumbnailFormatted, input.thumbnailFormula);
  const rawFrames = input.framesFormatted.trim();
  const rawFramesFormula = (input.framesFormula ?? '').trim();

  if (rawFrames || rawFramesFormula) {
    let parsed = rawFrames
      ? parseFrameCellPayload(rawFrames)
      : { ok: false as const, reason: '镜头帧格为空' };
    if (!parsed.ok && rawFramesFormula) {
      const extracted = extractThumbnailUrl(rawFrames, rawFramesFormula);
      if (extracted) {
        parsed = parseFrameCellPayload(extracted);
      }
    }
    if (parsed.ok) {
      if (thumbUrl) {
        return {
          ok: true,
          kind: 'video_frames_with_thumb',
          primaryImageUrl: parsed.payload.url,
          secondaryImageUrl: thumbUrl,
          frameCols: parsed.payload.cols,
          frameMs: parsed.payload.ms,
        };
      }
      return {
        ok: true,
        kind: 'video_frames_only',
        primaryImageUrl: parsed.payload.url,
        secondaryImageUrl: '',
        frameCols: parsed.payload.cols,
        frameMs: parsed.payload.ms,
      };
    }
    return {
      ok: false,
      kind: 'missing_frame',
      reason: `镜头帧数据损坏或格式无效（${parsed.reason}），已保留空白待检查`,
    };
  }

  const knownVideo = isKnownVideoPost({
    postTypeFormatted: input.postTypeFormatted,
    videoLinkUrl: input.videoLinkUrl,
    framesFormatted: rawFrames,
  });

  if (knownVideo) {
    return {
      ok: false,
      kind: 'missing_frame',
      reason: '视频贴缺少抽帧，保留空白待抽帧（禁止仅凭封面误判）',
    };
  }

  if (thumbUrl) {
    return {
      ok: true,
      kind: 'image_only',
      primaryImageUrl: thumbUrl,
      secondaryImageUrl: '',
      frameCols: 1,
      frameMs: [],
    };
  }

  return {
    ok: false,
    kind: 'no_visual',
    reason: '缩略图与镜头帧均无可用画面，已跳过',
  };
}

function detectImageMagic(buf: Buffer): { mimeType: string; ext: string } | null {
  if (buf.byteLength < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

/**
 * Downloads an image purely in memory (zero disk persistence, SSRF-safe, magic-byte verified).
 */
export async function downloadImageAsBase64(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<DownloadedImage> {
  const safe = parseSafeRemoteHttpUrl(url);
  if (!safe || (safe.protocol !== 'https:' && safe.protocol !== 'http:')) {
    throw Error('IMAGE_URL_BLOCKED: 图片链接无效或地址受限');
  }
  const resp = await fetchImpl(safe.href, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    headers: {
      accept: 'image/jpeg,image/png,image/webp,image/gif,*/*;q=0.5',
    },
  });
  if (resp.url) {
    const finalSafe = parseSafeRemoteHttpUrl(resp.url);
    if (!finalSafe || (finalSafe.protocol !== 'https:' && finalSafe.protocol !== 'http:')) {
      await resp.body?.cancel().catch(() => {});
      throw Error('IMAGE_REDIRECT_BLOCKED: 图片重定向至受限地址');
    }
  }
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw Error(`IMAGE_HTTP_${resp.status}: 图片无法读取 (HTTP ${resp.status})`);
  }
  const declaredLen = Number(resp.headers.get('content-length') ?? 0);
  if (declaredLen > MAX_IMAGE_BYTES) {
    await resp.body?.cancel().catch(() => {});
    throw Error('IMAGE_TOO_LARGE: 图片体积超过 8MB 上限');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => {});
          throw Error('IMAGE_TOO_LARGE: 图片体积超过 8MB 上限');
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const arr = await resp.arrayBuffer();
    if (arr.byteLength > MAX_IMAGE_BYTES) {
      throw Error('IMAGE_TOO_LARGE: 图片体积超过 8MB 上限');
    }
    chunks.push(Buffer.from(arr));
    total = arr.byteLength;
  }
  const merged = Buffer.concat(chunks);
  const magic = detectImageMagic(merged);
  if (!magic) {
    throw Error('IMAGE_INVALID_FORMAT: 下载内容不是有效图片（JPG/PNG/WEBP/GIF）');
  }
  return {
    base64: merged.toString('base64'),
    mimeType: magic.mimeType,
    ext: magic.ext,
    bytes: total,
  };
}
