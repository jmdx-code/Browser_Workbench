import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Window } from 'happy-dom';
import type {
  BrowserServiceId,
  PluginBrowserServiceDriver,
  PluginHostSdk,
  PluginProfileSummary,
  PluginSqliteDatabase,
  PluginSqliteStatement,
  PluginTabWorkerEnsureOptions,
  PluginTabWorkerHandle,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import {
  captureFbTimelineTemplateFromBody,
  extractFbPageInfoFromRawNdjson,
  handleFetchFbTimelineCursorPage,
  handleReadFbTimelineTemplate,
} from '../plugins/post-exporter/browser/_fb-graphql.js';
import { detectPlatformGate } from '../plugins/post-exporter/browser/_gates.js';
import { runEnrichmentPipeline } from '../plugins/post-exporter/server/enrichment-pipeline.js';
import { PostExporterJobRunner } from '../plugins/post-exporter/server/job-runner.js';
import { registerSocialServiceDrivers } from '../plugins/post-exporter/server/service-drivers.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import {
  extractPlatformWithTabWorker,
  resolveWarmOriginUrlForPlatform,
} from '../plugins/post-exporter/server/tab-worker-platform-extract.js';
import {
  compactCapturedText,
  extractYtBrowseContinuationTokenBrowser,
  pruneYtNextPayload,
  pruneYtReelWatchPayload,
} from '../plugins/post-exporter/browser/_filters.js';
import {
  extractIgAppId,
  handleFetchIgProfileApi,
  handleFetchIgShortcodeSsr,
  handleReadIgDomPostLinks,
} from '../plugins/post-exporter/browser/_ig-api.js';
import {
  compactYtPlayer,
  extractIgSsrScriptsFromHtml,
} from '../plugins/post-exporter/browser/_ssr.js';
import {
  handleYtInnertubeBrowse,
  handleYtInnertubeNext,
  handleYtInnertubePlayer,
  handleYtInnertubeReelWatch,
  handleYtInnertubeResolveUrl,
} from '../plugins/post-exporter/browser/_yt-innertube.js';
import {
  formatPostsAsTsv,
  formatPostsAsUtf8BomCsv,
} from '../plugins/post-exporter/server/export-formatter.js';
import { STANDARD_17_COLUMNS } from '../plugins/post-exporter/server/types.js';
import { createFbStreamAccumulator } from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import { createFbProfileCandidateTracker } from '../plugins/post-exporter/server/adapters/fb-profile-candidate-tracker.js';
import { detectIgSecurityGate } from '../plugins/post-exporter/server/adapters/ig-adapter.js';
import {
  createIgStreamAccumulator,
  extractIgShortcodeFromUrl,
  extractIgUsernameFromUrl,
  filterIgPostsForTarget,
} from '../plugins/post-exporter/server/adapters/ig-packet-parser.js';
import {
  extractAssignedJsonObject,
  parseHumanCount,
  parseRelativeTimeTextToEpochMs,
} from '../plugins/post-exporter/server/adapters/shared-helpers.js';
import { detectTikTokSecurityGate } from '../plugins/post-exporter/server/adapters/tt-adapter.js';
import {
  createTikTokStreamAccumulator,
  extractTikTokItemIdFromUrl,
  extractTikTokUsernameFromUrl,
  filterTikTokPostsForTarget,
} from '../plugins/post-exporter/server/adapters/tt-packet-parser.js';
import { detectYtSecurityGate } from '../plugins/post-exporter/server/adapters/yt-adapter.js';
import {
  extractYtBrowseContinuationToken,
  extractYtChannelListCandidates,
  extractYtHasCaptions,
  extractYtVideoIdFromUrl,
  normalizeYtTargetUrl,
  parseYtWatchHtml,
  parseYtWatchPayloads,
} from '../plugins/post-exporter/server/adapters/yt-packet-parser.js';

interface MultiPlatformStage0Fixture {
  igSingleScript: unknown;
  igNoisePacket: unknown;
  igProfileTimelinePacket: unknown;
  ytWatchPlayer: unknown;
  ytWatchLikeNode: unknown;
  ytChannelData: unknown;
  ttExplorePacket: {
    hasMore: boolean;
    itemList: Array<{
      id: string;
      desc: string;
      createTime: number;
      author: { id: string; uniqueId: string; nickname: string };
      stats: Record<string, number>;
      statsV2: Record<string, string>;
      video: Record<string, string>;
      imagePost: unknown;
      isPinnedItem: boolean;
    }>;
  };
}

