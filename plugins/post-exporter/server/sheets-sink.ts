import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import {
  computeSafeAppendAnchorRow,
  extractUrlFromSheetCell,
  inspectTabsHeadersBatch,
  parseSpreadsheetGid,
  readSheetHeaders,
  readSparseColumns,
  resolveSheetTabMeta,
  type SheetTabSummaryMeta,
} from '../../_shared/sheets-kit.js';
import { extractColumnCellValue } from './export-formatter.js';
import {
  POST_FIELD_KEYWORDS,
  detectDirectoryColumnSuggestions,
  detectPostBackfillSuggestions,
  matchHeaderColumnIndex,
  sanitizeSheetTabTitle,
  type DirectoryColumnMapping,
  type PostBackfillSuggestions,
} from './sheet-matcher.js';
import {
  DYNAMIC_ENGAGEMENT_COLUMN_KEYS,
  type DuplicateRowPolicy,
  type ExportColumnKey,
  type ExportPreset,
  type ExportPresetColumn,
} from './types.js';

export { extractUrlFromSheetCell };

export interface SheetsWriteSummary {
  readonly spreadsheetId: string;
  readonly sheetName: string;
  readonly sheetCreated: boolean;
  readonly totalRowsPrepared: number;
  readonly appendedCount: number;
  readonly updatedCount: number;
  readonly skippedDuplicateCount: number;
}

export interface SheetTabInspectSummary {
  readonly sheetId: number | null;
  readonly title: string;
  readonly headers: readonly string[];
  readonly rowCount: number;
}

export interface SheetInspectResult {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly tabs: readonly SheetTabInspectSummary[];
  readonly defaultTab: SheetTabInspectSummary;
  readonly directorySuggestions: Record<keyof DirectoryColumnMapping, string>;
  readonly backfillSuggestions: PostBackfillSuggestions;
}

export interface SmartSubSheetWriteSummary extends SheetsWriteSummary {
  readonly sheetId: number | null;
  readonly subSheetUrl: string;
  readonly matchedColumnCount: number;
}

export interface SubSheetExistingIndex {
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly sheetId: number | null;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly rawHeaderRow: readonly string[];
  readonly lastPopulatedRow: number;
  readonly rowByIdKey: ReadonlyMap<string, number>;
  readonly rowByUrlKey: ReadonlyMap<string, number>;
}

function normalizeIdKey(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase();
}

