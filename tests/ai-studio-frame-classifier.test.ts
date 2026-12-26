import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import { FrameClassifierStore } from '../plugins/ai-studio-frame-classifier/server/store.js';
import { FrameClassifierRunner } from '../plugins/ai-studio-frame-classifier/server/runner.js';
import {
  extractThumbnailUrl,
  resolveVisualSourceForRow,
} from '../plugins/ai-studio-frame-classifier/server/visual-source.js';
import {
  buildVisionClassificationPrompt,
  isAllowedFreeVisionModel,
  loadCatalogFromSheet,
  parseVisionClassificationResponse,
} from '../plugins/ai-studio-frame-classifier/server/vision-prompt.js';

function wrapMemorySqlite(): PluginSqliteDatabase {
  const raw = new DatabaseSync(':memory:');
  return {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: unknown[]) =>
          stmt.run(...(params as Parameters<typeof stmt.run>)) as {
            changes: number | bigint;
            lastInsertRowid: number | bigint;
          },
        get: (...params: unknown[]) =>
          stmt.get(...(params as Parameters<typeof stmt.get>)) as
            Record<string, unknown> | undefined,
        all: (...params: unknown[]) =>
          stmt.all(...(params as Parameters<typeof stmt.all>)) as Array<Record<string, unknown>>,
      };
    },
    close: () => raw.close(),
  };
}

