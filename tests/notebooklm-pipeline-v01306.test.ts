import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  ColabController,
  isColabTransportError,
} from '../plugins/notebooklm-transcriber/server/colab-controller.js';
import notebooklmPlugin from '../plugins/notebooklm-transcriber/server/index.js';
import {
  COLAB_BRIDGE_PY,
  COLAB_MEDIA_DOWNLOAD_WORKER_PY,
} from '../plugins/notebooklm-transcriber/server/colab-scripts.js';
import type { LocalMediaEngine } from '../plugins/notebooklm-transcriber/server/local-media-engine.js';
import {
  NotebookLmJobRunner,
  resolveUploadFileName,
} from '../plugins/notebooklm-transcriber/server/job-runner.js';
import {
  buildAddYoutubeSourcePayload,
  normalizeYoutubeDirectUrl,
} from '../plugins/notebooklm-transcriber/server/notebook-protocol.js';
import {
  capYoutubeDirectTranscript,
  type NotebookSessionOps,
  runTaskBatchWithOps,
} from '../plugins/notebooklm-transcriber/server/session-batch-ops.js';
import {
  mergeBatchTranslationPayload,
  stripNotebookLmCitations,
} from '../plugins/notebooklm-transcriber/server/translation-protocol.js';
import {
  GOOGLE_SHEETS_MAX_CELL_CHARS,
  sanitizeSheetCellValue,
} from '../src/shared/google-sheets-metrics.js';
import type {
  NotebookDriver,
  NotebookSessionContext,
} from '../plugins/notebooklm-transcriber/server/notebook-driver.js';
import {
  findHeaderIndex,
  inspectRegistrationSheet,
  parseColumnSpec,
  registerWorkspaceRowsToSheet,
} from '../plugins/notebooklm-transcriber/server/sheets-sink.js';
import { NotebookLmStore } from '../plugins/notebooklm-transcriber/server/store.js';
import {
  GRID_COLUMNS,
  buildPastePatches,
  parseHtmlTableToMatrix,
  parseTsvMatrix,
} from '../plugins/notebooklm-transcriber/ui/grid-selection.js';
import {
  NotebookLmSettingsSchema,
  type WorkspacePipelineStatus,
  type WorkspaceRowRecord,
  detectMediaProviderFromUrl,
  normalizeMediaUrl,
} from '../plugins/notebooklm-transcriber/server/types.js';
import { runThreeStageWorkspacePipeline } from '../plugins/notebooklm-transcriber/server/workspace-pipeline.js';
import type {
  PluginHostSdk,
  PluginSqliteDatabase,
  PluginWorkPool,
} from '../src/shared/plugin-sdk.js';

function createSqliteWrapper(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => {
          const info = stmt.run(...(params as Array<string | number | null | Uint8Array>));
          return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
        },
        get: (...params) =>
          stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
            Record<string, unknown> | undefined,
        all: (...params) =>
          stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
            Record<string, unknown>
          >,
      };
    },
    close: () => raw.close(),
  };
}

function createMemoryPool<T>(initial: T[]): PluginWorkPool<T> {
  const queue = [...initial];
  return {
    claimNext: () => queue.shift(),
    requeue: (item) => {
      queue.unshift(item);
    },
    remaining: () => queue.length,
    snapshot: () => [...queue],
  };
}

