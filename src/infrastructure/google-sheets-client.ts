import { failError } from '../domain/workspace.js';
import {
  assertSheetsHttpCanSendNow,
  awaitSheetsHttpBeforeAttempt,
  classifySheetsUrlOperation,
  emitSheetsHttpAttempt,
  hasActiveSheetsBeforeAttempt,
} from '../shared/google-sheets-telemetry.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetValuesDualRead,
} from '../application/google-sheets-ports.js';
import {
  columnIndexToA1,
  normalizeHeaderKey,
  sanitizeSheetCellValue,
  type SpreadsheetMeta,
} from '../shared/google-sheets.js';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('ABORTED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('ABORTED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
const quoteSheetName = (name: string) => `'${name.replace(/'/g, "''")}'`;
function normalizeGridRows(raw: unknown): string[][] {
  if (!Array.isArray(raw)) return [];
  return raw.map((row) =>
    Array.isArray(row)
      ? row.map((cell) => (cell === null || cell === undefined ? '' : String(cell)))
      : [],
  );
}
function chunkByCountAndBytes<T>(
  items: readonly T[],
  maxCount: number,
  maxBytes: number,
  estimateBytes: (item: T) => number,
): T[][] {
  const safeCount = Math.max(1, Math.floor(maxCount));
  const safeBytes = Math.max(1024, Math.floor(maxBytes));
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const item of items) {
    const itemBytes = Math.max(1, estimateBytes(item));
    if (
      current.length > 0 &&
      (current.length >= safeCount || currentBytes + itemBytes > safeBytes)
    ) {
      chunks.push(current);
      current = [item];
      currentBytes = itemBytes;
    } else {
      current.push(item);
      currentBytes += itemBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
export class GoogleSheetsRestClient implements GoogleSheetsApiPort {
  constructor(
    private readonly oauth: GoogleOAuthPort,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
    attempt = 0,
    refreshedAuth = false,
    options?: {
      idempotent?: boolean | undefined;
      singleAttempt?: boolean | undefined;
      timeoutMs?: number | undefined;
    },
  ): Promise<T> {
    const httpMethod = (init.method ?? 'GET').toUpperCase();
    const attemptKind: 'read' | 'write' = httpMethod === 'GET' ? 'read' : 'write';
    const operation = classifySheetsUrlOperation(url, httpMethod);
    const isRetryAttempt = attempt > 0 || refreshedAuth;
    const beforeCtx = {
      kind: attemptKind,
      operation,
      isRetry: isRetryAttempt,
      signal: init.signal ?? null,
    };
    await awaitSheetsHttpBeforeAttempt(beforeCtx);
    assertSheetsHttpCanSendNow(beforeCtx);
    const token = await this.oauth.getValidAccessToken();
    // Final synchronous guard AFTER token wait and IMMEDIATELY BEFORE calling fetchImpl (zero await gap).
    const activeSignal = assertSheetsHttpCanSendNow(beforeCtx);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (init.body && !headers.has('content-type'))
      headers.set('content-type', 'application/json; charset=utf-8');
    const timeoutMs = options?.timeoutMs ?? 45_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = activeSignal ? AbortSignal.any([activeSignal, timeoutSignal]) : timeoutSignal;
    const singleAttempt = options?.singleAttempt === true;
    const idempotent = singleAttempt ? false : (options?.idempotent ?? httpMethod === 'GET');
    const retryAfter = async (baseMs: number, jitterMs: number) => {
      await sleepAbortable(
        Math.min(15_000, baseMs + Math.floor(Math.random() * jitterMs)),
        init.signal,
      );
      return this.requestJson<T>(url, init, attempt + 1, refreshedAuth, options);
    };
    const attemptStartMs = Date.now();
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, { ...init, headers, signal });
    } catch (netErr) {
      emitSheetsHttpAttempt({
        kind: attemptKind,
        operation,
        status: null,
        ok: false,
        isRetry: isRetryAttempt,
        durationMs: Date.now() - attemptStartMs,
      });
      if (!singleAttempt && idempotent && attempt < 3 && !init.signal?.aborted)
        return retryAfter(800 * 2 ** attempt, 250);
      throw netErr;
    }
    const retryHeaderRaw =
      resp.status === 429 ? (resp.headers.get('retry-after')?.trim() ?? '') : '';
    const retryAfterSec =
      resp.status === 429 && /^\d+$/.test(retryHeaderRaw) ? Number(retryHeaderRaw) : null;
    const retryWaitMs =
      resp.status === 429
        ? retryAfterSec !== null
          ? Math.min(60_000, retryAfterSec * 1000)
          : Math.min(15_000, 1000 * 2 ** attempt)
        : undefined;
    emitSheetsHttpAttempt({
      kind: attemptKind,
      operation,
      status: resp.status,
      ok: resp.ok,
      isRetry: isRetryAttempt,
      ...(resp.status === 429 ? { retryAfterSec, retryWaitMs } : {}),
      durationMs: Date.now() - attemptStartMs,
    });
    if (
      !singleAttempt &&
      resp.status === 401 &&
      !refreshedAuth &&
      this.oauth.invalidateAccessToken
    ) {
      await resp.body?.cancel().catch(() => {});
      await this.oauth.invalidateAccessToken(token);
      return this.requestJson<T>(url, init, attempt, true, options);
    }
    if (
      !singleAttempt &&
      (resp.status === 429 || (resp.status >= 500 && idempotent)) &&
      attempt < 4 &&
      !init.signal?.aborted
    ) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 429 && hasActiveSheetsBeforeAttempt()) {
        return this.requestJson<T>(url, init, attempt + 1, refreshedAuth, options);
      }
      const retryRaw = resp.headers.get('retry-after')?.trim() ?? '';
      return retryAfter(
        /^\d+$/.test(retryRaw) ? Number(retryRaw) * 1000 : 1000 * 2 ** attempt,
        350,
      );
    }
    let rawText: string;
    try {
      rawText = await resp.text();
    } catch (bodyErr) {
      if (!singleAttempt && idempotent && attempt < 3 && !init.signal?.aborted)
        return retryAfter(800 * 2 ** attempt, 250);
      throw bodyErr;
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {}
    if (!resp.ok) {
      const errObj =
        parsed.error && typeof parsed.error === 'object'
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const errMsg =
        typeof errObj?.message === 'string'
          ? errObj.message
          : rawText.slice(0, 200) || `HTTP ${resp.status}`;
      if (resp.status === 401)
        failError(
          'GOOGLE_SHEETS_UNAUTHORIZED',
          `Google 授权已失效或未通过认证 (401)：${errMsg}`,
          401,
        );
      if (resp.status === 429) {
        const retryRaw = resp.headers.get('retry-after')?.trim() ?? '';
        const retryHint = /^\d+$/.test(retryRaw) ? ` (retry-after=${retryRaw}s)` : '';
        failError(
          'GOOGLE_SHEETS_RATE_LIMITED',
          `Google Sheets 接口限流 (429)${retryHint}：${errMsg}`,
          429,
        );
      }
      if (resp.status === 403)
        failError(
          'GOOGLE_SHEETS_FORBIDDEN',
          `无权访问该 Google 表格（请确认已用当前授权 Gmail 拥有编辑权限）：${errMsg}`,
          403,
        );
      if (resp.status === 404)
        failError('GOOGLE_SHEETS_NOT_FOUND', `找不到该 Google 表格或工作表标签：${errMsg}`, 404);
      failError(
        'GOOGLE_SHEETS_API_ERROR',
        `Google Sheets 接口错误 (${resp.status})：${errMsg}`,
        resp.status >= 400 && resp.status < 500 ? resp.status : 502,
      );
    }
    return parsed as T;
  }
  private async readValuesRange(
    spreadsheetId: string,
    range: string,
    renderOption: 'FORMULA' | 'FORMATTED_VALUE',
    timeoutMs?: number,
  ): Promise<string[][]> {
    const res = await this.requestJson<{ values?: unknown }>(
      `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=${renderOption}`,
      {},
      0,
      false,
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
    return normalizeGridRows(res.values);
  }
  getSpreadsheetMeta = async (spreadsheetId: string): Promise<SpreadsheetMeta> => {
    const fields =
      'spreadsheetId,spreadsheetUrl,properties(title,timeZone),sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))';
    const data = await this.requestJson<{
      spreadsheetId?: string;
      spreadsheetUrl?: string;
      properties?: { title?: string; timeZone?: string };
      sheets?: Array<{
        properties?: {
          sheetId?: number;
          title?: string;
          gridProperties?: { rowCount?: number; columnCount?: number };
        };
      }>;
    }>(
      `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}?fields=${encodeURIComponent(fields)}`,
    );
    const tabs = (data.sheets ?? [])
      .map((s) => s.properties)
      .filter((p): p is NonNullable<typeof p> => Boolean(p && typeof p.title === 'string'))
      .map((p) => ({
        sheetId: Number(p.sheetId ?? 0),
        title: p.title ?? '',
        rowCount: Number(p.gridProperties?.rowCount ?? 0),
        columnCount: Number(p.gridProperties?.columnCount ?? 0),
      }));
    const timeZone =
      typeof data.properties?.timeZone === 'string' && data.properties.timeZone.trim()
        ? data.properties.timeZone.trim()
        : undefined;
    return {
      spreadsheetId: data.spreadsheetId ?? spreadsheetId,
      title: data.properties?.title ?? spreadsheetId,
      url:
        data.spreadsheetUrl ??
        `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`,
      ...(timeZone ? { timeZone } : {}),
      tabs,
    };
  };
  readSheetValues = async (
    spreadsheetId: string,
    sheetName: string,
  ): Promise<SheetValuesDualRead> => {
    const range = `${quoteSheetName(sheetName)}!A:ZZ`;
    const [formulaRows, formattedRows] = await Promise.all([
      this.readValuesRange(spreadsheetId, range, 'FORMULA', 90_000),
      this.readValuesRange(spreadsheetId, range, 'FORMATTED_VALUE', 90_000),
    ]);
    return { formulaRows, formattedRows };
  };
  readHeaderRow = async (spreadsheetId: string, sheetName: string): Promise<string[]> => {
    return (
      (
        await this.readValuesRange(
          spreadsheetId,
          `${quoteSheetName(sheetName)}!1:1`,
          'FORMATTED_VALUE',
        )
      )[0] ?? []
    );
  };
  readColumnValues = async (
    spreadsheetId: string,
    sheetName: string,
    colIndex: number,
  ): Promise<string[]> => {
    if (colIndex < 0) return [];
    const col = columnIndexToA1(colIndex);
    return (
      await this.readValuesRange(
        spreadsheetId,
        `${quoteSheetName(sheetName)}!${col}:${col}`,
        'FORMATTED_VALUE',
      )
    ).map((r) => (r[0] ?? '').trim());
  };
  readRanges = async (
    spreadsheetId: string,
    ranges: readonly string[],
    options?: {
      readonly renderOption?: 'FORMATTED_VALUE' | 'FORMULA' | 'UNFORMATTED_VALUE';
      readonly majorDimension?: 'ROWS' | 'COLUMNS';
    },
  ): Promise<string[][][]> => {
    if (ranges.length === 0) return [];
    const renderOption = options?.renderOption ?? 'FORMATTED_VALUE';
    const majorDimension = options?.majorDimension ?? 'ROWS';
    const batches = chunkByCountAndBytes(
      ranges,
      40,
      1_800,
      (range) => 8 + encodeURIComponent(range).length,
    );
    const out: string[][][] = [];
    for (const batch of batches) {
      const qs = [
        ...batch.map((r) => `ranges=${encodeURIComponent(r)}`),
        `valueRenderOption=${renderOption}`,
        `majorDimension=${majorDimension}`,
      ].join('&');
      const res = await this.requestJson<{
        valueRanges?: Array<{ range?: string; majorDimension?: string; values?: unknown }>;
      }>(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchGet?${qs}`);
      for (let i = 0; i < batch.length; i += 1) {
        out.push(normalizeGridRows(res.valueRanges?.[i]?.values));
      }
    }
    return out;
  };
  addSheetTab = async (spreadsheetId: string, title: string): Promise<{ sheetId: number }> => {
    const res = await this.requestJson<{
      replies?: Array<{ addSheet?: { properties?: { sheetId?: number } } }>;
    }>(
      `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: 'POST',
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title } } }],
        }),
      },
      0,
      false,
      { idempotent: false },
    );
    return { sheetId: Number(res.replies?.[0]?.addSheet?.properties?.sheetId ?? 0) };
  };
  batchUpdateCells = async (
    spreadsheetId: string,
    sheetName: string,
    updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
    options?: {
      readonly valueInputOption?: 'USER_ENTERED' | 'RAW';
      readonly singleAttempt?: boolean;
    },
  ): Promise<void> => {
    if (updates.length === 0) return;
    const quoted = quoteSheetName(sheetName);
    const valueInputOption = options?.valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED';
    const singleAttempt = options?.singleAttempt === true;
    const sanitizedUpdates = updates.map((item) => ({
      ...item,
      value: valueInputOption === 'RAW' ? item.value : sanitizeSheetCellValue(item.value),
    }));
    const chunks = chunkByCountAndBytes(
      sanitizedUpdates,
      200,
      1_200_000,
      (item) => Buffer.byteLength(item.value, 'utf8') + 96,
    );
    for (const chunk of chunks) {
      const data = chunk.map((item) => ({
        range: `${quoted}!${columnIndexToA1(item.colIndex)}${item.rowNumber}`,
        values: [[item.value]],
      }));
      await this.requestJson(
        `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
        {
          method: 'POST',
          body: JSON.stringify({
            valueInputOption,
            includeValuesInResponse: false,
            data,
          }),
        },
        0,
        false,
        { idempotent: !singleAttempt, singleAttempt },
      );
    }
  };
  appendRows = async (
    spreadsheetId: string,
    sheetName: string,
    rows: readonly (readonly (string | null)[])[],
    options?: {
      readonly startRow?: number;
      readonly valueInputOption?: 'USER_ENTERED' | 'RAW';
      readonly singleAttempt?: boolean;
    },
  ): Promise<void> => {
    if (rows.length === 0) return;
    const anchorRow =
      options?.startRow && Number.isInteger(options.startRow) && options.startRow >= 1
        ? options.startRow
        : 1;
    const valueInputOption = options?.valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED';
    const singleAttempt = options?.singleAttempt === true;
    const range = `${quoteSheetName(sheetName)}!A${anchorRow}`;
    const sanitizedRows = rows.map((row) =>
      row.map((cell) =>
        cell === null ? null : valueInputOption === 'RAW' ? cell : sanitizeSheetCellValue(cell),
      ),
    );
    const chunks = chunkByCountAndBytes(
      sanitizedRows,
      500,
      1_200_000,
      (row) => Buffer.byteLength(JSON.stringify(row), 'utf8') + 32,
    );
    for (const chunk of chunks) {
      await this.requestJson(
        `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=${valueInputOption}&insertDataOption=INSERT_ROWS`,
        { method: 'POST', body: JSON.stringify({ majorDimension: 'ROWS', values: chunk }) },
        0,
        false,
        { idempotent: false, singleAttempt },
      );
    }
  };
  deleteRowsDescending = async (
    spreadsheetId: string,
    numericSheetId: number,
    rowNumbersDesc: readonly number[],
  ): Promise<void> => {
    const sorted = [...new Set(rowNumbersDesc)].filter((n) => n >= 2).sort((a, b) => b - a);
    if (sorted.length === 0) return;
    const ranges: Array<{ startIndex: number; endIndex: number }> = [];
    let rangeEnd = sorted[0] ?? 2;
    let rangeStart = rangeEnd - 1;
    for (let i = 1; i < sorted.length; i++) {
      const rowNum = sorted[i] ?? 2;
      if (rowNum === rangeStart) rangeStart = rowNum - 1;
      else {
        ranges.push({ startIndex: rangeStart, endIndex: rangeEnd });
        rangeEnd = rowNum;
        rangeStart = rowNum - 1;
      }
    }
    ranges.push({ startIndex: rangeStart, endIndex: rangeEnd });
    await this.requestJson(
      `${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: 'POST',
        body: JSON.stringify({
          requests: ranges.map((r) => ({
            deleteDimension: {
              range: {
                sheetId: numericSheetId,
                dimension: 'ROWS',
                startIndex: r.startIndex,
                endIndex: r.endIndex,
              },
            },
          })),
        }),
      },
      0,
      false,
      { idempotent: false },
    );
  };
  ensureHeaderColumn = async (
    spreadsheetId: string,
    sheetName: string,
    headers: readonly string[],
    columnTitle: string,
  ): Promise<number> => {
    const trimmed = columnTitle.trim();
    const targetNorm = normalizeHeaderKey(trimmed);
    const findMatch = (row: readonly string[]) =>
      row.findIndex((h) => {
        const clean = h.trim();
        return (
          clean.toLowerCase() === trimmed.toLowerCase() ||
          (targetNorm.length > 0 && normalizeHeaderKey(clean) === targetNorm)
        );
      });
    const existingIdx = findMatch(headers);
    if (existingIdx >= 0) return existingIdx;
    let currentHeaders: readonly string[] = headers;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (typeof this.readHeaderRow === 'function') {
        const fresh = await this.readHeaderRow(spreadsheetId, sheetName).catch(() => null);
        if (fresh) {
          currentHeaders = fresh;
          const freshIdx = findMatch(currentHeaders);
          if (freshIdx >= 0) return freshIdx;
        }
      }
      let lastNonEmpty = -1;
      for (let i = 0; i < currentHeaders.length; i++)
        if ((currentHeaders[i] ?? '').trim()) lastNonEmpty = i;
      const targetCol = Math.max(lastNonEmpty + 1, currentHeaders.length);
      await this.batchUpdateCells(spreadsheetId, sheetName, [
        { rowNumber: 1, colIndex: targetCol, value: trimmed },
      ]);
      if (typeof this.readHeaderRow !== 'function') return targetCol;
      const verified = await this.readHeaderRow(spreadsheetId, sheetName).catch(() => null);
      if (!verified) return targetCol;
      const verifiedIdx = findMatch(verified);
      if (verifiedIdx >= 0) return verifiedIdx;
      currentHeaders = verified;
    }
    return currentHeaders.length;
  };
  private createBlankSpreadsheetFile = async (
    title: string,
    folderId?: string | null,
    firstSheetName?: string | null,
  ): Promise<string> => {
    const cleanTitle = title.trim() || `export_${Date.now()}`;
    const cleanFolder = folderId?.trim() || null;
    const cleanFirstSheet = firstSheetName?.trim() || null;
    if (cleanFolder) {
      const created = await this.requestJson<{ id?: string }>(
        'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name',
        {
          method: 'POST',
          body: JSON.stringify({
            name: cleanTitle,
            mimeType: 'application/vnd.google-apps.spreadsheet',
            parents: [cleanFolder],
          }),
        },
        0,
        false,
        { idempotent: false },
      );
      if (!created.id) {
        failError('GOOGLE_DRIVE_CREATE_FAILED', 'Drive API 未返回新建表格 ID', 502);
      }
      return created.id;
    }
    const created = await this.requestJson<{ spreadsheetId?: string }>(
      SHEETS_API_BASE,
      {
        method: 'POST',
        body: JSON.stringify({
          properties: { title: cleanTitle },
          ...(cleanFirstSheet ? { sheets: [{ properties: { title: cleanFirstSheet } }] } : {}),
        }),
      },
      0,
      false,
      { idempotent: false },
    );
    if (!created.spreadsheetId) {
      failError('GOOGLE_SHEETS_CREATE_FAILED', 'Sheets API 未返回新建表格 ID', 502);
    }
    return created.spreadsheetId;
  };
  createSpreadsheet = async (input: {
    title: string;
    templateSpreadsheetId?: string | null;
    folderId?: string | null;
    firstSheetName?: string | null;
    headers?: readonly string[];
  }): Promise<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    title: string;
    firstSheetId: number;
    firstSheetName: string;
    copiedFromTemplate: boolean;
  }> => {
    const cleanTitle = input.title.trim() || `export_${Date.now()}`;
    const cleanTemplate = input.templateSpreadsheetId?.trim() || null;
    const cleanFolder = input.folderId?.trim() || null;
    const cleanFirstSheet = input.firstSheetName?.trim() || null;

    if (cleanTemplate) {
      let copiedId: string | null = null;
      try {
        const body: Record<string, unknown> = { name: cleanTitle };
        if (cleanFolder) {
          body.parents = [cleanFolder];
        }
        const copyRes = await this.requestJson<{ id?: string }>(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanTemplate)}/copy?supportsAllDrives=true&fields=id,name`,
          { method: 'POST', body: JSON.stringify(body) },
          0,
          false,
          { idempotent: false },
        );
        if (copyRes.id) {
          copiedId = copyRes.id;
        }
      } catch (err) {
        const status =
          err instanceof Error && 'status' in err
            ? Number((err as { status?: unknown }).status)
            : 0;
        if (status !== 403 && status !== 404) {
          throw err;
        }
      }

      if (!copiedId) {
        // Fallback when Drive copy lacks permission under drive.file scope: create blank workbook + Sheets API copyTo per tab
        const templateMeta = await this.getSpreadsheetMeta(cleanTemplate);
        const newId = await this.createBlankSpreadsheetFile(cleanTitle, cleanFolder);
        const blankMeta = await this.getSpreadsheetMeta(newId);
        const initialBlankSheetId = blankMeta.tabs[0]?.sheetId ?? null;

        const renameRequests: Array<Record<string, unknown>> = [];
        for (const tab of templateMeta.tabs) {
          const copyTabRes = await this.requestJson<{ sheetId?: number }>(
            `${SHEETS_API_BASE}/${encodeURIComponent(cleanTemplate)}/sheets/${tab.sheetId}:copyTo`,
            {
              method: 'POST',
              body: JSON.stringify({ destinationSpreadsheetId: newId }),
            },
            0,
            false,
            { idempotent: false },
          );
          if (typeof copyTabRes.sheetId === 'number') {
            renameRequests.push({
              updateSheetProperties: {
                properties: { sheetId: copyTabRes.sheetId, title: tab.title },
                fields: 'title',
              },
            });
          }
        }
        if (initialBlankSheetId !== null && renameRequests.length > 0) {
          renameRequests.push({ deleteSheet: { sheetId: initialBlankSheetId } });
        }
        if (renameRequests.length > 0) {
          await this.requestJson(
            `${SHEETS_API_BASE}/${encodeURIComponent(newId)}:batchUpdate`,
            { method: 'POST', body: JSON.stringify({ requests: renameRequests }) },
            0,
            false,
            { idempotent: false },
          );
        }
        copiedId = newId;
      }

      const finalMeta = await this.getSpreadsheetMeta(copiedId);
      const firstTab = finalMeta.tabs[0];
      return {
        spreadsheetId: finalMeta.spreadsheetId,
        spreadsheetUrl: finalMeta.url,
        title: finalMeta.title,
        firstSheetId: firstTab?.sheetId ?? 0,
        firstSheetName: firstTab?.title ?? 'Sheet1',
        copiedFromTemplate: true,
      };
    }

    const createdId = await this.createBlankSpreadsheetFile(
      cleanTitle,
      cleanFolder,
      cleanFirstSheet,
    );
    const meta = await this.getSpreadsheetMeta(createdId);
    const firstTab = meta.tabs[0];
    let firstSheetName = firstTab?.title ?? cleanFirstSheet ?? 'Sheet1';
    if (cleanFirstSheet && firstTab && firstTab.title !== cleanFirstSheet) {
      await this.requestJson(
        `${SHEETS_API_BASE}/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                updateSheetProperties: {
                  properties: { sheetId: firstTab.sheetId, title: cleanFirstSheet },
                  fields: 'title',
                },
              },
            ],
          }),
        },
        0,
        false,
        { idempotent: false },
      );
      firstSheetName = cleanFirstSheet;
    }
    if (input.headers && input.headers.length > 0) {
      const updates = input.headers.map((header, idx) => ({
        rowNumber: 1,
        colIndex: idx,
        value: header,
      }));
      await this.batchUpdateCells(meta.spreadsheetId, firstSheetName, updates);
    }
    return {
      spreadsheetId: meta.spreadsheetId,
      spreadsheetUrl: meta.url,
      title: meta.title,
      firstSheetId: firstTab?.sheetId ?? 0,
      firstSheetName,
      copiedFromTemplate: false,
    };
  };
}
