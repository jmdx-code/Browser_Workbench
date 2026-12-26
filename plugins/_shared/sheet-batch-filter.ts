import { DateTime } from 'luxon';
import { parseSafeRemoteHttpUrl } from '../../src/shared/plugin-sdk.js';
import { columnIndexToA1 } from './sheets-kit.js';

export interface StrictColumnRef {
  readonly colIndex: number;
  readonly letter: string;
}

export interface A1CatalogRange {
  readonly startCol: number;
  readonly endCol: number;
  readonly startRow: number;
  readonly endRow: number | null;
  readonly normalized: string;
}

export interface RowFilterConfig {
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly minLikes: number | null;
  readonly maxLikes: number | null;
  readonly timeZone: string;
}

export interface RowFilterInput {
  readonly publishedAtFormatted: string;
  readonly publishedAtUnformatted?: string;
  readonly likesFormatted: string;
  readonly likesUnformatted?: string;
}

export type RowFilterResult =
  | {
      readonly matched: true;
      readonly publishedYmd: string | null;
      readonly likes: number | null;
    }
  | {
      readonly matched: false;
      readonly reasonCode:
        'DATE_PARSE_FAILED' | 'DATE_OUT_OF_RANGE' | 'LIKES_PARSE_FAILED' | 'LIKES_OUT_OF_RANGE';
      readonly reason: string;
    };

export interface FrameCellPayload {
  readonly v: 1;
  readonly url: string;
  readonly cols: number;
  readonly ms: number[];
}

function lettersToColIndex(lettersRaw: string): number | null {
  const letters = lettersRaw.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(letters)) return null;
  let oneBased = 0;
  for (let i = 0; i < letters.length; i += 1) {
    oneBased = oneBased * 26 + (letters.charCodeAt(i) - 64);
  }
  const zeroBased = oneBased - 1;
  if (zeroBased < 0 || zeroBased > 18_277) return null;
  return zeroBased;
}

/**
 * Strictly parses an explicit spreadsheet column letter spec (supporting AA+, e.g. AN / AM).
 * Accepts: `AN`, `an`, `col:AN`, `列AN`, `AN列`, `第AN列`, `AN · header`.
 * Rejects header words without explicit column-letter syntax.
 */
export function parseStrictColumnLetter(raw: string): StrictColumnRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match =
    trimmed.match(/^([A-Za-z]{1,3})\s*·/) ??
    trimmed.match(/^(?:col:|列\s*)([A-Za-z]{1,3})$/i) ??
    trimmed.match(/^第?([A-Za-z]{1,3})列$/) ??
    trimmed.match(/^([A-Za-z]{1,3})$/);
  const letters = match?.[1];
  if (!letters) return null;
  const colIndex = lettersToColIndex(letters);
  if (colIndex === null) return null;
  return { colIndex, letter: columnIndexToA1(colIndex) };
}

/**
 * Parses an A1 cell range for a read-only classification catalog (e.g. `B3:B80`, `B3:B`, `AA2:AA100`).
 */
