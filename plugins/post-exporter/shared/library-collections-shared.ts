/**
 * Shared pure types and helpers for Reading Phase 2 ("我的收藏" local collections).
 * Zero Node or DOM dependencies so server SQLite and React UI share identical rules.
 */
import {
  buildWidthAwareSnippet,
  findLiteralMatchRanges,
  unicodeCodePointLength,
} from './library-reading-shared.js';

export const COLLECTION_SCHEMA_VERSION = 1;

export type CollectionItemType = 'post' | 'copy' | 'visual';

export type CollectionCopyFieldKey =
  'content_zh' | 'content_orig' | 'audio_orig' | 'audio_zh' | 'ocr_orig' | 'ocr_zh';

export type CollectionOriginKind = 'current' | 'legacy_no_snapshot';

export type CollectionSourceStatus = 'available' | 'needs_check' | 'unavailable';

export type CollectionVisualStorageKind = 'source_ref' | 'local_copy';

export type CollectionSortKind = 'collected_desc' | 'collected_asc';

export interface CollectionFolderRecord {
  readonly id: string;
  readonly directoryId: string;
  readonly directoryArchived: boolean;
  readonly name: string;
  readonly itemCount: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly coverImages?: readonly string[];
  readonly directoryName?: string;
}

export interface CollectionCountsByType {
  readonly post: number;
  readonly copy: number;
  readonly visual: number;
  readonly unresolvedPost: number;
  readonly archivedTotal: number;
}

export interface CollectionArchivedDirectorySummary {
  readonly directoryId: string;
  readonly directoryName: string;
  readonly postCount: number;
  readonly copyCount: number;
  readonly visualCount: number;
  readonly totalCount: number;
  readonly latestCollectedAtMs: number;
}

export interface CollectionItemSummaryRecord {
  readonly id: string;
  readonly directoryId: string;
  readonly directoryNameSnapshot: string;
  readonly directoryArchived: boolean;
  readonly itemType: CollectionItemType;
  readonly originKind: CollectionOriginKind;
  readonly sourceRecordId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly subBindingSignature: string;
  readonly platform: string;
  readonly exactPostId: string;
  readonly postUrl: string;
  readonly publishedAtText: string;
  readonly publishedAtEpochMs: number | null;
  readonly historicalRowNumber: number | null;
  readonly sourceField: CollectionCopyFieldKey | '';
  readonly sourceFieldLabel: string;
  readonly isFullField: boolean;
  readonly contentHash: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly excerptText: string;
  readonly hasContext: boolean;
  readonly visualStorageKind: CollectionVisualStorageKind;
  readonly visualIdentity?: string;
  readonly hasVisualSource: boolean;
  readonly visualSourceChanged?: boolean;
  readonly assetId: string | null;
  readonly assetAvailable: boolean;
  readonly legacyStatus: string;
  readonly legacyLabel: string;
  readonly note: string;
  readonly folderIds: readonly string[];
  readonly folderNames: readonly string[];
  readonly collectedAtMs: number;
  readonly updatedAtMs: number;
  readonly sourceStatus: CollectionSourceStatus;
  readonly sourceChanged: boolean;
  readonly searchSnippet?: string;
  readonly searchMatchedIn?: 'excerpt' | 'note' | 'source' | 'full_snapshot' | null;
}

export interface CollectionItemDetailRecord extends CollectionItemSummaryRecord {
  readonly snapshotFullText: string | null;
  readonly contextBefore: string;
  readonly contextAfter: string;
  readonly postSnapshot: {
    readonly contentTextZh: string;
    readonly contentText: string;
    readonly audioTextZh: string;
    readonly audioText: string;
    readonly ocrTextZh: string;
    readonly ocrText: string;
  } | null;
  readonly currentFieldText: string | null;
  readonly currentFieldHash: string | null;
  readonly currentLivePostExists: boolean;
  readonly currentLiveRowNumber: number | null;
  readonly currentLivePageName: string;
  readonly currentLiveHasThumb: boolean;
  readonly currentLiveThumbAvailableInCache: boolean;
  readonly sourceStatusMessage: string;
  readonly canLocateInLibrary: boolean;
  readonly canLocateExactTextInCurrent: boolean;
}

export interface CollectionSummaryPayload {
  readonly ok: boolean;
  readonly directoryId: string;
  readonly counts: CollectionCountsByType;
  readonly folders: readonly CollectionFolderRecord[];
  readonly unfiledCount: number;
  readonly archivedDirectories: readonly CollectionArchivedDirectorySummary[];
}