function loadMultiFixture(): MultiPlatformStage0Fixture {
  const fixturePath = path.resolve('tests/fixtures/multi-platform-stage0-samples.json');
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as MultiPlatformStage0Fixture;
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

test('parses human counts, relative timestamps, and string-aware balanced JSON assignments', () => {
  assert.equal(parseHumanCount('24 人赞过'), 24);
  assert.equal(parseHumanCount('1,234'), 1234);
  assert.equal(parseHumanCount('1.5K likes'), 1500);
  assert.equal(parseHumanCount('2.4万'), 24000);
  assert.equal(parseHumanCount('3.2M'), 3_200_000);

  const fixedNow = Date.UTC(2026, 11, 3, 12, 0, 0);
  assert.equal(parseRelativeTimeTextToEpochMs('6小时前', fixedNow), fixedNow - 6 * 3_600_000);
  assert.equal(parseRelativeTimeTextToEpochMs('3 days ago', fixedNow), fixedNow - 3 * 86_400_000);

  const html = `<script>var ytInitialPlayerResponse = {"a":{"b":"escaped } brace \\" inside"},"n":42};var other=1;</script>`;
  assert.deepEqual(extractAssignedJsonObject(html, 'var ytInitialPlayerResponse ='), {
    a: { b: 'escaped } brace " inside' },
    n: 42,
  });
});

test('parses real Stage 0 Instagram single post and isolates recommended noise feed items', () => {
  const fixture = loadMultiFixture();
  const targetUrl = 'https://www.instagram.com/p/DgetCLLH-Po/';
  assert.equal(extractIgShortcodeFromUrl(targetUrl), 'DgetCLLH-Po');
  assert.equal(
    extractIgUsernameFromUrl('https://www.instagram.com/myanmar_worship/reels/'),
    'myanmar_worship',
  );
  assert.equal(extractIgUsernameFromUrl(targetUrl), null);

  const acc = createIgStreamAccumulator(targetUrl, 'single');
  acc.ingestJsonObject(
    fixture.igNoisePacket,
    'ig_graphql',
    'https://www.instagram.com/graphql/query',
  );
  acc.ingestSsrScriptText(JSON.stringify(fixture.igSingleScript));

  const matched = filterIgPostsForTarget(acc.finalize(), targetUrl, 'single');
  assert.equal(matched.length, 1);
  const post = matched[0];
  assert.ok(post);
  assert.equal(post.platform, 'instagram');
  assert.equal(post.postId, '4043867576955036648');
  assert.equal(post.postUrl, 'https://www.instagram.com/p/DgetCLLH-Po/');
  assert.equal(post.publishedAtEpochMs, 1796286603 * 1000);
  assert.equal(post.likesCount, 2);
  assert.equal(post.commentsCount, 0);
  assert.ok(post.contentText.includes('ဆုတောင်းသောသူ'));
  assert.equal(post.authorId, '6033901278');
  assert.equal(post.authorName, 'myanmar_worship');
  assert.equal(post.editedStatus, '未改贴');
  assert.equal(post.postType, '图文');
  assert.ok(post.imageUrls.length > 0);
});

test('parses real Stage 0 Instagram profile timeline including pinned posts, Clips/Reels, and carousel images', () => {
  const fixture = loadMultiFixture();
  const targetUrl = 'https://www.instagram.com/myanmar_worship/';
  const acc = createIgStreamAccumulator(targetUrl, 'profile');
  acc.ingestJsonObject(
    fixture.igNoisePacket,
    'ig_graphql',
    'https://www.instagram.com/graphql/query',
  );
  acc.ingestJsonObject(
    fixture.igProfileTimelinePacket,
    'ig_graphql',
    'https://www.instagram.com/api/graphql',
  );
  acc.ingestJsonObject(
    {
      data: {
        xdt_api__v1__feed__user_timeline_graphql_connection: {
          page_info: { has_next_page: false },
          edges: [
            {
              node: {
                pk: '9988776655',
                code: 'CarouselTest1',
                taken_at: 1796300000,
                media_type: 8,
                like_count: 88,
                comment_count: 9,
                reshare_count: 4,
                caption_is_edited: true,
                caption: { text: 'Carousel caption' },
                user: { pk: '6033901278', username: 'myanmar_worship' },
                carousel_media: [
                  {
                    image_versions2: {
                      candidates: [{ url: 'https://cdn.ig/c1.jpg', width: 1080, height: 1080 }],
                    },
                  },
                  {
                    image_versions2: {
                      candidates: [{ url: 'https://cdn.ig/c2.jpg', width: 1080, height: 1080 }],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
    'ig_graphql',
  );

  const filtered = filterIgPostsForTarget(acc.finalize(), targetUrl, 'profile');
  assert.equal(
    filtered.some((p) => p.authorName === 'ali.diyideas'),
    false,
  );
  assert.equal(acc.hasNextPage(), false);

  const pinned = filtered.find((p) => p.code === 'CyPOl5SRv5P');
  assert.equal(pinned?.isPinned, true);
  assert.equal(pinned?.sharesCount, 2);

  const reel = filtered.find((p) => p.code === 'DgeD5nRq2hI');
  assert.equal(reel?.postType, '短视频');
  assert.equal(reel?.postUrl, 'https://www.instagram.com/reel/DgeD5nRq2hI/');

  const carousel = filtered.find((p) => p.code === 'CarouselTest1');
  assert.equal(carousel?.editedStatus, '已改贴');
  assert.deepEqual(carousel?.imageUrls, ['https://cdn.ig/c1.jpg', 'https://cdn.ig/c2.jpg']);

  assert.equal(
    detectIgSecurityGate('https://www.instagram.com/challenge/', '').status,
    'VERIFICATION_REQUIRED',
  );
  assert.equal(
    detectIgSecurityGate('https://www.instagram.com/accounts/login/', '').status,
    'LOGIN_REQUIRED',
  );
  assert.equal(detectIgSecurityGate(targetUrl, 'Log in to see photos', 3).status, 'OK');
});

test('parses real Stage 0 YouTube single video, balanced HTML scripts, /youtubei/v1/next comments, and channel lockups', () => {
  const fixture = loadMultiFixture();
  assert.equal(extractYtVideoIdFromUrl('https://youtu.be/vFsbvyZXOVg?t=12'), 'vFsbvyZXOVg');
  assert.equal(extractYtVideoIdFromUrl('https://www.youtube.com/shorts/AbC123_xy'), 'AbC123_xy');
  assert.equal(
    normalizeYtTargetUrl('https://www.youtube.com/@MyanmarWorship', 'profile'),
    'https://www.youtube.com/@MyanmarWorship/videos',
  );

  const post = parseYtWatchPayloads({
    ytPlayer: fixture.ytWatchPlayer,
    ytInitialData: fixture.ytWatchLikeNode,
    nextPayloads: [{ commentsHeaderRenderer: { commentsCount: { simpleText: '17' } } }],
    targetUrl: 'https://www.youtube.com/watch?v=vFsbvyZXOVg',
    mode: 'single',
  });
  assert.ok(post);
  assert.equal(post.platform, 'youtube');
  assert.equal(post.postId, 'vFsbvyZXOVg');
  assert.equal(post.postUrl, 'https://www.youtube.com/watch?v=vFsbvyZXOVg');
  assert.equal(post.publishedAtEpochMs, Date.parse('2026-11-25T18:30:23-08:00'));
  assert.equal(post.likesCount, 24);
  assert.equal(post.commentsCount, 17);
  assert.equal(post.viewsCount, 296);
  assert.equal(post.authorId, 'UC6hxOa_5_5joh2CkixWc73g');
  assert.equal(post.authorName, 'Myanmar Worship');
  assert.equal(post.postType, '视频');
  assert.equal(
    post.contentText.startsWith('Arise And Shine | Challenge #42\n___________________'),
    true,
  );
  assert.ok(post.contentText.indexOf('Challenge 42!!') > 0);

  const html = `<script>var ytInitialPlayerResponse = ${JSON.stringify(fixture.ytWatchPlayer)};</script><script>var ytInitialData = ${JSON.stringify(fixture.ytWatchLikeNode)};</script>`;
  const fromHtml = parseYtWatchHtml(
    html,
    'https://www.youtube.com/watch?v=vFsbvyZXOVg',
    'profile',
    'https://www.youtube.com/@MyanmarWorship/videos',
  );
  assert.equal(fromHtml?.postId, 'vFsbvyZXOVg');
  assert.equal(fromHtml?.likesCount, 24);

  const chanRes = extractYtChannelListCandidates(
    fixture.ytChannelData,
    undefined,
    '',
    Date.UTC(2026, 11, 3, 12, 0, 0),
  );
  assert.equal(chanRes.channelMeta.authorId, 'UC6hxOa_5_5joh2CkixWc73g');
  assert.ok(chanRes.candidates.length >= 3);
  assert.equal(chanRes.candidates[0]?.videoId, '0_0C-_TeMfs');
  assert.equal(chanRes.candidates[0]?.viewsCount, 53);

  const combinedChannel = {
    legacy: {
      videoRenderer: {
        videoId: 'legacy123',
        title: { simpleText: 'Legacy Video' },
        viewCountText: { simpleText: '1,200 views' },
        publishedTimeText: { simpleText: '2 days ago' },
        thumbnail: {
          thumbnails: [
            { url: 'https://i.ytimg.com/vi/legacy123/hqdefault.jpg', width: 480, height: 360 },
          ],
        },
      },
    },
    shorts: {
      shortsLockupViewModel: {
        onTap: {
          innertubeCommand: {
            commandMetadata: { webCommandMetadata: { url: '/shorts/short999' } },
          },
        },
        overlayMetadata: {
          primaryText: { content: 'Short Title' },
          secondaryText: { content: '2.5K views' },
        },
        thumbnail: {
          sources: [{ url: 'https://i.ytimg.com/vi/short999/oar2.jpg', width: 405, height: 720 }],
        },
      },
    },
  };
  const multiChan = extractYtChannelListCandidates(combinedChannel);
  assert.deepEqual(
    multiChan.candidates.map((c) => c.videoId),
    ['legacy123', 'short999'],
  );
  assert.equal(multiChan.candidates[1]?.isShort, true);
  assert.equal(multiChan.candidates[1]?.viewsCount, 2500);

  assert.equal(
    detectYtSecurityGate('https://www.google.com/sorry/index?continue=...', '').status,
    'VERIFICATION_REQUIRED',
  );
  assert.equal(
    detectYtSecurityGate('https://www.youtube.com/watch?v=1', "Sign in to confirm you're not a bot")
      .status,
    'VERIFICATION_REQUIRED',
  );
});

test('parses real Stage 0 TikTok itemList, __UNIVERSAL_DATA_FOR_REHYDRATION__, imagePost, and detects SlardarWAF', () => {
  const fixture = loadMultiFixture();
  const firstItem = fixture.ttExplorePacket.itemList[0];
  assert.ok(firstItem);

  const targetVideoUrl = `https://www.tiktok.com/@${firstItem.author.uniqueId}/video/${firstItem.id}`;
  assert.equal(extractTikTokItemIdFromUrl(targetVideoUrl), firstItem.id);
  assert.equal(
    extractTikTokUsernameFromUrl('https://www.tiktok.com/@lifemotivate66'),
    'lifemotivate66',
  );

  const acc = createTikTokStreamAccumulator(targetVideoUrl, 'single');
  acc.ingestJsonObject(
    fixture.ttExplorePacket,
    'tt_api_packet',
    'https://www.tiktok.com/api/explore/item_list/',
  );
  acc.ingestUniversalDataText(
    JSON.stringify({
      __DEFAULT_SCOPE__: {
        'webapp.video-detail': {
          itemInfo: {
            itemStruct: {
              id: '888877776666',
              desc: 'Photo carousel post',
              createTime: 1796200000,
              author: { id: '9001', uniqueId: 'creator_photo', nickname: 'Photo Creator' },
              stats: { diggCount: 40, commentCount: 5, shareCount: 3, playCount: 500 },
              imagePost: {
                images: [
                  { imageURL: { urlList: ['https://p16.tiktokcdn.com/photo1.jpg'] } },
                  { imageURL: { urlList: ['https://p16.tiktokcdn.com/photo2.jpg'] } },
                ],
              },
              isPinnedItem: true,
            },
          },
        },
      },
    }),
  );

  const singleMatched = filterTikTokPostsForTarget(acc.finalize(), targetVideoUrl, 'single');
  assert.equal(singleMatched.length, 1);
  assert.equal(singleMatched[0]?.postId, firstItem.id);
  assert.equal(singleMatched[0]?.likesCount, 3631);
  assert.equal(singleMatched[0]?.commentsCount, 46);
  assert.equal(singleMatched[0]?.sharesCount, 829);
  assert.equal(singleMatched[0]?.viewsCount, 105800);
  assert.equal(singleMatched[0]?.postType, '短视频');

  const photoUrl = 'https://www.tiktok.com/@creator_photo/photo/888877776666';
  const photoMatched = filterTikTokPostsForTarget(acc.finalize(), photoUrl, 'single');
  assert.equal(photoMatched[0]?.postType, '图文');
  assert.equal(photoMatched[0]?.isPinned, true);
  assert.deepEqual(photoMatched[0]?.imageUrls, [
    'https://p16.tiktokcdn.com/photo1.jpg',
    'https://p16.tiktokcdn.com/photo2.jpg',
  ]);

  const profFiltered = filterTikTokPostsForTarget(
    acc.finalize(),
    'https://www.tiktok.com/@creator_photo',
    'profile',
  );
  assert.deepEqual(
    profFiltered.map((p) => p.postId),
    ['888877776666'],
  );

  assert.equal(
    detectTikTokSecurityGate('https://www.tiktok.com/@x', 'Please drag the slider').status,
    'VERIFICATION_REQUIRED',
  );
  assert.equal(
    detectTikTokSecurityGate('https://www.tiktok.com/@x', '', true).status,
    'VERIFICATION_REQUIRED',
  );
});

test('rejects unsupported group mode on non-Facebook platforms and exports multi-platform posts into 17 columns', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wb-post-exporter-multi-'));
  const db = openTestSqlite(path.join(tmpDir, 'plugin.sqlite'));
  try {
    const store = new PostExporterStore(db);
    const mockHost = {
      pluginId: 'post-exporter',
      pluginVersion: '1.1.0',
      dataDir: tmpDir,
      signal: new AbortController().signal,
      storage: { openSqlite: () => db },
      profiles: { list: async () => [] },
      workboard: {} as PluginHostSdk['workboard'],
      browser: {} as PluginHostSdk['browser'],
      googleSheets: {} as PluginHostSdk['googleSheets'],
      imageHost: { uploadDataUrlOrUrl: async () => null },
      capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
    } as unknown as PluginHostSdk;

    const runner = new PostExporterJobRunner(mockHost, store);
    await assert.rejects(
      runner.createAndStartJob({
        platform: 'instagram',
        mode: 'group',
        urls: ['https://www.instagram.com/myanmar_worship/'],
        maxCount: 5,
        profileIds: [],
        enrich: {
          rehostImages: false,
          translateText: false,
          ocrImages: false,
          translateOcr: false,
          transcribeAudio: false,
          targetLang: 'zh-CN',
        },
        presetId: 'standard-17',
      }),
      /不支持「小组」模式/,
    );

    const fixture = loadMultiFixture();
    const ytPost = parseYtWatchPayloads({
      ytPlayer: fixture.ytWatchPlayer,
      ytInitialData: fixture.ytWatchLikeNode,
      targetUrl: 'https://www.youtube.com/watch?v=vFsbvyZXOVg',
      mode: 'single',
    });
    assert.ok(ytPost);

    const tsv = formatPostsAsTsv([ytPost], STANDARD_17_COLUMNS);
    assert.ok(tsv.includes('#vFsbvyZXOVg'));
    assert.ok(tsv.includes('#UC6hxOa_5_5joh2CkixWc73g'));
    const csv = formatPostsAsUtf8BomCsv([ytPost], STANDARD_17_COLUMNS);
    assert.equal(csv.startsWith('\uFEFF'), true);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractPlatformWithTabWorker drives IG/TT/YT parsers via interceptor RPCs and stops on security gates', async () => {
  const fixture = loadMultiFixture();
  const mkHandle = (
    handlers: Record<string, (params?: unknown) => unknown>,
  ): PluginTabWorkerHandle => ({
    profileId: 'p-1',
    tabId: 101,
    windowId: 1,
    url: 'https://example.com',
    title: 'Test',
    workerKey: 'post-exporter--interceptor',
    workerVersion: '1.0.0',
    reused: false,
    created: true,
    call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      const fn = handlers[method];
      if (!fn) throw Error(`Missing mock method ${method}`);
      return fn(params) as T;
    },
    close: async () => true,
  });

  // 1. Instagram single post via readSsrAndGate
  const igRes = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'single',
    targetUrl: 'https://www.instagram.com/p/DgetCLLH-Po/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    signal: new AbortController().signal,
    handle: mkHandle({
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/p/DgetCLLH-Po/',
        title: 'IG Post',
        gate: { status: 'OK' },
        scripts: [JSON.stringify(fixture.igSingleScript)],
      }),
      drainPackets: () => ({
        packets: [
          {
            seq: 1,
            url: 'https://www.instagram.com/graphql/query',
            status: 200,
            rawText: JSON.stringify(fixture.igNoisePacket),
          },
        ],
        nextCursor: 1,
      }),
    }),
  });
  assert.equal(igRes.status, 'OK');
  assert.equal(igRes.posts.length, 1);
  assert.equal(igRes.posts[0]?.postId, '4043867576955036648');

  // 2. TikTok explore/packet extraction via drainPackets
  const firstTt = fixture.ttExplorePacket.itemList[0];
  assert.ok(firstTt);
  const ttRes = await extractPlatformWithTabWorker({
    platform: 'tiktok',
    mode: 'single',
    targetUrl: `https://www.tiktok.com/@${firstTt.author.uniqueId}/video/${firstTt.id}`,
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    signal: new AbortController().signal,
    handle: mkHandle({
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: `https://www.tiktok.com/@${firstTt.author.uniqueId}/video/${firstTt.id}`,
        title: 'TikTok',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({
        packets: [
          {
            seq: 1,
            url: 'https://www.tiktok.com/api/explore/item_list/',
            status: 200,
            rawText: JSON.stringify(fixture.ttExplorePacket),
          },
        ],
        nextCursor: 1,
      }),
    }),
  });
  assert.equal(ttRes.status, 'OK');
  assert.equal(ttRes.posts[0]?.postId, firstTt.id);

  // 3. YouTube watch extraction + gate abort
  const ytRes = await extractPlatformWithTabWorker({
    platform: 'youtube',
    mode: 'single',
    targetUrl: 'https://www.youtube.com/watch?v=vFsbvyZXOVg',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    signal: new AbortController().signal,
    handle: mkHandle({
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.youtube.com/watch?v=vFsbvyZXOVg',
        title: 'YouTube',
        gate: { status: 'OK' },
        scripts: [
          JSON.stringify({
            ytInitialPlayerResponse: fixture.ytWatchPlayer,
            ytInitialData: fixture.ytWatchLikeNode,
          }),
        ],
      }),
      drainPackets: () => ({
        packets: [
          {
            seq: 1,
            url: 'https://www.youtube.com/youtubei/v1/next',
            status: 200,
            rawText: JSON.stringify({
              commentsHeaderRenderer: { commentsCount: { simpleText: '17' } },
            }),
          },
        ],
        nextCursor: 1,
      }),
    }),
  });
  assert.equal(ytRes.status, 'OK');
  assert.equal(ytRes.posts[0]?.postId, 'vFsbvyZXOVg');
  assert.equal(ytRes.posts[0]?.commentsCount, 17);

  const gateRes = await extractPlatformWithTabWorker({
    platform: 'youtube',
    mode: 'single',
    targetUrl: 'https://www.youtube.com/watch?v=vFsbvyZXOVg',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    signal: new AbortController().signal,
    handle: mkHandle({
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.google.com/sorry/index',
        title: 'Unusual traffic',
        gate: { status: 'VERIFICATION_REQUIRED', reason: 'CAPTCHA' },
        scripts: [],
      }),
    }),
  });
  assert.equal(gateRes.status, 'VERIFICATION_REQUIRED');
  assert.equal(gateRes.posts.length, 0);
});

test('registerSocialServiceDrivers never trusts profile.account.state, reuses existing FB tab without closing it, and opens ephemeral tabs otherwise', async () => {
  const drivers = new Map<BrowserServiceId, PluginBrowserServiceDriver>();
  const ensureCalls: PluginTabWorkerEnsureOptions[] = [];
  let closeCalls = 0;
  let hasExistingFbTab = true;
  let checkLoginReply: Record<string, unknown> = {
    ok: false,
    status: 'LOGIN_REQUIRED',
    reason: 'missing c_user',
    url: 'https://www.facebook.com/',
    title: 'Facebook',
  };
  const fakeProfile: PluginProfileSummary = {
    id: 'p-fb',
    displayName: '004',
    alias: '004',
    browserName: '004',
    groupId: null,
    online: true,
    readyForTasks: true,
    supportsAgentBrowser: false,
    supportsTabWorkers: true,
    account: { state: 'logged-in', id: '1', name: 'StaleCached', identityType: 'personal' },
  };

  const mockHost = {
    pluginId: 'post-exporter',
    pluginVersion: '1.3.0',
    dataDir: os.tmpdir(),
    signal: new AbortController().signal,
    storage: { openSqlite: () => ({}) as PluginSqliteDatabase },
    profiles: { list: async () => [fakeProfile] },
    workboard: {} as PluginHostSdk['workboard'],
    browser: {} as PluginHostSdk['browser'],
    googleSheets: {} as PluginHostSdk['googleSheets'],
    imageHost: { uploadDataUrlOrUrl: async () => null },
    capabilities: { register: () => {}, list: () => [], invoke: async () => ({}) },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
    workers: {
      isSupported: () => true,
      ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => {
        ensureCalls.push(opts);
        if (opts.openIfMissing === false && !hasExistingFbTab) {
          const err = new Error('TAB_NOT_FOUND') as Error & { code: string };
          err.code = 'TAB_CLOSED';
          throw err;
        }
        const reused = opts.reuseExisting === true && opts.openIfMissing === false;
        return {
          profileId: opts.profileId,
          tabId: reused ? 501 : 502,
          windowId: 1,
          url: opts.url ?? 'https://www.facebook.com/',
          title: 'Facebook',
          workerKey: opts.workerKey,
          workerVersion: '1.0.0',
          reused,
          created: !reused,
          call: async <T = unknown>() => checkLoginReply as T,
          close: async () => {
            closeCalls += 1;
            return true;
          },
        };
      },
      call: async () => {
        throw new Error('not used');
      },
      getActiveWorkers: () => [],
    },
    services: {
      registerDriver: (sid: BrowserServiceId, driver: PluginBrowserServiceDriver) => {
        drivers.set(sid, driver);
      },
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async () => [],
      reportStatus: () => {},
      toggle: async () => {
        throw new Error('not used');
      },
      recheck: async () => {
        throw new Error('not used');
      },
    },
  } as unknown as PluginHostSdk;

  registerSocialServiceDrivers(mockHost);
  const fbDriver = drivers.get('facebook');
  const ytDriver = drivers.get('youtube');
  assert.ok(fbDriver);
  assert.ok(ytDriver);

  // 1. reconcile before real check must NOT fake-green even though profile.account.state === 'logged-in'
  const preReconcile = await fbDriver.reconcile?.({ profileId: 'p-fb', tabs: [] });
  assert.equal(preReconcile, null);

  // 2. Existing FB tab with LOGIN_REQUIRED -> returns LOGIN_REQUIRED and must NOT close user's tab
  const fbFail = await fbDriver.ensureReady({
    profileId: 'p-fb',
    signal: new AbortController().signal,
  });
  assert.equal(fbFail.ok, false);
  assert.equal(fbFail.errorCode, 'LOGIN_REQUIRED');
  assert.equal(closeCalls, 0);
  assert.equal(ensureCalls.length, 1);
  assert.equal(ensureCalls[0]?.reuseExisting, true);
  assert.equal(ensureCalls[0]?.openIfMissing, false);

  // 3. Existing FB tab now logged in -> returns ready and still must NOT close user's tab
  checkLoginReply = { ok: true, status: 'OK', url: 'https://www.facebook.com/', title: 'FB' };
  const fbOkReuse = await fbDriver.ensureReady({
    profileId: 'p-fb',
    signal: new AbortController().signal,
  });
  assert.equal(fbOkReuse.ok, true);
  assert.equal(closeCalls, 0);
  const verifiedReconcile = await fbDriver.reconcile?.({ profileId: 'p-fb', tabs: [] });
  assert.equal(verifiedReconcile?.status, 'ready');

  // 4. No existing FB tab -> falls back to 1 ephemeral tab and closes it in finally
  hasExistingFbTab = false;
  const fbOkEphemeral = await fbDriver.ensureReady({
    profileId: 'p-fb',
    signal: new AbortController().signal,
  });
  assert.equal(fbOkEphemeral.ok, true);
  assert.equal(closeCalls, 1);
  assert.equal(ensureCalls[ensureCalls.length - 1]?.reuseExisting, false);
  assert.equal(ensureCalls[ensureCalls.length - 1]?.openIfMissing, true);

  // 5. YouTube unauthenticated -> returns LOGIN_REQUIRED and closes ephemeral tab
  checkLoginReply = {
    ok: false,
    status: 'LOGIN_REQUIRED',
    reason: 'LOGGED_IN=false',
    url: 'https://www.youtube.com/',
    title: 'YouTube',
  };
  const ytFail = await ytDriver.ensureReady({
    profileId: 'p-fb',
    signal: new AbortController().signal,
  });
  assert.equal(ytFail.ok, false);
  assert.equal(ytFail.errorCode, 'LOGIN_REQUIRED');
  assert.equal(closeCalls, 2);
});

const ZERO_TIMING = {
  initialSettleMs: 0,
  scrollWaitMs: 0,
  tiktokHydrationPollIntervalMs: 0,
  tiktokHydrationTimeoutMs: 12_000,
  tiktokScrollWaitMinMs: 0,
  tiktokScrollWaitMaxMs: 0,
  ytRequestDelayMinMs: 0,
  ytRequestDelayMaxMs: 0,
  igPageDelayMinMs: 0,
  igPageDelayMaxMs: 0,
} as const;

function makeMockTabHandle(
  url: string,
  handlers: Record<string, (params?: unknown) => unknown>,
): PluginTabWorkerHandle {
  return {
    profileId: 'p-test',
    tabId: 777,
    windowId: 1,
    url,
    title: 'Test',
    workerKey: 'post-exporter--interceptor',
    workerVersion: '1.0.0',
    reused: true,
    created: false,
    call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      const fn = handlers[method];
      if (!fn) throw Error(`UNKNOWN_METHOD: ${method}`);
      return (await fn(params)) as T;
    },
    close: async () => true,
  };
}

