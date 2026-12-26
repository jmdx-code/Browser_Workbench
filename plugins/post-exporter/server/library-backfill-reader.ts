import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import {
  coalesceColumnSpans,
  columnIndexToA1,
  extractUrlFromSheetCell,
  looksLikeSecondaryHeaderRow,
  normalizeHeaderText,
  quoteSheetTitle,
  readSheetHeaderRows,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import type { BackfillFieldGroup } from './library-backfill-schema.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import {
  isCellFormulaProtected,
  type SubSheetCellSnapshot,
  type SubSheetColumnEntry,
} from './library-write-planner.js';
import {
  exactPostIdentityKey,
  normalizeHeaderSignature,
  type WriteTargetDescriptor,
} from './library-write-schema.js';
import { POST_FIELD_KEYWORDS } from './sheet-matcher.js';
import type { ExportColumnKey } from './types.js';

const BACKFILL_READ_KEYS: readonly ExportColumnKey[] = [
  'postId',
  'postUrl',
  'postType',
  'imageUrl',
  'likesCount',
  'contentText',
  'contentTextTranslated',
  'ocrText',
  'ocrTextTranslated',
  'audioText',
  'audioTextTranslated',
];

const EXCLUDE_TRANSLATED_KEYS = new Set<ExportColumnKey>(['contentText', 'ocrText', 'audioText']);

const BACKFILL_EXTRA_EXACT_ALIASES: Readonly<Partial<Record<ExportColumnKey, readonly string[]>>> =
  {
    contentTextTranslated: ['中文文案', '正文中文', 'post_translation', 'content_translation'],
    ocrText: ['图片文字', '图片ocr', 'ocr文本', 'ocr_text', 'ocr_raw'],
    ocrTextTranslated: ['图片翻译', 'ocr译文', '图片中文', 'ocr_translation', 'ocr_zh'],
    likesCount: ['点赞数', 'likes_count'],
    imageUrl: ['封面图', 'image_url', 'image_urls'],
    audioText: ['音频转写', 'audio_transcript'],
    audioTextTranslated: ['音频译文', 'audio_translation', 'audio_zh'],
  };

