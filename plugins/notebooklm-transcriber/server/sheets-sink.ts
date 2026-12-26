import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  chunkSheetRecords,
  columnIndexToA1,
  computeSafeAppendAnchorRow,
  parseColumnSpec,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import { buildRegistrationReceiptHash } from './translation-protocol.js';
import {
  extractPostLookupKey,
  type NotebookLmSettings,
  type TranscriptTaskItemInput,
  type WorkspaceRowRecord,
} from './types.js';

export { chunkSheetRecords, parseColumnSpec };

export interface SheetLoadedTasks {
  spreadsheetId: string;
  sheetTitle: string;
  lookupColIndex: number;
  transcriptColIndex: number;
  translationColIndex: number;
  items: TranscriptTaskItemInput[];
}

export interface SheetColumnOption {
  colLetter: string;
  colIndex: number;
  header: string;
  secondaryHeader: string;
  displayLabel: string;
}

export interface SheetInspectionResult {
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTitle: string;
  tabs: Array<{ sheetId: number; title: string }>;
  headers: string[];
  secondaryHeaders: string[];
  columnOptions: SheetColumnOption[];
}

export interface SheetColumnOverrides {
  sheetTab?: string;
  idHeader?: string;
  lookupHeader?: string;
  transcriptHeader?: string;
  translationHeader?: string;
}

const DEFAULT_ID_HEADER = '贴文ID';
const DEFAULT_LOOKUP_HEADER = '贴文链接';
const DEFAULT_TRANSCRIPT_HEADER = '贴文音频文本';
const DEFAULT_TRANSLATION_HEADER = '贴文音频文本翻译';

export function findHeaderIndex(
  headers: readonly string[],
  preferred: string,
  aliases: readonly string[],
  defaultHeader?: string,
  secondaryHeaders: readonly string[] = [],
): number {
  const norm = (s: string): string => s.trim().toLowerCase();
  const trimmed = preferred.trim();
  if (trimmed) {
    // Explicit column specs (e.g. "A", "S", "T", "col:AA", "A · post_id") ALWAYS win
    // over header text matching so another column named "a" never hijacks Column A.
    const letterIndex = parseColumnSpec(trimmed);
    if (letterIndex !== null) {
      return letterIndex;
    }
    const target = norm(trimmed);
    for (let i = 0; i < headers.length; i += 1) {
      if (norm(headers[i] ?? '') === target) {
        return i;
      }
    }
    for (let i = 0; i < secondaryHeaders.length; i += 1) {
      if (norm(secondaryHeaders[i] ?? '') === target) {
        return i;
      }
    }
  }
  const targetNorm = norm(trimmed);
  const allowAliases =
    !targetNorm || (defaultHeader !== undefined && targetNorm === norm(defaultHeader));
  if (!allowAliases) {
    return -1;
  }
  for (const alias of aliases) {
    const na = norm(alias);
    for (let i = 0; i < headers.length; i += 1) {
      if (norm(headers[i] ?? '') === na) {
        return i;
      }
    }
    for (let i = 0; i < secondaryHeaders.length; i += 1) {
      if (norm(secondaryHeaders[i] ?? '') === na) {
        return i;
      }
    }
  }
  return -1;
}

export async function inspectRegistrationSheet(params: {
  host: PluginHostSdk;
  spreadsheetUrlOrId: string;
  sheetTab?: string;
}): Promise<SheetInspectionResult> {
  const cleanUrl = params.spreadsheetUrlOrId.trim();
  if (!cleanUrl) {
    throw new Error('GOOGLE_SHEET_URL_EMPTY: 请先填写登记表格链接');
  }
  const tab = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: cleanUrl,
    preferredTabName: params.sheetTab,
    priority: 'name-first',
  });
  const { headers, secondaryHeaders } = await readSheetHeaderRows(
    params.host,
    tab.spreadsheetId,
    tab.sheetTitle,
  );
  const colCount = Math.max(headers.length, secondaryHeaders.length);
  const columnOptions: SheetColumnOption[] = [];
  for (let i = 0; i < colCount; i += 1) {
    const colLetter = columnIndexToA1(i);
    const header = (headers[i] ?? '').trim();
    const secondaryHeader = (secondaryHeaders[i] ?? '').trim();
    const parts = [
      header,
      secondaryHeader && secondaryHeader !== header ? secondaryHeader : '',
    ].filter(Boolean);
    const labelText = parts.length > 0 ? parts.join(' / ') : `第 ${colLetter} 列`;
    columnOptions.push({
      colLetter,
      colIndex: i,
      header,
      secondaryHeader,
      displayLabel: `${colLetter} · ${labelText}`,
    });
  }
  return {
    spreadsheetId: tab.spreadsheetId,
    spreadsheetTitle: tab.spreadsheetTitle,
    sheetTitle: tab.sheetTitle,
    tabs: tab.tabs.map((s) => ({ sheetId: s.sheetId, title: s.title })),
    headers,
    secondaryHeaders,
    columnOptions,
  };
}