test('resolveWarmOriginUrlForPlatform enables single-tab warm origin reuse for YT only (IG opens target directly)', () => {
  assert.equal(resolveWarmOriginUrlForPlatform('youtube', 'profile'), 'https://www.youtube.com/');
  assert.equal(resolveWarmOriginUrlForPlatform('youtube', 'single'), 'https://www.youtube.com/');
  assert.equal(resolveWarmOriginUrlForPlatform('youtube', 'batch'), 'https://www.youtube.com/');
  assert.equal(resolveWarmOriginUrlForPlatform('instagram', 'profile'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('instagram', 'single'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('facebook', 'profile'), null);
  assert.equal(resolveWarmOriginUrlForPlatform('tiktok', 'profile'), null);
});

test('YouTube Innertube resolves channel, applies Stage 1 /player early-stop on out-of-window Shorts with 0 Stage 2 calls, and supports 185s Shorts + HTML fallback', async () => {
  // 1. Parser upgrades: 185s Shorts threshold, canonicalUrl /shorts/ detection, hasCaptions, continuationItemRenderer filtering, and /next pruning
  const short150 = parseYtWatchPayloads({
    ytPlayer: compactYtPlayer({
      videoDetails: {
        videoId: 'short150sec',
        title: 'Two minute short',
        lengthSeconds: '150',
        viewCount: '1200',
        channelId: 'UCtest1',
        author: 'Test Channel',
        shortDescription: 'Desc',
      },
      microformat: {
        playerMicroformatRenderer: {
          publishDate: '2026-12-06T10:00:00Z',
          likeCount: '321',
          isShortsEligible: true,
          canonicalUrl: 'https://www.youtube.com/watch?v=short150sec',
        },
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=short150sec' }],
        },
      },
    }),
    ytInitialData: null,
    targetUrl: 'https://www.youtube.com/watch?v=short150sec',
    mode: 'profile',
  });
  assert.ok(short150);
  assert.equal(short150.postType, '短视频');
  assert.equal(short150.postUrl, 'https://www.youtube.com/shorts/short150sec');
  assert.equal(short150.likesCount, 321);
  assert.equal(short150.imageUrls[0], 'https://i.ytimg.com/vi/short150sec/hqdefault.jpg');

  const compactWithCaptions = compactYtPlayer({
    videoDetails: { videoId: 'cap1', lengthSeconds: '190' },
    microformat: {
      playerMicroformatRenderer: {
        isShortsEligible: true,
        canonicalUrl: 'https://www.youtube.com/watch?v=cap1',
      },
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ vssId: '.en' }] } },
  });
  const compactWithoutCaptions = compactYtPlayer({
    videoDetails: { videoId: 'nocap1', lengthSeconds: '60' },
    microformat: {
      playerMicroformatRenderer: {
        canonicalUrl: 'https://www.youtube.com/shorts/nocap1',
      },
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
  });
  assert.equal(extractYtHasCaptions(compactWithCaptions), true);
  assert.equal(extractYtHasCaptions(compactWithoutCaptions), false);

  const over185 = parseYtWatchPayloads({
    ytPlayer: compactWithCaptions,
    ytInitialData: null,
    targetUrl: 'https://www.youtube.com/watch?v=cap1',
    mode: 'single',
  });
  assert.equal(over185?.postType, '视频');
  const byCanonicalShort = parseYtWatchPayloads({
    ytPlayer: compactWithoutCaptions,
    ytInitialData: null,
    targetUrl: 'https://www.youtube.com/watch?v=nocap1',
    mode: 'single',
  });
  assert.equal(byCanonicalShort?.postType, '短视频');

  // Continuation token extraction ignores sort chips and selects continuationItemRenderer token
  const browseWithSortChips = {
    contents: {
      feedFilterChipBarRenderer: {
        contents: [
          {
            chipCloudChipRenderer: {
              navigationEndpoint: { continuationCommand: { token: 'SORT_CHIP_POPULAR' } },
            },
          },
        ],
      },
      richGridRenderer: {
        contents: [
          {
            continuationItemRenderer: {
              continuationEndpoint: { continuationCommand: { token: 'REAL_NEXT_PAGE_TOKEN' } },
            },
          },
        ],
      },
    },
  };
  assert.equal(extractYtBrowseContinuationToken(browseWithSortChips), 'REAL_NEXT_PAGE_TOKEN');
  assert.equal(
    extractYtBrowseContinuationTokenBrowser(browseWithSortChips),
    'REAL_NEXT_PAGE_TOKEN',
  );

  // /next and /reel_item_watch pruning keeps comments & likes while dropping bloated keys
  const prunedNext = pruneYtNextPayload({
    streamingData: { formats: ['huge'] },
    secondaryResults: { results: ['huge'] },
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          panelIdentifier: 'engagement-panel-transcript',
          header: {
            engagementPanelTitleHeaderRenderer: { contextualInfo: { runs: [{ text: '999' }] } },
          },
        },
      },
      {
        engagementPanelSectionListRenderer: {
          panelIdentifier: 'engagement-panel-comments-section',
          header: {
            engagementPanelTitleHeaderRenderer: {
              title: { runs: [{ text: 'Comments' }] },
              contextualInfo: { runs: [{ text: '480' }] },
            },
          },
        },
      },
    ],
    contents: {
      factoidRenderer: { label: { simpleText: 'Likes' }, value: { simpleText: '2,081' } },
    },
  });
  assert.equal('streamingData' in prunedNext, false);
  assert.equal('secondaryResults' in prunedNext, false);
  const parsedFromPrunedNext = parseYtWatchPayloads({
    ytPlayer: {
      videoDetails: {
        videoId: 'qGspYTFrOYQ',
        title: 'Sermon',
        lengthSeconds: '512',
        viewCount: '19208',
      },
      microformat: {
        playerMicroformatRenderer: { publishDate: '2026-12-05T14:30:07-08:00', likeCount: '2081' },
      },
    },
    ytInitialData: null,
    nextPayloads: [prunedNext],
    targetUrl: 'https://www.youtube.com/watch?v=qGspYTFrOYQ',
    mode: 'single',
  });
  assert.equal(parsedFromPrunedNext?.commentsCount, 480);
  assert.equal(parsedFromPrunedNext?.likesCount, 2081);

  const prunedReel = pruneYtReelWatchPayload({
    overlay: {
      reelPlayerOverlayRenderer: {
        actionBar: {
          reelActionBarViewModel: {
            buttonViewModels: [
              {
                buttonViewModel: {
                  iconName: 'COMMENT',
                  title: '94',
                  accessibilityText: 'View 94 comments',
                },
              },
            ],
          },
        },
      },
    },
  });
  const parsedFromReelBar = parseYtWatchPayloads({
    ytPlayer: {
      videoDetails: { videoId: 'g_kspZBbX60', title: 'Short', lengthSeconds: '60' },
      microformat: {
        playerMicroformatRenderer: { publishDate: '2026-12-06T01:00:00Z', likeCount: '14572' },
      },
    },
    ytInitialData: null,
    nextPayloads: [prunedReel],
    targetUrl: 'https://www.youtube.com/shorts/g_kspZBbX60',
    mode: 'single',
  });
  assert.equal(parsedFromReelBar?.commentsCount, 94);

  // 2. Stage 1 /player early-stop on out-of-window Shorts -> ZERO Stage 2 calls, ZERO continuation calls!
  const calls: string[] = [];
  const shortStubsPayload = {
    metadata: { channelMetadataRenderer: { externalId: 'UCshorts1', title: 'Genio Chapter' } },
    contents: [
      ...['sh1', 'sh2', 'sh3', 'sh4', 'sh5'].map((id) => ({
        shortsLockupViewModel: {
          onTap: {
            innertubeCommand: { commandMetadata: { webCommandMetadata: { url: `/shorts/${id}` } } },
          },
          overlayMetadata: {
            primaryText: { content: `Short ${id}` },
            secondaryText: { content: '100 views' },
          },
        },
      })),
      {
        continuationItemRenderer: {
          continuationEndpoint: { continuationCommand: { token: 'SHORTS_PAGE_2' } },
        },
      },
    ],
  };

  let navCalls = 0;
  const oldShortsRes = await extractPlatformWithTabWorker({
    platform: 'youtube',
    mode: 'profile',
    targetUrl: 'https://www.youtube.com/@geniochapter/shorts',
    dateFromMs: Date.parse('2026-12-01T00:00:00Z'),
    dateToMs: null,
    maxCount: 20,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async () => {
      navCalls += 1;
      throw Error('navigateToTarget should not be called when Innertube succeeds');
    },
    handle: makeMockTabHandle('https://www.youtube.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.youtube.com/',
        title: 'YouTube',
        gate: { status: 'OK' },
        scripts: [],
      }),
      ytInnertubeResolveUrl: () => {
        calls.push('resolve_url');
        return {
          ok: true,
          status: 200,
          gate: { status: 'OK' },
          browseId: 'UCshorts1',
          params: 'EgZzaG9ydHM',
        };
      },
      ytInnertubeBrowse: (p) => {
        const rec = (p ?? {}) as Record<string, unknown>;
        calls.push(rec.continuation ? `browse:cont:${String(rec.continuation)}` : 'browse:page1');
        return {
          ok: true,
          status: 200,
          gate: { status: 'OK' },
          payload: shortStubsPayload,
          continuationToken: 'SHORTS_PAGE_2',
        };
      },
      ytInnertubePlayer: (p) => {
        const vid = String(((p ?? {}) as Record<string, unknown>).videoId ?? '');
        calls.push(`player:${vid}`);
        return {
          ok: true,
          status: 200,
          gate: { status: 'OK' },
          ytPlayer: {
            videoDetails: {
              videoId: vid,
              title: `Old ${vid}`,
              lengthSeconds: '60',
              viewCount: '165',
              channelId: 'UCshorts1',
              author: 'Genio',
            },
            microformat: {
              playerMicroformatRenderer: {
                publishDate: '2026-02-04T19:40:47-08:00',
                likeCount: '5',
                isShortsEligible: true,
              },
            },
            hasCaptions: false,
          },
        };
      },
      ytInnertubeReelWatch: (p) => {
        calls.push(`reel_watch:${String(((p ?? {}) as Record<string, unknown>).videoId ?? '')}`);
        return { ok: true, status: 200, gate: { status: 'OK' }, payload: prunedReel };
      },
      ytInnertubeNext: (p) => {
        calls.push(`next:${String(((p ?? {}) as Record<string, unknown>).videoId ?? '')}`);
        return { ok: true, status: 200, gate: { status: 'OK' }, payload: prunedNext };
      },
    }),
  });
  assert.equal(oldShortsRes.status, 'OK');
  assert.equal(oldShortsRes.posts.length, 0);
  assert.equal(navCalls, 0);
  assert.deepEqual(calls, [
    'resolve_url',
    'browse:page1',
    'player:sh1',
    'player:sh2',
    'player:sh3',
  ]);

  // 3. In-window videos with minLikes skip Stage 2 for low-like video and call Stage 2 for accepted video
  const stage2Calls: string[] = [];
  const videosPage1 = {
    metadata: { channelMetadataRenderer: { externalId: 'UCvid1', title: 'Sermon Ch' } },
    contents: [
      {
        videoRenderer: {
          videoId: 'highLike1',
          title: { simpleText: 'High Like Sermon' },
          viewCountText: { simpleText: '19,208 views' },
          publishedTimeText: { simpleText: '1 day ago' },
        },
      },
      {
        videoRenderer: {
          videoId: 'lowLike2',
          title: { simpleText: 'Low Like Clip' },
          viewCountText: { simpleText: '30 views' },
          publishedTimeText: { simpleText: '2 days ago' },
        },
      },
    ],
  };
  const inWindowRes = await extractPlatformWithTabWorker({
    platform: 'youtube',
    mode: 'profile',
    targetUrl: 'https://www.youtube.com/@SermonCh',
    dateFromMs: Date.parse('2026-12-01T00:00:00Z'),
    dateToMs: null,
    maxCount: 10,
    minLikes: 100,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.youtube.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.youtube.com/',
        title: 'YouTube',
        gate: { status: 'OK' },
        scripts: [],
      }),
      ytInnertubeResolveUrl: () => ({
        ok: true,
        status: 200,
        gate: { status: 'OK' },
        browseId: 'UCvid1',
        params: 'EgZ2aWRlb3M',
      }),
      ytInnertubeBrowse: () => ({
        ok: true,
        status: 200,
        gate: { status: 'OK' },
        payload: videosPage1,
        continuationToken: null,
      }),
      ytInnertubePlayer: (p) => {
        const vid = String(((p ?? {}) as Record<string, unknown>).videoId ?? '');
        return {
          ok: true,
          status: 200,
          gate: { status: 'OK' },
          ytPlayer: {
            videoDetails: {
              videoId: vid,
              title: vid,
              lengthSeconds: '512',
              viewCount: '19208',
              channelId: 'UCvid1',
              author: 'Sermon Ch',
            },
            microformat: {
              playerMicroformatRenderer: {
                publishDate: '2026-12-06T12:00:00Z',
                likeCount: vid === 'highLike1' ? '2081' : '5',
                isShortsEligible: false,
              },
            },
          },
        };
      },
      ytInnertubeNext: (p) => {
        const vid = String(((p ?? {}) as Record<string, unknown>).videoId ?? '');
        stage2Calls.push(`next:${vid}`);
        return { ok: true, status: 200, gate: { status: 'OK' }, payload: prunedNext };
      },
    }),
  });
  assert.equal(inWindowRes.status, 'OK');
  assert.equal(inWindowRes.posts.length, 1);
  assert.equal(inWindowRes.posts[0]?.postId, 'highLike1');
  assert.equal(inWindowRes.posts[0]?.likesCount, 2081);
  assert.equal(inWindowRes.posts[0]?.commentsCount, 480);
  assert.deepEqual(stage2Calls, ['next:highLike1']);

  // 4. Clean HTML/navigation fallback when ytcfg is unavailable
  let fallbackNavigatedUrl = '';
  const fallbackHandle = makeMockTabHandle('https://www.youtube.com/@FallbackCh/videos', {
    installInterceptor: () => ({ ok: true }),
    readSsrAndGate: () => ({
      url: 'https://www.youtube.com/@FallbackCh/videos',
      title: 'Fallback Channel',
      gate: { status: 'OK' },
      scripts: [JSON.stringify({ ytInitialData: videosPage1 })],
    }),
    drainPackets: () => ({ packets: [], nextCursor: 0 }),
    scrollStep: () => ({ scrollY: 800, scrollHeight: 2000 }),
    ytInnertubePlayer: () => ({
      ok: false,
      status: 0,
      errorCode: 'YTCFG_UNAVAILABLE',
      gate: { status: 'OK' },
      ytPlayer: null,
    }),
    fetchYtWatchData: (p) => {
      const watchPath = String(((p ?? {}) as Record<string, unknown>).path ?? '');
      const vid = watchPath.includes('highLike1') ? 'highLike1' : 'lowLike2';
      return {
        ok: true,
        status: 200,
        url: `https://www.youtube.com${watchPath}`,
        gate: { status: 'OK' },
        ytPlayer: {
          videoDetails: {
            videoId: vid,
            title: `HTML ${vid}`,
            lengthSeconds: '300',
            viewCount: '500',
          },
          microformat: {
            playerMicroformatRenderer: { publishDate: '2026-12-06T12:00:00Z', likeCount: '200' },
          },
        },
        ytInitialData: prunedNext,
      };
    },
  });
  const ytFallbackRes = await extractPlatformWithTabWorker({
    platform: 'youtube',
    mode: 'profile',
    targetUrl: 'https://www.youtube.com/@FallbackCh',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async (override) => {
      fallbackNavigatedUrl = override ?? '';
      return fallbackHandle;
    },
    handle: makeMockTabHandle('https://www.youtube.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.youtube.com/',
        title: 'YouTube',
        gate: { status: 'OK' },
        scripts: [],
      }),
      ytInnertubeResolveUrl: () => ({
        ok: false,
        status: 0,
        errorCode: 'YTCFG_UNAVAILABLE',
        gate: { status: 'OK' },
        browseId: null,
        params: null,
      }),
    }),
  });
  assert.equal(fallbackNavigatedUrl, 'https://www.youtube.com/@FallbackCh/videos');
  assert.equal(ytFallbackRes.status, 'OK');
  assert.equal(ytFallbackRes.posts.length, 1);
  assert.equal(ytFallbackRes.posts[0]?.postId, 'highLike1');
  assert.equal(ytFallbackRes.posts[0]?.rawPacketSource, 'yt_watch_tab_fetch');
});

