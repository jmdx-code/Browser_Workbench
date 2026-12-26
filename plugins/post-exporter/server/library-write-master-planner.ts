import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  coalesceColumnSpans,
  columnIndexToA1,
  extractUrlFromSheetCell,
  parseSpreadsheetGid,
  quoteSheetTitle,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import { DIRECTORY_COLUMN_KEYWORDS, matchHeaderColumnIndex } from './sheet-matcher.js';
import { normalizeHeaderSignature, type MasterRowBaseline } from './library-write-schema.js';

function normalizeUrlStrictForMaster(raw: string): string {
  return raw.trim().replace(/\/+$/, '').toLowerCase();
}

function parseMasterColumns(
  headers: readonly string[],
  directory: LibraryDirectoryRecord,
): {
  readonly pageUrlCol: number;
  readonly subLinkCol: number;
  readonly lastDateCol: number;
  readonly postCountCol: number;
} {
  return {
    pageUrlCol: matchHeaderColumnIndex(
      headers,
      directory.columnMapping.targetUrlHeader,
      DIRECTORY_COLUMN_KEYWORDS.targetUrlHeader,
    ),
    subLinkCol: matchHeaderColumnIndex(
      headers,
      directory.columnMapping.subSheetLinkHeader,
      DIRECTORY_COLUMN_KEYWORDS.subSheetLinkHeader,
    ),
    lastDateCol: matchHeaderColumnIndex(headers, directory.columnMapping.lastExportDateHeader, [
      '最后导出贴文日期',
      '最后导出日期',
      '最后更新日期',
      'last_export_date',
    ]),
    postCountCol: matchHeaderColumnIndex(headers, directory.columnMapping.postCountHeader, [
      '贴文数量',
      '库存贴文',
      '贴文数',
      'post_count',
    ]),
  };
}

/**
 * Reads master sheet row 1–2 headers AND target row N formatted values in ONE single `batchGet`,
 * then reads row N formulas in ONE `FORMULA` `batchGet` (2 value GETs instead of 3, saving 1 GET
 * on every master baseline capture and pre-write verification while keeping 100% identical checks).
 */
async function readMasterHeadersAndRow(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly rowNumber: number;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly directory: LibraryDirectoryRecord;
}): Promise<{
  readonly headers: readonly string[];
  readonly cols: ReturnType<typeof parseMasterColumns>;
  readonly getFormatted: (colIndex: number) => string;
  readonly getFormula: (colIndex: number) => string;
  readonly getUrl: (colIndex: number) => string;
}> {
  const { host, spreadsheetId, sheetTitle, rowNumber, rowCount, columnCount, directory } = params;
  if (host.googleSheets.readRanges) {
    const tab = quoteSheetTitle(sheetTitle);
    const fmtRanges = await host.googleSheets.readRanges(
      spreadsheetId,
      [`${tab}!1:2`, `${tab}!${rowNumber}:${rowNumber}`],
      { renderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' },
    );
    const headerRows = fmtRanges[0] ?? [];
    const row1 = (headerRows[0] ?? []).map((v) => String(v ?? '').trim());
    const row2 = (headerRows[1] ?? []).map((v) => String(v ?? '').trim());
    const headers = row1.map((h1, i) => h1 || (row2[i] ?? ''));
    const targetFmtRow = (fmtRanges[1]?.[0] ?? []).map((v) => String(v ?? ''));
    const cols = parseMasterColumns(headers, directory);
    const checkCols = [
      cols.pageUrlCol,
      cols.subLinkCol,
      cols.lastDateCol,
      cols.postCountCol,
    ].filter((c) => c >= 0 && c < columnCount);
    const formulaByCol = new Map<number, string>();
    if (checkCols.length > 0 && rowNumber <= rowCount) {
      const spans = coalesceColumnSpans(checkCols);
      const a1Spans = spans.map(
        (s) =>
          `${tab}!${columnIndexToA1(s.startCol)}${rowNumber}:${columnIndexToA1(s.endCol)}${rowNumber}`,
      );
      const formRanges = await host.googleSheets.readRanges(spreadsheetId, a1Spans, {
        renderOption: 'FORMULA',
        majorDimension: 'ROWS',
      });
      for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i];
        const rowVals = formRanges[i]?.[0] ?? [];
        if (!span) continue;
        for (let c = span.startCol; c <= span.endCol; c += 1) {
          formulaByCol.set(c, String(rowVals[c - span.startCol] ?? ''));
        }
      }
    }
    const getFormatted = (colIndex: number) => targetFmtRow[colIndex] ?? '';
    const getFormula = (colIndex: number) => formulaByCol.get(colIndex) ?? '';
    const getUrl = (colIndex: number) =>
      extractUrlFromSheetCell(getFormatted(colIndex), getFormula(colIndex));
    return { headers, cols, getFormatted, getFormula, getUrl };
  }

  const headerProbe = await readSheetHeaderRows(host, spreadsheetId, sheetTitle);
  const headers = headerProbe.headers;
  const cols = parseMasterColumns(headers, directory);
  const readCols = [cols.pageUrlCol, cols.subLinkCol, cols.lastDateCol, cols.postCountCol].filter(
    (c) => c >= 0,
  );
  const sparse = await readSparseColumns({
    host,
    spreadsheetId,
    sheetTitle,
    columns: readCols,
    formulaColumns: readCols,
    startRow: rowNumber,
    endRow: rowNumber,
    maxSheetRowCount: rowCount,
    maxSheetColumnCount: columnCount,
  });
  return {
    headers,
    cols,
    getFormatted: (colIndex) => sparse.getFormatted(rowNumber, colIndex),
    getFormula: (colIndex) => sparse.getFormula(rowNumber, colIndex),
    getUrl: (colIndex) => sparse.getUrl(rowNumber, colIndex),
  };
}