function parseLikesCellCount(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const kMatch = /^(\d+(?:\.\d+)?)\s*([km万w])$/i.exec(cleaned);
  if (kMatch && kMatch[1] && kMatch[2]) {
    const base = Number(kMatch[1]);
    if (!Number.isFinite(base)) return null;
    const unit = kMatch[2].toLowerCase();
    const mult = unit === 'm' ? 1_000_000 : unit === '万' || unit === 'w' ? 10_000 : 1_000;
    return Math.max(0, Math.round(base * mult));
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

const BACKFILL_DISQUALIFIED_HEADER_RE =
  /备注|備註|备份|備份|草稿|临时|臨時|旧版|舊版|历史|歷史|测试|測試|副本|备用|備用|\b(?:note|notes|remark|remarks|backup|bak|draft|copy|old|temp|tmp|comment|comments|test)\b/i;

function extractStrictHeaderSegments(raw: string): readonly string[] {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];
  if (BACKFILL_DISQUALIFIED_HEADER_RE.test(trimmed)) return [];
  const segments = new Set<string>();
  const fullNorm = normalizeHeaderText(trimmed);
  if (fullNorm) segments.add(fullNorm);
  // Support clean bilingual headers like "贴文信息翻译 / Post Translation" or "贴文ID (Post ID)"
  const splitParts = trimmed
    .split(/[\r\n/|｜]+/)
    .flatMap((part) => {
      const m = /^([^()（）]+?)\s*[（(]([^()（）]+)[）)]$/.exec(part.trim());
      return m?.[1] && m[2] ? [m[1], m[2]] : [part];
    })
    .map((p) => normalizeHeaderText(p))
    .filter(Boolean);
  for (const seg of splitParts) {
    segments.add(seg);
  }
  return [...segments];
}

function buildExactAliasSetForKey(key: ExportColumnKey): ReadonlySet<string> {
  const base = POST_FIELD_KEYWORDS[key] ?? [];
  const extra = BACKFILL_EXTRA_EXACT_ALIASES[key] ?? [];
  return new Set([...base, ...extra].map((k) => normalizeHeaderText(k)).filter(Boolean));
}

export interface SparseBackfillRowSnapshot {
  readonly rowNumber: number;
  readonly postId: string;
  readonly exactIdKey: string;
  readonly postUrl: string;
  readonly postType: string;
  readonly imageUrl?: string;
  readonly likesCount?: number | null;
  readonly anyNonEmpty: boolean;
  readonly cellsByCol: ReadonlyMap<number, SubSheetCellSnapshot>;
}

export interface SparseBackfillSheetSnapshot {
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly sheetTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly dataStartRow: number;
  readonly headers: readonly string[];
  readonly headerSignature: string;
  readonly columnsByKey: ReadonlyMap<ExportColumnKey, SubSheetColumnEntry>;
  readonly ambiguousColumnKeys: ReadonlySet<ExportColumnKey>;
  readonly orderedColumns: readonly SubSheetColumnEntry[];
  readonly exactIdCounts: ReadonlyMap<string, number>;
  readonly uniqueRowNumByExactId: ReadonlyMap<string, number>;
  readonly rowsByNumber: ReadonlyMap<number, SparseBackfillRowSnapshot>;
}

interface RowSpan {
  readonly startRow: number;
  readonly endRow: number;
}

export function coalesceRowSpans(rowNumbers: readonly number[]): RowSpan[] {
  const sorted = [...new Set(rowNumbers.filter((r) => Number.isInteger(r) && r >= 1))].sort(
    (a, b) => a - b,
  );
  if (sorted.length === 0) return [];
  const spans: RowSpan[] = [];
  let startRow = sorted[0] ?? 1;
  let endRow = startRow;
  for (let i = 1; i < sorted.length; i += 1) {
    const r = sorted[i] ?? startRow;
    if (r === endRow + 1) {
      endRow = r;
    } else {
      spans.push({ startRow, endRow });
      startRow = r;
      endRow = r;
    }
  }
  spans.push({ startRow, endRow });
  return spans;
}

export function isValidBackfillPostUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isCellStrictlyBlank(cell: SubSheetCellSnapshot | undefined): boolean {
  if (!cell) return true;
  return (
    !isCellFormulaProtected(cell) &&
    cell.formatted.trim().length === 0 &&
    cell.formula.trim().length === 0
  );
}

export function isAudioApplicableForBackfill(params: {
  readonly postType: string;
  readonly postUrl: string;
}): boolean {
  const pt = params.postType.trim().toLowerCase();
  const url = params.postUrl.trim().toLowerCase();
  if (
    pt.includes('无音轨') ||
    pt.includes('no_audio') ||
    pt.includes('no audio') ||
    pt.includes('图文') ||
    pt.includes('图片') ||
    pt.includes('纯文本') ||
    pt.includes('文本') ||
    pt.includes('链接') ||
    pt.includes('photo') ||
    pt.includes('image') ||
    pt.includes('text') ||
    pt.includes('article')
  ) {
    return false;
  }
  if (
    pt.includes('视频') ||
    pt.includes('video') ||
    pt.includes('reel') ||
    pt.includes('shorts') ||
    pt.includes('直播') ||
    pt.includes('音频') ||
    pt.includes('audio') ||
    /\/(?:reel|reels|shorts|videos?|watch)\b/i.test(url) ||
    url.includes('youtu.be/') ||
    url.includes('tiktok.com/')
  ) {
    return true;
  }
  return false;
}

function buildRowSpanRanges(params: {
  readonly sheetTitle: string;
  readonly rowSpans: readonly RowSpan[];
  readonly colSpans: ReadonlyArray<{ readonly startCol: number; readonly endCol: number }>;
}): Array<{
  readonly range: string;
  readonly startRow: number;
  readonly endRow: number;
  readonly startCol: number;
  readonly endCol: number;
}> {
  const quoted = quoteSheetTitle(params.sheetTitle);
  const out: Array<{
    readonly range: string;
    readonly startRow: number;
    readonly endRow: number;
    readonly startCol: number;
    readonly endCol: number;
  }> = [];
  for (const rs of params.rowSpans) {
    for (const cs of params.colSpans) {
      out.push({
        range: `${quoted}!${columnIndexToA1(cs.startCol)}${rs.startRow}:${columnIndexToA1(cs.endCol)}${rs.endRow}`,
        startRow: rs.startRow,
        endRow: rs.endRow,
        startCol: cs.startCol,
        endCol: cs.endCol,
      });
    }
  }
  return out;
}

export function parseBackfillHeaders(
  rawRow1: readonly string[],
  rawRow2: readonly string[],
  sheetTitle: string,
): {
  readonly combinedHeaders: readonly string[];
  readonly headerSignature: string;
  readonly dataStartRow: number;
  readonly columnsByKey: Map<ExportColumnKey, SubSheetColumnEntry>;
  readonly ambiguousColumnKeys: Set<ExportColumnKey>;
  readonly orderedColumns: SubSheetColumnEntry[];
} {
  const hasSecondary = rawRow2.length > 0 && looksLikeSecondaryHeaderRow(rawRow1, rawRow2);
  const colLen = hasSecondary ? Math.max(rawRow1.length, rawRow2.length) : rawRow1.length;
  const combinedHeaders: string[] = [];
  for (let i = 0; i < colLen; i += 1) {
    const h1 = (rawRow1[i] ?? '').trim();
    const h2 = hasSecondary ? (rawRow2[i] ?? '').trim() : '';
    combinedHeaders.push(h1 || h2);
  }
  if (combinedHeaders.every((h) => h.length === 0)) {
    throw Error(`SUBSHEET_HEADERS_EMPTY: 子表「${sheetTitle}」第 1 行表头为空`);
  }

  const aliasSets = new Map<ExportColumnKey, ReadonlySet<string>>();
  for (const key of BACKFILL_READ_KEYS) {
    aliasSets.set(key, buildExactAliasSetForKey(key));
  }

  const matchedColsByKey = new Map<ExportColumnKey, number[]>();
  for (const key of BACKFILL_READ_KEYS) matchedColsByKey.set(key, []);
  const ambiguousColumnKeys = new Set<ExportColumnKey>();

  for (let colIndex = 0; colIndex < colLen; colIndex += 1) {
    const h1 = (rawRow1[colIndex] ?? '').trim();
    const h2 = hasSecondary ? (rawRow2[colIndex] ?? '').trim() : '';
    if (!h1 && !h2) continue;
    // If either header row on this column carries remark/backup/draft/old markers, disqualify the column completely!
    if (
      (h1 && BACKFILL_DISQUALIFIED_HEADER_RE.test(h1)) ||
      (h2 && BACKFILL_DISQUALIFIED_HEADER_RE.test(h2))
    ) {
      continue;
    }
    const cellSegments = new Set<string>([
      ...extractStrictHeaderSegments(h1),
      ...extractStrictHeaderSegments(h2),
    ]);
    if (cellSegments.size === 0) continue;

    const matchedKeysOnThisCol: ExportColumnKey[] = [];
    for (const key of BACKFILL_READ_KEYS) {
      const aliases = aliasSets.get(key);
      if (!aliases) continue;
      const excludeTranslated = EXCLUDE_TRANSLATED_KEYS.has(key);
      let hit = false;
      for (const seg of cellSegments) {
        if (excludeTranslated && /翻译|translated|_zh/i.test(seg)) continue;
        if (aliases.has(seg)) {
          hit = true;
          break;
        }
      }
      if (hit) matchedKeysOnThisCol.push(key);
    }

    if (matchedKeysOnThisCol.length > 1) {
      // One column matched two distinct roles (e.g. dual header mixes source & translated or zh & audio_zh) -> ambiguous!
      for (const key of matchedKeysOnThisCol) {
        ambiguousColumnKeys.add(key);
      }
    } else if (matchedKeysOnThisCol.length === 1 && matchedKeysOnThisCol[0]) {
      const key = matchedKeysOnThisCol[0];
      const list = matchedColsByKey.get(key);
      if (list) list.push(colIndex);
    }
  }

  const columnsByKey = new Map<ExportColumnKey, SubSheetColumnEntry>();
  const orderedColumns: SubSheetColumnEntry[] = [];

  for (const key of BACKFILL_READ_KEYS) {
    const cols = matchedColsByKey.get(key) ?? [];
    if (cols.length > 1) {
      ambiguousColumnKeys.add(key);
      continue;
    }
    if (ambiguousColumnKeys.has(key)) continue;
    const colIndex = cols[0];
    if (colIndex === undefined) continue;
    const entry: SubSheetColumnEntry = {
      key,
      colIndex,
      header: combinedHeaders[colIndex] || key,
    };
    columnsByKey.set(key, entry);
    orderedColumns.push(entry);
  }

  const signatureTokens = hasSecondary
    ? [...rawRow1, '__secondary_header_sep__', ...rawRow2]
    : rawRow1;
  return {
    combinedHeaders,
    headerSignature: normalizeHeaderSignature(signatureTokens),
    dataStartRow: hasSecondary ? 3 : 2,
    columnsByKey,
    ambiguousColumnKeys,
    orderedColumns,
  };
}

/**
 * Sparsely reads ONLY:
 *   1. Sheet metadata (strict gid match) + 1:2 headers
 *   2. Global `postId` column (exact duplicate check across entire sheet)
 *   3. Tight coalesced row spans for target rows ONLY across backfill-relevant columns
 *      (both `FORMATTED_VALUE` and `FORMULA`).
 */
export async function loadSparseBackfillSnapshot(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly platform: PostPlatform;
  readonly candidateRowNumbers: readonly number[];
  readonly resolveExactPostIds?: readonly string[];
}): Promise<SparseBackfillSheetSnapshot> {
  if (!Number.isInteger(params.sheetGid) || params.sheetGid < 0) {
    throw Error(`SUBSHEET_GID_INVALID: 子表 gid 无效 (${String(params.sheetGid)})`);
  }

  const resolved = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: params.spreadsheetId,
    gid: params.sheetGid,
    priority: 'gid-first',
    strictGid: true,
  });

  if (resolved.spreadsheetId !== params.spreadsheetId) {
    throw Error(
      `SUBSHEET_SPREADSHEET_MISMATCH: 文件 ID 不一致（预期 ${params.spreadsheetId}，实际 ${resolved.spreadsheetId}）`,
    );
  }
  if (resolved.sheetId !== params.sheetGid || resolved.sheetId < 0) {
    throw Error(
      `SUBSHEET_GID_MISSING: 子表 gid=${params.sheetGid} 不存在或已重建，拒绝回退到首表或同名表`,
    );
  }

  const headerProbe = await readSheetHeaderRows(
    params.host,
    resolved.spreadsheetId,
    resolved.sheetTitle,
  );
  const parsedHeaders = parseBackfillHeaders(
    headerProbe.headers,
    headerProbe.secondaryHeaders ?? [],
    resolved.sheetTitle,
  );
  if (parsedHeaders.ambiguousColumnKeys.has('postId')) {
    throw Error(
      `SUBSHEET_POST_ID_COLUMN_AMBIGUOUS: 子表「${resolved.sheetTitle}」存在多个贴文 ID 列`,
    );
  }
  const postIdCol = parsedHeaders.columnsByKey.get('postId');
  if (!postIdCol) {
    throw Error(`SUBSHEET_POST_ID_COLUMN_MISSING: 子表「${resolved.sheetTitle}」缺少贴文 ID 列`);
  }

  const neededCols = [...new Set(parsedHeaders.orderedColumns.map((c) => c.colIndex))].filter(
    (c) => resolved.columnCount <= 0 || c < resolved.columnCount,
  );
  const colSpans = coalesceColumnSpans(neededCols);
  const maxRowBound = Math.max(parsedHeaders.dataStartRow, resolved.rowCount || 10_000);
  const initialValidRows = [
    ...new Set(
      params.candidateRowNumbers.filter(
        (r) => Number.isInteger(r) && r >= parsedHeaders.dataStartRow && r <= maxRowBound,
      ),
    ),
  ].sort((a, b) => a - b);

  const exactIdCounts = new Map<string, number>();
  const rowNumFirstSeenByExactId = new Map<string, number>();
  const formattedByCell = new Map<string, string>();
  const formulaByCell = new Map<string, string>();
  const loadedRows = new Set<number>();
  const cellKey = (rowNum: number, colIndex: number): string => `${rowNum}:${colIndex}`;

  if (typeof params.host.googleSheets.readRanges === 'function') {
    const quoted = quoteSheetTitle(resolved.sheetTitle);
    const idColLetter = columnIndexToA1(postIdCol.colIndex);
    const idColRange = `${quoted}!${idColLetter}${parsedHeaders.dataStartRow}:${idColLetter}${maxRowBound}`;
    const initialMetaRanges = buildRowSpanRanges({
      sheetTitle: resolved.sheetTitle,
      rowSpans: coalesceRowSpans(initialValidRows),
      colSpans,
    });

    const formattedBatches = await params.host.googleSheets.readRanges(
      resolved.spreadsheetId,
      [idColRange, ...initialMetaRanges.map((m) => m.range)],
      { renderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' },
    );

    const idRows = formattedBatches[0] ?? [];
    for (let i = 0; i < idRows.length; i += 1) {
      const rowNum = parsedHeaders.dataStartRow + i;
      const rawId = String(idRows[i]?.[0] ?? '').trim();
      if (!rawId) continue;
      const exactKey = exactPostIdentityKey(params.platform, rawId);
      if (!exactKey) continue;
      exactIdCounts.set(exactKey, (exactIdCounts.get(exactKey) ?? 0) + 1);
      if (!rowNumFirstSeenByExactId.has(exactKey)) {
        rowNumFirstSeenByExactId.set(exactKey, rowNum);
      }
    }

    for (let idx = 0; idx < initialMetaRanges.length; idx += 1) {
      const meta = initialMetaRanges[idx];
      if (!meta) continue;
      const matrix = formattedBatches[idx + 1] ?? [];
      for (let r = meta.startRow; r <= meta.endRow; r += 1) {
        loadedRows.add(r);
        const rowArr = matrix[r - meta.startRow] ?? [];
        for (let c = meta.startCol; c <= meta.endCol; c += 1) {
          formattedByCell.set(cellKey(r, c), String(rowArr[c - meta.startCol] ?? ''));
        }
      }
    }

    const extraRowsToLoad: number[] = [];
    if (params.resolveExactPostIds && params.resolveExactPostIds.length > 0) {
      for (const rawPid of params.resolveExactPostIds) {
        const exactKey = exactPostIdentityKey(params.platform, rawPid);
        if (!exactKey || exactIdCounts.get(exactKey) !== 1) continue;
        const liveRowNum = rowNumFirstSeenByExactId.get(exactKey);
        if (liveRowNum !== undefined && !loadedRows.has(liveRowNum)) {
          extraRowsToLoad.push(liveRowNum);
        }
      }
    }

    if (extraRowsToLoad.length > 0) {
      const extraMetaRanges = buildRowSpanRanges({
        sheetTitle: resolved.sheetTitle,
        rowSpans: coalesceRowSpans(extraRowsToLoad),
        colSpans,
      });
      const extraBatches = await params.host.googleSheets.readRanges(
        resolved.spreadsheetId,
        extraMetaRanges.map((m) => m.range),
        { renderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' },
      );
      for (let idx = 0; idx < extraMetaRanges.length; idx += 1) {
        const meta = extraMetaRanges[idx];
        if (!meta) continue;
        const matrix = extraBatches[idx] ?? [];
        for (let r = meta.startRow; r <= meta.endRow; r += 1) {
          loadedRows.add(r);
          const rowArr = matrix[r - meta.startRow] ?? [];
          for (let c = meta.startCol; c <= meta.endCol; c += 1) {
            formattedByCell.set(cellKey(r, c), String(rowArr[c - meta.startCol] ?? ''));
          }
        }
      }
    }

    const allTargetRows = [...loadedRows].sort((a, b) => a - b);
    if (allTargetRows.length > 0 && colSpans.length > 0) {
      const formulaMetaRanges = buildRowSpanRanges({
        sheetTitle: resolved.sheetTitle,
        rowSpans: coalesceRowSpans(allTargetRows),
        colSpans,
      });
      const formulaBatches = await params.host.googleSheets.readRanges(
        resolved.spreadsheetId,
        formulaMetaRanges.map((m) => m.range),
        { renderOption: 'FORMULA', majorDimension: 'ROWS' },
      );
      for (let idx = 0; idx < formulaMetaRanges.length; idx += 1) {
        const meta = formulaMetaRanges[idx];
        if (!meta) continue;
        const matrix = formulaBatches[idx] ?? [];
        for (let r = meta.startRow; r <= meta.endRow; r += 1) {
          const rowArr = matrix[r - meta.startRow] ?? [];
          for (let c = meta.startCol; c <= meta.endCol; c += 1) {
            formulaByCell.set(cellKey(r, c), String(rowArr[c - meta.startCol] ?? ''));
          }
        }
      }
    }
  } else {
    const full = await params.host.googleSheets.readSheetValues(
      resolved.spreadsheetId,
      resolved.sheetTitle,
    );
    const totalRows = Math.max(full.formattedRows.length, full.formulaRows.length);
    for (let r = parsedHeaders.dataStartRow; r <= totalRows; r += 1) {
      const fRow = full.formattedRows[r - 1] ?? [];
      const rawId = String(fRow[postIdCol.colIndex] ?? '').trim();
      if (rawId) {
        const exactKey = exactPostIdentityKey(params.platform, rawId);
        if (exactKey) {
          exactIdCounts.set(exactKey, (exactIdCounts.get(exactKey) ?? 0) + 1);
          if (!rowNumFirstSeenByExactId.has(exactKey)) {
            rowNumFirstSeenByExactId.set(exactKey, r);
          }
        }
      }
    }
    const resolvedRows = new Set<number>(initialValidRows);
    if (params.resolveExactPostIds) {
      for (const rawPid of params.resolveExactPostIds) {
        const exactKey = exactPostIdentityKey(params.platform, rawPid);
        if (exactKey && exactIdCounts.get(exactKey) === 1) {
          const liveRowNum = rowNumFirstSeenByExactId.get(exactKey);
          if (liveRowNum !== undefined) resolvedRows.add(liveRowNum);
        }
      }
    }
    for (const r of resolvedRows) {
      if (r < parsedHeaders.dataStartRow || r > totalRows) continue;
      loadedRows.add(r);
      const fRow = full.formattedRows[r - 1] ?? [];
      const fmRow = full.formulaRows[r - 1] ?? [];
      for (const c of neededCols) {
        formattedByCell.set(cellKey(r, c), String(fRow[c] ?? ''));
        formulaByCell.set(cellKey(r, c), String(fmRow[c] ?? ''));
      }
    }
  }

  const uniqueRowNumByExactId = new Map<string, number>();
  for (const [k, cnt] of exactIdCounts.entries()) {
    if (cnt === 1) {
      const rNum = rowNumFirstSeenByExactId.get(k);
      if (rNum !== undefined) uniqueRowNumByExactId.set(k, rNum);
    }
  }

  const postUrlCol = parsedHeaders.columnsByKey.get('postUrl');
  const postTypeCol = parsedHeaders.columnsByKey.get('postType');
  const imageUrlCol = parsedHeaders.columnsByKey.get('imageUrl');
  const likesCountCol = parsedHeaders.columnsByKey.get('likesCount');
  const rowsByNumber = new Map<number, SparseBackfillRowSnapshot>();

  for (const rowNum of [...loadedRows].sort((a, b) => a - b)) {
    const cellsByCol = new Map<number, SubSheetCellSnapshot>();
    let anyNonEmpty = false;
    for (const colIdx of neededCols) {
      const formatted = formattedByCell.get(cellKey(rowNum, colIdx)) ?? '';
      const formula = formulaByCell.get(cellKey(rowNum, colIdx)) ?? '';
      if (formatted.length > 0 || formula.length > 0) anyNonEmpty = true;
      cellsByCol.set(colIdx, { formatted, formula });
    }
    const postId = (cellsByCol.get(postIdCol.colIndex)?.formatted ?? '').trim();
    const exactIdKey = exactPostIdentityKey(params.platform, postId);
    const urlCell = postUrlCol ? cellsByCol.get(postUrlCol.colIndex) : undefined;
    const postUrl = urlCell
      ? extractUrlFromSheetCell(urlCell.formatted, urlCell.formula).trim()
      : '';
    const postType = postTypeCol
      ? (cellsByCol.get(postTypeCol.colIndex)?.formatted ?? '').trim()
      : '';
    const imgCell = imageUrlCol ? cellsByCol.get(imageUrlCol.colIndex) : undefined;
    const rawImageUrl = imgCell
      ? extractUrlFromSheetCell(imgCell.formatted, imgCell.formula).trim()
      : '';
    const imageUrl =
      rawImageUrl ||
      (imgCell?.formatted ?? '')
        .split(/[\r\n\s]+/)
        .map((s) => s.trim())
        .find((s) => /^https?:\/\//i.test(s)) ||
      '';
    const likesCell = likesCountCol ? cellsByCol.get(likesCountCol.colIndex) : undefined;
    const likesCount = likesCell ? parseLikesCellCount(likesCell.formatted) : null;

    rowsByNumber.set(rowNum, {
      rowNumber: rowNum,
      postId,
      exactIdKey,
      postUrl,
      postType,
      ...(imageUrl ? { imageUrl } : {}),
      ...(likesCount !== null ? { likesCount } : {}),
      anyNonEmpty,
      cellsByCol,
    });
  }

  return {
    spreadsheetId: resolved.spreadsheetId,
    sheetGid: resolved.sheetId,
    sheetTitle: resolved.sheetTitle,
    rowCount: resolved.rowCount,
    columnCount: resolved.columnCount,
    dataStartRow: parsedHeaders.dataStartRow,
    headers: parsedHeaders.combinedHeaders,
    headerSignature: parsedHeaders.headerSignature,
    columnsByKey: parsedHeaders.columnsByKey,
    ambiguousColumnKeys: parsedHeaders.ambiguousColumnKeys,
    orderedColumns: parsedHeaders.orderedColumns,
    exactIdCounts,
    uniqueRowNumByExactId,
    rowsByNumber,
  };
}

export function buildBackfillTargetDescriptor(params: {
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly snapshot: SparseBackfillSheetSnapshot;
}): WriteTargetDescriptor {
  return {
    directoryId: params.directory.id,
    directoryName: params.directory.name,
    masterSpreadsheetId: params.directory.spreadsheetId,
    masterSheetGid: params.masterSheetGid,
    masterSheetName: params.directory.sheetName,
    masterRowNumber: params.page.sheetRowNumber,
    pageId: params.page.id,
    pageName: params.page.pageName || params.page.pageNameZh || `行 ${params.page.sheetRowNumber}`,
    platform: params.page.platform,
    subSpreadsheetId: params.snapshot.spreadsheetId,
    subSheetGid: params.snapshot.sheetGid,
    subSheetTitle: params.snapshot.sheetTitle,
    headerSignature: params.snapshot.headerSignature,
    matchedColumns: params.snapshot.orderedColumns.map((c) => c.header),
  };
}

export function checkColumnMappingForFieldGroup(
  snapshot: SparseBackfillSheetSnapshot,
  fieldGroup: BackfillFieldGroup,
): {
  readonly globalDriftReason: string | null;
  readonly zhColumnError: string | null;
  readonly audioColumnError: string | null;
  readonly ocrColumnError: string | null;
} {
  if (snapshot.ambiguousColumnKeys.has('postId')) {
    return {
      globalDriftReason: '子表存在多个「贴文 ID」列，列映射歧义，禁止发起精准回填',
      zhColumnError: '贴文 ID 列存在歧义',
      audioColumnError: '贴文 ID 列存在歧义',
      ocrColumnError: '贴文 ID 列存在歧义',
    };
  }
  if (snapshot.ambiguousColumnKeys.has('postUrl')) {
    return {
      globalDriftReason: '子表存在多个「贴文链接」列，列映射歧义，禁止发起精准回填',
      zhColumnError: '贴文链接列存在歧义',
      audioColumnError: '贴文链接列存在歧义',
      ocrColumnError: '贴文链接列存在歧义',
    };
  }

  const wantZh = fieldGroup === 'zh' || fieldGroup === 'both' || fieldGroup === 'all';
  const wantAudio = fieldGroup === 'audio' || fieldGroup === 'both' || fieldGroup === 'all';
  const wantOcr = fieldGroup === 'ocr' || fieldGroup === 'all';

  let zhColumnError: string | null = null;
  if (wantZh) {
    if (snapshot.ambiguousColumnKeys.has('contentText')) {
      zhColumnError = '子表存在多个「正文」列，列映射歧义，禁止补齐中文文案';
    } else if (snapshot.ambiguousColumnKeys.has('contentTextTranslated')) {
      zhColumnError = '子表存在多个「中文文案」列，列映射歧义，禁止补齐中文文案';
    } else if (!snapshot.columnsByKey.get('contentText')) {
      zhColumnError = '子表缺少「正文」列，无法补齐中文文案';
    } else if (!snapshot.columnsByKey.get('contentTextTranslated')) {
      zhColumnError = '子表缺少「中文文案」目标列，无法补齐';
    }
  }

  let audioColumnError: string | null = null;
  if (wantAudio) {
    if (snapshot.ambiguousColumnKeys.has('postType')) {
      audioColumnError = '子表存在多个「贴文类型」列，列映射歧义，禁止补齐音频';
    } else if (snapshot.ambiguousColumnKeys.has('audioText')) {
      audioColumnError = '子表存在多个「音频原文/转写」列，列映射歧义，禁止补齐音频';
    } else if (snapshot.ambiguousColumnKeys.has('audioTextTranslated')) {
      audioColumnError = '子表存在多个「音频翻译」列，列映射歧义，禁止补齐音频';
    } else if (!snapshot.columnsByKey.get('audioText')) {
      audioColumnError = '子表缺少「音频原文/转写」列，无法补齐音频';
    } else if (!snapshot.columnsByKey.get('audioTextTranslated')) {
      audioColumnError = '子表缺少「音频翻译」目标列，无法补齐音频';
    }
  }

  let ocrColumnError: string | null = null;
  if (wantOcr) {
    if (snapshot.ambiguousColumnKeys.has('ocrText')) {
      ocrColumnError = '子表存在多个「图片 OCR」列，列映射歧义，禁止补齐 OCR';
    } else if (snapshot.ambiguousColumnKeys.has('ocrTextTranslated')) {
      ocrColumnError = '子表存在多个「OCR 译文」列，列映射歧义，禁止补齐 OCR';
    } else if (!snapshot.columnsByKey.get('ocrText')) {
      ocrColumnError = '子表缺少「图片 OCR」列，无法补齐 OCR';
    } else if (!snapshot.columnsByKey.get('ocrTextTranslated')) {
      ocrColumnError = '子表缺少「OCR 译文」目标列，无法补齐 OCR';
    }
  }

  const activeErrors = [
    ...(wantZh && zhColumnError ? [zhColumnError] : []),
    ...(wantAudio && audioColumnError ? [audioColumnError] : []),
    ...(wantOcr && ocrColumnError ? [ocrColumnError] : []),
  ];
  const globalDriftReason = activeErrors.length > 0 ? activeErrors.join('；') : null;

  return { globalDriftReason, zhColumnError, audioColumnError, ocrColumnError };
}