test('Instagram web_profile_info parser fixes, feed/user API pagination, HTTP 429 Polaris fallback, and challenge_required immediate halt', async () => {
  // 1. All 3 ig-packet-parser.ts fixes on web_profile_info payload
  const targetUrl = 'https://www.instagram.com/ourdailybreadmyanmar/';
  const webProfilePayload = {
    status: 'ok',
    data: {
      user: {
        id: '5550001',
        username: 'ourdailybreadmyanmar',
        edge_owner_to_timeline_media: {
          page_info: { has_next_page: true, end_cursor: 'cur1' },
          edges: [
            {
              node: {
                __typename: 'GraphImage',
                id: '1001',
                shortcode: 'ImgEdgeLiked1',
                taken_at_timestamp: 1796600000,
                display_url: 'https://cdn.ig/single1.jpg',
                edge_liked_by: { count: 42 },
                edge_media_to_comment: { count: 7 },
                edge_media_to_caption: { edges: [{ node: { text: 'Daily bread post' } }] },
                owner: { id: '5550001', username: 'ourdailybreadmyanmar' },
              },
            },
            {
              node: {
                __typename: 'GraphSidecar',
                id: '1002',
                shortcode: 'Sidecar2',
                taken_at_timestamp: 1796590000,
                display_url: 'https://cdn.ig/slide1.jpg',
                edge_liked_by: { count: 15 },
                edge_sidecar_to_children: {
                  edges: [
                    { node: { display_url: 'https://cdn.ig/slide1.jpg' } },
                    { node: { display_url: 'https://cdn.ig/slide2.jpg' } },
                  ],
                },
                owner: { id: '5550001', username: 'ourdailybreadmyanmar' },
              },
            },
            {
              node: {
                __typename: 'GraphVideo',
                id: '1003',
                shortcode: 'ClipsMusic3',
                taken_at_timestamp: 1796580000,
                is_video: true,
                display_url: 'https://cdn.ig/reel3.jpg',
                clips_music_attribution_info: { artist_name: 'Worship Band' },
                edge_liked_by: { count: 99 },
                owner: { id: '5550001', username: 'ourdailybreadmyanmar' },
              },
            },
            {
              node: {
                __typename: 'GraphImage',
                id: '1004',
                shortcode: 'HiddenLikes4',
                taken_at_timestamp: 1796570000,
                display_url: 'https://cdn.ig/hidden4.jpg',
                like_and_view_counts_disabled: true,
                like_count: -1,
                edge_liked_by: { count: 0 },
                owner: { id: '5550001', username: 'ourdailybreadmyanmar' },
              },
            },
          ],
        },
        edge_related_profiles: {
          edges: [
            {
              node: {
                id: '999999',
                shortcode: 'NoisePost',
                taken_at_timestamp: 1796600000,
                owner: { id: '9999', username: 'unrelated_account' },
              },
            },
          ],
        },
      },
    },
  };

  const acc = createIgStreamAccumulator(targetUrl, 'profile');
  acc.ingestJsonObject(
    webProfilePayload,
    'ig_web_api',
    'https://www.instagram.com/api/v1/users/web_profile_info/?username=ourdailybreadmyanmar',
  );
  assert.equal(acc.hasNextPage(), true);
  const parsed = filterIgPostsForTarget(acc.finalize(), targetUrl, 'profile');
  assert.equal(parsed.length, 4);
  assert.equal(
    parsed.every((p) => p.fromTimeline),
    true,
  );

  const imgPost = parsed.find((p) => p.code === 'ImgEdgeLiked1');
  assert.equal(imgPost?.likesCount, 42);
  assert.equal(imgPost?.commentsCount, 7);

  const sidecar = parsed.find((p) => p.code === 'Sidecar2');
  assert.equal(sidecar?.postType, '图文');
  assert.deepEqual(sidecar?.imageUrls, ['https://cdn.ig/slide1.jpg', 'https://cdn.ig/slide2.jpg']);

  const clip = parsed.find((p) => p.code === 'ClipsMusic3');
  assert.equal(clip?.postType, '短视频');
  assert.equal(clip?.postUrl, 'https://www.instagram.com/reel/ClipsMusic3/');

  const hidden = parsed.find((p) => p.code === 'HiddenLikes4');
  assert.equal(hidden?.likesCount, null);

  // 1b. Default IG profile mode goes directly to Polaris GraphQL capture with 0 dead /api/v1/* calls & 0 warnings
  const fixture = loadMultiFixture();
  let unexpectedApiCalls = 0;
  const directPolarisRes = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl: 'https://www.instagram.com/myanmar_worship/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 2,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.instagram.com/myanmar_worship/', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/myanmar_worship/',
        title: 'Myanmar Worship',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({
        packets: [
          {
            seq: 1,
            url: 'https://www.instagram.com/graphql/query',
            status: 200,
            rawText: JSON.stringify(fixture.igProfileTimelinePacket),
          },
        ],
        nextCursor: 1,
      }),
      fetchIgProfileApi: () => {
        unexpectedApiCalls += 1;
        throw Error('Default IG profile mode must not call dead /api/v1/* endpoints');
      },
      scrollStep: () => ({ scrollY: 800, scrollHeight: 2000 }),
    }),
  });
  assert.equal(unexpectedApiCalls, 0);
  assert.equal(directPolarisRes.status, 'OK');
  assert.equal(directPolarisRes.posts.length, 2);
  assert.deepEqual(directPolarisRes.warnings, []);

  // 2. Opt-in useIgWebApi: feed/user/<username>/username/ API pagination on warm IG origin tab (0 page reloads!)
  const apiCalls: Array<{ endpoint?: string; maxId?: string }> = [];
  let igNavCalls = 0;
  const igApiRes = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl,
    dateFromMs: null,
    dateToMs: null,
    maxCount: 3,
    useIgWebApi: true,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async () => {
      igNavCalls += 1;
      throw Error('Should not navigate when IG API succeeds');
    },
    handle: makeMockTabHandle('https://www.instagram.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/',
        title: 'Instagram',
        gate: { status: 'OK' },
        scripts: [],
      }),
      fetchIgProfileApi: (p) => {
        const rec = (p ?? {}) as Record<string, unknown>;
        apiCalls.push({
          endpoint: typeof rec.endpoint === 'string' ? rec.endpoint : undefined,
          maxId: typeof rec.maxId === 'string' ? rec.maxId : undefined,
        });
        if (!rec.maxId) {
          return {
            ok: true,
            status: 200,
            url: 'https://www.instagram.com/api/v1/feed/user/ourdailybreadmyanmar/username/?count=12',
            gate: { status: 'OK' },
            nextMaxId: 'cursor_p2',
            moreAvailable: true,
            userId: '5550001',
            payload: {
              status: 'ok',
              more_available: true,
              next_max_id: 'cursor_p2',
              items: [
                {
                  pk: '2001',
                  code: 'FeedP1A',
                  taken_at: 1796600100,
                  media_type: 1,
                  like_count: 11,
                  comment_count: 1,
                  user: { pk: '5550001', username: 'ourdailybreadmyanmar' },
                },
                {
                  pk: '2002',
                  code: 'FeedP1B',
                  taken_at: 1796600050,
                  media_type: 2,
                  product_type: 'clips',
                  like_count: 22,
                  comment_count: 2,
                  user: { pk: '5550001', username: 'ourdailybreadmyanmar' },
                },
              ],
            },
          };
        }
        return {
          ok: true,
          status: 200,
          url: 'https://www.instagram.com/api/v1/feed/user/5550001/?count=12&max_id=cursor_p2',
          gate: { status: 'OK' },
          nextMaxId: null,
          moreAvailable: false,
          userId: '5550001',
          payload: {
            status: 'ok',
            more_available: false,
            items: [
              {
                pk: '2003',
                code: 'FeedP2A',
                taken_at: 1796590000,
                media_type: 1,
                like_count: 33,
                comment_count: 3,
                user: { pk: '5550001', username: 'ourdailybreadmyanmar' },
              },
            ],
          },
        };
      },
    }),
  });
  assert.equal(igApiRes.status, 'OK');
  assert.equal(igNavCalls, 0);
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1]?.maxId, 'cursor_p2');
  assert.deepEqual(
    igApiRes.posts.map((p) => p.postId),
    ['2001', '2002', '2003'],
  );

  // 3. Opt-in useIgWebApi: HTTP 429 gracefully falls back to Polaris SPA navigation + passive GraphQL capture
  let api429Calls = 0;
  let polarisFallbackUrl = '';
  const polarisHandle = makeMockTabHandle('https://www.instagram.com/myanmar_worship/', {
    installInterceptor: () => ({ ok: true }),
    readSsrAndGate: () => ({
      url: 'https://www.instagram.com/myanmar_worship/',
      title: 'Myanmar Worship',
      gate: { status: 'OK' },
      scripts: [],
    }),
    drainPackets: () => ({
      packets: [
        {
          seq: 1,
          url: 'https://www.instagram.com/api/graphql',
          status: 200,
          rawText: JSON.stringify(fixture.igProfileTimelinePacket),
        },
      ],
      nextCursor: 1,
    }),
    scrollStep: () => ({ scrollY: 800, scrollHeight: 2000 }),
  });
  const ig429Res = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl: 'https://www.instagram.com/myanmar_worship/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 2,
    useIgWebApi: true,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async (override) => {
      polarisFallbackUrl = override ?? '';
      return polarisHandle;
    },
    handle: makeMockTabHandle('https://www.instagram.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/',
        title: 'Instagram',
        gate: { status: 'OK' },
        scripts: [],
      }),
      fetchIgProfileApi: () => {
        api429Calls += 1;
        return {
          ok: false,
          status: 429,
          url: 'https://www.instagram.com/api/v1/feed/user/myanmar_worship/username/?count=12',
          gate: { status: 'OK' },
          fallbackRecommended: true,
          payload: null,
          nextMaxId: null,
          moreAvailable: null,
          userId: null,
          errorCode: 'HTTP_429',
          diag: {
            endpoint: 'feed_user',
            status: 429,
            errorCode: 'HTTP_429',
            hasCsrf: true,
            appId: '936619743392459',
          },
        };
      },
    }),
  });
  assert.equal(api429Calls, 1);
  assert.equal(polarisFallbackUrl, 'https://www.instagram.com/myanmar_worship/');
  assert.equal(ig429Res.status, 'OK');
  assert.equal(ig429Res.posts.length, 2);
  assert.ok(
    ig429Res.warnings.some(
      (w) =>
        w.includes('endpoint=feed_user') &&
        w.includes('status=429') &&
        w.includes('errorCode=HTTP_429') &&
        w.includes('hasCsrf=true') &&
        w.includes('appId=936619743392459'),
    ),
  );

  // 4. Opt-in useIgWebApi: challenge_required triggers IMMEDIATE VERIFICATION_REQUIRED halt with 0 retry & 0 fallback
  let challengeCalls = 0;
  let challengeNavCalls = 0;
  const challengeRes = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl,
    dateFromMs: null,
    dateToMs: null,
    maxCount: 5,
    useIgWebApi: true,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async () => {
      challengeNavCalls += 1;
      return polarisHandle;
    },
    handle: makeMockTabHandle('https://www.instagram.com/', {
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/',
        title: 'Instagram',
        gate: { status: 'OK' },
        scripts: [],
      }),
      fetchIgProfileApi: () => {
        challengeCalls += 1;
        return {
          ok: false,
          status: 400,
          url: 'https://www.instagram.com/api/v1/feed/user/ourdailybreadmyanmar/username/?count=12',
          gate: { status: 'VERIFICATION_REQUIRED', reason: 'challenge_required' },
          fallbackRecommended: false,
          payload: null,
          nextMaxId: null,
          moreAvailable: null,
          userId: null,
        };
      },
    }),
  });
  assert.equal(challengeRes.status, 'VERIFICATION_REQUIRED');
  assert.equal(challengeCalls, 1);
  assert.equal(challengeNavCalls, 0);
});

test('Facebook extractOriginType detects Page timeline explicit attached_story:null as 原创贴, 4th Comet path as 转贴, and FB scroll loop performs 0 wasted scrolls', async () => {
  // 1. Real Stage 0 Facebook Page timeline fixture now classifies as 原创贴 (instead of 无法识别)
  const fbFixtureRaw = JSON.parse(
    readFileSync(path.resolve('tests/fixtures/fb-stage0-samples.json'), 'utf8'),
  ) as { pageStoryAndStream: { ndjsonChunks: unknown[] } };
  const stage0Acc = createFbStreamAccumulator('https://www.facebook.com/myanmarworship', 'profile');
  for (const chunk of fbFixtureRaw.pageStoryAndStream.ndjsonChunks) {
    stage0Acc.ingestNdjsonText(JSON.stringify(chunk));
  }
  const stage0Posts = stage0Acc.finalize();
  assert.equal(stage0Posts.length, 1);
  assert.equal(stage0Posts[0]?.originType, '原创贴');

  // 2. Explicit attached_story: null vs 4th Comet reshare path vs absent attached_story
  const acc = createFbStreamAccumulator('https://www.facebook.com/cmccsingapore', 'profile');
  acc.ingestJsonObject(
    {
      data: {
        nodes: [
          {
            __typename: 'Story',
            post_id: 'fb_orig_1',
            creation_time: 1796600000,
            attached_story: null,
            message: { text: 'Original church post' },
          },
          {
            __typename: 'Story',
            post_id: 'fb_reshare_comet4',
            creation_time: 1796590000,
            attached_story: null,
            comet_sections: {
              content: {
                story: {
                  post_id: 'fb_reshare_comet4',
                  attached_story: null,
                  comet_sections: {
                    attached_story: { __typename: 'Story', id: 'orig_shared_story' },
                  },
                },
              },
            },
            message: { text: 'Reshared via 4th Comet path' },
          },
          {
            __typename: 'Story',
            post_id: 'fb_unknown_3',
            creation_time: 1796580000,
            message: { text: 'Missing attached_story key entirely' },
          },
        ],
      },
    },
    'fb_graphql_ndjson',
  );
  const byId = new Map(acc.finalize().map((p) => [p.postId, p]));
  assert.equal(byId.get('fb_orig_1')?.originType, '原创贴');
  assert.equal(byId.get('fb_reshare_comet4')?.originType, '转贴');
  assert.equal(byId.get('fb_unknown_3')?.originType, '无法识别');

  // 3. Browser filter preserves attached_story: null even when trimming oversized payloads
  const bigStory = {
    __typename: 'Story',
    post_id: 'fb_trim_null',
    attached_story: null,
    padding: 'x'.repeat(2000),
  };
  const compacted = compactCapturedText('facebook', JSON.stringify(bigStory), 700);
  assert.ok(compacted.includes('"attached_story":null'));

  // 4. Zero-waste scroll early-stop when initial load satisfies maxCount (0 scrolls!)
  let scrollCallsMax = 0;
  const makeFbStory = (id: string, tsSec: number) => ({
    __typename: 'Story',
    post_id: id,
    creation_time: tsSec,
    attached_story: null,
    message: { text: `Post ${id}` },
  });
  const fbMaxRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/cmccsingapore',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 2,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.facebook.com/cmccsingapore', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/cmccsingapore',
        title: 'CMCC',
        gate: { status: 'OK' },
        scripts: [
          JSON.stringify({
            data: {
              edges: [
                { node: makeFbStory('p1', 1796600000) },
                { node: makeFbStory('p2', 1796590000) },
                { node: makeFbStory('p3', 1796580000) },
              ],
            },
          }),
        ],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollStep: () => {
        scrollCallsMax += 1;
        return { scrollY: 900, scrollHeight: 3000 };
      },
    }),
  });
  assert.equal(fbMaxRes.status, 'OK');
  assert.equal(fbMaxRes.posts.length, 2);
  assert.equal(scrollCallsMax, 0);

  // 5. Zero-waste scroll early-stop when scroll 1 triggers dateFromMs early stop (exact 1 scroll, 0 extra!)
  let scrollCallsDate = 0;
  const cutoffMs = Date.UTC(2026, 11, 1);
  const oldSec = Math.floor(Date.UTC(2026, 9, 1) / 1000);
  const recentSec = Math.floor(Date.UTC(2026, 11, 5) / 1000);
  const fbDateRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/cmccsingapore',
    dateFromMs: cutoffMs,
    dateToMs: null,
    maxCount: 20,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.facebook.com/cmccsingapore', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/cmccsingapore',
        title: 'CMCC',
        gate: { status: 'OK' },
        scripts: [JSON.stringify({ data: { node: makeFbStory('recent_1', recentSec) } })],
      }),
      drainPackets: (p) => {
        const cursor = Number(((p ?? {}) as Record<string, unknown>).cursor ?? 0);
        if (scrollCallsDate === 0) return { packets: [], nextCursor: cursor };
        return {
          packets: [
            {
              seq: cursor + 1,
              url: 'https://www.facebook.com/api/graphql/',
              status: 200,
              rawText: JSON.stringify({
                data: {
                  edges: [
                    { node: makeFbStory('old_1', oldSec) },
                    { node: makeFbStory('old_2', oldSec - 10) },
                    { node: makeFbStory('old_3', oldSec - 20) },
                    { node: makeFbStory('old_4', oldSec - 30) },
                    { node: makeFbStory('old_5', oldSec - 40) },
                  ],
                },
              }),
            },
          ],
          nextCursor: cursor + 1,
        };
      },
      scrollStep: () => {
        scrollCallsDate += 1;
        return { scrollY: 900 * scrollCallsDate, scrollHeight: 5000 };
      },
    }),
  });
  assert.equal(fbDateRes.status, 'OK');
  assert.equal(fbDateRes.posts.length, 1);
  assert.equal(scrollCallsDate, 1);
});

