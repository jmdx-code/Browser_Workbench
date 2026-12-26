import type { UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import { STANDARD_17_COLUMNS, type ExportColumnKey, type ExportPresetColumn } from './types.js';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDateTimeYmdHm(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  if (!Number.isFinite(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
}

export function formatHashPrefixedId(rawId: string): string {
  const clean = rawId.trim().replace(/^#+/, '');
  return clean ? `#${clean}` : '';
}

function formatOptionalCount(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

export function extractColumnCellValue(post: UnifiedPostRecord, key: ExportColumnKey): string {
  switch (key) {
    case 'postId':
      return formatHashPrefixedId(post.postId ?? '');
    case 'postUrl':
      return post.postUrl ?? '';
    case 'publishedAt':
      return formatLocalDateTimeYmdHm(post.publishedAtEpochMs ?? null);
    case 'imageUrl':
      return post.hostedImageUrl || post.imageUrls?.[0] || '';
    case 'likesCount':
      return formatOptionalCount(post.likesCount);
    case 'commentsCount':
      return formatOptionalCount(post.commentsCount);
    case 'sharesCount':
      return formatOptionalCount(post.sharesCount);
    case 'contentText':
      return post.contentText ?? '';
    case 'contentTextTranslated':
      return post.contentTextTranslated ?? '';
    case 'ocrText':
      return (post.ocrText ?? '').trim() ? post.ocrText : '/';
    case 'ocrTextTranslated':
      return post.ocrTextTranslated ?? '';
    case 'audioText':
      return post.audioText ?? '';
    case 'audioTextTranslated':
      return post.audioTextTranslated ?? '';
    case 'postType':
      return post.postType ?? '';
    case 'originType':
      return post.originType ?? '';
    case 'editedStatus':
      return post.editedStatus ?? '';
    case 'authorId':
      return formatHashPrefixedId(post.authorId ?? '');
    case 'authorName':
      return post.authorName ?? '';
    case 'viewsCount':
      return formatOptionalCount(post.viewsCount);
    case 'platform':
      return post.platform ?? '';
    case 'sourceUrl':
      return post.sourceUrl ?? '';
  }
}

export function buildExportMatrix(
  posts: readonly UnifiedPostRecord[],
  columns: readonly ExportPresetColumn[] = STANDARD_17_COLUMNS,
): { headers: string[]; rows: string[][] } {
  const cols = columns.length > 0 ? columns : STANDARD_17_COLUMNS;
  const headers = cols.map((c) => c.header);
  const rows = posts.map((post) => cols.map((col) => extractColumnCellValue(post, col.key)));
  return { headers, rows };
}

function escapeCsvCell(value: string): string {
  if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function escapeTsvCell(value: string): string {
  if (value.includes('\t') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function formatPostsAsTsv(
  posts: readonly UnifiedPostRecord[],
  columns: readonly ExportPresetColumn[] = STANDARD_17_COLUMNS,
  includeHeader = true,
): string {
  const { headers, rows } = buildExportMatrix(posts, columns);
  const lines: string[] = [];
  if (includeHeader) {
    lines.push(headers.map(escapeTsvCell).join('\t'));
  }
  for (const row of rows) {
    lines.push(row.map(escapeTsvCell).join('\t'));
  }
  return lines.join('\n');
}

export function formatPostsAsUtf8BomCsv(
  posts: readonly UnifiedPostRecord[],
  columns: readonly ExportPresetColumn[] = STANDARD_17_COLUMNS,
): string {
  const { headers, rows } = buildExportMatrix(posts, columns);
  const lines: string[] = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

export function formatPostsAsJson(
  posts: readonly UnifiedPostRecord[],
  columns: readonly ExportPresetColumn[] = STANDARD_17_COLUMNS,
): string {
  const cols = columns.length > 0 ? columns : STANDARD_17_COLUMNS;
  const items = posts.map((post) => {
    const obj: Record<string, string> = {};
    for (const col of cols) {
      obj[col.header] = extractColumnCellValue(post, col.key);
    }
    return obj;
  });
  return JSON.stringify(items, null, 2);
}
