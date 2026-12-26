import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import {
  PluginManifestSchema,
  type PluginHostSdk,
  type PluginSqliteDatabase,
  type PluginSqliteStatement,
  type PluginTabWorkerEnsureOptions,
  type PluginTabWorkerHandle,
  type UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { PostExporterJobRunner } from '../plugins/post-exporter/server/job-runner.js';
import {
  createFacebookAdapter,
  detectFbSecurityGate,
} from '../plugins/post-exporter/server/adapters/fb-adapter.js';
import { classifyFacebookGate } from '../plugins/post-exporter/shared/fb-gate-rules.js';
import { detectPlatformGate } from '../plugins/post-exporter/browser/_gates.js';
import {
  createFbStreamAccumulator,
  evaluateDateWindowAndEarlyStop,
  filterPostsForTargetUrl,
  parseFbPayloads,
  type ParsedFbPost,
} from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import {
  evaluateFacebookPagePostAttribution,
  extractFacebookPageNumericId,
  extractFacebookPostUrlOwnerNumericId,
  partitionFacebookProfileCandidates,
} from '../plugins/post-exporter/shared/fb-page-attribution.js';
import {
  formatLocalDateTimeYmdHm,
  formatPostsAsTsv,
  formatPostsAsUtf8BomCsv,
} from '../plugins/post-exporter/server/export-formatter.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { STANDARD_17_COLUMNS } from '../plugins/post-exporter/server/types.js';

interface Stage0Fixture {
  pageStoryAndStream: {
    ndjsonChunks: unknown[];
  };
  groupStorySsr: {
    scriptJson: unknown;
  };
  reelSsrScripts: {
    videoScript: unknown;
    feedbackScript: unknown;
    storyScript: unknown;
  };
}

function loadStage0Fixture(): Stage0Fixture {
  const fixturePath = path.resolve(process.cwd(), 'tests', 'fixtures', 'fb-stage0-samples.json');
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as Stage0Fixture;
}

function openTestSqlite(dbPath: string): PluginSqliteDatabase {
  const raw = new DatabaseSync(dbPath);
  const wrap = (stmt: ReturnType<DatabaseSync['prepare']>): PluginSqliteStatement => ({
    run: (...params) => stmt.run(...(params as Array<string | number | null | Uint8Array>)),
    get: (...params) =>
      stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
        Record<string, unknown> | undefined,
    all: (...params) =>
      stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
        Record<string, unknown>
      >,
  });
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => wrap(raw.prepare(sql)),
    close: () => raw.close(),
  };
}

