import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';

export type LibrarySearchField = 'all' | 'body' | 'audio' | 'ocr';

export type LibraryMatchFieldKey =
  'content_zh' | 'content_orig' | 'audio_zh' | 'ocr_zh' | 'page_name' | 'post_id' | 'sheet_row';

export type LibraryDatePreset = 'all' | '7d' | '30d' | 'custom';

export type LibraryPostsQuickFilter =
  'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate';

export type LibraryKind = 'directory' | 'post_list';

export type LibraryReadStateFilter = 'all' | 'unread' | 'read';

export type LibraryPostsSort =
  | 'published_desc'
  | 'likes_desc'
  | 'comments_desc'
  | 'row_asc'
  | 'row_desc'
  | 'viral_desc'
  | 'unread_first'
  | 'random';

export interface LibraryCombinedFilterState {
  readonly pageIds: readonly string[];
  readonly followedOnly: boolean;
  readonly datePreset: LibraryDatePreset;
  readonly dateFromYmd: string;
  readonly dateToYmd: string;
  readonly minLikes: number | null;
  readonly minComments: number | null;
  readonly hasZh: boolean;
  readonly hasAudioZh: boolean;
  readonly hasOcrZh: boolean;
}

export const EMPTY_COMBINED_FILTER_STATE: LibraryCombinedFilterState = {
  pageIds: [],
  followedOnly: false,
  datePreset: 'all',
  dateFromYmd: '',
  dateToYmd: '',
  minLikes: null,
  minComments: null,
  hasZh: false,
  hasAudioZh: false,
  hasOcrZh: false,
};

export interface LibrarySearchFieldCounts {
  readonly all: number;
  readonly body: number;
  readonly audio: number;
  readonly ocr: number;
  readonly meta: number;
}

export const EMPTY_SEARCH_FIELD_COUNTS: LibrarySearchFieldCounts = {
  all: 0,
  body: 0,
  audio: 0,
  ocr: 0,
  meta: 0,
};

export interface LibraryPostSearchHit {
  readonly matchedFields: readonly LibraryMatchFieldKey[];
  readonly primaryField: LibraryMatchFieldKey;
  readonly primaryFieldLabel: string;
  readonly isMetadataOnly: boolean;
  readonly snippet: string;
  readonly matchCount: number;
  readonly metaMatchLabels: readonly string[];
}

export interface LibraryFollowCoverage {
  readonly followedTotal: number;
  readonly followedIndexed: number;
  readonly followedUnindexed: number;
  readonly followedUnlinked: number;
}

export const EMPTY_FOLLOW_COVERAGE: LibraryFollowCoverage = {
  followedTotal: 0,
  followedIndexed: 0,
  followedUnindexed: 0,
  followedUnlinked: 0,
};

export const READER_SCHEMA_VERSION = 1;

export interface LibrarySavedFilterQuery {
  readonly scope: 'all' | 'page' | 'bookmarks';
  readonly pageId: string | null;
  readonly platform: PostPlatform | '';
  readonly filter: LibraryPostsQuickFilter;
  readonly sort: LibraryPostsSort;
  readonly search: string;
  readonly searchField: LibrarySearchField;
  readonly pageIds: readonly string[];
  readonly followedOnly: boolean;
  readonly datePreset: LibraryDatePreset;
  readonly dateFromYmd: string;
  readonly dateToYmd: string;
  readonly minLikes: number | null;
  readonly minComments: number | null;
  readonly hasZh: boolean;
  readonly hasAudioZh: boolean;
  readonly hasOcrZh: boolean;
}

export interface LibrarySavedFilterRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly schemaVersion: number;
  readonly name: string;
  readonly query: LibrarySavedFilterQuery;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly invalidPageIds: readonly string[];
  readonly unsupportedSchema: boolean;
}

export interface LibraryReadingLightboxAnchor {
  readonly postRowId: string;
  readonly fieldKey: LibraryMatchFieldKey | null;
  readonly matchIndex: number;
}