/**
 * Captures the exact live master-row identity, column indices, and baseline cell values/formulas
 * using a merged header+row batchGet so master writeback can NEVER touch another page's row.
 */
export async function captureMasterRowBaseline(params: {
  readonly host: PluginHostSdk;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
}): Promise<{
  readonly baseline: MasterRowBaseline;
  readonly masterTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
}> {
  const { host, directory, page, masterSheetGid, subSheetGid } = params;
  const resolvedMaster = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: directory.spreadsheetId,
    gid: masterSheetGid,
    priority: 'gid-first',
    strictGid: true,
  });
  if (
    resolvedMaster.spreadsheetId !== directory.spreadsheetId ||
    resolvedMaster.sheetId !== masterSheetGid
  ) {
    throw Error(`MASTER_GID_MISMATCH: 测试母表 gid=${masterSheetGid} 核对失败`);
  }

  const masterRead = await readMasterHeadersAndRow({
    host,
    spreadsheetId: resolvedMaster.spreadsheetId,
    sheetTitle: resolvedMaster.sheetTitle,
    rowNumber: page.sheetRowNumber,
    rowCount: resolvedMaster.rowCount,
    columnCount: resolvedMaster.columnCount,
    directory,
  });
  const { headers, cols } = masterRead;

  const livePageUrl = cols.pageUrlCol >= 0 ? masterRead.getUrl(cols.pageUrlCol) : '';
  const liveSubLink = cols.subLinkCol >= 0 ? masterRead.getUrl(cols.subLinkCol) : '';
  const liveSubId = liveSubLink ? host.googleSheets.parseSpreadsheetId(liveSubLink) : '';
  const liveSubGid = liveSubLink ? parseSpreadsheetGid(liveSubLink) : null;

  if (
    page.pageUrl.trim() &&
    cols.pageUrlCol >= 0 &&
    normalizeUrlStrictForMaster(livePageUrl) !== normalizeUrlStrictForMaster(page.pageUrl)
  ) {
    throw Error(
      `MASTER_ROW_CHANGED: 母表第 ${page.sheetRowNumber} 行专页链接已变化，请先重新同步目录定位`,
    );
  }
  if (cols.subLinkCol >= 0 && liveSubId !== page.subSheetSpreadsheetId) {
    throw Error(
      `MASTER_ROW_CHANGED: 母表第 ${page.sheetRowNumber} 行子表链接已变化，请先重新同步目录定位`,
    );
  }
  if (cols.subLinkCol >= 0 && liveSubGid !== null && liveSubGid !== subSheetGid) {
    throw Error(
      `MASTER_ROW_CHANGED: 母表第 ${page.sheetRowNumber} 行子表 gid 已变化（预期 ${subSheetGid}，当前 ${liveSubGid}）`,
    );
  }

  const baseline: MasterRowBaseline = {
    masterRowNumber: page.sheetRowNumber,
    pageUrl: page.pageUrl,
    subSpreadsheetId: page.subSheetSpreadsheetId,
    subSheetGid,
    headerSignature: normalizeHeaderSignature(headers),
    pageUrlCol: cols.pageUrlCol,
    subLinkCol: cols.subLinkCol,
    lastExportDateCol: cols.lastDateCol,
    lastExportDateHeader: cols.lastDateCol >= 0 ? (headers[cols.lastDateCol] ?? '') : '',
    lastExportDateBaseline: cols.lastDateCol >= 0 ? masterRead.getFormatted(cols.lastDateCol) : '',
    lastExportDateFormula: cols.lastDateCol >= 0 ? masterRead.getFormula(cols.lastDateCol) : '',
    postCountCol: cols.postCountCol,
    postCountHeader: cols.postCountCol >= 0 ? (headers[cols.postCountCol] ?? '') : '',
    postCountBaseline: cols.postCountCol >= 0 ? masterRead.getFormatted(cols.postCountCol) : '',
    postCountFormula: cols.postCountCol >= 0 ? masterRead.getFormula(cols.postCountCol) : '',
  };

  return {
    baseline,
    masterTitle: resolvedMaster.sheetTitle,
    rowCount: resolvedMaster.rowCount,
    columnCount: resolvedMaster.columnCount,
  };
}