function normalizeUrlKey(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

function normColHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

function indicatesTranslation(normHeader: string): boolean {
  return (
    normHeader.includes('翻译') || normHeader.includes('translated') || normHeader.includes('_zh')
  );
}

function isTranslatedKey(key: string): boolean {
  return key.endsWith('Translated');
}

function findMatchingPresetColumnForHeader(
  header: string,
  presetColumns: readonly ExportPresetColumn[],
): ExportPresetColumn | null {
  const normHeader = normColHeader(header);
  if (!normHeader) return null;

  // Pass 1: exact match against preset column header or keywords
  for (const col of presetColumns) {
    const candidates = [
      col.header,
      ...(col.customKeywords ?? []),
      ...(POST_FIELD_KEYWORDS[col.key] ?? []),
    ];
    for (const cand of candidates) {
      if (normColHeader(cand) === normHeader) {
        return col;
      }
    }
  }

  // Pass 2: scored fuzzy match with translation guard so base keys never steal translated columns
  const headerIsTranslated = indicatesTranslation(normHeader);
  let bestCol: ExportPresetColumn | null = null;
  let bestScore = 0;

  for (const col of presetColumns) {
    if (isTranslatedKey(col.key) !== headerIsTranslated) {
      continue;
    }
    const candidates = [
      col.header,
      ...(col.customKeywords ?? []),
      ...(POST_FIELD_KEYWORDS[col.key] ?? []),
    ];
    for (const cand of candidates) {
      const kw = normColHeader(cand);
      if (kw.length < 2) continue;
      if (normHeader.includes(kw) || kw.includes(normHeader)) {
        const score = Math.min(kw.length, normHeader.length);
        if (score > bestScore) {
          bestScore = score;
          bestCol = col;
        }
      }
    }
  }
  return bestCol;
}

export function findExistingRowNumber(
  index: Pick<SubSheetExistingIndex, 'rowByIdKey' | 'rowByUrlKey'>,
  post: Pick<UnifiedPostRecord, 'postId' | 'postUrl'>,
): number | null {
  const idKey = normalizeIdKey(post.postId);
  if (idKey) {
    const byId = index.rowByIdKey.get(idKey);
    if (byId !== undefined) return byId;
  }
  const urlKey = normalizeUrlKey(post.postUrl);
  if (urlKey) {
    const byUrl = index.rowByUrlKey.get(urlKey);
    if (byUrl !== undefined) return byUrl;
  }
  return null;
}

/**
 * Prevents transient empty scrapes or sentinel placeholders from wiping previously valid sheet cells.
 */
export function isMeaningfulOverwriteValue(
  key: ExportColumnKey,
  post: UnifiedPostRecord,
  formattedValue: string,
): boolean {
  if (key === 'postId' || key === 'postUrl') return false;
  if (!formattedValue.trim()) return false;
  if (key === 'ocrText' && !post.ocrText.trim()) return false;
  if ((key === 'originType' || key === 'editedStatus') && formattedValue === '无法识别')
    return false;
  if (key === 'postType' && formattedValue === '其他') return false;
  return true;
}

export async function loadSubSheetExistingRowIndex(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly gid?: number | null;
  readonly sheetNameHint: string;
  readonly fallbackDefaultIdUrlCols?: boolean;
  readonly fallbackToFirstTab?: boolean;
}): Promise<SubSheetExistingIndex | null> {
  const {
    host,
    spreadsheetId,
    gid,
    sheetNameHint,
    fallbackDefaultIdUrlCols = false,
    fallbackToFirstTab = false,
  } = params;
  const sanitizedHint = sanitizeSheetTabTitle(sheetNameHint);
  const meta = await host.googleSheets.getSpreadsheetMeta(spreadsheetId);
  const matchedTab =
    (gid != null ? meta.sheets.find((s) => s.sheetId === gid) : undefined) ??
    meta.sheets.find((s) => s.title.trim().toLowerCase() === sanitizedHint.toLowerCase()) ??
    (fallbackToFirstTab
      ? (meta.sheets.find((s) => s.title.trim() === '贴文库') ?? meta.sheets[0])
      : undefined);
  if (!matchedTab) return null;

  const rawHeaderRow = await readSheetHeaders(host, spreadsheetId, matchedTab.title).catch(
    () => [] as string[],
  );
  const rowByIdKey = new Map<string, number>();
  const rowByUrlKey = new Map<string, number>();
  let lastPopulatedRow = 1;

  if (rawHeaderRow.some((h) => h.length > 0)) {
    const matchedIdIdx = matchHeaderColumnIndex(
      rawHeaderRow,
      undefined,
      POST_FIELD_KEYWORDS.postId,
    );
    const matchedUrlIdx = matchHeaderColumnIndex(
      rawHeaderRow,
      undefined,
      POST_FIELD_KEYWORDS.postUrl,
    );
    const idIdx = matchedIdIdx >= 0 ? matchedIdIdx : fallbackDefaultIdUrlCols ? 0 : -1;
    const urlIdx = matchedUrlIdx >= 0 ? matchedUrlIdx : fallbackDefaultIdUrlCols ? 1 : -1;
    const dedupeCols = [...new Set([idIdx, urlIdx].filter((c) => c >= 0))];

    if (dedupeCols.length > 0) {
      const sparse = await readSparseColumns({
        host,
        spreadsheetId,
        sheetTitle: matchedTab.title,
        columns: dedupeCols,
        startRow: 2,
        maxSheetRowCount: matchedTab.rowCount,
        maxSheetColumnCount: matchedTab.columnCount,
      }).catch(() => null);
      if (sparse) {
        lastPopulatedRow = Math.max(1, sparse.lastRow);
        for (let r = 2; r <= sparse.lastRow; r += 1) {
          if (idIdx >= 0) {
            const normId = normalizeIdKey(sparse.getFormatted(r, idIdx));
            if (normId && !rowByIdKey.has(normId)) {
              rowByIdKey.set(normId, r);
            }
          }
          if (urlIdx >= 0) {
            const normUrl = normalizeUrlKey(sparse.getFormatted(r, urlIdx));
            if (normUrl && !rowByUrlKey.has(normUrl)) {
              rowByUrlKey.set(normUrl, r);
            }
          }
        }
      }
    }
  }

  return {
    spreadsheetId,
    sheetTitle: matchedTab.title,
    sheetId: matchedTab.sheetId,
    rowCount: matchedTab.rowCount,
    columnCount: matchedTab.columnCount,
    rawHeaderRow,
    lastPopulatedRow,
    rowByIdKey,
    rowByUrlKey,
  };
}

