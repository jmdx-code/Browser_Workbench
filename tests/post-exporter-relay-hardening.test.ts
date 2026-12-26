import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type {
  PluginGoogleSheetsFacade,
  PluginHostSdk,
  PluginSqliteDatabase,
  PluginTabWorkerHandle,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { createFbStreamAccumulator } from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import { runEnrichmentPipeline } from '../plugins/post-exporter/server/enrichment-pipeline.js';
import {
  executeAutoCreateSubSheetForPage,
  resolveAutoCreateSubSheetTitle,
  verifyMasterCellSafeForAutoBind,
} from '../plugins/post-exporter/server/library-auto-create-subsheet.js';
import { PostLibraryGroupImportStore } from '../plugins/post-exporter/server/library-group-import-store.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
} from '../plugins/post-exporter/server/library-store.js';
import { LibraryRequestMetricsTracker } from '../plugins/post-exporter/server/library-sync.js';
import { planSinglePageSubSheetWrite } from '../plugins/post-exporter/server/library-write-planner.js';
import { Stage2ASandboxGuard } from '../plugins/post-exporter/server/library-write-sandbox.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { extractPlatformWithTabWorker } from '../plugins/post-exporter/server/tab-worker-platform-extract.js';
import { createProgressAwareTimeoutController } from '../plugins/post-exporter/server/tab-worker-session-loop.js';
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';
import { partitionFacebookProfileCandidates } from '../plugins/post-exporter/shared/fb-page-attribution.js';
import { buildQuickImportUpdateOptions } from '../plugins/post-exporter/shared/library-quick-import-shared.js';

function openSqlite(filePath: string): {
  readonly db: PluginSqliteDatabase;
  readonly close: () => void;
} {
  const raw = new DatabaseSync(filePath);
  const db: PluginSqliteDatabase = {
    exec: (sql) => {
      raw.exec(sql);
    },
    close: () => {
      raw.close();
    },
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => {
          const res = stmt.run(...(params as never[]));
          return {
            changes: Number(res.changes),
            lastInsertRowid: res.lastInsertRowid,
          };
        },
        get: (...params) => stmt.get(...(params as never[])) as Record<string, unknown> | undefined,
        all: (...params) => stmt.all(...(params as never[])) as Array<Record<string, unknown>>,
      };
    },
  };
  return { db, close: () => raw.close() };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePost(overrides: Partial<UnifiedPostRecord> = {}): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: '#1885649242620321',
    postUrl:
      'https://www.facebook.com/permalink.php?story_fbid=1885649242620321&id=100063593596236',
    publishedAtIso: '2026-12-20T10:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-20T10:00:00.000Z'),
    imageUrls: [],
    hostedImageUrl: null,
    likesCount: 25,
    commentsCount: 3,
    sharesCount: 1,
    viewsCount: null,
    contentText: 'မင်္ဂလာပါ https://example.org/p1',
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '未改贴',
    authorId: '100063593596236',
    authorName: 'Page Owner',
    sourceType: 'profile',
    sourceUrl: 'https://www.facebook.com/JaSengTawngOfficial',
    rawPacketSource: 'fb_graphql',
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

