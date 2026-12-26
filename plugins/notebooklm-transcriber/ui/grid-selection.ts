import type { WorkspaceRowRecord } from '../server/types.js';

export type GridColKey = 'displayId' | 'url' | 'transcript' | 'translation' | 'status';
export type GridEditableField = 'displayId' | 'url' | 'transcript' | 'translation';

export interface GridColumnMeta {
  readonly key: GridColKey;
  readonly label: string;
  readonly editable: boolean;
  readonly multiline: boolean;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
}

export const GRID_COLUMNS: readonly GridColumnMeta[] = [
  {
    key: 'displayId',
    label: 'ID（可留空）',
    editable: true,
    multiline: false,
    defaultWidth: 132,
    minWidth: 88,
    maxWidth: 420,
  },
  {
    key: 'url',
    label: '视频链接 · Drive / FB / IG / TikTok',
    editable: true,
    multiline: false,
    defaultWidth: 244,
    minWidth: 140,
    maxWidth: 540,
  },
  {
    key: 'transcript',
    label: '原文转录',
    editable: true,
    multiline: true,
    defaultWidth: 244,
    minWidth: 140,
    maxWidth: 600,
  },
  {
    key: 'translation',
    label: '中文翻译',
    editable: true,
    multiline: true,
    defaultWidth: 244,
    minWidth: 140,
    maxWidth: 600,
  },
  {
    key: 'status',
    label: '状态/摘要',
    editable: false,
    multiline: false,
    defaultWidth: 112,
    minWidth: 84,
    maxWidth: 260,
  },
];

export interface GridCoord {
  readonly row: number;
  readonly col: number;
}

export interface NormalizedRect {
  readonly minRow: number;
  readonly maxRow: number;
  readonly minCol: number;
  readonly maxCol: number;
  readonly rowCount: number;
  readonly colCount: number;
}

export interface GridRowUpsertPatch {
  rowId: string;
  displayId?: string;
  url?: string;
  transcript?: string;
  translation?: string;
  sortOrder?: number;
}

export function clampCoord(coord: GridCoord, rowCount: number, colCount: number): GridCoord {
  if (rowCount <= 0 || colCount <= 0) {
    return { row: 0, col: 0 };
  }
  return {
    row: Math.max(0, Math.min(rowCount - 1, coord.row)),
    col: Math.max(0, Math.min(colCount - 1, coord.col)),
  };
}

export function normalizeRect(
  anchor: GridCoord,
  focus: GridCoord,
  rowCount: number,
  colCount: number,
): NormalizedRect | null {
  if (rowCount <= 0 || colCount <= 0) {
    return null;
  }
  const a = clampCoord(anchor, rowCount, colCount);
  const f = clampCoord(focus, rowCount, colCount);
  const minRow = Math.min(a.row, f.row);
  const maxRow = Math.max(a.row, f.row);
  const minCol = Math.min(a.col, f.col);
  const maxCol = Math.max(a.col, f.col);
  return {
    minRow,
    maxRow,
    minCol,
    maxCol,
    rowCount: maxRow - minRow + 1,
    colCount: maxCol - minCol + 1,
  };
}

export function isCellInRect(row: number, col: number, rect: NormalizedRect | null): boolean {
  if (!rect) return false;
  return row >= rect.minRow && row <= rect.maxRow && col >= rect.minCol && col <= rect.maxCol;
}

export function stepCoord(
  coord: GridCoord,
  dRow: number,
  dCol: number,
  rowCount: number,
  colCount: number,
): GridCoord {
  return clampCoord({ row: coord.row + dRow, col: coord.col + dCol }, rowCount, colCount);
}

export function tabStepCoord(
  coord: GridCoord,
  backwards: boolean,
  rowCount: number,
  colCount: number,
): GridCoord {
  if (rowCount <= 0 || colCount <= 0) return { row: 0, col: 0 };
  const clamped = clampCoord(coord, rowCount, colCount);
  const flat = clamped.row * colCount + clamped.col + (backwards ? -1 : 1);
  const maxFlat = rowCount * colCount - 1;
  const bounded = Math.max(0, Math.min(maxFlat, flat));
  return {
    row: Math.floor(bounded / colCount),
    col: bounded % colCount,
  };
}

/**
 * Serialize a single TSV cell without altering leading `#` or formula characters.
 * Only RFC-4180 quotes cells containing tabs, newlines, or double quotes.
 */