test('TikTok passive hydration polling waits for delayed /api/post/item_list, halts immediately on security gate, uses 3-4.5s scroll settle, and emits clear timeout diagnostic', async () => {
  // 1. Delayed /api/post/item_list arriving on poll #3 exits early without burning remaining polls
  let drainCount = 0;
  let scrollCalls = 0;
  const ttProfileRes = await extractPlatformWithTabWorker({
    platform: 'tiktok',
    mode: 'profile',
    targetUrl: 'https://www.tiktok.com/@dream.ministry.in0',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 2,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.tiktok.com/@dream.ministry.in0', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.tiktok.com/@dream.ministry.in0',
        title: 'TikTok - Make Your Day',
        gate: { status: 'OK' },
        scripts: [
          JSON.stringify({
            __DEFAULT_SCOPE__: {
              'webapp.user-detail': { userInfo: { user: { uniqueId: 'dream.ministry.in0' } } },
            },
          }),
        ],
        hasPostGrid: drainCount >= 3,
      }),
      drainPackets: () => {
        drainCount += 1;
        if (drainCount < 3) {
          return { packets: [], nextCursor: drainCount };
        }
        return {
          packets: [
            {
              seq: drainCount,
              url: 'https://www.tiktok.com/api/post/item_list/?secUid=abc',
              status: 200,
              rawText: JSON.stringify({
                hasMore: false,
                itemList: [
                  {
                    id: '777001',
                    desc: 'Burmese sermon clip 1',
                    createTime: 1796600000,
                    author: {
                      id: 'a1',
                      uniqueId: 'dream.ministry.in0',
                      nickname: 'Dream Ministry',
                    },
                    stats: { diggCount: 120, commentCount: 8, shareCount: 15, playCount: 4200 },
                  },
                  {
                    id: '777002',
                    desc: 'Burmese sermon clip 2',
                    createTime: 1796590000,
                    author: {
                      id: 'a1',
                      uniqueId: 'dream.ministry.in0',
                      nickname: 'Dream Ministry',
                    },
                    stats: { diggCount: 95, commentCount: 4, shareCount: 9, playCount: 3100 },
                  },
                ],
              }),
            },
          ],
          nextCursor: drainCount,
        };
      },
      scrollStep: () => {
        scrollCalls += 1;
        return { scrollY: 900, scrollHeight: 2000 };
      },
    }),
  });
  assert.equal(ttProfileRes.status, 'OK');
  assert.equal(drainCount, 3);
  assert.equal(scrollCalls, 0);
  assert.deepEqual(
    ttProfileRes.posts.map((p) => p.postId),
    ['777001', '777002'],
  );

  // 2. Immediate halt when security gate triggers mid-polling (ZERO WAF bypass!)
  let gatePollCount = 0;
  const ttGateRes = await extractPlatformWithTabWorker({
    platform: 'tiktok',
    mode: 'profile',
    targetUrl: 'https://www.tiktok.com/@dream.ministry.in0',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 5,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.tiktok.com/@dream.ministry.in0', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => {
        gatePollCount += 1;
        if (gatePollCount >= 2) {
          return {
            url: 'https://www.tiktok.com/@dream.ministry.in0',
            title: 'Verify to continue',
            gate: { status: 'VERIFICATION_REQUIRED', reason: 'SlardarWAF slider' },
            scripts: [],
          };
        }
        return {
          url: 'https://www.tiktok.com/@dream.ministry.in0',
          title: 'TikTok - Make Your Day',
          gate: { status: 'OK' },
          scripts: [],
        };
      },
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
    }),
  });
  assert.equal(ttGateRes.status, 'VERIFICATION_REQUIRED');
  assert.equal(gatePollCount, 2);

  // 3. Diagnostic warning on 0-post hydration timeout + 3,000-4,500ms default scroll settle wait
  const recordedScrollWaits: number[] = [];
  const ttTimeoutRes = await extractPlatformWithTabWorker({
    platform: 'tiktok',
    mode: 'profile',
    targetUrl: 'https://www.tiktok.com/@silent.profile',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 5,
    timing: {
      tiktokHydrationPollIntervalMs: 0,
      tiktokHydrationTimeoutMs: 12_000,
    },
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.tiktok.com/@silent.profile', {
      installInterceptor: () => ({ ok: true }),
      readSsrAndGate: () => ({
        url: 'https://www.tiktok.com/@silent.profile',
        title: 'TikTok',
        gate: { status: 'OK' },
        scripts: [],
        hasPostGrid: false,
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollStep: (p) => {
        const waitMs = Number(((p ?? {}) as Record<string, unknown>).waitMs ?? 0);
        recordedScrollWaits.push(waitMs);
        return { scrollY: 900, scrollHeight: 2000 };
      },
    }),
  });
  assert.equal(ttTimeoutRes.status, 'OK');
  assert.equal(ttTimeoutRes.posts.length, 0);
  assert.ok(ttTimeoutRes.warnings.some((w) => w.includes('TikTok 页面水合超时或未触发 item_list')));
  assert.ok(recordedScrollWaits.length > 0);
  for (const w of recordedScrollWaits) {
    assert.ok(w >= 3_000 && w <= 4_500, `Expected TikTok scroll wait in [3000,4500], got ${w}`);
  }
});

test('browser _yt-innertube and _ig-api handlers enforce headers, compact payloads, and halt on API security gates', async () => {
  const savedWindow = Reflect.get(globalThis, 'window');
  const savedDocument = Reflect.get(globalThis, 'document');
  const savedFetch = Reflect.get(globalThis, 'fetch');

  try {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, init });

      if (url.includes('/youtubei/v1/navigation/resolve_url')) {
        return new Response(
          JSON.stringify({
            endpoint: { browseEndpoint: { browseId: 'UCabc', params: 'EgZ2aWRlb3M' } },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/youtubei/v1/browse')) {
        return new Response(
          JSON.stringify({
            metadata: { channelMetadataRenderer: { externalId: 'UCabc', title: 'Ch' } },
            contents: [
              {
                continuationItemRenderer: {
                  continuationEndpoint: { continuationCommand: { token: 'NEXT_TOK' } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/youtubei/v1/player')) {
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (bodyObj.videoId === 'bot_blocked') {
          return new Response(
            JSON.stringify({
              playabilityStatus: {
                status: 'LOGIN_REQUIRED',
                reason: "Sign in to confirm you're not a bot",
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            videoDetails: { videoId: 'vid1', title: 'T', lengthSeconds: '60' },
            microformat: {
              playerMicroformatRenderer: { likeCount: '10', publishDate: '2026-12-06T00:00:00Z' },
            },
            captions: {
              playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://yt/cap' }] },
            },
            streamingData: { formats: ['stripped'] },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/youtubei/v1/next')) {
        return new Response(
          JSON.stringify({
            engagementPanels: [
              {
                engagementPanelSectionListRenderer: {
                  panelIdentifier: 'engagement-panel-comments-section',
                  header: {
                    engagementPanelTitleHeaderRenderer: {
                      contextualInfo: { runs: [{ text: '12' }] },
                    },
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/youtubei/v1/reel/reel_item_watch')) {
        return new Response(
          JSON.stringify({
            engagementPanels: [
              {
                engagementPanelSectionListRenderer: {
                  panelIdentifier: 'engagement-panel-comments-section',
                  header: {
                    engagementPanelTitleHeaderRenderer: {
                      contextualInfo: { runs: [{ text: '5' }] },
                    },
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/feed/user/challenge_user/')) {
        return new Response(JSON.stringify({ message: 'challenge_required', status: 'fail' }), {
          status: 400,
        });
      }
      if (url.includes('/api/v1/feed/user/rate_user/')) {
        return new Response('', { status: 429 });
      }
      if (url.includes('/api/v1/users/web_profile_info/')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: { user: { id: '9988', edge_owner_to_timeline_media: { edges: [] } } },
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    };

    const fakeWin = {
      location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/' },
      fetch: mockFetch,
      ytcfg: {
        get: (key: string) => {
          if (key === 'INNERTUBE_API_KEY') return 'TEST_YT_KEY';
          if (key === 'INNERTUBE_CONTEXT')
            return { client: { clientName: 'WEB', clientVersion: '2.2026' } };
          if (key === 'INNERTUBE_CLIENT_NAME') return 1;
          return undefined;
        },
      },
      sessionStorage: {
        getItem: (k: string) => (k === 'www-claim-v2' ? 'hmac.test-claim' : null),
      },
    };
    const fakeDoc = {
      title: 'Test',
      cookie: 'csrftoken=csrf_abc_123; ds_user_id=999',
      body: { innerText: '' },
      querySelectorAll: () => [
        // Unrelated Meta/FB script appId MUST be ignored by extractIgAppId()!
        { textContent: '{"fbLogin":{"appId":"124024574287414"}}' },
        { textContent: '{"PolarisConfig":{"csrf_token":"inline_csrf_999"}}' },
      ],
      querySelector: () => null,
      getElementById: () => null,
    };

    Reflect.set(globalThis, 'window', fakeWin);
    Reflect.set(globalThis, 'document', fakeDoc);
    Reflect.set(globalThis, 'fetch', mockFetch);

    // extractIgAppId must NOT grab unrelated Facebook/Meta appId (124024574287414)
    assert.equal(extractIgAppId(), '936619743392459');

    const resolveRes = await handleYtInnertubeResolveUrl({
      url: 'https://www.youtube.com/@test/videos',
    });
    assert.equal(resolveRes.ok, true);
    assert.equal(resolveRes.browseId, 'UCabc');

    const browseRes = await handleYtInnertubeBrowse({ browseId: 'UCabc', params: 'EgZ2aWRlb3M' });
    assert.equal(browseRes.ok, true);
    assert.equal(browseRes.continuationToken, 'NEXT_TOK');

    const playerRes = await handleYtInnertubePlayer({ videoId: 'vid1' });
    assert.equal(playerRes.ok, true);
    assert.equal(playerRes.hasCaptions, true);

    const botGateRes = await handleYtInnertubePlayer({ videoId: 'bot_blocked' });
    assert.equal(botGateRes.ok, false);
    assert.equal(botGateRes.gate.status, 'VERIFICATION_REQUIRED');

    const nextRes = await handleYtInnertubeNext({ videoId: 'vid1' });
    assert.equal(nextRes.ok, true);
    const reelRes = await handleYtInnertubeReelWatch({
      videoId: 'vid1',
      disablePlayerResponse: true,
    });
    assert.equal(reelRes.ok, true);

    fakeWin.location = { origin: 'https://www.instagram.com', href: 'https://www.instagram.com/' };
    const igOk = await handleFetchIgProfileApi({
      username: 'ourdailybreadmyanmar',
      endpoint: 'web_profile_info',
    });
    assert.equal(igOk.ok, true);
    assert.equal(igOk.userId, '9988');
    const igReq = requests.find((r) => r.url.includes('web_profile_info'));
    const igHeaders = (igReq?.init?.headers ?? {}) as Record<string, string>;
    assert.equal(igHeaders['x-ig-app-id'], '936619743392459');
    assert.equal(igHeaders['x-csrftoken'], 'csrf_abc_123');
    assert.equal(igHeaders['x-ig-www-claim'], 'hmac.test-claim');
    assert.equal(igHeaders['x-requested-with'], 'XMLHttpRequest');
    assert.equal(igReq?.init?.credentials, 'include');

    const igChallenge = await handleFetchIgProfileApi({
      username: 'challenge_user',
      endpoint: 'feed_user',
    });
    assert.equal(igChallenge.ok, false);
    assert.equal(igChallenge.gate.status, 'VERIFICATION_REQUIRED');
    assert.equal(igChallenge.fallbackRecommended, false);

    const igRateLimited = await handleFetchIgProfileApi({
      username: 'rate_user',
      endpoint: 'feed_user',
    });
    assert.equal(igRateLimited.ok, false);
    assert.equal(igRateLimited.status, 429);
    assert.equal(igRateLimited.gate.status, 'OK');
    assert.equal(igRateLimited.fallbackRecommended, true);
    assert.deepEqual(igRateLimited.diag, {
      endpoint: 'feed_user',
      status: 429,
      errorCode: 'HTTP_429',
      hasCsrf: true,
      appId: '936619743392459',
    });

    // When csrftoken cookie is absent, falls back to inline Polaris csrf_token
    fakeDoc.cookie = 'ds_user_id=999';
    const igInlineCsrf = await handleFetchIgProfileApi({
      username: 'ourdailybreadmyanmar',
      endpoint: 'web_profile_info',
    });
    assert.equal(igInlineCsrf.ok, true);
    assert.equal(igInlineCsrf.diag.hasCsrf, true);
    const lastIgReq = requests[requests.length - 1];
    assert.equal(
      ((lastIgReq?.init?.headers ?? {}) as Record<string, string>)['x-csrftoken'],
      'inline_csrf_999',
    );
  } finally {
    Reflect.set(globalThis, 'window', savedWindow);
    Reflect.set(globalThis, 'document', savedDocument);
    Reflect.set(globalThis, 'fetch', savedFetch);
  }
});

test('Instagram DOM post-link reader, shortcode SSR HTML extractor, deterministic Tier 2/Tier 3 fallbacks, and 0-post diagnostics', async () => {
  const fixture = loadMultiFixture();

  // 1. extractIgSsrScriptsFromHtml parses <script type="application/json"> matching IG SSR keywords
  const sampleHtml = `<!doctype html><html><body><script type="application/json">{"irrelevant":true}</script><script type="application/json" data-sjs>${JSON.stringify(fixture.igSingleScript)}</script></body></html>`;
  const extractedScripts = extractIgSsrScriptsFromHtml(sampleHtml);
  assert.equal(extractedScripts.length, 1);
  assert.ok(extractedScripts[0]?.includes('DgetCLLH-Po'));

  // 2. handleReadIgDomPostLinks filters target user links, skips other users/nav/footer, detects pinned badge
  const savedWindow = Reflect.get(globalThis, 'window');
  const savedDocument = Reflect.get(globalThis, 'document');
  const savedFetch = Reflect.get(globalThis, 'fetch');
  try {
    const mkAnchor = (href: string, opts?: { inNav?: boolean; pinned?: boolean }) => ({
      getAttribute: (name: string) => (name === 'href' ? href : null),
      closest: (sel: string) => (opts?.inNav && sel.includes('nav') ? {} : null),
      querySelector: (sel: string) => (opts?.pinned && sel.includes('Pinned') ? {} : null),
    });
    const fakeMain = {
      querySelectorAll: () => [
        mkAnchor('/ourdailybreadmyanmar/p/DgqxhE3GXj3/', { pinned: true }),
        mkAnchor('/p/Dgqqpd8jbqt/'),
        mkAnchor('/ourdailybreadmyanmar/reel/ReelCode9/'),
        mkAnchor('/other_account/p/WrongUser1/'),
        mkAnchor('/p/NavLink1/', { inNav: true }),
      ],
    };
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('ChallengeCode')) {
        return new Response("<html>Confirm it's you</html>", { status: 200 });
      }
      return new Response(sampleHtml, { status: 200 });
    };
    Reflect.set(globalThis, 'window', {
      location: {
        origin: 'https://www.instagram.com',
        href: 'https://www.instagram.com/ourdailybreadmyanmar/',
      },
      fetch: mockFetch,
    });
    Reflect.set(globalThis, 'document', {
      querySelector: (sel: string) => (sel === 'main' ? fakeMain : null),
      querySelectorAll: () => [],
    });
    Reflect.set(globalThis, 'fetch', mockFetch);

    const domRes = handleReadIgDomPostLinks({ username: 'ourdailybreadmyanmar', limit: 20 });
    assert.deepEqual(
      domRes.links.map((l) => ({
        code: l.shortcode,
        path: l.path,
        pinned: l.isPinned,
        reel: l.isReel,
      })),
      [
        { code: 'DgqxhE3GXj3', path: '/p/DgqxhE3GXj3/', pinned: true, reel: false },
        { code: 'Dgqqpd8jbqt', path: '/p/Dgqqpd8jbqt/', pinned: false, reel: false },
        { code: 'ReelCode9', path: '/reel/ReelCode9/', pinned: false, reel: true },
      ],
    );

    const ssrOk = await handleFetchIgShortcodeSsr({ path: '/p/DgetCLLH-Po/' });
    assert.equal(ssrOk.ok, true);
    assert.equal(ssrOk.gate.status, 'OK');
    assert.equal(ssrOk.scripts.length, 1);

    const ssrGate = await handleFetchIgShortcodeSsr({ path: '/p/ChallengeCode/' });
    assert.equal(ssrGate.ok, false);
    assert.equal(ssrGate.gate.status, 'VERIFICATION_REQUIRED');
  } finally {
    Reflect.set(globalThis, 'window', savedWindow);
    Reflect.set(globalThis, 'document', savedDocument);
    Reflect.set(globalThis, 'fetch', savedFetch);
  }

  // 3. Tier 2 deterministic IG profile DOM -> same-origin SSR fetch when warm Polaris misses initial GraphQL
  const fetchedPaths: string[] = [];
  const tier2Res = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl: 'https://www.instagram.com/myanmar_worship/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.instagram.com/myanmar_worship/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/myanmar_worship/',
        title: 'Myanmar Worship',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      readIgDomPostLinks: () => ({
        links: [
          {
            shortcode: 'DgetCLLH-Po',
            path: '/p/DgetCLLH-Po/',
            url: 'https://www.instagram.com/myanmar_worship/p/DgetCLLH-Po/',
            isReel: false,
            isPinned: false,
          },
          {
            shortcode: 'SecondUnused',
            path: '/p/SecondUnused/',
            url: 'https://www.instagram.com/myanmar_worship/p/SecondUnused/',
            isReel: false,
            isPinned: false,
          },
        ],
      }),
      fetchIgShortcodeSsr: (p) => {
        const reqPath = String(((p ?? {}) as Record<string, unknown>).path ?? '');
        fetchedPaths.push(reqPath);
        return {
          ok: true,
          status: 200,
          url: `https://www.instagram.com${reqPath}`,
          gate: { status: 'OK' },
          scripts: [JSON.stringify(fixture.igSingleScript)],
        };
      },
    }),
  });
  assert.equal(tier2Res.status, 'OK');
  assert.equal(tier2Res.posts.length, 1);
  assert.equal(tier2Res.posts[0]?.postId, '4043867576955036648');
  assert.equal(tier2Res.posts[0]?.likesCount, 2);
  assert.equal(tier2Res.posts[0]?.rawPacketSource, 'ig_dom_ssr_fallback');
  assert.deepEqual(fetchedPaths, ['/p/DgetCLLH-Po/']);
  assert.deepEqual(tier2Res.warnings, []);

  // 4. Tier 3 real navigation fallback when fetchIgShortcodeSsr returns empty scripts (Sec-Fetch-Mode stripped)
  const navUrls: string[] = [];
  const tier3Res = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl: 'https://www.instagram.com/myanmar_worship/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    navigateToTarget: async (override) => {
      const target = override ?? '';
      navUrls.push(target);
      return makeMockTabHandle(target, {
        installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
        readSsrAndGate: () => ({
          url: target,
          title: 'IG Post',
          gate: { status: 'OK' },
          scripts: [JSON.stringify(fixture.igSingleScript)],
        }),
        drainPackets: () => ({ packets: [], nextCursor: 0 }),
      });
    },
    handle: makeMockTabHandle('https://www.instagram.com/myanmar_worship/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/myanmar_worship/',
        title: 'Myanmar Worship',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      readIgDomPostLinks: () => ({
        links: [
          {
            shortcode: 'DgetCLLH-Po',
            path: '/p/DgetCLLH-Po/',
            url: 'https://www.instagram.com/myanmar_worship/p/DgetCLLH-Po/',
            isReel: false,
            isPinned: false,
          },
        ],
      }),
      fetchIgShortcodeSsr: () => ({
        ok: true,
        status: 200,
        url: 'https://www.instagram.com/p/DgetCLLH-Po/',
        gate: { status: 'OK' },
        scripts: [],
      }),
    }),
  });
  assert.equal(tier3Res.status, 'OK');
  assert.equal(tier3Res.posts.length, 1);
  assert.equal(tier3Res.posts[0]?.postId, '4043867576955036648');
  assert.equal(tier3Res.posts[0]?.rawPacketSource, 'ig_dom_nav_ssr_fallback');
  assert.deepEqual(navUrls, ['https://www.instagram.com/p/DgetCLLH-Po/']);

  // 5. 0-post warning includes all 7 diagnostic fields
  const zeroRes = await extractPlatformWithTabWorker({
    platform: 'instagram',
    mode: 'profile',
    targetUrl: 'https://www.instagram.com/empty_profile/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 3,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.instagram.com/empty_profile/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 2 }),
      readSsrAndGate: () => ({
        url: 'https://www.instagram.com/empty_profile/',
        title: 'Empty',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      readIgDomPostLinks: () => ({ links: [] }),
      scrollStep: () => ({ scrollY: 1440, scrollHeight: 3000 }),
    }),
  });
  assert.equal(zeroRes.status, 'OK');
  assert.equal(zeroRes.posts.length, 0);
  const w0 = zeroRes.warnings[0] ?? '';
  for (const field of [
    'patched=true',
    'bufferedCount=2',
    'ssrScripts=0',
    'initialPackets=0',
    'scrollPackets=0',
    'scrollY=1440',
    'domLinks=0',
  ]) {
    assert.ok(
      w0.includes(field),
      `Expected 0-post diagnostic warning to include ${field}, got: ${w0}`,
    );
  }
});

test('Facebook profile pagination keeps scrolling tall page headers past 4 zero-new steps until reaching pagination sentinel', async () => {
  const ssrStory = (postId: string, tsSec: number) => ({
    __typename: 'Story',
    post_id: postId,
    creation_time: tsSec,
    wwwURL: `https://www.facebook.com/cmccsingapore/posts/${postId}`,
    message: { text: `Post ${postId}` },
  });

  const baseTs = Math.floor(Date.parse('2026-12-08T10:00:00Z') / 1000);
  let scrollCalls = 0;
  let scrollY = 0;
  const scrollHeight = 14_000;
  const viewportHeight = 600;
  let cursor = 0;

  const fbScrollRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/cmccsingapore',
    dateFromMs: Date.parse('2026-09-10T00:00:00Z'),
    dateToMs: null,
    maxCount: 20,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.facebook.com/cmccsingapore', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/cmccsingapore',
        title: 'CMCC Singapore',
        gate: { status: 'OK' },
        scripts: [JSON.stringify(ssrStory('fb_ssr_1', baseTs))],
      }),
      scrollStep: (raw) => {
        scrollCalls += 1;
        const dy = Number(((raw ?? {}) as Record<string, unknown>).deltaY ?? 1400);
        scrollY = Math.min(scrollHeight - viewportHeight, scrollY + dy);
        return { scrollY, scrollHeight, viewportHeight };
      },
      drainPackets: () => {
        // Pagination fires only once scrollY >= 9000 (requiring >5 scrolls on tall 14000px FB page)
        if (scrollCalls === 6) {
          cursor += 1;
          return {
            packets: [
              {
                seq: cursor,
                url: 'https://www.facebook.com/api/graphql/',
                status: 200,
                rawText: JSON.stringify(ssrStory('fb_paged_2', baseTs - 86_400)),
              },
            ],
            nextCursor: cursor,
          };
        }
        return { packets: [], nextCursor: cursor };
      },
    }),
  });

  assert.equal(fbScrollRes.status, 'OK');
  assert.ok(
    scrollCalls >= 7,
    `Expected >4 scrolls through tall FB header before stopping, got ${scrollCalls}`,
  );
  assert.deepEqual(
    fbScrollRes.posts.map((p) => p.postId),
    ['fb_ssr_1', 'fb_paged_2'],
  );

  // Slow GraphQL pagination (inFlightRequests > 0) waits past 4 zero-new rounds without premature termination,
  // emits nudgeBounce: true on retry rounds, and terminates cleanly if inFlightRequests remains stuck > 6 ticks.
  let slowScrollCalls = 0;
  const nudgeFlags: boolean[] = [];
  let slowCursor = 0;
  const slowFbRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/klangmcf/',
    dateFromMs: Date.parse('2026-09-10T00:00:00Z'),
    dateToMs: null,
    maxCount: 20,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.facebook.com/klangmcf/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/klangmcf/',
        title: 'KMCF',
        gate: { status: 'OK' },
        scripts: [JSON.stringify(ssrStory('fb_slow_1', baseTs))],
      }),
      scrollStep: (raw) => {
        slowScrollCalls += 1;
        const p = (raw ?? {}) as Record<string, unknown>;
        nudgeFlags.push(p.nudgeBounce === true);
        // Simulate GraphQL in flight on rounds 1..6 even though scrollY is already near bottom
        return {
          scrollY: 2000,
          scrollHeight: 2600,
          viewportHeight: 600,
          inFlightRequests: slowScrollCalls <= 5 ? 1 : 0,
        };
      },
      drainPackets: () => {
        if (slowScrollCalls === 6) {
          slowCursor += 1;
          return {
            packets: [
              {
                seq: slowCursor,
                url: 'https://www.facebook.com/api/graphql/',
                status: 200,
                rawText: JSON.stringify(ssrStory('fb_slow_delayed_2', baseTs - 86_400)),
              },
            ],
            nextCursor: slowCursor,
          };
        }
        return { packets: [], nextCursor: slowCursor };
      },
    }),
  });
  assert.equal(slowFbRes.status, 'OK');
  assert.equal(nudgeFlags.slice(0, 7).some(Boolean), false);
  assert.equal(nudgeFlags.slice(7).every(Boolean), true);
  assert.deepEqual(
    slowFbRes.posts.map((p) => p.postId),
    ['fb_slow_1', 'fb_slow_delayed_2'],
  );

  // Stuck inFlightRequests capped cleanly at 6 grace ticks + 5 zeroNewScrolls
  let stuckCalls = 0;
  let sawNudgeOnStuck = false;
  const stuckFbRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/stuck_page/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 20,
    timing: ZERO_TIMING,
    signal: new AbortController().signal,
    handle: makeMockTabHandle('https://www.facebook.com/stuck_page/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/stuck_page/',
        title: 'Stuck',
        gate: { status: 'OK' },
        scripts: [JSON.stringify(ssrStory('fb_stuck_1', baseTs))],
      }),
      scrollStep: (raw) => {
        stuckCalls += 1;
        if (((raw ?? {}) as Record<string, unknown>).nudgeBounce === true) {
          sawNudgeOnStuck = true;
        }
        return {
          scrollY: 2000,
          scrollHeight: 2600,
          viewportHeight: 600,
          inFlightRequests: 1,
        };
      },
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
    }),
  });
  assert.equal(stuckFbRes.status, 'OK');
  assert.equal(stuckCalls, 11);
  assert.equal(sawNudgeOnStuck, true);
});

