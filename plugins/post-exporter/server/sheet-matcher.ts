import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { parseSpreadsheetGid } from '../../_shared/sheets-kit.js';
import type { ExportColumnKey, ExportEnrichOptions } from './types.js';

export { parseSpreadsheetGid };

export const POST_FIELD_KEYWORDS: Readonly<Record<ExportColumnKey, readonly string[]>> = {
  postId: ['贴文id', '帖子id', 'post_id', 'postid', 'id'],
  postUrl: ['贴文链接', '帖子链接', '原文链接', 'post_url', 'url', 'link'],
  publishedAt: ['贴文时间', '发布时间', '发帖时间', '日期', 'published_at', 'time', 'date'],
  imageUrl: ['图片链接', '图床链接', '封面', '缩略图', 'image', 'thumbnail', 'pic_url'],
  likesCount: ['点赞量', '贴文点赞量', '点赞', '赞', 'likes', 'like_count'],
  commentsCount: ['评论量', '贴文评论量', '评论', 'comments', 'comment_count'],
  sharesCount: ['分享量', '贴文分享量', '转发量', '分享', 'shares', 'share_count'],
  contentText: ['贴文信息', '贴文正文', '正文', '原文文案', 'post_info', 'content'],
  contentTextTranslated: ['贴文信息翻译', '正文翻译', '原文翻译', 'post_info_zh', 'content_zh'],
  ocrText: ['贴文ocr', '图片文字', 'ocr', 'pic_content'],
  ocrTextTranslated: ['贴文ocr文本翻译', '贴文ocr翻译', 'ocr翻译', 'pic_content_zh'],
  audioText: ['贴文音频文本', '音频文本', '语音转录', '音频转录', 'audio_content', 'transcript'],
  audioTextTranslated: [
    '贴文音频文本翻译',
    '贴文音频翻译',
    '音频翻译',
    'audio_content_zh',
    'transcript_zh',
  ],
  postType: ['贴文类型', '内容类型', 'post_type', 'type'],
  originType: ['转贴/原创', '原创', '转贴', 'origin_type', 'origin'],
  editedStatus: ['是否为改贴', '改贴', 'edited'],
  authorId: ['作者id', '主页id', 'author_id', 'author'],
  authorName: ['作者名称', '作者名字', '专页名字', 'author_name'],
  viewsCount: ['播放量', '浏览量', '观看量', 'views', 'view_count'],
  platform: ['平台', 'platform', '渠道'],
  sourceUrl: ['来源链接', '主页链接', '小组链接', 'source_url'],
};

export interface DirectoryColumnMapping {
  readonly targetUrlHeader: string;
  readonly targetNameHeader?: string;
  readonly platformHeader?: string;
  readonly subSheetLinkHeader?: string;
  readonly lastExportDateHeader?: string;
  readonly postCountHeader?: string;
}

export const DIRECTORY_COLUMN_KEYWORDS: Readonly<
  Record<keyof DirectoryColumnMapping, readonly string[]>
> = {
  targetUrlHeader: ['专页链接', '小组链接', '主页链接', '链接', 'url', 'page_url', 'group_url'],
  targetNameHeader: ['专页名字', '小组名字', '主页名称', '名称', '名字', 'name', 'title'],
  platformHeader: ['平台', 'platform', '渠道'],
  subSheetLinkHeader: ['话题导出', '子表链接', '导出子表', '归档子表', '子表', 'subsheet', 'sheet'],
  lastExportDateHeader: ['最后导出贴文日期', '最后导出日期', '最后采集日期', 'last_export', 'date'],
  postCountHeader: ['贴文数量', '已导出数量', '数量', 'post_count', 'count'],
};