export async function loadTasksFromGoogleSheet(
  host: PluginHostSdk,
  settings: NotebookLmSettings,
): Promise<SheetLoadedTasks> {
  if (!settings.sheetUrl.trim()) {
    throw new Error('GOOGLE_SHEET_URL_EMPTY: 请先填写 Google Sheets 表格链接');
  }
  const tab = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: settings.sheetUrl,
    preferredTabName: settings.sheetTab,
    priority: 'name-first',
  });
  const { headers, secondaryHeaders } = await readSheetHeaderRows(
    host,
    tab.spreadsheetId,
    tab.sheetTitle,
  );
  if (headers.length === 0) {
    throw new Error('GOOGLE_SHEET_EMPTY: 表格没有可处理的数据行');
  }
  const dataStartRow = secondaryHeaders.length > 0 ? 3 : 2;

  const lookupColIndex = findHeaderIndex(
    headers,
    settings.lookupHeader,
    ['贴文链接', '视频链接', 'post_url', 'link', '链接', 'url'],
    DEFAULT_LOOKUP_HEADER,
    secondaryHeaders,
  );
  const mediaColIndex = findHeaderIndex(
    headers,
    '视频链接',
    ['媒体链接', 'video_url', 'media_url', '音频链接'],
    '视频链接',
    secondaryHeaders,
  );
  const transcriptColIndex = findHeaderIndex(
    headers,
    settings.transcriptHeader,
    ['贴文音频文本', '音频文本', 'audio_content', 'transcript'],
    DEFAULT_TRANSCRIPT_HEADER,
    secondaryHeaders,
  );
  const translationColIndex = findHeaderIndex(
    headers,
    settings.translationHeader,
    ['贴文音频文本翻译', '音频文本翻译', 'audio_content_zh', 'transcript_zh'],
    DEFAULT_TRANSLATION_HEADER,
    secondaryHeaders,
  );

  if (lookupColIndex < 0 && mediaColIndex < 0) {
    throw new Error(`SHEET_HEADER_MISSING: 未找到关联列「${settings.lookupHeader}」或「视频链接」`);
  }

  const neededCols = [lookupColIndex, mediaColIndex, transcriptColIndex].filter((c) => c >= 0);
  const formulaCols = [lookupColIndex, mediaColIndex].filter((c) => c >= 0);
  const sparse = await readSparseColumns({
    host,
    spreadsheetId: tab.spreadsheetId,
    sheetTitle: tab.sheetTitle,
    columns: neededCols,
    formulaColumns: formulaCols,
    startRow: dataStartRow,
    maxSheetRowCount: tab.rowCount,
    maxSheetColumnCount: tab.columnCount,
  });

  if (sparse.lastRow < dataStartRow) {
    throw new Error('GOOGLE_SHEET_EMPTY: 表格没有可处理的数据行');
  }

  const items: TranscriptTaskItemInput[] = [];
  for (let r = dataStartRow; r <= sparse.lastRow; r += 1) {
    const postUrl = lookupColIndex >= 0 ? sparse.getUrl(r, lookupColIndex).trim() : '';
    const videoUrl = mediaColIndex >= 0 ? sparse.getUrl(r, mediaColIndex).trim() : '';
    const existingTranscript =
      transcriptColIndex >= 0 ? sparse.getFormatted(r, transcriptColIndex).trim() : '';
    if ((!postUrl && !videoUrl) || existingTranscript) {
      continue;
    }
    items.push({
      id: `row_${r}`,
      rowNumber: r,
      postUrl,
      videoUrl: videoUrl || postUrl,
      authorName: '',
      fileName: '',
      notebookId: '',
    });
  }

  return {
    spreadsheetId: tab.spreadsheetId,
    sheetTitle: tab.sheetTitle,
    lookupColIndex,
    transcriptColIndex,
    translationColIndex,
    items,
  };
}