export function serializeTsvCell(cell: string): string {
  return /[\t\r\n"]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

export function serializeMatrixToTsv(matrix: readonly (readonly string[])[]): string {
  return matrix.map((row) => row.map((cell) => serializeTsvCell(cell)).join('\t')).join('\n');
}

export function parseTsvMatrix(text: string): string[][] {
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < source.length; i += 1) {
    const c = source[i] ?? '';
    if (c === '"' && (quoted || !cell)) {
      if (quoted && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && (c === '\t' || c === '\n')) {
      row.push(cell);
      cell = '';
      if (c === '\n') {
        rows.push(row);
        row = [];
      }
    } else {
      cell += c;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // Excel / Google Sheets copies typically end with a trailing newline; drop the resulting single empty row.
  const lastRow = rows[rows.length - 1];
  if (rows.length > 1 && lastRow && lastRow.length === 1 && lastRow[0] === '') {
    rows.pop();
  }
  return rows;
}

const decodeBasicHtmlEntities = (text: string): string =>
  text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

export function parseHtmlTableToMatrix(html: string): string[][] {
  if (!html || !/<tr[\s>]/i.test(html)) return [];
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const trs = Array.from(doc.querySelectorAll('tr'));
      const out: string[][] = [];
      for (const tr of trs) {
        const cells = Array.from(tr.querySelectorAll('td, th'));
        if (cells.length === 0) continue;
        out.push(cells.map((cell) => (cell.textContent ?? '').replace(/\u00a0/g, ' ').trim()));
      }
      if (out.length > 0) return out;
    } catch {
      // Fallback to regex parsing below
    }
  }
  const rows: string[][] = [];
  const trMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
  for (const trHtml of trMatches) {
    const cellMatches = trHtml.match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi) ?? [];
    if (cellMatches.length === 0) continue;
    rows.push(
      cellMatches.map((cellHtml) =>
        decodeBasicHtmlEntities(cellHtml)
          .replace(/<[^>]+>/g, '')
          .trim(),
      ),
    );
  }
  return rows;
}

export function hasMultiRowHtmlTable(html: string): boolean {
  return parseHtmlTableToMatrix(html).length > 1;
}

export function isEditableField(key: GridColKey): key is GridEditableField {
  return key === 'displayId' || key === 'url' || key === 'transcript' || key === 'translation';
}

export interface BuildPastePatchesInput {
  matrix: readonly (readonly string[])[];
  anchor: GridCoord;
  selectionRect: NormalizedRect | null;
  savedRows: readonly WorkspaceRowRecord[];
  columns: readonly GridColumnMeta[];
  isCellEditable: (rowIndex: number, colKey: GridColKey) => boolean;
  looksLikeUrl: (value: string) => boolean;
  normalizeUrl: (value: string) => string;
  baseStamp?: number;
}

export interface BuildPastePatchesResult {
  patches: GridRowUpsertPatch[];
  appliedCellCount: number;
  skippedReadOnlyCount: number;
  pastedRect: NormalizedRect | null;
}

export function buildPastePatches(input: BuildPastePatchesInput): BuildPastePatchesResult {
  const {
    matrix,
    anchor,
    selectionRect,
    savedRows,
    columns,
    isCellEditable,
    looksLikeUrl,
    normalizeUrl,
    baseStamp = Date.now(),
  } = input;

  if (matrix.length === 0) {
    return { patches: [], appliedCellCount: 0, skippedReadOnlyCount: 0, pastedRect: null };
  }

  const rowPatchMap = new Map<number, GridRowUpsertPatch>();
  let nextOrder = savedRows.reduce((acc, r) => Math.max(acc, r.sortOrder), 0) + 1;
  let appliedCellCount = 0;
  let skippedReadOnlyCount = 0;
  let minR = Number.POSITIVE_INFINITY;
  let maxR = -1;
  let minC = Number.POSITIVE_INFINITY;
  let maxC = -1;

  const getOrInitRowPatch = (rowIdx: number): GridRowUpsertPatch => {
    const existingPatch = rowPatchMap.get(rowIdx);
    if (existingPatch) return existingPatch;
    const saved = savedRows[rowIdx];
    const created: GridRowUpsertPatch = saved
      ? { rowId: saved.rowId, sortOrder: saved.sortOrder }
      : {
          rowId: `row_${baseStamp}_${rowIdx}_${Math.random().toString(36).slice(2, 6)}`,
          sortOrder: nextOrder++,
        };
    rowPatchMap.set(rowIdx, created);
    return created;
  };

  const writeField = (
    rowIdx: number,
    colIdx: number,
    colKey: GridColKey,
    rawValue: string,
  ): void => {
    if (!isEditableField(colKey) || !isCellEditable(rowIdx, colKey)) {
      skippedReadOnlyCount += 1;
      return;
    }
    const trimmed = rawValue.trim();
    const nextValue = colKey === 'url' ? normalizeUrl(trimmed) : trimmed;
    const saved = savedRows[rowIdx];
    if (!saved && !nextValue) {
      return;
    }
    const patch = getOrInitRowPatch(rowIdx);
    patch[colKey] = nextValue;
    appliedCellCount += 1;
    if (rowIdx < minR) minR = rowIdx;
    if (rowIdx > maxR) maxR = rowIdx;
    if (colIdx < minC) minC = colIdx;
    if (colIdx > maxC) maxC = colIdx;
  };

  const singleCellMatrix = matrix.length === 1 && (matrix[0]?.length ?? 0) === 1;
  const singleValue = matrix[0]?.[0] ?? '';

  if (
    singleCellMatrix &&
    selectionRect &&
    (selectionRect.rowCount > 1 || selectionRect.colCount > 1)
  ) {
    for (let r = selectionRect.minRow; r <= selectionRect.maxRow; r += 1) {
      for (let c = selectionRect.minCol; c <= selectionRect.maxCol; c += 1) {
        const colMeta = columns[c];
        if (!colMeta) continue;
        writeField(r, c, colMeta.key, singleValue);
      }
    }
  } else if (singleCellMatrix) {
    const colMeta = columns[anchor.col];
    if (colMeta) {
      const trimmed = singleValue.trim();
      const urlColIdx = columns.findIndex((c) => c.key === 'url');
      if (
        colMeta.key === 'displayId' &&
        urlColIdx >= 0 &&
        looksLikeUrl(trimmed) &&
        isCellEditable(anchor.row, 'url')
      ) {
        writeField(anchor.row, urlColIdx, 'url', trimmed);
      } else {
        writeField(anchor.row, anchor.col, colMeta.key, singleValue);
      }
    }
  } else {
    const startRow = selectionRect ? selectionRect.minRow : anchor.row;
    let startCol = selectionRect ? selectionRect.minCol : anchor.col;
    const urlColIdx = columns.findIndex((c) => c.key === 'url');
    if (columns[startCol]?.key === 'displayId' && urlColIdx >= 0) {
      const singleColumn = matrix.every((row) => row.length <= 1);
      const nonEmptyValues = matrix.map((row) => (row[0] ?? '').trim()).filter(Boolean);
      if (
        singleColumn &&
        nonEmptyValues.length > 0 &&
        nonEmptyValues.every((val) => looksLikeUrl(val))
      ) {
        startCol = urlColIdx;
      }
    }
    for (let r = 0; r < matrix.length; r += 1) {
      const cells = matrix[r] ?? [];
      if (startRow + r >= savedRows.length && cells.every((cell) => cell.trim().length === 0)) {
        continue;
      }
      for (let c = 0; c < cells.length; c += 1) {
        const targetCol = startCol + c;
        const colMeta = columns[targetCol];
        if (!colMeta) break;
        writeField(startRow + r, targetCol, colMeta.key, cells[c] ?? '');
      }
    }
  }

  const patches: GridRowUpsertPatch[] = [];
  for (const [rowIdx, patch] of [...rowPatchMap.entries()].sort((a, b) => a[0] - b[0])) {
    const saved = savedRows[rowIdx];
    if (!saved) {
      const hasAnyContent =
        Boolean(patch.displayId?.trim()) ||
        Boolean(patch.url?.trim()) ||
        Boolean(patch.transcript?.trim()) ||
        Boolean(patch.translation?.trim());
      if (hasAnyContent) {
        patches.push(patch);
      }
      continue;
    }
    const changed =
      (patch.displayId !== undefined && patch.displayId !== saved.displayId) ||
      (patch.url !== undefined && patch.url !== saved.url) ||
      (patch.transcript !== undefined && patch.transcript !== saved.transcript) ||
      (patch.translation !== undefined && patch.translation !== saved.translation);
    if (changed) {
      patches.push(patch);
    }
  }

  const pastedRect: NormalizedRect | null =
    appliedCellCount > 0 && maxR >= minR && maxC >= minC
      ? {
          minRow: minR,
          maxRow: maxR,
          minCol: minC,
          maxCol: maxC,
          rowCount: maxR - minR + 1,
          colCount: maxC - minC + 1,
        }
      : null;

  return { patches, appliedCellCount, skippedReadOnlyCount, pastedRect };
}

export interface BuildClearPatchesResult {
  patches: GridRowUpsertPatch[];
  clearedCount: number;
  skippedReadOnlyCount: number;
}

export function buildClearPatches(input: {
  selectionRect: NormalizedRect;
  savedRows: readonly WorkspaceRowRecord[];
  columns: readonly GridColumnMeta[];
  isCellEditable: (rowIndex: number, colKey: GridColKey) => boolean;
}): BuildClearPatchesResult {
  const { selectionRect, savedRows, columns, isCellEditable } = input;
  const patches: GridRowUpsertPatch[] = [];
  let clearedCount = 0;
  let skippedReadOnlyCount = 0;

  for (let r = selectionRect.minRow; r <= selectionRect.maxRow; r += 1) {
    const saved = savedRows[r];
    if (!saved) continue;
    const patch: GridRowUpsertPatch = {
      rowId: saved.rowId,
      sortOrder: saved.sortOrder,
    };
    let rowChanged = false;
    for (let c = selectionRect.minCol; c <= selectionRect.maxCol; c += 1) {
      const colMeta = columns[c];
      if (!colMeta) continue;
      if (!isEditableField(colMeta.key) || !isCellEditable(r, colMeta.key)) {
        skippedReadOnlyCount += 1;
        continue;
      }
      if (saved[colMeta.key] !== '') {
        patch[colMeta.key] = '';
        rowChanged = true;
        clearedCount += 1;
      }
    }
    if (rowChanged) {
      patches.push(patch);
    }
  }

  return { patches, clearedCount, skippedReadOnlyCount };
}

export const DRAFT_ROW_ID = '__draft_new__';

export interface RowStatusSummary {
  label: string;
  detail: string;
  tone: 'draft' | 'failed' | 'working' | 'registered' | 'ready' | 'idle';
}

export function createDraftRow(sortOrder: number): WorkspaceRowRecord {
  return {
    rowId: DRAFT_ROW_ID,
    displayId: '',
    url: '',
    provider: '',
    sourceId: '',
    notebookId: '',
    profileId: '',
    engineUsed: '',
    transcript: '',
    translation: '',
    phase: 'pending',
    translationPhase: 'pending',
    error: '',
    registeredKey: '',
    locked: false,
    sortOrder,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  };
}

export function getRowStatusSummary(row: WorkspaceRowRecord, isSaved: boolean): RowStatusSummary {
  if (!isSaved) {
    return { label: '新增', detail: '输入或粘贴视频链接后自动保存', tone: 'draft' };
  }
  if (row.phase === 'failed' || Boolean(row.error.trim())) {
    return { label: '失败', detail: row.error.trim() || '处理失败', tone: 'failed' };
  }
  if (row.phase === 'working') {
    return { label: '转录中', detail: '正在下载或提取音频转录', tone: 'working' };
  }
  if (row.translationPhase === 'working') {
    return { label: '翻译中', detail: '正在生成译文', tone: 'working' };
  }
  if (row.registeredKey) {
    return { label: '已登记', detail: row.registeredKey, tone: 'registered' };
  }
  if (row.phase === 'done' && row.transcript.trim().length > 0) {
    return { label: '已就绪', detail: '转录完成', tone: 'ready' };
  }
  return { label: '待处理', detail: '等待执行', tone: 'idle' };
}

export function getCellPlaceholder(
  row: WorkspaceRowRecord,
  field: GridEditableField,
  isSaved: boolean,
): string {
  if (field === 'displayId') return 'ID（可留空）';
  if (field === 'url') return '粘贴或输入 Drive / FB / IG / TikTok 链接...';
  if (field === 'transcript') {
    if (row.phase === 'working') return '正在下载并提取音频转录...';
    if (row.phase === 'failed') return row.error || '提取失败';
    return isSaved ? '' : '转录结果将自动填充于此';
  }
  if (row.translationPhase === 'working') return '正在翻译...';
  if (row.translationPhase === 'failed') return row.error || '翻译失败';
  return isSaved ? '' : '译文将自动填充于此';
}

export function clampContextMenuPosition(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  viewportHeight: number,
  menuWidth = 196,
  menuHeight = 208,
): { left: number; top: number } {
  const padding = 8;
  const maxLeft = Math.max(padding, viewportWidth - menuWidth - padding);
  const maxTop = Math.max(padding, viewportHeight - menuHeight - padding);
  return {
    left: Math.max(padding, Math.min(maxLeft, clientX)),
    top: Math.max(padding, Math.min(maxTop, clientY)),
  };
}