export interface CollectionItemsQueryPayload {
  readonly ok: boolean;
  readonly items: readonly CollectionItemSummaryRecord[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly queryMs: number;
  readonly counts: CollectionCountsByType;
  readonly folders: readonly CollectionFolderRecord[];
  readonly unfiledCount: number;
  readonly archivedDirectories: readonly CollectionArchivedDirectorySummary[];
}

export const RESERVED_COLLECTION_FOLDER_NAMES = new Set(['全部', '未归夹', '已归档目录', '待核对']);

export function copyFieldLabel(field: CollectionCopyFieldKey | string): string {
  switch (field) {
    case 'content_zh':
      return '中文正文';
    case 'content_orig':
      return '正文原文';
    case 'audio_orig':
      return '音频转写';
    case 'audio_zh':
      return '音频译文';
    case 'ocr_orig':
      return '画面原文';
    case 'ocr_zh':
      return '画面文字';
    default:
      return '文案';
  }
}

export function normalizeCopyFieldText(raw: string): string {
  const trimmed = raw.trim();
  return trimmed && trimmed !== '/' ? trimmed : '';
}

export function normalizeCollectionFolderName(raw: string): {
  readonly display: string;
  readonly normalized: string;
  readonly error: string | null;
} {
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  if (!collapsed) {
    return { display: '', normalized: '', error: '请输入收藏夹名称' };
  }
  if (unicodeCodePointLength(collapsed) > 24) {
    return { display: collapsed, normalized: '', error: '收藏夹名称最多 24 个字符' };
  }
  const normalized = collapsed.toLowerCase();
  if (RESERVED_COLLECTION_FOLDER_NAMES.has(collapsed)) {
    return { display: collapsed, normalized, error: `「${collapsed}」为保留名称，请换一个名称` };
  }
  return { display: collapsed, normalized, error: null };
}

export function isSurrogateMidBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

/**
 * Validates that [startOffset, endOffset) strictly slices `selectedText` inside `fullText`
 * without guessing via indexOf and without splitting UTF-16 surrogate pairs.
 */
export function validateFieldSelectionSlice(params: {
  readonly fullText: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly selectedText: string;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { fullText, startOffset, endOffset, selectedText } = params;
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset)) {
    return { ok: false, reason: '选区起止位置无效' };
  }
  if (startOffset < 0 || endOffset <= startOffset || endOffset > fullText.length) {
    return { ok: false, reason: '选区超出当前字段范围，请重新划选' };
  }
  if (
    isSurrogateMidBoundary(fullText, startOffset) ||
    isSurrogateMidBoundary(fullText, endOffset)
  ) {
    return { ok: false, reason: '选区切分了表情符号边界，请重新划选' };
  }
  if (!selectedText.trim()) {
    return { ok: false, reason: '仅包含空白字符，无法收藏选段' };
  }
  const actual = fullText.slice(startOffset, endOffset);
  if (actual !== selectedText) {
    return { ok: false, reason: '选区内容与当前字段文本不一致，请重新划选' };
  }
  return { ok: true };
}

export function extractSafeContextAround(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxCharsEachSide = 120,
): { readonly before: string; readonly after: string } {
  let leftStart = Math.max(0, startOffset - maxCharsEachSide);
  if (isSurrogateMidBoundary(fullText, leftStart)) leftStart += 1;
  let rightEnd = Math.min(fullText.length, endOffset + maxCharsEachSide);
  if (isSurrogateMidBoundary(fullText, rightEnd)) rightEnd -= 1;
  return {
    before: fullText.slice(leftStart, startOffset),
    after: fullText.slice(endOffset, rightEnd),
  };
}

export function buildCollectionListExcerpt(
  fullText: string,
  startOffset: number,
  endOffset: number,
  isFullField: boolean,
  maxSummaryCodePoints = 320,
): string {
  const rawSlice = isFullField ? fullText : fullText.slice(startOffset, endOffset);
  const cps = Array.from(rawSlice);
  if (cps.length <= maxSummaryCodePoints) return rawSlice;
  return `${cps.slice(0, maxSummaryCodePoints).join('')}…`;
}

export function buildCollectionSearchSnippet(
  text: string,
  query: string,
  maxVisualUnits = 64,
): string {
  const trimmed = query.trim();
  if (!trimmed) return text;
  if (findLiteralMatchRanges(text, trimmed).length === 0) return text;
  return buildWidthAwareSnippet(text, trimmed, maxVisualUnits, {
    prefixRatio: 0.24,
    maxPrefixUnits: Math.min(16, Math.max(4, Math.floor(maxVisualUnits * 0.24))),
  });
}
