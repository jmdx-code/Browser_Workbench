import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import { ColabFramesStore } from '../plugins/colab-video-frames/server/store.js';
import { ColabFramesRunner } from '../plugins/colab-video-frames/server/runner.js';
import {
  COLAB_NODE_SLOT_CAPACITY,
  COLAB_RATE_LIMIT_COOLDOWN_MS,
  ColabController,
} from '../plugins/notebooklm-transcriber/server/colab-controller.js';
import {
  COLAB_BRIDGE_PY,
  COLAB_MEDIA_DOWNLOAD_WORKER_PY,
} from '../plugins/notebooklm-transcriber/server/colab-scripts.js';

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

function createHarness(
  cells: Record<string, { formatted?: string; formula?: string }>,
  opts?: {
    readyColabIds?: readonly string[];
    browserConcurrency?: number;
    onColab?: (input: Record<string, unknown>) => Promise<unknown>;
    onUpload?: (input: {
      source: string;
      filenameHint: string;
      requiredHost?: 'gyazo' | 'drive';
    }) => Promise<{
      remoteUrl: string;
      host: 'gyazo' | 'drive';
      cached: boolean;
    }>;
    onBatchUpdate?: () => Promise<void>;
  },
) {
  const a1ToCol = (letters: string): number => {
    let out = 0;
    for (const ch of letters.toUpperCase()) out = out * 26 + (ch.charCodeAt(0) - 64);
    return out - 1;
  };
  let colabCalls = 0;
  let gyazoCalls = 0;
  let writeCalls = 0;

  const host = {
    pluginId: 'colab-video-frames',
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
        title: 'Test Posts',
        timeZone: 'Asia/Shanghai',
        sheets: [{ sheetId: 0, title: 'Posts', rowCount: 500, columnCount: 45 }],
      })),
      readSheetValues: vi.fn(async () => ({ formulaRows: [], formattedRows: [] })),
      readRanges: vi.fn(
        async (
          _sid: string,
          ranges: readonly string[],
          options?: { renderOption?: 'FORMATTED_VALUE' | 'FORMULA' | 'UNFORMATTED_VALUE' },
        ) => {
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
                const entry = cells[`${r}:${c}`];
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
          if (opts?.onBatchUpdate) {
            await opts.onBatchUpdate();
            return;
          }
          for (const u of updates) {
            cells[`${u.rowNumber}:${u.colIndex}`] = { formatted: u.value, formula: u.value };
          }
        },
      ),
      appendRows: vi.fn(async () => {}),
    },
    imageHost: {
      getStatus: vi.fn(async () => ({
        preferredHost: 'auto' as const,
        hasGyazoToken: true,
        gyazoTokenCount: 1,
      })),
      uploadDataUrlOrUrl: vi.fn(
        async (input: {
          source: string;
          filenameHint: string;
          requiredHost?: 'gyazo' | 'drive';
        }) => {
          gyazoCalls += 1;
          if (opts?.onUpload) return opts.onUpload(input);
          return {
            remoteUrl: `https://i.gyazo.com/${input.filenameHint}.jpg`,
            host: 'gyazo' as const,
            cached: false,
          };
        },
      ),
    },
    capabilities: {
      register: vi.fn(),
      list: () => [],
      invoke: vi.fn(async (capId: string, input: unknown) => {
        if (capId !== 'notebooklm-transcriber:colab-extract-frames') {
          throw Error(`UNEXPECTED_CAP:${capId}`);
        }
        colabCalls += 1;
        if (opts?.onColab) return opts.onColab(input as Record<string, unknown>);
        return {
          ok: true,
          mediaKind: 'video',
          cols: 2,
          ms: [1000, 5200],
          collageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
        };
      }),
    },
    services: {
      getReadyProfileIds: vi.fn(async (serviceId: string) =>
        serviceId === 'colab' ? [...(opts?.readyColabIds ?? ['profile-colab-1'])] : [],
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
      getBrowserConcurrency: () => opts?.browserConcurrency ?? 2,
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

  const store = new ColabFramesStore(wrapMemorySqlite());
  const runner = new ColabFramesRunner(host, store, async () => true);
  return {
    host,
    store,
    runner,
    counts: () => ({ colabCalls, gyazoCalls, writeCalls }),
  };
}

async function waitRunFinished(runner: ColabFramesRunner) {
  for (let i = 0; i < 80; i += 1) {
    const snap = runner.getSnapshot();
    if (snap.status !== 'running' && snap.status !== 'paused') return snap;
    await new Promise((r) => setTimeout(r, 20));
  }
  return runner.getSnapshot();
}

describe('colab-video-frames plugin', () => {
  it('extracts video frames without AI Studio, uploads strictly to Gyazo, skips non-video, and is idempotent on repeat', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#001' },
      '4:1': { formatted: 'https://www.facebook.com/reel/1001' },
      '4:2': { formatted: '2026-12-05' },
      '4:3': { formatted: 'https://cdn.example.com/thumb1.jpg' }, // D column must not decide non-video
      '4:4': { formatted: '1200' },
      '5:0': { formatted: '#002' },
      '5:1': { formatted: 'https://www.facebook.com/photo/2002' }, // Layer 2 URL pre-filter skips at 0 Colab cost
      '5:2': { formatted: '2026-12-06' },
      '5:4': { formatted: '1500' },
      '6:0': { formatted: '#003' },
      '6:1': { formatted: 'https://www.facebook.com/reel/3003' },
      '6:2': { formatted: '2026-11-01' }, // Out of Dec filter
      '6:4': { formatted: '5000' },
      '7:0': { formatted: '#004' },
      '7:1': { formatted: 'https://www.facebook.com/page1/posts/pfbid2004' }, // Generic post checked by Colab -> non_video
      '7:2': { formatted: '2026-12-07' },
      '7:4': { formatted: '1800' },
    };
    const h = createHarness(cells, {
      onColab: async (input) => {
        if (String(input['mediaUrl']).includes('pfbid2004')) {
          return { ok: true, mediaKind: 'non_video', reason: '非视频或图文贴（未检测到视频流）' };
        }
        return {
          ok: true,
          mediaKind: 'video',
          cols: 2,
          ms: [1000, 4800],
          collageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
        };
      },
    });
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-31',
      minLikes: 1000,
      skipExisting: true,
      maxRetries: 0,
    });

    await h.runner.start(false);
    const snap1 = await waitRunFinished(h.runner);
    expect(snap1.status).toBe('completed');
    expect(snap1.completedCount).toBe(1);
    expect(cells['4:39']?.formatted).toMatch(/^https:\/\/i\.gyazo\.com\/[a-z0-9_.-]+$/i);
    expect(cells['5:39']?.formatted ?? '').toBe('');
    expect(cells['6:39']?.formatted ?? '').toBe('');
    // Verify requiredHost: 'gyazo' was strictly passed
    expect(h.host.imageHost.uploadDataUrlOrUrl).toHaveBeenCalledWith(
      expect.objectContaining({ requiredHost: 'gyazo' }),
    );
    expect(h.counts()).toEqual({ colabCalls: 2, gyazoCalls: 1, writeCalls: 1 });

    // Repeat run with skipExisting=true: zero redundant Colab/Gyazo/write calls
    await h.runner.start(false);
    const snap2 = await waitRunFinished(h.runner);
    expect(snap2.status).toBe('completed');
    expect(snap2.completedCount).toBe(0);
    expect(h.counts()).toEqual({ colabCalls: 2, gyazoCalls: 1, writeCalls: 1 });
  });

  it('reuses durable upload receipt without re-running Colab or re-uploading Gyazo', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#R1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/9001' },
      '4:2': { formatted: '2026-12-05' },
      '4:4': { formatted: '2000' },
    };
    const h = createHarness(cells);
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      maxRetries: 0,
    });
    const sourceHash = (
      await import('../plugins/colab-video-frames/server/preflight.js')
    ).computeFrameSourceHash('#R1', 'https://www.facebook.com/reel/9001', 12, 1);
    h.store.saveUploadReceipt({
      spreadsheetId: 'SHEET_V',
      sheetGid: 0,
      postId: '#R1',
      sourceHash,
      gyazoUrl: 'https://i.gyazo.com/cached9001.jpg',
      cols: 1,
      ms: [1500],
      cellJson: '{"v":1,"url":"https://i.gyazo.com/cached9001.jpg","cols":1,"ms":[1500]}',
      createdAtMs: Date.now(),
    });

    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(1);
    expect(h.counts()).toEqual({ colabCalls: 0, gyazoCalls: 0, writeCalls: 1 });
    expect(cells['4:39']?.formatted).toBe('https://i.gyazo.com/cached9001.jpg');
  });

  it('never writes error text into cells and sets failed status on fatal batchUpdate error', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#E1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/8001' },
      '4:2': { formatted: '2026-12-05' },
      '4:4': { formatted: '2000' },
    };
    const h = createHarness(cells, {
      onColab: async () => {
        throw Error('VIDEO_ACCESS_FAILED: private video');
      },
    });
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      maxRetries: 0,
    });
    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.failedCount).toBe(1);
    expect(cells['4:39']?.formatted ?? '').toBe('');
    expect(snap.exceptions).toHaveLength(1);

    // Fatal write error (403) must fail run instead of sticking in 'running'
    const hFatal = createHarness(
      {
        '4:0': { formatted: '#F1' },
        '4:1': { formatted: 'https://www.facebook.com/reel/8002' },
        '4:2': { formatted: '2026-12-05' },
        '4:4': { formatted: '2000' },
      },
      {
        onBatchUpdate: async () => {
          const err = new Error('GOOGLE_SHEETS_FORBIDDEN') as Error & { status?: number };
          err.status = 403;
          throw err;
        },
      },
    );
    hFatal.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      maxRetries: 0,
    });
    await hFatal.runner.start(false);
    const snapFatal = await waitRunFinished(hFatal.runner);
    expect(snapFatal.status).toBe('failed');
    expect(snapFatal.lastError).toContain('GOOGLE_SHEETS_FORBIDDEN');
  });

  it('applies positive postTypeCol matching (contains "视频") and skips obvious photo URLs at preflight', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#V1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/111' },
      '4:2': { formatted: '2026-12-05' },
      '4:4': { formatted: '500' },
      '4:5': { formatted: '短视频' }, // contains 视频 -> process
      '5:0': { formatted: '#P1' },
      '5:1': { formatted: 'https://www.facebook.com/page/posts/pfbid222' },
      '5:2': { formatted: '2026-12-05' },
      '5:4': { formatted: '500' },
      '5:5': { formatted: '图文' }, // does NOT contain 视频 -> skip at preflight
      '6:0': { formatted: '#P2' },
      '6:1': { formatted: 'https://www.facebook.com/page/posts/pfbid333' },
      '6:2': { formatted: '2026-12-05' },
      '6:4': { formatted: '500' },
      '6:5': { formatted: '' }, // empty type when postTypeCol set -> skip at preflight
      '7:0': { formatted: '#V2' },
      '7:1': { formatted: 'https://www.facebook.com/photo/?fbid=444' },
      '7:2': { formatted: '2026-12-05' },
      '7:4': { formatted: '500' },
      '7:5': { formatted: '视频贴' }, // even if labeled video, obvious /photo/ URL skipped at preflight
    };
    const h = createHarness(cells);
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      postTypeCol: 'F',
      frameTargetCol: 'AN',
      maxRetries: 0,
    });
    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(1);
    expect(h.counts()).toEqual({ colabCalls: 1, gyazoCalls: 1, writeCalls: 1 });
    expect(cells['4:39']?.formatted).toMatch(/^https:\/\/i\.gyazo\.com\//);
    expect(cells['5:39']?.formatted ?? '').toBe('');
    expect(cells['6:39']?.formatted ?? '').toBe('');
    expect(cells['7:39']?.formatted ?? '').toBe('');
  });

  it('treats VIDEO_ACCESS_FAILED with checkpoint/captcha as per-row error without poisoning Colab carrier', async () => {
    const cells: Record<string, { formatted?: string; formula?: string }> = {
      '4:0': { formatted: '#PRIV1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/7001' },
      '4:2': { formatted: '2026-12-05' },
      '4:4': { formatted: '2000' },
      '5:0': { formatted: '#OK2' },
      '5:1': { formatted: 'https://www.facebook.com/reel/7002' },
      '5:2': { formatted: '2026-12-05' },
      '5:4': { formatted: '2000' },
    };
    const h = createHarness(cells, {
      onColab: async (input) => {
        if (String(input['mediaUrl']).includes('7001')) {
          throw Error('VIDEO_ACCESS_FAILED: 链接需要登录或验证 (checkpoint / captcha required)');
        }
        return {
          ok: true,
          mediaKind: 'video',
          cols: 1,
          ms: [1000],
          collageDataUrl: 'data:image/jpeg;base64,AAAA',
        };
      },
    });
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      maxRetries: 0,
      concurrency: 1,
    });
    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(1);
    expect(snap.failedCount).toBe(1);
    expect(cells['5:39']?.formatted).toMatch(/^https:\/\/i\.gyazo\.com\/[a-z0-9_.-]+$/i);
    expect(h.host.services?.reportStatus).not.toHaveBeenCalled();
  });

  it('enforces shared per-node weighted concurrency, caller abort isolation, and no stale node resurrection across download and frame extraction', async () => {
    const hostCtrl = new AbortController();
    let inFlightWeight = 0;
    let peakWeight = 0;
    const jobResolvers = new Map<string, () => void>();
    const jobWeights = new Map<string, number>();
    let seq = 0;

    const fakeWorkers = {
      isSupported: () => true,
      call: vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
        if (req.method === 'submitJob') {
          const action = String(req.params?.['action'] ?? '');
          const w = action === 'extract_video_frames' ? 2 : 1;
          inFlightWeight += w;
          peakWeight = Math.max(peakWeight, inFlightWeight);
          const jobId = `job_${++seq}_${action}`;
          jobWeights.set(jobId, w);
          return { ok: true, jobId };
        }
        if (req.method === 'pollJob') {
          const jobId = String(req.params?.['jobId'] ?? '');
          if (jobResolvers.has(jobId)) {
            return { ok: true, status: 'running' };
          }
          const w = jobWeights.get(jobId) ?? 0;
          if (w > 0) {
            jobWeights.delete(jobId);
            inFlightWeight -= w;
          }
          if (jobId.includes('extract_video_frames')) {
            return {
              ok: true,
              status: 'done',
              result: {
                media_kind: 'video',
                cols: 1,
                ms: [1000],
                frame_count: 1,
                duration_ms: 5000,
                width: 320,
                height: 320,
                collage_data_url: 'data:image/jpeg;base64,AAAA',
              },
            };
          }
          return {
            ok: true,
            status: 'done',
            result: {
              task_id: `t_${jobId}`,
              file_name: 'a.m4a',
              mime_type: 'audio/mp4',
              size: 1024,
            },
          };
        }
        if (req.method === 'shutdown') {
          return { ok: true, accepted: true };
        }
        return { ok: true };
      }),
    };

    const fakeHost = {
      signal: hostCtrl.signal,
      workers: fakeWorkers,
      browser: { closeTab: vi.fn(async () => true) },
      services: { reportStatus: vi.fn() },
      log: vi.fn(),
    } as unknown as PluginHostSdk;

    const controller = new ColabController(fakeHost);
    controller.hydrate({
      profileId: 'p1',
      status: 'ready',
      tabId: 101,
      bridgeUrl: 'native-callback://colab/s1',
      bridgeToken: 'tok_1',
    });

    // 1. Concurrent mixed load: 2 frame extractions (weight 2 each) + 2 downloads (weight 1 each) = total weight 6
    const mixed = await Promise.all([
      controller.extractVideoFramesViaColab({
        profileId: 'p1',
        mediaUrl: 'https://www.facebook.com/reel/1',
      }),
      controller.extractVideoFramesViaColab({
        profileId: 'p1',
        mediaUrl: 'https://www.facebook.com/reel/2',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/3',
        transcodeMode: 'audio-only',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/4',
        transcodeMode: 'audio-only',
      }),
    ]);
    expect(mixed).toHaveLength(4);
    expect(peakWeight).toBeLessThanOrEqual(COLAB_NODE_SLOT_CAPACITY);
    expect(controller.getNode('p1')?.status).toBe('ready');

    // Clean up prepared download activeCounts
    await controller.discardPreparedViaNode('p1', 't1');
    await controller.discardPreparedViaNode('p1', 't2');
    expect(controller.getNode('p1')?.activeUploads).toBe(0);

    // 2. Caller abort on extractVideoFramesViaColab must NOT poison node status for downloads
    const callerCtrl = new AbortController();
    callerCtrl.abort('USER_STOP');
    await expect(
      controller.extractVideoFramesViaColab({
        profileId: 'p1',
        mediaUrl: 'https://www.facebook.com/reel/5',
        signal: callerCtrl.signal,
      }),
    ).rejects.toThrow(/ABORTED/);
    expect(controller.getNode('p1')?.status).toBe('ready');

    // 3. Stopping node prevents stale completion from resurrecting it
    await controller.stop('p1');
    expect(controller.getNode('p1')?.status).toBe('stopped');
  });

  it('defaults maxFrames to 12, minFrames to 1, and rejects minFrames > maxFrames in preflight', async () => {
    const h = createHarness({
      '4:0': { formatted: '#M1' },
      '4:1': { formatted: 'https://www.facebook.com/reel/12345' },
      '4:2': { formatted: '2026-12-05' },
      '4:4': { formatted: '500' },
    });
    const defaults = h.store.getConfig();
    expect(defaults.maxFrames).toBe(12);
    expect(defaults.minFrames).toBe(1);

    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      minFrames: 8,
      maxFrames: 4,
    });
    await expect(h.runner.start(false)).rejects.toThrow(/最低画面帧数量不能大于最大抽帧数量/);
  });

  it('pipelines 2 concurrent extraction slots per Colab node and ignores legacy concurrency=1 cap in favor of top-bar concurrency', async () => {
    const cells: Record<string, { formatted: string; formula?: string }> = {};
    for (let i = 0; i < 4; i += 1) {
      const r = 4 + i;
      cells[`${r}:0`] = { formatted: `#PIPE_${i + 1}` };
      cells[`${r}:1`] = { formatted: `https://www.facebook.com/reel/${1000 + i}` };
      cells[`${r}:2`] = { formatted: '2026-12-10' };
      cells[`${r}:4`] = { formatted: '500' };
    }

    let inFlightOnP1 = 0;
    let peakOnP1 = 0;
    const seenProfiles = new Set<string>();
    const h = createHarness(cells, {
      readyColabIds: ['p1', 'p2'],
      browserConcurrency: 5,
      onColab: async (input) => {
        const pid = String(input['profileId'] ?? '');
        seenProfiles.add(pid);
        if (pid === 'p1') {
          inFlightOnP1 += 1;
          peakOnP1 = Math.max(peakOnP1, inFlightOnP1);
        }
        await new Promise((r) => setTimeout(r, 40));
        if (pid === 'p1') {
          inFlightOnP1 -= 1;
        }
        return {
          ok: true,
          mediaKind: 'video',
          cols: 1,
          ms: [1000],
          frameCount: 1,
          durationMs: 5000,
          width: 240,
          height: 426,
          collageDataUrl: 'data:image/jpeg;base64,AAAA',
          profileId: pid,
        };
      },
    });

    // Legacy saved config has concurrency=1, but runner must use all ready nodes up to top-bar limit + 2 slots/node
    h.store.updateConfig({
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET_V/edit#gid=0',
      frameTargetCol: 'AN',
      concurrency: 1,
      slotsPerNode: 2,
      writeBatchSize: 4,
    });
    await h.runner.start(false);
    const snap = await waitRunFinished(h.runner);
    expect(snap.status).toBe('completed');
    expect(snap.completedCount).toBe(4);
    expect(seenProfiles.has('p1')).toBe(true);
    expect(seenProfiles.has('p2')).toBe(true);
    expect(peakOnP1).toBe(2);
    expect(h.runner.isProfileRunning('p1')).toBe(false);
    expect(h.runner.isProfileRunning('p2')).toBe(false);

    // Static invariants for single-pass yt-dlp, portrait compact format, idle stall guard, and script_version 2.0.0
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('process_ie_result(info, download=True)');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('DOWNLOAD_IDLE_TIMEOUT');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('os.killpg(proc.pid, signal.SIGKILL)');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('bv[width<=480][height<=960]');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('FB_RATE_LIMITED');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('COLAB_SCRIPT_VERSION = "2.0.2"');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('def _attach_frame_time_stats');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('share_pct');
    expect(COLAB_BRIDGE_PY).toContain('"script_version": COLAB_SCRIPT_VERSION');
    expect(COLAB_RATE_LIMIT_COOLDOWN_MS).toBe(20_000);
  });

  it('halves Colab download concurrency (4->2->1), enforces cooldown, avoids poisoning node, and recovers after consecutive successes', async () => {
    const hostCtrl = new AbortController();
    let seq = 0;
    let inFlight = 0;
    let peakInFlight = 0;
    let failNextCount = 2; // Simultaneous burst of 2 429s must only halve once (4 -> 2)

    const fakeWorkers = {
      isSupported: () => true,
      call: vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
        if (req.method === 'submitJob') {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          const id = ++seq;
          return { ok: true, jobId: `rl_${id}` };
        }
        if (req.method === 'pollJob') {
          await new Promise((r) => setTimeout(r, 30));
          inFlight = Math.max(0, inFlight - 1);
          if (failNextCount > 0) {
            failNextCount -= 1;
            return {
              ok: true,
              status: 'error',
              code: 'FB_RATE_LIMITED',
              error: 'FB_RATE_LIMITED: HTTP Error 429: Too Many Requests',
            };
          }
          return {
            ok: true,
            status: 'done',
            result: {
              task_id: `t_${seq}`,
              file_name: 'a.m4a',
              mime_type: 'audio/mp4',
              size: 1024,
            },
          };
        }
        return { ok: true };
      }),
    };

    const fakeHost = {
      signal: hostCtrl.signal,
      workers: fakeWorkers,
      browser: { closeTab: vi.fn(async () => true) },
      services: { reportStatus: vi.fn() },
      log: vi.fn(),
    } as unknown as PluginHostSdk;

    // Use short 120ms cooldown for fast deterministic unit testing (production default is 20_000ms)
    const controller = new ColabController(fakeHost, { rateLimitCooldownMs: 120 });
    controller.hydrate({
      profileId: 'p1',
      status: 'ready',
      tabId: 101,
      bridgeUrl: 'native-callback://colab/s1',
      bridgeToken: 'tok_1',
    });

    expect(controller.getNodeSlotCapacity('p1')).toBe(4);

    // 1. Burst of 2 simultaneous 429s -> halves once (4 -> 2), enters cooldown, keeps node status='ready'
    const burst = await Promise.allSettled([
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/1',
        transcodeMode: 'audio-only',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/2',
        transcodeMode: 'audio-only',
      }),
    ]);
    expect(burst.every((r) => r.status === 'rejected')).toBe(true);
    expect(controller.getNodeSlotCapacity('p1')).toBe(2);
    expect(controller.getNodeCooldownRemainingMs('p1')).toBeGreaterThan(0);
    expect(controller.getNode('p1')?.status).toBe('ready');

    // 2. Subsequent 4 downloads wait out cooldown and peak at halved concurrency (2), then 4 successes recover 2 -> 4
    peakInFlight = 0;
    const t0 = Date.now();
    const okBatch = await Promise.all([
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/3',
        transcodeMode: 'audio-only',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/4',
        transcodeMode: 'audio-only',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/5',
        transcodeMode: 'audio-only',
      }),
      controller.prepareDownloadViaNode('p1', {
        mediaUrl: 'https://www.facebook.com/reel/6',
        transcodeMode: 'audio-only',
      }),
    ]);
    const elapsed = Date.now() - t0;
    expect(okBatch).toHaveLength(4);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(peakInFlight).toBeLessThanOrEqual(2);
    // After 4 consecutive successes, capacity steps back up (2 -> 4)
    expect(controller.getNodeSlotCapacity('p1')).toBe(4);
    await controller.stop('p1');
  });
});