export async function writeTranscriptResultToSheet(params: {
  host: PluginHostSdk;
  settings: NotebookLmSettings;
  rowNumber?: number;
  postUrl: string;
  transcript: string;
  translation: string;
}): Promise<boolean> {
  if (!params.settings.sheetUrl.trim()) {
    return false;
  }
  const tab = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: params.settings.sheetUrl,
    preferredTabName: params.settings.sheetTab,
    priority: 'name-first',
  });
  const { headers, secondaryHeaders } = await readSheetHeaderRows(
    params.host,
    tab.spreadsheetId,
    tab.sheetTitle,
  );
  if (headers.length === 0) {
    return false;
  }
  const dataStartRow = secondaryHeaders.length > 0 ? 3 : 2;

  const lookupColIndex = findHeaderIndex(
    headers,
    params.settings.lookupHeader,
    ['贴文链接', 'post_url', 'link', '链接'],
    DEFAULT_LOOKUP_HEADER,
    secondaryHeaders,
  );
  const transcriptColIndex = findHeaderIndex(
    headers,
    params.settings.transcriptHeader,
    ['贴文音频文本', '音频文本', 'audio_content', 'transcript'],
    DEFAULT_TRANSCRIPT_HEADER,
    secondaryHeaders,
  );
  const translationColIndex = findHeaderIndex(
    headers,
    params.settings.translationHeader,
    ['贴文音频文本翻译', '音频文本翻译', 'audio_content_zh', 'transcript_zh'],
    DEFAULT_TRANSLATION_HEADER,
    secondaryHeaders,
  );

  let targetRowNumber = params.rowNumber;
  if (!targetRowNumber && lookupColIndex >= 0 && params.postUrl) {
    const sparse = await readSparseColumns({
      host: params.host,
      spreadsheetId: tab.spreadsheetId,
      sheetTitle: tab.sheetTitle,
      columns: [lookupColIndex],
      formulaColumns: [lookupColIndex],
      startRow: dataStartRow,
      maxSheetRowCount: tab.rowCount,
      maxSheetColumnCount: tab.columnCount,
    });
    const targetKey = extractPostLookupKey(params.postUrl);
    for (let r = dataStartRow; r <= sparse.lastRow; r += 1) {
      const cell = sparse.getUrl(r, lookupColIndex).trim();
      if (cell && extractPostLookupKey(cell) === targetKey) {
        targetRowNumber = r;
        break;
      }
    }
  }

  if (!targetRowNumber) {
    return false;
  }

  const updates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
  if (transcriptColIndex >= 0 && params.transcript) {
    updates.push({
      rowNumber: targetRowNumber,
      colIndex: transcriptColIndex,
      value: params.transcript,
    });
  }
  if (translationColIndex >= 0 && params.translation) {
    updates.push({
      rowNumber: targetRowNumber,
      colIndex: translationColIndex,
      value: params.translation,
    });
  }
  if (updates.length === 0) {
    return false;
  }

  await params.host.googleSheets.batchUpdateCells(tab.spreadsheetId, tab.sheetTitle, updates);
  return true;
}

function buildRegistrationReceipt(
  databaseUrl: string,
  spreadsheetId: string,
  sheetTitle: string,
  row: WorkspaceRowRecord,
): string {
  return buildRegistrationReceiptHash({ databaseUrl, spreadsheetId, sheetTitle, row });
}