test('M3 crawl: dateTo monotonic progressToken, atomic scrollAndDrainStep, K=5 knownPostIds early stop, and TreeWalker gate', async () => {
  const makeMockTab = (
    initialUrl: string,
    handlers: Record<string, (params?: unknown) => unknown>,
  ): PluginTabWorkerHandle =>
    ({
      profileId: 'p_m3',
      tabId: 101,
      initialUrl,
      call: async <T = unknown>(method: string, params?: unknown) => {
        const fn = handlers[method];
        if (!fn) {
          throw Error(`UNKNOWN_METHOD: ${method}`);
        }
        return fn(params) as T;
      },
      navigate: async () => {},
      close: async () => {},
    }) as unknown as PluginTabWorkerHandle;

  const makeStory = (postId: string, epochSec: number, isPinned = false) => ({
    __typename: 'Story',
    id: `story_${postId}`,
    post_id: postId,
    url: `https://www.facebook.com/testpage/posts/${postId}`,
    creation_time: epochSec,
    attached_story: null,
    message: { text: `Post ${postId}` },
    ...(isPinned
      ? {
          is_pinned: true,
          comet_sections: {
            context_layout: {
              story: {
                pinned_post_header: { text: 'Pinned post' },
              },
            },
          },
        }
      : {}),
  });

  // 1. dateToMs filters out newer posts (acceptedCount=0) -> still emits monotonic progressToken + uses scrollAndDrainStep
  const progressEvents: Array<{ count: number; token: string | undefined }> = [];
  let atomicCalls = 0;
  let legacyScrollCalls = 0;
  const dateToMs = Date.UTC(2026, 9, 10);
  const newerSec1 = Math.floor(Date.UTC(2026, 9, 20) / 1000);
  const newerSec2 = Math.floor(Date.UTC(2026, 9, 19) / 1000);
  const inWindowSec = Math.floor(Date.UTC(2026, 9, 5) / 1000);

  const dateToRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/testpage/',
    dateFromMs: null,
    dateToMs,
    maxCount: 5,
    timing: {
      scrollWaitMs: 0,
      tiktokHydrationPollIntervalMs: 0,
      tiktokHydrationTimeoutMs: 500,
    },
    signal: new AbortController().signal,
    onProgress: (count, token) => {
      progressEvents.push({ count, token });
    },
    handle: makeMockTab('https://www.facebook.com/testpage/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/testpage/',
        title: 'Test Page',
        gate: { status: 'OK' },
        scripts: [JSON.stringify({ data: { node: makeStory('newer_top', newerSec1) } })],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollStep: () => {
        legacyScrollCalls += 1;
        return { scrollY: 1200, scrollHeight: 3000, viewportHeight: 800, inFlightRequests: 0 };
      },
      scrollAndDrainStep: (raw) => {
        atomicCalls += 1;
        const p = (raw ?? {}) as Record<string, unknown>;
        const cur = Number(p.cursor ?? 0);
        return {
          scroll: {
            scrollY: atomicCalls * 1200,
            scrollHeight: 6000,
            viewportHeight: 800,
            inFlightRequests: 0,
          },
          ssrAndGate: {
            url: 'https://www.facebook.com/testpage/',
            title: 'Test Page',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained:
            atomicCalls === 1
              ? {
                  packets: [
                    {
                      seq: 1,
                      url: 'https://www.facebook.com/api/graphql/',
                      status: 200,
                      rawText: JSON.stringify({ data: { node: makeStory('newer_2', newerSec2) } }),
                    },
                  ],
                  nextCursor: 1,
                }
              : atomicCalls === 2
                ? {
                    packets: [
                      {
                        seq: 2,
                        url: 'https://www.facebook.com/api/graphql/',
                        status: 200,
                        rawText: JSON.stringify({
                          data: { node: makeStory('in_win_1', inWindowSec) },
                        }),
                      },
                    ],
                    nextCursor: 2,
                  }
                : { packets: [], nextCursor: cur },
        };
      },
    }),
  });
  assert.equal(dateToRes.status, 'OK');
  assert.ok(atomicCalls > 0);
  assert.equal(legacyScrollCalls, 0);
  assert.ok(progressEvents.some((e) => e.count === 0 && (e.token ?? '').startsWith('acc=0|seen=')));
  assert.deepEqual(
    dateToRes.posts.map((p) => p.postId),
    ['in_win_1'],
  );

  // 2. K=5 knownPostIds early stop (ignores pinned known posts; stops after 5 consecutive non-pinned known posts)
  let knownScrollCount = 0;
  const knownSet = new Set(['pinned_known', 'k1', 'k2', 'k3', 'k4', 'k5']);
  const knownRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/testpage/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 50,
    knownPostIds: knownSet,
    knownStopThreshold: 5,
    timing: {
      scrollWaitMs: 0,
      tiktokHydrationPollIntervalMs: 0,
      tiktokHydrationTimeoutMs: 500,
    },
    signal: new AbortController().signal,
    handle: makeMockTab('https://www.facebook.com/testpage/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/testpage/',
        title: 'Test Page',
        gate: { status: 'OK' },
        scripts: [
          JSON.stringify({
            data: {
              edges: [
                { node: makeStory('pinned_known', inWindowSec + 100, true) },
                { node: makeStory('brand_new_post', inWindowSec + 50) },
                { node: makeStory('k1', inWindowSec - 10) },
                { node: makeStory('k2', inWindowSec - 20) },
              ],
            },
          }),
        ],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollAndDrainStep: () => {
        knownScrollCount += 1;
        return {
          scroll: { scrollY: knownScrollCount * 1000, scrollHeight: 9000, viewportHeight: 800 },
          ssrAndGate: {
            url: 'https://www.facebook.com/testpage/',
            title: 'Test Page',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained: {
            packets: [
              {
                seq: knownScrollCount,
                url: 'https://www.facebook.com/api/graphql/',
                status: 200,
                rawText: JSON.stringify({
                  data: {
                    edges: [
                      { node: makeStory('k3', inWindowSec - 30) },
                      { node: makeStory('k4', inWindowSec - 40) },
                      { node: makeStory('k5', inWindowSec - 50) },
                    ],
                  },
                }),
              },
            ],
            nextCursor: knownScrollCount,
          },
        };
      },
    }),
  });
  assert.equal(knownRes.status, 'OK');
  assert.equal(knownRes.stopReason, 'no_new_early_stop');
  assert.equal(knownScrollCount, 1);

  // 3. TreeWalker safety gate ignores hidden display:none modal & legal footer reCAPTCHA
  const savedWin = Reflect.get(globalThis, 'window');
  const savedDoc = Reflect.get(globalThis, 'document');
  const savedHtmlEl = Reflect.get(globalThis, 'HTMLElement');
  const savedNodeFilter = Reflect.get(globalThis, 'NodeFilter');
  const win = new Window({ url: 'https://www.youtube.com/@normalchannel/videos' });
  try {
    Reflect.set(globalThis, 'window', win);
    Reflect.set(globalThis, 'document', win.document);
    Reflect.set(globalThis, 'HTMLElement', win.HTMLElement);
    Reflect.set(globalThis, 'NodeFilter', win.NodeFilter);
    win.document.title = 'Normal Channel - YouTube';
    win.document.body.innerHTML = `
      <main><p>Welcome to our normal video feed.</p></main>
      <div style="display: none">Please confirm you're not a bot g-recaptcha</div>
      <footer>Protected by reCAPTCHA Privacy & Terms</footer>
    `;
    assert.equal(detectPlatformGate('youtube', true).status, 'OK');

    win.document.body.innerHTML = `<main><div>Confirm you're not a bot</div></main>`;
    assert.equal(detectPlatformGate('youtube', true).status, 'VERIFICATION_REQUIRED');
  } finally {
    Reflect.set(globalThis, 'window', savedWin);
    Reflect.set(globalThis, 'document', savedDoc);
    Reflect.set(globalThis, 'HTMLElement', savedHtmlEl);
    Reflect.set(globalThis, 'NodeFilter', savedNodeFilter);
    win.close();
  }
});