interface PlannedCellUpdate {
  readonly rowNumber: number;
  readonly colIndex: number;
  readonly value: string;
}

function planDuplicateAndAppendWrites(params: {
  readonly posts: readonly UnifiedPostRecord[];
  readonly columnPlan: ReadonlyArray<ExportPresetColumn | null>;
  readonly existingIndex: Pick<SubSheetExistingIndex, 'rowByIdKey' | 'rowByUrlKey'> | null;
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly canBatchUpdate: boolean;
}): {
  readonly rowsToAppend: string[][];
  readonly cellUpdates: PlannedCellUpdate[];
  readonly updatedCount: number;
  readonly skippedDuplicateCount: number;
} {
  const { posts, columnPlan, existingIndex, duplicatePolicy, canBatchUpdate } = params;
  const rowsToAppend: string[][] = [];
  const updateMap = new Map<string, PlannedCellUpdate>();
  const batchSeenIds = new Set<string>();
  const batchSeenUrls = new Set<string>();
  const updatedRows = new Set<number>();
  let skippedDuplicateCount = 0;

  for (const post of posts) {
    const idKey = normalizeIdKey(post.postId);
    const urlKey = normalizeUrlKey(post.postUrl);
    const existingRow = existingIndex ? findExistingRowNumber(existingIndex, post) : null;

    if (existingRow !== null) {
      if (duplicatePolicy === 'skip' || !canBatchUpdate) {
        skippedDuplicateCount += 1;
        continue;
      }

      let rowHasUpdate = false;
      for (let colIndex = 0; colIndex < columnPlan.length; colIndex += 1) {
        const col = columnPlan[colIndex];
        if (!col) continue;
        const val = extractColumnCellValue(post, col.key);

        if (duplicatePolicy === 'update_metrics') {
          if (!DYNAMIC_ENGAGEMENT_COLUMN_KEYS.has(col.key) || !val.trim()) continue;
        } else if (!isMeaningfulOverwriteValue(col.key, post, val)) {
          continue;
        }

        updateMap.set(`${existingRow}:${colIndex}`, {
          rowNumber: existingRow,
          colIndex,
          value: val,
        });
        rowHasUpdate = true;
      }

      if (rowHasUpdate) {
        updatedRows.add(existingRow);
      } else {
        skippedDuplicateCount += 1;
      }
      continue;
    }

    if ((idKey && batchSeenIds.has(idKey)) || (urlKey && batchSeenUrls.has(urlKey))) {
      skippedDuplicateCount += 1;
      continue;
    }
    if (idKey) batchSeenIds.add(idKey);
    if (urlKey) batchSeenUrls.add(urlKey);

    rowsToAppend.push(columnPlan.map((col) => (col ? extractColumnCellValue(post, col.key) : '')));
  }

  return {
    rowsToAppend,
    cellUpdates: [...updateMap.values()],
    updatedCount: updatedRows.size,
    skippedDuplicateCount,
  };
}