describe('Relay Hardening: Directory Refresh, III.1 Timeout/Checkpoints, III.2 AI-Only, III.3 Auto-Create, III.4 Vanity Attribution', () => {
  it('Section II: directory refresh preserves indexed posts & bookmarks across no-gid -> gid=0 & restart, while invalidating real rebinds', () => {
    const dir = makeTempDir('wb-dir-refresh-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('tester@example.com');

    try {
      const s1 = openSqlite(dbPath);
      const store1 = new PostLibraryStore(s1.db, { dataDir: dir });
      const directory = store1.upsertDirectory({
        accountScope: scope,
        name: '专页汇总',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_1/edit#gid=0',
        spreadsheetId: 'MASTER_1',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          targetNameZhHeader: '',
          platformHeader: '平台',
          avatarHeader: '',
          followersHeader: '',
          factionHeader: '',
          pageTypeHeader: '',
          subSheetLinkHeader: '子表链接',
          ratingHeader: '',
          notesHeader: '',
          collectorHeader: '',
          lastExportDateHeader: '最后导出日期',
          postCountHeader: '贴文数',
          reviewNotesHeader: '',
        },
      });

      const makePageInput = (
        subUrl: string,
        subId: string,
        subGid: number | null,
        subSig: string,
      ) => ({
        sheetRowNumber: 50,
        platform: 'facebook' as const,
        pageName: 'Legacy Page',
        pageNameZh: '',
        pageUrl: 'https://www.facebook.com/profile.php?id=1000111222333',
        canonicalPageKey: 'facebook:facebook.com/profile.php?id=1000111222333',
        avatarUrl: '',
        followersRaw: '',
        followersCount: null,
        faction: '',
        pageType: '',
        subSheetUrl: subUrl,
        subSheetSpreadsheetId: subId,
        subSheetGid: subGid,
        subSheetTitle: '',
        subBindingSignature: subSig,
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '',
        masterPostCount: 1,
        masterPostCountRaw: '1',
        reviewNotes: '',
      });

      // Initial directory sync with URL omitting #gid=0 -> signature is SUB_1:name=
      store1.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_1',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          makePageInput(
            'https://docs.google.com/spreadsheets/d/SUB_1/edit',
            'SUB_1',
            null,
            'SUB_1:name=',
          ),
        ],
        syncedAtMs: 1_000,
      });

      const pageBefore = store1.listPages({ accountScope: scope, directoryId: directory.id })[0];
      expect(pageBefore).toBeDefined();
      const initialGen = pageBefore!.bindingGeneration;

      // Index subsheet -> resolves real gid=0
      const rep = store1.replacePagePosts({
        guard: {
          accountScope: scope,
          directoryId: directory.id,
          pageId: pageBefore!.id,
          subSheetSpreadsheetId: 'SUB_1',
          subSheetGid: null,
          subBindingSignature: 'SUB_1:name=',
          bindingGeneration: initialGen,
        },
        subSpreadsheetId: 'SUB_1',
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        posts: [
          {
            sheetRowNumber: 2,
            platform: 'facebook',
            postId: '#1001',
            canonicalPostKey: 'pid:facebook:#1001',
            postUrl: 'https://www.facebook.com/p/1001',
            publishedAtText: '2026-12-20',
            publishedAtEpochMs: Date.parse('2026-12-20T00:00:00Z'),
            imageUrl: '',
            likesCount: 10,
            commentsCount: 1,
            sharesCount: 0,
            viewsCount: null,
            contentText: 'hello',
            contentTextZh: '你好',
            ocrText: '',
            ocrTextZh: '',
            audioText: '',
            audioTextZh: '',
            postType: '图文',
            originType: '原创',
            editedStatus: '否',
            authorId: '1000111222333',
            topicCategory: '',
            reviewNotes: '',
            audioState: 'not_applicable',
            hasZhCopy: true,
            rowFingerprint: 'fp1',
          },
        ],
        syncedAtMs: 2_000,
      });
      expect(rep.committed).toBe(true);

      // Consecutive refresh #1 (still no gid in master URL) -> 0 invalidations, posts preserved
      const r1 = store1.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_1',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          makePageInput(
            'https://docs.google.com/spreadsheets/d/SUB_1/edit',
            'SUB_1',
            null,
            'SUB_1:name=',
          ),
        ],
        syncedAtMs: 3_000,
      });
      expect(r1.invalidatedPageIds).toEqual([]);

      // Consecutive refresh #2 (master URL now explicitly includes #gid=0) -> SAME gid=0, 0 invalidations!
      const r2 = store1.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_1',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          makePageInput(
            'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=0',
            'SUB_1',
            0,
            'SUB_1:gid=0',
          ),
        ],
        syncedAtMs: 4_000,
      });
      expect(r2.invalidatedPageIds).toEqual([]);
      s1.close();

      // Reopen DB (simulating restart) and verify cached posts + bindingGeneration survived untouched
      const s2 = openSqlite(dbPath);
      const store2 = new PostLibraryStore(s2.db, { dataDir: dir });
      const afterRestart = store2.getPage(scope, pageBefore!.id);
      expect(afterRestart?.cachedPostCount).toBe(1);
      expect(afterRestart?.subIndexedState).toBe('indexed');
      expect(afterRestart?.subSheetGid).toBe(0);
      expect(afterRestart?.bindingGeneration).toBe(initialGen);

      // Real rebind to gid=999 MUST STILL invalidate & bump bindingGeneration!
      const r3 = store2.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_1',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          makePageInput(
            'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=999',
            'SUB_1',
            999,
            'SUB_1:gid=999',
          ),
        ],
        syncedAtMs: 5_000,
      });
      expect(r3.invalidatedPageIds).toEqual([pageBefore!.id]);
      const afterRebind = store2.getPage(scope, pageBefore!.id);
      expect(afterRebind?.cachedPostCount).toBe(0);
      expect(afterRebind?.bindingGeneration).toBeGreaterThan(initialGen);
      s2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('III.1a: progress-aware timeout extends past 5 min on real progress, aborts on stall, and enforces hard total ceiling', () => {
    let virtualNow = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { readonly dueAt: number; readonly fn: () => void }>();

    const setTimer = (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { dueAt: virtualNow + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };
    const advanceBy = (ms: number) => {
      const target = virtualNow + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestDue = Infinity;
        for (const [id, entry] of timers.entries()) {
          if (entry.dueAt <= target && entry.dueAt < earliestDue) {
            earliestDue = entry.dueAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        virtualNow = earliestDue;
        entry?.fn();
      }
      virtualNow = target;
    };

    // 1. Continuous progress > 5 min (300_000ms) stays alive up to 900_000ms, then hits hard total cap at 1_200_000ms
    const ctrl = createProgressAwareTimeoutController({
      idleTimeoutMs: 300_000,
      maxTotalTimeoutMs: 1_200_000,
      setTimer,
      clearTimer,
      nowMs: () => virtualNow,
    });
    for (let i = 0; i < 4; i += 1) {
      advanceBy(200_000);
      expect(ctrl.signal.aborted).toBe(false);
      ctrl.reportProgress();
    }
    // Now elapsed = 800_000ms (> 5 minutes!) and still alive!
    expect(virtualNow).toBe(800_000);
    expect(ctrl.signal.aborted).toBe(false);

    // Keep reporting progress past hard total ceiling -> MUST abort with ITEM_TOTAL_TIMEOUT (no infinite timeout!)
    advanceBy(250_000);
    ctrl.reportProgress();
    advanceBy(200_000);
    expect(ctrl.signal.aborted).toBe(true);
    expect(ctrl.getAbortReason()).toBe('ITEM_TOTAL_TIMEOUT');
    ctrl.dispose();

    // 2. Stalled extraction (0 progress) aborts cleanly at idleTimeoutMs with ITEM_TIMEOUT
    virtualNow = 0;
    timers.clear();
    const stalled = createProgressAwareTimeoutController({
      idleTimeoutMs: 300_000,
      maxTotalTimeoutMs: 1_200_000,
      setTimer,
      clearTimer,
      nowMs: () => virtualNow,
    });
    advanceBy(299_999);
    expect(stalled.signal.aborted).toBe(false);
    advanceBy(1);
    expect(stalled.signal.aborted).toBe(true);
    expect(stalled.getAbortReason()).toBe('ITEM_TIMEOUT');
    stalled.dispose();
  });

  it('III.1b: gate-passed checkpoints converge Reel ID upgrades, isolate late external author evidence, and recover on timeout/restart', async () => {
    const dir = makeTempDir('wb-checkpoint-');
    const dbPath = path.join(dir, 'exporter.sqlite');
    const s = openSqlite(dbPath);
    try {
      const store = new PostExporterStore(s.db);
      const ac = new AbortController();
      const targetUrl = 'https://www.facebook.com/profile.php?id=100064196094573';

      let drainCall = 0;
      const packetRound0 = JSON.stringify({
        data: {
          node: {
            timeline_list_feed_units: {
              edges: [
                {
                  node: {
                    url: 'https://www.facebook.com/reel/555000111222',
                    creation_time: Math.floor(Date.parse('2026-12-20T08:00:00Z') / 1000),
                    actors: [{ id: '100064196094573', name: 'Target Page' }],
                    message: { text: 'Reel placeholder text' },
                    attachments: [{ media: { id: '555000111222', __typename: 'Video' } }],
                  },
                },
                {
                  node: {
                    post_id: '777888999',
                    url: 'https://www.facebook.com/posts/777888999',
                    creation_time: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
                    message: { text: 'Post without author yet' },
                  },
                },
              ],
            },
          },
        },
      });
      // Round 1: Reel upgrades to formal numeric ID 1885649242620321, AND post 777888999 gets late external author 999888777!
      const packetRound1 = JSON.stringify({
        data: {
          node: {
            timeline_list_feed_units: {
              edges: [
                {
                  node: {
                    post_id: '1885649242620321',
                    url: 'https://www.facebook.com/reel/555000111222',
                    creation_time: Math.floor(Date.parse('2026-12-20T08:00:00Z') / 1000),
                    actors: [{ id: '100064196094573', name: 'Target Page' }],
                    message: { text: 'Reel formal upgraded text' },
                    attachments: [{ media: { id: '555000111222', __typename: 'Video' } }],
                  },
                },
                {
                  node: {
                    post_id: '777888999',
                    url: 'https://www.facebook.com/permalink.php?story_fbid=777888999&id=999888777',
                    creation_time: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
                    actors: [{ id: '999888777', name: 'External Page' }],
                    message: { text: 'Late external evidence' },
                  },
                },
              ],
            },
          },
        },
      });

      const handle: PluginTabWorkerHandle = {
        profileId: 'p1',
        tabId: 1,
        windowId: 1,
        url: targetUrl,
        title: 'Target',
        workerKey: 'post-exporter-interceptor',
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T>(method: string): Promise<T> => {
          if (method === 'installInterceptor') {
            return { ok: true, patched: true, bufferedCount: 0 } as T;
          }
          if (method === 'readSsrAndGate') {
            return { url: targetUrl, title: 'Target', gate: { status: 'OK' }, scripts: [] } as T;
          }
          if (method === 'drainPackets') {
            drainCall += 1;
            if (drainCall === 1) {
              return {
                packets: [
                  {
                    seq: 1,
                    url: 'https://www.facebook.com/api/graphql/',
                    status: 200,
                    rawText: packetRound0,
                  },
                ],
                nextCursor: 1,
              } as T;
            }
            if (drainCall === 2) {
              return {
                packets: [
                  {
                    seq: 2,
                    url: 'https://www.facebook.com/api/graphql/',
                    status: 200,
                    rawText: packetRound1,
                  },
                ],
                nextCursor: 2,
              } as T;
            }
            return { packets: [], nextCursor: drainCall } as T;
          }
          if (method === 'scrollStep') {
            if (drainCall >= 2) {
              ac.abort('ITEM_TIMEOUT');
              throw Error('ITEM_TIMEOUT');
            }
            return {
              scrollY: drainCall * 1200,
              scrollHeight: 8000,
              viewportHeight: 900,
              inFlightRequests: 0,
            } as T;
          }
          return {} as T;
        },
      };

      const checkpointRounds: number[] = [];
      const res = await extractPlatformWithTabWorker({
        platform: 'facebook',
        mode: 'profile',
        targetUrl,
        dateFromMs: null,
        dateToMs: null,
        maxCount: 50,
        handle,
        signal: ac.signal,
        timing: { initialSettleMs: 0, scrollWaitMs: 0 },
        onCheckpoint: (snap) => {
          checkpointRounds.push(snap.round);
          store.saveItemCheckpoint({
            itemId: 'item_54',
            jobId: 'job_54',
            platform: 'facebook',
            targetUrl,
            round: snap.round,
            status: 'in_progress',
            resolvedTargetOwnerId: snap.resolvedTargetOwnerId ?? null,
            posts: snap.posts,
            attributionConflicts: snap.attributionConflicts ?? [],
          });
        },
      });

      expect(checkpointRounds).toEqual([0, 1]);
      expect(res.status).toBe('ERROR');
      expect(res.partialRecoverable).toBe(true);
      expect(res.errorCode).toBe('ITEM_TIMEOUT');
      // Formal Reel ID upgraded cleanly (no placeholder duplicate!) and external author isolated!
      expect(res.posts.map((p) => p.postId)).toEqual(['1885649242620321']);
      expect((res.attributionConflicts ?? []).map((p) => p.postId)).toEqual(['777888999']);

      // Simulate restart while checkpoint is still in_progress -> transitions cleanly to 'interrupted'
      store.markStaleRunningJobsStopped('模拟重启');
      const recovered = store.getItemCheckpoint('item_54');
      expect(recovered?.status).toBe('interrupted');
      expect(recovered?.posts.map((p) => p.postId)).toEqual(['1885649242620321']);
      expect(recovered?.attributionConflicts.map((p) => p.postId)).toEqual(['777888999']);
    } finally {
      try {
        s.close();
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('III.2: AI-only translation NEVER calls Google Translate even when Google service is online & AI Studio fails/partial/unavailable', async () => {
    let googleCalls = 0;
    let aiMode: 'missing' | 'no_ready' | 'partial' = 'missing';

    const makeHost = (): PluginHostSdk =>
      ({
        services: {
          getReadyProfileIds: async (svc: string) => {
            if (svc === 'google-translate') return ['prof_google_ready'];
            if (svc === 'ai-studio') return aiMode === 'no_ready' ? [] : ['prof_ai'];
            return [];
          },
        },
        capabilities: {
          list: () =>
            aiMode === 'missing'
              ? [{ id: 'chrome-ocr-translate:translate-text' }]
              : [
                  { id: 'chrome-ocr-translate:translate-text' },
                  { id: 'ai-studio-workbench:translate-batch' },
                ],
          invoke: async (cap: string) => {
            if (cap === 'chrome-ocr-translate:translate-text') {
              googleCalls += 1;
              return { status: 'OK', translatedText: 'GOOGLE_FORBIDDEN' };
            }
            if (cap === 'ai-studio-workbench:translate-batch') {
              return {
                status: 'PARTIAL',
                results: [
                  { status: 'OK', translatedText: '第一条译文' },
                  { status: 'ERROR', translatedText: '', error: 'partial miss' },
                ],
              };
            }
            return {};
          },
        },
      }) as unknown as PluginHostSdk;

    // 1. Missing AI capability
    aiMode = 'missing';
    const r1 = await translateBatchWithRouter({
      host: makeHost(),
      texts: ['hello', 'world'],
      targetLang: 'zh-CN',
      engine: 'ai-only',
      disallowGoogleFallback: true,
      context: 'post',
      availableCaps: new Set(['chrome-ocr-translate:translate-text']),
      shouldProbeCap: true,
      signal: new AbortController().signal,
    });
    expect(r1.engineUsed).toBe('none');
    expect(googleCalls).toBe(0);

    // 2. 0 ready AI Studio carriers
    aiMode = 'no_ready';
    const r2 = await translateBatchWithRouter({
      host: makeHost(),
      texts: ['hello', 'world'],
      targetLang: 'zh-CN',
      engine: 'ai-studio',
      disallowGoogleFallback: true,
      context: 'post',
      availableCaps: new Set([
        'chrome-ocr-translate:translate-text',
        'ai-studio-workbench:translate-batch',
      ]),
      shouldProbeCap: false,
      signal: new AbortController().signal,
    });
    expect(r2.engineUsed).toBe('none');
    expect(googleCalls).toBe(0);

    // 3. Partial AI result (2nd item empty) -> MUST NOT fall back to Google for missing index!
    aiMode = 'partial';
    const r3 = await translateBatchWithRouter({
      host: makeHost(),
      texts: ['hello', 'world'],
      targetLang: 'zh-CN',
      engine: 'ai-studio',
      disallowGoogleFallback: true,
      context: 'post',
      availableCaps: new Set([
        'chrome-ocr-translate:translate-text',
        'ai-studio-workbench:translate-batch',
      ]),
      shouldProbeCap: false,
      signal: new AbortController().signal,
    });
    expect(r3.translations).toEqual(['第一条译文', '']);
    expect(googleCalls).toBe(0);

    // 4. Even explicit engine='google' with disallowGoogleFallback=true is hard-blocked!
    const r4 = await translateBatchWithRouter({
      host: makeHost(),
      texts: ['hello'],
      targetLang: 'zh-CN',
      engine: 'google',
      disallowGoogleFallback: true,
      context: 'post',
      availableCaps: new Set([
        'chrome-ocr-translate:translate-text',
        'ai-studio-workbench:translate-batch',
      ]),
      shouldProbeCap: false,
      signal: new AbortController().signal,
    });
    expect(r4.engineUsed).toBe('none');
    expect(googleCalls).toBe(0);

    // 5. Full quick-import AI-only options + runEnrichmentPipeline
    const qiOpts = buildQuickImportUpdateOptions(180, 200, { translateWithAiOnly: true });
    expect(qiOpts.enrich.disallowGoogleFallback).toBe(true);
    expect(qiOpts.enrich.textTranslationEngine).toBe('ai-studio');
    const enr = await runEnrichmentPipeline({
      host: makeHost(),
      posts: [
        makeFakePost({ postId: '#p1', contentText: 'text 1' }),
        makeFakePost({ postId: '#p2', contentText: 'text 2' }),
      ],
      options: {
        ...qiOpts.enrich,
        ocrImages: false,
        translateOcr: false,
        transcribeAudio: false,
        rehostImages: false,
        autoEnrich: true,
        translateText: true,
        targetLang: 'zh-CN',
      },
      signal: new AbortController().signal,
    });
    expect(enr.posts[0]?.contentTextTranslated).toBe('第一条译文');
    expect(enr.posts[1]?.contentTextTranslated).toBe('');
    expect(googleCalls).toBe(0);
  });

  it('III.3: batch auto-create enforces cross-platform same-name disambiguation, empty-formula guard, row-shift guard, dual-window lock, lost-ACK recovery, bind-retry without duplicate file, stop & read-only', async () => {
    const dir = makeTempDir('wb-autocreate-');
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('tester@example.com');

    const s = openSqlite(dbPath);
    let s2: ReturnType<typeof openSqlite> | null = null;
    try {
      const libStore = new PostLibraryStore(s.db, { dataDir: dir });
      const qiStore = new PostLibraryGroupImportStore(s.db);
      const metrics = new LibraryRequestMetricsTracker();
      const directory = libStore.upsertDirectory({
        accountScope: scope,
        name: '测试母表',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MASTER_T/edit#gid=0',
        spreadsheetId: 'MASTER_T',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          targetNameZhHeader: '',
          platformHeader: '平台',
          avatarHeader: '',
          followersHeader: '',
          factionHeader: '',
          pageTypeHeader: '',
          subSheetLinkHeader: '子表链接',
          ratingHeader: '',
          notesHeader: '',
          collectorHeader: '',
          lastExportDateHeader: '最后导出日期',
          postCountHeader: '贴文数',
          reviewNotesHeader: '',
        },
      });

      // Seed Row 56 (FB "Susanna Min", unlinked) & Row 115 (IG "Susanna Min", already linked)
      libStore.replaceDirectoryPages({
        accountScope: scope,
        directoryId: directory.id,
        spreadsheetId: 'MASTER_T',
        sheetGid: 0,
        sheetName: '专页汇总',
        columnMapping: directory.columnMapping,
        pages: [
          {
            sheetRowNumber: 56,
            platform: 'facebook',
            pageName: 'Susanna Min',
            pageNameZh: '',
            pageUrl: 'https://www.facebook.com/profile.php?id=100044572473209',
            canonicalPageKey: 'facebook:facebook.com/profile.php?id=100044572473209',
            avatarUrl: '',
            followersRaw: '',
            followersCount: null,
            faction: '',
            pageType: '',
            subSheetUrl: '',
            subSheetSpreadsheetId: '',
            subSheetGid: null,
            subSheetTitle: '',
            subBindingSignature: '',
            rating: '',
            notes: '',
            collector: '',
            masterLastExportDate: '',
            masterPostCount: null,
            masterPostCountRaw: '',
            reviewNotes: '',
          },
          {
            sheetRowNumber: 115,
            platform: 'instagram',
            pageName: 'Susanna Min',
            pageNameZh: '',
            pageUrl: 'https://www.instagram.com/susannamin/',
            canonicalPageKey: 'instagram:instagram.com/susannamin',
            avatarUrl: '',
            followersRaw: '',
            followersCount: null,
            faction: '',
            pageType: '',
            subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_IG_115/edit#gid=0',
            subSheetSpreadsheetId: 'SUB_IG_115',
            subSheetGid: 0,
            subSheetTitle: '贴文库',
            subBindingSignature: 'SUB_IG_115:gid=0',
            rating: '',
            notes: '',
            collector: '',
            masterLastExportDate: '',
            masterPostCount: 12,
            masterPostCountRaw: '12',
            reviewNotes: '',
          },
        ],
        syncedAtMs: 1_000,
      });

      const allPages = libStore.listPages({ accountScope: scope, directoryId: directory.id });
      const row56 = allPages.find((p) => p.sheetRowNumber === 56)!;

      // 1. Cross-platform same-name disambiguation -> MUST become "Susanna Min · Facebook", NEVER reuse IG!
      const titlePlan = resolveAutoCreateSubSheetTitle({
        page: row56,
        allDirectoryPages: allPages,
        existingFolderTitles: ['Susanna Min'],
      });
      expect(titlePlan.planKind).toBe('same_name_disambiguated');
      expect(titlePlan.title).toBe('Susanna Min · Facebook');

      // In-memory mock Google Sheets server
      const masterCells = new Map<string, { formatted: string; formula: string }>();
      masterCells.set('56:0', {
        formatted: 'https://www.facebook.com/profile.php?id=100044572473209',
        formula: '',
      });
      masterCells.set('56:1', { formatted: '', formula: '' });
      masterCells.set('56:2', { formatted: '', formula: '' });
      masterCells.set('115:0', { formatted: 'https://www.instagram.com/susannamin/', formula: '' });
      masterCells.set('115:1', {
        formatted: 'https://docs.google.com/spreadsheets/d/SUB_IG_115/edit#gid=0',
        formula: '',
      });

      const createdSubRows = new Map<string, string[][]>();
      let createCalls = 0;
      let createFault: 'none' | 'lost_ack' | 'delay' = 'none';
      let bindFault: 'none' | 'lost_ack_unwritten' = 'none';

      const sheetsFacade: PluginGoogleSheetsFacade = {
        status: async () => ({
          authorized: true,
          authorizedEmail: 'tester@example.com',
          lastError: null,
        }),
        parseSpreadsheetId: (raw) => {
          const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw);
          return m?.[1] ?? raw;
        },
        getSpreadsheetMeta: async (id) => ({
          spreadsheetId: id,
          title: id === 'MASTER_T' ? '测试母表' : 'Susanna Min · Facebook',
          sheets: [
            {
              sheetId: 0,
              title: id === 'MASTER_T' ? '专页汇总' : '贴文库',
              rowCount: 200,
              columnCount: 20,
            },
          ],
        }),
        readHeaderRow: async (id) =>
          id === 'MASTER_T'
            ? ['专页链接', '子表链接', '贴文数']
            : [
                '贴文ID',
                '贴文链接',
                '发布时间',
                '缩略图',
                '点赞',
                '留言',
                '分享',
                '观看',
                '贴文信息',
                '贴文信息翻译',
                '图片文字',
                '图片翻译',
                '音频转写',
                '音频翻译',
                '类型',
                '来源',
                '作者ID',
              ],
        readSheetValues: async () => ({ formulaRows: [], formattedRows: [] }),
        readRanges: async (id, ranges, opts) => {
          const isFormula = opts?.renderOption === 'FORMULA';
          const isRows = opts?.majorDimension !== 'COLUMNS';
          const masterHeaders = ['专页链接', '子表链接', '贴文数'];
          const subHeaders = [
            '贴文ID',
            '贴文链接',
            '发布时间',
            '缩略图',
            '点赞',
            '留言',
            '分享',
            '观看',
            '贴文信息',
            '贴文信息翻译',
            '图片文字',
            '图片翻译',
            '音频转写',
            '音频翻译',
            '类型',
            '来源',
            '作者ID',
          ];
          return ranges.map((r) => {
            if (/!(?:[A-Z]+)?1:(?:[A-Z]+)?2$/.test(r) || (isRows && /!1:2$/.test(r))) {
              return [id === 'MASTER_T' ? masterHeaders : subHeaders];
            }
            const m = /!([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(r);
            const colToIdx = (col: string): number => {
              let idx = 0;
              for (const ch of col) idx = idx * 26 + (ch.charCodeAt(0) - 64);
              return idx - 1;
            };
            const colStart = m?.[1] ? colToIdx(m[1]) : 0;
            const colEnd = m?.[3] ? colToIdx(m[3]) : colStart;
            const rStart = Number(m?.[2] ?? 1);
            if (id === 'MASTER_T') {
              const rEnd = m?.[4] ? Number(m[4]) : 115;
              const cols: string[][] = [];
              for (let c = colStart; c <= colEnd; c += 1) {
                const colVals: string[] = [];
                for (let row = rStart; row <= rEnd; row += 1) {
                  const cell = masterCells.get(`${row}:${c}`);
                  colVals.push(
                    isFormula ? cell?.formula || cell?.formatted || '' : cell?.formatted || '',
                  );
                }
                cols.push(colVals);
              }
              return cols;
            }
            const rows = createdSubRows.get(id) ?? [];
            const rEnd = m?.[4] ? Number(m[4]) : Math.max(rStart, rows.length + 1);
            const cols: string[][] = [];
            for (let c = colStart; c <= colEnd; c += 1) {
              const colVals: string[] = [];
              for (let row = rStart; row <= rEnd; row += 1) {
                colVals.push(rows[row - 2]?.[c] ?? '');
              }
              cols.push(colVals);
            }
            return cols;
          });
        },
        ensureSheetTab: async () => ({ sheetId: 0, created: false }),
        createSpreadsheet: async (input) => {
          createCalls += 1;
          if (createFault === 'lost_ack') {
            throw Error('ETIMEDOUT_LOST_ACK');
          }
          if (createFault === 'delay') {
            await new Promise((r) => setTimeout(r, 30));
          }
          const newId = `SUB_NEW_${createCalls}_${randomUUID().slice(0, 4)}`;
          createdSubRows.set(newId, []);
          return {
            spreadsheetId: newId,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${newId}/edit#gid=0`,
            title: input.title,
            firstSheetId: 0,
            firstSheetName: '贴文库',
            copiedFromTemplate: false,
          };
        },
        appendRows: async (id, _sheet, rows) => {
          const list = createdSubRows.get(id) ?? [];
          for (const r of rows) list.push(r.map((cell) => cell ?? ''));
          createdSubRows.set(id, list);
        },
        batchUpdateCells: async (id, _sheet, updates) => {
          if (id === 'MASTER_T' && bindFault === 'lost_ack_unwritten') {
            throw Error('SOCKET_HANGUP_MASTER_BIND');
          }
          if (id === 'MASTER_T') {
            for (const u of updates) {
              masterCells.set(`${u.rowNumber}:${u.colIndex}`, { formatted: u.value, formula: '' });
            }
          }
        },
      };

      const rawHost = { googleSheets: sheetsFacade } as unknown as PluginHostSdk;

      // 2. Read-only protection: sandbox disabled -> 0 files created!
      const readOnlySandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: false,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 't***@example.com',
        masterSpreadsheetId: 'MASTER_T',
        masterSheetGid: 0,
        allowedSubSheets: [],
        allowAutoCreateSubSheet: false,
        label: '只读',
      });
      const roRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox: readOnlySandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_ro',
        memberId: 'mem_ro',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
      });
      expect(roRes.outcome).toBe('failed');
      expect(createCalls).toBe(0);

      // Enable sandbox with auto-create allowed
      const sandbox = new Stage2ASandboxGuard(dir, {
        version: 1,
        enabled: true,
        allowedAccountScope: scope,
        allowedAccountEmailMasked: 't***@example.com',
        masterSpreadsheetId: 'MASTER_T',
        masterSheetGid: 0,
        allowedSubSheets: [],
        allowAutoCreateSubSheet: true,
        subSheetFolderId: 'FOLDER_TEST',
        label: '测试副本',
      });

      // 3. Zero new posts -> zero_new_skipped, 0 files created!
      const zeroRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_zero',
        memberId: 'mem_zero',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [],
      });
      expect(zeroRes.outcome).toBe('zero_new_skipped');
      expect(createCalls).toBe(0);

      // 4. Empty-formula cell (=IF(A56="","","")) -> MUST block with MASTER_SUBSHEET_FORMULA_PROTECTED, 0 files created!
      masterCells.set('56:1', { formatted: '', formula: '=IF(A56="","","")' });
      const formulaCheck = await verifyMasterCellSafeForAutoBind({
        readHost: rawHost,
        directory,
        masterSheetGid: 0,
        page: row56,
      });
      expect(formulaCheck.ok).toBe(false);
      expect(formulaCheck.reasonCode).toBe('MASTER_SUBSHEET_FORMULA_PROTECTED');
      masterCells.set('56:1', { formatted: '', formula: '' });

      // 5. Row insert/reorder -> live URL at row 56 changed -> MASTER_ROW_SHIFTED, 0 files created!
      masterCells.set('56:0', {
        formatted: 'https://www.facebook.com/profile.php?id=9999999',
        formula: '',
      });
      const shiftCheck = await verifyMasterCellSafeForAutoBind({
        readHost: rawHost,
        directory,
        masterSheetGid: 0,
        page: row56,
      });
      expect(shiftCheck.ok).toBe(false);
      expect(shiftCheck.reasonCode).toBe('MASTER_ROW_SHIFTED');
      masterCells.set('56:0', {
        formatted: 'https://www.facebook.com/profile.php?id=100044572473209',
        formula: '',
      });

      // 6. Stop before create -> 0 files created!
      const stopRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_stop',
        memberId: 'mem_stop',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
        isControlAborted: () => true,
      });
      expect(stopRes.outcome).toBe('stopped');
      expect(createCalls).toBe(0);

      // 7. Create lost-ACK -> pending_review (create_unknown), NEVER auto-recreates!
      createFault = 'lost_ack';
      const lostRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_lost',
        memberId: 'mem_lost',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
      });
      expect(lostRes.outcome).toBe('pending_review');
      expect(lostRes.provision?.status).toBe('create_unknown');
      expect(createCalls).toBe(1);
      // Retrying while create_unknown MUST stay pending_review with 0 extra creates!
      createFault = 'none';
      const retryLostRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_lost',
        memberId: 'mem_lost',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
      });
      expect(retryLostRes.outcome).toBe('pending_review');
      expect(createCalls).toBe(1);
      // Clear that synthetic lost-ack provision to test bind-failure + dual-window concurrency
      qiStore.getProvisionStore().updateProvision(lostRes.provision!.id, { status: 'failed' });

      // 8. Bind failure + restart recovery -> creates ONCE, retains createdSpreadsheetId, resume ONLY binds (0 duplicate files!)
      bindFault = 'lost_ack_unwritten';
      const bindFailRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore,
        provisionStore: qiStore.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_bind_recover',
        memberId: 'mem_bind_recover',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
      });
      expect(bindFailRes.outcome).toBe('pending_review');
      expect(bindFailRes.provision?.status).toBe('binding_unknown');
      expect(bindFailRes.createdSpreadsheetId).toBeTruthy();
      const firstCreatedId = bindFailRes.createdSpreadsheetId!;
      expect(createCalls).toBe(2);

      // Reopen SQLite (simulating restart) and resume -> MUST reuse firstCreatedId with 0 extra createSpreadsheet calls!
      s.close();
      bindFault = 'none';
      s2 = openSqlite(dbPath);
      const libStore2 = new PostLibraryStore(s2.db, { dataDir: dir });
      const qiStore2 = new PostLibraryGroupImportStore(s2.db);
      const resumeRes = await executeAutoCreateSubSheetForPage({
        rawHost,
        libraryStore: libStore2,
        provisionStore: qiStore2.getProvisionStore(),
        sandbox,
        metrics,
        accountScope: scope,
        directory,
        masterSheetGid: 0,
        jobId: 'job_bind_recover',
        memberId: 'mem_bind_recover',
        page: row56,
        plannedTitle: titlePlan.title,
        planKind: titlePlan.planKind,
        newPosts: [makeFakePost({ postId: '#p56_1', authorId: '100044572473209' })],
      });
      expect(resumeRes.outcome).toBe('completed');
      expect(resumeRes.createdSpreadsheetId).toBe(firstCreatedId);
      expect(createCalls).toBe(2); // ZERO duplicate files!
      expect(masterCells.get('56:1')?.formatted).toContain(firstCreatedId);
      expect(masterCells.get('56:1')?.formatted).toContain('#gid=0');
      expect(masterCells.get('56:2')?.formatted).toBe('1');
      // Row 115 IG link untouched!
      expect(masterCells.get('115:1')?.formatted).toBe(
        'https://docs.google.com/spreadsheets/d/SUB_IG_115/edit#gid=0',
      );

      // 9. Dual-window concurrency lock on same unlinked page -> only ONE succeeds, second gets CONCURRENT_WRITE_LOCKED!
      masterCells.set('56:1', { formatted: '', formula: '' });
      masterCells.set('56:2', { formatted: '', formula: '' });
      createFault = 'delay';
      const [w1, w2] = await Promise.all([
        executeAutoCreateSubSheetForPage({
          rawHost,
          libraryStore: libStore2,
          provisionStore: qiStore2.getProvisionStore(),
          sandbox,
          metrics,
          accountScope: scope,
          directory,
          masterSheetGid: 0,
          jobId: 'job_dual_1',
          memberId: 'mem_dual_1',
          page: row56,
          plannedTitle: titlePlan.title,
          planKind: titlePlan.planKind,
          newPosts: [makeFakePost({ postId: '#p56_dual', authorId: '100044572473209' })],
        }),
        executeAutoCreateSubSheetForPage({
          rawHost,
          libraryStore: libStore2,
          provisionStore: qiStore2.getProvisionStore(),
          sandbox,
          metrics,
          accountScope: scope,
          directory,
          masterSheetGid: 0,
          jobId: 'job_dual_2',
          memberId: 'mem_dual_2',
          page: row56,
          plannedTitle: titlePlan.title,
          planKind: titlePlan.planKind,
          newPosts: [makeFakePost({ postId: '#p56_dual', authorId: '100044572473209' })],
        }),
      ]);
      const outcomes = [w1.outcome, w2.outcome].sort();
      expect(outcomes).toEqual(['completed', 'conflict']);
      expect(createCalls).toBe(3); // ONLY ONE of the two windows created a file!
    } finally {
      try {
        s.close();
      } catch {}
      try {
        s2?.close();
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('III.4: non-numeric vanity Facebook URL binds verified numeric ID (never nickname), keeps outer reshare, and isolates external author #1454645810166106', () => {
    const vanityUrl = 'https://www.facebook.com/JaSengTawngOfficial';
    const acc = createFbStreamAccumulator(vanityUrl, 'profile');

    // Packet 1: profile entity with matching vanity slug -> verified owner numeric ID 100063593596236
    // PLUS a fake lookalike entity with ONLY matching nickname (different vanity) -> MUST be ignored!
    acc.ingestNdjsonText(
      JSON.stringify({
        data: {
          profile: {
            id: '100063593596236',
            name: 'Ja Seng Tawng',
            vanity: 'JaSengTawngOfficial',
            url: 'https://www.facebook.com/JaSengTawngOfficial',
          },
          lookalike: {
            id: '998877665544332',
            name: 'Ja Seng Tawng',
            vanity: 'SomeoneElse',
            url: 'https://www.facebook.com/SomeoneElse',
          },
        },
      }),
    );

    const resolvedOwnerId = acc.getResolvedTargetOwnerId();
    expect(resolvedOwnerId).toBe('100063593596236');

    const ownPost = makeFakePost({
      postId: '#122190000000001',
      postUrl: 'https://www.facebook.com/JaSengTawngOfficial/posts/pfbid0own1',
      authorId: '100063593596236',
      authorName: 'Ja Seng Tawng',
      originType: '原创贴',
    });
    const outerReshare = makeFakePost({
      postId: '#122190000000002',
      postUrl:
        'https://www.facebook.com/permalink.php?story_fbid=122190000000002&id=100063593596236',
      authorId: '100063593596236',
      authorName: 'Ja Seng Tawng',
      originType: '转贴',
      contentText: '',
    });
    const externalPost = makeFakePost({
      postId: '#1454645810166106',
      postUrl:
        'https://www.facebook.com/permalink.php?story_fbid=1454645810166106&id=998877665544332',
      authorId: '998877665544332',
      authorName: 'Ja Seng Tawng', // Same nickname — MUST NOT fool attribution!
      originType: '原创贴',
    });

    const part = partitionFacebookProfileCandidates(
      [ownPost, outerReshare, externalPost],
      vanityUrl,
      resolvedOwnerId,
    );
    expect(part.accepted.map((p) => p.postId)).toEqual(['#122190000000001', '#122190000000002']);
    expect(part.attributionConflicts.map((c) => c.post.postId)).toEqual(['#1454645810166106']);

    // Also verify planSinglePageSubSheetWrite uses resolvedTargetOwnerId identically
    const plan = planSinglePageSubSheetWrite({
      snapshot: {
        spreadsheetId: 'SUB_52',
        sheetGid: 0,
        sheetTitle: '贴文库',
        rowCount: 100,
        columnCount: 17,
        dataStartRow: 2,
        lastPopulatedRow: 1,
        headers: ['贴文ID', '贴文链接', '贴文信息', '作者ID'],
        headerSignature: 'sig52',
        columnsByKey: new Map([
          ['postId', { key: 'postId', colIndex: 0, header: '贴文ID' }],
          ['postUrl', { key: 'postUrl', colIndex: 1, header: '贴文链接' }],
          ['contentText', { key: 'contentText', colIndex: 2, header: '贴文信息' }],
          ['authorId', { key: 'authorId', colIndex: 3, header: '作者ID' }],
        ]),
        ambiguousColumnKeys: new Set(),
        orderedColumns: [
          { key: 'postId', colIndex: 0, header: '贴文ID' },
          { key: 'postUrl', colIndex: 1, header: '贴文链接' },
          { key: 'contentText', colIndex: 2, header: '贴文信息' },
          { key: 'authorId', colIndex: 3, header: '作者ID' },
        ],
        extraMirrorCols: { topicCategory: -1, reviewNotes: -1 },
        maxColIndex: 3,
        rowsByNumber: new Map(),
        exactIdCounts: new Map(),
        uniqueRowByExactId: new Map(),
        rowsByNormUrl: new Map(),
        uniqueExactPostCount: 0,
      },
      incomingPosts: [ownPost, outerReshare, externalPost],
      duplicatePolicy: 'skip',
      accountScope: 'scope52',
      pageId: 'pg52',
      subBindingSignature: 'SUB_52:gid=0',
      targetPageUrl: vanityUrl,
      resolvedTargetOwnerId: resolvedOwnerId,
    });
    expect(plan.plannedAppends.map((a) => a.postId)).toEqual([
      '#122190000000001',
      '#122190000000002',
    ]);
    expect(plan.conflicts.map((c) => c.postId)).toEqual(['#1454645810166106']);
    expect(plan.conflicts[0]?.kind).toBe('PAGE_ATTRIBUTION_CONFLICT');
  });
});