test('M3 enrichment: skipVideoCoverOcrWhenAudioEnabled, no-Google OCR guard & streaming audio-to-AI-Studio', async () => {
  const gtCalls: string[] = [];
  const capInvokes: Array<{ capId: string; input: Record<string, unknown> }> = [];
  const basePost = (overrides: Partial<UnifiedPostRecord>): UnifiedPostRecord => ({
    platform: 'facebook',
    sourceType: 'profile',
    sourceUrl: 'https://www.facebook.com/p',
    rawPacketSource: 'mock',
    capturedAtMs: Date.parse('2026-10-01T00:00:00.000Z'),
    postId: 'p1',
    postUrl: 'https://www.facebook.com/p/posts/1',
    publishedAtIso: '2026-10-01T00:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-10-01T00:00:00.000Z'),
    authorId: 'a1',
    authorName: 'Author',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '未改贴',
    contentText: 'Hello world',
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    imageUrls: ['https://example.com/img.jpg'],
    hostedImageUrl: null,
    likesCount: 1,
    commentsCount: 0,
    sharesCount: 0,
    viewsCount: null,
    ...overrides,
  });

  const fakeHost = {
    pluginId: 'post-exporter',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    log: () => {},
    events: { emit: () => {} },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    services: {
      getReadyProfileIds: async (svc: string) => {
        if (svc === 'google-translate') {
          gtCalls.push(svc);
          return ['p_gt'];
        }
        if (svc === 'google-lens') return ['p_lens'];
        if (svc === 'notebooklm') return ['p_nlm'];
        if (svc === 'colab') return ['p_colab'];
        if (svc === 'ai-studio') return ['p_ai'];
        return [];
      },
    },
    capabilities: {
      list: () => [
        { id: 'chrome-ocr-translate:ocr-image', pluginId: 'ocr', pluginName: 'OCR', summary: '' },
        {
          id: 'ai-studio-workbench:translate-batch',
          pluginId: 'ai',
          pluginName: 'AI',
          summary: '',
        },
        {
          id: 'notebooklm-transcriber:transcribe',
          pluginId: 'nlm',
          pluginName: 'NLM',
          summary: '',
        },
        {
          id: 'notebooklm-transcriber:poll-direct-stream',
          pluginId: 'nlm',
          pluginName: 'NLM',
          summary: '',
        },
      ],
      invoke: async (capId: string, rawInput: unknown) => {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        capInvokes.push({ capId, input });
        if (capId === 'chrome-ocr-translate:ocr-image') {
          return {
            status: 'OK',
            results: [{ status: 'OK', ocrText: 'RAW_OCR_TXT', translatedText: '' }],
          };
        }
        if (capId === 'notebooklm-transcriber:poll-direct-stream') {
          return { ok: true, found: false, items: [], nextSeq: 0, done: true };
        }
        if (capId === 'notebooklm-transcriber:transcribe') {
          return {
            ok: true,
            results: [
              {
                postUrl: 'https://www.facebook.com/p/reel/2',
                status: 'completed',
                transcript: 'Audio transcript from NLM',
                translation: '',
              },
            ],
          };
        }
        if (capId === 'ai-studio-workbench:translate-batch') {
          const texts = (input.texts as string[]) ?? [];
          return {
            status: 'OK',
            results: texts.map((t) => ({
              sourceText: t,
              status: 'OK',
              translatedText: `ZH(${t})`,
            })),
          };
        }
        return {};
      },
    },
  } as unknown as PluginHostSdk;

  const res = await runEnrichmentPipeline({
    host: fakeHost,
    posts: [
      basePost({
        postId: 'img_1',
        postUrl: 'https://www.facebook.com/p/posts/1',
        postType: '图文',
      }),
      basePost({
        postId: 'vid_2',
        postUrl: 'https://www.facebook.com/p/reel/2',
        postType: '短视频',
        imageUrls: ['https://example.com/cover.jpg'],
      }),
    ],
    options: {
      autoEnrich: true,
      rehostImages: false,
      translateText: true,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: true,
      targetLang: 'zh-CN',
      textTranslationEngine: 'ai-studio',
      audioTranslationEngine: 'ai-studio',
      disallowGoogleFallback: true,
      aiStudioModelId: 'gemini-3.8-flash',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
    },
    signal: new AbortController().signal,
  });

  // Google translate was NEVER queried or called
  assert.equal(gtCalls.length, 0);
  const ocrCall = capInvokes.find((c) => c.capId === 'chrome-ocr-translate:ocr-image');
  assert.ok(ocrCall);
  // Video cover skipped -> only img_1's image sent to OCR
  assert.deepEqual(ocrCall.input.images, ['https://example.com/img.jpg']);
  assert.equal(ocrCall.input.skipTranslation, true);
  assert.equal(ocrCall.input.fallbackToTranslateOnFailure, false);

  // AI Studio model + thinking level forwarded
  const aiCalls = capInvokes.filter((c) => c.capId === 'ai-studio-workbench:translate-batch');
  assert.ok(aiCalls.length >= 2);
  for (const call of aiCalls) {
    assert.equal(call.input.studioModelId, 'gemini-3.8-flash');
    assert.equal(call.input.thinkingLevel, 'Low');
  }
  assert.equal(res.posts[0]?.ocrText, 'RAW_OCR_TXT');
  assert.equal(res.posts[0]?.ocrTextTranslated, 'ZH(RAW_OCR_TXT)');
  assert.equal(res.posts[1]?.ocrText, '');
  assert.equal(res.posts[1]?.audioText, 'Audio transcript from NLM');
  assert.equal(res.posts[1]?.audioTextTranslated, 'ZH(Audio transcript from NLM)');

  // resolveProfileForCapability with allowGoogleTranslateFallback: false must NOT query google-translate
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'bw-pe-m3-'));
  const rawDb = new DatabaseSync(path.join(tmpDir, 'pe.sqlite'));
  const pluginDb: PluginSqliteDatabase = {
    exec: (sql: string) => {
      rawDb.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = rawDb.prepare(sql);
      return {
        run: (...args: unknown[]) =>
          stmt.run(...(args as Parameters<typeof stmt.run>)) as ReturnType<
            PluginSqliteStatement['run']
          >,
        get: (...args: unknown[]) =>
          stmt.get(...(args as Parameters<typeof stmt.get>)) as Record<string, unknown> | undefined,
        all: (...args: unknown[]) =>
          stmt.all(...(args as Parameters<typeof stmt.all>)) as Array<Record<string, unknown>>,
      };
    },
    close: () => {
      rawDb.close();
    },
  };
  try {
    const store = new PostExporterStore(pluginDb);
    const jobRunner = new PostExporterJobRunner(fakeHost, store);
    gtCalls.length = 0;
    const picked = await jobRunner.resolveProfileForCapability('ocrTranslate', undefined, {
      allowGoogleTranslateFallback: false,
    });
    assert.equal(picked, 'p_lens');
    assert.equal(gtCalls.length, 0);
  } finally {
    rawDb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Breakthrough 1: _fb-graphql dynamic template capture + hybrid GraphQL cursor pagination + DOM scroll fallback', async () => {
  // 1. Capture live doc_id & variables template from URLSearchParams and FormData
  const sampleVars = {
    id: '100064599135258',
    count: 3,
    cursor: null,
    __relay_internal__pv__IsWorkUserrelayprovider: false,
  };
  const bodyStr = new URLSearchParams({
    fb_api_req_friendly_name: 'ProfileCometTimelineFeedRefetchQuery',
    doc_id: '41378820015049587',
    variables: JSON.stringify(sampleVars),
  }).toString();
  const tpl1 = captureFbTimelineTemplateFromBody('https://www.facebook.com/api/graphql/', bodyStr);
  assert.ok(tpl1);
  assert.equal(tpl1.docId, '41378820015049587');
  assert.equal(tpl1.pageId, '100064599135258');

  const fd = new FormData();
  fd.set('fb_api_req_friendly_name', 'ProfileCometTimelineFeedRefetchQuery');
  fd.set('doc_id', '41378820015049587');
  fd.set('variables', JSON.stringify(sampleVars));
  const tpl2 = captureFbTimelineTemplateFromBody('https://www.facebook.com/api/graphql/', fd);
  assert.equal(tpl2?.docId, '41378820015049587');

  // 2. extractFbPageInfoFromRawNdjson captures deferred $page_info before compaction
  const deferredNdjson = [
    'for (;;);{"data":{"node":{"__typename":"User","id":"100064599135258"}}}',
    '{"label":"ProfileCometTimelineFeedRefetchQuery$defer$page_info","data":{"page_info":{"has_next_page":true,"end_cursor":"cursor_abc_123"}}}',
  ].join('\n');
  assert.deepEqual(extractFbPageInfoFromRawNdjson(deferredNdjson), {
    hasNextPage: true,
    endCursor: 'cursor_abc_123',
  });

  // 3. handleReadFbTimelineTemplate + handleFetchFbTimelineCursorPage in simulated window.require + fetch
  const savedWin = Reflect.get(globalThis, 'window');
  const savedFetch = Reflect.get(globalThis, 'fetch');
  const sentBodies: string[] = [];
  const makeStory = (postId: string, epochSec: number) => ({
    __typename: 'Story',
    id: `story_${postId}`,
    post_id: postId,
    url: `https://www.facebook.com/testpage/posts/${postId}`,
    creation_time: epochSec,
    attached_story: null,
    message: { text: `Post ${postId}` },
  });
  try {
    const fakeWin = {
      require: (name: string) => {
        if (name === 'getAsyncParams') return () => ({ fb_dtsg: 'dtsg_live', __user: '1' });
        if (name === 'LSD') return { token: 'lsd_live' };
        if (name === 'CurrentUser') return { getID: () => '999000' };
        if (name === 'BDHeaderConfig') return { ASBD_ID: '359341' };
        return {};
      },
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        sentBodies.push(typeof init?.body === 'string' ? init.body : '');
        const ndjson = [
          JSON.stringify({ data: { node: makeStory('gql_p1', 1794700000) } }),
          JSON.stringify({
            label: 'ProfileCometTimelineFeedRefetchQuery$stream$timeline_list_feed_units',
            data: { page_info: { has_next_page: false, end_cursor: 'cur_end' } },
          }),
          JSON.stringify({
            label: 'CometFeedStoryComments_feedback$stream$display_comments',
            data: { page_info: { has_next_page: true, end_cursor: 'BAD_COMMENT_CURSOR' } },
          }),
        ].join('\n');
        return new Response(`for (;;);${ndjson}`, { status: 200 });
      },
    };
    Reflect.set(globalThis, 'window', fakeWin);
    Reflect.set(globalThis, 'fetch', fakeWin.fetch);

    const readyRes = handleReadFbTimelineTemplate(tpl1);
    assert.deepEqual(readyRes, {
      ready: true,
      docId: '41378820015049587',
      pageId: '100064599135258',
    });

    const pageRes = await handleFetchFbTimelineCursorPage({
      template: tpl1,
      rawParams: {
        cursor: null,
        count: 5,
        beforeTimeSec: 1794787199,
        afterTimeSec: 1792022400,
      },
    });
    assert.equal(pageRes.ok, true);
    assert.equal(pageRes.packets.length, 1);
    assert.deepEqual(pageRes.pageInfo, { hasNextPage: false, endCursor: 'cur_end' });
    const parsedForm = new URLSearchParams(sentBodies[0] ?? '');
    assert.equal(parsedForm.get('doc_id'), '41378820015049587');
    assert.equal(parsedForm.get('av'), '999000');
    const sentVars = JSON.parse(parsedForm.get('variables') ?? '{}') as Record<string, unknown>;
    assert.equal(sentVars.__relay_internal__pv__IsWorkUserrelayprovider, false);
    assert.equal(sentVars.beforeTime, 1794787199);
    assert.equal(sentVars.afterTime, 1792022400);
    assert.equal(sentVars.omitPinnedPost, true);
    assert.deepEqual(sentVars.postedBy, { group: 'OWNER' });
  } finally {
    Reflect.set(globalThis, 'window', savedWin);
    Reflect.set(globalThis, 'fetch', savedFetch);
  }

  // 4. Hybrid GraphQL cursor path jumps into historical window & falls back to DOM scroll on HTTP error
  const makeMockTab = (
    initialUrl: string,
    handlers: Record<string, (params?: unknown) => unknown>,
  ): PluginTabWorkerHandle =>
    ({
      profileId: 'p_gql',
      tabId: 102,
      initialUrl,
      call: async <T = unknown>(method: string, params?: unknown) => {
        const fn = handlers[method];
        if (!fn) throw Error(`UNKNOWN_METHOD: ${method}`);
        return fn(params) as T;
      },
      navigate: async () => {},
      close: async () => {},
    }) as unknown as PluginTabWorkerHandle;

  const gqlRequests: Array<Record<string, unknown>> = [];
  let scrollCalls = 0;
  const dateFromMs = Date.UTC(2026, 9, 10);
  const dateToMs = Date.UTC(2026, 9, 20);
  const inWinSec1 = Math.floor(Date.UTC(2026, 9, 18) / 1000);
  const inWinSec2 = Math.floor(Date.UTC(2026, 9, 15) / 1000);
  const newerTopSec = Math.floor(Date.UTC(2026, 11, 1) / 1000);

  const hybridRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/testpage/',
    dateFromMs,
    dateToMs,
    maxCount: 10,
    timing: {
      scrollWaitMs: 0,
      tiktokHydrationPollIntervalMs: 0,
      tiktokHydrationTimeoutMs: 500,
    },
    signal: new AbortController().signal,
    handle: makeMockTab('https://www.facebook.com/testpage/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/testpage/',
        title: 'Test Page',
        gate: { status: 'OK' },
        scripts: [JSON.stringify({ data: { node: makeStory('dec_top', newerTopSec) } })],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollAndDrainStep: () => {
        scrollCalls += 1;
        return {
          scroll: {
            scrollY: scrollCalls * 1200,
            scrollHeight: 6000,
            viewportHeight: 800,
            inFlightRequests: 0,
          },
          ssrAndGate: {
            url: 'https://www.facebook.com/testpage/',
            title: 'Test Page',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained:
            scrollCalls === 2
              ? {
                  packets: [
                    {
                      seq: 1,
                      url: 'https://www.facebook.com/api/graphql/',
                      status: 200,
                      rawText: JSON.stringify({
                        data: { node: makeStory('dom_fallback_2', inWinSec2) },
                      }),
                    },
                  ],
                  nextCursor: 1,
                }
              : { packets: [], nextCursor: 1 },
        };
      },
      readFbTimelineTemplate: () => ({ ready: true, docId: '41378820015049587', pageId: '1000' }),
      fetchFbTimelineCursorPage: (raw) => {
        const req = (raw ?? {}) as Record<string, unknown>;
        gqlRequests.push(req);
        if (gqlRequests.length === 1) {
          return {
            ok: true,
            packets: [
              {
                seq: 0,
                url: 'https://www.facebook.com/api/graphql/',
                status: 200,
                rawText: JSON.stringify({ data: { node: makeStory('gql_jump_1', inWinSec1) } }),
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: 'cur_2' },
          };
        }
        // Page 2 fails -> seamlessly fall back to DOM scroll without losing gql_jump_1
        return {
          ok: false,
          packets: [],
          pageInfo: { hasNextPage: false, endCursor: null },
          error: 'HTTP_500',
        };
      },
    }),
  });
  assert.equal(hybridRes.status, 'OK');
  assert.equal(gqlRequests.length, 2);
  assert.equal(gqlRequests[0]?.beforeTimeSec, Math.floor(dateToMs / 1000));
  assert.equal(gqlRequests[0]?.afterTimeSec, Math.floor(dateFromMs / 1000) - 86_400);
  assert.equal(gqlRequests[1]?.cursor, 'cur_2');
  assert.deepEqual(
    hybridRes.posts.map((p) => p.postId),
    ['gql_jump_1', 'dom_fallback_2'],
  );

  // 5. /groups/ URL must NOT call readFbTimelineTemplate
  let groupTemplateCalls = 0;
  const groupRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/groups/mygroup/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    timing: {
      scrollWaitMs: 0,
      tiktokHydrationPollIntervalMs: 0,
      tiktokHydrationTimeoutMs: 500,
    },
    signal: new AbortController().signal,
    handle: makeMockTab('https://www.facebook.com/groups/mygroup/', {
      installInterceptor: () => ({ ok: true, patched: true, bufferedCount: 0 }),
      readSsrAndGate: () => ({
        url: 'https://www.facebook.com/groups/mygroup/',
        title: 'Group',
        gate: { status: 'OK' },
        scripts: [],
      }),
      drainPackets: () => ({ packets: [], nextCursor: 0 }),
      scrollAndDrainStep: () => ({
        scroll: { scrollY: 1000, scrollHeight: 4000, viewportHeight: 800 },
        ssrAndGate: {
          url: 'https://www.facebook.com/groups/mygroup/',
          title: 'Group',
          gate: { status: 'OK' },
          scripts: [],
        },
        drained: {
          packets: [
            {
              seq: 1,
              url: 'https://www.facebook.com/api/graphql/',
              status: 200,
              rawText: JSON.stringify({ data: { node: makeStory('grp_1', inWinSec1) } }),
            },
          ],
          nextCursor: 1,
        },
      }),
      readFbTimelineTemplate: () => {
        groupTemplateCalls += 1;
        return { ready: true, docId: '1', pageId: '2' };
      },
    }),
  });
  assert.equal(groupRes.status, 'OK');
  assert.equal(groupTemplateCalls, 0);
});

