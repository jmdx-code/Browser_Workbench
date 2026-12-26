import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformPostAdapter } from '../plugins/post-exporter/server/adapters/adapter.js';
import { CrawlRiskLedgerStore } from '../plugins/post-exporter/server/crawl-risk-limits.js';
import postExporterPlugin from '../plugins/post-exporter/server/index.js';
import { PostExporterJobRunner } from '../plugins/post-exporter/server/job-runner.js';
import { PostLibraryStore } from '../plugins/post-exporter/server/library-store.js';
import { runDynamicPlatformCarrierPool } from '../plugins/post-exporter/server/platform-carrier-pool.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { TableAutomationRunner } from '../plugins/post-exporter/server/table-automation-runner.js';
import {
  DirectoryBatchJobRequestSchema,
  ExportEnrichOptionsSchema,
  PostBackfillJobRequestSchema,
  type ExportJobStatus,
} from '../plugins/post-exporter/server/types.js';
import { LibraryColumnMappingSchema } from '../plugins/post-exporter/server/library-types.js';
import { buildPlatformRoutingPlan } from '../plugins/post-exporter/server/worker-routing.js';
import type { PostPlatform } from '../src/shared/plugin-sdk.js';
import {
  createHotjoinHostHarness,
  createTempSqlite,
  makeFakePost,
  makeSeedJob,
  waitUntil,
} from './helpers/post-exporter-hotjoin-harness.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    fn?.();
  }
});

