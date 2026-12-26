import type { PluginHostSdk } from '../../src/shared/plugin-sdk.js';

export interface SheetTabSummaryMeta {
  readonly sheetId: number;
  readonly title: string;
  readonly rowCount: number;
  readonly columnCount: number;
}

export interface SpreadsheetMetaLike {
  readonly spreadsheetId: string;
  readonly title: string;
  readonly timeZone?: string;
  readonly sheets: readonly SheetTabSummaryMeta[];
}

export interface ResolvedSheetTabMeta {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly timeZone?: string;
  readonly sheetId: number;
  readonly sheetTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly matchedBy: 'gid' | 'name' | 'first';
  readonly tabs: readonly SheetTabSummaryMeta[];
}

export interface ColumnSpan {
  readonly startCol: number;
  readonly endCol: number;
}

export interface SparseColumnsSnapshot {
  readonly startRow: number;
  /** 1-based highest row with data across requested columns (`startRow - 1` when empty). */
  readonly lastRow: number;
  getFormatted(rowNumber: number, colIndex: number): string;
  getFormula(rowNumber: number, colIndex: number): string;
  getUnformatted?(rowNumber: number, colIndex: number): string;
  getUrl(rowNumber: number, colIndex: number): string;
}

export interface SheetCellUpdate {
  readonly rowNumber: number;
  readonly colIndex: number;
  readonly value: string;
}

export interface BufferedCellWriter {
  enqueue(updates: readonly SheetCellUpdate[]): void;
  flush(force?: boolean, minCellsOverride?: number): Promise<void>;
  pendingCount(): number;
}