export interface LibraryReadingSessionRecord {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly schemaVersion: number;
  readonly scope: 'all' | 'page' | 'bookmarks';
  readonly pageId: string | null;
  readonly pageBindingSignature: string;
  readonly viewMode: 'list' | 'gallery';
  readonly query: LibrarySavedFilterQuery;
  readonly offset: number;
  readonly anchorPostRowId: string | null;
  readonly anchorPostId: string;
  readonly anchorPageId: string | null;
  readonly anchorSubBindingSignature: string;
  readonly anchorOffsetTop: number;
  readonly lightbox: LibraryReadingLightboxAnchor | null;
  readonly clientUpdatedAtMs: number;
  readonly updatedAtMs: number;
  readonly summaryLabel: string;
}

export interface LiteralMatchRange {
  readonly start: number;
  readonly end: number;
}

export interface SearchablePostFields {
  readonly sheetRowNumber: number;
  readonly postId: string;
  readonly pageName: string;
  readonly pageNameZh: string;
  readonly contentText: string;
  readonly contentTextZh: string;
  readonly audioTextZh: string;
  readonly ocrTextZh: string;
}

export function unicodeCodePointLength(raw: string): number {
  let count = 0;
  for (const _cp of raw) {
    count += 1;
  }
  return count;
}

export function escapeSqlLikeLiteral(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function isSinglePageNumericRowQuery(
  query: string,
  hasPageScope: boolean,
  searchField: LibrarySearchField = 'all',
): number | null {
  if (!hasPageScope || searchField !== 'all') return null;
  const trimmed = query.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function matchFieldLabel(field: LibraryMatchFieldKey, sheetRowNumber?: number): string {
  switch (field) {
    case 'content_zh':
      return '中文正文';
    case 'content_orig':
      return '正文原文';
    case 'audio_zh':
      return '音频译文';
    case 'ocr_zh':
      return '画面文字';
    case 'page_name':
      return '专页名';
    case 'post_id':
      return '贴文 ID';
    case 'sheet_row':
      return sheetRowNumber !== undefined ? `原表第 ${sheetRowNumber} 行` : '原表行号';
  }
}

export function isTextMatchField(field: LibraryMatchFieldKey): boolean {
  return (
    field === 'content_zh' || field === 'content_orig' || field === 'audio_zh' || field === 'ocr_zh'
  );
}

/**
 * Pure literal substring search (case-insensitive by default, optional case-sensitive),
 * preserving exact UTF-16 code unit offsets even when Unicode lowercasing changes lengths.
 * Treats `%`, `_`, `\`, quotes, HTML tags, Emoji, Burmese, and FTS operators as plain literals.
 */
export function findLiteralMatchRanges(
  text: string,
  rawQuery: string,
  caseSensitive = false,
): readonly LiteralMatchRange[] {
  const query = rawQuery.trim();
  if (!query || !text) return [];
  if (caseSensitive) {
    const out: LiteralMatchRange[] = [];
    let pos = 0;
    while (pos <= text.length - query.length) {
      const idx = text.indexOf(query, pos);
      if (idx < 0) break;
      out.push({ start: idx, end: idx + query.length });
      pos = idx + query.length;
    }
    return out;
  }

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return [];

  // Fast path: 1:1 UTF-16 code-unit length preservation (true for >99.99% of strings)
  if (lowerText.length === text.length) {
    const out: LiteralMatchRange[] = [];
    let pos = 0;
    while (pos <= lowerText.length - lowerQuery.length) {
      const idx = lowerText.indexOf(lowerQuery, pos);
      if (idx < 0) break;
      out.push({ start: idx, end: idx + lowerQuery.length });
      pos = idx + lowerQuery.length;
    }
    return out;
  }

  // Fallback for rare Unicode characters whose lowercase expands/shrinks UTF-16 length
  const foldedChars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let offset = 0;
  for (const cp of text) {
    const end = offset + cp.length;
    const lowered = cp.toLowerCase();
    for (let i = 0; i < lowered.length; i += 1) {
      foldedChars.push(lowered[i] ?? '');
      origStarts.push(offset);
      origEnds.push(end);
    }
    offset = end;
  }
  const joined = foldedChars.join('');
  const out: LiteralMatchRange[] = [];
  let pos = 0;
  while (pos <= joined.length - lowerQuery.length) {
    const idx = joined.indexOf(lowerQuery, pos);
    if (idx < 0) break;
    const start = origStarts[idx] ?? 0;
    const end = origEnds[idx + lowerQuery.length - 1] ?? start;
    out.push({ start, end });
    pos = idx + lowerQuery.length;
  }
  return out;
}

export function hasLiteralMatch(text: string, rawQuery: string, caseSensitive = false): boolean {
  return findLiteralMatchRanges(text, rawQuery, caseSensitive).length > 0;
}

function isSentenceBoundaryChar(ch: string): boolean {
  return (
    ch === '。' ||
    ch === '！' ||
    ch === '？' ||
    ch === '!' ||
    ch === '?' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '；' ||
    ch === ';'
  );
}

function clampLeftBoundary(text: string, idx: number): number {
  let i = Math.max(0, Math.min(text.length, idx));
  // Never slice in the middle of a UTF-16 surrogate pair
  if (i > 0 && i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) {
      i -= 1;
    }
  }
  return i;
}

function clampRightBoundary(text: string, idx: number): number {
  let i = Math.max(0, Math.min(text.length, idx));
  if (i > 0 && i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
    }
  }
  return i;
}