export type MasterLiveVerifyDecision =
  | {
      readonly decision: 'already_applied';
      readonly masterTitle: string;
      readonly rowCount: number;
      readonly columnCount: number;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }
  | {
      readonly decision: 'ready_to_write';
      readonly masterTitle: string;
      readonly rowCount: number;
      readonly columnCount: number;
      readonly updates: ReadonlyArray<{
        readonly rowNumber: number;
        readonly colIndex: number;
        readonly value: string;
      }>;
    }
  | {
      readonly decision: 'conflict';
      readonly reason: string;
    };

/**
 * Re-verifies the live master row right before writing or during read-only reconciliation:
 * verifies strict gid, row 1 headers, target column stability, row pageUrl + subSheetId + subSheetGid,
 * formula protection, and baseline vs already-applied values.
 */
export async function verifyLiveMasterRowForWrite(params: {
  readonly host: PluginHostSdk;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly baseline: MasterRowBaseline;
  readonly expectedDateValue: string;
  readonly expectedCountValue: string;
  readonly skipExportDateUpdate?: boolean;
}): Promise<MasterLiveVerifyDecision> {
  const {
    host,
    directory,
    page,
    masterSheetGid,
    baseline,
    expectedDateValue,
    expectedCountValue,
    skipExportDateUpdate = false,
  } = params;

  const resolvedMaster = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: directory.spreadsheetId,
    gid: masterSheetGid,
    priority: 'gid-first',
    strictGid: true,
  });
  if (
    resolvedMaster.spreadsheetId !== directory.spreadsheetId ||
    resolvedMaster.sheetId !== masterSheetGid
  ) {
    return {
      decision: 'conflict',
      reason: `测试母表 gid=${masterSheetGid} 核对失败（可能页签已删除或被同名替换）`,
    };
  }

  const rowNum = baseline.masterRowNumber;
  const masterRead = await readMasterHeadersAndRow({
    host,
    spreadsheetId: resolvedMaster.spreadsheetId,
    sheetTitle: resolvedMaster.sheetTitle,
    rowNumber: rowNum,
    rowCount: resolvedMaster.rowCount,
    columnCount: resolvedMaster.columnCount,
    directory,
  });
  const { headers, cols } = masterRead;
  const liveHeaderSig = normalizeHeaderSignature(headers);

  if (
    liveHeaderSig !== baseline.headerSignature ||
    cols.lastDateCol !== baseline.lastExportDateCol ||
    cols.postCountCol !== baseline.postCountCol ||
    cols.pageUrlCol !== baseline.pageUrlCol ||
    cols.subLinkCol !== baseline.subLinkCol
  ) {
    return {
      decision: 'conflict',
      reason: '母表表头或目标列位置已发生变化，已中止母表写回，请重新同步目录定位',
    };
  }

  if (cols.pageUrlCol >= 0 && baseline.pageUrl.trim()) {
    const livePageUrl = masterRead.getUrl(cols.pageUrlCol);
    if (
      normalizeUrlStrictForMaster(livePageUrl) !== normalizeUrlStrictForMaster(baseline.pageUrl)
    ) {
      return {
        decision: 'conflict',
        reason: `母表第 ${rowNum} 行专页链接已变化（检测到插行或行移动，原「${page.pageName || baseline.pageUrl}」不匹配），已中止母表写回，未改动其他专页`,
      };
    }
  }
  if (cols.subLinkCol >= 0) {
    const liveSubLink = masterRead.getUrl(cols.subLinkCol);
    const liveSubId = liveSubLink ? host.googleSheets.parseSpreadsheetId(liveSubLink) : '';
    const liveSubGid = liveSubLink ? parseSpreadsheetGid(liveSubLink) : null;
    if (liveSubId !== baseline.subSpreadsheetId) {
      return {
        decision: 'conflict',
        reason: `母表第 ${rowNum} 行关联子表已变化（检测到插行或改绑），已中止母表写回，未改动其他专页`,
      };
    }
    if (liveSubGid !== null && liveSubGid !== baseline.subSheetGid) {
      return {
        decision: 'conflict',
        reason: `母表第 ${rowNum} 行子表 gid 已变化（预期 ${baseline.subSheetGid}，实际 ${liveSubGid}），已中止母表写回`,
      };
    }
  }

  const updates: Array<{
    readonly rowNumber: number;
    readonly colIndex: number;
    readonly value: string;
  }> = [];
  const cellChecks: Array<{
    readonly label: string;
    readonly colIndex: number;
    readonly baselineFormatted: string;
    readonly baselineFormula: string;
    readonly expectedValue: string;
  }> = [];

  if (!skipExportDateUpdate && cols.lastDateCol >= 0) {
    updates.push({ rowNumber: rowNum, colIndex: cols.lastDateCol, value: expectedDateValue });
    cellChecks.push({
      label: baseline.lastExportDateHeader || '最后导出贴文日期',
      colIndex: cols.lastDateCol,
      baselineFormatted: baseline.lastExportDateBaseline,
      baselineFormula: baseline.lastExportDateFormula,
      expectedValue: expectedDateValue,
    });
  }
  if (cols.postCountCol >= 0) {
    updates.push({ rowNumber: rowNum, colIndex: cols.postCountCol, value: expectedCountValue });
    cellChecks.push({
      label: baseline.postCountHeader || '贴文数量',
      colIndex: cols.postCountCol,
      baselineFormatted: baseline.postCountBaseline,
      baselineFormula: baseline.postCountFormula,
      expectedValue: expectedCountValue,
    });
  }

  if (updates.length === 0) {
    return {
      decision: 'already_applied',
      masterTitle: resolvedMaster.sheetTitle,
      rowCount: resolvedMaster.rowCount,
      columnCount: resolvedMaster.columnCount,
      updates: [],
    };
  }

  for (const check of cellChecks) {
    const liveFormula = masterRead.getFormula(check.colIndex);
    if (liveFormula.trim().startsWith('=')) {
      return {
        decision: 'conflict',
        reason: `母表第 ${rowNum} 行「${check.label}」包含公式，已中止母表覆盖`,
      };
    }
  }

  const alreadyMatchesExpected = cellChecks.every(
    (c) => masterRead.getFormatted(c.colIndex).trim() === c.expectedValue.trim(),
  );
  if (alreadyMatchesExpected) {
    return {
      decision: 'already_applied',
      masterTitle: resolvedMaster.sheetTitle,
      rowCount: resolvedMaster.rowCount,
      columnCount: resolvedMaster.columnCount,
      updates,
    };
  }

  for (const check of cellChecks) {
    const liveFmt = masterRead.getFormatted(check.colIndex);
    const liveForm = masterRead.getFormula(check.colIndex);
    if (liveFmt !== check.baselineFormatted || liveForm !== check.baselineFormula) {
      return {
        decision: 'conflict',
        reason: `母表第 ${rowNum} 行「${check.label}」原值已变更（预期「${check.baselineFormatted}」，当前「${liveFmt}」），保留原值并标记冲突`,
      };
    }
  }

  return {
    decision: 'ready_to_write',
    masterTitle: resolvedMaster.sheetTitle,
    rowCount: resolvedMaster.rowCount,
    columnCount: resolvedMaster.columnCount,
    updates,
  };
}