export async function registerWorkspaceRowsToSheet(params: {
  host: PluginHostSdk;
  databaseUrl: string;
  settings: NotebookLmSettings;
  rows: readonly WorkspaceRowRecord[];
  overrides?: SheetColumnOverrides;
}): Promise<{
  spreadsheetId: string;
  sheetTitle: string;
  updatedCount: number;
  appendedCount: number;
  registeredKeysByRowId: Record<string, string>;
  resolvedColumns: {
    idCol: string | null;
    transcriptCol: string | null;
    translationCol: string | null;
  };
}> {
  const cleanUrl = params.databaseUrl.trim();
  if (!cleanUrl) {
    throw new Error('GOOGLE_SHEET_URL_EMPTY: 请先填写登记表格链接');
  }
  const completedRows = params.rows.filter((r) => r.transcript.trim().length > 0);
  if (completedRows.length === 0) {
    throw new Error('NO_TRANSCRIPT_TO_REGISTER: 当前没有已转录完成的记录可登记');
  }

  const effectiveTab = (params.overrides?.sheetTab ?? params.settings.sheetTab).trim();
  const effectiveIdHeader =
    (params.overrides?.idHeader ?? params.settings.idHeader).trim() || DEFAULT_ID_HEADER;
  const effectiveLookupHeader =
    (params.overrides?.lookupHeader ?? params.settings.lookupHeader).trim() ||
    DEFAULT_LOOKUP_HEADER;
  const effectiveTranscriptHeader =
    (params.overrides?.transcriptHeader ?? params.settings.transcriptHeader).trim() ||
    DEFAULT_TRANSCRIPT_HEADER;
  const effectiveTranslationHeader =
    (params.overrides?.translationHeader ?? params.settings.translationHeader).trim() ||
    DEFAULT_TRANSLATION_HEADER;

  const tab = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: cleanUrl,
    preferredTabName: effectiveTab,
    priority: 'name-first',
  });
  const spreadsheetId = tab.spreadsheetId;
  const sheetTitle = tab.sheetTitle;

  const headerInfo = await readSheetHeaderRows(params.host, spreadsheetId, sheetTitle);
  let headers = headerInfo.headers;
  const secondaryHeaders = headerInfo.secondaryHeaders;
  let sheetWasEmpty = false;
  if (headers.length === 0) {
    headers = [
      effectiveIdHeader,
      effectiveLookupHeader,
      effectiveTranscriptHeader,
      effectiveTranslationHeader,
    ];
    await params.host.googleSheets.appendRows(spreadsheetId, sheetTitle, [headers]);
    sheetWasEmpty = true;
  }

  const idColIndex = findHeaderIndex(
    headers,
    effectiveIdHeader,
    ['post_id', 'postId', 'ID', 'ID（可留空）'],
    DEFAULT_ID_HEADER,
    secondaryHeaders,
  );
  const urlColIndex = findHeaderIndex(
    headers,
    effectiveLookupHeader,
    ['贴文链接', '视频链接', 'post_url', 'link', 'url', '链接'],
    DEFAULT_LOOKUP_HEADER,
    secondaryHeaders,
  );
  const transcriptColIndex = findHeaderIndex(
    headers,
    effectiveTranscriptHeader,
    ['贴文音频文本', '原文转录', '音频文本', 'audio_content', 'transcript'],
    DEFAULT_TRANSCRIPT_HEADER,
    secondaryHeaders,
  );
  const translationColIndex = findHeaderIndex(
    headers,
    effectiveTranslationHeader,
    ['贴文音频文本翻译', '中文翻译', '音频文本翻译', 'audio_content_zh', 'transcript_zh'],
    DEFAULT_TRANSLATION_HEADER,
    secondaryHeaders,
  );

  const hasCustomIdHeader = effectiveIdHeader.toLowerCase() !== DEFAULT_ID_HEADER.toLowerCase();
  if (hasCustomIdHeader && idColIndex < 0) {
    throw new Error(
      `SHEET_HEADER_MISSING: 登记表格「${sheetTitle}」未找到指定的 ID 索引列「${effectiveIdHeader}」（当前表头：${headers.join(' / ')}）`,
    );
  }
  const hasCustomTranscriptHeader =
    effectiveTranscriptHeader.toLowerCase() !== DEFAULT_TRANSCRIPT_HEADER.toLowerCase();
  if (hasCustomTranscriptHeader && transcriptColIndex < 0) {
    throw new Error(
      `SHEET_HEADER_MISSING: 登记表格「${sheetTitle}」未找到指定的原文回填列「${effectiveTranscriptHeader}」（当前表头：${headers.join(' / ')}）`,
    );
  }
  const hasCustomTranslationHeader =
    effectiveTranslationHeader.toLowerCase() !== DEFAULT_TRANSLATION_HEADER.toLowerCase();
  if (hasCustomTranslationHeader && translationColIndex < 0) {
    throw new Error(
      `SHEET_HEADER_MISSING: 登记表格「${sheetTitle}」未找到指定的中文翻译回填列「${effectiveTranslationHeader}」（当前表头：${headers.join(' / ')}）`,
    );
  }

  if (transcriptColIndex < 0 && translationColIndex < 0) {
    throw new Error(
      `SHEET_HEADER_MISSING: 登记表格「${sheetTitle}」未找到音频文本列或翻译列（预期：${effectiveTranscriptHeader} / ${effectiveTranslationHeader}）`,
    );
  }

  const dataStartRow = secondaryHeaders.length > 0 ? 3 : 2;
  const rowNumberByExactId = new Map<string, number>();
  const rowNumberByLookupKey = new Map<string, number>();
  let lastPopulatedRow = sheetWasEmpty ? 1 : dataStartRow - 1;

  if (!sheetWasEmpty) {
    const needsIdLookup =
      idColIndex >= 0 && completedRows.some((r) => r.displayId.trim().length > 0);
    const needsUrlLookup =
      urlColIndex >= 0 &&
      completedRows.some((r) => r.displayId.trim().length === 0 && r.url.trim().length > 0);
    const lookupCols = [needsIdLookup ? idColIndex : -1, needsUrlLookup ? urlColIndex : -1].filter(
      (c) => c >= 0,
    );
    if (lookupCols.length > 0) {
      const sparse = await readSparseColumns({
        host: params.host,
        spreadsheetId,
        sheetTitle,
        columns: lookupCols,
        formulaColumns: needsUrlLookup ? [urlColIndex] : [],
        startRow: dataStartRow,
        maxSheetRowCount: tab.rowCount,
        maxSheetColumnCount: tab.columnCount,
      });
      if (sparse.lastRow > lastPopulatedRow) {
        lastPopulatedRow = sparse.lastRow;
      }
      for (let r = dataStartRow; r <= sparse.lastRow; r += 1) {
        if (needsIdLookup) {
          const exactId = sparse.getFormatted(r, idColIndex).trim();
          if (exactId && !rowNumberByExactId.has(exactId)) {
            rowNumberByExactId.set(exactId, r);
          }
        }
        if (needsUrlLookup) {
          const cellUrl = sparse.getUrl(r, urlColIndex).trim();
          const key = cellUrl ? extractPostLookupKey(cellUrl) : '';
          if (key && !rowNumberByLookupKey.has(key)) {
            rowNumberByLookupKey.set(key, r);
          }
        }
      }
    }
  }

  const updates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
  const toAppend: string[][] = [];
  const registeredKeysByRowId: Record<string, string> = {};
  let updatedCount = 0;

  for (const row of completedRows) {
    const exactDisplayId = row.displayId.trim();
    const lookupKey = row.url.trim() ? extractPostLookupKey(row.url) : '';
    const matchedRowNum = exactDisplayId
      ? rowNumberByExactId.get(exactDisplayId)
      : lookupKey
        ? rowNumberByLookupKey.get(lookupKey)
        : undefined;

    if (matchedRowNum !== undefined) {
      if (transcriptColIndex >= 0 && row.transcript.trim()) {
        updates.push({
          rowNumber: matchedRowNum,
          colIndex: transcriptColIndex,
          value: row.transcript,
        });
      }
      if (translationColIndex >= 0 && row.translation.trim()) {
        updates.push({
          rowNumber: matchedRowNum,
          colIndex: translationColIndex,
          value: row.translation,
        });
      }
      updatedCount += 1;
    } else {
      const width = Math.max(
        headers.length,
        idColIndex + 1,
        urlColIndex + 1,
        transcriptColIndex + 1,
        translationColIndex + 1,
      );
      const newCells = Array.from({ length: width }, () => '');
      if (idColIndex >= 0 && exactDisplayId) newCells[idColIndex] = exactDisplayId;
      if (urlColIndex >= 0 && row.url) newCells[urlColIndex] = row.url;
      if (transcriptColIndex >= 0) newCells[transcriptColIndex] = row.transcript;
      if (translationColIndex >= 0 && row.translation) {
        newCells[translationColIndex] = row.translation;
      }
      toAppend.push(newCells);
    }

    registeredKeysByRowId[row.rowId] = buildRegistrationReceipt(
      cleanUrl,
      spreadsheetId,
      sheetTitle,
      row,
    );
  }

  for (const updateBatch of chunkSheetRecords(updates, 200, 1_500_000)) {
    await params.host.googleSheets.batchUpdateCells(spreadsheetId, sheetTitle, updateBatch);
  }
  if (toAppend.length > 0) {
    const appendStartRow = computeSafeAppendAnchorRow(lastPopulatedRow, tab.rowCount);
    const appendOpts = appendStartRow > 1 ? { startRow: appendStartRow } : undefined;
    for (const appendBatch of chunkSheetRecords(toAppend, 200, 1_500_000)) {
      await params.host.googleSheets.appendRows(spreadsheetId, sheetTitle, appendBatch, appendOpts);
    }
  }

  return {
    spreadsheetId,
    sheetTitle,
    updatedCount,
    appendedCount: toAppend.length,
    registeredKeysByRowId,
    resolvedColumns: {
      idCol: idColIndex >= 0 ? columnIndexToA1(idColIndex) : null,
      transcriptCol: transcriptColIndex >= 0 ? columnIndexToA1(transcriptColIndex) : null,
      translationCol: translationColIndex >= 0 ? columnIndexToA1(translationColIndex) : null,
    },
  };
}
