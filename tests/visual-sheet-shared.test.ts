import { describe, expect, it, vi } from 'vitest';
import type { PluginHostSdk } from '../src/shared/plugin-sdk.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsRepositoryPort,
  SheetImageCacheRecord,
  SheetImageHostConfig,
} from '../src/application/google-sheets-ports.js';
import { SheetImageHostClient } from '../src/infrastructure/sheet-image-host.js';
import {
  assertNoColumnOverlap,
  evaluateRowFilter,
  isFormulaProtectedCell,
  parseA1CatalogRange,
  parseA1RangeOrCell,
  parseFrameCellPayload,
  parseLikesCount,
  parseSheetDateToLocalYmd,
  parseStrictColumnLetter,
  preserveExactPostId,
  serializeFrameCellPayload,
} from '../plugins/_shared/sheet-batch-filter.js';
import {
  PluginSheetsQuotaGate,
  executeProtectedCellWriteBatch,
} from '../plugins/_shared/sheet-protected-write.js';
import { resolveSheetTabMeta } from '../plugins/_shared/sheets-kit.js';

function createFakeSheetsHost(params: {
  tabs?: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
  timeZone?: string;
  authorizedEmail?: string;
  cells: Record<string, { formatted?: string; formula?: string }>;
  onBatchUpdate?: (
    updates: Array<{ rowNumber: number; colIndex: number; value: string }>,
    options?: { valueInputOption?: 'RAW' | 'USER_ENTERED'; singleAttempt?: boolean },
  ) => Promise<void>;
}): { host: PluginHostSdk; readRangesCalls: string[][] } {
  const tabs = params.tabs ?? [{ sheetId: 0, title: '贴文库', rowCount: 1000, columnCount: 50 }];
  const readRangesCalls: string[][] = [];
  const colIndexToA1 = (col: number): string => {
    let n = col + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const a1ToCol = (letters: string): number => {
    let out = 0;
    for (const ch of letters.toUpperCase()) {
      out = out * 26 + (ch.charCodeAt(0) - 64);
    }
    return out - 1;
  };

  const host = {
    pluginId: 'test',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    googleSheets: {
      status: vi.fn(async () => ({
        authorized: true,
        authorizedEmail: params.authorizedEmail ?? 'tester@example.com',
        lastError: null,
      })),
      parseSpreadsheetId: vi.fn((raw: string) => {
        const m = /\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      }),
      getSpreadsheetMeta: vi.fn(async (spreadsheetId: string) => ({
        spreadsheetId,
        title: 'Test Book',
        ...(params.timeZone ? { timeZone: params.timeZone } : {}),
        sheets: tabs,
      })),
      readSheetValues: vi.fn(async () => ({ formulaRows: [], formattedRows: [] })),
      readRanges: vi.fn(
        async (
          _spreadsheetId: string,
          ranges: readonly string[],
          options?: {
            renderOption?: 'FORMATTED_VALUE' | 'FORMULA' | 'UNFORMATTED_VALUE';
            majorDimension?: 'ROWS' | 'COLUMNS';
          },
        ) => {
          readRangesCalls.push([...ranges]);
          const mode = options?.renderOption ?? 'FORMATTED_VALUE';
          return ranges.map((range) => {
            const m = /!([A-Z]+)(\d+):([A-Z]+)(\d*)$/i.exec(range);
            if (!m || !m[1] || !m[2] || !m[3]) return [];
            const startCol = a1ToCol(m[1]);
            const endCol = a1ToCol(m[3]);
            const startRow = Number.parseInt(m[2], 10);
            const endRow = m[4] ? Number.parseInt(m[4], 10) : 20;
            const cols: string[][] = [];
            for (let c = startCol; c <= endCol; c += 1) {
              const colVals: string[] = [];
              let lastNonEmpty = -1;
              for (let r = startRow; r <= endRow; r += 1) {
                const key = `${r}:${c}`;
                const entry = params.cells[key];
                const val =
                  mode === 'FORMULA'
                    ? (entry?.formula ?? entry?.formatted ?? '')
                    : (entry?.formatted ?? '');
                colVals.push(val);
                if (val.length > 0) lastNonEmpty = colVals.length - 1;
              }
              cols.push(lastNonEmpty >= 0 ? colVals.slice(0, lastNonEmpty + 1) : []);
            }
            return cols;
          });
        },
      ),
      batchUpdateCells: vi.fn(
        async (
          _sid: string,
          _sheetTitle: string,
          updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
          options?: { valueInputOption?: 'RAW' | 'USER_ENTERED'; singleAttempt?: boolean },
        ) => {
          if (params.onBatchUpdate) {
            await params.onBatchUpdate([...updates], options);
            return;
          }
          for (const u of updates) {
            params.cells[`${u.rowNumber}:${u.colIndex}`] = { formatted: u.value, formula: u.value };
          }
        },
      ),
      appendRows: vi.fn(async () => {}),
    },
    workboard: {
      createPool: vi.fn(),
      getBrowserConcurrency: () => 2,
      runSoldier: vi.fn(),
      acquireCarrierPermit: vi.fn(),
      runStaggeredLaunch: vi.fn(),
      sortTargetsOnlineFirst: (ids: string[]) => ids,
      tryReserve: vi.fn(async (ids: string[]) => ({ reservedIds: ids, busyIds: [] })),
      releaseReservation: vi.fn(),
    },
    imageHost: { uploadDataUrlOrUrl: vi.fn(), getStatus: vi.fn() },
    capabilities: { register: vi.fn(), invoke: vi.fn(), list: () => [] },
    http: { registerRoute: vi.fn() },
    events: { emit: vi.fn() },
    execution: { setParticipant: vi.fn() },
    profiles: { list: vi.fn(async () => []) },
    browser: {},
    storage: { openSqlite: vi.fn(), dataDir: '' },
    log: vi.fn(),
  } as unknown as PluginHostSdk;

  void colIndexToA1;
  return { host, readRangesCalls };
}

describe('visual sheet shared filters, parsing, protection & Gyazo host', () => {
  // Exact screenshot rows 5988–5994 fixture
  const rows5988To5994: Array<{ row: number; date: string; likes: string }> = [
    { row: 5988, date: '2026-12-10', likes: '1,200' },
    { row: 5989, date: '2026-12-08', likes: '206' },
    { row: 5990, date: '2026-12-01', likes: '3,500' },
    { row: 5991, date: '2026-12-06', likes: '518' },
    { row: 5992, date: '2026-12-06', likes: '206' },
    { row: 5993, date: '2026-11-20', likes: '450' },
    { row: 5994, date: '2026-10-15', likes: '1000' },
  ];

  const matchRows = (cfg: {
    dateFrom: string;
    dateTo: string;
    minLikes: number | null;
    maxLikes: number | null;
  }) =>
    rows5988To5994
      .filter(
        (r) =>
          evaluateRowFilter(
            { publishedAtFormatted: r.date, likesFormatted: r.likes },
            { ...cfg, timeZone: 'UTC' },
          ).matched,
      )
      .map((r) => r.row);

  it('filters rows 5988-5994 exactly by inclusive date & likes boundaries', () => {
    expect(
      matchRows({ dateFrom: '2026-12-01', dateTo: '2026-12-31', minLikes: 1000, maxLikes: null }),
    ).toEqual([5988, 5990]);

    expect(
      matchRows({ dateFrom: '2026-10-01', dateTo: '2026-12-31', minLikes: 1000, maxLikes: null }),
    ).toEqual([5988, 5990, 5994]);

    expect(
      matchRows({ dateFrom: '2026-12-06', dateTo: '2026-12-06', minLikes: 206, maxLikes: 518 }),
    ).toEqual([5991, 5992]);

    expect(matchRows({ dateFrom: '', dateTo: '', minLikes: null, maxLikes: 206 })).toEqual([
      5989, 5992,
    ]);
  });

  it('treats likes=0 as valid and rejects blank/NaN/-1/error tokens', () => {
    expect(parseLikesCount({ formatted: '0' })).toEqual({ ok: true, value: 0 });
    expect(parseLikesCount({ formatted: '0', unformatted: '0' })).toEqual({ ok: true, value: 0 });
    expect(
      evaluateRowFilter(
        { publishedAtFormatted: '2026-12-01', likesFormatted: '0' },
        { dateFrom: '', dateTo: '', minLikes: 0, maxLikes: 0, timeZone: 'UTC' },
      ).matched,
    ).toBe(true);

    for (const bad of ['', 'NaN', '-1', '#N/A', '#VALUE!', '1.2k']) {
      expect(parseLikesCount({ formatted: bad }).ok).toBe(false);
    }
  });

  it('interprets ISO timestamps in spreadsheet timeZone and supports Google serial dates', () => {
    // 2026-12-01T20:00:00Z is 2026-12-02 in Asia/Shanghai (+08:00), 2026-12-01 in UTC
    expect(
      parseSheetDateToLocalYmd({
        formatted: '2026-12-01T20:00:00Z',
        timeZone: 'Asia/Shanghai',
      }),
    ).toEqual({ ok: true, ymd: '2026-12-02' });
    expect(
      parseSheetDateToLocalYmd({
        formatted: '2026-12-01T20:00:00Z',
        timeZone: 'UTC',
      }),
    ).toEqual({ ok: true, ymd: '2026-12-01' });

    // Serial 46357 = 2026-12-01
    expect(
      parseSheetDateToLocalYmd({
        formatted: '12/1/2026',
        unformatted: '46357',
        timeZone: 'Asia/Shanghai',
      }),
    ).toEqual({ ok: true, ymd: '2026-12-01' });
  });

  it('parses AA+ columns, A1 catalog ranges, rejects overlaps & enforces exact ID preservation', () => {
    expect(parseStrictColumnLetter('AN')).toEqual({ colIndex: 39, letter: 'AN' });
    expect(parseStrictColumnLetter('am')).toEqual({ colIndex: 38, letter: 'AM' });
    expect(parseStrictColumnLetter('镜头帧')).toBeNull();

    expect(parseA1CatalogRange('B3:B80')).toEqual({
      startCol: 1,
      endCol: 1,
      startRow: 3,
      endRow: 80,
      normalized: 'B3:B80',
    });
    expect(parseA1CatalogRange('B80:B3')).toBeNull();
    expect(parseA1RangeOrCell('B1')).toEqual({
      startCol: 1,
      endCol: 1,
      startRow: 1,
      endRow: 1,
      normalized: 'B1',
    });
    expect(parseA1RangeOrCell('$E$2:$E$6')).toEqual({
      startCol: 4,
      endCol: 4,
      startRow: 2,
      endRow: 6,
      normalized: 'E2:E6',
    });
    expect(parseA1RangeOrCell('invalid')).toBeNull();

    expect(() =>
      assertNoColumnOverlap(39, '镜头帧回填列', [{ label: '视频链接列', colIndex: 39 }]),
    ).toThrow(/COLUMN_OVERLAP/);

    expect(preserveExactPostId('#00123')).toBe('#00123');
    expect(preserveExactPostId(' 00123 ')).toBe('00123');
    expect(isFormulaProtectedCell('=IF(A2="","","x")')).toBe(true);
    expect(isFormulaProtectedCell('普通文本')).toBe(false);
  });

  it('strictly validates gid=0 and throws on missing strictGid', async () => {
    const { host } = createFakeSheetsHost({
      tabs: [
        { sheetId: 111, title: 'Other', rowCount: 100, columnCount: 20 },
        { sheetId: 0, title: 'MainZero', rowCount: 100, columnCount: 50 },
      ],
      cells: {},
    });
    const meta = await resolveSheetTabMeta({
      host,
      spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/TEST123/edit#gid=0',
      gid: 0,
      strictGid: true,
      priority: 'gid-first',
    });
    expect(meta.sheetId).toBe(0);
    expect(meta.sheetTitle).toBe('MainZero');

    await expect(
      resolveSheetTabMeta({
        host,
        spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/TEST123/edit#gid=999',
        gid: 999,
        strictGid: true,
        priority: 'gid-first',
      }),
    ).rejects.toThrow(/gid=999/);
  });

  it('serializes pure HTTPS frame URLs and parses both pure URLs and legacy JSON payloads', () => {
    const raw = serializeFrameCellPayload({
      url: 'https://i.gyazo.com/abc123.jpg',
      cols: 3,
      ms: [1200, 6450, 13700],
    });
    expect(raw).toBe('https://i.gyazo.com/abc123.jpg');
    expect(parseFrameCellPayload(raw)).toEqual({
      ok: true,
      payload: { v: 1, url: 'https://i.gyazo.com/abc123.jpg', cols: 0, ms: [] },
    });
    // Legacy JSON remains backward-compatible
    expect(
      parseFrameCellPayload(
        '{"v":1,"url":"https://i.gyazo.com/abc123.jpg","cols":3,"ms":[1200,6450,13700]}',
      ),
    ).toEqual({
      ok: true,
      payload: { v: 1, url: 'https://i.gyazo.com/abc123.jpg', cols: 3, ms: [1200, 6450, 13700] },
    });
    expect(parseFrameCellPayload('http://127.0.0.1/a.jpg').ok).toBe(false);
    expect(parseFrameCellPayload('人工备注').ok).toBe(false);
    expect(
      parseFrameCellPayload('{"v":1,"url":"http://127.0.0.1/a.jpg","cols":1,"ms":[0]}').ok,
    ).toBe(false);
    expect(
      parseFrameCellPayload('{"v":1,"url":"https://i.gyazo.com/a.jpg","cols":1,"ms":[500,100]}').ok,
    ).toBe(false);
  });

  it('blocks duplicate IDs anywhere in sheet (including above startRow), row shifts, formulas & manual edits', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '2:0': { formatted: '#DUP' },
      '4:0': { formatted: '#DUP' },
      '4:39': { formatted: '' },
      '5:0': { formatted: '#SHIFT_ACTUAL' },
      '5:39': { formatted: '' },
      '6:0': { formatted: '#FORMULA' },
      '6:39': { formatted: '', formula: '=IF(A6="","","")' },
      '7:0': { formatted: '#MANUAL' },
      '7:39': { formatted: '人工备注' },
      '8:0': { formatted: '#OK' },
      '8:39': { formatted: '' },
    };
    const { host } = createFakeSheetsHost({ cells });
    const quota = new PluginSheetsQuotaGate();
    const res = await executeProtectedCellWriteBatch({
      host,
      quota,
      expectedAccountEmail: 'tester@example.com',
      spreadsheetId: 'SP1',
      expectedSheetId: 0,
      expectedSheetTitle: '贴文库',
      postIdColIndex: 0,
      dataStartRow: 4,
      items: [4, 5, 6, 7, 8].map((rowNumber) => ({
        rowNumber,
        postId:
          rowNumber === 4
            ? '#DUP'
            : rowNumber === 5
              ? '#SHIFT_EXPECTED'
              : rowNumber === 6
                ? '#FORMULA'
                : rowNumber === 7
                  ? '#MANUAL'
                  : '#OK',
        targetColIndex: 39,
        value: 'OK_VAL',
        baselineTargetFormatted: rowNumber === 7 ? '人工备注' : '',
        baselineTargetFormula:
          rowNumber === 6 ? '=IF(A6="","","")' : rowNumber === 7 ? '人工备注' : '',
        sourceBaselines: [],
        allowOverwriteExisting: true,
        allowedMachineValues: ['OLD_MACHINE'],
      })),
    });

    expect(res.confirmed.map((i) => i.rowNumber)).toEqual([8]);
    expect(res.blocked.map((b) => [b.rowNumber, b.code])).toEqual([
      [4, 'DUPLICATE_POST_ID'],
      [5, 'ROW_IDENTITY_CHANGED'],
      [6, 'FORMULA_PROTECTED'],
      [7, 'EXISTING_VALUE_PROTECTED'],
    ]);
    expect(cells['8:39']?.formatted).toBe('OK_VAL');
    expect(cells['7:39']?.formatted).toBe('人工备注');
  });

  it('reconciles lost-ACK write via mandatory readback without resending', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#001' },
      '4:39': { formatted: '' },
    };
    let writeAttempts = 0;
    const { host } = createFakeSheetsHost({
      cells,
      onBatchUpdate: async (updates) => {
        writeAttempts += 1;
        // Simulate server applied write, then network dropped ACK
        for (const u of updates) {
          cells[`${u.rowNumber}:${u.colIndex}`] = { formatted: u.value, formula: u.value };
        }
        throw Error('NETWORK_RESET');
      },
    });
    const res = await executeProtectedCellWriteBatch({
      host,
      quota: new PluginSheetsQuotaGate(),
      expectedAccountEmail: 'tester@example.com',
      spreadsheetId: 'SP1',
      expectedSheetId: 0,
      expectedSheetTitle: '贴文库',
      postIdColIndex: 0,
      dataStartRow: 4,
      items: [
        {
          rowNumber: 4,
          postId: '#001',
          targetColIndex: 39,
          value: '{"v":1,"url":"https://i.gyazo.com/x.jpg","cols":1,"ms":[0]}',
          baselineTargetFormatted: '',
          baselineTargetFormula: '',
          sourceBaselines: [],
          allowOverwriteExisting: false,
        },
      ],
    });
    expect(writeAttempts).toBe(1);
    expect(res.lostAckReconciled).toBe(true);
    expect(res.confirmed.map((c) => c.rowNumber)).toEqual([4]);
  });

  it('aborts cleanly before send when signal is already aborted', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#001' },
      '4:39': { formatted: '' },
    };
    let writeAttempts = 0;
    const { host } = createFakeSheetsHost({
      cells,
      onBatchUpdate: async () => {
        writeAttempts += 1;
      },
    });
    const ctrl = new AbortController();
    ctrl.abort('USER_STOP');
    const res = await executeProtectedCellWriteBatch({
      host,
      quota: new PluginSheetsQuotaGate(),
      expectedAccountEmail: 'tester@example.com',
      spreadsheetId: 'SP1',
      expectedSheetId: 0,
      expectedSheetTitle: '贴文库',
      postIdColIndex: 0,
      dataStartRow: 4,
      signal: ctrl.signal,
      items: [
        {
          rowNumber: 4,
          postId: '#001',
          targetColIndex: 39,
          value: 'VAL',
          baselineTargetFormatted: '',
          baselineTargetFormula: '',
          sourceBaselines: [],
          allowOverwriteExisting: false,
        },
      ],
    });
    expect(writeAttempts).toBe(0);
    expect(res.confirmed).toHaveLength(0);
    expect(res.blocked[0]?.code).toBe('ABORTED_BEFORE_SEND');
  });

  it('enforces strict requiredHost=gyazo with zero Drive fallback even when preferredHost=auto', async () => {
    const cache = new Map<string, SheetImageCacheRecord>();
    let config: SheetImageHostConfig = {
      preferredHost: 'auto',
      gyazoAccessToken: 'tok_secret_123456',
      gyazoTokens: ['tok_secret_123456'],
      driveFolderId: null,
    };
    const repo = {
      getImageHostConfig: vi.fn(async () => config),
      getImageCache: vi.fn(async (hash: string) => cache.get(hash) ?? null),
      saveImageCache: vi.fn(async (rec: SheetImageCacheRecord) => {
        cache.set(rec.contentHash, rec);
      }),
    } as unknown as GoogleSheetsRepositoryPort;
    const oauth = {
      status: vi.fn(async () => ({
        authorized: true,
        authorizedEmail: 'a@b.com',
        lastError: null,
      })),
      getValidAccessToken: vi.fn(async () => {
        throw Error('DRIVE_SHOULD_NOT_BE_CALLED');
      }),
    } as unknown as GoogleOAuthPort;

    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const failFetch = vi.fn(
      async () => new Response('boom', { status: 500 }),
    ) as unknown as typeof fetch;
    const client = new SheetImageHostClient(repo, oauth, failFetch);

    await expect(
      client.uploadDataUrlOrUrl({
        source: validPng,
        filenameHint: 'frame_1',
        requiredHost: 'gyazo',
      }),
    ).rejects.toMatchObject({ code: 'GYAZO_UPLOAD_FAILED' });
    expect(oauth.getValidAccessToken).not.toHaveBeenCalled();

    // Also throws GYAZO_TOKEN_MISSING immediately when token absent
    config = {
      preferredHost: 'auto',
      gyazoAccessToken: null,
      gyazoTokens: [],
      driveFolderId: null,
    };
    await expect(
      client.uploadDataUrlOrUrl({
        source: validPng,
        filenameHint: 'frame_2',
        requiredHost: 'gyazo',
      }),
    ).rejects.toMatchObject({ code: 'GYAZO_TOKEN_MISSING' });
    expect(oauth.getValidAccessToken).not.toHaveBeenCalled();
  });
});