async function commitPlannedWrites(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly rowCount?: number;
  readonly lastPopulatedRow: number;
  readonly rowsToAppend: readonly (readonly string[])[];
  readonly cellUpdates: readonly PlannedCellUpdate[];
}): Promise<void> {
  const { host, spreadsheetId, sheetTitle, rowCount, lastPopulatedRow, rowsToAppend, cellUpdates } =
    params;
  if (cellUpdates.length > 0 && typeof host.googleSheets.batchUpdateCells === 'function') {
    await host.googleSheets.batchUpdateCells(spreadsheetId, sheetTitle, cellUpdates);
  }
  if (rowsToAppend.length > 0) {
    const appendStartRow = computeSafeAppendAnchorRow(lastPopulatedRow, rowCount);
    await host.googleSheets.appendRows(
      spreadsheetId,
      sheetTitle,
      rowsToAppend,
      appendStartRow > 1 ? { startRow: appendStartRow } : undefined,
    );
  }
}

export interface ResolvedTargetSheetTab {
  readonly spreadsheetId: string;
  readonly spreadsheetTitle: string;
  readonly sheets: ReadonlyArray<SheetTabSummaryMeta>;
  readonly sheetId: number | null;
  readonly sheetName: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly matchedBy: 'gid' | 'name' | 'first';
}

export async function resolveTargetSheetTab(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetUrlOrId: string;
  readonly gid?: number | null;
  readonly legacySheetName?: string;
}): Promise<ResolvedTargetSheetTab> {
  const resolved = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: params.spreadsheetUrlOrId,
    ...(params.gid !== undefined ? { gid: params.gid } : {}),
    ...(params.legacySheetName ? { preferredTabName: params.legacySheetName } : {}),
    priority: 'gid-first',
    strictGid: true,
  });
  return {
    spreadsheetId: resolved.spreadsheetId,
    spreadsheetTitle: resolved.spreadsheetTitle,
    sheets: resolved.tabs,
    sheetId: resolved.sheetId >= 0 ? resolved.sheetId : null,
    sheetName: resolved.sheetTitle,
    rowCount: resolved.rowCount,
    columnCount: resolved.columnCount,
    matchedBy: resolved.matchedBy,
  };
}

export async function inspectSpreadsheetHeaders(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetUrlOrId: string;
  readonly sheetName?: string;
  readonly gid?: number | null;
}): Promise<SheetInspectResult> {
  const spreadsheetId = params.host.googleSheets.parseSpreadsheetId(params.spreadsheetUrlOrId);
  const meta = await params.host.googleSheets.getSpreadsheetMeta(spreadsheetId);
  const resolvedGid =
    params.gid !== undefined ? params.gid : parseSpreadsheetGid(params.spreadsheetUrlOrId);

  const tabsMeta = meta.sheets;
  const preferredTab =
    (resolvedGid != null ? tabsMeta.find((s) => s.sheetId === resolvedGid) : undefined) ??
    (params.sheetName
      ? tabsMeta.find(
          (s) => s.title.trim().toLowerCase() === params.sheetName?.trim().toLowerCase(),
        )
      : undefined) ??
    tabsMeta[0];

  const tabsToInspect =
    tabsMeta.length <= 8 ? tabsMeta : preferredTab ? [preferredTab] : tabsMeta.slice(0, 1);
  const inspectedBatch = await inspectTabsHeadersBatch(params.host, spreadsheetId, tabsToInspect);
  const inspectedByTitle = new Map(inspectedBatch.map((t) => [t.title, t]));

  const inspectedTabs: SheetTabInspectSummary[] = tabsMeta.map((tab) => {
    const hit = inspectedByTitle.get(tab.title);
    if (hit) {
      return hit;
    }
    return {
      sheetId: tab.sheetId,
      title: tab.title,
      headers: [],
      rowCount: tab.rowCount,
    };
  });

  const defaultTab = (preferredTab
    ? inspectedTabs.find((t) => t.title === preferredTab.title)
    : undefined) ??
    inspectedTabs[0] ?? {
      sheetId: null,
      title: params.sheetName?.trim() || 'Sheet1',
      headers: [],
      rowCount: 0,
    };

  return {
    spreadsheetId,
    spreadsheetTitle: meta.title,
    tabs: inspectedTabs,
    defaultTab,
    directorySuggestions: detectDirectoryColumnSuggestions(defaultTab.headers),
    backfillSuggestions: detectPostBackfillSuggestions(defaultTab.headers),
  };
}