export function parseSpreadsheetGid(rawUrl: string): number | null {
  const match = rawUrl.match(/[#&?]gid=([0-9]+)/);
  if (!match || !match[1]) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function quoteSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

export function columnIndexToA1(index: number): string {
  let col = '';
  let cur = Math.max(0, Math.floor(index));
  while (true) {
    col = String.fromCharCode(65 + (cur % 26)) + col;
    cur = Math.floor(cur / 26) - 1;
    if (cur < 0) break;
  }
  return col;
}

export function parseColumnSpec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const explicitMatch =
    trimmed.match(/^([A-Za-z]{1,3})\s*·/) ??
    trimmed.match(/^(?:col:|列\s*)([A-Za-z]{1,3})$/i) ??
    trimmed.match(/^第?([A-Za-z]{1,3})列$/) ??
    trimmed.match(/^([A-Za-z])$/);
  if (!explicitMatch || !explicitMatch[1]) {
    return null;
  }
  const letters = explicitMatch[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col >= 1 ? col - 1 : null;
}

export function computeSafeAppendAnchorRow(
  lastPopulatedRow: number,
  gridRowCount?: number,
): number {
  if (!Number.isFinite(lastPopulatedRow) || lastPopulatedRow <= 1) {
    return 1;
  }
  const nextRow = Math.floor(lastPopulatedRow) + 1;
  if (gridRowCount && Number.isFinite(gridRowCount) && gridRowCount > 0 && nextRow > gridRowCount) {
    return Math.max(1, Math.floor(gridRowCount));
  }
  return nextRow;
}

export function looksLikeSecondaryHeaderRow(
  primaryHeaders: readonly string[],
  row2: readonly string[],
): boolean {
  const cleanRow2 = row2.map((c) => String(c ?? '').trim()).filter((c) => c.length > 0);
  if (cleanRow2.length < 4) {
    return false;
  }
  const primaryNonEmpty = primaryHeaders.filter((h) => String(h ?? '').trim().length > 0).length;
  if (primaryNonEmpty >= 4 && cleanRow2.length < Math.ceil(primaryNonEmpty * 0.4)) {
    return false;
  }
  for (const cell of cleanRow2) {
    if (
      cell.length > 30 ||
      /[\r\n]/.test(cell) ||
      /https?:\/\//i.test(cell) ||
      /^#\d+/.test(cell) ||
      /^\d+(?:\.\d+)?$/.test(cell) ||
      /^\d{4}[/-]\d{1,2}/.test(cell)
    ) {
      return false;
    }
  }
  return true;
}

export function extractUrlFromSheetCell(formattedCell: string, formulaCell?: string): string {
  const formula = (formulaCell ?? '').trim();
  const formatted = formattedCell.trim();
  if (formula.startsWith('=')) {
    const hyperlinkMatch = formula.match(/=\s*HYPERLINK\s*\(\s*"([^"]+)"/i);
    if (hyperlinkMatch?.[1]) {
      return hyperlinkMatch[1].trim();
    }
    const urlInFormula = formula.match(/https?:\/\/[^\s"',)]+/i);
    if (urlInFormula?.[0]) {
      return urlInFormula[0].trim();
    }
  }
  if (/^https?:\/\//i.test(formatted)) {
    return formatted;
  }
  if (/^https?:\/\//i.test(formula)) {
    return formula;
  }
  return formatted;
}

export function normalizeHeaderText(raw: string | undefined): string {
  return (raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

export function chunkSheetRecords<T>(
  records: readonly T[],
  maxRecords = 200,
  maxPayloadBytes = 1_500_000,
): T[][] {
  const limitCount = Math.max(1, Math.floor(maxRecords));
  const limitBytes = Math.max(1024, Math.floor(maxPayloadBytes));
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 2;

  for (const item of records) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= limitCount || currentBytes + itemBytes > limitBytes)
    ) {
      chunks.push(current);
      current = [item];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(item);
      currentBytes += itemBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export function coalesceColumnSpans(colIndices: readonly number[]): ColumnSpan[] {
  const sorted = [...new Set(colIndices.filter((c) => Number.isInteger(c) && c >= 0))].sort(
    (a, b) => a - b,
  );
  if (sorted.length === 0) return [];
  const spans: ColumnSpan[] = [];
  let startCol = sorted[0] ?? 0;
  let endCol = startCol;
  for (let i = 1; i < sorted.length; i += 1) {
    const col = sorted[i] ?? 0;
    if (col === endCol + 1) {
      endCol = col;
    } else {
      spans.push({ startCol, endCol });
      startCol = col;
      endCol = col;
    }
  }
  spans.push({ startCol, endCol });
  return spans;
}

export async function resolveSheetTabMeta(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetUrlOrId: string;
  readonly gid?: number | null;
  readonly preferredTabName?: string;
  readonly priority?: 'gid-first' | 'name-first';
  readonly strictGid?: boolean;
  readonly cachedMeta?: SpreadsheetMetaLike;
}): Promise<ResolvedSheetTabMeta> {
  const spreadsheetId = params.host.googleSheets.parseSpreadsheetId(
    params.spreadsheetUrlOrId.trim(),
  );
  const resolvedGid =
    params.gid !== undefined ? params.gid : parseSpreadsheetGid(params.spreadsheetUrlOrId);
  const meta =
    params.cachedMeta && params.cachedMeta.spreadsheetId === spreadsheetId
      ? params.cachedMeta
      : await params.host.googleSheets.getSpreadsheetMeta(spreadsheetId);

  const tabs = meta.sheets.map((s) => ({
    sheetId: s.sheetId,
    title: s.title,
    rowCount: s.rowCount,
    columnCount: s.columnCount,
  }));
  const preferredName = params.preferredTabName?.trim() ?? '';
  const priority = params.priority ?? 'gid-first';

  const findByName = () => {
    if (!preferredName) return undefined;
    return (
      tabs.find((s) => s.title === preferredName) ??
      tabs.find((s) => s.title.trim().toLowerCase() === preferredName.toLowerCase())
    );
  };
  const findByGid = () =>
    resolvedGid !== null ? tabs.find((s) => s.sheetId === resolvedGid) : undefined;

  let selected: SheetTabSummaryMeta | undefined;
  let matchedBy: 'gid' | 'name' | 'first' = 'first';

  if (priority === 'name-first') {
    const byName = findByName();
    if (byName) {
      selected = byName;
      matchedBy = 'name';
    } else {
      const byGid = findByGid();
      if (byGid) {
        selected = byGid;
        matchedBy = 'gid';
      }
    }
  } else if (resolvedGid !== null) {
    const byGid = findByGid();
    if (!byGid && params.strictGid) {
      throw Error(`表格中未找到 gid=${resolvedGid} 对应的子表，请核对表格链接是否完整`);
    }
    if (byGid) {
      selected = byGid;
      matchedBy = 'gid';
    }
  }

  if (!selected && priority !== 'name-first' && preferredName) {
    const byName = findByName();
    if (byName) {
      selected = byName;
      matchedBy = 'name';
    } else if (params.strictGid) {
      return {
        spreadsheetId,
        spreadsheetTitle: meta.title,
        ...(meta.timeZone ? { timeZone: meta.timeZone } : {}),
        sheetId: -1,
        sheetTitle: preferredName,
        rowCount: 0,
        columnCount: 0,
        matchedBy: 'name',
        tabs,
      };
    }
  }

  if (!selected) {
    selected = tabs[0];
    matchedBy = 'first';
  }

  if (!selected) {
    throw Error(`GOOGLE_SHEET_TAB_NOT_FOUND: 未找到工作表 (${spreadsheetId})`);
  }

  return {
    spreadsheetId,
    spreadsheetTitle: meta.title,
    ...(meta.timeZone ? { timeZone: meta.timeZone } : {}),
    sheetId: selected.sheetId,
    sheetTitle: selected.title,
    rowCount: selected.rowCount,
    columnCount: selected.columnCount,
    matchedBy,
    tabs,
  };
}

export async function readSheetHeaders(
  host: PluginHostSdk,
  spreadsheetId: string,
  sheetTitle: string,
): Promise<string[]> {
  if (typeof host.googleSheets.readHeaderRow === 'function') {
    const row = await host.googleSheets.readHeaderRow(spreadsheetId, sheetTitle);
    return row.map((cell) => String(cell ?? '').trim());
  }
  if (typeof host.googleSheets.readRanges === 'function') {
    const res = await host.googleSheets.readRanges(
      spreadsheetId,
      [`${quoteSheetTitle(sheetTitle)}!1:1`],
      { renderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' },
    );
    return (res[0]?.[0] ?? []).map((cell) => String(cell ?? '').trim());
  }
  const values = await host.googleSheets.readSheetValues(spreadsheetId, sheetTitle);
  const rows = values.formattedRows.length > 0 ? values.formattedRows : values.formulaRows;
  return (rows[0] ?? []).map((cell) => String(cell ?? '').trim());
}

export async function readSheetHeaderRows(
  host: PluginHostSdk,
  spreadsheetId: string,
  sheetTitle: string,
): Promise<{ headers: string[]; secondaryHeaders: string[] }> {
  let row1: string[] = [];
  let row2: string[] = [];

  if (typeof host.googleSheets.readRanges === 'function') {
    const res = await host.googleSheets.readRanges(
      spreadsheetId,
      [`${quoteSheetTitle(sheetTitle)}!1:2`],
      { renderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' },
    );
    row1 = (res[0]?.[0] ?? []).map((cell) => String(cell ?? '').trim());
    row2 = (res[0]?.[1] ?? []).map((cell) => String(cell ?? '').trim());
  } else if (typeof host.googleSheets.readHeaderRow === 'function') {
    row1 = (await host.googleSheets.readHeaderRow(spreadsheetId, sheetTitle)).map((cell) =>
      String(cell ?? '').trim(),
    );
  } else {
    const values = await host.googleSheets.readSheetValues(spreadsheetId, sheetTitle);
    const rows = values.formattedRows.length > 0 ? values.formattedRows : values.formulaRows;
    row1 = (rows[0] ?? []).map((cell) => String(cell ?? '').trim());
    row2 = (rows[1] ?? []).map((cell) => String(cell ?? '').trim());
  }

  return {
    headers: row1,
    secondaryHeaders: looksLikeSecondaryHeaderRow(row1, row2) ? row2 : [],
  };
}

export async function inspectTabsHeadersBatch(
  host: PluginHostSdk,
  spreadsheetId: string,
  tabs: readonly { readonly sheetId: number; readonly title: string; readonly rowCount: number }[],
): Promise<
  Array<{
    readonly sheetId: number;
    readonly title: string;
    readonly headers: string[];
    readonly rowCount: number;
  }>
> {
  if (tabs.length === 0) return [];
  if (typeof host.googleSheets.readRanges === 'function') {
    const ranges = tabs.map((tab) => `${quoteSheetTitle(tab.title)}!1:1`);
    const results = await host.googleSheets.readRanges(spreadsheetId, ranges, {
      renderOption: 'FORMATTED_VALUE',
      majorDimension: 'ROWS',
    });
    return tabs.map((tab, i) => ({
      sheetId: tab.sheetId,
      title: tab.title,
      headers: (results[i]?.[0] ?? [])
        .map((cell) => String(cell ?? '').trim())
        .filter((h) => h.length > 0),
      rowCount: tab.rowCount,
    }));
  }
  if (typeof host.googleSheets.readHeaderRow === 'function') {
    const readHeader = host.googleSheets.readHeaderRow;
    return Promise.all(
      tabs.map(async (tab) => {
        const raw = await readHeader(spreadsheetId, tab.title).catch(() => [] as string[]);
        return {
          sheetId: tab.sheetId,
          title: tab.title,
          headers: raw.map((cell) => String(cell ?? '').trim()).filter((h) => h.length > 0),
          rowCount: tab.rowCount,
        };
      }),
    );
  }
  const out: Array<{
    readonly sheetId: number;
    readonly title: string;
    readonly headers: string[];
    readonly rowCount: number;
  }> = [];
  for (const tab of tabs) {
    const readRes = await host.googleSheets
      .readSheetValues(spreadsheetId, tab.title)
      .catch(() => ({ formulaRows: [] as string[][], formattedRows: [] as string[][] }));
    const rows = readRes.formattedRows.length > 0 ? readRes.formattedRows : readRes.formulaRows;
    const headers = (rows[0] ?? [])
      .map((cell) => String(cell ?? '').trim())
      .filter((h) => h.length > 0);
    out.push({
      sheetId: tab.sheetId,
      title: tab.title,
      headers,
      rowCount: Math.max(0, rows.length - 1),
    });
  }
  return out;
}

function createEmptySparseSnapshot(startRow: number): SparseColumnsSnapshot {
  return {
    startRow,
    lastRow: startRow - 1,
    getFormatted: () => '',
    getFormula: () => '',
    getUnformatted: () => '',
    getUrl: () => '',
  };
}

function createSparseSnapshotFromMaps(
  startRow: number,
  lastRow: number,
  formattedByCol: ReadonlyMap<number, readonly string[]>,
  formulaByCol: ReadonlyMap<number, readonly string[]>,
  unformattedByCol: ReadonlyMap<number, readonly string[]> = new Map(),
): SparseColumnsSnapshot {
  const getFormatted = (rowNumber: number, colIndex: number): string => {
    const idx = rowNumber - startRow;
    if (idx < 0 || colIndex < 0) return '';
    return formattedByCol.get(colIndex)?.[idx] ?? '';
  };
  const getFormula = (rowNumber: number, colIndex: number): string => {
    const idx = rowNumber - startRow;
    if (idx < 0 || colIndex < 0) return '';
    return formulaByCol.get(colIndex)?.[idx] ?? '';
  };
  const getUnformatted = (rowNumber: number, colIndex: number): string => {
    const idx = rowNumber - startRow;
    if (idx < 0 || colIndex < 0) return '';
    const raw = unformattedByCol.get(colIndex)?.[idx];
    return raw !== undefined ? raw : getFormatted(rowNumber, colIndex);
  };
  return {
    startRow,
    lastRow,
    getFormatted,
    getFormula,
    getUnformatted,
    getUrl: (rowNumber, colIndex) =>
      extractUrlFromSheetCell(getFormatted(rowNumber, colIndex), getFormula(rowNumber, colIndex)),
  };
}

function extractTrimmedColumnSlice(
  rows: readonly (readonly string[])[],
  colIndex: number,
  startIdx: number,
  endIdxExclusive: number,
): string[] {
  const sliceEnd = Math.min(endIdxExclusive, rows.length);
  const colValues: string[] = [];
  let lastNonEmpty = -1;
  for (let r = startIdx; r < sliceEnd; r += 1) {
    const val = String(rows[r]?.[colIndex] ?? '');
    colValues.push(val);
    if (val.length > 0) {
      lastNonEmpty = colValues.length - 1;
    }
  }
  return lastNonEmpty >= 0 ? colValues.slice(0, lastNonEmpty + 1) : [];
}

export async function readSparseColumns(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly columns: readonly number[];
  readonly formulaColumns?: readonly number[];
  readonly unformattedColumns?: readonly number[];
  readonly startRow?: number;
  readonly endRow?: number;
  readonly maxSheetRowCount?: number;
  readonly maxSheetColumnCount?: number;
}): Promise<SparseColumnsSnapshot> {
  const startRow = Math.max(1, Math.floor(params.startRow ?? 2));
  const colLimit =
    params.maxSheetColumnCount && params.maxSheetColumnCount > 0
      ? params.maxSheetColumnCount
      : undefined;
  const filterCols = (cols: readonly number[]): number[] => [
    ...new Set(
      cols.filter((c) => Number.isInteger(c) && c >= 0 && (colLimit === undefined || c < colLimit)),
    ),
  ];

  const validCols = filterCols(params.columns);
  const validFormulaCols = filterCols(params.formulaColumns ?? []);
  const validUnformattedCols = filterCols(params.unformattedColumns ?? []);
  const rowLimit =
    params.maxSheetRowCount && params.maxSheetRowCount > 0 ? params.maxSheetRowCount : undefined;
  const effectiveEndRow =
    params.endRow !== undefined && params.endRow > 0
      ? rowLimit !== undefined
        ? Math.min(Math.floor(params.endRow), rowLimit)
        : Math.floor(params.endRow)
      : undefined;

  if (
    (validCols.length === 0 &&
      validFormulaCols.length === 0 &&
      validUnformattedCols.length === 0) ||
    (rowLimit !== undefined && startRow > rowLimit) ||
    (effectiveEndRow !== undefined && effectiveEndRow < startRow)
  ) {
    return createEmptySparseSnapshot(startRow);
  }

  const quotedTitle = quoteSheetTitle(params.sheetTitle);
  const rowSuffix = effectiveEndRow !== undefined ? String(effectiveEndRow) : '';
  const buildSpanRange = (span: ColumnSpan): string =>
    `${quotedTitle}!${columnIndexToA1(span.startCol)}${startRow}:${columnIndexToA1(span.endCol)}${rowSuffix}`;

  const formattedByCol = new Map<number, readonly string[]>();
  const formulaByCol = new Map<number, readonly string[]>();
  const unformattedByCol = new Map<number, readonly string[]>();
  let maxLen = 0;

  if (typeof params.host.googleSheets.readRanges === 'function') {
    const formattedSpans = coalesceColumnSpans(validCols);
    const formulaSpans = coalesceColumnSpans(validFormulaCols);
    const unformattedSpans = coalesceColumnSpans(validUnformattedCols);
    const [formattedGrids, formulaGrids, unformattedGrids] = await Promise.all([
      formattedSpans.length > 0
        ? params.host.googleSheets.readRanges(
            params.spreadsheetId,
            formattedSpans.map(buildSpanRange),
            { renderOption: 'FORMATTED_VALUE', majorDimension: 'COLUMNS' },
          )
        : Promise.resolve([] as string[][][]),
      formulaSpans.length > 0
        ? params.host.googleSheets.readRanges(
            params.spreadsheetId,
            formulaSpans.map(buildSpanRange),
            { renderOption: 'FORMULA', majorDimension: 'COLUMNS' },
          )
        : Promise.resolve([] as string[][][]),
      unformattedSpans.length > 0
        ? params.host.googleSheets.readRanges(
            params.spreadsheetId,
            unformattedSpans.map(buildSpanRange),
            { renderOption: 'UNFORMATTED_VALUE', majorDimension: 'COLUMNS' },
          )
        : Promise.resolve([] as string[][][]),
    ]);

    for (let k = 0; k < formattedSpans.length; k += 1) {
      const span = formattedSpans[k];
      if (!span) continue;
      const spanCols = formattedGrids[k] ?? [];
      for (let col = span.startCol; col <= span.endCol; col += 1) {
        const values = spanCols[col - span.startCol] ?? [];
        formattedByCol.set(col, values);
        if (values.length > maxLen) maxLen = values.length;
      }
    }

    for (let k = 0; k < formulaSpans.length; k += 1) {
      const span = formulaSpans[k];
      if (!span) continue;
      const spanCols = formulaGrids[k] ?? [];
      for (let col = span.startCol; col <= span.endCol; col += 1) {
        const values = spanCols[col - span.startCol] ?? [];
        formulaByCol.set(col, values);
        if (values.length > maxLen) maxLen = values.length;
      }
    }

    for (let k = 0; k < unformattedSpans.length; k += 1) {
      const span = unformattedSpans[k];
      if (!span) continue;
      const spanCols = unformattedGrids[k] ?? [];
      for (let col = span.startCol; col <= span.endCol; col += 1) {
        const values = spanCols[col - span.startCol] ?? [];
        unformattedByCol.set(col, values);
        if (values.length > maxLen) maxLen = values.length;
      }
    }

    const lastRow = maxLen > 0 ? startRow + maxLen - 1 : startRow - 1;
    return createSparseSnapshotFromMaps(
      startRow,
      lastRow,
      formattedByCol,
      formulaByCol,
      unformattedByCol,
    );
  }

  if (
    typeof params.host.googleSheets.readColumnValues === 'function' &&
    validFormulaCols.length === 0 &&
    validCols.length === 1 &&
    validCols[0] !== undefined
  ) {
    const singleCol = validCols[0];
    const fullCol = await params.host.googleSheets.readColumnValues(
      params.spreadsheetId,
      params.sheetTitle,
      singleCol,
    );
    const startIdx = startRow - 1;
    const endIdxExclusive = effectiveEndRow ?? fullCol.length;
    const sliced = fullCol.slice(startIdx, endIdxExclusive);
    let lastNonEmpty = -1;
    for (let i = 0; i < sliced.length; i += 1) {
      if ((sliced[i] ?? '').length > 0) lastNonEmpty = i;
    }
    const trimmed = lastNonEmpty >= 0 ? sliced.slice(0, lastNonEmpty + 1) : [];
    formattedByCol.set(singleCol, trimmed);
    const lastRow = trimmed.length > 0 ? startRow + trimmed.length - 1 : startRow - 1;
    return createSparseSnapshotFromMaps(startRow, lastRow, formattedByCol, formulaByCol);
  }

  // Fallback ONLY for legacy test mocks without readRanges / readColumnValues
  const dual = await params.host.googleSheets.readSheetValues(
    params.spreadsheetId,
    params.sheetTitle,
  );
  const formattedSource = dual.formattedRows.length > 0 ? dual.formattedRows : dual.formulaRows;
  const formulaSource = dual.formulaRows;
  const startIdx = startRow - 1;
  const endIdxExclusive = effectiveEndRow ?? Math.max(formattedSource.length, formulaSource.length);

  for (const col of validCols) {
    const slice = extractTrimmedColumnSlice(formattedSource, col, startIdx, endIdxExclusive);
    formattedByCol.set(col, slice);
    if (slice.length > maxLen) maxLen = slice.length;
  }
  for (const col of validFormulaCols) {
    const slice = extractTrimmedColumnSlice(formulaSource, col, startIdx, endIdxExclusive);
    formulaByCol.set(col, slice);
    if (slice.length > maxLen) maxLen = slice.length;
  }

  const lastRow = maxLen > 0 ? startRow + maxLen - 1 : startRow - 1;
  return createSparseSnapshotFromMaps(startRow, lastRow, formattedByCol, formulaByCol);
}

export function createBufferedCellWriter(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly defaultMinCells: number;
}): BufferedCellWriter {
  const minDefault = Math.max(1, Math.floor(params.defaultMinCells));
  const pending: SheetCellUpdate[] = [];
  let writeMutex = Promise.resolve();

  return {
    enqueue(updates) {
      if (updates.length > 0) {
        pending.push(...updates);
      }
    },
    async flush(force = false, minCellsOverride) {
      const minCells = Math.max(1, Math.floor(minCellsOverride ?? minDefault));
      const run = writeMutex.then(async () => {
        if (!force && pending.length < minCells) return;
        if (pending.length === 0) return;
        const batch = pending.splice(0, pending.length);
        await params.host.googleSheets.batchUpdateCells(
          params.spreadsheetId,
          params.sheetTitle,
          batch,
        );
      });
      writeMutex = run.catch(() => {});
      await run;
    },
    pendingCount() {
      return pending.length;
    },
  };
}