function createHarness(params: {
  postCells: Record<string, { formatted?: string; formula?: string }>;
  catalogRows: string[];
  onVision?: (input: {
    prompt: string;
    images: Array<{ base64: string; mimeType: string; fileName: string }>;
  }) => Promise<{ ok: boolean; text: string; error: string; attachedImageCount: number }>;
  onDownload?: (
    url: string,
  ) => Promise<{ base64: string; mimeType: string; ext: string; bytes: number }>;
}) {
  const a1ToCol = (letters: string): number => {
    let out = 0;
    for (const ch of letters.toUpperCase()) out = out * 26 + (ch.charCodeAt(0) - 64);
    return out - 1;
  };
  let aiCalls = 0;
  let imageDownloads = 0;
  let writeCalls = 0;

  const host = {
    pluginId: 'ai-studio-frame-classifier',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    googleSheets: {
      status: vi.fn(async () => ({
        authorized: true,
        authorizedEmail: 'ops@example.com',
        lastError: null,
      })),
      parseSpreadsheetId: vi.fn((raw: string) => {
        const m = /\/d\/([A-Za-z0-9_-]+)/.exec(raw);
        return m?.[1] ?? raw.trim();
      }),
      getSpreadsheetMeta: vi.fn(async (spreadsheetId: string) => ({
        spreadsheetId,
        title: spreadsheetId === 'CATALOG_ID' ? 'Catalog' : 'Posts',
        timeZone: 'Asia/Shanghai',
        sheets: [
          {
            sheetId: 0,
            title: spreadsheetId === 'CATALOG_ID' ? '分类表' : '贴文表',
            rowCount: 500,
            columnCount: 45,
          },
        ],
      })),
      readSheetValues: vi.fn(async () => ({ formulaRows: [], formattedRows: [] })),
      readRanges: vi.fn(
        async (
          spreadsheetId: string,
          ranges: readonly string[],
          options?: { renderOption?: 'FORMATTED_VALUE' | 'FORMULA' | 'UNFORMATTED_VALUE' },
        ) => {
          if (spreadsheetId === 'CATALOG_ID') {
            return [params.catalogRows.map((v) => [v])];
          }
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
              let last = -1;
              for (let r = startRow; r <= endRow; r += 1) {
                const entry = params.postCells[`${r}:${c}`];
                const val =
                  mode === 'FORMULA'
                    ? (entry?.formula ?? entry?.formatted ?? '')
                    : (entry?.formatted ?? '');
                colVals.push(val);
                if (val.length > 0) last = colVals.length - 1;
              }
              cols.push(last >= 0 ? colVals.slice(0, last + 1) : []);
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
        ) => {
          writeCalls += 1;
          for (const u of updates) {
            params.postCells[`${u.rowNumber}:${u.colIndex}`] = {
              formatted: u.value,
              formula: u.value,
            };
          }
        },
      ),
      appendRows: vi.fn(async () => {}),
    },
    imageHost: {
      uploadDataUrlOrUrl: vi.fn(() => {
        throw Error('IMAGE_HOST_MUST_NOT_BE_USED');
      }),
    },
    capabilities: {
      register: vi.fn(),
      list: () => [],
      invoke: vi.fn(async (capId: string, input: unknown) => {
        if (capId === 'ai-studio-workbench:list-models') {
          return {
            ok: true,
            models: [
              { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
              { id: 'gemini-4-neon', label: 'Gemini 4 Neon', paid: true },
            ],
          };
        }
        if (capId !== 'ai-studio-workbench:run-vision-prompt') {
          throw Error(`FORBIDDEN_CAP:${capId}`);
        }
        aiCalls += 1;
        const req = input as {
          prompt: string;
          images: Array<{ base64: string; mimeType: string; fileName: string }>;
        };
        if (params.onVision) return params.onVision(req);
        return {
          ok: true,
          text: `{"category":"${params.catalogRows[0] ?? ''}"}`,
          error: '',
          attachedImageCount: req.images.length,
        };
      }),
    },
    services: {
      getReadyProfileIds: vi.fn(async (serviceId: string) =>
        serviceId === 'ai-studio' ? ['profile-ais-1'] : [],
      ),
      reportStatus: vi.fn(),
    },
    workboard: {
      createPool: <T>(items: readonly T[]) => {
        const queue = [...items];
        return {
          claimNext: () => queue.shift() ?? null,
          requeue: (item: T) => queue.unshift(item),
          remaining: () => queue.length,
        };
      },
      getBrowserConcurrency: () => 2,
      runSoldier: vi.fn(),
      acquireCarrierPermit: vi.fn(),
      runStaggeredLaunch: vi.fn(),
      sortTargetsOnlineFirst: (ids: string[]) => ids,
      tryReserve: vi.fn(async (ids: string[]) => ({ reservedIds: ids, busyIds: [] })),
      releaseReservation: vi.fn(),
    },
    http: { registerRoute: vi.fn() },
    events: { emit: vi.fn() },
    execution: { setParticipant: vi.fn() },
    profiles: { list: vi.fn(async () => []) },
    browser: {},
    storage: { openSqlite: vi.fn(), dataDir: '' },
    log: vi.fn(),
  } as unknown as PluginHostSdk;

  const store = new FrameClassifierStore(wrapMemorySqlite());
  const runner = new FrameClassifierRunner(host, store, async (url) => {
    imageDownloads += 1;
    if (params.onDownload) return params.onDownload(url);
    return { base64: 'AAAA', mimeType: 'image/jpeg', ext: 'jpg', bytes: 4 };
  });

  return {
    host,
    store,
    runner,
    counts: () => ({ aiCalls, imageDownloads, writeCalls }),
  };
}

async function waitRunFinished(runner: FrameClassifierRunner) {
  for (let i = 0; i < 80; i += 1) {
    const snap = runner.getSnapshot();
    if (snap.status !== 'running' && snap.status !== 'paused') return snap;
    await new Promise((r) => setTimeout(r, 20));
  }
  return runner.getSnapshot();
}

describe('ai-studio-frame-classifier plugin', () => {
  it('enforces all 5 visual source rules & blocks SSRF URLs inside =IMAGE()', () => {
    const pureFrameUrl = 'https://i.gyazo.com/f1.jpg';
    const legacyFramesJson = '{"v":1,"url":"https://i.gyazo.com/f1.jpg","cols":2,"ms":[1000,4000]}';

    // 1a. pure URL frames + thumb
    expect(
      resolveVisualSourceForRow({
        framesFormatted: pureFrameUrl,
        thumbnailFormatted: '',
        thumbnailFormula: '=IMAGE("https://cdn.example.com/t1.jpg")',
        postTypeFormatted: '短视频',
        videoLinkUrl: 'https://www.facebook.com/reel/1',
      }),
    ).toMatchObject({
      ok: true,
      kind: 'video_frames_with_thumb',
      primaryImageUrl: 'https://i.gyazo.com/f1.jpg',
      secondaryImageUrl: 'https://cdn.example.com/t1.jpg',
    });

    // 1b. legacy JSON frames + thumb (backward compatible)
    expect(
      resolveVisualSourceForRow({
        framesFormatted: legacyFramesJson,
        thumbnailFormatted: '',
        thumbnailFormula: '=IMAGE("https://cdn.example.com/t1.jpg")',
        postTypeFormatted: '短视频',
        videoLinkUrl: 'https://www.facebook.com/reel/1',
      }),
    ).toMatchObject({
      ok: true,
      kind: 'video_frames_with_thumb',
      primaryImageUrl: 'https://i.gyazo.com/f1.jpg',
      secondaryImageUrl: 'https://cdn.example.com/t1.jpg',
    });

    // 2. frames only
    expect(
      resolveVisualSourceForRow({
        framesFormatted: pureFrameUrl,
        thumbnailFormatted: '',
        thumbnailFormula: '',
        postTypeFormatted: '短视频',
        videoLinkUrl: 'https://www.facebook.com/reel/1',
      }),
    ).toMatchObject({ ok: true, kind: 'video_frames_only' });

    // 3. image post without frames uses thumbnail
    expect(
      resolveVisualSourceForRow({
        framesFormatted: '',
        thumbnailFormatted: 'https://cdn.example.com/photo.jpg',
        thumbnailFormula: '',
        postTypeFormatted: '图文',
        videoLinkUrl: '',
      }),
    ).toMatchObject({
      ok: true,
      kind: 'image_only',
      primaryImageUrl: 'https://cdn.example.com/photo.jpg',
    });

    // 4. known video missing frames NEVER falls back to cover
    expect(
      resolveVisualSourceForRow({
        framesFormatted: '',
        thumbnailFormatted: 'https://cdn.example.com/cover.jpg',
        thumbnailFormula: '',
        postTypeFormatted: '',
        videoLinkUrl: 'https://www.facebook.com/reel/999',
      }),
    ).toMatchObject({ ok: false, kind: 'missing_frame' });

    // 5. neither usable
    expect(
      resolveVisualSourceForRow({
        framesFormatted: '',
        thumbnailFormatted: '',
        thumbnailFormula: '',
        postTypeFormatted: '图文',
        videoLinkUrl: '',
      }),
    ).toMatchObject({ ok: false, kind: 'no_visual' });

    // SSRF guard inside =IMAGE(...)
    expect(extractThumbnailUrl('', '=IMAGE("http://127.0.0.1/secret.png")')).toBe('');
    expect(extractThumbnailUrl('', "=IMAGE('https://cdn.example.com/ok.png')")).toBe(
      'https://cdn.example.com/ok.png',
    );
  });

  it('filters paid and non-vision models identically to ai-studio-workbench and validates verbatim catalog match', () => {
    expect(isAllowedFreeVisionModel({ id: 'gemini-3.8-flash', paid: false })).toBe(true);
    expect(isAllowedFreeVisionModel({ id: 'gemini-helium', paid: false })).toBe(true);
    expect(isAllowedFreeVisionModel({ id: 'gemini-4-hydrogen', paid: false })).toBe(true);
    expect(isAllowedFreeVisionModel({ id: 'gemini-4-neon', paid: true })).toBe(false);
    expect(isAllowedFreeVisionModel({ id: 'gemini-3.1-pro-preview', paid: true })).toBe(false);
    expect(isAllowedFreeVisionModel({ id: 'gemini-3.5-transcribe', paid: false })).toBe(false);
    expect(isAllowedFreeVisionModel({ id: 'gemini-nano-banana-2.1', paid: false })).toBe(false);

    const cats = ['祷告代求', '牧师讲道'];
    expect(parseVisionClassificationResponse('{"category":"牧师讲道"}', cats)).toEqual({
      ok: true,
      category: '牧师讲道',
    });
    expect(parseVisionClassificationResponse('{"category":"自造分类"}', cats).ok).toBe(false);
  });

  it('classifies videos & image-only posts without Colab, leaves missing-frame video blank, retries invalid output, and handles catalog switch cleanly', async () => {
    const postCells: Record<string, { formatted?: string; formula?: string }> = {
      // Row 4: video with frames + thumb
      '4:0': { formatted: '#V1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/1' },
      '4:2': { formatted: '2026-12-05' },
      '4:3': { formatted: 'https://cdn.example.com/t1.jpg' },
      '4:4': { formatted: '1200' },
      '4:39': { formatted: '{"v":1,"url":"https://i.gyazo.com/f1.jpg","cols":2,"ms":[1000,4000]}' },
      // Row 5: image-only post (no frames)
      '5:0': { formatted: '#IMG1' },
      '5:1': { formatted: 'https://www.facebook.com/photo/2' },
      '5:2': { formatted: '2026-12-05' },
      '5:3': { formatted: 'https://cdn.example.com/img2.jpg' },
      '5:4': { formatted: '1500' },
      // Row 6: known video missing frames -> stay blank!
      '6:0': { formatted: '#V_MISS' },
      '6:1': { formatted: 'https://www.facebook.com/reel/3' },
      '6:2': { formatted: '2026-12-05' },
      '6:3': { formatted: 'https://cdn.example.com/cover3.jpg' },
      '6:4': { formatted: '2000' },
      // Row 7: video with broken frame URL -> must NOT fallback to cover!
      '7:0': { formatted: '#V_BROKEN' },
      '7:1': { formatted: 'https://www.facebook.com/reel/4' },
      '7:2': { formatted: '2026-12-05' },
      '7:3': { formatted: 'https://cdn.example.com/cover4.jpg' },
      '7:4': { formatted: '2000' },
      '7:39': { formatted: '{"v":1,"url":"https://i.gyazo.com/broken404.jpg","cols":1,"ms":[0]}' },
    };

    const h = createHarness({
      postCells,
      catalogRows: ['牧师讲道', '祷告代求', '赞美敬拜'],
      onDownload: async (url) => {
        if (url.includes('broken404')) throw Error('IMAGE_HTTP_404');
        return { base64: 'AAAA', mimeType: 'image/jpeg', ext: 'jpg', bytes: 4 };
      },
      onVision: async (req) => {
        if (req.images.length === 2) {
          return { ok: true, text: '{"category":"牧师讲道"}', error: '', attachedImageCount: 2 };
        }
        return { ok: true, text: '{"category":"赞美敬拜"}', error: '', attachedImageCount: 1 };
      },
    });
    h.store.updateConfig({
      postSheetUrl: 'https://docs.google.com/spreadsheets/d/POSTS_ID/edit#gid=0',
      catalogSheetUrl: 'https://docs.google.com/spreadsheets/d/CATALOG_ID/edit#gid=0',
      catalogRange: 'B3:B80',
      framesCol: 'AN',
      resultTargetCol: 'AM',
      aiBatchSize: 1,
      delaySeconds: 0,
      maxRetries: 0,
      skipExisting: true,
    });

    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(2);
    expect(postCells['4:38']?.formatted).toBe('牧师讲道');
    expect(postCells['5:38']?.formatted).toBe('赞美敬拜');
    expect(postCells['6:38']?.formatted ?? '').toBe('');
    expect(postCells['7:38']?.formatted ?? '').toBe('');
    expect(snap.metrics.videoDownloads).toBe(0);
    expect(snap.metrics.gyazoUploads).toBe(0);
    expect(h.host.imageHost.uploadDataUrlOrUrl).not.toHaveBeenCalled();
  });

  it('aborts when catalog range is empty and leaves cells blank on persistent invalid category replies', async () => {
    const hEmpty = createHarness({
      postCells: {},
      catalogRows: ['   ', ''],
    });
    hEmpty.store.updateConfig({
      postSheetUrl: 'https://docs.google.com/spreadsheets/d/POSTS_ID/edit#gid=0',
      catalogSheetUrl: 'https://docs.google.com/spreadsheets/d/CATALOG_ID/edit#gid=0',
      catalogRange: 'B3:B80',
      framesCol: 'AN',
      resultTargetCol: 'AM',
    });
    await expect(hEmpty.runner.start(false)).rejects.toThrow(/CATALOG_EMPTY/);

    const postCells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#BAD' },
      '4:2': { formatted: '2026-12-05' },
      '4:3': { formatted: 'https://cdn.example.com/a.jpg' },
      '4:4': { formatted: '500' },
    };
    const hBad = createHarness({
      postCells,
      catalogRows: ['分类A'],
      onVision: async (req) => ({
        ok: true,
        text: '{"category":"不存在"}',
        error: '',
        attachedImageCount: req.images.length,
      }),
    });
    hBad.store.updateConfig({
      postSheetUrl: 'https://docs.google.com/spreadsheets/d/POSTS_ID/edit#gid=0',
      catalogSheetUrl: 'https://docs.google.com/spreadsheets/d/CATALOG_ID/edit#gid=0',
      catalogRange: 'B3:B80',
      framesCol: 'AN',
      resultTargetCol: 'AM',
      delaySeconds: 0,
      maxRetries: 1,
    });
    await hBad.runner.start(false);
    const snap = await waitRunFinished(hBad.runner);
    expect(snap.failedCount).toBe(1);
    expect(postCells['4:38']?.formatted ?? '').toBe('');
    expect(hBad.counts().aiCalls).toBe(2);
  });

  it('supports 2-column catalog (left name + right rule) and optional in-sheet rule cell in one batchGet', async () => {
    const readRangesCalls: string[][] = [];
    const fakeHost = {
      googleSheets: {
        parseSpreadsheetId: () => 'CAT_2COL',
        getSpreadsheetMeta: async () => ({
          spreadsheetId: 'CAT_2COL',
          title: '分类体系',
          sheets: [{ sheetId: 0, title: '剪辑类型', rowCount: 100, columnCount: 10 }],
        }),
        readRanges: async (_sid: string, ranges: readonly string[]) => {
          readRangesCalls.push([...ranges]);
          return [
            [
              ['固定机位口播', '拼图仅1格或各格背景机位几乎不变'],
              ['多镜头混剪', '出现4个以上明显不同实拍场景'],
              ['固定机位口播', '重复项应去重'],
            ],
            [['优先结合顶部总帧数判断剪辑形式'], ['人物+产品时若无切镜归固定机位口播']],
          ];
        },
      },
    } as unknown as PluginHostSdk;

    const loaded = await loadCatalogFromSheet(
      fakeHost,
      'https://docs.google.com/spreadsheets/d/CAT_2COL/edit#gid=0',
      'B3:C10',
      'E1:E2',
    );
    expect(readRangesCalls).toEqual([["'剪辑类型'!B3:C10", "'剪辑类型'!E1:E2"]]);
    expect(loaded.categories).toEqual(['固定机位口播', '多镜头混剪']);
    expect(loaded.hasDescriptions).toBe(true);
    expect(loaded.duplicateRemoved).toBe(1);
    expect(loaded.globalRuleText).toContain('优先结合顶部总帧数判断剪辑形式');

    await expect(
      loadCatalogFromSheet(
        fakeHost,
        'https://docs.google.com/spreadsheets/d/CAT_2COL/edit#gid=0',
        'B3:D10',
      ),
    ).rejects.toThrow(/CATALOG_RANGE_TOO_WIDE/);

    const prompt = buildVisionClassificationPrompt({
      visualKind: 'video_frames_only',
      frameCols: 0,
      frameMs: [],
      categories: loaded.categories,
      catalogItems: loaded.items,
      globalRuleText: loaded.globalRuleText,
    });
    expect(prompt).toContain('【本分类目录专属规则');
    expect(prompt).toContain('拼图仅1格或各格背景机位几乎不变');
    expect(
      parseVisionClassificationResponse('{"category":"固定机位口播"}', loaded.categories),
    ).toEqual({
      ok: true,
      category: '固定机位口播',
    });
    expect(
      parseVisionClassificationResponse(
        '{"category":"固定机位口播 ｜ 判定说明：拼图仅1格或各格背景机位几乎不变"}',
        loaded.categories,
      ).ok,
    ).toBe(false);
  });

  it('batches multiple posts in one AI Studio chat with ITEM #k stamps and auto-splits invalid items', async () => {
    const postCells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#B1' },
      '4:2': { formatted: '2026-12-05' },
      '4:3': { formatted: 'https://cdn.example.com/b1.jpg' },
      '4:4': { formatted: '100' },
      '5:0': { formatted: '#B2' },
      '5:2': { formatted: '2026-12-05' },
      '5:3': { formatted: 'https://cdn.example.com/b2.jpg' },
      '5:4': { formatted: '100' },
      '6:0': { formatted: '#B3' },
      '6:2': { formatted: '2026-12-05' },
      '6:3': { formatted: 'https://cdn.example.com/b3.jpg' },
      '6:4': { formatted: '100' },
    };

    const visionCalls: Array<{ images: Array<{ stampLabel?: string }> }> = [];
    const h = createHarness({
      postCells,
      catalogRows: ['主耶稣类', '文字类', '天使类'],
      onVision: async (req) => {
        visionCalls.push({ images: req.images as Array<{ stampLabel?: string }> });
        if (req.images.length === 3) {
          return {
            ok: true,
            text: '{"results":[{"index":1,"category":"主耶稣类"},{"index":2,"category":"自造分类"},{"index":3,"category":"天使类"}]}',
            error: '',
            attachedImageCount: 3,
          };
        }
        return { ok: true, text: '{"category":"文字类"}', error: '', attachedImageCount: 1 };
      },
    });
    h.store.updateConfig({
      postSheetUrl: 'https://docs.google.com/spreadsheets/d/POSTS_ID/edit#gid=0',
      catalogSheetUrl: 'https://docs.google.com/spreadsheets/d/CATALOG_ID/edit#gid=0',
      catalogRange: 'B3:B80',
      framesCol: 'AN',
      resultTargetCol: 'AM',
      aiBatchSize: 8,
      delaySeconds: 0,
      maxRetries: 1,
      skipExisting: true,
    });

    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(3);
    expect(snap.failedCount).toBe(0);
    expect(visionCalls.length).toBe(2);
    expect(visionCalls[0]?.images.map((i) => i.stampLabel)).toEqual([
      'ITEM #1 (IMAGE)',
      'ITEM #2 (IMAGE)',
      'ITEM #3 (IMAGE)',
    ]);
    expect(postCells['4:38']?.formatted).toBe('主耶稣类');
    expect(postCells['5:38']?.formatted).toBe('文字类');
    expect(postCells['6:38']?.formatted).toBe('天使类');
  });

  it('hot-joins newly ready AI Studio carriers mid-run via shared dynamic carrier pool', async () => {
    const { runDynamicCarrierPool } = await import('../plugins/_shared/dynamic-carrier-pool.js');
    const items = ['a', 'b', 'c', 'd'];
    const readyList = ['p1'];
    const usedBy = new Map<string, string[]>();
    const ctrl = new AbortController();

    const fakeHost = {
      services: {
        getReadyProfileIds: async () => [...readyList],
      },
    } as unknown as import('../src/shared/plugin-sdk.js').PluginHostSdk;

    setTimeout(() => {
      readyList.push('p2');
    }, 120);

    const res = await runDynamicCarrierPool({
      serviceId: 'ai-studio',
      host: fakeHost,
      hasRemainingWork: () => items.length > 0,
      getMaxConcurrency: () => 2,
      signal: ctrl.signal,
      initialProfileIds: ['p1'],
      pollIntervalMs: 250,
      runWorker: async (pid) => {
        while (items.length > 0) {
          const it = items.shift();
          if (!it) break;
          usedBy.set(pid, [...(usedBy.get(pid) ?? []), it]);
          await new Promise((r) => setTimeout(r, 180));
        }
      },
    });

    expect(res.joinedProfileIds).toEqual(['p1', 'p2']);
    expect((usedBy.get('p1')?.length ?? 0) > 0).toBe(true);
    expect((usedBy.get('p2')?.length ?? 0) > 0).toBe(true);
  });

  it('detects truncated JSON fragments and wakes hidden AI Studio tabs to flush remaining tokens instead of returning {"ca', async () => {
    const { isLikelyIncompleteJsonFragment, runStudioPromptViaWorker } =
      await import('../plugins/ai-studio-workbench/server/studio-worker-client.js');

    expect(isLikelyIncompleteJsonFragment('{"ca')).toBe(true);
    expect(isLikelyIncompleteJsonFragment('{"categor')).toBe(true);
    expect(isLikelyIncompleteJsonFragment('```json\n{"results":[{"index":1')).toBe(true);
    expect(isLikelyIncompleteJsonFragment('{"category":"文字类"}')).toBe(false);
    expect(
      isLikelyIncompleteJsonFragment('```json\n{"results":[{"index":1,"category":"文字类"}]}\n```'),
    ).toBe(false);
    expect(isLikelyIncompleteJsonFragment('纯文本回复')).toBe(false);

    let wakeCalls = 0;
    let pollCalls = 0;
    const ctrl = new AbortController();
    const fakeHost = {
      workers: {
        ensure: async () => ({
          profileId: 'p1',
          tabId: 42,
          url: 'https://aistudio.google.com/prompts/new_chat',
          created: false,
          workerVersion: '1.3.3',
          call: async (method: string) => {
            if (method === 'submitPrompt') {
              return {
                ok: true,
                previousTurnCount: 0,
                attachedImageCount: 0,
                submittedAtMs: Date.now(),
              };
            }
            if (method === 'pollResponse') {
              pollCalls += 1;
              return {
                generating: false,
                hasTurn: true,
                responseText: wakeCalls > 0 ? '{"category":"文字类"}' : '{"ca',
                errorText: '',
                rendered: true,
                hasTurnActions: false,
                stopActive: false,
                visibilityState: wakeCalls > 0 ? 'visible' : 'hidden',
              };
            }
            return { ok: true };
          },
        }),
      },
      browser: {
        listTabs: async () => [{ tabId: 42, url: 'https://aistudio.google.com/prompts/new_chat' }],
        withSession: async (
          _opts: unknown,
          fn: (s: { captureScreenshot: () => Promise<void> }) => Promise<void>,
        ) => {
          wakeCalls += 1;
          await fn({ captureScreenshot: async () => {} });
        },
      },
      services: { reportStatus: () => {} },
    } as unknown as import('../src/shared/plugin-sdk.js').PluginHostSdk;

    const result = await runStudioPromptViaWorker(fakeHost, 'p1', {
      prompt: 'classify',
      modelId: 'gemini-helium',
      thinkingLevel: 'Low',
      timeoutMs: 15_000,
      signal: ctrl.signal,
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe('{"category":"文字类"}');
    expect(wakeCalls).toBeGreaterThanOrEqual(1);
    expect(pollCalls).toBeGreaterThanOrEqual(3);
  });
});