function normHeader(raw: string | undefined): string {
  return (raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

export function matchHeaderColumnIndex(
  headers: readonly string[],
  preferredHeader?: string,
  keywords: readonly string[] = [],
): number {
  const normalizedHeaders = headers.map((h) => normHeader(h));
  const preferredNorm = normHeader(preferredHeader);
  if (preferredNorm) {
    const exactIdx = normalizedHeaders.findIndex((h) => h === preferredNorm);
    if (exactIdx >= 0) return exactIdx;
  }

  const normalizedKeywords = keywords.map((k) => normHeader(k)).filter(Boolean);
  for (const kw of normalizedKeywords) {
    const exactKwIdx = normalizedHeaders.findIndex((h) => h === kw);
    if (exactKwIdx >= 0) return exactKwIdx;
  }

  if (preferredNorm.length >= 2) {
    const fuzzyPreferred = normalizedHeaders.findIndex(
      (h) => h.includes(preferredNorm) || preferredNorm.includes(h),
    );
    if (fuzzyPreferred >= 0) return fuzzyPreferred;
  }

  for (const kw of normalizedKeywords) {
    if (kw.length < 2) continue;
    const subIdx = normalizedHeaders.findIndex((h) => h.includes(kw));
    if (subIdx >= 0) return subIdx;
  }

  return -1;
}

export function detectDirectoryColumnSuggestions(
  headers: readonly string[],
): Record<keyof DirectoryColumnMapping, string> {
  const pick = (key: keyof DirectoryColumnMapping): string => {
    const idx = matchHeaderColumnIndex(headers, undefined, DIRECTORY_COLUMN_KEYWORDS[key]);
    return idx >= 0 ? (headers[idx] ?? '') : '';
  };
  return {
    targetUrlHeader: pick('targetUrlHeader'),
    targetNameHeader: pick('targetNameHeader'),
    platformHeader: pick('platformHeader'),
    subSheetLinkHeader: pick('subSheetLinkHeader'),
    lastExportDateHeader: pick('lastExportDateHeader'),
    postCountHeader: pick('postCountHeader'),
  };
}

export interface PostBackfillSuggestions {
  readonly urlHeader: string;
  readonly idHeader: string;
  readonly platformHeader: string;
  readonly matchedFieldHeaders: Readonly<Partial<Record<ExportColumnKey, string>>>;
}

export function detectPostBackfillSuggestions(headers: readonly string[]): PostBackfillSuggestions {
  const urlIdx = matchHeaderColumnIndex(headers, undefined, POST_FIELD_KEYWORDS.postUrl);
  const idIdx = matchHeaderColumnIndex(headers, undefined, POST_FIELD_KEYWORDS.postId);
  const platIdx = matchHeaderColumnIndex(
    headers,
    undefined,
    DIRECTORY_COLUMN_KEYWORDS.platformHeader,
  );

  const isTranslatedHeader = (raw: string): boolean => {
    const n = normHeader(raw);
    return n.includes('翻译') || n.includes('translated') || n.includes('_zh');
  };

  const matchedFieldHeaders: Partial<Record<ExportColumnKey, string>> = {};
  const entries = (
    Object.entries(POST_FIELD_KEYWORDS) as Array<[ExportColumnKey, readonly string[]]>
  ).filter(([key]) => key !== 'postId' && key !== 'postUrl');

  // Pass 1: exact matches across all keys first
  for (const [key, kws] of entries) {
    const exactKws = new Set(kws.map((k) => normHeader(k)).filter(Boolean));
    const exactIdx = headers.findIndex((h) => exactKws.has(normHeader(h)));
    if (exactIdx >= 0 && headers[exactIdx]) {
      matchedFieldHeaders[key] = headers[exactIdx];
    }
  }

  // Pass 2: fuzzy fallback respecting translated vs non-translated boundary
  for (const [key, kws] of entries) {
    if (matchedFieldHeaders[key]) continue;
    const expectsTranslated = key.endsWith('Translated');
    const eligibleHeaders = headers.map((h) =>
      isTranslatedHeader(h) === expectsTranslated ? h : '',
    );
    const idx = matchHeaderColumnIndex(eligibleHeaders, undefined, kws);
    if (idx >= 0 && headers[idx]) {
      matchedFieldHeaders[key] = headers[idx];
    }
  }

  return {
    urlHeader: urlIdx >= 0 ? (headers[urlIdx] ?? '') : '',
    idHeader: idIdx >= 0 ? (headers[idIdx] ?? '') : '',
    platformHeader: platIdx >= 0 ? (headers[platIdx] ?? '') : '',
    matchedFieldHeaders,
  };
}

export function detectPlatformFromCellOrUrl(
  platformCell: string,
  urlOrId: string,
  fallback: PostPlatform = 'facebook',
): PostPlatform {
  const cell = platformCell.trim().toLowerCase();
  if (cell === 'fb' || cell.includes('facebook') || cell.includes('脸书')) return 'facebook';
  if (cell === 'ig' || cell.includes('instagram') || cell.includes('ins')) return 'instagram';
  if (cell === 'yt' || cell.includes('youtube') || cell.includes('油管')) return 'youtube';
  if (cell === 'tk' || cell.includes('tiktok') || cell.includes('tik tok')) return 'tiktok';

  const url = urlOrId.trim().toLowerCase();
  if (url.includes('instagram.com')) return 'instagram';
  if (url.includes('youtube.com') || url.includes('youtu.be')) return 'youtube';
  if (url.includes('tiktok.com')) return 'tiktok';
  if (url.includes('facebook.com') || url.includes('fb.watch')) return 'facebook';
  return fallback;
}

const IG_SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function instagramPkToShortcode(rawPk: string): string {
  const digits = rawPk.trim().split('_')[0]?.trim() ?? '';
  if (!/^\d{5,30}$/.test(digits)) return '';
  let id = BigInt(digits);
  if (id <= 0n) return '';
  let out = '';
  while (id > 0n) {
    const rem = Number(id % 64n);
    out = (IG_SHORTCODE_ALPHABET[rem] ?? '') + out;
    id = id / 64n;
  }
  return out;
}

export function reconstructPostUrlFromId(rawId: string, platform: PostPlatform): string {
  const cleaned = rawId.trim().replace(/^#+/, '');
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;

  switch (platform) {
    case 'facebook':
      return `https://www.facebook.com/${encodeURIComponent(cleaned)}`;
    case 'instagram': {
      const normalized = cleaned.split('_')[0] ?? cleaned;
      const shortcode = /^\d{10,30}$/.test(normalized)
        ? instagramPkToShortcode(normalized) || cleaned
        : cleaned;
      return `https://www.instagram.com/p/${encodeURIComponent(shortcode)}/`;
    }
    case 'youtube':
      return `https://www.youtube.com/watch?v=${encodeURIComponent(cleaned)}`;
    case 'tiktok':
      return `https://www.tiktok.com/@tiktok/video/${encodeURIComponent(cleaned)}`;
  }
}

export function sanitizeSheetTabTitle(rawName: string): string {
  const clean = rawName
    .replace(/[\[\]:*?\/\\]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return clean || `export_${Date.now()}`;
}

export function parseSubSheetCellRef(params: {
  readonly cellValue: string;
  readonly defaultSpreadsheetId: string;
  readonly fallbackTabName: string;
  readonly extractSpreadsheetId: (urlOrId: string) => string;
}): {
  spreadsheetId: string;
  gid: number | null;
  sheetNameHint: string | null;
} {
  const trimmed = params.cellValue.trim();
  if (!trimmed) {
    return {
      spreadsheetId: params.defaultSpreadsheetId,
      gid: null,
      sheetNameHint: sanitizeSheetTabTitle(params.fallbackTabName),
    };
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('docs.google.com/spreadsheets')) {
    try {
      const sid = params.extractSpreadsheetId(trimmed);
      return {
        spreadsheetId: sid,
        gid: parseSpreadsheetGid(trimmed),
        sheetNameHint: sanitizeSheetTabTitle(params.fallbackTabName),
      };
    } catch {
      // Fallback to treating as name hint
    }
  }
  return {
    spreadsheetId: params.defaultSpreadsheetId,
    gid: null,
    sheetNameHint: sanitizeSheetTabTitle(trimmed),
  };
}

export function resolveDemandDrivenEnrich(
  boundKeys: readonly ExportColumnKey[],
  targetLang: string,
  allowRehostImages: boolean,
): ExportEnrichOptions {
  const keySet = new Set(boundKeys);
  const ocrImages = keySet.has('ocrText') || keySet.has('ocrTextTranslated');
  const translateOcr = keySet.has('ocrTextTranslated');
  const translateText = keySet.has('contentTextTranslated');
  const transcribeAudio = keySet.has('audioText') || keySet.has('audioTextTranslated');
  const rehostImages = allowRehostImages && keySet.has('imageUrl');
  return {
    autoEnrich: true,
    rehostImages,
    translateText,
    ocrImages,
    translateOcr,
    transcribeAudio,
    targetLang: targetLang.trim() || 'zh-CN',
  };
}

export function resolveEffectiveEnrichOptions(
  enrich: ExportEnrichOptions,
  columns: ReadonlyArray<{ readonly key: ExportColumnKey }>,
): ExportEnrichOptions {
  if (enrich.autoEnrich === true) {
    const demand = resolveDemandDrivenEnrich(
      columns.map((c) => c.key),
      enrich.targetLang,
      true,
    );
    return {
      ...demand,
      ...(enrich.requireColabForAudio !== undefined
        ? { requireColabForAudio: enrich.requireColabForAudio }
        : {}),
      ...(enrich.maxAudioDurationSec !== undefined
        ? { maxAudioDurationSec: enrich.maxAudioDurationSec }
        : {}),
      ...(enrich.textTranslationEngine !== undefined
        ? { textTranslationEngine: enrich.textTranslationEngine }
        : {}),
      ...(enrich.audioTranslationEngine !== undefined
        ? { audioTranslationEngine: enrich.audioTranslationEngine }
        : {}),
      ...(enrich.disallowGoogleFallback !== undefined
        ? { disallowGoogleFallback: enrich.disallowGoogleFallback }
        : {}),
      ...(enrich.disallowGoogleFallbackForAudio !== undefined
        ? { disallowGoogleFallbackForAudio: enrich.disallowGoogleFallbackForAudio }
        : {}),
      ...(enrich.aiStudioModelId?.trim() ? { aiStudioModelId: enrich.aiStudioModelId.trim() } : {}),
      ...(enrich.aiStudioThinkingLevel !== undefined
        ? { aiStudioThinkingLevel: enrich.aiStudioThinkingLevel }
        : {}),
      ...(enrich.skipVideoCoverOcrWhenAudioEnabled !== undefined
        ? { skipVideoCoverOcrWhenAudioEnabled: enrich.skipVideoCoverOcrWhenAudioEnabled }
        : {}),
    };
  }
  return enrich;
}