/**
 * Extracts a concise snippet centered around the first literal match, preferring natural
 * sentence boundaries while ensuring even a match near the end of a 6,500+ char transcript
 * is clearly visible and centered.
 */
export function buildCenteredSnippet(
  rawText: string,
  rawQuery: string,
  maxLength = 104,
  caseSensitive = false,
): string {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const ranges = findLiteralMatchRanges(text, rawQuery, caseSensitive);
  const first = ranges[0];
  if (!first) {
    return text.length > maxLength
      ? `${text.slice(0, clampRightBoundary(text, maxLength)).trimEnd()}…`
      : text;
  }

  const matchLen = first.end - first.start;
  const budget = Math.max(maxLength, matchLen + 24);
  if (text.length <= budget) return text;

  const halfSide = Math.max(16, Math.floor((budget - matchLen) / 2));
  let start = clampLeftBoundary(text, first.start - halfSide);
  let end = clampRightBoundary(text, first.end + halfSide);

  if (end - start < budget) {
    if (start === 0) {
      end = clampRightBoundary(text, Math.min(text.length, start + budget));
    } else if (end === text.length) {
      start = clampLeftBoundary(text, Math.max(0, end - budget));
    }
  }

  // Pull left start slightly right to a sentence boundary if one sits near the left edge
  if (start > 0) {
    const leftWindowEnd = Math.min(first.start, start + 18);
    for (let i = leftWindowEnd - 1; i >= start; i -= 1) {
      const ch = text[i] ?? '';
      if (isSentenceBoundaryChar(ch)) {
        start = clampLeftBoundary(text, i + 1);
        break;
      }
    }
  }

  // Pull right end slightly left to a sentence boundary if one sits near the right edge
  if (end < text.length) {
    const rightWindowStart = Math.max(first.end, end - 18);
    for (let i = rightWindowStart; i < end; i += 1) {
      const ch = text[i] ?? '';
      if (isSentenceBoundaryChar(ch)) {
        end = clampRightBoundary(text, i + 1);
        break;
      }
    }
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

export function estimateCodePointVisualUnits(cp: string): number {
  const code = cp.codePointAt(0) ?? 0;
  // Zero-width / combining marks (e.g. Burmese vowel/diacritic signs U+102B..U+103E, U+0300..U+036F)
  if (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x102b && code <= 0x103e) ||
    (code >= 0x1056 && code <= 0x1059) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0xfe00 && code <= 0xfe0f)
  ) {
    return 0.25;
  }
  // CJK, fullwidth, Hiragana/Katakana, Hangul, Emoji -> ~2 narrow units
  if (
    code >= 0x1f000 ||
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function measureTextVisualUnits(text: string): number {
  let units = 0;
  for (const cp of text) {
    units += estimateCodePointVisualUnits(cp);
  }
  return units;
}

/**
 * Width-aware snippet extractor guaranteeing the first literal match sits well inside the
 * visible single-line (List) or 2-line (Gallery) container across 1440/1280/1024 viewports.
 * Allocates <= 26% of remaining visual width before the keyword (truncating prefix first),
 * preserving the full keyword and as much trailing context as fits without breaking surrogates.
 */
export function buildWidthAwareSnippet(
  rawText: string,
  rawQuery: string,
  maxVisualUnits = 44,
  options?: {
    readonly prefixRatio?: number;
    readonly maxPrefixUnits?: number;
    readonly caseSensitive?: boolean;
  },
): string {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const ranges = findLiteralMatchRanges(text, rawQuery, options?.caseSensitive ?? false);
  const first = ranges[0];
  const budgetUnits = Math.max(14, maxVisualUnits);

  if (!first) {
    if (measureTextVisualUnits(text) <= budgetUnits) return text;
    let acc = 0;
    let endIdx = 0;
    for (const cp of text) {
      const u = estimateCodePointVisualUnits(cp);
      if (acc + u > budgetUnits - 2) break;
      acc += u;
      endIdx += cp.length;
    }
    return `${text.slice(0, clampRightBoundary(text, endIdx)).trimEnd()}…`;
  }

  const matchText = text.slice(first.start, first.end);
  const matchUnits = measureTextVisualUnits(matchText);
  const totalUnits = measureTextVisualUnits(text);
  if (totalUnits <= budgetUnits) return text;

  const remaining = Math.max(4, budgetUnits - matchUnits - 3);
  const prefixRatio = options?.prefixRatio ?? 0.25;
  const maxPrefixCap = options?.maxPrefixUnits ?? Math.max(6, Math.floor(budgetUnits * 0.28));
  const prefixBudget = Math.min(maxPrefixCap, Math.max(4, Math.floor(remaining * prefixRatio)));
  const suffixBudget = Math.max(6, remaining - prefixBudget);

  // Walk backward by code points from first.start up to prefixBudget
  const prefixSlice = text.slice(0, first.start);
  const prefixCps = Array.from(prefixSlice);
  let usedPrefix = 0;
  let takePrefixCount = 0;
  for (let i = prefixCps.length - 1; i >= 0; i -= 1) {
    const cp = prefixCps[i] ?? '';
    const u = estimateCodePointVisualUnits(cp);
    if (usedPrefix + u > prefixBudget) break;
    usedPrefix += u;
    takePrefixCount += 1;
  }
  const takenPrefix = prefixCps.slice(prefixCps.length - takePrefixCount).join('');
  const hasLeadingClip = takePrefixCount < prefixCps.length;

  // Walk forward by code points from first.end up to suffixBudget + unused prefix budget
  const extraForSuffix = Math.max(0, prefixBudget - usedPrefix);
  const effectiveSuffixBudget = suffixBudget + extraForSuffix;
  const suffixSlice = text.slice(first.end);
  let usedSuffix = 0;
  let suffixEndIdx = 0;
  for (const cp of suffixSlice) {
    const u = estimateCodePointVisualUnits(cp);
    if (usedSuffix + u > effectiveSuffixBudget) break;
    usedSuffix += u;
    suffixEndIdx += cp.length;
  }
  const takenSuffix = suffixSlice.slice(0, clampRightBoundary(suffixSlice, suffixEndIdx));
  const hasTrailingClip = suffixEndIdx < suffixSlice.length;

  const leftStr = hasLeadingClip ? `…${takenPrefix.trimStart()}` : takenPrefix;
  const rightStr = hasTrailingClip ? `${takenSuffix.trimEnd()}…` : takenSuffix;
  return `${leftStr}${matchText}${rightStr}`;
}

export function matchesExactPostIdQuery(postId: string, rawQuery: string): boolean {
  const q = rawQuery.trim();
  const pid = postId.trim();
  if (!q || !pid) return false;
  // Explicit `#`-prefixed post ID must match full exact value (case-sensitive, preserving `#` and leading zeros)
  if (q.startsWith('#')) {
    return pid === q;
  }
  if (/^0+[0-9a-zA-Z]/.test(q)) {
    return pid === q || pid.includes(q);
  }
  return pid.toLowerCase().includes(q.toLowerCase());
}

export interface PostSearchFieldBuckets {
  readonly contentZh: boolean;
  readonly contentOrig: boolean;
  readonly audioZh: boolean;
  readonly ocrZh: boolean;
  readonly pageName: boolean;
  readonly postId: boolean;
  readonly sheetRow: boolean;
  readonly matchesBody: boolean;
  readonly matchesAudio: boolean;
  readonly matchesOcr: boolean;
  readonly matchesMeta: boolean;
  readonly matchesAll: boolean;
}

export function classifyPostSearchBuckets(
  post: SearchablePostFields,
  rawQuery: string,
  hasPageScope: boolean,
): PostSearchFieldBuckets {
  const q = rawQuery.trim();
  if (!q) {
    return {
      contentZh: false,
      contentOrig: false,
      audioZh: false,
      ocrZh: false,
      pageName: false,
      postId: false,
      sheetRow: false,
      matchesBody: false,
      matchesAudio: false,
      matchesOcr: false,
      matchesMeta: false,
      matchesAll: false,
    };
  }
  const cleanField = (s: string) => {
    const t = s.trim();
    return t && t !== '/' ? s : '';
  };
  const contentZh = hasLiteralMatch(cleanField(post.contentTextZh), q);
  const contentOrig = hasLiteralMatch(cleanField(post.contentText), q);
  const audioZh = hasLiteralMatch(cleanField(post.audioTextZh), q);
  const ocrZh = hasLiteralMatch(cleanField(post.ocrTextZh), q);
  const pageName = hasLiteralMatch(post.pageName, q) || hasLiteralMatch(post.pageNameZh, q);
  const postId = matchesExactPostIdQuery(post.postId, q);
  const rowTarget = isSinglePageNumericRowQuery(q, hasPageScope, 'all');
  const sheetRow = rowTarget !== null && post.sheetRowNumber === rowTarget;

  const matchesBody = contentZh || contentOrig;
  const matchesAudio = audioZh;
  const matchesOcr = ocrZh;
  const matchesMeta = pageName || postId || sheetRow;
  const matchesAll = matchesBody || matchesAudio || matchesOcr || matchesMeta;
  return {
    contentZh,
    contentOrig,
    audioZh,
    ocrZh,
    pageName,
    postId,
    sheetRow,
    matchesBody,
    matchesAudio,
    matchesOcr,
    matchesMeta,
    matchesAll,
  };
}

export function matchesSearchFieldScope(
  buckets: PostSearchFieldBuckets,
  searchField: LibrarySearchField,
): boolean {
  switch (searchField) {
    case 'body':
      return buckets.matchesBody;
    case 'audio':
      return buckets.matchesAudio;
    case 'ocr':
      return buckets.matchesOcr;
    case 'all':
      return buckets.matchesAll;
  }
}

export function evaluatePostSearchHit(
  post: SearchablePostFields,
  rawQuery: string,
  searchField: LibrarySearchField,
  hasPageScope: boolean,
): LibraryPostSearchHit | null {
  const q = rawQuery.trim();
  if (!q) return null;
  const b = classifyPostSearchBuckets(post, q, hasPageScope);
  if (!matchesSearchFieldScope(b, searchField)) return null;

  const matchedFields: LibraryMatchFieldKey[] = [];
  const metaMatchLabels: string[] = [];

  if (searchField === 'all' || searchField === 'body') {
    if (b.contentZh) matchedFields.push('content_zh');
    if (b.contentOrig) matchedFields.push('content_orig');
  }
  if (searchField === 'all' || searchField === 'audio') {
    if (b.audioZh) matchedFields.push('audio_zh');
  }
  if (searchField === 'all' || searchField === 'ocr') {
    if (b.ocrZh) matchedFields.push('ocr_zh');
  }
  if (searchField === 'all') {
    if (b.sheetRow) {
      matchedFields.push('sheet_row');
      metaMatchLabels.push(`原表第 ${post.sheetRowNumber} 行`);
    }
    if (b.postId) {
      matchedFields.push('post_id');
      metaMatchLabels.push('贴文 ID');
    }
    if (b.pageName) {
      matchedFields.push('page_name');
      metaMatchLabels.push('专页名');
    }
  }

  const primaryField = matchedFields[0] ?? 'content_zh';
  const isMetadataOnly = matchedFields.every((f) => !isTextMatchField(f));

  const fieldText = (f: LibraryMatchFieldKey): string => {
    switch (f) {
      case 'content_zh':
        return post.contentTextZh;
      case 'content_orig':
        return post.contentText;
      case 'audio_zh':
        return post.audioTextZh;
      case 'ocr_zh':
        return post.ocrTextZh;
      case 'page_name':
        return [post.pageName, post.pageNameZh].filter(Boolean).join(' / ');
      case 'post_id':
        return post.postId;
      case 'sheet_row':
        return `原表第 ${post.sheetRowNumber} 行`;
    }
  };

  let totalTextMatches = 0;
  for (const f of matchedFields) {
    if (isTextMatchField(f)) {
      totalTextMatches += findLiteralMatchRanges(fieldText(f), q).length;
    }
  }

  const snippet = isMetadataOnly
    ? primaryField === 'sheet_row'
      ? `原表第 ${post.sheetRowNumber} 行`
      : primaryField === 'post_id'
        ? `贴文 ID：${post.postId}`
        : `专页：${fieldText('page_name')}`
    : buildCenteredSnippet(fieldText(primaryField), q, 112);

  return {
    matchedFields,
    primaryField,
    primaryFieldLabel: matchFieldLabel(primaryField, post.sheetRowNumber),
    isMetadataOnly,
    snippet,
    matchCount: isMetadataOnly ? metaMatchLabels.length : totalTextMatches,
    metaMatchLabels,
  };
}

export function parseLocalYmdParts(
  ymd: string,
): { readonly year: number; readonly month: number; readonly day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const year = Number.parseInt(m[1], 10);
  const month = Number.parseInt(m[2], 10);
  const day = Number.parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(year, month - 1, day);
  if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

/**
 * Resolves inclusive local-calendar timestamp range [startMs, endMs] for date presets.
 * - `7d`: today + previous 6 local calendar days (7 calendar days total), recomputed dynamically.
 * - `30d`: today + previous 29 local calendar days (30 calendar days total).
 * - `custom`: inclusive [fromYmd 00:00:00.000, toYmd 23:59:59.999] in local calendar time.
 */
export function resolveLocalCalendarDateRangeMs(
  preset: LibraryDatePreset,
  fromYmd: string,
  toYmd: string,
  nowMs = Date.now(),
): { readonly startMs: number | null; readonly endMs: number | null; readonly active: boolean } {
  if (preset === '7d' || preset === '30d') {
    const daysBack = preset === '7d' ? 6 : 29;
    const now = new Date(nowMs);
    const start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - daysBack,
      0,
      0,
      0,
      0,
    ).getTime();
    const end = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      23,
      59,
      59,
      999,
    ).getTime();
    return { startMs: start, endMs: end, active: true };
  }
  if (preset === 'custom') {
    const f = parseLocalYmdParts(fromYmd);
    const t = parseLocalYmdParts(toYmd);
    if (!f && !t) return { startMs: null, endMs: null, active: false };
    const startMs = f ? new Date(f.year, f.month - 1, f.day, 0, 0, 0, 0).getTime() : null;
    const endMs = t ? new Date(t.year, t.month - 1, t.day, 23, 59, 59, 999).getTime() : null;
    return { startMs, endMs, active: true };
  }
  return { startMs: null, endMs: null, active: false };
}

export function countActiveCombinedFilters(f: LibraryCombinedFilterState): number {
  let n = 0;
  if (f.pageIds.length > 0) n += 1;
  if (f.followedOnly) n += 1;
  if (f.datePreset === '7d' || f.datePreset === '30d') n += 1;
  else if (f.datePreset === 'custom' && (f.dateFromYmd.trim() || f.dateToYmd.trim())) n += 1;
  if (f.minLikes !== null) n += 1;
  if (f.minComments !== null) n += 1;
  if (f.hasZh) n += 1;
  if (f.hasAudioZh) n += 1;
  if (f.hasOcrZh) n += 1;
  return n;
}

export function normalizeSavedFilterQuery(
  raw: Partial<LibrarySavedFilterQuery>,
): LibrarySavedFilterQuery {
  const scope = raw.scope === 'page' || raw.scope === 'bookmarks' ? raw.scope : 'all';
  const pageId =
    scope === 'page' && typeof raw.pageId === 'string' && raw.pageId.trim()
      ? raw.pageId.trim()
      : null;
  const pageIds =
    scope === 'page'
      ? []
      : Array.isArray(raw.pageIds)
        ? [...new Set(raw.pageIds.map((v) => String(v).trim()).filter(Boolean))].sort()
        : [];
  const platform =
    scope === 'page'
      ? ''
      : raw.platform === 'facebook' ||
          raw.platform === 'instagram' ||
          raw.platform === 'youtube' ||
          raw.platform === 'tiktok'
        ? raw.platform
        : '';
  const filter: LibraryPostsQuickFilter =
    scope === 'bookmarks'
      ? 'bookmarked'
      : raw.filter === 'missing_audio' ||
          raw.filter === 'missing_zh' ||
          raw.filter === 'high_likes_zh' ||
          raw.filter === 'bookmarked' ||
          raw.filter === 'duplicate'
        ? raw.filter
        : 'all';
  const sort: LibraryPostsSort =
    raw.sort === 'likes_desc' ||
    raw.sort === 'comments_desc' ||
    raw.sort === 'row_asc' ||
    raw.sort === 'row_desc' ||
    raw.sort === 'viral_desc' ||
    raw.sort === 'unread_first' ||
    raw.sort === 'random'
      ? raw.sort
      : 'published_desc';
  const searchField: LibrarySearchField =
    raw.searchField === 'body' || raw.searchField === 'audio' || raw.searchField === 'ocr'
      ? raw.searchField
      : 'all';
  const datePreset: LibraryDatePreset =
    raw.datePreset === '7d' || raw.datePreset === '30d' || raw.datePreset === 'custom'
      ? raw.datePreset
      : 'all';
  const minLikes =
    typeof raw.minLikes === 'number' && Number.isFinite(raw.minLikes) && raw.minLikes >= 0
      ? Math.trunc(raw.minLikes)
      : null;
  const minComments =
    typeof raw.minComments === 'number' && Number.isFinite(raw.minComments) && raw.minComments >= 0
      ? Math.trunc(raw.minComments)
      : null;
  return {
    scope,
    pageId,
    platform,
    filter,
    sort,
    search: typeof raw.search === 'string' ? raw.search.trim() : '',
    searchField,
    pageIds,
    followedOnly: scope === 'page' ? false : Boolean(raw.followedOnly),
    datePreset,
    dateFromYmd:
      datePreset === 'custom' && typeof raw.dateFromYmd === 'string' ? raw.dateFromYmd.trim() : '',
    dateToYmd:
      datePreset === 'custom' && typeof raw.dateToYmd === 'string' ? raw.dateToYmd.trim() : '',
    minLikes,
    minComments,
    hasZh: Boolean(raw.hasZh),
    hasAudioZh: Boolean(raw.hasAudioZh),
    hasOcrZh: Boolean(raw.hasOcrZh),
  };
}