test('R3 Gate 1 & Challenger fixes: OCR omit default false, legacy scrollAndDrainStep {}, FB tracker null-date upgrade, monotonic step, K=5 upgrade order & comment page_info filter', async () => {
  // 1. Comment UFI / Feedback page_info chunks are strictly ignored in favor of timeline chunks
  const mixedNdjson = [
    JSON.stringify({
      data: {
        node: {
          timeline_list_feed_units: { page_info: { has_next_page: true, end_cursor: 'TL_CUR_1' } },
        },
      },
    }),
    JSON.stringify({
      label: 'CometFeedStoryComments_feedback',
      data: { feedback: { page_info: { has_next_page: false, end_cursor: 'COMMENT_TRAP' } } },
    }),
  ].join('\n');
  assert.deepEqual(extractFbPageInfoFromRawNdjson(mixedNdjson), {
    hasNextPage: true,
    endCursor: 'TL_CUR_1',
  });

  // 2. fb-profile-candidate-tracker re-evaluates previously-skipped null-date Video placeholder when Story upgrades timestamp
  const winFrom = Date.UTC(2026, 9, 10);
  const winTo = Date.UTC(2026, 9, 20);
  const tracker = createFbProfileCandidateTracker({
    dateFromMs: winFrom,
    dateToMs: winTo,
    maxCount: 10,
    onlyReels: false,
  });
  const trackerAcc = createFbStreamAccumulator('https://www.facebook.com/p', 'profile');
  trackerAcc.ingestJsonObject(
    {
      data: { node: { __typename: 'Video', id: 'vid_placeholder_1' } },
    },
    'network',
  );
  const r0 = tracker.absorbSnapshot(trackerAcc.finalizeEntries());
  assert.equal(r0.acceptedCount, 0);
  trackerAcc.ingestJsonObject(
    {
      data: {
        node: {
          __typename: 'Story',
          post_id: 'story_999',
          url: 'https://www.facebook.com/p/posts/story_999',
          creation_time: Math.floor(Date.UTC(2026, 9, 15) / 1000),
          attached_story: null,
          message: { text: 'Upgraded story' },
          attachments: [{ media: { __typename: 'Video', id: 'vid_placeholder_1' } }],
        },
      },
    },
    'network',
  );
  const r1 = tracker.absorbSnapshot(trackerAcc.finalizeEntries());
  assert.equal(r1.acceptedCount, 1);
  assert.equal(tracker.snapshotLatest([])[0]?.postId, 'story_999');

  // 3. enrichment-stream-runner defaults skipVideoCoverOcrWhenAudioEnabled=false when omitted
  const ocrImagesCalled: string[] = [];
  const hostOcr = {
    pluginId: 'post-exporter',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    log: () => {},
    events: { emit: () => {} },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    services: {
      getReadyProfileIds: async (svc: string) =>
        svc === 'google-lens' ? ['p1'] : svc === 'google-translate' ? ['p1'] : [],
    },
    capabilities: {
      list: () => [
        { id: 'chrome-ocr-translate:ocr-image', pluginId: 'ocr', pluginName: 'OCR', summary: '' },
      ],
      invoke: async (capId: string, rawInput: unknown) => {
        if (capId === 'chrome-ocr-translate:ocr-image') {
          const imgs = (rawInput as { images?: string[] })?.images ?? [];
          ocrImagesCalled.push(...imgs);
          return {
            status: 'OK',
            results: imgs.map(() => ({ status: 'OK', ocrText: 'OCR', translatedText: '译' })),
          };
        }
        return {};
      },
    },
  } as unknown as PluginHostSdk;

  await runEnrichmentPipeline({
    host: hostOcr,
    posts: [
      {
        platform: 'facebook',
        sourceType: 'profile',
        sourceUrl: 'https://www.facebook.com/p',
        rawPacketSource: 'mock',
        capturedAtMs: Date.UTC(2026, 9, 15),
        postId: 'vid_ocr',
        postUrl: 'https://www.facebook.com/reel/1',
        publishedAtIso: '2026-10-15T00:00:00.000Z',
        publishedAtEpochMs: Date.UTC(2026, 9, 15),
        authorId: '1',
        authorName: 'A',
        postType: '短视频',
        originType: '原创贴',
        editedStatus: '未改贴',
        contentText: '',
        contentTextTranslated: '',
        ocrText: '',
        ocrTextTranslated: '',
        audioText: '',
        audioTextTranslated: '',
        imageUrls: ['https://example.com/vcover.jpg'],
        hostedImageUrl: null,
        likesCount: 1,
        commentsCount: 0,
        sharesCount: 0,
        viewsCount: null,
      },
    ],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: false,
      ocrImages: true,
      translateOcr: true,
      transcribeAudio: true,
      targetLang: 'zh-CN',
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(ocrImagesCalled, ['https://example.com/vcover.jpg']);

  // 4. Legacy mock returning `{}` for scrollAndDrainStep falls back to scrollStep/readSsrAndGate/drainPackets,
  //    AND monotonic progressToken `step=` never regresses across GraphQL -> DOM fallback,
  //    AND K=5 knownPostIds checks feed order accurately when Video placeholder upgrades!
  let legacyScrolls = 0;
  let legacyDrains = 0;
  const legacyHandle = {
    profileId: 'p_leg',
    tabId: 109,
    initialUrl: 'https://www.facebook.com/groups/g1/',
    call: async <T = unknown>(method: string) => {
      if (method === 'scrollAndDrainStep') return {} as T;
      if (method === 'installInterceptor')
        return { ok: true, patched: true, bufferedCount: 0 } as T;
      if (method === 'readSsrAndGate') {
        return {
          url: 'https://www.facebook.com/groups/g1/',
          title: 'G1',
          gate: { status: 'OK' },
          scripts: [],
        } as T;
      }
      if (method === 'scrollStep') {
        legacyScrolls += 1;
        return {
          scrollY: legacyScrolls * 1200,
          scrollHeight: 6000,
          viewportHeight: 800,
          inFlightRequests: 0,
        } as T;
      }
      if (method === 'drainPackets') {
        legacyDrains += 1;
        return (
          legacyDrains === 2
            ? {
                packets: [
                  {
                    seq: 1,
                    url: 'https://www.facebook.com/api/graphql/',
                    status: 200,
                    rawText: JSON.stringify({
                      data: {
                        node: {
                          __typename: 'Story',
                          post_id: 'legacy_ok_1',
                          url: 'https://www.facebook.com/groups/g1/posts/legacy_ok_1',
                          creation_time: Math.floor(Date.UTC(2026, 9, 15) / 1000),
                          attached_story: null,
                          message: { text: 'Legacy OK' },
                        },
                      },
                    }),
                  },
                ],
                nextCursor: 1,
              }
            : { packets: [], nextCursor: 1 }
        ) as T;
      }
      return {} as T;
    },
    navigate: async () => {},
    close: async () => {},
  } as unknown as PluginTabWorkerHandle;

  const legacyRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/groups/g1/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 1,
    timing: { scrollWaitMs: 0, tiktokHydrationPollIntervalMs: 0, tiktokHydrationTimeoutMs: 500 },
    signal: new AbortController().signal,
    handle: legacyHandle,
  });
  assert.equal(legacyRes.status, 'OK');
  assert.ok(legacyScrolls >= 1 && legacyDrains >= 2);
  assert.equal(legacyRes.posts[0]?.postId, 'legacy_ok_1');

  // Monotonic step= across GraphQL -> DOM fallback + K=5 placeholder upgrade in feed order
  const steps: number[] = [];
  let gqlCount = 0;
  let fbStep = 0;
  const knownIds = new Set(['k1', 'k2', 'k3', 'k4', 'k5_upgraded']);
  const sec = Math.floor(Date.UTC(2026, 9, 16) / 1000);
  const makeStoryNode = (id: string) => ({
    __typename: 'Story',
    post_id: id,
    url: `https://www.facebook.com/p/posts/${id}`,
    creation_time: sec,
    attached_story: null,
    message: { text: `Post ${id}` },
  });
  const monoRes = await extractPlatformWithTabWorker({
    platform: 'facebook',
    mode: 'profile',
    targetUrl: 'https://www.facebook.com/p/',
    dateFromMs: null,
    dateToMs: null,
    maxCount: 50,
    knownPostIds: knownIds,
    knownStopThreshold: 5,
    timing: { scrollWaitMs: 0, tiktokHydrationPollIntervalMs: 0, tiktokHydrationTimeoutMs: 500 },
    signal: new AbortController().signal,
    onProgress: (_count, token) => {
      const m = /step=(\d+)/.exec(token ?? '');
      if (m?.[1]) steps.push(Number(m[1]));
    },
    handle: {
      profileId: 'p_mono',
      tabId: 110,
      initialUrl: 'https://www.facebook.com/p/',
      call: async <T = unknown>(method: string) => {
        if (method === 'installInterceptor')
          return { ok: true, patched: true, bufferedCount: 0 } as T;
        if (method === 'drainPackets') return { packets: [], nextCursor: 0 } as T;
        if (method === 'readSsrAndGate') {
          return {
            url: 'https://www.facebook.com/p/',
            title: 'P',
            gate: { status: 'OK' },
            scripts: [],
          } as T;
        }
        if (method === 'readFbTimelineTemplate') {
          return { ready: true, docId: '4137', pageId: '100' } as T;
        }
        if (method === 'fetchFbTimelineCursorPage') {
          gqlCount += 1;
          if (gqlCount === 1) {
            return {
              ok: true,
              packets: [
                {
                  seq: 0,
                  url: 'https://www.facebook.com/api/graphql/',
                  status: 200,
                  rawText: JSON.stringify({
                    data: {
                      nodes: [
                        makeStoryNode('k1'),
                        makeStoryNode('k2'),
                        makeStoryNode('k3'),
                        { __typename: 'Video', id: 'vid_temp_5', creation_time: sec },
                        makeStoryNode('k4'),
                      ],
                    },
                  }),
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: 'c2' },
            } as T;
          }
          return {
            ok: false,
            packets: [],
            pageInfo: { hasNextPage: false, endCursor: null },
            error: 'FALLBACK',
          } as T;
        }
        if (method === 'scrollAndDrainStep') {
          fbStep += 1;
          return {
            scroll: {
              scrollY: fbStep * 1000,
              scrollHeight: 8000,
              viewportHeight: 800,
              inFlightRequests: 0,
            },
            ssrAndGate: {
              url: 'https://www.facebook.com/p/',
              title: 'P',
              gate: { status: 'OK' },
              scripts: [],
            },
            drained: {
              packets:
                fbStep === 2
                  ? [
                      {
                        seq: 2,
                        url: 'https://www.facebook.com/api/graphql/',
                        status: 200,
                        rawText: JSON.stringify({
                          data: {
                            node: {
                              ...makeStoryNode('k5_upgraded'),
                              attachments: [{ media: { __typename: 'Video', id: 'vid_temp_5' } }],
                            },
                          },
                        }),
                      },
                    ]
                  : [],
              nextCursor: fbStep,
            },
          } as T;
        }
        return {} as T;
      },
      navigate: async () => {},
      close: async () => {},
    } as unknown as PluginTabWorkerHandle,
  });
  assert.equal(monoRes.status, 'OK');
  assert.equal(monoRes.stopReason, 'no_new_early_stop');
  for (let i = 1; i < steps.length; i += 1) {
    assert.ok((steps[i] ?? 0) >= (steps[i - 1] ?? 0), `step regressed: ${steps.join(',')}`);
  }

  // 5. Mixed-mode disallowGoogleFallbackForAudio: textTranslationEngine='google' uses Google while audioTranslationEngine='ai-studio' strictly avoids Google fallback
  const gtMixedCalls: string[][] = [];
  const mixedHost = {
    pluginId: 'post-exporter',
    pluginVersion: '1.0.0',
    signal: new AbortController().signal,
    log: () => {},
    events: { emit: () => {} },
    imageHost: { uploadDataUrlOrUrl: async () => null },
    services: {
      getReadyProfileIds: async (svc: string) => {
        if (svc === 'google-translate') return ['p_gt'];
        if (svc === 'ai-studio') return [];
        if (svc === 'notebooklm') return ['p_nlm'];
        if (svc === 'colab') return ['p_colab'];
        return [];
      },
    },
    capabilities: {
      list: () => [
        {
          id: 'chrome-ocr-translate:translate-text',
          pluginId: 'ocr',
          pluginName: 'OCR',
          summary: '',
        },
        {
          id: 'ai-studio-workbench:translate-batch',
          pluginId: 'ai',
          pluginName: 'AI',
          summary: '',
        },
        {
          id: 'notebooklm-transcriber:transcribe',
          pluginId: 'nlm',
          pluginName: 'NLM',
          summary: '',
        },
      ],
      invoke: async (capId: string, rawInput: unknown) => {
        if (capId === 'chrome-ocr-translate:translate-text') {
          const texts = (rawInput as { texts?: string[] })?.texts ?? [];
          gtMixedCalls.push(texts);
          return {
            status: 'OK',
            results: texts.map((t) => ({ status: 'OK', translatedText: `GT:${t}` })),
          };
        }
        if (capId === 'notebooklm-transcriber:transcribe') {
          return {
            ok: true,
            results: [
              {
                postUrl: 'https://www.facebook.com/reel/m1',
                status: 'completed',
                transcript: 'Audio transcript only',
                translation: '',
              },
            ],
          };
        }
        return {};
      },
    },
  } as unknown as PluginHostSdk;

  const mixedOut = await runEnrichmentPipeline({
    host: mixedHost,
    posts: [
      {
        platform: 'facebook',
        sourceType: 'profile',
        sourceUrl: 'https://www.facebook.com/p',
        rawPacketSource: 'mock',
        capturedAtMs: Date.UTC(2026, 9, 15),
        postId: 'm1',
        postUrl: 'https://www.facebook.com/reel/m1',
        publishedAtIso: '2026-10-15T00:00:00.000Z',
        publishedAtEpochMs: Date.UTC(2026, 9, 15),
        authorId: '1',
        authorName: 'A',
        postType: '短视频',
        originType: '原创贴',
        editedStatus: '未改贴',
        contentText: 'Post text line',
        contentTextTranslated: '',
        ocrText: '',
        ocrTextTranslated: '',
        audioText: '',
        audioTextTranslated: '',
        imageUrls: [],
        hostedImageUrl: null,
        likesCount: 1,
        commentsCount: 0,
        sharesCount: 0,
        viewsCount: null,
      },
    ],
    options: {
      autoEnrich: false,
      rehostImages: false,
      translateText: true,
      ocrImages: false,
      translateOcr: false,
      transcribeAudio: true,
      targetLang: 'zh-CN',
      textTranslationEngine: 'google',
      audioTranslationEngine: 'ai-studio',
      disallowGoogleFallbackForAudio: true,
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(gtMixedCalls, [['Post text line']]);
  assert.equal(mixedOut.posts[0]?.contentTextTranslated, 'GT:Post text line');
  assert.equal(mixedOut.posts[0]?.audioText, 'Audio transcript only');
  assert.equal(mixedOut.posts[0]?.audioTextTranslated, '');
});
