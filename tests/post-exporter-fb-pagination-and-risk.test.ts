import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PluginHostSdk,
  PluginSqliteDatabase,
  PluginTabWorkerFacade,
  PluginTabWorkerHandle,
} from '../src/shared/plugin-sdk.js';
import { UnifiedPostRecordSchema } from '../src/shared/plugin-sdk.js';
import {
  captureFbTimelineTemplateFromBody,
  extractFbPageInfoFromRawNdjson,
  handleFetchFbTimelineCursorPage,
  handleReadFbTimelineTemplate,
  resolveFbFriendlyKind,
} from '../plugins/post-exporter/browser/_fb-graphql.js';
import { compactCapturedText, pruneJsonValue } from '../plugins/post-exporter/browser/_filters.js';
import {
  FB_DROP_KEYS,
  FB_MEDIA_HINT_HOST_SUFFIXES,
  FB_MEDIA_HINT_KEY,
} from '../plugins/post-exporter/browser/_prune-rules.js';
import {
  extractFbMediaHintFromNode,
  sanitizeFbMediaHintUrl,
} from '../plugins/post-exporter/server/adapters/fb-packet-extractors.js';
import {
  clearEphemeralMediaHintCache,
  lookupEphemeralMediaHint,
  parseFbPayloads,
  rememberEphemeralMediaHint,
} from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import {
  CrawlRiskLedgerStore,
  DEFAULT_DAILY_MAX_PAGES,
  DEFAULT_DAILY_MAX_POSTS,
  DEFAULT_SAFE_PAGES_PER_ROUND,
  EMPTY_200_BREAKER_THRESHOLD,
  EMPTY_200_COOLDOWN_MS,
} from '../plugins/post-exporter/server/crawl-risk-limits.js';
import {
  extractPlatformWithTabWorker,
  resolveFbGraphqlFeedKind,
} from '../plugins/post-exporter/server/tab-worker-platform-extract.js';
import { runTabWorkerSessionLoop } from '../plugins/post-exporter/server/tab-worker-session-loop.js';