function createFakeHost(sheetsImpl?: Partial<PluginHostSdk['googleSheets']>): PluginHostSdk {
  const controller = new AbortController();
  return {
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '0.1.306',
    signal: controller.signal,
    log: () => {},
    storage: {
      dataDir: os.tmpdir(),
      openSqlite: () => {
        throw new Error('unused');
      },
    },
    http: {
      registerRoute: () => {},
    },
    events: {
      emit: () => {},
    },
    capabilities: {
      register: () => {},
      invoke: async () => ({}),
    },
    execution: {
      setParticipant: () => {},
    },
    profiles: {
      list: async () => [],
    },
    browser: {
      withSession: async () => {
        throw new Error('unused');
      },
    },
    workboard: {
      getBrowserConcurrency: () => 4,
      createPool: createMemoryPool,
      sortTargetsOnlineFirst: (ids) => [...ids],
      tryReserve: async (ids) => ({ reservedIds: [...ids], busyIds: [] }),
      releaseReservation: () => {},
      runSoldier: async (_id, work) =>
        work({
          carrierId: _id,
          signal: controller.signal,
          log: () => {},
        }),
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    googleSheets: {
      parseSpreadsheetId: (raw) => {
        const m = raw.match(/\/d\/([a-zA-Z0-9_-]+)/);
        return m?.[1] ?? raw.trim();
      },
      getSpreadsheetMeta: async (id) => ({
        spreadsheetId: id,
        title: 'TestSheet',
        sheets: [{ sheetId: 0, title: 'CustomTab' }],
      }),
      readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
      appendRows: async () => ({}),
      batchUpdateCells: async () => ({}),
      status: async () => ({ authorized: true, authorizedEmail: 'test@example.com' }),
      ...sheetsImpl,
    },
  };
}

function makeRow(index: number, url = `facebook.com/reel/${1000 + index}`): WorkspaceRowRecord {
  const now = Date.now();
  return {
    rowId: `row_${index}`,
    displayId: `id_${index}`,
    url: normalizeMediaUrl(url),
    provider: 'facebook',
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
    sortOrder: index,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

describe('NotebookLM v0.1.306 pipeline & sheet column mapping', () => {
  it('normalizes schemeless media URLs and preserves explicit non-HTTP schemes', async () => {
    expect(normalizeMediaUrl('facebook.com/reel/2065513264111146/?s=group_other')).toBe(
      'https://facebook.com/reel/2065513264111146/?s=group_other',
    );
    expect(normalizeMediaUrl('www.tiktok.com/@grace30983/video/7701685101532335368')).toBe(
      'https://www.tiktok.com/@grace30983/video/7701685101532335368',
    );
    expect(normalizeMediaUrl('https://instagram.com/reel/ABC123')).toBe(
      'https://instagram.com/reel/ABC123',
    );
    expect(normalizeMediaUrl('javascript:alert(1)')).toBe('javascript:alert(1)');

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-v306-store-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      const rows = store.upsertWorkspaceRows([
        { rowId: 'r1', url: 'facebook.com/reel/2065513264111146/?s=group_other' },
      ]);
      expect(rows[0]?.url).toBe('https://facebook.com/reel/2065513264111146/?s=group_other');
      expect(rows[0]?.provider).toBe('facebook');

      store.upsertProfileNotebook({
        profileId: 'p1',
        notebookId: 'nb_abc12345',
        notebookUrl: 'https://notebooklm.google.com/notebook/nb_abc12345',
        title: 'My Notebook',
      });
      expect(store.getProfileNotebook('p1')?.notebookId).toBe('nb_abc12345');
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('hardens Colab scripts against silent exceptions & reconciles closed tabs', () => {
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('def normalize_media_url');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('drive.usercontent.google.com/download');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('YT_DLP_FAILED');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('NO_AUDIO_STREAM');
    expect(COLAB_BRIDGE_PY).toContain('output.register_callback("nlm_rpc"');
    expect(COLAB_BRIDGE_PY).toContain('nlm-colab-rpc');
    expect(COLAB_BRIDGE_PY).toContain('except Exception as exc:');
    expect(COLAB_BRIDGE_PY.toLowerCase()).not.toContain('gradio');
    expect(COLAB_BRIDGE_PY.toLowerCase()).not.toContain('cloudflared');
    expect(COLAB_BRIDGE_PY.toLowerCase()).not.toContain('localtunnel');

    expect(isColabTransportError('fetch failed')).toBe(true);
    expect(isColabTransportError('COLAB_NO_OUTPUT_FRAME')).toBe(true);
    expect(isColabTransportError('YT_DLP_FAILED (code=1): Video unavailable')).toBe(false);

    const colab = new ColabController(createFakeHost());
    colab.hydrate({
      profileId: 'p1',
      status: 'ready',
      tabId: 101,
      bridgeUrl: 'native-callback://colab/s1',
      bridgeToken: 'tok',
      tunnelType: 'native-callback',
    });
    colab.reconcileWithOpenTabs(new Map([['p1', new Set([202])]]));
    expect(colab.getNode('p1')?.status).toBe('stopped');
  });

  it('maps custom Sheet ID, transcript, and translation columns idempotently & rejects missing custom headers', async () => {
    expect(parseColumnSpec('A')).toBe(0);
    expect(parseColumnSpec('D')).toBe(3);
    expect(parseColumnSpec('ID')).toBe(null);

    const headers = ['自定义链接', '编号', '原文内容', '中文结果'];
    expect(findHeaderIndex(headers, '编号', ['贴文ID'], '贴文ID')).toBe(1);
    expect(findHeaderIndex(headers, '不存在的列', ['贴文ID'], '贴文ID')).toBe(-1);

    const sheetValues = [
      ['自定义链接', '编号', '原文内容', '中文结果'],
      ['', 'A-01', '', ''],
    ];
    const updates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
    const appended: string[][] = [];

    const readTabsRequested: string[] = [];
    const host = createFakeHost({
      readSheetValues: async (_id, tabTitle) => {
        readTabsRequested.push(tabTitle);
        return { formulaRows: sheetValues, formattedRows: sheetValues };
      },
      batchUpdateCells: async (_id, _tab, cells) => {
        for (const c of cells) {
          updates.push(c);
          const row = sheetValues[c.rowNumber - 1];
          if (row) row[c.colIndex] = c.value;
        }
        return {};
      },
      appendRows: async (_id, _tab, rows) => {
        for (const r of rows) {
          appended.push(r);
          sheetValues.push(r);
        }
        return {};
      },
    });

    const settings = NotebookLmSettingsSchema.parse({
      sheetTab: 'CustomTab',
      idHeader: '编号',
      transcriptHeader: '原文内容',
      translationHeader: '中文结果',
    });

    const rowMatched = {
      ...makeRow(1),
      displayId: 'A-01',
      transcript: 'Orig1',
      translation: 'Zh1',
    };
    const rowAppend = { ...makeRow(2), displayId: 'A-02', transcript: 'Orig2', translation: 'Zh2' };

    const inspected = await inspectRegistrationSheet({
      host,
      spreadsheetUrlOrId: 'https://docs.google.com/spreadsheets/d/sheet_123/edit',
      sheetTab: 'CustomTab',
    });
    expect(inspected.sheetTitle).toBe('CustomTab');
    expect(inspected.headers).toEqual(['自定义链接', '编号', '原文内容', '中文结果']);
    expect(readTabsRequested[0]).toBe('CustomTab');

    const res = await registerWorkspaceRowsToSheet({
      host,
      databaseUrl: 'https://docs.google.com/spreadsheets/d/sheet_123/edit',
      settings,
      rows: [rowMatched, rowAppend],
    });
    expect(res.updatedCount).toBe(1);
    expect(res.appendedCount).toBe(1);
    expect(sheetValues[1]?.[2]).toBe('Orig1');
    expect(sheetValues[1]?.[3]).toBe('Zh1');
    expect(sheetValues[2]?.[1]).toBe('A-02');
    expect(sheetValues[2]?.[2]).toBe('Orig2');
    expect(sheetValues[2]?.[3]).toBe('Zh2');

    await expect(
      registerWorkspaceRowsToSheet({
        host,
        databaseUrl: 'https://docs.google.com/spreadsheets/d/sheet_123/edit',
        settings,
        rows: [rowMatched],
        overrides: { transcriptHeader: '不存在列名' },
      }),
    ).rejects.toThrow('SHEET_HEADER_MISSING');
  });

  it('runs continuous 3-stage pipeline without translation & spills over across multiple notebooks', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-v306-pipe1-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      store.updateSettings({
        enableTranslation: false,
        autoDeleteSource: true,
        maxSourcesPerNotebook: 2,
        enableLocalYtDlp: true,
        maxLocalConcurrentDownloads: 3,
      });
      const rows = [1, 2, 3, 4].map((i) => makeRow(i));
      store.upsertWorkspaceRows(rows);

      const deletedSources: string[] = [];
      const createdByNotebook = new Map<string, number>();
      let nb1QuotaTriggered = false;

      const fakeDriver = {
        withNotebookSession: async <T>(
          opts: { profileId: string; notebookId: string; signal: AbortSignal },
          work: (ctx: NotebookSessionContext) => Promise<T>,
        ): Promise<T> => {
          const fakeCtx = {
            session: {
              profileId: opts.profileId,
              signal: opts.signal,
              guard: () => {},
            },
            ensureContext: async () => ({
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh-CN',
              sourceCount: createdByNotebook.get(opts.notebookId) ?? 0,
            }),
            resetContextCache: () => {},
          } as unknown as NotebookSessionContext;
          return work(fakeCtx);
        },
        getSourceSummaryInSession: async (_c: unknown, nbId: string) => ({
          totalSources: createdByNotebook.get(nbId) ?? 0,
          sourceIds: [],
        }),
        pollNotebookSourcesInSession: async () => [],
        prepareUploadSessionInSession: async (
          _c: unknown,
          p: { notebookId: string; fileName: string },
        ) => {
          const count = createdByNotebook.get(p.notebookId) ?? 0;
          if (p.notebookId === 'nb_1' && count >= 1 && !nb1QuotaTriggered) {
            nb1QuotaTriggered = true;
            throw new Error('NOTEBOOK_QUOTA_FULL: 来源上限');
          }
          createdByNotebook.set(p.notebookId, count + 1);
          return {
            sourceId: `src_${p.notebookId}_${p.fileName}`,
            uploadUrl: `https://upload.local/${p.notebookId}/${p.fileName}`,
            context: {
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh',
              sourceCount: count + 1,
            },
          };
        },
        getTranscriptInSession: async (_c: unknown, _nb: string, sourceId: string) =>
          `transcript for ${sourceId}`,
        deleteSourceInSession: async (_c: unknown, nbId: string, sourceId: string) => {
          deletedSources.push(sourceId);
          createdByNotebook.set(nbId, Math.max(0, (createdByNotebook.get(nbId) ?? 1) - 1));
        },
      } as unknown as NotebookDriver;

      const uploadedSourcesByNotebook = new Map<string, string[]>();
      fakeDriver.pollNotebookSourcesInSession = async (_c, nbId) =>
        (uploadedSourcesByNotebook.get(nbId) ?? []).map((sid) => ({
          sourceId: sid,
          title: sid,
          ready: true,
          failed: false,
        }));

      const fakeLocal = {
        inspectToolchain: () => ({
          ytDlpPath: 'yt-dlp',
          ytDlpAvailable: true,
          ffmpegPath: 'ffmpeg',
          ffmpegAvailable: true,
          ffprobePath: '',
          tempDir: tmp,
        }),
        downloadMediaToTemp: async (p: { mediaUrl: string }) => ({
          filePath: path.join(tmp, `${Math.random()}.m4a`),
          fileSizeBytes: 1024,
          mimeType: 'audio/mp4',
          cleanup: () => {},
          mediaUrl: p.mediaUrl,
        }),
        uploadTempFileToNotebook: async (p: { uploadUrl: string }) => {
          const parts = p.uploadUrl.split('/');
          const nbId = parts[3] ?? '';
          const fname = parts[4] ?? '';
          const sid = `src_${nbId}_${fname}`;
          const list = uploadedSourcesByNotebook.get(nbId) ?? [];
          list.push(sid);
          uploadedSourcesByNotebook.set(nbId, list);
        },
      } as unknown as LocalMediaEngine;

      const colab = new ColabController(createFakeHost());
      const out = await runThreeStageWorkspacePipeline({
        host: createFakeHost(),
        store,
        driver: fakeDriver,
        colab,
        localMedia: fakeLocal,
        jobId: 'job_pipe1',
        req: {
          notebookTargets: [
            { profileId: 'p1', notebookId: 'nb_1' },
            { profileId: 'p2', notebookId: 'nb_2' },
          ],
          enableTranslation: false,
          autoDeleteSource: true,
          enableLocalYtDlp: true,
        },
        targetRows: store.listWorkspaceRows(),
        reservedProfiles: ['p1', 'p2'],
        notebooksByProfile: new Map([
          ['p1', ['nb_1']],
          ['p2', ['nb_2']],
        ]),
        preferredTabByTarget: new Map(),
        profileDisplayNames: new Map([
          ['p1', 'Browser-1'],
          ['p2', 'Browser-2'],
        ]),
        signal: new AbortController().signal,
        waitIfPaused: async () => {},
        onActiveProfileChange: () => {},
        onStatusChange: () => {},
        onProgress: () => {},
      });

      expect(out.completedCount).toBe(4);
      expect(out.failedCount).toBe(0);
      expect(deletedSources.length).toBe(4);
      expect(nb1QuotaTriggered).toBe(true);
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('pauses on full notebooks during slow translation and prevents deadlock when autoDeleteSource=false', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-v306-pipe2-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      store.updateSettings({
        enableTranslation: true,
        autoDeleteSource: true,
        maxSourcesPerNotebook: 1,
        translationBatchSize: 1,
        enableLocalYtDlp: true,
      });
      const rows = [1, 2].map((i) => makeRow(i));
      store.upsertWorkspaceRows(rows);

      const seenStatuses: WorkspacePipelineStatus[] = [];
      const createdByNb = new Map<string, number>();
      const uploadedByNb = new Map<string, string[]>();

      const fakeDriver = {
        withNotebookSession: async <T>(
          opts: { profileId: string; notebookId: string; signal: AbortSignal },
          work: (ctx: NotebookSessionContext) => Promise<T>,
        ): Promise<T> => {
          const fakeCtx = {
            session: { profileId: opts.profileId, signal: opts.signal, guard: () => {} },
            ensureContext: async () => ({
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh',
              sourceCount: createdByNb.get(opts.notebookId) ?? 0,
            }),
            resetContextCache: () => {},
          } as unknown as NotebookSessionContext;
          return work(fakeCtx);
        },
        getSourceSummaryInSession: async (_c: unknown, nbId: string) => ({
          totalSources: createdByNb.get(nbId) ?? 0,
          sourceIds: uploadedByNb.get(nbId) ?? [],
        }),
        pollNotebookSourcesInSession: async (_c: unknown, nbId: string) =>
          (uploadedByNb.get(nbId) ?? []).map((sid) => ({
            sourceId: sid,
            title: sid,
            ready: true,
            failed: false,
          })),
        prepareUploadSessionInSession: async (
          _c: unknown,
          p: { notebookId: string; fileName: string },
        ) => {
          const c = createdByNb.get(p.notebookId) ?? 0;
          createdByNb.set(p.notebookId, c + 1);
          return {
            sourceId: `src_${p.fileName}`,
            uploadUrl: `https://upload.local/${p.notebookId}/${p.fileName}`,
            context: {
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh',
              sourceCount: c + 1,
            },
          };
        },
        getTranscriptInSession: async (_c: unknown, _nb: string, sourceId: string) =>
          `tx_${sourceId}`,
        translateBatchInNotebookChatInSession: async (
          _c: unknown,
          p: { items: ReadonlyArray<{ rowId: string }> },
        ) => {
          await new Promise((r) => setTimeout(r, 80));
          const translations = new Map<string, string>();
          for (const it of p.items) {
            translations.set(it.rowId, `翻译_${it.rowId}`);
          }
          return { translations, errors: new Map<string, string>() };
        },
        deleteSourceInSession: async (_c: unknown, nbId: string, sourceId: string) => {
          createdByNb.set(nbId, Math.max(0, (createdByNb.get(nbId) ?? 1) - 1));
          const list = uploadedByNb.get(nbId) ?? [];
          uploadedByNb.set(
            nbId,
            list.filter((s) => s !== sourceId),
          );
        },
      } as unknown as NotebookDriver;

      const fakeLocal = {
        inspectToolchain: () => ({
          ytDlpPath: 'yt-dlp',
          ytDlpAvailable: true,
          ffmpegPath: '',
          ffmpegAvailable: false,
          ffprobePath: '',
          tempDir: tmp,
        }),
        downloadMediaToTemp: async () => ({
          filePath: path.join(tmp, 'a.m4a'),
          fileSizeBytes: 512,
          mimeType: 'audio/mp4',
          cleanup: () => {},
        }),
        uploadTempFileToNotebook: async (p: { uploadUrl: string }) => {
          const parts = p.uploadUrl.split('/');
          const nbId = parts[3] ?? '';
          const fname = parts[4] ?? '';
          const list = uploadedByNb.get(nbId) ?? [];
          list.push(`src_${fname}`);
          uploadedByNb.set(nbId, list);
        },
      } as unknown as LocalMediaEngine;

      const out = await runThreeStageWorkspacePipeline({
        host: createFakeHost(),
        store,
        driver: fakeDriver,
        colab: new ColabController(createFakeHost()),
        localMedia: fakeLocal,
        jobId: 'job_pipe2',
        req: {
          notebookTargets: [{ profileId: 'p1', notebookId: 'nb_1' }],
          enableTranslation: true,
          autoDeleteSource: true,
          enableLocalYtDlp: true,
        },
        targetRows: store.listWorkspaceRows(),
        reservedProfiles: ['p1'],
        notebooksByProfile: new Map([['p1', ['nb_1']]]),
        preferredTabByTarget: new Map(),
        profileDisplayNames: new Map([['p1', 'Browser-1']]),
        signal: new AbortController().signal,
        waitIfPaused: async () => {},
        onActiveProfileChange: () => {},
        onStatusChange: (st) => {
          if (st) seenStatuses.push(st);
        },
        onProgress: () => {},
      });

      expect(out.completedCount).toBe(2);
      expect(out.failedCount).toBe(0);
      expect(seenStatuses.some((s) => s.waitingForQuota)).toBe(true);

      // Deadlock prevention test when notebook is already full and autoDeleteSource=false
      store.clearWorkspaceRows();
      store.upsertWorkspaceRows([makeRow(10)]);
      createdByNb.set('nb_1', 1);
      uploadedByNb.set('nb_1', ['existing_1']);
      const blockedOut = await runThreeStageWorkspacePipeline({
        host: createFakeHost(),
        store,
        driver: fakeDriver,
        colab: new ColabController(createFakeHost()),
        localMedia: fakeLocal,
        jobId: 'job_deadlock',
        req: {
          notebookTargets: [{ profileId: 'p1', notebookId: 'nb_1' }],
          enableTranslation: true,
          autoDeleteSource: false,
          enableLocalYtDlp: true,
        },
        targetRows: store.listWorkspaceRows(),
        reservedProfiles: ['p1'],
        notebooksByProfile: new Map([['p1', ['nb_1']]]),
        preferredTabByTarget: new Map(),
        profileDisplayNames: new Map([['p1', 'Browser-1']]),
        signal: new AbortController().signal,
        waitIfPaused: async () => {},
        onActiveProfileChange: () => {},
        onStatusChange: () => {},
        onProgress: () => {},
      });
      expect(blockedOut.failedCount).toBe(1);
      expect(blockedOut.results[0]?.error).toContain('NOTEBOOK_QUOTA_FULL');
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('preserves # prefix and enforces strict ID-indexed Google Sheet upsert without URL fallback when displayId is set', async () => {
    const sheetValues = [
      ['贴文链接', '贴文ID', '贴文音频文本', '贴文音频文本翻译'],
      ['https://www.facebook.com/reel/111', '#101', '', ''],
      ['https://www.facebook.com/reel/222', '#999', '', ''],
      ['https://www.facebook.com/reel/333', '#103', '', ''],
    ];
    const host = createFakeHost({
      readSheetValues: async () => ({ formulaRows: sheetValues, formattedRows: sheetValues }),
      batchUpdateCells: async (_id, _tab, cells) => {
        for (const c of cells) {
          const row = sheetValues[c.rowNumber - 1];
          if (row) row[c.colIndex] = c.value;
        }
        return {};
      },
      appendRows: async (_id, _tab, rows) => {
        for (const r of rows) sheetValues.push(r);
        return {};
      },
    });
    const settings = NotebookLmSettingsSchema.parse({});

    const rows: WorkspaceRowRecord[] = [
      {
        ...makeRow(1, 'https://www.facebook.com/reel/111'),
        displayId: '#101',
        transcript: 'T101',
        translation: 'Z101',
      },
      {
        ...makeRow(2, 'https://www.facebook.com/reel/222'),
        displayId: '#102',
        transcript: 'T102',
        translation: 'Z102',
      },
      {
        ...makeRow(3, 'https://www.facebook.com/reel/333'),
        displayId: '103',
        transcript: 'T103',
        translation: 'Z103',
      },
      {
        ...makeRow(4, 'https://www.facebook.com/reel/222'),
        displayId: '',
        transcript: 'T999',
        translation: 'Z999',
      },
    ];

    const res = await registerWorkspaceRowsToSheet({
      host,
      databaseUrl: 'https://docs.google.com/spreadsheets/d/sheet_hash_1/edit',
      settings,
      rows,
    });

    expect(res.updatedCount).toBe(2);
    expect(res.appendedCount).toBe(2);
    // #101 updated in place
    expect(sheetValues[1]?.[2]).toBe('T101');
    expect(sheetValues[1]?.[3]).toBe('Z101');
    // #999 updated only via empty-displayId URL fallback, NOT overwritten by #102
    expect(sheetValues[2]?.[2]).toBe('T999');
    expect(sheetValues[2]?.[3]).toBe('Z999');
    // #103 untouched because row 3 had unprefixed '103'
    expect(sheetValues[3]?.[2]).toBe('');
    // #102 appended verbatim with leading '#' preserved
    expect(sheetValues[4]?.[1]).toBe('#102');
    expect(sheetValues[4]?.[2]).toBe('T102');
    expect(sheetValues[5]?.[1]).toBe('103');
  });

  it('pipelines concurrent uploads without redundant getSourceSummary, derives Auto-ID, and immediately deletes sources in google translate mode', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-gt-pipe-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      store.updateSettings({
        enableTranslation: true,
        translateProvider: 'google',
        targetLang: '简体中文',
        autoDeleteSource: true,
        maxSourcesPerNotebook: 10,
        enableLocalYtDlp: true,
        maxLocalConcurrentDownloads: 3,
      });

      const rows: WorkspaceRowRecord[] = [
        {
          ...makeRow(1, 'https://drive.google.com/file/d/1DriveFileKeyIdAbc/view'),
          displayId: '',
          provider: 'drive',
        },
        {
          ...makeRow(2, 'https://www.facebook.com/reel/555666777'),
          displayId: '',
          provider: 'facebook',
        },
        {
          ...makeRow(3, 'https://www.tiktok.com/@creator/video/7701685101532335368'),
          displayId: '',
          provider: 'tiktok',
        },
      ];
      store.upsertWorkspaceRows(rows);

      let getSummaryCalls = 0;
      let activeUploads = 0;
      let maxConcurrentUploads = 0;
      const eventOrder: string[] = [];
      const translateInvocations: Array<{ texts: string[]; targetLang: string; provider: string }> =
        [];
      const uploadedByNb = new Map<string, string[]>();

      const longTranscript = `${'First paragraph sentence. '.repeat(90)}\n\n${'Second paragraph line. '.repeat(90)}`;
      expect(longTranscript.length).toBeGreaterThan(3800);

      const fakeHost = createFakeHost();
      fakeHost.capabilities = {
        register: () => {},
        list: () => [],
        invoke: async (capId, input) => {
          expect(capId).toBe('chrome-ocr-translate:translate-text');
          const payload = input as { texts: string[]; targetLang: string; provider: string };
          translateInvocations.push(payload);
          eventOrder.push(`translate_start:${payload.texts.length}`);
          await new Promise((r) => setTimeout(r, 30));
          eventOrder.push('translate_end');
          return {
            status: 'OK',
            provider: 'google-translate',
            profileId: 'p1',
            sourceLang: 'auto',
            targetLang: payload.targetLang,
            total: payload.texts.length,
            cacheHits: 0,
            results: payload.texts.map((t, i) => ({
              sourceText: t,
              status: 'OK',
              translatedText: `译文[${i}]:${t.slice(0, 12)}`,
              detectedLang: 'en',
              provider: 'google-translate',
              targetLang: payload.targetLang,
              contentHash: String(i),
              cached: false,
            })),
          };
        },
      };

      const fakeDriver = {
        withNotebookSession: async <T>(
          opts: { profileId: string; notebookId: string; signal: AbortSignal },
          work: (ctx: NotebookSessionContext) => Promise<T>,
        ): Promise<T> => {
          const ctx = {
            session: { profileId: opts.profileId, signal: opts.signal, guard: () => {} },
            ensureContext: async () => ({
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh-CN',
              sourceCount: 0,
            }),
            resetContextCache: () => {},
          } as unknown as NotebookSessionContext;
          return work(ctx);
        },
        getSourceSummaryInSession: async () => {
          getSummaryCalls += 1;
          return { totalSources: 0, sourceIds: [] };
        },
        pollNotebookSourcesInSession: async (_c: unknown, nbId: string) =>
          (uploadedByNb.get(nbId) ?? []).map((sid) => ({
            sourceId: sid,
            title: sid,
            ready: true,
            failed: false,
          })),
        prepareUploadSessionInSession: async (
          _c: unknown,
          p: { notebookId: string; fileName: string },
        ) => ({
          sourceId: `src_${p.fileName}`,
          uploadUrl: `https://upload.local/${p.notebookId}/${p.fileName}`,
          context: { atToken: 'at', bl: 'bl', fsid: '0', authUser: '0', hl: 'zh', sourceCount: 0 },
        }),
        getTranscriptInSession: async () => longTranscript,
        deleteSourceInSession: async (_c: unknown, nbId: string, sid: string) => {
          eventOrder.push(`delete:${sid}`);
          uploadedByNb.set(
            nbId,
            (uploadedByNb.get(nbId) ?? []).filter((s) => s !== sid),
          );
        },
      } as unknown as NotebookDriver;

      const fakeLocal = {
        inspectToolchain: () => ({
          ytDlpPath: 'yt-dlp',
          ytDlpAvailable: true,
          ffmpegPath: '',
          ffmpegAvailable: false,
          ffprobePath: '',
          tempDir: tmp,
        }),
        downloadMediaToTemp: async (p: { mediaUrl: string }) => {
          if (p.mediaUrl.includes('drive.google.com')) {
            return {
              filePath: path.join(tmp, 'Lecture_Alpha.mp4'),
              fileName: 'Lecture_Alpha.mp4',
              fileSizeBytes: 1024,
              mimeType: 'video/mp4',
              cleanup: () => {},
            };
          }
          if (p.mediaUrl.includes('facebook.com')) {
            return {
              filePath: path.join(tmp, 'media.m4a'),
              videoId: 'ytdlp_fb_555666777',
              fileSizeBytes: 1024,
              mimeType: 'audio/mp4',
              cleanup: () => {},
            };
          }
          return {
            filePath: path.join(tmp, 'media.m4a'),
            fileSizeBytes: 1024,
            mimeType: 'audio/mp4',
            cleanup: () => {},
          };
        },
        uploadTempFileToNotebook: async (p: { uploadUrl: string }) => {
          activeUploads += 1;
          if (activeUploads > maxConcurrentUploads) maxConcurrentUploads = activeUploads;
          await new Promise((r) => setTimeout(r, 45));
          activeUploads -= 1;
          const parts = p.uploadUrl.split('/');
          const nbId = parts[3] ?? '';
          const fname = parts[4] ?? '';
          const list = uploadedByNb.get(nbId) ?? [];
          list.push(`src_${fname}`);
          uploadedByNb.set(nbId, list);
        },
      } as unknown as LocalMediaEngine;

      const out = await runThreeStageWorkspacePipeline({
        host: fakeHost,
        store,
        driver: fakeDriver,
        colab: new ColabController(fakeHost),
        localMedia: fakeLocal,
        jobId: 'job_gt_pipe',
        req: {
          notebookTargets: [{ profileId: 'p1', notebookId: 'nb_gt' }],
          enableTranslation: true,
          translateProvider: 'google',
          targetLang: '简体中文',
          autoDeleteSource: true,
          enableLocalYtDlp: true,
        },
        targetRows: store.listWorkspaceRows(),
        reservedProfiles: ['p1'],
        notebooksByProfile: new Map([['p1', ['nb_gt']]]),
        preferredTabByTarget: new Map(),
        profileDisplayNames: new Map([['p1', 'Browser-1']]),
        signal: new AbortController().signal,
        waitIfPaused: async () => {},
        onActiveProfileChange: () => {},
        onStatusChange: () => {},
        onProgress: () => {},
      });

      expect(out.completedCount).toBe(3);
      expect(out.failedCount).toBe(0);
      // Only 1 initial getSourceSummary at session start, NEVER per upload
      expect(getSummaryCalls).toBe(1);
      // Uploads ran concurrently per notebook
      expect(maxConcurrentUploads).toBeGreaterThanOrEqual(2);
      // Chunks <= 3800 and targetLang mapped to zh-CN
      expect(translateInvocations.length).toBe(3);
      expect(translateInvocations[0]?.targetLang).toBe('zh-CN');
      expect(translateInvocations[0]?.provider).toBe('google-translate');
      expect(translateInvocations[0]?.texts.length).toBe(2);
      expect(translateInvocations[0]?.texts.every((c) => c.length <= 3800)).toBe(true);
      // Source deletion occurred before translate finished
      const firstDeleteIdx = eventOrder.findIndex((e) => e.startsWith('delete:'));
      const firstTranslateEndIdx = eventOrder.indexOf('translate_end');
      expect(firstDeleteIdx).toBeGreaterThanOrEqual(0);
      expect(firstDeleteIdx).toBeLessThan(firstTranslateEndIdx);

      // Auto-ID persisted into SQLite store
      const persisted = store.listWorkspaceRows();
      expect(persisted[0]?.displayId).toBe('Lecture_Alpha');
      expect(persisted[1]?.displayId).toBe('ytdlp_fb_555666777');
      expect(persisted[2]?.displayId).toBe('7701685101532335368');
      expect(
        persisted.every((r) => r.translationPhase === 'done' && r.translation.includes('\n\n')),
      ).toBe(true);
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('validates google-translate readiness in job-runner before starting google translate mode', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-gt-ready-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      store.upsertWorkspaceRows([makeRow(1)]);

      const toggleCalls: Array<{ profileId: string; serviceId: string; enabled: boolean }> = [];
      const fakeHost = createFakeHost();
      fakeHost.profiles = {
        list: async () => [
          {
            id: 'p1',
            displayName: '004',
            alias: '',
            browserName: 'Chrome',
            groupId: null,
            online: true,
            readyForTasks: true,
            supportsAgentBrowser: true,
            supportsTabWorkers: true,
            account: { state: 'logged-in', id: '1', name: 'u', identityType: null },
          },
        ],
      };
      fakeHost.capabilities = {
        register: () => {},
        list: () => [
          {
            id: 'notebooklm-transcriber:transcribe',
            pluginId: 'notebooklm-transcriber',
            pluginName: 'NLM',
            summary: 't',
          },
        ],
        invoke: async () => ({}),
      };
      const fakeDriver = {} as unknown as NotebookDriver;
      const fakeLocal = {
        inspectToolchain: () => ({
          ytDlpPath: '',
          ytDlpAvailable: false,
          ffmpegPath: '',
          ffmpegAvailable: false,
          ffprobePath: '',
          tempDir: tmp,
        }),
      } as unknown as LocalMediaEngine;

      const runner = new NotebookLmJobRunner(
        fakeHost,
        store,
        fakeDriver,
        new ColabController(fakeHost),
        fakeLocal,
      );

      await expect(
        runner.startWorkspaceRun({
          notebookTargets: [{ profileId: 'p1', notebookId: 'nb_11111111' }],
          enableTranslation: true,
          translateProvider: 'google',
        }),
      ).rejects.toThrow('GOOGLE_TRANSLATE_CAPABILITY_MISSING');

      fakeHost.capabilities = {
        register: () => {},
        list: () => [
          {
            id: 'chrome-ocr-translate:translate-text',
            pluginId: 'chrome-ocr-translate',
            pluginName: 'OCR',
            summary: 't',
          },
        ],
        invoke: async () => ({}),
      };
      fakeHost.services = {
        registerDriver: () => {},
        unregisterDriver: () => {},
        getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
        getReadyProfileIds: async () => [],
        reportStatus: () => {},
        toggle: async (input) => {
          toggleCalls.push(input);
          return {
            profileId: input.profileId,
            serviceId: input.serviceId,
            enabled: false,
            status: 'error',
            errorCode: 'VERIFICATION_REQUIRED',
            message: 'Google 翻译需要人机验证',
            updatedAtMs: Date.now(),
          };
        },
        recheck: async () => ({
          profileId: 'p1',
          serviceId: 'google-translate',
          enabled: false,
          status: 'error',
          updatedAtMs: Date.now(),
        }),
      };

      await expect(
        runner.startWorkspaceRun({
          notebookTargets: [{ profileId: 'p1', notebookId: 'nb_11111111' }],
          enableTranslation: true,
          translateProvider: 'google',
        }),
      ).rejects.toThrow('GOOGLE_TRANSLATE_NOT_READY');
      expect(toggleCalls).toEqual([
        { profileId: 'p1', serviceId: 'google-translate', enabled: true },
      ]);
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('pastes multi-row Google Sheets TSV at draft row and overflow rows without dropping rows 2..N', () => {
    const mirrorEditable =
      (savedRows: readonly WorkspaceRowRecord[]) =>
      (rowIndex: number, colKey: (typeof GRID_COLUMNS)[number]['key']) => {
        if (rowIndex < 0) return false;
        const meta = GRID_COLUMNS.find((c) => c.key === colKey);
        if (!meta || !meta.editable) return false;
        const row = savedRows[rowIndex];
        if (!row) return true;
        if (row.phase === 'working' || row.translationPhase === 'working') return false;
        if (colKey === 'displayId' && row.locked && row.phase === 'done') return false;
        return true;
      };

    const rawTsv =
      [
        '#GS-101\thttps://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view',
        '#GS-102\thttps://drive.google.com/file/d/2AbCdEfGhIjKlMnOpQrStUv/view',
        '#GS-103\thttps://www.facebook.com/reel/123456789012345',
        '#GS-104\thttps://www.instagram.com/reel/CxYz12345/',
        '#GS-105\thttps://www.tiktok.com/@user/video/7123456789012345678',
      ].join('\r\n') + '\r\n';

    const matrix = parseTsvMatrix(rawTsv);
    expect(matrix).toHaveLength(5);

    // 1) Paste into empty table
    const emptyOut = buildPastePatches({
      matrix,
      anchor: { row: 0, col: 0 },
      selectionRect: null,
      savedRows: [],
      columns: GRID_COLUMNS,
      isCellEditable: mirrorEditable([]),
      looksLikeUrl: (val) => /^https?:\/\//i.test(val) || detectMediaProviderFromUrl(val) !== '',
      normalizeUrl: normalizeMediaUrl,
      baseStamp: 1000,
    });
    expect(emptyOut.skippedReadOnlyCount).toBe(0);
    expect(emptyOut.patches).toHaveLength(5);
    expect(emptyOut.patches[0]?.displayId).toBe('#GS-101');
    expect(emptyOut.patches[4]?.displayId).toBe('#GS-105');
    expect(emptyOut.patches.map((p) => p.sortOrder)).toEqual([1, 2, 3, 4, 5]);
    expect(emptyOut.pastedRect).toEqual({
      minRow: 0,
      maxRow: 4,
      minCol: 0,
      maxCol: 1,
      rowCount: 5,
      colCount: 2,
    });

    // 2) Paste at draft row after 8 saved rows
    const savedRows: WorkspaceRowRecord[] = Array.from({ length: 8 }, (_, idx) => ({
      rowId: `existing_${idx}`,
      displayId: `#OLD-${idx}`,
      url: `https://www.facebook.com/reel/${1000 + idx}`,
      provider: 'facebook',
      sourceId: '',
      notebookId: '',
      profileId: '',
      engineUsed: '',
      transcript: '',
      translation: '',
      phase: 'done',
      translationPhase: 'done',
      error: '',
      registeredKey: '',
      locked: false,
      sortOrder: idx + 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    }));
    const appendOut = buildPastePatches({
      matrix,
      anchor: { row: 8, col: 0 },
      selectionRect: null,
      savedRows,
      columns: GRID_COLUMNS,
      isCellEditable: mirrorEditable(savedRows),
      looksLikeUrl: (val) => /^https?:\/\//i.test(val) || detectMediaProviderFromUrl(val) !== '',
      normalizeUrl: normalizeMediaUrl,
      baseStamp: 2000,
    });
    expect(appendOut.skippedReadOnlyCount).toBe(0);
    expect(appendOut.patches).toHaveLength(5);
    expect(appendOut.patches.map((p) => p.sortOrder)).toEqual([9, 10, 11, 12, 13]);
    expect(appendOut.pastedRect).toEqual({
      minRow: 8,
      maxRow: 12,
      minCol: 0,
      maxCol: 1,
      rowCount: 5,
      colCount: 2,
    });

    // 3) Multi-row 1-column URL paste starting at col 0 auto-routes to url column
    const urlColumnMatrix = parseTsvMatrix(
      [
        'https://drive.google.com/file/d/3AbCdEfGhIjKlMnOpQrStUv/view',
        'https://drive.google.com/file/d/4AbCdEfGhIjKlMnOpQrStUv/view',
        'https://www.facebook.com/reel/999888777666555',
        'https://drive.google.com/file/d/5AbCdEfGhIjKlMnOpQrStUv/view',
      ].join('\n'),
    );
    const urlOut = buildPastePatches({
      matrix: urlColumnMatrix,
      anchor: { row: 0, col: 0 },
      selectionRect: null,
      savedRows: [],
      columns: GRID_COLUMNS,
      isCellEditable: mirrorEditable([]),
      looksLikeUrl: (val) => /^https?:\/\//i.test(val) || detectMediaProviderFromUrl(val) !== '',
      normalizeUrl: normalizeMediaUrl,
      baseStamp: 3000,
    });
    expect(urlOut.patches).toHaveLength(4);
    expect(urlOut.patches.every((p) => p.displayId === undefined && Boolean(p.url))).toBe(true);
    expect(urlOut.pastedRect).toEqual({
      minRow: 0,
      maxRow: 3,
      minCol: 1,
      maxCol: 1,
      rowCount: 4,
      colCount: 1,
    });

    // 4) Parse Google Sheets HTML table fallback
    const htmlTable =
      '<google-sheets-html-origin><table><tbody>' +
      '<tr><td>#H1</td><td>https://drive.google.com/file/d/aaa11111111/view</td></tr>' +
      '<tr><td>#H2</td><td>https://drive.google.com/file/d/bbb22222222/view</td></tr>' +
      '</tbody></table></google-sheets-html-origin>';
    expect(parseHtmlTableToMatrix(htmlTable)).toEqual([
      ['#H1', 'https://drive.google.com/file/d/aaa11111111/view'],
      ['#H2', 'https://drive.google.com/file/d/bbb22222222/view'],
    ]);
  });

  it('runTaskBatchWithOps auto-deletes failed uploaded source, self-heals failed zombie quota without touching ready sources, and resolves meaningful upload filenames', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb-nlm-quota-heal-'));
    const db = createSqliteWrapper(path.join(tmp, 'plugin.sqlite'));
    try {
      const store = new NotebookLmStore(db);
      const fakeHost = createFakeHost();
      const deletedIds: string[] = [];
      const uploadedNames: string[] = [];
      let totalSources = 48;
      const initialSources = [
        { sourceId: 'ready-keep-1', title: 'Sunday Service.m4a', ready: true, failed: false },
        { sourceId: 'zombie-fail-1', title: 'media.m4a', ready: false, failed: true },
        { sourceId: 'zombie-fail-2', title: 'media.m4a', ready: false, failed: true },
      ];
      const pollFailOnId = 'src-new-fail';

      const ops: NotebookSessionOps = {
        getSourceSummary: async () => ({ totalSources, sourceIds: [] }),
        pollSources: async () => initialSources.filter((s) => !deletedIds.includes(s.sourceId)),
        prepareUploadSession: async (p) => {
          uploadedNames.push(p.fileName);
          return {
            sourceId: `src-${uploadedNames.length}`,
            uploadUrl: 'https://upload.example/resumable',
            context: {
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh-CN',
              sourceCount: 1,
            },
          };
        },
        waitForTranscript: async ({ sourceId }) => {
          if (sourceId === pollFailOnId) {
            throw new Error(`NOTEBOOK_SOURCE_FAILED: 来源 ${sourceId} 转录失败 (status=3)`);
          }
          return 'Valid Burmese sermon transcript';
        },
        getTranscript: async () => 'Valid Burmese sermon transcript',
        translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
        deleteSource: async (sourceId) => {
          deletedIds.push(sourceId);
          totalSources = Math.max(0, totalSources - 1);
        },
      };

      const fakeDriver = {
        withNotebookSession: async <T>(
          _opts: unknown,
          work: (s: NotebookSessionContext) => Promise<T>,
        ) =>
          work({
            profileId: 'p1',
            notebookId: 'nb1',
            ensureContext: async () => ({
              atToken: 'at',
              bl: 'bl',
              fsid: '0',
              authUser: '0',
              hl: 'zh-CN',
              sourceCount: 1,
            }),
          }),
      } as unknown as NotebookDriver;

      const logMessages: string[] = [];
      let uploadSeq = 0;
      const ctrl = new AbortController();

      // Part 1: Self-heals 48/48 by purging ONLY failed zombies, then uploads #1 (status=3) and auto-deletes it
      const batch1 = await runTaskBatchWithOps({
        host: fakeHost,
        store,
        driver: fakeDriver,
        uploadMedia: async ({ fileName, onLog }) => {
          uploadSeq += 1;
          const sid = uploadSeq === 1 ? 'src-new-fail' : 'src-new-ok';
          uploadedNames.push(resolveUploadFileName('media.m4a', fileName));
          onLog?.('info', `uploaded ${sid}`);
          return { sourceId: sid, engineUsed: 'colab', backendLabel: 'Colab(p1)' };
        },
        profileId: 'p1',
        sessionNotebookId: 'nb1',
        sessionOps: ops,
        items: [
          {
            id: 'vid_silent',
            postUrl: 'https://www.tiktok.com/@a/video/1',
            videoUrl: 'https://www.tiktok.com/@a/video/1',
            fileName: 'Silent Video #1',
          },
          {
            id: 'vid_good',
            postUrl: 'https://www.tiktok.com/@a/video/2',
            videoUrl: 'https://www.tiktok.com/@a/video/2',
            fileName: 'Good Video #2',
          },
        ],
        downloadEngine: 'colab',
        transcodeMode: 'audio-only',
        enableTranslation: false,
        targetLang: '简体中文',
        autoDeleteSource: true,
        sourcePollTimeoutMs: 10_000,
        maxSourcesPerNotebook: 48,
        customPrompt: '',
        writeToSheet: false,
        signal: ctrl.signal,
        onLog: (_lvl, msg) => logMessages.push(msg),
      });

      expect(deletedIds).toContain('zombie-fail-1');
      expect(deletedIds).toContain('zombie-fail-2');
      expect(deletedIds).not.toContain('ready-keep-1');
      expect(deletedIds).toContain('src-new-fail');
      expect(deletedIds).toContain('src-new-ok');
      expect(batch1.results.map((r) => r.status)).toEqual(['failed', 'completed']);
      expect(batch1.results[1]?.transcript).toBe('Valid Burmese sermon transcript');
      expect(logMessages.some((m) => m.includes('已自动清理 2 个失败来源'))).toBe(true);

      // Part 2: resolveUploadFileName keeps requested name instead of generic media.m4a, keeps real filenames
      expect(resolveUploadFileName('media.m4a', 'Good_Title.m4a')).toBe('Good_Title.m4a');
      expect(resolveUploadFileName('media.m4a', 'Good_Title.mp4')).toBe('Good_Title.m4a');
      expect(resolveUploadFileName('CustomDriveFile.m4a', 'Good_Title.m4a')).toBe(
        'CustomDriveFile.m4a',
      );
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain(
        'ExtractAudio+ffmpeg_o:-ac 1 -ar 16000 -b:a 64k',
      );
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('--download-sections');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('_trim_audio_to_max_duration');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('_probe_ytdlp_metadata');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).not.toContain('duration <=?');
      expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain(
        'ytdlp_max_mb = MAX_MEDIA_BYTES // (1024 * 1024) if transcode_mode == "audio-only"',
      );
    } finally {
      try {
        db.close();
      } catch {}
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('ingests YouTube URLs directly into NotebookLM via izAoDd and falls back cleanly to uploadMedia on failure', async () => {
    expect(normalizeYoutubeDirectUrl('https://www.youtube.com/watch?v=cbKSp9XFdIo&t=12s')).toBe(
      'https://www.youtube.com/watch?v=cbKSp9XFdIo',
    );
    expect(normalizeYoutubeDirectUrl('https://www.youtube.com/shorts/VBvmOHrf0cA')).toBe(
      'https://www.youtube.com/watch?v=VBvmOHrf0cA',
    );
    expect(normalizeYoutubeDirectUrl('https://youtu.be/3ftciO4zxOE?si=abc')).toBe(
      'https://www.youtube.com/watch?v=3ftciO4zxOE',
    );
    expect(normalizeYoutubeDirectUrl('https://www.tiktok.com/@user/video/123456')).toBeNull();

    const payload = buildAddYoutubeSourcePayload(
      'https://www.youtube.com/watch?v=cbKSp9XFdIo',
      'nb-123',
    );
    expect(payload[1]).toBe('nb-123');
    expect(JSON.stringify(payload[0])).toContain('https://www.youtube.com/watch?v=cbKSp9XFdIo');

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nlm-yt-direct-'));
    try {
      const db = createSqliteWrapper(path.join(tmp, 'test.sqlite'));
      const store = new NotebookLmStore(db);
      const fakeHost = createFakeHost();
      const deletedIds: string[] = [];
      const directUrls: string[] = [];
      const fallbackUploads: string[] = [];

      const ops: NotebookSessionOps = {
        getSourceSummary: async () => ({ totalSources: 1, sourceIds: [] }),
        pollSources: async () => [],
        prepareUploadSession: async () => {
          throw new Error('unused');
        },
        addYoutubeSource: async ({ youtubeUrl }) => {
          directUrls.push(youtubeUrl);
          return {
            sourceId: youtubeUrl.includes('cbKSp9XFdIo') ? 'yt-direct-ok' : 'yt-direct-fail',
          };
        },
        waitForTranscript: async ({ sourceId }) => {
          if (sourceId === 'yt-direct-fail') {
            throw new Error('NOTEBOOK_SOURCE_FAILED: status=3');
          }
          return sourceId === 'yt-direct-ok'
            ? 'Direct Burmese YouTube transcript'
            : 'Fallback Colab truncated transcript';
        },
        getTranscript: async () => 'transcript',
        translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
        deleteSource: async (sourceId) => {
          deletedIds.push(sourceId);
        },
      };

      const fakeDriver = {} as unknown as NotebookDriver;
      const out = await runTaskBatchWithOps({
        host: fakeHost,
        store,
        driver: fakeDriver,
        uploadMedia: async ({ mediaUrl }) => {
          fallbackUploads.push(mediaUrl);
          return { sourceId: 'colab-fallback-ok', engineUsed: 'colab', backendLabel: 'Colab(p1)' };
        },
        profileId: 'p1',
        sessionNotebookId: 'nb1',
        sessionOps: ops,
        items: [
          {
            id: 'yt_ok',
            postUrl: 'https://www.youtube.com/watch?v=cbKSp9XFdIo',
            videoUrl: 'https://www.youtube.com/watch?v=cbKSp9XFdIo',
          },
          {
            id: 'yt_fallback',
            postUrl: 'https://www.youtube.com/shorts/3ftciO4zxOE',
            videoUrl: 'https://www.youtube.com/shorts/3ftciO4zxOE',
          },
        ],
        downloadEngine: 'colab',
        transcodeMode: 'audio-only',
        enableTranslation: false,
        targetLang: '简体中文',
        autoDeleteSource: true,
        sourcePollTimeoutMs: 10_000,
        maxSourcesPerNotebook: 48,
        customPrompt: '',
        writeToSheet: false,
        signal: new AbortController().signal,
      });

      expect(directUrls).toEqual([
        'https://www.youtube.com/watch?v=cbKSp9XFdIo',
        'https://www.youtube.com/watch?v=3ftciO4zxOE',
      ]);
      expect(fallbackUploads).toEqual(['https://www.youtube.com/shorts/3ftciO4zxOE']);
      expect(deletedIds).toEqual(['yt-direct-fail', 'yt-direct-ok', 'colab-fallback-ok']);
      expect(out.results[0]?.engineUsed).toBe('youtube-direct');
      expect(out.results[0]?.transcript).toBe('Direct Burmese YouTube transcript');
      expect(out.results[1]?.engineUsed).toBe('colab');
      expect(out.results[1]?.transcript).toBe('Fallback Colab truncated transcript');
      db.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('clamps >50,000-char Sheets cells and caps >15-min YouTube direct transcripts cleanly', () => {
    const shortTx = '短视频 10 分钟转录内容'.repeat(100);
    expect(capYoutubeDirectTranscript(shortTx, 900)).toBe(shortTx);

    const longSermon = `${'မြန်မာတရားတော်။ '.repeat(3000)}`; // ~45,000+ chars (>18,000)
    const capped = capYoutubeDirectTranscript(longSermon, 900);
    expect(capped.length).toBeLessThanOrEqual(18_000);
    expect(capped).toContain('前 15 分钟');

    const hugeCell = 'A'.repeat(107_348);
    const sanitized = sanitizeSheetCellValue(hugeCell);
    expect(sanitized.length).toBeLessThanOrEqual(GOOGLE_SHEETS_MAX_CELL_CHARS);
    expect(sanitized).toContain('50,000');

    expect(sanitizeSheetCellValue('123456789012')).toBe("'123456789012");
    expect(sanitizeSheetCellValue('normal text')).toBe('normal text');
  });

  it('strips inline NotebookLM numeric citation markers [1]..[5] from translations while preserving prose brackets', () => {
    expect(
      stripNotebookLmCitations(
        '千万千万不要划过这个视频 [3]。愿上帝帮助每一个留言“阿门”的人 [1, 2]。请保留 [重要] 提示 [4-5]。阿门 [3]。',
      ),
    ).toBe('千万千万不要划过这个视频。愿上帝帮助每一个留言“阿门”的人。请保留 [重要] 提示。阿门。');

    const merged = mergeBatchTranslationPayload(
      [
        {
          source_name: '#1545552617403522_1_abcd.m4a',
          zh: '快快快，洪水来了 [3]。阿门 [3]。',
        },
      ],
      [
        {
          rowId: 'r1',
          sourceId: 's1',
          sourceName: '#1545552617403522_1_abcd.m4a',
        },
      ],
    );
    expect(merged.missing).toEqual([]);
    expect(merged.translated[0]?.translation).toBe('快快快，洪水来了。阿门。');
  });

  it('registers notebooklm-transcriber:poll-direct-stream capability and serves incremental stream items without PROFILE_BUSY', async () => {
    const db = createSqliteWrapper(':memory:');
    const ctrl = new AbortController();
    try {
      const caps = new Map<string, (input: unknown, signal?: AbortSignal) => Promise<unknown>>();
      const baseHost = createFakeHost();
      const fakeHost: PluginHostSdk = {
        ...baseHost,
        signal: ctrl.signal,
        storage: {
          dataDir: os.tmpdir(),
          openSqlite: () => db,
        },
        capabilities: {
          register: (
            id: string,
            handler: (input: unknown, signal?: AbortSignal) => Promise<unknown>,
          ) => {
            caps.set(id, handler);
          },
          list: () => [],
          invoke: async () => ({}),
        },
        services: {
          registerDriver: () => {},
          unregisterDriver: () => {},
          getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
          getReadyProfileIds: async () => [],
          reportStatus: () => {},
          toggle: async () => ({
            profileId: 'p1',
            serviceId: 'notebooklm',
            enabled: false,
            status: 'stopped',
            updatedAtMs: Date.now(),
          }),
          recheck: async () => ({
            profileId: 'p1',
            serviceId: 'notebooklm',
            enabled: false,
            status: 'stopped',
            updatedAtMs: Date.now(),
          }),
        },
      };

      await notebooklmPlugin.activate(fakeHost);
      const pollHandler = caps.get('notebooklm-transcriber:poll-direct-stream');
      expect(pollHandler).toBeDefined();
      const missingRes = (await pollHandler?.({
        streamBatchId: 'unknown_batch',
        afterSeq: 0,
      })) as { ok: boolean; found: boolean; done: boolean; items: unknown[] };
      expect(missingRes.ok).toBe(true);
      expect(missingRes.found).toBe(false);
      expect(missingRes.done).toBe(true);
      expect(missingRes.items).toEqual([]);
    } finally {
      ctrl.abort();
      await notebooklmPlugin.deactivate?.();
      db.close();
    }
  });
});