describe('post-exporter manifest & Stage 0 Facebook packet parser', () => {
  it('validates plugin.manifest.json strictly against PluginManifestSchema', () => {
    const manifestPath = path.resolve(
      process.cwd(),
      'plugins',
      'post-exporter',
      'plugin.manifest.json',
    );
    const parsed = PluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    expect(parsed.id).toBe('post-exporter');
    expect(parsed.sdkVersion).toBe('1');
    expect(parsed.permissions).toContain('browser:tab-worker');
    expect(parsed.capabilities.map((c) => c.id)).toEqual([
      'post-exporter:export',
      'post-exporter:export-query',
      'post-exporter:directory-batch',
      'post-exporter:backfill',
    ]);
  });

  it('parses real Stage 0 Facebook Page GraphQL NDJSON stream', () => {
    const fixture = loadStage0Fixture();
    const acc = createFbStreamAccumulator('https://www.facebook.com/myanmarworship', 'profile');
    for (const chunk of fixture.pageStoryAndStream.ndjsonChunks) {
      acc.ingestNdjsonText(JSON.stringify(chunk));
    }
    const posts = acc.finalize();
    expect(posts.length).toBe(1);
    const post = posts[0];
    expect(post).toBeDefined();
    if (!post) return;
    expect(post.postId).toBe('1617954300367859');
    expect(post.postUrl).toBe('https://www.facebook.com/reel/1690880363056587/');
    expect(post.publishedAtEpochMs).toBe(1796265039 * 1000);
    expect(post.likesCount).toBe(33);
    expect(post.commentsCount).toBe(4);
    expect(post.sharesCount).toBe(6);
    expect(post.contentText).toContain('Arise And Shine | Challenge #43');
    expect(post.authorId).toBe('100064599135258');
    expect(post.postType).toBe('短视频');
    expect(post.imageUrls.length).toBeGreaterThan(0);
  });

  it('parses real Stage 0 Facebook Group SSR script JSON including nested fb_shorts_story message', () => {
    const fixture = loadStage0Fixture();
    const acc = createFbStreamAccumulator(
      'https://www.facebook.com/groups/1072811415396195/posts/1152812780729391/',
      'single',
    );
    acc.ingestSsrScriptText(JSON.stringify(fixture.groupStorySsr.scriptJson));
    const posts = acc.finalize();
    expect(posts.length).toBe(1);
    const post = posts[0];
    expect(post).toBeDefined();
    if (!post) return;
    expect(post.postId).toBe('1152812780729391');
    expect(post.publishedAtEpochMs).toBe(1796281715 * 1000);
    expect(post.contentText).toContain('Mr Viber');
    expect(post.authorId).toBe('61590466150878');
    expect(post.originType).toBe('原创贴');
    expect(post.postType).toBe('短视频');
    expect(post.likesCount).toBe(0);
    expect(post.commentsCount).toBe(0);
    expect(post.sharesCount).toBe(0);
  });

  it('merges Reel 942202521847225 videoScript + feedbackScript (likers=105) + storyScript across SSR blocks', () => {
    const fixture = loadStage0Fixture();
    const acc = createFbStreamAccumulator(
      'https://www.facebook.com/reel/942202521847225/',
      'single',
    );
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.videoScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.feedbackScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.storyScript));

    const posts = acc.finalize();
    expect(posts.length).toBe(1);
    const reel = posts[0];
    expect(reel).toBeDefined();
    if (!reel) return;
    expect(reel.postId).toBe('1553722560124367');
    expect(reel.postUrl).toBe('https://www.facebook.com/reel/942202521847225/');
    expect(reel.publishedAtEpochMs).toBe(1791167457 * 1000);
    expect(reel.likesCount).toBe(105);
    expect(reel.commentsCount).toBe(20);
    expect(reel.sharesCount).toBe(13);
    expect(reel.contentText).toContain('ထပါ၊ လင်းပါ');
    expect(reel.originType).toBe('原创贴');
    expect(reel.postType).toBe('短视频');
    expect(reel.authorId).toBe('100064599135258');
    expect(reel.imageUrls.length).toBeGreaterThan(0);
  });

  it('filters single/batch posts to target URL and drops suggested unrelated Reels', () => {
    const fixture = loadStage0Fixture();
    const acc = createFbStreamAccumulator(
      'https://www.facebook.com/reel/942202521847225/',
      'single',
    );
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.videoScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.feedbackScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.storyScript));
    acc.ingestNdjsonText(JSON.stringify(fixture.pageStoryAndStream.ndjsonChunks[0]));

    const all = acc.finalize();
    expect(all.length).toBe(2);

    const matchedReel = filterPostsForTargetUrl(
      all,
      'https://www.facebook.com/reel/942202521847225/',
    );
    expect(matchedReel.length).toBe(1);
    expect(matchedReel[0]?.postUrl).toContain('942202521847225');

    const fallbackFirst = filterPostsForTargetUrl(
      all,
      'https://www.facebook.com/share/v/opaqueToken123/',
    );
    expect(fallbackFirst.length).toBe(1);
    expect(fallbackFirst[0]?.postId).toBe(all[0]?.postId);
  });

  it('implements pinned-post tolerant date early-stop (>= 5 consecutive non-pinned older posts)', () => {
    const makePost = (id: string, epochMs: number, isPinned = false): ParsedFbPost => ({
      platform: 'facebook',
      postId: id,
      postUrl: `https://www.facebook.com/posts/${id}`,
      publishedAtIso: new Date(epochMs).toISOString(),
      publishedAtEpochMs: epochMs,
      imageUrls: [],
      hostedImageUrl: null,
      likesCount: 0,
      commentsCount: 0,
      sharesCount: 0,
      viewsCount: null,
      contentText: id,
      contentTextTranslated: '',
      ocrText: '',
      ocrTextTranslated: '',
      audioText: '',
      audioTextTranslated: '',
      postType: '纯文本',
      originType: '原创贴',
      editedStatus: '未改贴',
      authorId: '10001',
      authorName: 'Test',
      sourceType: 'profile',
      sourceUrl: 'https://www.facebook.com/test',
      rawPacketSource: 'test',
      capturedAtMs: Date.now(),
      isPinned,
      feedbackId: null,
      aliasIds: [id],
    });

    const dateFromMs = Date.UTC(2026, 10, 10, 0, 0, 0);
    const dateToMs = Date.UTC(2026, 10, 20, 23, 59, 59);
    const older = Date.UTC(2026, 10, 1, 12, 0, 0);
    const inRange = Date.UTC(2026, 10, 15, 12, 0, 0);
    const tooNew = Date.UTC(2026, 10, 25, 12, 0, 0);

    // Pinned old post + 1 in-range + 4 older non-pinned -> must NOT stop early yet
    const batch1 = [
      makePost('pinned_old', older, true),
      makePost('too_new', tooNew, false),
      makePost('valid_1', inRange, false),
      makePost('old_1', older, false),
      makePost('old_2', older, false),
      makePost('old_3', older, false),
      makePost('old_4', older, false),
    ];
    const res1 = evaluateDateWindowAndEarlyStop(batch1, dateFromMs, dateToMs);
    expect(res1.accepted.map((p) => p.postId)).toEqual(['valid_1']);
    expect(res1.shouldStopEarly).toBe(false);
    expect(res1.state.consecutiveOlderNonPinned).toBe(4);

    // An in-range post resets consecutive count, then 5 older non-pinned trigger early stop
    const batch2 = [
      makePost('valid_2', inRange, false),
      makePost('old_a', older, false),
      makePost('old_b', older, false),
      makePost('old_c', older, false),
      makePost('old_d', older, false),
      makePost('old_e', older, false),
      makePost('valid_after_stop', inRange, false),
    ];
    const res2 = evaluateDateWindowAndEarlyStop(batch2, dateFromMs, dateToMs, res1.state);
    expect(res2.accepted.map((p) => p.postId)).toEqual(['valid_2']);
    expect(res2.shouldStopEarly).toBe(true);
  });

  it('detects Facebook checkpoint, captcha, and login walls with zero bypass', () => {
    expect(detectFbSecurityGate('https://www.facebook.com/checkpoint/?next', '').status).toBe(
      'VERIFICATION_REQUIRED',
    );
    expect(
      detectFbSecurityGate('https://www.facebook.com/', 'Please solve g-recaptcha').status,
    ).toBe('VERIFICATION_REQUIRED');
    expect(detectFbSecurityGate('https://www.facebook.com/login/', '您必须登录').status).toBe(
      'LOGIN_REQUIRED',
    );
    expect(
      detectFbSecurityGate('https://www.facebook.com/reel/942202521847225/', 'Normal').status,
    ).toBe('OK');
  });

  it('formats exact 17-column TSV and UTF-8 BOM CSV with Burmese multiline quoting', () => {
    const fixture = loadStage0Fixture();
    const acc = createFbStreamAccumulator(
      'https://www.facebook.com/reel/942202521847225/',
      'single',
    );
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.videoScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.feedbackScript));
    acc.ingestSsrScriptText(JSON.stringify(fixture.reelSsrScripts.storyScript));
    const reel = acc.finalize()[0];
    expect(reel).toBeDefined();
    if (!reel) return;

    const enrichedReel: UnifiedPostRecord = {
      ...reel,
      hostedImageUrl: 'https://i.gyazo.com/sample-reel.jpg',
      contentTextTranslated: '崛起，闪耀——挑战（35）',
    };

    const tsv = formatPostsAsTsv([enrichedReel], STANDARD_17_COLUMNS);
    const tsvFirstLine = tsv.split('\n')[0] ?? '';
    expect(tsvFirstLine.split('\t')).toEqual(STANDARD_17_COLUMNS.map((c) => c.header));
    expect(tsv).toContain('#1553722560124367');
    expect(tsv).toContain('#100064599135258');
    expect(tsv).toContain('https://i.gyazo.com/sample-reel.jpg');
    expect(tsv).toContain(formatLocalDateTimeYmdHm(reel.publishedAtEpochMs));
    expect(tsv).toContain('\t/\t');

    const csv = formatPostsAsUtf8BomCsv([enrichedReel], STANDARD_17_COLUMNS);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('"ထပါ၊ လင်းပါ _စိန်ခေါ်ခြင်း (၃၅)\n');
  });

  it('preserves existing enrichment columns on SQLite UNIQUE(platform, post_id) upsert', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-post-exporter-'));
    const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
    try {
      const store = new PostExporterStore(db);
      const base: UnifiedPostRecord = {
        platform: 'facebook',
        postId: '1553722560124367',
        postUrl: 'https://www.facebook.com/reel/942202521847225/',
        publishedAtIso: new Date(1791167457 * 1000).toISOString(),
        publishedAtEpochMs: 1791167457 * 1000,
        imageUrls: ['https://example.com/orig.jpg'],
        hostedImageUrl: 'https://i.gyazo.com/cached.jpg',
        likesCount: 105,
        commentsCount: 20,
        sharesCount: 13,
        viewsCount: null,
        contentText: 'ထပါ၊ လင်းပါ',
        contentTextTranslated: '崛起，闪耀',
        ocrText: 'OCR 原文',
        ocrTextTranslated: 'OCR 译文',
        audioText: '',
        audioTextTranslated: '',
        postType: '短视频',
        originType: '原创贴',
        editedStatus: '未改贴',
        authorId: '100064599135258',
        authorName: 'MWM',
        sourceType: 'single',
        sourceUrl: 'https://www.facebook.com/reel/942202521847225/',
        rawPacketSource: 'fb_ssr_script',
        capturedAtMs: Date.now(),
      };
      store.upsertPost(base, 'job_1');

      const reScrapedWithoutEnrich: UnifiedPostRecord = {
        ...base,
        hostedImageUrl: null,
        likesCount: 110,
        contentTextTranslated: '',
        ocrText: '',
        ocrTextTranslated: '',
      };
      const merged = store.upsertPost(reScrapedWithoutEnrich, 'job_2');
      expect(merged.likesCount).toBe(110);
      expect(merged.hostedImageUrl).toBe('https://i.gyazo.com/cached.jpg');
      expect(merged.contentTextTranslated).toBe('崛起，闪耀');
      expect(merged.ocrText).toBe('OCR 原文');
      expect(merged.ocrTextTranslated).toBe('OCR 译文');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('releases crawl workboard reservation before invoking chrome-ocr-translate enrichment', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-post-exporter-runner-'));
    const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
    const callOrder: string[] = [];
    let reserved = false;
    try {
      const store = new PostExporterStore(db);
      const mockHost = {
        pluginId: 'post-exporter',
        pluginVersion: '1.0.0',
        dataDir: tmpDir,
        signal: new AbortController().signal,
        storage: { openSqlite: () => db },
        profiles: {
          list: async () => [
            {
              id: 'p-1',
              displayName: '004',
              alias: 'Chrome p1',
              browserName: '004',
              groupId: null,
              online: true,
              readyForTasks: true,
              supportsAgentBrowser: true,
              account: { state: 'logged-in', id: '1', name: 'Nway', identityType: 'personal' },
            },
          ],
        },
        workboard: {
          getBrowserConcurrency: () => 2,
          createPool: <Item>(initialItems: readonly Item[] = []) => {
            const queue = [...initialItems];
            return {
              enqueue: (more: readonly Item[]) => {
                queue.push(...more);
                return more.length;
              },
              claimNext: () => queue.shift(),
              requeue: (it: Item) => queue.push(it),
              remaining: () => queue.length,
              totalAdded: () => queue.length,
            };
          },
          sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
          tryReserve: async (ids: readonly string[]) => {
            reserved = true;
            callOrder.push(`tryReserve:${ids.join(',')}`);
            return { reservedIds: [...ids], busyIds: [] };
          },
          releaseReservation: (ids: readonly string[]) => {
            reserved = false;
            callOrder.push(`releaseReservation:${ids.join(',')}`);
          },
          runSoldier: async <R>(
            carrierId: string,
            work: (ctx: {
              carrierId: string;
              signal: AbortSignal;
              permitHeld: boolean;
            }) => Promise<R>,
          ) => {
            const value = await work({
              carrierId,
              signal: new AbortController().signal,
              permitHeld: true,
            });
            return { ok: true as const, value };
          },
          acquireCarrierSlotAndLaunch: async () => () => {},
        },
        browser: {
          withSession: async (
            _opts: unknown,
            fn: (session: {
              profileId: string;
              signal: AbortSignal;
              page: never;
              guard: () => void;
              onResponse: () => () => void;
              captureScreenshot: () => Promise<Uint8Array>;
            }) => Promise<unknown>,
          ) => {
            callOrder.push('withSession');
            return await fn({
              profileId: 'p-1',
              signal: new AbortController().signal,
              page: {} as never,
              guard: () => {},
              onResponse: () => () => {},
              captureScreenshot: async () => new Uint8Array(),
            });
          },
        },
        googleSheets: {} as PluginHostSdk['googleSheets'],
        imageHost: { uploadDataUrlOrUrl: async () => null },
        capabilities: {
          register: () => {},
          list: () => [],
          invoke: async (capId: string) => {
            callOrder.push(`invoke:${capId}:reserved=${reserved}`);
            return {
              status: 'OK',
              results: [{ status: 'OK', translatedText: '崛起，闪耀' }],
            };
          },
        },
        http: { registerRoute: () => {} },
        events: { emit: () => {} },
        execution: { setParticipant: () => {} },
        log: () => {},
      } as unknown as PluginHostSdk;

      const runner = new PostExporterJobRunner(mockHost, store, {
        facebook: {
          platform: 'facebook',
          enabled: true,
          extract: async () => ({
            status: 'OK',
            posts: [
              {
                platform: 'facebook',
                postId: '1553722560124367',
                postUrl: 'https://www.facebook.com/reel/942202521847225/',
                publishedAtIso: '2026-10-05T02:30:57.000Z',
                publishedAtEpochMs: 1791167457000,
                imageUrls: [],
                hostedImageUrl: null,
                likesCount: 105,
                commentsCount: 20,
                sharesCount: 13,
                viewsCount: null,
                contentText: 'ထပါ၊ လင်းပါ',
                contentTextTranslated: '',
                ocrText: '',
                ocrTextTranslated: '',
                audioText: '',
                audioTextTranslated: '',
                postType: '短视频',
                originType: '原创贴',
                editedStatus: '无法识别',
                authorId: '100064599135258',
                authorName: 'MWM',
                sourceType: 'single',
                sourceUrl: 'https://www.facebook.com/reel/942202521847225/',
                rawPacketSource: 'fb_ssr_script',
                capturedAtMs: Date.now(),
              },
            ],
            warnings: [],
          }),
        },
      });

      const started = await runner.createAndStartJob({
        platform: 'facebook',
        mode: 'single',
        urls: ['https://www.facebook.com/reel/942202521847225/'],
        maxCount: 1,
        profileIds: ['p-1'],
        enrich: {
          rehostImages: false,
          translateText: true,
          ocrImages: false,
          translateOcr: false,
          targetLang: 'zh-CN',
        },
        presetId: 'standard-17',
      });

      for (let i = 0; i < 40; i++) {
        const cur = store.getJob(started.job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalPosts = store.listPosts({ jobId: started.job.id });
      expect(finalPosts[0]?.contentTextTranslated).toBe('崛起，闪耀');
      expect(callOrder).toEqual([
        'tryReserve:p-1',
        'withSession',
        'releaseReservation:p-1',
        'invoke:chrome-ocr-translate:translate-text:reserved=false',
      ]);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs lockless single-ephemeral TabWorker crawl + service-routed enrichment with zero tryReserve/releaseReservation', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-post-exporter-tw-'));
    const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
    const fixture = loadStage0Fixture();
    const events: string[] = [];
    const ensureCalls: PluginTabWorkerEnsureOptions[] = [];
    const invokeCalls: Array<{ capId: string; input: Record<string, unknown> }> = [];
    let closedTabs = 0;

    try {
      const store = new PostExporterStore(db);
      const mockHost = {
        pluginId: 'post-exporter',
        pluginVersion: '1.3.0',
        dataDir: tmpDir,
        signal: new AbortController().signal,
        storage: { openSqlite: () => db },
        profiles: {
          list: async () => [
            {
              id: 'p-1',
              displayName: '004',
              alias: '004',
              browserName: '004',
              groupId: null,
              online: true,
              readyForTasks: true,
              supportsAgentBrowser: true,
              supportsTabWorkers: true,
              account: { state: 'LOGGED_IN', id: '1', name: 'Nway', identityType: 'personal' },
            },
          ],
        },
        workboard: {
          getBrowserConcurrency: () => 2,
          createPool: <Item>(initialItems: readonly Item[] = []) => {
            const queue = [...initialItems];
            return {
              enqueue: (more: readonly Item[]) => {
                queue.push(...more);
                return more.length;
              },
              claimNext: () => queue.shift(),
              requeue: (it: Item) => queue.push(it),
              remaining: () => queue.length,
              totalAdded: () => queue.length,
            };
          },
          sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
          tryReserve: async () => {
            events.push('tryReserve');
            return { reservedIds: [], busyIds: [] };
          },
          releaseReservation: () => {
            events.push('releaseReservation');
          },
          runSoldier: async () => {
            events.push('runSoldier');
            return { ok: true as const, value: undefined };
          },
          acquireCarrierSlotAndLaunch: async () => () => {},
        },
        browser: {
          withSession: async () => {
            events.push('withSession');
            throw Error('CDP withSession must not be called when TabWorker is supported');
          },
        },
        workers: {
          isSupported: (pid: string) => pid === 'p-1',
          ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => {
            ensureCalls.push(opts);
            const currentUrl = opts.navigateUrl ?? opts.url ?? '';
            const handle: PluginTabWorkerHandle = {
              profileId: opts.profileId,
              tabId: opts.tabId ?? 901,
              windowId: 1,
              url: currentUrl,
              title: 'FB',
              workerKey: opts.workerKey,
              workerVersion: '1.0.0',
              reused: Boolean(opts.tabId),
              created: !opts.tabId,
              call: async <T = unknown>(method: string): Promise<T> => {
                if (method === 'installInterceptor') {
                  return {
                    ok: true,
                    platform: 'facebook',
                    patched: true,
                    bufferedCount: 0,
                    nextSeq: 0,
                  } as T;
                }
                if (method === 'readSsrAndGate') {
                  if (currentUrl.includes('942202521847225')) {
                    return {
                      url: currentUrl,
                      title: 'Reel',
                      gate: { status: 'OK' },
                      scripts: [
                        JSON.stringify(fixture.reelSsrScripts.videoScript),
                        JSON.stringify(fixture.reelSsrScripts.feedbackScript),
                        JSON.stringify(fixture.reelSsrScripts.storyScript),
                      ],
                    } as T;
                  }
                  return {
                    url: currentUrl,
                    title: 'Group',
                    gate: { status: 'OK' },
                    scripts: [JSON.stringify(fixture.groupStorySsr.scriptJson)],
                  } as T;
                }
                if (method === 'drainPackets') {
                  return { packets: [], nextCursor: 0 } as T;
                }
                if (method === 'scrollStep') {
                  return { scrollY: 900, scrollHeight: 2000 } as T;
                }
                throw Error(`Unexpected method ${method}`);
              },
              close: async () => {
                closedTabs += 1;
                return true;
              },
            };
            return handle;
          },
          call: async () => {
            throw Error('not used');
          },
          getActiveWorkers: () => [],
        },
        services: {
          registerDriver: () => {},
          unregisterDriver: () => {},
          getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
          getReadyProfileIds: async (sid: string) =>
            sid === 'google-translate'
              ? ['p-translate-green']
              : sid === 'notebooklm'
                ? ['p-nlm-green']
                : sid === 'colab'
                  ? ['p-colab-green']
                  : [],
          reportStatus: () => {},
          toggle: async () => ({
            profileId: 'p-1',
            serviceId: 'facebook',
            enabled: true,
            status: 'ready',
            updatedAtMs: Date.now(),
          }),
          recheck: async () => ({
            profileId: 'p-1',
            serviceId: 'facebook',
            enabled: true,
            status: 'ready',
            updatedAtMs: Date.now(),
          }),
        },
        googleSheets: {} as PluginHostSdk['googleSheets'],
        imageHost: { uploadDataUrlOrUrl: async () => null },
        capabilities: {
          register: () => {},
          list: () => [],
          invoke: async (capId: string, input: unknown) => {
            invokeCalls.push({ capId, input: (input ?? {}) as Record<string, unknown> });
            if (capId === 'chrome-ocr-translate:translate-text') {
              return {
                status: 'OK',
                results: [
                  { status: 'OK', translatedText: '崛起，闪耀' },
                  { status: 'OK', translatedText: 'Viber 先生' },
                ],
              };
            }
            if (capId === 'notebooklm-transcriber:transcribe') {
              return {
                ok: true,
                results: [
                  {
                    postUrl: 'https://www.facebook.com/reel/942202521847225/',
                    status: 'completed',
                    transcript: 'Original Burmese Audio',
                    translation: '音频中文译文',
                  },
                  {
                    postUrl:
                      'https://www.facebook.com/groups/1072811415396195/posts/1152812780729391/',
                    status: 'completed',
                    transcript: 'Group Audio',
                    translation: '小组音频译文',
                  },
                ],
              };
            }
            return {};
          },
        },
        http: { registerRoute: () => {} },
        events: { emit: () => {} },
        execution: { setParticipant: () => {} },
        log: () => {},
      } as unknown as PluginHostSdk;

      const runner = new PostExporterJobRunner(mockHost, store, undefined, {
        interTargetDelayMs: 0,
      });
      const started = await runner.createAndStartJob({
        platform: 'facebook',
        mode: 'batch',
        urls: [
          'https://www.facebook.com/reel/942202521847225/',
          'https://www.facebook.com/groups/1072811415396195/posts/1152812780729391/',
        ],
        maxCount: 2,
        profileIds: ['p-1'],
        enrich: {
          rehostImages: false,
          translateText: true,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: true,
          targetLang: 'zh-CN',
        },
        presetId: 'standard-17',
      });

      for (let i = 0; i < 300; i++) {
        const cur = store.getJob(started.job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const finalJob = store.getJob(started.job.id);
      expect(finalJob?.status).toBe('completed');
      expect(events).toEqual([]); // No tryReserve / releaseReservation / withSession
      expect(ensureCalls.length).toBe(2);
      expect(ensureCalls[0]?.reuseExisting).toBe(false);
      expect(ensureCalls[0]?.preventDiscard).toBe(false);
      expect(ensureCalls[0]?.injectEarly).toBe(true);
      expect(ensureCalls[1]?.tabId).toBe(901);
      expect(ensureCalls[1]?.navigateUrl).toContain('1152812780729391');
      expect(ensureCalls[1]?.injectEarly).toBe(true);
      expect(closedTabs).toBe(1);

      const finalPosts = store.listPosts({ jobId: started.job.id });
      expect(finalPosts.length).toBe(2);
      const reel = finalPosts.find((p) => p.postId === '1553722560124367');
      expect(reel?.contentTextTranslated).toBe('崛起，闪耀');
      expect(reel?.audioText).toBe('Original Burmese Audio');
      expect(reel?.audioTextTranslated).toBe('音频中文译文');

      const translateInvoke = invokeCalls.find(
        (c) => c.capId === 'chrome-ocr-translate:translate-text',
      );
      expect(translateInvoke?.input.profileId).toBe('p-translate-green');
      const transcribeInvoke = invokeCalls.find(
        (c) => c.capId === 'notebooklm-transcriber:transcribe',
      );
      expect(transcribeInvoke?.input.profileId).toBe('p-nlm-green');
      expect(transcribeInvoke?.input.enableTranslation).toBe(true);
      expect('translate' in (transcribeInvoke?.input ?? {})).toBe(false);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('requires positive auth evidence across FB/IG/YT/TT in checkAuthenticatedLogin and interceptor checkLogin', async () => {
    async function withMockDom(
      url: string,
      setup: (win: Window) => void,
      run: (win: Window) => Promise<void>,
    ): Promise<void> {
      const win = new Window({ url });
      const saved = new Map<string, unknown>();
      const setGlobal = (key: string, val: unknown): void => {
        saved.set(key, Reflect.get(globalThis, key));
        Reflect.set(globalThis, key, val);
      };
      setGlobal('window', win);
      setGlobal('document', win.document);
      setGlobal('XMLHttpRequest', win.XMLHttpRequest);
      try {
        setup(win);
        await run(win);
      } finally {
        for (const [k, v] of saved.entries()) {
          Reflect.set(globalThis, k, v);
        }
        win.close();
      }
    }

    let checkAuthenticatedLoginFn:
      | ((
          platform: 'facebook' | 'instagram' | 'tiktok' | 'youtube',
          waitMs?: number,
        ) => Promise<{ ok: boolean; status: string; reason?: string }>)
      | undefined;

    await withMockDom(
      'https://www.facebook.com/',
      () => {},
      async (win) => {
        const gatesMod = await import('../plugins/post-exporter/browser/_gates.js');
        checkAuthenticatedLoginFn = gatesMod.checkAuthenticatedLogin;
        await import('../plugins/post-exporter/browser/interceptor.js');
        const workers = Reflect.get(win, '__WB_WORKERS__') as
          Record<string, { call: (m: string, p?: unknown) => Promise<unknown> }> | undefined;
        const worker = workers?.['post-exporter--interceptor'];
        expect(worker).toBeDefined();

        // FB logged-out bare page (no c_user, no USER_ID, no nav) -> LOGIN_REQUIRED
        const fbBare = (await worker?.call('checkLogin', {
          platform: 'facebook',
          waitMs: 0,
        })) as { ok: boolean; status: string };
        expect(fbBare.ok).toBe(false);
        expect(fbBare.status).toBe('LOGIN_REQUIRED');

        // requireAuthenticated: false keeps legacy negative-only gate behavior for public scraping
        const fbLegacy = (await worker?.call('checkLogin', {
          platform: 'facebook',
          requireAuthenticated: false,
        })) as { ok: boolean; status: string };
        expect(fbLegacy.ok).toBe(true);
        expect(fbLegacy.status).toBe('OK');
      },
    );

    expect(checkAuthenticatedLoginFn).toBeDefined();
    if (!checkAuthenticatedLoginFn) return;
    const checkAuth = checkAuthenticatedLoginFn;

    // Facebook: non-form login inputs -> LOGIN_REQUIRED; c_user or USER_ID or nav -> OK
    await withMockDom(
      'https://www.facebook.com/',
      (win) => {
        win.document.body.innerHTML = '<div><input id="email" /><input id="pass" /></div>';
      },
      async () => {
        const res = await checkAuth('facebook', 0);
        expect(res.ok).toBe(false);
        expect(res.status).toBe('LOGIN_REQUIRED');
      },
    );
    await withMockDom(
      'https://www.facebook.com/',
      (win) => {
        win.document.cookie = 'c_user=100085926219692; path=/';
      },
      async () => {
        const res = await checkAuth('facebook', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
    await withMockDom(
      'https://www.facebook.com/',
      (win) => {
        win.document.body.innerHTML =
          '<script type="application/json">{"USER_ID":"100085926219692"}</script>';
      },
      async () => {
        const res = await checkAuth('facebook', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
    await withMockDom(
      'https://www.facebook.com/',
      (win) => {
        win.document.body.innerHTML = '<div aria-label="Your profile"></div>';
      },
      async () => {
        const res = await checkAuth('facebook', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );

    // Instagram: lazy welcome page without positive evidence -> LOGIN_REQUIRED; ds_user_id or nav or PolarisViewer -> OK
    await withMockDom(
      'https://www.instagram.com/',
      (win) => {
        win.document.body.innerHTML =
          '<script type="application/json">["PolarisViewer",[],{"data":null}]</script>';
      },
      async () => {
        const res = await checkAuth('instagram', 0);
        expect(res.ok).toBe(false);
        expect(res.status).toBe('LOGIN_REQUIRED');
      },
    );
    await withMockDom(
      'https://www.instagram.com/',
      (win) => {
        win.document.cookie = 'ds_user_id=6033901278; path=/';
      },
      async () => {
        const res = await checkAuth('instagram', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
    await withMockDom(
      'https://www.instagram.com/',
      (win) => {
        win.document.body.innerHTML =
          '<script type="application/json">["PolarisViewer",[],{"data":{"id":"6033901278"}}]</script>';
      },
      async () => {
        const res = await checkAuth('instagram', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );

    // YouTube: LOGGED_IN=false + ServiceLogin -> LOGIN_REQUIRED; LOGGED_IN=true or #avatar-btn -> OK
    await withMockDom(
      'https://www.youtube.com/',
      (win) => {
        Reflect.set(win, 'ytcfg', { get: (k: string) => (k === 'LOGGED_IN' ? false : undefined) });
        win.document.body.innerHTML =
          '<ytd-button-renderer><a href="https://accounts.google.com/ServiceLogin">Sign in</a></ytd-button-renderer>';
      },
      async () => {
        const res = await checkAuth('youtube', 0);
        expect(res.ok).toBe(false);
        expect(res.status).toBe('LOGIN_REQUIRED');
      },
    );
    await withMockDom(
      'https://www.youtube.com/',
      (win) => {
        Reflect.set(win, 'ytcfg', { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) });
      },
      async () => {
        const res = await checkAuth('youtube', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
    await withMockDom(
      'https://www.youtube.com/',
      (win) => {
        win.document.body.innerHTML = '<button id="avatar-btn"></button>';
      },
      async () => {
        const res = await checkAuth('youtube', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );

    // TikTok: /explore with #header-login-button & video author only -> LOGIN_REQUIRED; nav icon or app-context user -> OK
    await withMockDom(
      'https://www.tiktok.com/explore',
      (win) => {
        win.document.body.innerHTML =
          '<button id="header-login-button">Log in</button>' +
          '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
          JSON.stringify({
            __DEFAULT_SCOPE__: {
              'webapp.app-context': { language: 'en' },
              'webapp.video-detail': {
                itemInfo: { itemStruct: { author: { uid: '999', uniqueId: 'someone' } } },
              },
            },
          }) +
          '</script>';
      },
      async () => {
        const res = await checkAuth('tiktok', 0);
        expect(res.ok).toBe(false);
        expect(res.status).toBe('LOGIN_REQUIRED');
      },
    );
    await withMockDom(
      'https://www.tiktok.com/explore',
      (win) => {
        win.document.body.innerHTML = '<div data-e2e="profile-icon"></div>';
      },
      async () => {
        const res = await checkAuth('tiktok', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
    await withMockDom(
      'https://www.tiktok.com/explore',
      (win) => {
        win.document.body.innerHTML =
          '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
          JSON.stringify({
            __DEFAULT_SCOPE__: {
              'webapp.app-context': { user: { uid: '7123456789', uniqueId: 'my_user' } },
            },
          }) +
          '</script>';
      },
      async () => {
        const res = await checkAuth('tiktok', 0);
        expect(res.ok).toBe(true);
        expect(res.status).toBe('OK');
      },
    );
  });

  it('T1.1 Facebook gate parity: QR-login modal -> LOGIN_REQUIRED, same-screen login + challenge -> VERIFICATION_REQUIRED, zero scrolling & minimal boolean DOM features only', async () => {
    const qrLoginText =
      '登录 Facebook 用手机相机扫描二维码，然后输入此验证码来登录。 电子邮箱或手机号 密码 登录 忘记密码？';

    // 1. Shared pure rule + server adapter + browser gate agree on QR login modal with background feed
    expect(
      classifyFacebookGate({
        url: 'https://www.facebook.com/profile.php?id=999000111',
        bodyText: qrLoginText,
        dom: { hasLoginForm: true, hasLoginDialog: true, hasFeedContent: true },
      }).status,
    ).toBe('LOGIN_REQUIRED');
    expect(
      detectFbSecurityGate('https://www.facebook.com/profile.php?id=999000111', qrLoginText, {
        hasLoginForm: true,
        hasLoginDialog: true,
        hasFeedContent: true,
      }).status,
    ).toBe('LOGIN_REQUIRED');

    // 2. Same-screen login + real security challenge -> VERIFICATION_REQUIRED (priority preserved!)
    const sameScreenChallengeText = `${qrLoginText} 安全检查 请完成验证以继续`;
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/profile.php?id=999000111',
        sameScreenChallengeText,
        { hasLoginForm: true, hasLoginDialog: true, hasFeedContent: true },
      ).status,
    ).toBe('VERIFICATION_REQUIRED');
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/checkpoint/?next=https://www.facebook.com/',
        qrLoginText,
        { hasLoginForm: true, hasLoginDialog: true, hasFeedContent: false },
      ).status,
    ).toBe('VERIFICATION_REQUIRED');
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/profile.php?id=999000111',
        '请输入短信验证码以继续操作',
        { hasLoginForm: false, hasLoginDialog: false, hasFeedContent: false },
      ).status,
    ).toBe('VERIFICATION_REQUIRED');

    // 3. Normal logged-in page -> OK
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/profile.php?id=999000111',
        '公共主页动态 首页 简介 帖子 照片',
        { hasLoginForm: false, hasLoginDialog: false, hasFeedContent: true },
      ).status,
    ).toBe('OK');

    // 4. Browser-side _gates.ts agrees on QR login modal with background feed AND same-screen challenge
    const runBrowserGate = (url: string, html: string): string => {
      const win = new Window({ url });
      win.document.body.innerHTML = html;
      const origWin = globalThis.window;
      const origDoc = globalThis.document;
      const origLoc = globalThis.location;
      Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true });
      try {
        return detectPlatformGate('facebook').status;
      } finally {
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
        Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
        Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
        void win.happyDOM.close();
      }
    };

    expect(
      runBrowserGate(
        'https://www.facebook.com/profile.php?id=999000111',
        `<div role="feed"><article>background post</article></div>
         <div role="dialog" style="width:420px;height:360px">
           <h2>登录 Facebook</h2>
           <p>用手机相机扫描二维码，然后输入此验证码来登录。</p>
           <form><input name="email" value="SHOULD_NOT_BE_READ" /><input type="password" name="pass" /></form>
         </div>`,
      ),
    ).toBe('LOGIN_REQUIRED');

    expect(
      runBrowserGate(
        'https://www.facebook.com/profile.php?id=999000111',
        `<div role="feed"><article>background post</article></div>
         <div role="dialog" style="width:420px;height:360px">
           <h2>安全检查</h2>
           <p>用手机相机扫描二维码，然后输入此验证码来登录。</p>
           <p>Confirm your identity to continue</p>
           <form><input name="email" /><input type="password" name="pass" /></form>
         </div>`,
      ),
    ).toBe('VERIFICATION_REQUIRED');

    // 5. T1.2 Group A: Session adapter evaluates gate IN-PAGE (booleans only, zero canary leakage),
    // checks gate BEFORE parsing GraphQL (0 parsed on blocked), and stops without scrolling.
    const adapter = createFacebookAdapter();
    const evalSources: string[] = [];
    let scrollCalls = 0;
    let responseReadCount = 0;
    let canaryEscaped = false;
    const canaryMarker = 'SYNTHETIC_PAIRING_CANARY_TOKEN';
    const syntheticGql = JSON.stringify({
      data: { story: { message: { text: 'SYNTHETIC_ONLY' } } },
    });
    const winBlocked = new Window({ url: 'https://www.facebook.com/profile.php?id=999000111' });
    winBlocked.document.title = 'Synthetic Page';
    winBlocked.document.body.innerHTML =
      `<main role="feed"><article>bg</article></main>` +
      `<div role="dialog"><form><input name="email" value="SHOULD_NOT_ESCAPE"/><input name="pass"/></form><span>${qrLoginText}\n${canaryMarker}</span></div>`;
    let fireGql: (() => void) | null = null;
    const mockSession = {
      onResponse: (
        filter: (r: { url: string; status: number }) => boolean,
        cb: (r: { url: string; status: number; text: () => Promise<string> }) => void,
      ) => {
        fireGql = () => {
          const r = {
            url: 'https://www.facebook.com/api/graphql',
            status: 200,
            text: async () => {
              responseReadCount += 1;
              return syntheticGql;
            },
          };
          if (filter(r)) cb(r);
        };
        return () => undefined;
      },
      guard: () => undefined,
      page: {
        url: () => 'https://www.facebook.com/profile.php?id=999000111',
        goto: async () => {
          fireGql?.();
        },
        waitForTimeout: async () => undefined,
        evaluate: async <T = unknown>(fn: unknown, ...args: unknown[]): Promise<T> => {
          const src = typeof fn === 'function' ? fn.toString() : String(fn);
          evalSources.push(src);
          if (src.includes('scrollBy')) {
            scrollCalls += 1;
            return undefined as T;
          }
          const origWin = globalThis.window;
          const origDoc = globalThis.document;
          Object.defineProperty(globalThis, 'window', { value: winBlocked, configurable: true });
          Object.defineProperty(globalThis, 'document', {
            value: winBlocked.document,
            configurable: true,
          });
          try {
            const out = (fn as (...a: unknown[]) => T)(...args);
            if ((JSON.stringify(out) ?? '').includes(canaryMarker)) {
              canaryEscaped = true;
            }
            return out;
          } finally {
            Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
            Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
          }
        },
      },
    };

    try {
      const result = await adapter.extract({
        platform: 'facebook',
        mode: 'profile',
        targetUrl: 'https://www.facebook.com/profile.php?id=999000111',
        maxCount: 3,
        dateFromMs: null,
        dateToMs: null,
        onlyReels: false,
        signal: new AbortController().signal,
        session: mockSession as unknown as Parameters<typeof adapter.extract>[0]['session'],
        onProgress: () => undefined,
      });
      expect(result.status).toBe('LOGIN_REQUIRED');
      expect(result.posts).toEqual([]);
      expect(scrollCalls).toBe(0);
      expect(responseReadCount).toBe(0);
      expect(canaryEscaped).toBe(false);
      expect(evalSources.some((s) => s.includes('hasLoginDialog'))).toBe(true);
      for (const s of evalSources) {
        expect(s).not.toContain('document.cookie');
        expect(s).not.toContain('.value');
      }
    } finally {
      await winBlocked.happyDOM.close();
    }

    // 6. T1.2 Group A (07/08 + ordinary post prose contrast):
    // Explicit English CAPTCHA & 2FA prompts -> VERIFICATION_REQUIRED (wins over QR login);
    // Ordinary logged-in feed post mentioning security terms -> OK!
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/profile.php?id=999000111',
        `${qrLoginText}\nPlease complete the CAPTCHA to continue.`,
        { hasLoginForm: false, hasLoginDialog: false, hasFeedContent: true },
      ).status,
    ).toBe('VERIFICATION_REQUIRED');
    expect(
      detectFbSecurityGate(
        'https://www.facebook.com/profile.php?id=999000111',
        `${qrLoginText}\nEnter your two-factor authentication code to continue.`,
        { hasLoginForm: false, hasLoginDialog: false, hasFeedContent: true },
      ).status,
    ).toBe('VERIFICATION_REQUIRED');
    expect(
      runBrowserGate(
        'https://www.facebook.com/profile.php?id=999000111',
        `<main role="feed"><article>今天聊聊 CAPTCHA 的原理，以及为什么大家不要把验证码告诉陌生人，建议开启 two-factor authentication 保护账号。</article></main>`,
      ),
    ).toBe('OK');

    // 7. T1.2 Group A (06 + single-post wait branch): tab-worker checks gate BEFORE draining packets
    let tabDrainCalls = 0;
    const singleWaitRes = await adapter.extractWithTabWorker?.({
      platform: 'facebook',
      mode: 'single',
      targetUrl: 'https://www.facebook.com/profile.php?id=999000111',
      maxCount: 3,
      dateFromMs: null,
      dateToMs: null,
      onlyReels: false,
      signal: new AbortController().signal,
      timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      handle: {
        url: 'https://www.facebook.com/profile.php?id=999000111',
        call: async (name: string) => {
          if (name === 'installInterceptor') return { patched: true };
          if (name === 'readSsrAndGate') {
            return {
              gate: { status: tabDrainCalls > 0 ? 'VERIFICATION_REQUIRED' : 'OK' },
              title: 'Synthetic',
              url: 'https://www.facebook.com/profile.php?id=999000111',
              scripts: [],
            };
          }
          if (name === 'drainPackets') {
            tabDrainCalls += 1;
            return { packets: [], nextCursor: tabDrainCalls };
          }
          throw Error(`unexpected ${name}`);
        },
      } as unknown as Parameters<NonNullable<typeof adapter.extractWithTabWorker>>[0]['handle'],
    });
    expect(singleWaitRes?.status).toBe('VERIFICATION_REQUIRED');
    // Only the initial OK round drained; the blocked single-wait retry round did NOT drain!
    expect(tabDrainCalls).toBe(1);
  });

  it('T1.3 Group A: preserves mid-gate packet, packet-2 arriving during batch-1 body read, late scroll packet, and discards on abort/cancel', async () => {
    const adapter = createFacebookAdapter();
    const targetUrl = 'https://www.facebook.com/profile.php?id=999000222';
    const makeStoryPacket = (id: string) =>
      JSON.stringify({
        data: {
          node: {
            __typename: 'Story',
            post_id: id,
            message: { text: `SYNTHETIC_${id}` },
            creation_time: 1796265039,
          },
        },
      });
    const pkt1 = makeStoryPacket('99900000000101');
    const pkt2 = makeStoryPacket('99900000000102');
    const pkt3 = makeStoryPacket('99900000000103');

    // 1) Packet-2 arrives WHILE reading Packet-1's body; Packet-3 arrives during scroll round -> all 3 captured without drops
    {
      const win = new Window({ url: targetUrl });
      win.document.body.innerHTML = '<main role="feed">ok</main>';
      let fireResp: ((raw: string, onRead?: () => void) => void) | null = null;
      let scrollCount = 0;
      let readCount = 0;
      const mockSession = {
        guard: () => undefined,
        onResponse: (
          filter: (r: { url: string; status: number }) => boolean,
          cb: (r: { url: string; status: number; text: () => Promise<string> }) => void,
        ) => {
          fireResp = (raw, onRead) => {
            const r = {
              url: `${targetUrl}/api/graphql`,
              status: 200,
              text: async () => {
                readCount += 1;
                onRead?.();
                return raw;
              },
            };
            if (filter(r)) cb(r);
          };
          return () => undefined;
        },
        page: {
          url: () => targetUrl,
          goto: async () => {
            fireResp?.(pkt1, () => {
              // Packet-2 arrives while reading Packet-1's body!
              fireResp?.(pkt2);
            });
          },
          waitForTimeout: async () => undefined,
          evaluate: async <T = unknown>(fn: unknown, ...args: unknown[]): Promise<T> => {
            const src = typeof fn === 'function' ? fn.toString() : String(fn);
            if (src.includes('scrollBy')) {
              scrollCount += 1;
              if (scrollCount === 1) {
                fireResp?.(pkt3);
              }
              return undefined as T;
            }
            const origWin = globalThis.window;
            const origDoc = globalThis.document;
            Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
            Object.defineProperty(globalThis, 'document', {
              value: win.document,
              configurable: true,
            });
            try {
              return (fn as (...a: unknown[]) => T)(...args);
            } finally {
              Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
              Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
            }
          },
        },
      };
      try {
        const res = await adapter.extract({
          platform: 'facebook',
          mode: 'profile',
          targetUrl,
          maxCount: 3,
          dateFromMs: null,
          dateToMs: null,
          onlyReels: false,
          signal: new AbortController().signal,
          session: mockSession as unknown as Parameters<typeof adapter.extract>[0]['session'],
        });
        expect(res.status).toBe('OK');
        expect(res.posts.map((p) => p.postId)).toEqual([
          '99900000000101',
          '99900000000102',
          '99900000000103',
        ]);
        expect(readCount).toBe(3);
        expect(scrollCount).toBe(1);
      } finally {
        await win.happyDOM.close();
      }
    }

    // 2) Cancel/abort mid-gate discards pending responses with 0 body reads
    {
      const win = new Window({ url: targetUrl });
      win.document.body.innerHTML = '<main role="feed">ok</main>';
      const ac = new AbortController();
      let fireResp: ((raw: string) => void) | null = null;
      let readCount = 0;
      const mockSession = {
        guard: () => undefined,
        onResponse: (
          filter: (r: { url: string; status: number }) => boolean,
          cb: (r: { url: string; status: number; text: () => Promise<string> }) => void,
        ) => {
          fireResp = (raw) => {
            const r = {
              url: `${targetUrl}/api/graphql`,
              status: 200,
              text: async () => {
                readCount += 1;
                return raw;
              },
            };
            if (filter(r)) cb(r);
          };
          return () => undefined;
        },
        page: {
          url: () => targetUrl,
          goto: async () => {
            fireResp?.(pkt1);
          },
          waitForTimeout: async () => undefined,
          evaluate: async <T = unknown>(fn: unknown, ...args: unknown[]): Promise<T> => {
            ac.abort();
            const origWin = globalThis.window;
            const origDoc = globalThis.document;
            Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
            Object.defineProperty(globalThis, 'document', {
              value: win.document,
              configurable: true,
            });
            try {
              return (fn as (...a: unknown[]) => T)(...args);
            } finally {
              Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
              Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
            }
          },
        },
      };
      try {
        const res = await adapter.extract({
          platform: 'facebook',
          mode: 'profile',
          targetUrl,
          maxCount: 3,
          dateFromMs: null,
          dateToMs: null,
          onlyReels: false,
          signal: ac.signal,
          session: mockSession as unknown as Parameters<typeof adapter.extract>[0]['session'],
        });
        expect(readCount).toBe(0);
        expect(res.posts).toEqual([]);
      } finally {
        await win.happyDOM.close();
      }
    }
  });

  it('T1.3 Group B: interceptor 3-state gate isolates pending_gate/allowed/blocked across same-document reuse, in-flight fetch callbacks, post-block requests, and normal rounds', async () => {
    const targetUrl = 'https://www.facebook.com/';
    const endpoint = 'https://www.facebook.com/api/graphql';
    const markerStale = '99900000000901';
    const markerFresh = '99900000000902';
    const makePkt = (id: string) =>
      JSON.stringify({
        data: { node: { __typename: 'Story', post_id: id, message: { text: `M_${id}` } } },
      });
    const stalePkt = makePkt(markerStale);
    const freshPkt = makePkt(markerFresh);

    const win = new Window({ url: targetUrl });
    const origWin = globalThis.window;
    const origDoc = globalThis.document;
    const origLoc = globalThis.location;
    const origXhr = globalThis.XMLHttpRequest;
    const origParse = JSON.parse;
    let parsedStale = 0;
    let resolveInFlight: ((v: unknown) => void) | null = null;
    let fetchReadsAfterBlock = 0;
    let fetchMode: 'in_flight' | 'post_block' | 'fresh' = 'in_flight';

    win.fetch = (async () => {
      if (fetchMode === 'in_flight') {
        return new Promise((r) => {
          resolveInFlight = r;
        });
      }
      const pkt = fetchMode === 'fresh' ? freshPkt : stalePkt;
      return {
        url: endpoint,
        status: 200,
        clone: () => ({
          text: async () => {
            if (fetchMode === 'post_block') fetchReadsAfterBlock += 1;
            return pkt;
          },
        }),
      };
    }) as unknown as typeof win.fetch;

    class MockXhr extends EventTarget {
      status = 200;
      responseType = 'text';
      responseURL = endpoint;
      open() {}
      send() {
        this.dispatchEvent(new Event('load'));
        this.dispatchEvent(new Event('loadend'));
      }
      get responseText() {
        fetchReadsAfterBlock += 1;
        return stalePkt;
      }
    }

    Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true });
    Object.defineProperty(globalThis, 'XMLHttpRequest', { value: MockXhr, configurable: true });
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (text === stalePkt) parsedStale += 1;
      return origParse(text, reviver);
    }) as typeof JSON.parse;

    try {
      const code = readFileSync(
        path.resolve(process.cwd(), 'extension-build/workers/post-exporter--interceptor.js'),
        'utf8',
      );
      new Function('window', 'document', 'XMLHttpRequest', code)(win, win.document, MockXhr);
      const workers = Reflect.get(win, '__WB_WORKERS__') as Record<
        string,
        { call: (m: string, p?: unknown) => Promise<unknown> }
      >;
      const worker = workers['post-exporter--interceptor'];
      expect(worker).toBeDefined();
      if (!worker) return;

      // 1) Locked page: install -> start in-flight fetch -> gate returns LOGIN_REQUIRED (blocks) -> in-flight resolves late -> 0 parsed!
      win.document.body.innerHTML = '<div role="dialog">请登录以继续</div>';
      await worker.call('installInterceptor', { platform: 'facebook' });
      const pendingFetch = win.fetch(endpoint);
      const blockedGate = (await worker.call('readSsrAndGate', { platform: 'facebook' })) as {
        gate: { status: string };
      };
      expect(blockedGate.gate.status).toBe('LOGIN_REQUIRED');
      resolveInFlight?.({
        url: endpoint,
        status: 200,
        clone: () => ({ text: async () => stalePkt }),
      });
      await pendingFetch;
      await new Promise((r) => setImmediate(r));
      expect(parsedStale).toBe(0);

      // 2) Post-block fetch AND XHR while still blocked -> completely ignored (0 reads, 0 parsed!)
      fetchMode = 'post_block';
      await win.fetch(endpoint);
      const xhr = new MockXhr();
      (xhr.open as (m: string, u: string) => void)('GET', endpoint);
      xhr.send();
      await new Promise((r) => setImmediate(r));
      expect(fetchReadsAfterBlock).toBe(0);
      expect(parsedStale).toBe(0);

      // 3) Same document becomes clean -> new install -> gate OK -> 0 stale packets, new fresh fetch readable!
      win.document.body.innerHTML = '<main role="feed">normal</main>';
      await worker.call('installInterceptor', { platform: 'facebook' });
      const okGate = (await worker.call('readSsrAndGate', { platform: 'facebook' })) as {
        gate: { status: string };
      };
      expect(okGate.gate.status).toBe('OK');
      const drainedBeforeFresh = (await worker.call('drainPackets', { cursor: 0 })) as {
        packets: Array<{ rawText: string }>;
      };
      expect(drainedBeforeFresh.packets).toEqual([]);

      fetchMode = 'fresh';
      await win.fetch(endpoint);
      await new Promise((r) => setImmediate(r));
      const drainedFresh = (await worker.call('drainPackets', { cursor: 0 })) as {
        packets: Array<{ rawText: string }>;
      };
      expect(drainedFresh.packets.some((p) => p.rawText.includes(markerFresh))).toBe(true);
      expect(drainedFresh.packets.some((p) => p.rawText.includes(markerStale))).toBe(false);
    } finally {
      JSON.parse = origParse;
      Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
      Object.defineProperty(globalThis, 'XMLHttpRequest', { value: origXhr, configurable: true });
      await win.happyDOM.close();
    }
  });

  it('T1.3a: preserves early-arrived and in-flight Facebook first-screen fetch/XHR text packets on first takeover while keeping gate, second-install, blocked, and platform-switch isolation', async () => {
    const code = readFileSync(
      path.resolve(process.cwd(), 'extension-build/workers/post-exporter--interceptor.js'),
      'utf8',
    );
    const marker = '99900000000951';
    const packet = JSON.stringify({
      data: {
        node: {
          __typename: 'Story',
          post_id: marker,
          message: { text: 'SYNTHETIC_FIRST_SCREEN' },
          creation_time: 1796265039,
        },
      },
    });
    const endpoint = 'https://www.facebook.com/api/graphql';

    async function runScenario(
      kind: 'fetch' | 'xhr',
      phase: 'early' | 'flight' | 'locked' | 'second_install_pending_gate' | 'pre_install_blocked',
    ) {
      const win = new Window({ url: 'https://www.facebook.com/people/synthetic' });
      const origWin = globalThis.window;
      const origDoc = globalThis.document;
      const origLoc = globalThis.location;
      const origXhr = globalThis.XMLHttpRequest;
      const origParse = JSON.parse;
      let parsed = 0;
      let reads = 0;
      let releaseFetch: (() => void) | null = null;
      let pendingXhr: MockXhr | null = null;

      win.document.body.innerHTML =
        phase === 'locked' || phase === 'pre_install_blocked'
          ? '<div role="dialog">请登录以继续</div>'
          : '<main role="feed">synthetic</main>';

      win.fetch = (async () => {
        if (phase === 'flight') {
          await new Promise<void>((resolve) => {
            releaseFetch = resolve;
          });
        }
        return {
          url: endpoint,
          status: 200,
          clone: () => ({
            text: async () => {
              reads += 1;
              return packet;
            },
          }),
        };
      }) as unknown as typeof win.fetch;

      class MockXhr extends EventTarget {
        status = 200;
        responseType = 'text';
        responseURL = endpoint;
        open() {}
        send() {
          if (phase === 'flight') {
            pendingXhr = this;
            return;
          }
          this.dispatchEvent(new Event('load'));
          this.dispatchEvent(new Event('loadend'));
        }
        finishInFlight() {
          this.dispatchEvent(new Event('load'));
          this.dispatchEvent(new Event('loadend'));
        }
        get responseText() {
          reads += 1;
          return packet;
        }
      }

      Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true });
      Object.defineProperty(globalThis, 'XMLHttpRequest', { value: MockXhr, configurable: true });
      JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        if (text === packet) parsed += 1;
        return origParse(text, reviver);
      }) as typeof JSON.parse;

      const flush = () => new Promise<void>((r) => setImmediate(r));
      const fireRequest = () => {
        if (kind === 'fetch') {
          void win.fetch(endpoint);
        } else {
          const xhr = new MockXhr();
          (xhr.open as (m: string, u: string) => void)('GET', endpoint);
          xhr.send();
        }
      };

      try {
        new Function('window', 'document', 'XMLHttpRequest', code)(win, win.document, MockXhr);
        const workers = Reflect.get(win, '__WB_WORKERS__') as Record<
          string,
          { call: (m: string, p?: unknown) => Promise<unknown> }
        >;
        const worker = workers['post-exporter--interceptor'];
        expect(worker).toBeDefined();
        if (!worker) return;

        if (phase === 'second_install_pending_gate') {
          // First install claims initial takeover without running readSsrAndGate
          await worker.call('installInterceptor', { platform: 'facebook' });
        }

        if (phase === 'pre_install_blocked') {
          fireRequest();
          await flush();
          const preGate = (await worker.call('readSsrAndGate', { platform: 'facebook' })) as {
            gate: { status: string };
          };
          expect(preGate.gate.status).toBe('LOGIN_REQUIRED');
          expect(parsed).toBe(0);
          win.document.body.innerHTML = '<main role="feed">synthetic</main>';
          await worker.call('installInterceptor', { platform: 'facebook' });
          const afterGate = (await worker.call('readSsrAndGate', { platform: 'facebook' })) as {
            gate: { status: string };
          };
          expect(afterGate.gate.status).toBe('OK');
          const drained = (await worker.call('drainPackets', { cursor: 0 })) as {
            packets: Array<{ rawText: string }>;
          };
          expect(drained.packets).toEqual([]);
          expect(parsed).toBe(0);
          return;
        }

        fireRequest();
        await flush();

        // Install (first install for early/flight/locked, second install for second_install_pending_gate)
        await worker.call('installInterceptor', { platform: 'facebook' });

        if (phase === 'flight') {
          if (kind === 'fetch') {
            releaseFetch?.();
          } else {
            pendingXhr?.finishInFlight();
          }
          await flush();
        }

        // Before readSsrAndGate: zero parsing and zero leaked packets
        expect(parsed).toBe(0);
        const preGateDrain = (await worker.call('drainPackets', { cursor: 0 })) as {
          packets: Array<{ rawText: string }>;
        };
        expect(preGateDrain.packets).toEqual([]);

        const gateRes = (await worker.call('readSsrAndGate', { platform: 'facebook' })) as {
          gate: { status: string };
        };
        const drained = (await worker.call('drainPackets', { cursor: 0 })) as {
          packets: Array<{ rawText: string }>;
        };
        const matched = drained.packets.filter((p) => p.rawText.includes(marker));

        if (phase === 'locked') {
          expect(gateRes.gate.status).toBe('LOGIN_REQUIRED');
          expect(parsed).toBe(0);
          expect(matched).toHaveLength(0);
        } else if (phase === 'second_install_pending_gate') {
          expect(gateRes.gate.status).toBe('OK');
          expect(parsed).toBe(0);
          expect(matched).toHaveLength(0);
        } else {
          expect(gateRes.gate.status).toBe('OK');
          expect(reads).toBe(1);
          expect(parsed).toBeGreaterThanOrEqual(1);
          expect(matched).toHaveLength(1);
        }
      } finally {
        JSON.parse = origParse;
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
        Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
        Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
        Object.defineProperty(globalThis, 'XMLHttpRequest', { value: origXhr, configurable: true });
        await win.happyDOM.close();
      }
    }

    for (const kind of ['fetch', 'xhr'] as const) {
      await runScenario(kind, 'early');
      await runScenario(kind, 'flight');
      await runScenario(kind, 'locked');
      await runScenario(kind, 'second_install_pending_gate');
      await runScenario(kind, 'pre_install_blocked');
    }

    // Platform switch from Facebook to Instagram must still reset buffered/pending state
    {
      const win = new Window({ url: 'https://www.facebook.com/people/synthetic' });
      const origWin = globalThis.window;
      const origDoc = globalThis.document;
      const origLoc = globalThis.location;
      const origXhr = globalThis.XMLHttpRequest;
      win.document.body.innerHTML = '<main role="feed">synthetic</main>';
      win.fetch = (async () => ({
        url: endpoint,
        status: 200,
        clone: () => ({ text: async () => packet }),
      })) as unknown as typeof win.fetch;
      class MockXhr extends EventTarget {
        open() {}
        send() {}
      }
      Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true });
      Object.defineProperty(globalThis, 'XMLHttpRequest', { value: MockXhr, configurable: true });
      try {
        new Function('window', 'document', 'XMLHttpRequest', code)(win, win.document, MockXhr);
        const workers = Reflect.get(win, '__WB_WORKERS__') as Record<
          string,
          { call: (m: string, p?: unknown) => Promise<unknown> }
        >;
        const worker = workers['post-exporter--interceptor'];
        expect(worker).toBeDefined();
        if (!worker) return;
        await win.fetch(endpoint);
        await new Promise((r) => setImmediate(r));
        await worker.call('installInterceptor', { platform: 'instagram' });
        await worker.call('readSsrAndGate', { platform: 'instagram', includeScripts: false });
        const drained = (await worker.call('drainPackets', { cursor: 0 })) as {
          packets: Array<{ rawText: string }>;
        };
        expect(drained.packets).toEqual([]);
      } finally {
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
        Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
        Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
        Object.defineProperty(globalThis, 'XMLHttpRequest', { value: origXhr, configurable: true });
        await win.happyDOM.close();
      }
    }
  });

  it('FB page attribution: shared rules, nested reshares, both capture paths (0 extra scrolls), and legacy JobRunner isolation', async () => {
    const owner = '999000000000001';
    const other = '999000000000002';
    const profileUrl = `https://www.facebook.com/profile.php?id=${owner}#`;
    const peopleUrl = `https://www.facebook.com/people/%E5%90%8C%E5%90%8D%E4%B8%93%E9%A1%B5/${owner}/`;
    const vanityUrl = 'https://www.facebook.com/SameNameOfficialPage/';

    expect(extractFacebookPageNumericId(profileUrl)).toBe(owner);
    expect(extractFacebookPageNumericId(peopleUrl)).toBe(owner);
    expect(extractFacebookPageNumericId(vanityUrl)).toBeNull();
    expect(
      extractFacebookPageNumericId('https://www.facebook.com/groups/999000000000001/'),
    ).toBeNull();
    expect(
      extractFacebookPostUrlOwnerNumericId(
        `https://www.facebook.com/permalink.php?story_fbid=${other}&id=${owner}`,
      ),
    ).toBe(owner);
    expect(
      extractFacebookPostUrlOwnerNumericId('https://www.facebook.com/reel/777000000000001/'),
    ).toBeNull();
    expect(
      extractFacebookPostUrlOwnerNumericId(`https://www.facebook.com/posts/${other}`),
    ).toBeNull();

    // Same-name different-ID conflicts; story_fbid carrying other ID while id=owner verifies
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: peopleUrl,
        authorId: other,
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=pfbidMock&id=${other}`,
      }).status,
    ).toBe('conflict');
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: profileUrl,
        authorId: owner,
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=${other}&id=${owner}`,
      }).status,
    ).toBe('verified');
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: profileUrl,
        authorId: owner,
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=pfbidMock&id=${other}`,
      }).reasonCode,
    ).toBe('PERMALINK_OWNER_MISMATCH');
    // Controls without explicit evidence -> unverifiable (NEVER false conflict)
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: vanityUrl,
        authorId: other,
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=pfbidMock&id=${other}`,
      }).status,
    ).toBe('unverifiable');
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: profileUrl,
        authorId: '',
        postUrl: 'https://www.facebook.com/reel/777000000000001/',
      }).status,
    ).toBe('unverifiable');
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'instagram',
        targetPageUrl: profileUrl,
        authorId: other,
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=pfbidMock&id=${other}`,
      }).status,
    ).toBe('unverifiable');

    // Nested reshare protection: outer reshare kept as 转贴; embedded attached_story & deferred attached_story chunk NEVER emitted as standalone 原创贴
    const acc = createFbStreamAccumulator(profileUrl, 'profile');
    acc.ingestJsonObject(
      {
        data: {
          node: {
            timeline_list_feed_units: {
              edges: [
                {
                  node: {
                    __typename: 'Story',
                    post_id: '88800000000501',
                    creation_time: 1796265039,
                    wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidOuter1&id=${owner}`,
                    actors: [{ id: owner, name: '同名专页' }],
                    message: { text: 'OUTER_RESHARE_COMMENT' },
                    attached_story: {
                      __typename: 'Story',
                      post_id: '88800000000599',
                      creation_time: 1796260000,
                      wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidInner1&id=${other}`,
                      actors: [{ id: other, name: '原作者' }],
                      message: { text: 'INNER_ORIGINAL_POST' },
                      attached_story: null,
                    },
                  },
                },
                {
                  node: {
                    __typename: 'Story',
                    post_id: '88800000000502',
                    creation_time: 1796265000,
                    wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidOuter2&id=${owner}`,
                    is_reshare: true,
                    attachments: [
                      {
                        media: {
                          __typename: 'Photo',
                          owner: { id: other, name: '原作者' },
                          permalink_url: `https://www.facebook.com/permalink.php?story_fbid=pfbidMedia&id=${other}`,
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
      'fb_graphql_ndjson',
    );
    acc.ingestJsonObject(
      {
        data: {
          __typename: 'Story',
          post_id: '88800000000598',
          creation_time: 1796261000,
          wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidDeferred&id=${other}`,
          actors: [{ id: other, name: '原作者' }],
          message: { text: 'DEFERRED_ATTACHED_STORY' },
          attached_story: null,
        },
        path: ['node', 'timeline_list_feed_units', 'edges', 0, 'node', 'attached_story'],
      },
      'fb_graphql_ndjson',
    );
    const parsedReshares = acc.finalize();
    expect(parsedReshares.map((p) => p.postId)).toEqual(['88800000000501', '88800000000502']);
    expect(parsedReshares[0]?.originType).toBe('转贴');
    expect(parsedReshares[0]?.authorId).toBe(owner);
    expect(parsedReshares[1]?.originType).toBe('转贴');
    expect(parsedReshares[1]?.authorId).toBe('');
    expect(parsedReshares[1]?.postUrl).toContain(`id=${owner}`);

    // Both capture paths share attribution check and NEVER scroll extra to backfill conflicts
    const threeStoriesPayload = JSON.stringify({
      data: {
        node: {
          timeline_list_feed_units: {
            edges: [
              {
                node: {
                  __typename: 'Story',
                  post_id: '88800000000601',
                  creation_time: 1796265039,
                  actors: [{ id: owner, name: '同名专页' }],
                  wwwURL: 'https://www.facebook.com/reel/777000000000601/',
                  attached_story: null,
                },
              },
              {
                node: {
                  __typename: 'Story',
                  post_id: '88800000000602',
                  creation_time: 1796265030,
                  actors: [{ id: other, name: '同名专页' }],
                  wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidF602&id=${other}`,
                  attached_story: null,
                },
              },
              {
                node: {
                  __typename: 'Story',
                  post_id: '88800000000603',
                  creation_time: 1796265020,
                  actors: [{ id: owner, name: '同名专页' }],
                  wwwURL: `https://www.facebook.com/permalink.php?story_fbid=pfbidO603&id=${owner}`,
                  attached_story: null,
                },
              },
            ],
          },
        },
      },
    });

    const adapter = createFacebookAdapter();

    // Independent session path (`fb-adapter.extract`)
    {
      const win = new Window({ url: profileUrl });
      win.document.body.innerHTML = '<main role="feed">ok</main>';
      let fireResp: (() => void) | null = null;
      let scrollCalls = 0;
      const mockSession = {
        guard: () => undefined,
        onResponse: (
          filter: (r: { url: string; status: number }) => boolean,
          cb: (r: { url: string; status: number; text: () => Promise<string> }) => void,
        ) => {
          fireResp = () => {
            const r = {
              url: 'https://www.facebook.com/api/graphql',
              status: 200,
              text: async () => threeStoriesPayload,
            };
            if (filter(r)) cb(r);
          };
          return () => undefined;
        },
        page: {
          url: () => profileUrl,
          goto: async () => {
            fireResp?.();
          },
          waitForTimeout: async () => undefined,
          evaluate: async <T = unknown>(fn: unknown, ...args: unknown[]): Promise<T> => {
            if (String(fn).includes('scrollBy')) {
              scrollCalls += 1;
              return undefined as T;
            }
            const origWin = globalThis.window;
            const origDoc = globalThis.document;
            Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
            Object.defineProperty(globalThis, 'document', {
              value: win.document,
              configurable: true,
            });
            try {
              return (fn as (...a: unknown[]) => T)(...args);
            } finally {
              Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
              Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
            }
          },
        },
      };
      try {
        const res = await adapter.extract({
          mode: 'profile',
          targetUrl: profileUrl,
          maxCount: 3,
          dateFromMs: null,
          dateToMs: null,
          onlyReels: false,
          signal: new AbortController().signal,
          session: mockSession as unknown as Parameters<typeof adapter.extract>[0]['session'],
        });
        expect(res.status).toBe('OK');
        expect(scrollCalls).toBe(0);
        expect(res.posts.map((p) => p.postId)).toEqual(['88800000000601', '88800000000603']);
        expect(res.attributionConflicts?.map((p) => p.postId)).toEqual(['88800000000602']);
        expect(res.warnings.some((w) => w.includes('归属待核对'))).toBe(true);
      } finally {
        await win.happyDOM.close();
      }
    }

    // TabWorker extension path (`fb-adapter.extractWithTabWorker`)
    let twScrollCalls = 0;
    const twRes = await adapter.extractWithTabWorker?.({
      mode: 'profile',
      targetUrl: profileUrl,
      maxCount: 3,
      dateFromMs: null,
      dateToMs: null,
      onlyReels: false,
      signal: new AbortController().signal,
      timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      handle: {
        url: profileUrl,
        call: async (name: string) => {
          if (name === 'installInterceptor') {
            return { ok: true, patched: true, bufferedCount: 0, nextSeq: 0 };
          }
          if (name === 'readSsrAndGate') {
            return { url: profileUrl, title: 'Synthetic', gate: { status: 'OK' }, scripts: [] };
          }
          if (name === 'drainPackets') {
            return {
              packets: [
                {
                  seq: 1,
                  url: 'https://www.facebook.com/api/graphql',
                  status: 200,
                  rawText: threeStoriesPayload,
                },
              ],
              nextCursor: 1,
            };
          }
          if (name === 'scrollStep') {
            twScrollCalls += 1;
            return { scrollY: 800, scrollHeight: 1600, viewportHeight: 800, inFlightRequests: 0 };
          }
          throw Error(`unexpected ${name}`);
        },
      } as unknown as Parameters<NonNullable<typeof adapter.extractWithTabWorker>>[0]['handle'],
    });
    expect(twRes?.status).toBe('OK');
    expect(twScrollCalls).toBe(0);
    expect(twRes?.posts.map((p) => p.postId)).toEqual(['88800000000601', '88800000000603']);
    expect(twRes?.attributionConflicts?.map((p) => p.postId)).toEqual(['88800000000602']);
    expect(twRes?.warnings.some((w) => w.includes('归属待核对'))).toBe(true);

    // Legacy local capture (`PostExporterJobRunner` mode='profile') MUST NOT silently store conflicts as page posts
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-pe-attr-legacy-'));
    const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
    try {
      const store = new PostExporterStore(db);
      const mockHost = {
        pluginId: 'post-exporter',
        pluginVersion: '1.3.0',
        dataDir: tmpDir,
        signal: new AbortController().signal,
        storage: { openSqlite: () => db },
        profiles: {
          list: async () => [
            {
              id: 'p-1',
              displayName: '004',
              alias: '004',
              browserName: '004',
              groupId: null,
              online: true,
              readyForTasks: true,
              supportsAgentBrowser: true,
              supportsTabWorkers: false,
              account: { state: 'LOGGED_IN', id: '1', name: 'Nway', identityType: 'personal' },
            },
          ],
        },
        workboard: {
          getBrowserConcurrency: () => 1,
          createPool: <Item>(initialItems: readonly Item[] = []) => {
            const queue = [...initialItems];
            return {
              enqueue: (more: readonly Item[]) => {
                queue.push(...more);
                return more.length;
              },
              claimNext: () => queue.shift(),
              requeue: (it: Item) => queue.push(it),
              remaining: () => queue.length,
              totalAdded: () => queue.length,
            };
          },
          sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
          tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
          releaseReservation: () => {},
          runSoldier: async <R>(
            carrierId: string,
            work: (ctx: {
              carrierId: string;
              signal: AbortSignal;
              permitHeld: boolean;
            }) => Promise<R>,
          ) => {
            const value = await work({
              carrierId,
              signal: new AbortController().signal,
              permitHeld: true,
            });
            return { ok: true as const, value };
          },
          acquireCarrierSlotAndLaunch: async () => () => {},
        },
        browser: {
          withSession: async (
            _opts: unknown,
            fn: (session: {
              profileId: string;
              signal: AbortSignal;
              page: never;
              guard: () => void;
              onResponse: () => () => void;
              captureScreenshot: () => Promise<Uint8Array>;
            }) => Promise<unknown>,
          ) =>
            fn({
              profileId: 'p-1',
              signal: new AbortController().signal,
              page: {} as never,
              guard: () => {},
              onResponse: () => () => {},
              captureScreenshot: async () => new Uint8Array(),
            }),
        },
        googleSheets: {} as PluginHostSdk['googleSheets'],
        imageHost: { uploadDataUrlOrUrl: async () => null },
        capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
        http: { registerRoute: () => {} },
        events: { emit: () => {} },
        execution: { setParticipant: () => {} },
        log: () => {},
      } as unknown as PluginHostSdk;

      const runner = new PostExporterJobRunner(mockHost, store, {
        facebook: {
          platform: 'facebook',
          enabled: true,
          extract: async () => ({
            status: 'OK',
            posts: twRes?.posts ?? [],
            ...(twRes?.attributionConflicts
              ? { attributionConflicts: twRes.attributionConflicts }
              : {}),
            warnings: twRes?.warnings ?? [],
          }),
        },
      });
      const started = await runner.createAndStartJob({
        platform: 'facebook',
        mode: 'profile',
        urls: [profileUrl],
        maxCount: 3,
        profileIds: ['p-1'],
        enrich: {
          rehostImages: false,
          translateText: false,
          ocrImages: false,
          translateOcr: false,
          targetLang: 'zh-CN',
        },
        presetId: 'standard-17',
      });
      for (let i = 0; i < 60; i += 1) {
        const cur = store.getJob(started.job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const savedPosts = store.listPosts({ jobId: started.job.id });
      expect(savedPosts.map((p) => p.postId)).toEqual(['88800000000601', '88800000000603']);
      expect(store.getJob(started.job.id)?.warningCount).toBeGreaterThanOrEqual(1);
      expect(store.listJobItems(started.job.id)[0]?.errorMessage).toContain('归属待核对');
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Group A & B: handles multi-packet outer evidence, shared video IDs, and gate early-return filtering in both adapters and legacy SQLite runner', async () => {
    const owner = '999000000000001';
    const other = '999000000000002';
    const targetUrl = `https://www.facebook.com/profile.php?id=${owner}#`;
    const mkStory = (n: number, patch: Record<string, unknown> = {}) => ({
      __typename: 'Story',
      post_id: `88800000000000${n}`,
      creation_time: 1_797_213_600,
      message: { text: `demo${n}` },
      ...patch,
    });
    const mkAuthor = (id: string) => ({ actors: [{ id, name: '同名专页' }] });
    const mkLink = (id: string) => ({
      permalink_url: `https://www.facebook.com/permalink.php?story_fbid=pfbidTest&id=${id}`,
    });
    const sharedVideo = {
      attachments: [
        {
          media: {
            __typename: 'Video',
            id: '777000000000001',
            permalink_url: 'https://www.facebook.com/reel/777000000000001/',
          },
        },
      ],
    };

    // A1/A2: split packets in both orders produce identical conflict (synthetic /posts/ never masks outer permalink)
    const normalPkt = mkStory(1, mkAuthor(owner));
    const laterPkt = mkStory(1, mkLink(other));
    const parsedA = parseFbPayloads(
      [{ data: { node: laterPkt } }, { data: { node: normalPkt } }],
      targetUrl,
      'profile',
    );
    const parsedB = parseFbPayloads(
      [{ data: { node: normalPkt } }, { data: { node: laterPkt } }],
      targetUrl,
      'profile',
    );
    expect(
      partitionFacebookProfileCandidates(parsedA, targetUrl).attributionConflicts,
    ).toHaveLength(1);
    expect(
      partitionFacebookProfileCandidates(parsedB, targetUrl).attributionConflicts,
    ).toHaveLength(1);

    // A3: first actor has name only, outer content.story.actors has external ID
    const namedStory = mkStory(2, {
      actors: [{ name: '同名专页' }],
      comet_sections: { content: { story: mkAuthor(other) } },
    });
    const parsedNamed = parseFbPayloads([{ data: { node: namedStory } }], targetUrl, 'profile');
    expect(parsedNamed[0]?.authorId).toBe(other);
    expect(
      partitionFacebookProfileCandidates(parsedNamed, targetUrl).attributionConflicts,
    ).toHaveLength(1);

    // A4: Reel display wwwURL + outer external permalink_url keeps display URL & detects outer conflict
    const reelConflictStory = mkStory(5, {
      ...mkAuthor(owner),
      ...mkLink(other),
      wwwURL: 'https://www.facebook.com/reel/777000000000009/',
    });
    const parsedReelConflict = parseFbPayloads(
      [{ data: { node: reelConflictStory } }],
      targetUrl,
      'profile',
    );
    expect(parsedReelConflict[0]?.postUrl).toBe('https://www.facebook.com/reel/777000000000009/');
    expect(
      partitionFacebookProfileCandidates(parsedReelConflict, targetUrl).attributionConflicts,
    ).toHaveLength(1);

    // A7/A8: two distinct outer post_ids sharing same video ID never merge in either order
    const extVideoPost = mkStory(3, { ...mkAuthor(other), ...sharedVideo });
    const ownVideoRepost = mkStory(4, { ...mkAuthor(owner), ...sharedVideo, is_reshare: true });
    for (const pair of [
      [extVideoPost, ownVideoRepost],
      [ownVideoRepost, extVideoPost],
    ]) {
      const merged = parseFbPayloads(
        pair.map((node) => ({ data: { node } })),
        targetUrl,
        'profile',
      );
      expect(merged.map((p) => p.postId).sort()).toEqual(['888000000000003', '888000000000004']);
      expect(merged.find((p) => p.postId === '888000000000003')?.contentText).toBe('demo3');
      expect(merged.find((p) => p.postId === '888000000000004')?.contentText).toBe('demo4');
      const partitioned = partitionFacebookProfileCandidates(merged, targetUrl);
      expect(partitioned.accepted.map((p) => p.postId)).toEqual(['888000000000004']);
      expect(partitioned.attributionConflicts.map((c) => c.post.postId)).toEqual([
        '888000000000003',
      ]);
    }

    // A9: no explicit ID evidence -> unverifiable, never fabricated conflict or verified
    const unverified = parseFbPayloads([{ data: { node: mkStory(6, {}) } }], targetUrl, 'profile');
    expect(
      evaluateFacebookPagePostAttribution({
        platform: 'facebook',
        targetPageUrl: targetUrl,
        authorId: unverified[0]?.authorId,
        postUrl: unverified[0]?.postUrl,
      }).status,
    ).toBe('unverifiable');

    // Group B: Round 0 has 1 valid + 1 foreign, Round 1 hits LOGIN_REQUIRED / VERIFICATION_REQUIRED
    const adapter = createFacebookAdapter();
    const round0Ndjson = [
      JSON.stringify({ data: { node: mkStory(7, { ...mkAuthor(owner), ...mkLink(owner) }) } }),
      JSON.stringify({ data: { node: mkStory(9, { ...mkAuthor(other), ...mkLink(other) }) } }),
    ].join('\n');

    for (const gateStatus of ['VERIFICATION_REQUIRED', 'LOGIN_REQUIRED'] as const) {
      let twRounds = 0;
      let twReads = 0;
      const twHandle: PluginTabWorkerHandle = {
        tabId: 88,
        url: targetUrl,
        call: async <T = unknown>(name: string) => {
          if (name === 'installInterceptor') return { patched: true } as T;
          if (name === 'readSsrAndGate') {
            return {
              gate: { status: twRounds > 0 ? gateStatus : 'OK' },
              title: 'Synthetic',
              url: targetUrl,
              scripts: [],
            } as T;
          }
          if (name === 'scrollStep') {
            twRounds += 1;
            return { scrollY: 800, scrollHeight: 5000 } as T;
          }
          if (name === 'drainPackets') {
            twReads += 1;
            return {
              packets: [
                {
                  seq: 1,
                  rawText: round0Ndjson,
                  url: 'https://www.facebook.com/api/graphql',
                  status: 200,
                },
              ],
              nextCursor: 1,
            } as T;
          }
          throw Error(`unexpected tab call: ${name}`);
        },
      };
      const twGateRes = await adapter.extractWithTabWorker?.({
        mode: 'profile',
        targetUrl,
        maxCount: 3,
        dateFromMs: null,
        dateToMs: null,
        onlyReels: false,
        signal: new AbortController().signal,
        handle: twHandle,
        timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      });
      expect(twGateRes?.status).toBe(gateStatus);
      expect(twRounds).toBe(1);
      expect(twReads).toBe(1);
      expect(twGateRes?.posts.map((p) => p.postId)).toEqual(['888000000000007']);
      expect(twGateRes?.attributionConflicts?.map((p) => p.postId)).toEqual(['888000000000009']);

      // Session route check with real temp SQLite legacy PostExporterJobRunner
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pe-gate-attr-'));
      const db = new DatabaseSync(path.join(tmpDir, 'legacy.sqlite'));
      try {
        const store = new PostExporterStore(db as unknown as PluginSqliteDatabase);
        const mockHost = {
          signal: new AbortController().signal,
          profiles: {
            list: async () => [
              {
                id: 'p-1',
                name: 'P1',
                online: true,
                readyForTasks: true,
                supportsTabWorkers: false,
                supportsAgentBrowser: true,
              },
            ],
          },
          workboard: {
            getBrowserConcurrency: () => 1,
            sortTargetsOnlineFirst: (ids: readonly string[]) => [...ids],
            tryReserve: async (ids: readonly string[]) => ({ reservedIds: [...ids], busyIds: [] }),
            releaseReservation: () => {},
            createPool: <T>(items: readonly T[]) => {
              const queue = [...items];
              return {
                enqueue: (more: readonly T[]) => {
                  queue.push(...more);
                  return more.length;
                },
                claimNext: () => queue.shift(),
                requeue: (it: T) => queue.push(it),
                remaining: () => queue.length,
                totalAdded: () => queue.length,
              };
            },
            runSoldier: async <R>(
              carrierId: string,
              work: (ctx: {
                carrierId: string;
                signal: AbortSignal;
                permitHeld: boolean;
              }) => Promise<R>,
            ) => ({
              ok: true as const,
              value: await work({
                carrierId,
                signal: new AbortController().signal,
                permitHeld: true,
              }),
            }),
            acquireCarrierSlotAndLaunch: async () => () => {},
          },
          browser: {
            withSession: async (
              _opts: unknown,
              fn: (session: {
                profileId: string;
                signal: AbortSignal;
                page: never;
                guard: () => void;
                onResponse: () => () => void;
                captureScreenshot: () => Promise<Uint8Array>;
              }) => Promise<unknown>,
            ) =>
              fn({
                profileId: 'p-1',
                signal: new AbortController().signal,
                page: {} as never,
                guard: () => {},
                onResponse: () => () => {},
                captureScreenshot: async () => new Uint8Array(),
              }),
          },
          googleSheets: {} as PluginHostSdk['googleSheets'],
          imageHost: { uploadDataUrlOrUrl: async () => null },
          capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
          http: { registerRoute: () => {} },
          events: { emit: () => {} },
          execution: { setParticipant: () => {} },
          log: () => {},
        } as unknown as PluginHostSdk;

        const runner = new PostExporterJobRunner(mockHost, store, {
          facebook: {
            platform: 'facebook',
            enabled: true,
            extract: async () => twGateRes ?? { status: gateStatus, posts: [], warnings: [] },
          },
        });
        const started = await runner.createAndStartJob({
          platform: 'facebook',
          mode: 'profile',
          urls: [targetUrl],
          maxCount: 3,
          profileIds: ['p-1'],
          enrich: {
            rehostImages: false,
            translateText: false,
            ocrImages: false,
            translateOcr: false,
            targetLang: 'zh-CN',
          },
          presetId: 'standard-17',
        });
        const expectedJobStatus =
          gateStatus === 'VERIFICATION_REQUIRED' ? 'verification_required' : 'login_required';
        for (let i = 0; i < 60; i += 1) {
          const cur = store.getJob(started.job.id);
          if (
            cur?.status === expectedJobStatus ||
            cur?.status === 'completed' ||
            cur?.status === 'failed'
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        const savedJob = store.getJob(started.job.id);
        expect(savedJob?.status).toBe(expectedJobStatus);
        expect(savedJob?.extractedPosts).toBe(1);
        expect(store.listPosts({ jobId: started.job.id }).map((p) => p.postId)).toEqual([
          '888000000000007',
        ]);
      } finally {
        db.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('Reel cross-round identity convergence: in-place replacement across tab & session preserves order, per-round progress, maxCount, attribution, gate stop, Stage 0 parity, and single-source fallback', async () => {
    const owner = '999000000000001';
    const other = '999000000000002';
    const targetUrl = `https://www.facebook.com/profile.php?id=${owner}#`;
    const videoId = '777000000000001';
    const mkStory = (n: number, patch: Record<string, unknown> = {}) => ({
      __typename: 'Story',
      post_id: `88800000000000${n}`,
      creation_time: 1_797_213_600,
      message: { text: `demo${n}` },
      ...patch,
    });
    const mkAuthor = (id: string) => ({ actors: [{ id, name: '同名专页' }] });
    const sharedVideo = {
      attachments: [
        {
          media: {
            __typename: 'Video',
            id: videoId,
            permalink_url: `https://www.facebook.com/reel/${videoId}/`,
          },
        },
      ],
    };
    const videoFirst = {
      data: {
        video: {
          __typename: 'Video',
          id: videoId,
          permalink_url: `https://www.facebook.com/reel/${videoId}/`,
          creation_story: mkStory(0, { post_id: videoId }),
        },
      },
    };
    const fullStory = (authorId: string) => ({
      data: { node: mkStory(1, { ...mkAuthor(authorId), ...sharedVideo }) },
    });
    const otherStory = mkStory(7, mkAuthor(owner));
    const adapter = createFacebookAdapter();

    const runChannel = async (
      channel: 'tab' | 'session',
      packets: readonly unknown[],
      opts?: { readonly url?: string; readonly max?: number; readonly gate?: boolean },
    ) => {
      const url = opts?.url ?? targetUrl;
      const max = opts?.max ?? 3;
      const gate = Boolean(opts?.gate);
      const progressLog: number[] = [];
      let scroll = 0;
      let reads = 0;
      const blocked = () => gate && scroll >= packets.length;
      const baseInput = {
        mode: 'profile' as const,
        targetUrl: url,
        maxCount: max,
        dateFromMs: (url === targetUrl ? 1_797_213_600 : 1_791_167_457) * 1000 - 86_400_000,
        dateToMs: null,
        onlyReels: false,
        signal: new AbortController().signal,
        onProgress: (count: number) => progressLog.push(count),
      };
      if (channel === 'tab') {
        const handle: PluginTabWorkerHandle = {
          tabId: 91,
          url,
          call: async <T = unknown>(name: string) => {
            if (name === 'installInterceptor') return { patched: true } as T;
            if (name === 'readSsrAndGate') {
              return {
                url,
                title: 'synthetic',
                gate: { status: blocked() ? 'VERIFICATION_REQUIRED' : 'OK' },
                scripts: scroll === 0 ? [JSON.stringify(packets[0])] : [],
              } as T;
            }
            if (name === 'scrollStep') {
              scroll += 1;
              return { scrollY: 700 * scroll, scrollHeight: 10_000 } as T;
            }
            if (name === 'drainPackets') {
              expect(blocked()).toBe(false);
              if (scroll === 0 || !packets[scroll]) {
                return { packets: [], nextCursor: scroll } as T;
              }
              reads += 1;
              return {
                packets: [
                  {
                    seq: scroll,
                    status: 200,
                    url: 'https://www.facebook.com/api/graphql',
                    rawText: JSON.stringify(packets[scroll]),
                  },
                ],
                nextCursor: scroll,
              } as T;
            }
            throw Error(`unexpected tab call: ${name}`);
          },
        };
        const res = await adapter.extractWithTabWorker?.({
          ...baseInput,
          handle,
          timing: { initialSettleMs: 0, scrollWaitMs: 0 },
        });
        return { res: res!, progressLog, scroll, reads };
      }

      const win = new Window({ url: 'https://example.invalid/' });
      const prevWin = globalThis.window;
      const prevDoc = globalThis.document;
      (globalThis as unknown as { window: unknown }).window = win;
      (globalThis as unknown as { document: unknown }).document = win.document;
      win.document.body.innerHTML = '<main role="feed">合成</main>';
      let deliver: () => void = () => {};
      const session = {
        profileId: 'p-reel',
        signal: baseInput.signal,
        guard() {},
        onResponse(
          filter: (r: { url: string; status: number }) => boolean,
          handler: (r: { url: string; status: number; text: () => Promise<string> }) => void,
        ) {
          deliver = () => {
            if (!packets[scroll]) return;
            const resp = {
              url: 'https://www.facebook.com/api/graphql',
              status: 200,
              text: async () => {
                reads += 1;
                return JSON.stringify(packets[scroll]);
              },
            };
            if (filter(resp)) handler(resp);
          };
          return () => {};
        },
        captureScreenshot: async () => new Uint8Array(),
        page: {
          url: () => url,
          goto: async () => {
            deliver();
          },
          waitForTimeout: async () => {},
          evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
            if (String(fn).includes('scrollBy')) {
              scroll += 1;
              if (blocked()) win.document.body.textContent = '安全检查';
              else deliver();
              return undefined;
            }
            return fn(...args);
          },
        },
      };
      try {
        const res = await adapter.extract({
          ...baseInput,
          session: session as unknown as Parameters<typeof adapter.extract>[0]['session'],
        });
        return { res, progressLog, scroll, reads };
      } finally {
        await win.close();
        (globalThis as unknown as { window: unknown }).window = prevWin;
        (globalThis as unknown as { document: unknown }).document = prevDoc;
      }
    };

    for (const channel of ['tab', 'session'] as const) {
      // 1) Video first -> own formal story: per-round progress stays [1, 1], returns formal ID only, no recordKey leak
      const ownUpgrade = await runChannel(channel, [videoFirst, fullStory(owner)]);
      expect(ownUpgrade.res.status).toBe('OK');
      expect(ownUpgrade.progressLog).toEqual([1, 1]);
      expect(ownUpgrade.res.posts.map((p) => p.postId)).toEqual(['888000000000001']);
      expect(ownUpgrade.res.posts[0]?.postUrl).toBe(`https://www.facebook.com/reel/${videoId}/`);
      expect('recordKey' in (ownUpgrade.res.posts[0] ?? {})).toBe(false);
      expect(ownUpgrade.res.attributionConflicts ?? []).toEqual([]);

      // 2) Video first -> foreign formal story -> next round gate: immediate stop, 0 valid posts, 1 conflict
      const extGate = await runChannel(channel, [videoFirst, fullStory(other)], { gate: true });
      expect(extGate.res.status).toBe('VERIFICATION_REQUIRED');
      expect(extGate.scroll).toBe(2);
      expect(extGate.progressLog).toEqual([1, 1]);
      expect(extGate.res.posts).toEqual([]);
      expect((extGate.res.attributionConflicts ?? []).map((p) => p.postId)).toEqual([
        '888000000000001',
      ]);

      // 3) maxCount=2: upgraded Reel does NOT consume 2 slots; sibling post 7 is preserved with 0 extra scrolls
      const maxTwo = await runChannel(
        channel,
        [videoFirst, { data: { nodes: [fullStory(owner).data.node, otherStory] } }],
        { max: 2 },
      );
      expect(maxTwo.scroll).toBe(1);
      expect(maxTwo.progressLog).toEqual([1, 2]);
      expect(maxTwo.res.posts.map((p) => p.postId)).toEqual(['888000000000001', '888000000000007']);

      // 4) Single-source video without later formal story stays backward compatible
      const solo = await runChannel(channel, [videoFirst]);
      expect(solo.res.posts.map((p) => p.postId)).toEqual([videoId]);

      // 5) Two distinct outer stories sharing same video ID stay separate across rounds
      const extOrig = { data: { node: mkStory(3, { ...mkAuthor(other), ...sharedVideo }) } };
      const ownRepost = {
        data: { node: mkStory(4, { ...mkAuthor(owner), ...sharedVideo, is_reshare: true }) },
      };
      const sharedCheck = await runChannel(channel, [extOrig, ownRepost]);
      expect(sharedCheck.res.posts.map((p) => p.postId)).toEqual(['888000000000004']);
      expect((sharedCheck.res.attributionConflicts ?? []).map((p) => p.postId)).toEqual([
        '888000000000003',
      ]);
    }

    // 6) Stored Stage 0 Reel fixture both orders via tab channel
    const fixture = loadStage0Fixture();
    const storedUrl = 'https://www.facebook.com/profile.php?id=100064599135258';
    for (const pair of [
      [fixture.reelSsrScripts.videoScript, fixture.reelSsrScripts.storyScript],
      [fixture.reelSsrScripts.storyScript, fixture.reelSsrScripts.videoScript],
    ]) {
      const stage0Res = await runChannel('tab', pair, { url: storedUrl });
      expect(stage0Res.res.posts.map((p) => p.postId)).toEqual(['1553722560124367']);
      expect(stage0Res.res.posts[0]?.postUrl).toBe(
        'https://www.facebook.com/reel/942202521847225/',
      );
      expect(stage0Res.res.attributionConflicts ?? []).toEqual([]);
    }
  });
});