describe('Track B: post-exporter carrier hot-join & clear-completed API', () => {
  it('1. same-platform hot-join: P2 joins mid-run, shares remaining FB targets with strict per-profile serial execution and 0 duplicates', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const store = new PostExporterStore(tmp.db);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 3,
      initialProfiles: [
        { id: 'p1', platforms: ['facebook'] },
        { id: 'p2', platforms: [] },
      ],
    });

    let releaseFirstP1Target: (() => void) | null = null;
    let firstP1Started = false;
    let p2StartedMidRun = false;
    const activeByProfile = new Map<string, number>();
    const peakActiveByProfile = new Map<string, number>();
    const claimedTargets: Array<{ profileId: string; targetUrl: string }> = [];

    const fakeFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ targetUrl, session }) => {
        const pid = session.profileId;
        const cur = (activeByProfile.get(pid) ?? 0) + 1;
        activeByProfile.set(pid, cur);
        peakActiveByProfile.set(pid, Math.max(peakActiveByProfile.get(pid) ?? 0, cur));
        claimedTargets.push({ profileId: pid, targetUrl });

        try {
          if (pid === 'p1' && !firstP1Started) {
            firstP1Started = true;
            await new Promise<void>((resolve) => {
              releaseFirstP1Target = resolve;
            });
          } else if (pid === 'p2') {
            p2StartedMidRun = true;
            await new Promise((r) => setTimeout(r, 25));
          }
          return {
            status: 'OK',
            posts: [
              makeFakePost({
                postId: `fb_${targetUrl.slice(-1)}`,
                postUrl: `${targetUrl}/posts/1`,
                sourceUrl: targetUrl,
              }),
            ],
            warnings: [],
          };
        } finally {
          activeByProfile.set(pid, (activeByProfile.get(pid) ?? 1) - 1);
        }
      },
    };

    const runner = new PostExporterJobRunner(
      harness.host,
      store,
      { facebook: fakeFb },
      { interTargetDelayMs: 0 },
    );
    const started = await runner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: [
        'https://www.facebook.com/page_1',
        'https://www.facebook.com/page_2',
        'https://www.facebook.com/page_3',
      ],
      maxCount: 5,
      profileIds: [],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });

    await waitUntil(() => firstP1Started, 3_000);
    // Enable FB on p2 while p1 is still held inside target 1
    harness.setProfilePlatforms('p2', ['facebook']);
    await waitUntil(() => p2StartedMidRun, 6_000);
    releaseFirstP1Target?.();

    await waitUntil(() => {
      const latest = store.getJob(started.job.id);
      return latest?.status === 'completed' || latest?.status === 'failed';
    }, 8_000);

    const finished = store.getJob(started.job.id);
    expect(finished?.status).toBe('completed');
    expect(finished?.completedTargets).toBe(3);
    expect(finished?.extractedPosts).toBe(3);
    expect(peakActiveByProfile.get('p1')).toBe(1);
    expect(peakActiveByProfile.get('p2')).toBe(1);
    expect(claimedTargets).toHaveLength(3);
    expect(new Set(claimedTargets.map((c) => c.targetUrl)).size).toBe(3);
    expect(claimedTargets.some((c) => c.profileId === 'p1')).toBe(true);
    expect(claimedTargets.some((c) => c.profileId === 'p2')).toBe(true);
  });

  it('2. cross-platform delayed join: deferred IG item stays pending without corrupting post-backfill counters until P3 enables IG mid-run', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const store = new PostExporterStore(tmp.db);
    const batchUpdates: Array<{
      sheetName: string;
      updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>;
    }> = [];

    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 3,
      initialProfiles: [
        { id: 'p1', platforms: ['facebook'] },
        { id: 'p3', platforms: [] },
      ],
      sheetsData: {
        贴文回填表: [
          ['贴文ID', '平台', '贴文点赞量'],
          ['#fb_row_2', 'FB', ''],
          ['#DgetCLLH-Po', 'IG', ''],
        ],
      },
      onBatchUpdate: (_sid, sheetName, updates) => {
        batchUpdates.push({ sheetName, updates });
      },
    });

    let fbStarted = false;
    let releaseFb: (() => void) | null = null;
    let igStartedWhileRunning = false;
    const crawledByPlatform: Array<{ platform: PostPlatform; profileId: string }> = [];

    const fakeFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ targetUrl, session }) => {
        fbStarted = true;
        crawledByPlatform.push({ platform: 'facebook', profileId: session.profileId });
        await new Promise<void>((resolve) => {
          releaseFb = resolve;
        });
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              platform: 'facebook',
              postId: 'fb_row_2',
              postUrl: targetUrl,
              likesCount: 321,
            }),
          ],
          warnings: [],
        };
      },
    };
    const fakeIg: PlatformPostAdapter = {
      platform: 'instagram',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile'],
      extract: async ({ targetUrl, session }) => {
        igStartedWhileRunning = true;
        crawledByPlatform.push({ platform: 'instagram', profileId: session.profileId });
        return {
          status: 'OK',
          posts: [
            makeFakePost({
              platform: 'instagram',
              postId: 'DgetCLLH-Po',
              postUrl: targetUrl,
              likesCount: 654,
            }),
          ],
          warnings: [],
        };
      },
    };

    const jobRunner = new PostExporterJobRunner(
      harness.host,
      store,
      { facebook: fakeFb, instagram: fakeIg },
      { interTargetDelayMs: 0 },
    );
    const tableRunner = new TableAutomationRunner(harness.host, store, jobRunner, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
    });

    const started = await tableRunner.createAndStartPostBackfillJob(
      PostBackfillJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-bkf',
        sheetName: '贴文回填表',
        postIdHeader: '贴文ID',
        platformHeader: '平台',
        defaultPlatform: 'facebook',
        overwriteExisting: false,
        allowRehostImages: false,
        targetLang: 'zh-CN',
        bindings: [{ fieldKey: 'likesCount', targetHeader: '贴文点赞量' }],
        profileIds: [],
      }),
    );

    await waitUntil(() => fbStarted, 3_000);

    // Deferred IG item MUST NOT be marked failed or counted in completedTargets/failedTargets at startup!
    const midJob = store.getJob(started.job.id);
    const midItems = store.listJobItems(started.job.id);
    const igMidItem = midItems.find((it) => it.targetUrl.includes('instagram.com'));
    expect(midJob?.status).toBe('running');
    expect(midJob?.completedTargets).toBe(0);
    expect(midJob?.failedTargets ?? 0).toBe(0);
    expect(igMidItem?.status).toBe('pending');

    // Enable IG on P3 mid-run
    harness.setProfilePlatforms('p3', ['instagram']);
    await waitUntil(() => igStartedWhileRunning, 6_000);
    releaseFb?.();

    await waitUntil(() => {
      const latest = store.getJob(started.job.id);
      return latest?.status === 'completed' || latest?.status === 'failed';
    }, 8_000);

    const done = store.getJob(started.job.id);
    expect(done?.status).toBe('completed');
    expect(done?.completedTargets).toBe(2);
    expect(done?.failedTargets ?? 0).toBe(0);
    expect(crawledByPlatform).toEqual([
      { platform: 'facebook', profileId: 'p1' },
      { platform: 'instagram', profileId: 'p3' },
    ]);
    const allUpdates = batchUpdates.flatMap((b) => b.updates);
    expect(allUpdates).toContainEqual({ rowNumber: 2, colIndex: 2, value: '321' });
    expect(allUpdates).toContainEqual({ rowNumber: 3, colIndex: 2, value: '654' });
  });

  it('3. already-active worker platform enablement mid-run: updateWorkerPlatforms wakes worker and processes deferred platform items', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 2,
      initialProfiles: [{ id: 'p1', platforms: ['facebook'] }],
    });

    interface PoolItem {
      readonly itemId: string;
      readonly platform: PostPlatform;
    }
    const items: PoolItem[] = [
      { itemId: 'fb_1', platform: 'facebook' },
      { itemId: 'ig_1', platform: 'instagram' },
    ];
    const readyMap = new Map<PostPlatform, readonly string[]>([
      ['facebook', ['p1']],
      ['instagram', []],
    ]);

    const routing = buildPlatformRoutingPlan(items, [], ['p1'], [], readyMap, {
      allowDeferredPlatformCarriers: true,
    });
    expect(routing.dispatchable.map((i) => i.itemId)).toEqual(['fb_1']);
    expect(routing.blocked).toHaveLength(0);
    expect(routing.getPlatformsWithPendingWork()).toEqual(['facebook', 'instagram']);

    const processed: Array<{ profileId: string; itemId: string }> = [];
    const workerStartCount = new Map<string, number>();
    const jobCtrl = new AbortController();

    await runDynamicPlatformCarrierPool({
      host: harness.host,
      routing,
      requestedProfileIds: [],
      initialWorkerProfiles: routing.neededProfiles,
      jobSignal: jobCtrl.signal,
      pollIntervalMs: 20,
      isStopped: () => false,
      createWorkerPromise: async (profileId) => {
        workerStartCount.set(profileId, (workerStartCount.get(profileId) ?? 0) + 1);
        try {
          while (!jobCtrl.signal.aborted) {
            const next = routing.claimNextForProfile(profileId);
            if (!next) {
              const hasMore = await routing.waitForNextItem(profileId, jobCtrl.signal);
              if (!hasMore) break;
              continue;
            }
            if (next.itemId === 'fb_1') {
              // Hold slightly, then enable IG on the SAME active worker p1
              setTimeout(() => {
                harness.setProfilePlatforms('p1', ['facebook', 'instagram']);
              }, 35);
              await new Promise((r) => setTimeout(r, 90));
            }
            processed.push({ profileId, itemId: next.itemId });
            routing.markItemSettled(next.itemId, profileId);
          }
        } finally {
          routing.markWorkerExited(profileId);
        }
      },
    });

    expect(workerStartCount.get('p1')).toBe(1);
    expect(processed).toEqual([
      { profileId: 'p1', itemId: 'fb_1' },
      { profileId: 'p1', itemId: 'ig_1' },
    ]);
    expect(routing.drainUnservedPendingItems()).toHaveLength(0);
    expect(routing.hasAnyPendingOrInFlightWork()).toBe(false);
  });

  it('4. zero initial carriers across all target platforms fast-fails immediately without hanging', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const store = new PostExporterStore(tmp.db);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 3,
      initialProfiles: [{ id: 'p_offline', online: false, platforms: ['facebook', 'instagram'] }],
      sheetsData: {
        目录: [
          ['平台', '专页名字', '专页链接'],
          ['FB', 'Page 1', 'https://www.facebook.com/p1'],
          ['IG', 'Page 2', 'https://www.instagram.com/p2/'],
        ],
        贴文回填表: [
          ['贴文ID', '平台', '贴文点赞量'],
          ['#101', 'FB', ''],
        ],
      },
    });

    let extractCalls = 0;
    const dummyAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async () => {
        extractCalls += 1;
        return { status: 'OK', posts: [], warnings: [] };
      },
    };

    const runner = new PostExporterJobRunner(harness.host, store, { facebook: dummyAdapter });
    const tableRunner = new TableAutomationRunner(harness.host, store, runner);

    const quick = await runner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: ['https://www.facebook.com/p1'],
      maxCount: 5,
      profileIds: [],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });
    const dir = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-empty',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
        },
      }),
    );
    const bkf = await tableRunner.createAndStartPostBackfillJob(
      PostBackfillJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-empty',
        sheetName: '贴文回填表',
        postIdHeader: '贴文ID',
        platformHeader: '平台',
        defaultPlatform: 'facebook',
        bindings: [{ fieldKey: 'likesCount', targetHeader: '贴文点赞量' }],
        profileIds: [],
      }),
    );

    await waitUntil(() => {
      const q = store.getJob(quick.job.id);
      const d = store.getJob(dir.job.id);
      const b = store.getJob(bkf.job.id);
      return q?.status === 'failed' && d?.status === 'failed' && b?.status === 'failed';
    }, 2_000);

    expect(extractCalls).toBe(0);
    expect(store.getJob(quick.job.id)?.status).toBe('failed');
    expect(store.getJob(dir.job.id)?.status).toBe('failed');
    expect(store.getJob(bkf.job.id)?.status).toBe('failed');
  });

  it('5. concurrency cap (maxConcurrency=2 with 4 online carriers) and cross-job active profile guard are strictly enforced', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 2,
      initialProfiles: [
        { id: 'p1', platforms: ['facebook'] },
        { id: 'p2', platforms: [] },
        { id: 'p3', platforms: [] },
        { id: 'p4', platforms: [] },
      ],
    });

    interface PoolItem {
      readonly itemId: string;
      readonly platform: PostPlatform;
    }
    const items: PoolItem[] = Array.from({ length: 6 }, (_, i) => ({
      itemId: `t_${i + 1}`,
      platform: 'facebook' as const,
    }));
    const routing = buildPlatformRoutingPlan(
      items,
      [],
      ['p1'],
      [],
      new Map([['facebook', ['p1']]]),
      { allowDeferredPlatformCarriers: true },
    );

    // Simulate p4 being busy in another active plugin job
    const busyInOtherJob = new Set<string>(['p4']);
    let currentWorkers = 0;
    let peakWorkers = 0;
    const joinedProfiles: string[] = [];
    const jobCtrl = new AbortController();

    setTimeout(() => {
      harness.setProfilePlatforms('p2', ['facebook']);
      harness.setProfilePlatforms('p3', ['facebook']);
      harness.setProfilePlatforms('p4', ['facebook']);
    }, 30);

    await runDynamicPlatformCarrierPool({
      host: harness.host,
      routing,
      requestedProfileIds: [],
      initialWorkerProfiles: routing.neededProfiles,
      jobSignal: jobCtrl.signal,
      pollIntervalMs: 20,
      isStopped: () => false,
      isProfileActiveInPlugin: (pid) => busyInOtherJob.has(pid),
      onWorkerJoined: (pid) => {
        joinedProfiles.push(pid);
      },
      createWorkerPromise: async (profileId) => {
        currentWorkers += 1;
        peakWorkers = Math.max(peakWorkers, currentWorkers);
        try {
          while (!jobCtrl.signal.aborted) {
            const next = routing.claimNextForProfile(profileId);
            if (!next) break;
            await new Promise((r) => setTimeout(r, 45));
            routing.markItemSettled(next.itemId, profileId);
          }
        } finally {
          currentWorkers -= 1;
          routing.markWorkerExited(profileId);
        }
      },
    });

    expect(peakWorkers).toBeLessThanOrEqual(2);
    expect(joinedProfiles).not.toContain('p4');
    expect(routing.hasAnyPendingOrInFlightWork()).toBe(false);

    // Also verify cross-job guard between live PostExporterJobRunner & TableAutomationRunner
    const store = new PostExporterStore(tmp.db);
    let releaseJobA: (() => void) | null = null;
    let jobAP1Started = false;
    const jobBCrawledBy: string[] = [];

    const crossAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ targetUrl, session }) => {
        if (targetUrl.includes('/job_a')) {
          jobAP1Started = true;
          await new Promise<void>((resolve) => {
            releaseJobA = resolve;
          });
        } else {
          jobBCrawledBy.push(session.profileId);
        }
        return {
          status: 'OK',
          posts: [makeFakePost({ postId: `${targetUrl}_post`, sourceUrl: targetUrl })],
          warnings: [],
        };
      },
    };

    const harnessCross = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 2,
      initialProfiles: [
        { id: 'p1', platforms: ['facebook'] },
        { id: 'p2', platforms: ['facebook'] },
      ],
      sheetsData: {
        目录: [
          ['平台', '专页名字', '专页链接'],
          ['FB', 'Job B Page', 'https://www.facebook.com/job_b'],
        ],
      },
    });
    const runner = new PostExporterJobRunner(
      harnessCross.host,
      store,
      { facebook: crossAdapter },
      { interTargetDelayMs: 0 },
    );
    const tableRunner = new TableAutomationRunner(harnessCross.host, store, runner, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
    });

    const jobA = await runner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: ['https://www.facebook.com/job_a'],
      maxCount: 5,
      profileIds: ['p1'],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });
    await waitUntil(() => jobAP1Started, 3_000);

    const jobB = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-cross',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
        },
      }),
    );

    await waitUntil(() => store.getJob(jobB.job.id)?.status === 'completed', 5_000);
    expect(jobBCrawledBy).toEqual(['p2']);

    releaseJobA?.();
    await waitUntil(() => store.getJob(jobA.job.id)?.status === 'completed', 3_000);
  });

  it('6. tripped profile non-revival & CrawlRiskLedgerStore daily limit/cooldown exclusion prevent respawn spin', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const riskLedger = new CrawlRiskLedgerStore(tmp.db, {
      dailyMaxPages: 2,
      dailyMaxPosts: 100,
      empty200Threshold: 2,
      empty200CooldownMs: 60_000,
    });

    // Put p_cool in EMPTY_200_COOLDOWN and p_limit at DAILY_PAGES_LIMIT
    const now = Date.now();
    riskLedger.recordPageResult({
      profileId: 'p_cool',
      platform: 'facebook',
      postsCapturedDelta: 0,
      isEmpty200: true,
      nowMs: now,
    });
    riskLedger.recordPageResult({
      profileId: 'p_cool',
      platform: 'facebook',
      postsCapturedDelta: 0,
      isEmpty200: true,
      nowMs: now + 10,
    });
    riskLedger.recordPageResult({
      profileId: 'p_limit',
      platform: 'facebook',
      pagesDelta: 2,
      postsCapturedDelta: 5,
      nowMs: now,
    });

    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 3,
      initialProfiles: [
        { id: 'p_trip', platforms: ['facebook'] },
        { id: 'p_cool', platforms: ['facebook'] },
        { id: 'p_limit', platforms: ['facebook'] },
        { id: 'p_good', platforms: [] },
      ],
    });

    interface PoolItem {
      readonly itemId: string;
      readonly platform: PostPlatform;
    }
    const items: PoolItem[] = [
      { itemId: 'fb_1', platform: 'facebook' },
      { itemId: 'fb_2', platform: 'facebook' },
    ];
    const routing = buildPlatformRoutingPlan(
      items,
      [],
      ['p_trip'],
      [],
      new Map([['facebook', ['p_trip']]]),
      { allowDeferredPlatformCarriers: true },
    );

    const workerRuns: Record<string, number> = {};
    const settledItems: Array<{ itemId: string; profileId: string }> = [];
    const jobCtrl = new AbortController();

    await runDynamicPlatformCarrierPool({
      host: harness.host,
      routing,
      requestedProfileIds: [],
      initialWorkerProfiles: routing.neededProfiles,
      jobSignal: jobCtrl.signal,
      pollIntervalMs: 20,
      isStopped: () => false,
      canProfileServePlatform: (pid, plat) =>
        riskLedger.canUseCarrier(pid, plat, Date.now()).allowed,
      createWorkerPromise: async (profileId) => {
        workerRuns[profileId] = (workerRuns[profileId] ?? 0) + 1;
        try {
          while (!jobCtrl.signal.aborted) {
            const next = routing.claimNextForProfile(profileId);
            if (!next) {
              const hasMore = await routing.waitForNextItem(profileId, jobCtrl.signal);
              if (!hasMore) break;
              continue;
            }
            if (profileId === 'p_trip') {
              // Simulate VERIFICATION_REQUIRED trip, then enable p_good for rescue while p_trip stays ready in services
              routing.tripProfile('p_trip', 'VERIFICATION_REQUIRED', 'verification_required');
              routing.requeue(next, { countAsProfileRetry: true, fromProfileId: 'p_trip' });
              harness.setProfilePlatforms('p_good', ['facebook']);
              // Wait briefly to confirm poller ticks multiple times without reviving p_trip, p_cool, or p_limit
              await new Promise((r) => setTimeout(r, 70));
              break;
            }
            await new Promise((r) => setTimeout(r, 30));
            settledItems.push({ itemId: next.itemId, profileId });
            routing.markItemSettled(next.itemId, profileId);
          }
        } finally {
          routing.markWorkerExited(profileId);
        }
      },
    });

    expect(routing.isProfileTripped('p_trip')).toBe(true);
    expect(workerRuns['p_trip']).toBe(1);
    expect(workerRuns['p_cool']).toBeUndefined();
    expect(workerRuns['p_limit']).toBeUndefined();
    expect(workerRuns['p_good']).toBe(1);
    expect(settledItems.map((s) => s.itemId).sort()).toEqual(['fb_1', 'fb_2']);
    expect(settledItems.every((s) => s.profileId === 'p_good')).toBe(true);
  });

  it('7. unserved deferred platform drain marks unserved items failed with terminal job state when all workers exit', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const store = new PostExporterStore(tmp.db);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 2,
      initialProfiles: [{ id: 'p1', platforms: ['facebook'] }],
      sheetsData: {
        目录: [
          ['平台', '专页名字', '专页链接'],
          ['FB', 'FB Page', 'https://www.facebook.com/fb_ok'],
          ['IG', 'IG Never', 'https://www.instagram.com/ig_unserved/'],
        ],
      },
    });

    const fakeFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ targetUrl }) => ({
        status: 'OK',
        posts: [makeFakePost({ platform: 'facebook', postId: 'fb_ok_1', sourceUrl: targetUrl })],
        warnings: [],
      }),
    };
    const fakeIg: PlatformPostAdapter = {
      platform: 'instagram',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile'],
      extract: async () => ({ status: 'OK', posts: [], warnings: [] }),
    };

    const jobRunner = new PostExporterJobRunner(
      harness.host,
      store,
      { facebook: fakeFb, instagram: fakeIg },
      { interTargetDelayMs: 0 },
    );
    const tableRunner = new TableAutomationRunner(harness.host, store, jobRunner, {
      interTargetDelayMs: 0,
      masterWriteMinIntervalMs: 0,
    });

    const started = await tableRunner.createAndStartDirectoryBatchJob(
      DirectoryBatchJobRequestSchema.parse({
        spreadsheetUrlOrId: 'sheet-unserved',
        masterSheetName: '目录',
        targetKind: 'profile',
        defaultPlatform: 'facebook',
        columnMapping: {
          targetUrlHeader: '专页链接',
          targetNameHeader: '专页名字',
          platformHeader: '平台',
        },
        autoCreateSubSheet: false,
        writeBackMasterMeta: false,
      }),
    );

    await waitUntil(() => {
      const latest = store.getJob(started.job.id);
      return latest?.status === 'completed' || latest?.status === 'failed';
    }, 5_000);

    const finished = store.getJob(started.job.id);
    expect(finished?.finishedAtMs).not.toBeNull();
    expect(finished?.failedTargets).toBe(1);

    const items = store.listJobItems(started.job.id);
    const fbItem = items.find((it) => it.targetUrl.includes('facebook.com'));
    const igItem = items.find((it) => it.targetUrl.includes('instagram.com'));
    expect(fbItem?.status).toBe('completed');
    expect(igItem?.status).toBe('failed');
    expect(igItem?.errorMessage ?? '').toMatch(/instagram|无可用/i);

    // Direct drainUnservedPendingItems contract check
    const routing = buildPlatformRoutingPlan(
      [
        { itemId: 'fb_x', platform: 'facebook' as const },
        { itemId: 'ig_x', platform: 'instagram' as const },
      ],
      [],
      ['p1'],
      [],
      new Map([['facebook', ['p1']]]),
      { allowDeferredPlatformCarriers: true },
    );
    const claimed = routing.claimNextForProfile('p1');
    expect(claimed?.itemId).toBe('fb_x');
    routing.markItemSettled('fb_x', 'p1');
    routing.markWorkerExited('p1');
    const drained = routing.drainUnservedPendingItems();
    expect(drained.map((d) => d.itemId)).toEqual(['ig_x']);
    expect(routing.hasAnyPendingOrInFlightWork()).toBe(false);
  });

  it('8. stopJob / AbortSignal cleanup clears polling timers and releases all legacy reservations', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const store = new PostExporterStore(tmp.db);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      maxConcurrency: 3,
      initialProfiles: [
        { id: 'leg_1', supportsTabWorkers: false, platforms: ['facebook'] },
        { id: 'leg_2', supportsTabWorkers: false, platforms: [] },
      ],
    });

    let leg1Started = false;
    let leg2Joined = false;
    const blockingFb: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async ({ session, signal }) => {
        if (session.profileId === 'leg_1') leg1Started = true;
        if (session.profileId === 'leg_2') leg2Joined = true;
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { status: 'ERROR', posts: [], warnings: [], errorMessage: 'STOPPED' };
      },
    };

    const runner = new PostExporterJobRunner(
      harness.host,
      store,
      { facebook: blockingFb },
      { interTargetDelayMs: 0 },
    );
    const started = await runner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: ['https://www.facebook.com/stop_1', 'https://www.facebook.com/stop_2'],
      maxCount: 5,
      profileIds: [],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });

    await waitUntil(() => leg1Started, 3_000);
    expect(harness.reservedLegacy.has('leg_1')).toBe(true);

    // Hot-join second legacy profile leg_2, then stopJob
    harness.setProfilePlatforms('leg_2', ['facebook']);
    await waitUntil(() => leg2Joined, 6_000);
    expect(harness.reservedLegacy.has('leg_2')).toBe(true);

    const stopped = await runner.stopJob(started.job.id, '手动取消验证');
    expect(stopped?.status).toBe('stopped');

    await waitUntil(() => !runner.hasActiveExecution(), 3_000);
    expect(harness.reservedLegacy.size).toBe(0);

    // Ensure polling stops completely after stop/abort (no stray timer polling host.services)
    const callsAfterStop = harness.getReadyCalls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(harness.getReadyCalls.length).toBe(callsAfterStop);
  });

  it('9. POST /jobs/clear-completed and deleteCompletedJobs(excludeJobIds) remove only non-draining completed/stopped jobs and preserve exported_posts & library rows', async () => {
    const tmp = createTempSqlite();
    cleanups.push(tmp.cleanup);
    const harness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      initialProfiles: [{ id: 'p1', platforms: ['facebook'] }],
    });

    await postExporterPlugin.activate(harness.host);
    const store = new PostExporterStore(tmp.db);
    const libraryStore = new PostLibraryStore(tmp.db, { dataDir: tmp.dir });

    // Seed library directory row to assert 100% preservation
    libraryStore.upsertDirectory({
      accountScope: 'scope_1',
      name: 'Library Master',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_lib_1/edit',
      spreadsheetId: 'sheet_lib_1',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: LibraryColumnMappingSchema.parse({ targetUrlHeader: '专页链接' }),
    });
    const dirCountBefore = Number(
      tmp.db.prepare('SELECT COUNT(*) AS cnt FROM library_directories').get()?.cnt ?? 0,
    );
    expect(dirCountBefore).toBe(1);

    const seedWithItemAndPost = (id: string, status: ExportJobStatus, withPost: boolean): void => {
      store.createJob(makeSeedJob({ id, status }), [
        {
          id: `${id}_item_1`,
          jobId: id,
          targetUrl: `https://www.facebook.com/${id}`,
          status: status === 'completed' ? 'completed' : 'failed',
          assignedProfileId: 'p1',
          extractedCount: withPost ? 1 : 0,
          errorMessage: null,
          updatedAtMs: Date.now(),
        },
      ]);
      store.saveItemCheckpoint({
        itemId: `${id}_item_1`,
        jobId: id,
        platform: 'facebook',
        targetUrl: `https://www.facebook.com/${id}`,
        round: 1,
        status: status === 'completed' ? 'completed' : 'recoverable',
        posts: [],
      });
      if (withPost) {
        store.upsertPost(
          makeFakePost({
            postId: `post_of_${id}`,
            postUrl: `https://www.facebook.com/posts/${id}`,
          }),
          id,
        );
      }
    };

    seedWithItemAndPost('job_completed_1', 'completed', true);
    seedWithItemAndPost('job_stopped_1', 'stopped', true);
    seedWithItemAndPost('job_draining_stopped', 'stopped', false);
    seedWithItemAndPost('job_running_1', 'running', false);
    seedWithItemAndPost('job_failed_1', 'failed', false);
    seedWithItemAndPost('job_verify_1', 'verification_required', false);

    // Part A: Direct store.deleteCompletedJobs(excludeJobIds)
    const directRes = store.deleteCompletedJobs(['job_draining_stopped']);
    expect(directRes.deletedJobs).toBe(2);

    expect(store.getJob('job_completed_1')).toBeNull();
    expect(store.listJobItems('job_completed_1')).toHaveLength(0);
    expect(store.listJobItemCheckpoints('job_completed_1')).toHaveLength(0);
    expect(store.getJob('job_stopped_1')).toBeNull();
    expect(store.listJobItems('job_stopped_1')).toHaveLength(0);
    expect(store.listJobItemCheckpoints('job_stopped_1')).toHaveLength(0);

    // Excluded draining job + non-completed/stopped jobs + exported_posts + library_directories preserved
    expect(store.getJob('job_draining_stopped')?.status).toBe('stopped');
    expect(store.getJob('job_running_1')?.status).toBe('running');
    expect(store.getJob('job_failed_1')?.status).toBe('failed');
    expect(store.getJob('job_verify_1')?.status).toBe('verification_required');
    expect(store.countPosts()).toBe(2);
    expect(
      Number(tmp.db.prepare('SELECT COUNT(*) AS cnt FROM library_directories').get()?.cnt ?? 0),
    ).toBe(1);

    // Part B: HTTP route POST /jobs/clear-completed (including live draining-job exclusion)
    const clearRoute = harness.routes.get('POST /jobs/clear-completed');
    const createRoute = harness.routes.get('POST /jobs');
    const stopRoute = harness.routes.get('POST /jobs/stop');
    expect(clearRoute).toBeDefined();
    expect(createRoute).toBeDefined();
    expect(stopRoute).toBeDefined();
    if (!clearRoute || !createRoute || !stopRoute) return;

    // Create a live job whose post-abort cleanup is temporarily blocked so it stays in activeJobs while status='stopped'
    let releaseDraining: (() => void) | null = null;
    let drainingStarted = false;
    const drainingAdapter: PlatformPostAdapter = {
      platform: 'facebook',
      phase: 1,
      enabled: true,
      supportedModes: ['single', 'batch', 'profile', 'group'],
      extract: async () => {
        drainingStarted = true;
        await new Promise<void>((resolve) => {
          releaseDraining = resolve;
        });
        return { status: 'ERROR', posts: [], warnings: [], errorMessage: 'STOPPED' };
      },
    };
    const drainingHarness = createHotjoinHostHarness({
      dataDir: tmp.dir,
      db: tmp.db,
      initialProfiles: [{ id: 'p1', platforms: ['facebook'] }],
    });
    const drainingRunner = new PostExporterJobRunner(
      drainingHarness.host,
      store,
      { facebook: drainingAdapter },
      { interTargetDelayMs: 0 },
    );
    const liveDraining = await drainingRunner.createAndStartJob({
      platform: 'facebook',
      mode: 'profile',
      urls: ['https://www.facebook.com/draining_live'],
      maxCount: 5,
      profileIds: ['p1'],
      enrich: ExportEnrichOptionsSchema.parse({}),
      presetId: 'standard-17',
    });
    await waitUntil(() => drainingStarted, 3_000);
    await drainingRunner.stopJob(liveDraining.job.id, 'draining test');
    expect(store.getJob(liveDraining.job.id)?.status).toBe('stopped');
    // Verify deleteCompletedJobs skips the draining job ID when excluded
    const excludedRes = store.deleteCompletedJobs([...drainingRunner.getActiveJobIds()]);
    expect(excludedRes.deletedJobs).toBe(1); // job_draining_stopped (seeded earlier) deleted, liveDraining kept
    expect(store.getJob(liveDraining.job.id)?.status).toBe('stopped');
    releaseDraining?.();
    await waitUntil(() => !drainingRunner.hasActiveExecution(), 3_000);

    seedWithItemAndPost('job_completed_http', 'completed', true);
    const eventCountBefore = harness.emittedEvents.length;
    const httpRes = (await clearRoute({
      method: 'POST',
      path: '/jobs/clear-completed',
      query: {},
      body: {},
    })) as { ok?: boolean; deletedCount?: number };

    expect(httpRes.ok).toBe(true);
    expect(httpRes.deletedCount).toBe(2); // liveDraining (now settled) + job_completed_http
    expect(harness.emittedEvents.length).toBeGreaterThan(eventCountBefore);
    expect(store.getJob('job_completed_http')).toBeNull();
    expect(store.getJob(liveDraining.job.id)).toBeNull();
    expect(store.getJob('job_running_1')?.status).toBe('running');
    expect(store.getJob('job_failed_1')?.status).toBe('failed');
    expect(store.getJob('job_verify_1')?.status).toBe('verification_required');
    expect(store.countPosts()).toBe(3);
    expect(
      Number(tmp.db.prepare('SELECT COUNT(*) AS cnt FROM library_directories').get()?.cnt ?? 0),
    ).toBe(1);

    await postExporterPlugin.deactivate?.();
  });
});