export function parseA1CatalogRange(raw: string): A1CatalogRange | null {
  const cleaned = raw.trim().replace(/\$/g, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  const m = /^([A-Za-z]{1,3})(\d+):([A-Za-z]{1,3})(\d*)$/.exec(cleaned);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const startCol = lettersToColIndex(m[1]);
  const endCol = lettersToColIndex(m[3]);
  const startRow = Number.parseInt(m[2], 10);
  const endRow = m[4] ? Number.parseInt(m[4], 10) : null;
  if (startCol === null || endCol === null) return null;
  if (!Number.isSafeInteger(startRow) || startRow < 1) return null;
  if (endCol < startCol) return null;
  if (endRow !== null && (!Number.isSafeInteger(endRow) || endRow < startRow)) return null;
  const startLetter = columnIndexToA1(startCol);
  const endLetter = columnIndexToA1(endCol);
  const normalized =
    endRow !== null
      ? `${startLetter}${startRow}:${endLetter}${endRow}`
      : `${startLetter}${startRow}:${endLetter}`;
  return { startCol, endCol, startRow, endRow, normalized };
}

/**
 * Parses either a single A1 cell (e.g. `B1`, `$E$2`) or an A1 range (e.g. `E2:E6`, `A1:C1`)
 * used for optional in-sheet classification rule notes.
 */
export function parseA1RangeOrCell(raw: string): A1CatalogRange | null {
  const cleaned = raw.trim().replace(/\$/g, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  if (cleaned.includes(':')) {
    return parseA1CatalogRange(cleaned);
  }
  const single = /^([A-Za-z]{1,3})(\d+)$/.exec(cleaned);
  if (!single || !single[1] || !single[2]) return null;
  const col = lettersToColIndex(single[1]);
  const row = Number.parseInt(single[2], 10);
  if (col === null || !Number.isSafeInteger(row) || row < 1) return null;
  const letter = columnIndexToA1(col);
  return {
    startCol: col,
    endCol: col,
    startRow: row,
    endRow: row,
    normalized: `${letter}${row}`,
  };
}

/**
 * Ensures the configured write-back target column never overlaps any input column.
 */
export function assertNoColumnOverlap(
  targetColIndex: number,
  targetLabel: string,
  inputCols: ReadonlyArray<{ readonly label: string; readonly colIndex: number | null }>,
): void {
  const targetLetter = columnIndexToA1(targetColIndex);
  for (const input of inputCols) {
    if (input.colIndex !== null && input.colIndex === targetColIndex) {
      throw Error(
        `COLUMN_OVERLAP: 回填列「${targetLabel}」（${targetLetter} 列）与输入列「${input.label}」重叠，已拒绝执行以防覆盖原始数据`,
      );
    }
  }
}

export function resolveEffectiveTimeZone(rawTimeZone?: string): string {
  const tz = (rawTimeZone ?? '').trim();
  if (!tz) return 'UTC';
  const probe = DateTime.now().setZone(tz);
  return probe.isValid ? tz : 'UTC';
}

export function isFormulaProtectedCell(formula: string): boolean {
  return formula.trim().startsWith('=');
}

/**
 * Preserves `#` prefix, letter casing, and leading zeros verbatim.
 */
export function preserveExactPostId(raw: string): string {
  return raw.trim();
}

function isErrorToken(text: string): boolean {
  return /^#(?:N\/A|VALUE!|REF!|DIV\/0!|NAME\?|ERROR!|NUM!|NULL!)$/i.test(text);
}

const SHEETS_SERIAL_EPOCH_UTC = DateTime.utc(1899, 12, 30);

export function parseSheetDateToLocalYmd(params: {
  readonly formatted: string;
  readonly unformatted?: string;
  readonly timeZone: string;
}): { readonly ok: true; readonly ymd: string } | { readonly ok: false; readonly reason: string } {
  const tz = resolveEffectiveTimeZone(params.timeZone);
  const rawFormatted = params.formatted.trim();
  const rawUnformatted = (params.unformatted ?? '').trim();

  if (!rawFormatted && !rawUnformatted) {
    return { ok: false, reason: '发布日期为空' };
  }
  if (
    (rawFormatted && isErrorToken(rawFormatted)) ||
    (rawUnformatted && isErrorToken(rawUnformatted))
  ) {
    return { ok: false, reason: '发布日期包含表格错误值' };
  }

  // 1. Google Sheets serial date (UNFORMATTED_VALUE numeric) -> 1899-12-30 epoch local day
  if (rawUnformatted && /^-?\d+(?:\.\d+)?$/.test(rawUnformatted)) {
    const serial = Number(rawUnformatted);
    if (Number.isFinite(serial) && serial >= 20_000 && serial <= 90_000) {
      const wholeDays = Math.floor(serial);
      const dt = SHEETS_SERIAL_EPOCH_UTC.plus({ days: wholeDays });
      if (dt.isValid) {
        return { ok: true, ymd: dt.toFormat('yyyy-MM-dd') };
      }
    }
  }

  const candidate = rawFormatted || rawUnformatted;

  // Also accept formatted serial number if a mock only provided formatted
  if (/^\d{5}(?:\.\d+)?$/.test(candidate)) {
    const serial = Number(candidate);
    if (Number.isFinite(serial) && serial >= 20_000 && serial <= 90_000) {
      const dt = SHEETS_SERIAL_EPOCH_UTC.plus({ days: Math.floor(serial) });
      if (dt.isValid) {
        return { ok: true, ymd: dt.toFormat('yyyy-MM-dd') };
      }
    }
  }

  // 2. ISO 8601 with explicit offset / Z -> convert into spreadsheet IANA timeZone
  if (/^\d{4}-\d{2}-\d{2}T/.test(candidate) && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(candidate)) {
    const dt = DateTime.fromISO(candidate, { zone: 'utc' }).setZone(tz);
    if (dt.isValid) {
      return { ok: true, ymd: dt.toFormat('yyyy-MM-dd') };
    }
  }

  // 3. Normalized text date/datetime interpreted in spreadsheet timeZone
  const cjkNorm = candidate
    .replace(/年/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const ymdDirect =
    /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(cjkNorm);
  if (ymdDirect && ymdDirect[1] && ymdDirect[2] && ymdDirect[3]) {
    const year = Number.parseInt(ymdDirect[1], 10);
    const month = Number.parseInt(ymdDirect[2], 10);
    const day = Number.parseInt(ymdDirect[3], 10);
    const hour = ymdDirect[4] ? Number.parseInt(ymdDirect[4], 10) : 0;
    const minute = ymdDirect[5] ? Number.parseInt(ymdDirect[5], 10) : 0;
    const second = ymdDirect[6] ? Number.parseInt(ymdDirect[6], 10) : 0;
    const dt = DateTime.fromObject({ year, month, day, hour, minute, second }, { zone: tz });
    if (dt.isValid && dt.year === year && dt.month === month && dt.day === day) {
      return { ok: true, ymd: dt.toFormat('yyyy-MM-dd') };
    }
  }

  // 4. M/D/YYYY (Google Sheets US default text format)
  const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(
    candidate,
  );
  if (mdy && mdy[1] && mdy[2] && mdy[3]) {
    const month = Number.parseInt(mdy[1], 10);
    const day = Number.parseInt(mdy[2], 10);
    const year = Number.parseInt(mdy[3], 10);
    const hour = mdy[4] ? Number.parseInt(mdy[4], 10) : 0;
    const minute = mdy[5] ? Number.parseInt(mdy[5], 10) : 0;
    const second = mdy[6] ? Number.parseInt(mdy[6], 10) : 0;
    const dt = DateTime.fromObject({ year, month, day, hour, minute, second }, { zone: tz });
    if (dt.isValid && dt.year === year && dt.month === month && dt.day === day) {
      return { ok: true, ymd: dt.toFormat('yyyy-MM-dd') };
    }
  }

  // 5. Try DateTime.fromISO / fromRFC2822 / fromSQL fallback
  for (const dt of [
    DateTime.fromISO(candidate, { zone: tz }),
    DateTime.fromSQL(candidate, { zone: tz }),
    DateTime.fromRFC2822(candidate, { zone: tz }),
  ]) {
    if (dt.isValid) {
      return { ok: true, ymd: dt.setZone(tz).toFormat('yyyy-MM-dd') };
    }
  }

  return { ok: false, reason: `发布日期无法解析：${candidate.slice(0, 40)}` };
}

export function parseLikesCount(params: {
  readonly formatted: string;
  readonly unformatted?: string;
}):
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string } {
  const rawFormatted = params.formatted.trim();
  const rawUnformatted = (params.unformatted ?? '').trim();

  if (!rawFormatted && !rawUnformatted) {
    return { ok: false, reason: '点赞数为空' };
  }
  if (
    (rawFormatted && isErrorToken(rawFormatted)) ||
    (rawUnformatted && isErrorToken(rawUnformatted))
  ) {
    return { ok: false, reason: '点赞数包含表格错误值' };
  }

  const tryParseInt = (raw: string): number | null => {
    const cleaned = raw.replace(/[,\s\u00a0]/g, '');
    if (!cleaned) return null;
    if (!/^\d+(?:\.0+)?$/.test(cleaned)) return null;
    const num = Number(cleaned);
    if (!Number.isSafeInteger(num) || num < 0) return null;
    return num;
  };

  if (rawUnformatted) {
    const fromUnformatted = tryParseInt(rawUnformatted);
    if (fromUnformatted !== null) {
      return { ok: true, value: fromUnformatted };
    }
  }
  if (rawFormatted) {
    const fromFormatted = tryParseInt(rawFormatted);
    if (fromFormatted !== null) {
      return { ok: true, value: fromFormatted };
    }
  }
  return { ok: false, reason: `点赞数无法解析：${(rawFormatted || rawUnformatted).slice(0, 30)}` };
}

export function isValidYmdFilter(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const dt = DateTime.fromISO(trimmed, { zone: 'UTC' });
  return dt.isValid && dt.toFormat('yyyy-MM-dd') === trimmed;
}

export function evaluateRowFilter(input: RowFilterInput, filter: RowFilterConfig): RowFilterResult {
  const dateFrom = filter.dateFrom.trim();
  const dateTo = filter.dateTo.trim();
  const hasDateFilter = Boolean(dateFrom || dateTo);
  const hasLikesFilter = filter.minLikes !== null || filter.maxLikes !== null;

  let publishedYmd: string | null = null;
  if (hasDateFilter) {
    const parsedDate = parseSheetDateToLocalYmd({
      formatted: input.publishedAtFormatted,
      ...(input.publishedAtUnformatted !== undefined
        ? { unformatted: input.publishedAtUnformatted }
        : {}),
      timeZone: filter.timeZone,
    });
    if (!parsedDate.ok) {
      return { matched: false, reasonCode: 'DATE_PARSE_FAILED', reason: parsedDate.reason };
    }
    publishedYmd = parsedDate.ymd;
    if (dateFrom && publishedYmd < dateFrom) {
      return {
        matched: false,
        reasonCode: 'DATE_OUT_OF_RANGE',
        reason: `发布日期 ${publishedYmd} 早于 ${dateFrom}`,
      };
    }
    if (dateTo && publishedYmd > dateTo) {
      return {
        matched: false,
        reasonCode: 'DATE_OUT_OF_RANGE',
        reason: `发布日期 ${publishedYmd} 晚于 ${dateTo}`,
      };
    }
  } else if (input.publishedAtFormatted.trim() || (input.publishedAtUnformatted ?? '').trim()) {
    const parsedDate = parseSheetDateToLocalYmd({
      formatted: input.publishedAtFormatted,
      ...(input.publishedAtUnformatted !== undefined
        ? { unformatted: input.publishedAtUnformatted }
        : {}),
      timeZone: filter.timeZone,
    });
    if (parsedDate.ok) publishedYmd = parsedDate.ymd;
  }

  let likes: number | null = null;
  if (hasLikesFilter) {
    const parsedLikes = parseLikesCount({
      formatted: input.likesFormatted,
      ...(input.likesUnformatted !== undefined ? { unformatted: input.likesUnformatted } : {}),
    });
    if (!parsedLikes.ok) {
      return { matched: false, reasonCode: 'LIKES_PARSE_FAILED', reason: parsedLikes.reason };
    }
    likes = parsedLikes.value;
    if (filter.minLikes !== null && likes < filter.minLikes) {
      return {
        matched: false,
        reasonCode: 'LIKES_OUT_OF_RANGE',
        reason: `点赞数 ${likes} 低于下限 ${filter.minLikes}`,
      };
    }
    if (filter.maxLikes !== null && likes > filter.maxLikes) {
      return {
        matched: false,
        reasonCode: 'LIKES_OUT_OF_RANGE',
        reason: `点赞数 ${likes} 高于上限 ${filter.maxLikes}`,
      };
    }
  } else if (input.likesFormatted.trim() || (input.likesUnformatted ?? '').trim()) {
    const parsedLikes = parseLikesCount({
      formatted: input.likesFormatted,
      ...(input.likesUnformatted !== undefined ? { unformatted: input.likesUnformatted } : {}),
    });
    if (parsedLikes.ok) likes = parsedLikes.value;
  }

  return { matched: true, publishedYmd, likes };
}

export function serializeFrameCellPayload(input: {
  readonly url: string;
  readonly cols?: number;
  readonly ms?: readonly number[];
}): string {
  const safeUrl = parseSafeRemoteHttpUrl(input.url);
  if (!safeUrl || safeUrl.protocol !== 'https:') {
    throw Error('FRAME_URL_INVALID: 镜头拼图链接必须是安全的 HTTPS 地址');
  }
  return safeUrl.href;
}

export function parseFrameCellPayload(
  raw: string,
):
  | { readonly ok: true; readonly payload: FrameCellPayload }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: '镜头帧格为空' };
  }

  // Primary format: pure HTTPS image URL (e.g. https://i.gyazo.com/xxxx.jpg)
  if (!trimmed.startsWith('{')) {
    if (/\s/.test(trimmed)) {
      return { ok: false, reason: '镜头帧格不是有效的纯图片链接或 JSON' };
    }
    const safeDirect = parseSafeRemoteHttpUrl(trimmed);
    if (!safeDirect || safeDirect.protocol !== 'https:') {
      return { ok: false, reason: '镜头帧图片链接无效或非 HTTPS' };
    }
    return {
      ok: true,
      payload: { v: 1, url: safeDirect.href, cols: 0, ms: [] },
    };
  }

  // Backward-compatible legacy JSON format: {"v":1,"url":"...","cols":3,"ms":[...]}
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: '镜头帧格不是有效 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '镜头帧格结构无效' };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec['v'] !== 1) {
    return { ok: false, reason: `不支持的镜头帧格式版本：${String(rec['v'] ?? '')}` };
  }
  const rawUrl = typeof rec['url'] === 'string' ? rec['url'].trim() : '';
  const safeUrl = parseSafeRemoteHttpUrl(rawUrl);
  if (!safeUrl || safeUrl.protocol !== 'https:') {
    return { ok: false, reason: '镜头帧图片链接无效或非 HTTPS' };
  }
  const cols = rec['cols'];
  if (typeof cols !== 'number' || !Number.isInteger(cols) || cols < 1 || cols > 6) {
    return { ok: false, reason: '镜头帧 cols 字段无效' };
  }
  const rawMs = rec['ms'];
  if (!Array.isArray(rawMs) || rawMs.length === 0 || rawMs.length > 16) {
    return { ok: false, reason: '镜头帧 ms 时间戳数组无效' };
  }
  const ms: number[] = [];
  let prev = -1;
  for (const item of rawMs) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      return { ok: false, reason: '镜头帧 ms 时间戳必须为非负整数毫秒' };
    }
    if (item < prev) {
      return { ok: false, reason: '镜头帧 ms 时间戳未按时间顺序排列' };
    }
    prev = item;
    ms.push(item);
  }
  return {
    ok: true,
    payload: { v: 1, url: safeUrl.href, cols, ms },
  };
}