function createTempSqlite(): {
  readonly db: PluginSqliteDatabase;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-m2-fb-risk-'));
  const raw = new DatabaseSync(path.join(dir, 'risk.sqlite'));
  raw.exec('PRAGMA journal_mode = WAL;');
  return {
    db: raw as unknown as PluginSqliteDatabase,
    cleanup: () => {
      try {
        raw.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeMockWorkerHandle(
  profileId: string,
  callImpl: (method: string, params?: unknown) => Promise<unknown>,
): PluginTabWorkerHandle {
  return {
    profileId,
    tabId: 101,
    windowId: 1,
    url: 'https://www.facebook.com/targetpage',
    title: 'Target Page',
    workerKey: 'post-exporter--interceptor',
    workerVersion: '1.0.0',
    reused: true,
    created: false,
    close: async () => true,
    call: async <T = unknown>(method: string, params?: unknown) =>
      (await callImpl(method, params)) as T,
  };
}

function buildFbStoryPacketRaw(idx: number, cursor: string | null, hasNextPage: boolean): string {
  const postId = `99000000000${idx}`;
  return JSON.stringify({
    data: {
      node: {
        timeline_list_feed_units: {
          edges: [
            {
              node: {
                __typename: 'Story',
                post_id: postId,
                id: `Uzpf_${postId}`,
                creation_time: 1_760_000_000 - idx * 60,
                wwwURL: `https://www.facebook.com/targetpage/posts/${postId}`,
                comet_sections: {
                  content: {
                    story: {
                      message: { text: `Post body #${idx}` },
                      attachments: [
                        {
                          styles: {
                            attachment: {
                              media: {
                                __typename: 'Video',
                                playable_url_quality_hd: `https://video.xx.fbcdn.net/v/video_${idx}.mp4`,
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          ],
          page_info: {
            has_next_page: hasNextPage,
            end_cursor: cursor,
          },
        },
      },
    },
  });
}

afterEach(() => {
  clearEphemeralMediaHintCache();
  vi.restoreAllMocks();
});

describe('FB _prune-rules & _filters compact __wb_media_hint_url extraction', () => {
  it('extracts priority media hint URL, drops heavy manifest/progressive blobs, and enforces allowlist & length', () => {
    expect(FB_DROP_KEYS.has('dash_manifests')).toBe(true);
    expect(FB_DROP_KEYS.has('progressive_urls')).toBe(true);
    expect(FB_DROP_KEYS.has('videoDeliveryResponseFragment')).toBe(true);
    expect(FB_MEDIA_HINT_HOST_SUFFIXES).toEqual(['fbcdn.net', 'facebook.com', 'fbsbx.com']);

    const hdUrl = 'https://video-sin6-1.xx.fbcdn.net/v/t42/hd.mp4?efg=1';
    const sdUrl = 'https://video-sin6-1.xx.fbcdn.net/v/t42/sd.mp4';
    const prunedPriority = pruneJsonValue('facebook', {
      __typename: 'Video',
      browser_native_hd_url: hdUrl,
      browser_native_sd_url: sdUrl,
      playable_url_quality_hd: 'https://video.xx.fbcdn.net/playable_hd.mp4',
      playable_url: 'https://video.xx.fbcdn.net/playable.mp4',
      progressive_urls: [{ progressive_url: 'https://video.xx.fbcdn.net/prog.mp4' }],
      dash_manifests: [{ manifest_xml: '<MPD>huge manifest</MPD>' }],
      videoDeliveryResponseFragment: { huge: 'blob' },
    }) as Record<string, unknown>;

    expect(prunedPriority[FB_MEDIA_HINT_KEY]).toBe(hdUrl);
    expect(prunedPriority['dash_manifests']).toBeUndefined();
    expect(prunedPriority['progressive_urls']).toBeUndefined();
    expect(prunedPriority['videoDeliveryResponseFragment']).toBeUndefined();

    // Fallback ordering: playable_url_quality_hd > playable_url > progressive_urls[0].progressive_url
    const prunedFallback = pruneJsonValue('facebook', {
      playable_url_quality_hd: 'https://video.facebook.com/hd_q.mp4',
      playable_url: 'https://video.fbsbx.com/playable.mp4',
      progressive_urls: [{ progressive_url: 'https://video.fbcdn.net/prog.mp4' }],
    }) as Record<string, unknown>;
    expect(prunedFallback[FB_MEDIA_HINT_KEY]).toBe('https://video.facebook.com/hd_q.mp4');

    const prunedProgressiveOnly = pruneJsonValue('facebook', {
      progressive_urls: [{ progressive_url: 'https://video.fbsbx.com/prog_only.mp4' }],
    }) as Record<string, unknown>;
    expect(prunedProgressiveOnly[FB_MEDIA_HINT_KEY]).toBe('https://video.fbsbx.com/prog_only.mp4');

    // Disallowed hosts, non-https schemes, and >2048 URLs are rejected
    const overlongUrl = `https://video.fbcdn.net/${'a'.repeat(2040)}.mp4`;
    const rejected = pruneJsonValue('facebook', {
      browser_native_hd_url: 'http://video.fbcdn.net/insecure.mp4',
      browser_native_sd_url: 'https://evil.example.com/payload.mp4',
      playable_url_quality_hd: overlongUrl,
      playable_url: 'https://127.0.0.1/local.mp4',
    }) as Record<string, unknown>;
    expect(rejected[FB_MEDIA_HINT_KEY]).toBeUndefined();

    // compactCapturedText preserves __wb_media_hint_url inside serialized NDJSON packet
    const rawPacket = JSON.stringify({
      data: {
        story: {
          post_id: '12345',
          creation_time: 1_760_000_000,
          wwwURL: 'https://www.facebook.com/p/posts/12345',
          media: {
            browser_native_sd_url: 'https://scontent.fbcdn.net/v/clip.mp4',
            dash_manifests: [{ xml: '<MPD/>' }],
          },
        },
      },
    });
    const compacted = compactCapturedText('facebook', rawPacket);
    expect(compacted).toContain(FB_MEDIA_HINT_KEY);
    expect(compacted).toContain('https://scontent.fbcdn.net/v/clip.mp4');
    expect(compacted).not.toContain('dash_manifests');
  });
});

describe('FB packet extractors, parser & UnifiedPostRecordSchema isolation', () => {
  it('enforces SSRF rejection on __wb_media_hint_url, keeps bounded ephemeral cache, and does not alter UnifiedPostRecordSchema', () => {
    expect(sanitizeFbMediaHintUrl('https://video.xx.fbcdn.net/v/ok.mp4')).toBe(
      'https://video.xx.fbcdn.net/v/ok.mp4',
    );
    expect(sanitizeFbMediaHintUrl('http://video.xx.fbcdn.net/v/no.mp4')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://localhost/video.mp4')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://127.0.0.1/video.mp4')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://10.0.0.1/video.mp4')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://192.168.1.50/video.mp4')).toBeNull();
    expect(sanitizeFbMediaHintUrl('https://fbcdn.net.evil.com/video.mp4')).toBeNull();
    expect(
      extractFbMediaHintFromNode({
        __wb_media_hint_url: 'https://127.0.0.1/ssrf.mp4',
        playable_url: 'https://video.xx.fbcdn.net/v/safe_fallback.mp4',
      }),
    ).toBe('https://video.xx.fbcdn.net/v/safe_fallback.mp4');

    // Ephemeral TTL cache lookup & expiry (10m TTL)
    const t0 = 1_760_000_000_000;
    rememberEphemeralMediaHint(
      'https://www.facebook.com/page/posts/1001/',
      'https://video.xx.fbcdn.net/v/hint_1001.mp4',
      t0,
    );
    expect(lookupEphemeralMediaHint('https://www.facebook.com/page/posts/1001', t0 + 10_000)).toBe(
      'https://video.xx.fbcdn.net/v/hint_1001.mp4',
    );
    expect(
      lookupEphemeralMediaHint('https://www.facebook.com/page/posts/1001', t0 + 31 * 60_000),
    ).toBeNull();

    // Packet parser populates ephemeralMediaHintUrl while UnifiedPostRecordSchema stays unchanged
    const parsedPosts = parseFbPayloads(
      [JSON.parse(buildFbStoryPacketRaw(77, 'c77', true))],
      'https://www.facebook.com/targetpage',
      'profile',
    );
    expect(parsedPosts.length).toBeGreaterThanOrEqual(1);
    const first = parsedPosts[0];
    expect(first?.ephemeralMediaHintUrl).toBe('https://video.xx.fbcdn.net/v/video_77.mp4');

    const schemaKeys = new Set<string>(UnifiedPostRecordSchema.keyof().options);
    expect(schemaKeys.has('ephemeralMediaHintUrl')).toBe(false);
    expect(schemaKeys.has('mediaHintUrl')).toBe(false);
    expect(schemaKeys.has('__wb_media_hint_url')).toBe(false);
  });
});

describe('FB GraphQL multi-feed templates, interceptor RPC, and pagination/DOM fallback', () => {
  it('matches timeline/reels/group templates, extracts cursors, and preserves timeline backward compatibility', async () => {
    expect(resolveFbFriendlyKind('ProfileCometTimelineFeedRefetchQuery')).toBe('timeline');
    expect(resolveFbFriendlyKind('ProfileCometAppCollectionReelsRendererPaginationQuery')).toBe(
      'reels',
    );
    expect(resolveFbFriendlyKind('GroupsCometFeedRegularStoriesPaginationQuery')).toBe('group');
    expect(resolveFbFriendlyKind('UnrelatedQuery')).toBeNull();

    const makeBody = (friendly: string, docId: string, vars: Record<string, unknown>) =>
      new URLSearchParams({
        fb_api_req_friendly_name: friendly,
        doc_id: docId,
        variables: JSON.stringify(vars),
      }).toString();

    const tlTpl = captureFbTimelineTemplateFromBody(
      'https://www.facebook.com/api/graphql/',
      makeBody('ProfileCometTimelineFeedRefetchQuery', '1111', { id: 'p_1', count: 5 }),
    );
    expect(tlTpl?.kind).toBe('timeline');
    expect(tlTpl?.docId).toBe('1111');

    const reelsTpl = captureFbTimelineTemplateFromBody(
      'https://www.facebook.com/api/graphql/',
      makeBody('ProfileCometAppCollectionReelsRendererPaginationQuery', '2222', {
        id: 'reels_col_1',
        count: 10,
      }),
    );
    expect(reelsTpl?.kind).toBe('reels');

    const groupTpl = captureFbTimelineTemplateFromBody(
      'https://www.facebook.com/api/graphql/',
      makeBody('GroupsCometFeedRegularStoriesPaginationQuery', '3333', {
        groupID: 'grp_99',
        count: 3,
      }),
    );
    expect(groupTpl?.kind).toBe('group');
    expect(groupTpl?.pageId).toBe('grp_99');

    // NDJSON cursor extraction ignores comment noise and finds feed page_info
    const ndjson = [
      'for (;;);',
      JSON.stringify({
        label: 'feedback_comments_section',
        data: { page_info: { has_next_page: true, end_cursor: 'comment_cursor_noise' } },
      }),
      JSON.stringify({
        label: 'timeline_list_feed_units',
        data: {
          page_info: { has_next_page: true, end_cursor: 'feed_cursor_abc' },
        },
      }),
    ].join('\n');
    expect(extractFbPageInfoFromRawNdjson(ndjson)).toEqual({
      hasNextPage: true,
      endCursor: 'feed_cursor_abc',
    });

    // Backward-compatible handleReadFbTimelineTemplate / handleFetchFbTimelineCursorPage in happy-dom
    const win = new Window({ url: 'https://www.facebook.com/somepage' });
    const g = globalThis as unknown as {
      window?: unknown;
      document?: unknown;
      fetch?: unknown;
      XMLHttpRequest?: unknown;
    };
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevFetch = g.fetch;
    const prevXhr = g.XMLHttpRequest;
    try {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        status: 200,
        url: 'https://www.facebook.com/api/graphql/',
        text: async () => 'for (;;);\n{"other":1}\n{"other":2}',
      }));
      (win as unknown as Record<string, unknown>)['fetch'] = fetchSpy;
      (win as unknown as Record<string, unknown>)['require'] = (name: string) => {
        if (name === 'getAsyncParams') return () => ({ __user: '100' });
        if (name === 'LSD') return { token: 'lsd_tok' };
        if (name === 'CurrentUser') return { getID: () => '100' };
        return {};
      };
      g.window = win;
      g.document = win.document;
      g.fetch = fetchSpy;
      g.XMLHttpRequest = (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest;

      expect(handleReadFbTimelineTemplate(tlTpl)).toEqual({
        ready: true,
        docId: '1111',
        pageId: 'p_1',
      });

      const emptyPageRes = await handleFetchFbTimelineCursorPage({
        template: tlTpl,
        rawParams: { cursor: 'cur_0', count: 5 },
      });
      expect(emptyPageRes.ok).toBe(true);
      expect(emptyPageRes.empty200).toBe(true);
      expect(emptyPageRes.packets).toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Register & exercise interceptor worker RPC (both readFbGraphqlTemplate & readFbTimelineTemplate)
      await import('../plugins/post-exporter/browser/interceptor.js');
      const workersMap = (
        win as unknown as {
          __WB_WORKERS__?: Record<
            string,
            { call: (method: string, params?: unknown) => Promise<unknown> }
          >;
        }
      ).__WB_WORKERS__;
      const worker = workersMap?.['post-exporter--interceptor'];
      expect(worker).toBeDefined();
      await worker?.call('installInterceptor', { platform: 'facebook' });
      // Seed templates through hooked fetch
      const storyRaw = buildFbStoryPacketRaw(1, 'cur_seed', true);
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: 'https://www.facebook.com/api/graphql/',
        text: async () => storyRaw,
        clone: () => ({ text: async () => storyRaw }),
      } as unknown as Awaited<ReturnType<typeof fetchSpy>>);
      await (
        win as unknown as {
          fetch: (url: string, init: Record<string, unknown>) => Promise<unknown>;
        }
      ).fetch('https://www.facebook.com/api/graphql/', {
        method: 'POST',
        body: makeBody('GroupsCometFeedRegularStoriesPaginationQuery', '3333', {
          groupID: 'grp_1',
          count: 3,
        }),
      });
      const groupStatus = (await worker?.call('readFbGraphqlTemplate', { kind: 'group' })) as {
        ready: boolean;
        docId?: string;
        pageId?: string;
      };
      expect(groupStatus.ready).toBe(true);
      expect(groupStatus.docId).toBe('3333');
      expect(groupStatus.pageId).toBe('grp_1');
    } finally {
      g.window = prevWin;
      g.document = prevDoc;
      g.fetch = prevFetch;
      g.XMLHttpRequest = prevXhr;
      await win.close();
    }
  });

  it('caps GraphQL pagination at 25 pages/round by default, handles 2x empty200 break, falls back to DOM, and requeues disallowed carriers', async () => {
    expect(resolveFbGraphqlFeedKind('facebook', 'profile', 'https://www.facebook.com/p/')).toBe(
      'timeline',
    );
    expect(
      resolveFbGraphqlFeedKind('facebook', 'profile', 'https://www.facebook.com/p/reels'),
    ).toBe('reels');
    expect(
      resolveFbGraphqlFeedKind('facebook', 'group', 'https://www.facebook.com/groups/12345'),
    ).toBe('group');

    // 1. Default 25-page cap -> scroll_cap + onCheckpoint
    let pageCounter = 0;
    const checkpoints: number[] = [];
    const capHandle = makeMockWorkerHandle('prof-cap', async (method) => {
      if (method === 'readSsrAndGate') {
        return {
          url: 'https://www.facebook.com/targetpage',
          title: 'Target',
          gate: { status: 'OK' },
          scripts: [],
        };
      }
      if (method === 'scrollAndDrainStep') {
        return {
          scroll: { scrollY: 400, scrollHeight: 2000, viewportHeight: 800, inFlightRequests: 0 },
          ssrAndGate: {
            url: 'https://www.facebook.com/targetpage',
            title: 'Target',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained: { packets: [], nextCursor: 0 },
        };
      }
      if (method === 'readFbTimelineTemplate') {
        return { ready: true, docId: '1111', pageId: 'targetpage' };
      }
      if (method === 'fetchFbTimelineCursorPage') {
        pageCounter += 1;
        return {
          ok: true,
          packets: [
            {
              seq: pageCounter,
              url: 'https://www.facebook.com/api/graphql/',
              status: 200,
              rawText: buildFbStoryPacketRaw(pageCounter, `cur_${pageCounter}`, true),
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: `cur_${pageCounter}` },
        };
      }
      return { packets: [], nextCursor: 0 };
    });

    const capRes = await extractPlatformWithTabWorker({
      platform: 'facebook',
      mode: 'profile',
      targetUrl: 'https://www.facebook.com/targetpage',
      dateFromMs: null,
      dateToMs: null,
      maxCount: 100,
      handle: capHandle,
      signal: new AbortController().signal,
      timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      onCheckpoint: (snap) => {
        checkpoints.push(snap.round);
      },
    });
    expect(pageCounter).toBe(DEFAULT_SAFE_PAGES_PER_ROUND);
    expect(capRes.posts.length).toBe(25);
    expect(capRes.stopReason).toBe('scroll_cap');
    expect(checkpoints.length).toBeGreaterThanOrEqual(25);

    // 2. GraphQL failure falls back seamlessly to DOM scroll without losing accepted posts
    let domScrollCount = 0;
    const fallbackHandle = makeMockWorkerHandle('prof-fb', async (method) => {
      if (method === 'readSsrAndGate') {
        return {
          url: 'https://www.facebook.com/targetpage',
          title: 'Target',
          gate: { status: 'OK' },
          scripts: [],
        };
      }
      if (method === 'readFbTimelineTemplate') {
        return { ready: true, docId: '1111', pageId: 'targetpage' };
      }
      if (method === 'fetchFbTimelineCursorPage') {
        return { ok: false, error: 'FB_GRAPHQL_HTTP_500', packets: [], pageInfo: null };
      }
      if (method === 'scrollAndDrainStep') {
        domScrollCount += 1;
        const pkt =
          domScrollCount === 1
            ? [
                {
                  seq: 1,
                  url: 'https://www.facebook.com/api/graphql/',
                  status: 200,
                  rawText: buildFbStoryPacketRaw(500, null, false),
                },
              ]
            : [];
        return {
          scroll: {
            scrollY: domScrollCount * 900,
            scrollHeight: 1800,
            viewportHeight: 800,
            inFlightRequests: 0,
          },
          ssrAndGate: {
            url: 'https://www.facebook.com/targetpage',
            title: 'Target',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained: { packets: pkt, nextCursor: domScrollCount },
        };
      }
      return { packets: [], nextCursor: 0 };
    });

    const fbRes = await extractPlatformWithTabWorker({
      platform: 'facebook',
      mode: 'profile',
      targetUrl: 'https://www.facebook.com/targetpage',
      dateFromMs: null,
      dateToMs: null,
      maxCount: 10,
      maxRounds: 4,
      handle: fallbackHandle,
      signal: new AbortController().signal,
      timing: { initialSettleMs: 0, scrollWaitMs: 0 },
    });
    expect(domScrollCount).toBeGreaterThanOrEqual(2);
    expect(fbRes.posts.map((p) => p.postId)).toContain('99000000000500');

    // 3. 2x consecutive empty200 stops GraphQL pagination and triggers warning + onPageOutcome
    let emptyOutcomes = 0;
    const empty200Handle = makeMockWorkerHandle('prof-empty', async (method) => {
      if (method === 'readSsrAndGate') {
        return {
          url: 'https://www.facebook.com/targetpage',
          title: 'Target',
          gate: { status: 'OK' },
          scripts: [],
        };
      }
      if (method === 'readFbTimelineTemplate') {
        return { ready: true, docId: '1111' };
      }
      if (method === 'fetchFbTimelineCursorPage') {
        // Return a valid non-post packet + null cursor with 0 extracted posts to accumulate empty_200,
        // or empty packets on round 0 then empty on next try -> check onPageOutcome
        return {
          ok: true,
          packets: [],
          pageInfo: { hasNextPage: false, endCursor: null },
          empty200: true,
        };
      }
      if (method === 'scrollAndDrainStep') {
        return {
          scroll: { scrollY: 800, scrollHeight: 800, viewportHeight: 800, inFlightRequests: 0 },
          ssrAndGate: {
            url: 'https://www.facebook.com/targetpage',
            title: 'Target',
            gate: { status: 'OK' },
            scripts: [],
          },
          drained: { packets: [], nextCursor: 0 },
        };
      }
      return { packets: [], nextCursor: 0 };
    });

    const emptyRes = await extractPlatformWithTabWorker({
      platform: 'facebook',
      mode: 'profile',
      targetUrl: 'https://www.facebook.com/targetpage',
      dateFromMs: null,
      dateToMs: null,
      maxCount: 10,
      maxRounds: 2,
      handle: empty200Handle,
      signal: new AbortController().signal,
      timing: { initialSettleMs: 0, scrollWaitMs: 0 },
      onPageOutcome: (o) => {
        if (o.isEmpty200) emptyOutcomes += 1;
      },
    });
    expect(emptyOutcomes).toBe(2);
    expect(emptyRes.warnings.some((w) => w.includes('连续 2 次空响应 200'))).toBe(true);
    expect(emptyRes.posts).toHaveLength(0);

    // 4. runTabWorkerSessionLoop requeues when canClaimOnProfile returns disallowed
    const queue = [{ id: 'target-1', platform: 'facebook' as const, url: 'https://fb.com/a' }];
    const requeued: string[] = [];
    const failed: string[] = [];
    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => makeMockWorkerHandle(opts.profileId, async () => ({})),
      call: async <T = unknown>() => ({}) as T,
    };
    const sessionHost: PluginHostSdk = {
      pluginId: 'post-exporter',
      pluginVersion: '1.0.0',
      dataDir: tmpdir(),
      signal: new AbortController().signal,
      storage: {
        openSqlite: () =>
          ({}) as PluginHostSdk['storage'] extends { openSqlite(): infer R } ? R : never,
      },
      profiles: { list: async () => [] },
      workboard: {} as PluginHostSdk['workboard'],
      browser: {
        withSession: async () => {
          throw new Error('NOT_USED');
        },
      },
      googleSheets: {} as PluginHostSdk['googleSheets'],
      imageHost: {} as PluginHostSdk['imageHost'],
      capabilities: { register: () => {}, invoke: async () => null, list: () => [] },
      http: { registerRoute: () => {} },
      events: { emit: () => {} },
      execution: { setParticipant: () => {} },
      log: () => {},
      workers,
    };
    await runTabWorkerSessionLoop({
      host: sessionHost,
      profileId: 'p-cool',
      jobSignal: new AbortController().signal,
      isStopped: () => false,
      claimNext: () => queue.shift(),
      requeueItem: (item) => {
        requeued.push(item.id);
      },
      canClaimOnProfile: () => ({ allowed: false, reason: 'EMPTY_200_COOLDOWN' }),
      getTargetSpec: (item) => ({
        platform: item.platform,
        mode: 'profile',
        targetUrl: item.url,
      }),
      getTimeoutMs: () => 5_000,
      onItemStart: () => {},
      runItem: async () => {},
      onItemFailed: (item, reason) => {
        failed.push(`${item.id}:${reason}`);
      },
      onItemAbortedByJob: () => {},
      onItemFinally: () => {},
    });
    expect(requeued).toEqual(['target-1']);
    expect(failed).toEqual([]);

    // 5. runTabWorkerSessionLoop sleeps for soft cooldown (cooldownMs > 0) and resumes without exiting
    const resumeQueue = [
      { id: 'target-resume', platform: 'facebook' as const, url: 'https://fb.com/r' },
    ];
    const resumeRequeued: string[] = [];
    const resumedRan: string[] = [];
    let claimChecks = 0;
    await runTabWorkerSessionLoop({
      host: sessionHost,
      profileId: 'p-soft-cool',
      jobSignal: new AbortController().signal,
      isStopped: () => false,
      claimNext: () => resumeQueue.shift(),
      requeueItem: (item) => {
        resumeRequeued.push(item.id);
        resumeQueue.push(item);
      },
      canClaimOnProfile: () => {
        claimChecks += 1;
        if (claimChecks === 1) {
          return { allowed: false, reason: 'EMPTY_200_COOLDOWN', cooldownMs: 40 };
        }
        return { allowed: true };
      },
      getTargetSpec: (item) => ({
        platform: item.platform,
        mode: 'profile',
        targetUrl: item.url,
      }),
      getTimeoutMs: () => 5_000,
      onItemStart: () => {},
      runItem: async (item) => {
        resumedRan.push(item.id);
      },
      onItemFailed: () => {},
      onItemAbortedByJob: () => {},
      onItemFinally: () => {},
    });
    expect(resumeRequeued).toEqual(['target-resume']);
    expect(resumedRan).toEqual(['target-resume']);
    expect(claimChecks).toBe(2);
  });
});

describe('CrawlRiskLedgerStore daily caps & 2x empty_200 cooldown circuit breaker', () => {
  it('enforces 120 pages/24h, 3000 posts/24h, carrier filtering, and 2x empty_200 180s cooldown reset', () => {
    const { db, cleanup } = createTempSqlite();
    try {
      const store = new CrawlRiskLedgerStore(db);
      expect(store.getLimits()).toEqual({
        dailyMaxPages: DEFAULT_DAILY_MAX_PAGES,
        dailyMaxPosts: DEFAULT_DAILY_MAX_POSTS,
        empty200Threshold: EMPTY_200_BREAKER_THRESHOLD,
        empty200CooldownMs: EMPTY_200_COOLDOWN_MS,
        safePagesPerRound: DEFAULT_SAFE_PAGES_PER_ROUND,
        timeZone: 'Asia/Shanghai',
      });

      const now = 1_760_000_000_000;
      // 1. 2x consecutive empty_200 triggers cooldown_until_ms = now + 180_000
      store.recordPageResult({
        profileId: 'carrier-a',
        platform: 'facebook',
        pagesDelta: 1,
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: now,
      });
      expect(store.canUseCarrier('carrier-a', 'facebook', now + 1).allowed).toBe(true);
      store.recordPageResult({
        profileId: 'carrier-a',
        platform: 'facebook',
        pagesDelta: 1,
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: now + 100,
      });
      const coolCheck = store.canUseCarrier('carrier-a', 'facebook', now + 1_000);
      expect(coolCheck.allowed).toBe(false);
      expect(coolCheck.reason).toBe('EMPTY_200_COOLDOWN');
      expect(coolCheck.cooldownRemainingMs).toBe(100 + 180_000 - 1_000);
      expect(coolCheck.entry?.cooldownUntilMs).toBe(now + 100 + 180_000);
      expect(store.canUseCarrier('carrier-a', 'facebook', now + 100 + 180_001).allowed).toBe(true);

      // 2. >= 1 captured post resets consecutive_empty_200 to 0
      store.recordPageResult({
        profileId: 'carrier-b',
        platform: 'facebook',
        pagesDelta: 1,
        postsCapturedDelta: 0,
        isEmpty200: true,
        nowMs: now,
      });
      store.recordPageResult({
        profileId: 'carrier-b',
        platform: 'facebook',
        pagesDelta: 1,
        postsCapturedDelta: 3,
        isEmpty200: false,
        nowMs: now + 50,
      });
      expect(store.getEntry('carrier-b', 'facebook', now + 60)?.consecutiveEmpty200).toBe(0);

      // 3. Daily 120 pages & 3000 posts caps + filterEligibleCarriers
      store.recordPageResult({
        profileId: 'carrier-pagecap',
        platform: 'facebook',
        pagesDelta: 120,
        postsCapturedDelta: 50,
        isEmpty200: false,
        nowMs: now,
      });
      expect(store.canUseCarrier('carrier-pagecap', 'facebook', now + 1)).toEqual(
        expect.objectContaining({ allowed: false, reason: 'DAILY_PAGES_LIMIT' }),
      );

      store.recordPageResult({
        profileId: 'carrier-postcap',
        platform: 'facebook',
        pagesDelta: 10,
        postsCapturedDelta: 3000,
        isEmpty200: false,
        nowMs: now,
      });
      expect(store.canUseCarrier('carrier-postcap', 'facebook', now + 1)).toEqual(
        expect.objectContaining({ allowed: false, reason: 'DAILY_POSTS_LIMIT' }),
      );

      const filtered = store.filterEligibleCarriers(
        ['carrier-a', 'carrier-b', 'carrier-pagecap', 'carrier-postcap'],
        'facebook',
        now + 1_000,
      );
      expect(filtered.eligible).toEqual(['carrier-b']);
      expect(filtered.skipped).toHaveLength(3);
    } finally {
      cleanup();
    }
  });
});