export async function writePostsToSubSheetSmart(params: {
  readonly host: PluginHostSdk;
  readonly posts: readonly UnifiedPostRecord[];
  readonly preset: ExportPreset;
  readonly spreadsheetId: string;
  readonly sheetIdHint?: number | null;
  readonly sheetNameHint: string;
  readonly fallbackToFirstTab?: boolean;
  readonly duplicatePolicy?: DuplicateRowPolicy;
  readonly preloadedIndex?: SubSheetExistingIndex | null;
}): Promise<SmartSubSheetWriteSummary> {
  const {
    host,
    posts,
    preset,
    spreadsheetId,
    sheetIdHint,
    sheetNameHint,
    fallbackToFirstTab = false,
    duplicatePolicy = 'update_metrics',
    preloadedIndex,
  } = params;
  const sanitizedHint = sanitizeSheetTabTitle(sheetNameHint);
  const existingIndex =
    preloadedIndex !== undefined
      ? preloadedIndex
      : await loadSubSheetExistingRowIndex({
          host,
          spreadsheetId,
          gid: sheetIdHint,
          sheetNameHint: sanitizedHint,
          fallbackDefaultIdUrlCols: false,
          fallbackToFirstTab,
        });

  const resolvedTitle = existingIndex ? existingIndex.sheetTitle : sanitizedHint;
  let resolvedSheetId: number | null = existingIndex ? existingIndex.sheetId : null;
  let sheetCreated = false;
  let matchedColumnCount = preset.columns.length;
  let lastPopulatedRow = existingIndex ? existingIndex.lastPopulatedRow : 1;
  let columnPlan: Array<ExportPresetColumn | null> = [...preset.columns];

  if (existingIndex) {
    const hasNonEmptyHeader = existingIndex.rawHeaderRow.some((h) => h.length > 0);
    if (!hasNonEmptyHeader) {
      const headers = preset.columns.map((c) => c.header);
      await host.googleSheets.appendRows(spreadsheetId, existingIndex.sheetTitle, [headers]);
      columnPlan = [...preset.columns];
      matchedColumnCount = preset.columns.length;
    } else {
      columnPlan = existingIndex.rawHeaderRow.map((header) =>
        header ? findMatchingPresetColumnForHeader(header, preset.columns) : null,
      );
      matchedColumnCount = columnPlan.filter((c) => c !== null).length;
    }
  } else {
    const headers = preset.columns.map((c) => c.header);
    const ensured = await host.googleSheets.ensureSheetTab(spreadsheetId, resolvedTitle, headers);
    resolvedSheetId = ensured.sheetId;
    sheetCreated = ensured.created;
    lastPopulatedRow = 1;
    columnPlan = [...preset.columns];
    matchedColumnCount = preset.columns.length;
  }

  const canBatchUpdate = typeof host.googleSheets.batchUpdateCells === 'function';
  const planned = planDuplicateAndAppendWrites({
    posts,
    columnPlan,
    existingIndex,
    duplicatePolicy,
    canBatchUpdate,
  });

  await commitPlannedWrites({
    host,
    spreadsheetId,
    sheetTitle: resolvedTitle,
    rowCount: existingIndex?.rowCount,
    lastPopulatedRow,
    rowsToAppend: planned.rowsToAppend,
    cellUpdates: planned.cellUpdates,
  });

  const subSheetUrl =
    resolvedSheetId != null
      ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${resolvedSheetId}`
      : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

  return {
    spreadsheetId,
    sheetName: resolvedTitle,
    sheetId: resolvedSheetId,
    subSheetUrl,
    sheetCreated,
    totalRowsPrepared: posts.length,
    appendedCount: planned.rowsToAppend.length,
    updatedCount: planned.updatedCount,
    skippedDuplicateCount: planned.skippedDuplicateCount,
    matchedColumnCount,
  };
}

export async function writePostsToGoogleSheet(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetUrlOrId: string;
  readonly sheetName?: string;
  readonly posts: readonly UnifiedPostRecord[];
  readonly columns: readonly ExportPresetColumn[];
  readonly duplicatePolicy?: DuplicateRowPolicy;
  readonly preloadedIndex?: SubSheetExistingIndex | null;
}): Promise<SheetsWriteSummary> {
  const {
    host,
    spreadsheetUrlOrId,
    posts,
    columns,
    duplicatePolicy = 'update_metrics',
    preloadedIndex,
  } = params;
  const resolved = await resolveTargetSheetTab({
    host,
    spreadsheetUrlOrId,
    ...(params.sheetName?.trim() ? { legacySheetName: params.sheetName.trim() } : {}),
  });
  const spreadsheetId = resolved.spreadsheetId;
  const sheetName = resolved.sheetName;
  const headers = columns.map((c) => c.header);

  let sheetCreated = false;
  if (resolved.sheetId === null) {
    const ensured = await host.googleSheets.ensureSheetTab(spreadsheetId, sheetName, headers);
    sheetCreated = ensured.created;
  }

  const existingIndex = sheetCreated
    ? null
    : preloadedIndex !== undefined
      ? preloadedIndex
      : await loadSubSheetExistingRowIndex({
          host,
          spreadsheetId,
          gid: resolved.sheetId,
          sheetNameHint: sheetName,
          fallbackDefaultIdUrlCols: true,
        });

  let columnPlan: Array<ExportPresetColumn | null> = [...columns];
  if (existingIndex) {
    const hasNonEmptyHeader = existingIndex.rawHeaderRow.some((h) => h.length > 0);
    if (!hasNonEmptyHeader) {
      await host.googleSheets.appendRows(spreadsheetId, sheetName, [headers]);
    } else {
      const aligned = existingIndex.rawHeaderRow.map((h) =>
        h ? findMatchingPresetColumnForHeader(h, columns) : null,
      );
      if (aligned.some((c) => c !== null)) {
        columnPlan = aligned;
      }
    }
  }

  const canBatchUpdate = typeof host.googleSheets.batchUpdateCells === 'function';
  const planned = planDuplicateAndAppendWrites({
    posts,
    columnPlan,
    existingIndex,
    duplicatePolicy,
    canBatchUpdate,
  });

  await commitPlannedWrites({
    host,
    spreadsheetId,
    sheetTitle: sheetName,
    rowCount: resolved.rowCount,
    lastPopulatedRow: existingIndex?.lastPopulatedRow ?? 1,
    rowsToAppend: planned.rowsToAppend,
    cellUpdates: planned.cellUpdates,
  });

  return {
    spreadsheetId,
    sheetName,
    sheetCreated,
    totalRowsPrepared: posts.length,
    appendedCount: planned.rowsToAppend.length,
    updatedCount: planned.updatedCount,
    skippedDuplicateCount: planned.skippedDuplicateCount,
  };
}
