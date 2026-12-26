import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Peer } from '../src/bridge/core.js';
import { FeatureExecutionRegistry } from '../src/application/feature-execution-registry.js';
import { createBluestacksServiceContext } from '../src/application/bluestacks/bs-types.js';
import { pumpWorkerPool } from '../src/application/bluestacks/bs-bumper.js';
import {
  createGoogleSheetsContext,
  tryClaimProfile,
  releaseProfile,
} from '../src/application/google-sheets/gs-context-and-library.js';
import { runRecordsPoll } from '../src/application/google-sheets/gs-records-poller.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import { createTestWorkboard, Workboard } from '../src/application/workboard.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import { checkBumperRiskLimit } from '../src/infrastructure/bluestacks-bumper-runner.js';
import {
  withBrowserSession,
  type FacebookSessionConnection,
  type FacebookSessionIdentity,
} from '../src/infrastructure/browser-session-lease.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';
import { type Combination, type Profile } from '../src/shared/contracts.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import { BumperSettings } from '../src/shared/group-bumper.js';

const REPO_ROOT = path.resolve(process.cwd());
const SRC_ROOT = path.join(REPO_ROOT, 'src');

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const mkDeferred = <T = void>() => {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('W12-1: cross-module FeatureExecutionRegistry.tryReserve prevents TOCTOU double-claim across sheets, bluestacks, and poster', async () => {
  const registry = new FeatureExecutionRegistry();
  const profileId = 'prof-w12-toctou';
  let slowCheck = false;
  registry.register({
    id: 'active-accounts',
    label: '活跃账号',
    isProfileRunning: async () => {
      await Promise.resolve();
      return slowCheck;
    },
    hasActiveExecution: () => false,
  });

  const [r1, r2, r3] = await Promise.all([
    registry.tryReserve('google-sheets', [profileId]),
    registry.tryReserve('bluestacks-group-bumper', [profileId]),
    registry.tryReserve('group-poster', [profileId]),
  ]);

  const winners = [r1, r2, r3].filter((r) => r.reservedIds.includes(profileId));
  assert.equal(winners.length, 1);
  assert.equal([r1, r2, r3].filter((r) => r.busyIds.includes(profileId)).length, 2);

  const winnerModule = r1.reservedIds.length
    ? 'google-sheets'
    : r2.reservedIds.length
      ? 'bluestacks-group-bumper'
      : 'group-poster';
  registry.releaseReservation(winnerModule, [profileId]);
  const rAfter = await registry.tryReserve('group-poster', [profileId]);
  assert.deepEqual(rAfter.reservedIds, [profileId]);
  registry.releaseReservation('group-poster', [profileId]);

  slowCheck = true;
  const blockedByActive = await registry.tryReserve('google-sheets', [profileId]);
  assert.deepEqual(blockedByActive.reservedIds, []);
  assert.deepEqual(blockedByActive.busyIds, [profileId]);
});

test('W12-2: pumpWorkerPool skips extraWorkers-busy head instance and launches trailing idle instance without HOL blocking', async () => {
  const launched: string[] = [];
  const headGate = mkDeferred<void>();
  const tailGate = mkDeferred<void>();

  const tailInst: BluestacksInstance = {
    id: 'inst-idle-tail',
    instanceKey: 'inst-idle-tail',
    displayName: 'inst-idle-tail',
    alias: null,
    folderId: null,
    sortOrder: 0,
    adbPort: 5695,
    serial: '127.0.0.1:5695',
    fbWidth: 720,
    fbHeight: 1280,
    online: true,
    identityType: 'personal',
    fbLiteInstalled: true,
    accountState: 'logged-in',
    accountId: '10002',
    accountName: 'Tail',
    avatarUrl: null,
    lastStatus: null,
    managedIdentities: [],
    updatedAt: Date.now(),
  };

  const workboard = createTestWorkboard({ bluestacksConcurrency: 1 });
  const ctx = createBluestacksServiceContext(
    {
      savedSettings: () => ({
        installDir: null,
        confPath: null,
        bumperSettings: BumperSettings.parse({}),
        pageBumperSettings: BumperSettings.parse({}),
      }),
      todayCounts: () => ({}),
      saveLastStatus: () => {},
      targets: () => [],
      listInstances: () => [tailInst],
      getInstance: (id: string) => (id === 'inst-idle-tail' ? tailInst : null),
      renameInstance: () => {
        throw new Error('unused');
      },
      deleteInstances: () => 0,
      folders: () => [],
      createFolder: () => {
        throw new Error('unused');
      },
      renameFolder: () => {
        throw new Error('unused');
      },
      deleteFolder: () => {},
      reorderFolders: () => {},
      reorderInstances: () => {},
      savePaths: () => {
        throw new Error('unused');
      },
      saveBumperSettings: () => BumperSettings.parse({}),
      total: () => 0,
      records: () => ({ total: 0, recordsCount: 0, nextCursor: null, records: [] }),
      recordBump: () => true,
      eligibility: () => ({
        alreadyBumpedToday: false,
        dailyBumpsRemaining: 50,
        nextAllowedAt: 0,
        inCooldown: false,
      }),
      pickComment: () => null,
      consumeComment: () => {},
    } as never,
    {
      getOnlineKeys: () => new Set<string>(['inst-idle-tail']),
      discoverInstances: async () => ({
        instances: [tailInst],
        config: {
          installDir: null,
          confPath: null,
          hdPlayerPath: null,
          adbPath: null,
          adbCandidates: [],
          detectedVersion: null,
          detectedInstallDir: null,
          detectedConfPath: null,
          adbReady: false,
          playerReady: false,
        },
      }),
      launchInstance: async () => tailInst,
      closeInstance: async () => {},
      inspectAccount: async () => {
        throw new Error('unused');
      },
    },
    {
      run: async (instanceId: string) => {
        launched.push(instanceId);
        if (instanceId === 'inst-busy-head') await headGate.promise;
        else await tailGate.promise;
      },
      runDirectPosts: async () => ({ bumped: 0, attempted: 0 }),
    },
    new FeatureExecutionRegistry(),
  );
  ctx.workboard = workboard;

  ctx.extraWorkers.set('inst-busy-head', {
    kind: 'active',
    controller: new AbortController(),
    promise: headGate.promise,
  });
  const c1 = new AbortController();
  const c2 = new AbortController();
  ctx.queuedTasks.push(
    {
      instanceId: 'inst-busy-head',
      mode: 'group',
      groups: [],
      pages: [],
      settings: BumperSettings.parse({}),
      controller: c1,
    },
    {
      instanceId: 'inst-idle-tail',
      mode: 'group',
      groups: [],
      pages: [],
      settings: BumperSettings.parse({}),
      controller: c2,
    },
  );

  pumpWorkerPool(ctx);
  await new Promise((r) => setTimeout(r, 40));

  assert.ok(ctx.activeWorkers.has('inst-idle-tail'));
  assert.equal(ctx.queuedTasks.length, 1);
  assert.equal(ctx.queuedTasks[0]?.instanceId, 'inst-busy-head');

  headGate.resolve();
  tailGate.resolve();
  ctx.extraWorkers.delete('inst-busy-head');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(launched.includes('inst-idle-tail'));
  c1.abort();
  c2.abort();
});

test('W12-3: Workboard.onLimitChange dynamically expands runRecordsPoll capacity mid-run (1 -> 3)', async () => {
  const workboard = new Workboard({ browserConcurrency: 1, bluestacksConcurrency: 1 });
  let limitNotifications = 0;
  const unsub = workboard.onLimitChange(() => {
    limitNotifications += 1;
  });
  workboard.setConcurrencyLimits({ browserConcurrency: 2 });
  assert.equal(limitNotifications, 1);
  workboard.setConcurrencyLimits({ browserConcurrency: 1 });
  unsub();

  const firstWorkerStarted = mkDeferred<void>();
  const releaseFirstWorker = mkDeferred<void>();
  const startedOrder: string[] = [];

  const profile = (id: string, order: number): Profile => ({
    id,
    browserName: id,
    alias: id,
    groupId: 'grp-1',
    order,
    online: true,
    phase: 'PAUSED',
    synced: true,
    unresolved: 0,
    extensionVersion: '0.3.92',
    capabilities: [],
    account: { id: `acc-${id}`, state: 'logged-in', name: id, avatar: null },
  });
  const allProfiles = [profile('p1', 0), profile('p2', 1), profile('p3', 2)];

  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-w12-poll-'));
  const store = await WorkspaceStore.open(path.join(dir, 'workspace.sqlite'));
  try {
    const link = store.googleSheets.createLink({
      title: 'W12 Poll Link',
      kind: 'post_records',
      spreadsheetUrl:
        'https://docs.google.com/spreadsheets/d/1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U/edit#gid=0',
      spreadsheetId: '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U',
      spreadsheetTitle: 'W12 Sheet',
      sheetId: 0,
      sheetName: 'Records',
      recordsConfig: {
        enabled: true,
        semiActivePollMinutes: 10,
        machineName: '电脑1号',
        bumperProfileIds: ['p1', 'p2', 'p3'],
        commentPool: ['ok'],
        bumperSettings: { maxConcurrentProfiles: 3, maxLikesPerPost: 3 },
      },
    });

    const todayStr = new Date().toISOString().slice(0, 10);
    const ctx = createGoogleSheetsContext(
      store.googleSheets,
      {
        now: () => Date.parse(`${todayStr}T12:00:00Z`),
        workspace: {
          snapshot: async () => ({
            profiles: allProfiles,
            profileGroups: [],
            combinations: [],
            settings: {},
          }),
        } as unknown as WorkspaceService,
        groupBumper: {} as GroupBumperService,
        oauth: {
          status: async () => ({ configured: true, connected: true, email: 'test@example.com' }),
          getAccessToken: async () => 'token',
        } as unknown as GoogleOAuthPort,
        sheetsApi: {
          getSpreadsheetMeta: async () => ({
            spreadsheetId: '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U',
            title: 'W12 Sheet',
            sheets: [{ sheetId: 0, title: 'Records', rowCount: 10, colCount: 10 }],
          }),
          readSheetValues: async () => ({
            formulaRows: [
              ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '电脑1号'],
              [
                todayStr,
                'g1',
                'Group 1',
                'pg1',
                'Page 1',
                'https://www.facebook.com/groups/g1/posts/1001/',
                '0',
              ],
            ],
            formattedRows: [
              ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '电脑1号'],
              [
                todayStr,
                'g1',
                'Group 1',
                'pg1',
                'Page 1',
                'https://www.facebook.com/groups/g1/posts/1001/',
                '0',
              ],
            ],
          }),
          batchUpdateCells: async () => {},
          appendRows: async () => {},
          deleteRowsDescending: async () => {},
          ensureHeaderColumn: async () => 6,
        } as unknown as GoogleSheetsApiPort,
        imageHost: {} as SheetImageHostPort,
        automation: {
          bumpDirectPosts: async ({ profileId }: { profileId: string }) => {
            startedOrder.push(profileId);
            if (profileId === 'p1') {
              firstWorkerStarted.resolve();
              await releaseFirstWorker.promise;
            }
            return { attempted: 1, bumped: 1 };
          },
        } as unknown as SheetAutomationBridgePort,
        workboard,
        featureExecution: new FeatureExecutionRegistry(),
      },
      async () => {},
    );

    const pollPromise = runRecordsPoll(ctx, link.id, workboard);
    await firstWorkerStarted.promise;
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(startedOrder, ['p1']);

    // Raise topbar concurrency from 1 -> 3 while p1 is still paused on its gate!
    workboard.setConcurrencyLimits({ browserConcurrency: 3 });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(startedOrder.length, 3);
    assert.ok(startedOrder.includes('p2'));
    assert.ok(startedOrder.includes('p3'));

    releaseFirstWorker.resolve();
    await pollPromise;
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W12-4: Workboard.runStaggeredLaunch enforces separate carrier caps (bluestacks=2 vs browser=4)', async () => {
  const workboard = new Workboard();
  let bsConcurrent = 0;
  let bsMax = 0;
  let brConcurrent = 0;
  let brMax = 0;

  await Promise.all([
    ...Array.from({ length: 4 }, () =>
      workboard.runStaggeredLaunch(
        undefined,
        async () => {
          bsConcurrent += 1;
          bsMax = Math.max(bsMax, bsConcurrent);
          await new Promise((r) => setTimeout(r, 25));
          bsConcurrent -= 1;
        },
        0,
        'bluestacks',
      ),
    ),
    ...Array.from({ length: 6 }, () =>
      workboard.runStaggeredLaunch(
        undefined,
        async () => {
          brConcurrent += 1;
          brMax = Math.max(brMax, brConcurrent);
          await new Promise((r) => setTimeout(r, 25));
          brConcurrent -= 1;
        },
        0,
        'browser',
      ),
    ),
  ]);

  assert.equal(bsMax, 2);
  assert.equal(brMax, 4);
});

test('W12-5: TaskStore.queryActiveStepRecords filters and paginates SQLite records and MCP has zero direct DatabaseSync', async () => {
  const toolsSrc = readFileSync(
    path.join(SRC_ROOT, 'infrastructure/mcp/tools-active-accounts.ts'),
    'utf8',
  );
  assert.equal(/\bDatabaseSync\b/.test(toolsSrc), false);

  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-w12-tasks-'));
  const store = await WorkspaceStore.open(path.join(dir, 'workspace.sqlite'));
  try {
    const comboSpec: Combination = {
      name: 'W12 活跃组合',
      note: 'test',
      steps: [
        {
          id: randomUUID(),
          type: 'post',
          destination: 'post',
          resourceMode: 'directory',
          resourceDirectory: dir,
          allowRepeat: false,
          forbidSameAccountRepeat: true,
          archivePublished: false,
          count: 1,
        },
        { id: randomUUID(), type: 'video', durationMinutes: 5, maxLikes: 1, minLikeCount: 100 },
      ],
      randomOrder: false,
      loop: { mode: 'finite', rounds: 1 },
    };
    const combo = await store.createCombination(comboSpec);
    const profA = randomUUID();
    const profB = randomUUID();
    const runtimeProfiles = [
      {
        id: profA,
        online: true,
        synced: true,
        unresolved: 0,
        dispatchAllowed: true,
        account: { state: 'logged-in' as const, id: 'acc-a', name: 'A', avatar: null },
      },
      {
        id: profB,
        online: true,
        synced: true,
        unresolved: 0,
        dispatchAllowed: true,
        account: { state: 'logged-in' as const, id: 'acc-b', name: 'B', avatar: null },
      },
    ];
    const [planA, planB] = await store.tasks.assign(
      {
        requestId: randomUUID(),
        combinationId: combo.id,
        version: combo.version,
        profileIds: runtimeProfiles.map((p) => p.id),
      },
      runtimeProfiles,
    );
    assert.ok(planA && planB);
    const claimedA = store.tasks.claimPlanForProfile(profA, 'acc-a');
    assert.ok(claimedA);
    const stepA0 = store.tasks.steps(claimedA.id)[0];
    assert.ok(stepA0);
    store.tasks.completeStepDirect(claimedA.id, stepA0.id);

    const claimedB = store.tasks.claimPlanForProfile(profB, 'acc-b');
    assert.ok(claimedB);
    const stepB0 = store.tasks.steps(claimedB.id)[0];
    assert.ok(stepB0);
    store.tasks.failStepDirect(claimedB.id, stepB0.id, 'UNCERTAIN_SUBMIT', 'UNKNOWN');

    const page1 = store.tasks.queryActiveStepRecords({ limit: 2, offset: 0 });
    assert.equal(page1.total, 4);
    assert.equal(page1.recordsCount, 2);
    assert.equal(page1.nextCursor, '2');

    const reviewOnly = store.tasks.queryActiveStepRecords({ status: 'review' });
    assert.equal(reviewOnly.total, 1);
    assert.equal(reviewOnly.records[0]?.profileId, profB);

    const completedForA = store.tasks.queryActiveStepRecords({
      profileId: profA,
      status: 'completed',
    });
    assert.equal(completedForA.total, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W12-6: AST/source invariant enforces kernel.connectFacebook only inside browser-session-lease.ts and kernel-bridge.ts', () => {
  const callers: string[] = [];
  for (const full of walkTsFiles(SRC_ROOT)) {
    const content = readFileSync(full, 'utf8');
    if (content.includes('connectFacebook(')) {
      callers.push(path.relative(SRC_ROOT, full).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(callers.sort(), [
    'infrastructure/browser-session-lease.ts',
    'infrastructure/kernel-bridge.ts',
  ]);
});

test('W12-7: no file under src/ exceeds 1500 lines and checkBumperRiskLimit removes typeof checkRiskLimit proxy probe', async () => {
  const oversized: Array<{ file: string; lines: number }> = [];
  for (const full of walkTsFiles(SRC_ROOT)) {
    const lines = readFileSync(full, 'utf8').split(/\r?\n/).length;
    if (lines > 1500) {
      oversized.push({ file: path.relative(SRC_ROOT, full).replace(/\\/g, '/'), lines });
    }
  }
  assert.deepEqual(oversized, []);

  const barActionsSrc = readFileSync(
    path.join(SRC_ROOT, 'infrastructure/bluestacks-bumper-runner/bumper-bar-actions.ts'),
    'utf8',
  );
  assert.equal(barActionsSrc.includes('repo.checkRiskLimit'), false);

  const proxyRepo = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (prop === 'savedSettings') {
          return async () => ({
            bumperSettings: BumperSettings.parse({}),
            pageBumperSettings: BumperSettings.parse({}),
            riskLimitSettings: {
              enabled: true,
              dailyMaxTotalActions: 200,
              dailyMaxBumps: 50,
              dailyMaxPosts: 50,
              dailyMaxInvites: 300,
              dailyMaxActiveLikes: 50,
              dailyMaxStoryShares: 5,
              perInstanceOverrides: {},
            },
          });
        }
        if (prop === 'dailyInstanceUsage') {
          return async () => ({
            ymd: '2026-12-01',
            perInstance: {
              'inst-proxy': {
                groupBumpsToday: 0,
                pageBumpsToday: 0,
                postsToday: 0,
                invitesToday: 0,
                activeLikesToday: 0,
                activeActionsToday: 0,
                storySharesToday: 5,
                groupJoinsToday: 0,
              },
            },
          });
        }
        return () => {
          throw new Error(`PERSISTENCE_ROUTE_REJECTED:${String(prop)}`);
        };
      },
    },
  );
  const res = await checkBumperRiskLimit(proxyRepo as never, 'inst-proxy', 'story-share');
  assert.equal(res.allowed, false);
});

test('W12-8: withBrowserSession invokes beforePrepare, afterPrepare, reconnectWithFiles, and closes connection on normal and error paths', async () => {
  const events: string[] = [];
  let closedConns = 0;
  let connectCount = 0;

  const proof = {
    version: 1 as const,
    tabId: 101,
    windowId: 1,
    url: 'https://www.facebook.com/',
    origin: 'https://www.facebook.com',
    visible: true,
    viewport: { width: 1280, height: 800 },
  };
  const fakePage = { url: () => 'https://www.facebook.com/' };

  const peer: Peer = {
    profileId: 'prof-lease',
    online: true,
    synced: true,
    phase: 'PAUSED',
    capabilities: [],
    version: '0.3.92',
    browserName: 'Lease Chrome',
    tabs: [],
  } as unknown as Peer;

  const fakeCore = {
    peers: new Map([['prof-lease', peer]]),
    inspectKernelProfileIdle: async () => ({
      idle: true,
      reason: 'IDLE' as const,
      unresolvedCount: 0,
      legacyFixtureCount: 0,
    }),
  };

  const makeConn = () => {
    connectCount += 1;
    const id = connectCount;
    return {
      browser: { contexts: () => [{ pages: () => [fakePage] }] },
      proof,
      failureReason: null,
      context: async () => ({
        profileId: 'prof-lease',
        accountId: 'acc-lease',
        connectionEpoch: 'ep-1',
        tabId: 101,
        windowId: 1,
        viewport: { width: 1280, height: 800 },
      }),
      execute: async (_binding: unknown, fn: () => Promise<unknown>) => ({
        value: await fn(),
        binding: {},
        targetUnavailableBeforeInput: false,
      }),
      reconcile: async () => {},
      revokeInput: () => {},
      close: async () => {
        closedConns += 1;
        events.push(`close-${id}`);
      },
    } as unknown as FacebookSessionConnection;
  };

  const fakeIdentity = {
    actor: {
      version: 1 as const,
      source: 'CometSettingsDropdownTriggerQuery' as const,
      accountId: 'acc-lease',
      name: 'Lease User',
      type: 'User' as const,
      checkedAt: Date.now(),
    },
    transport: 'document-preload' as const,
    connection: { profileId: 'prof-lease', connectionEpoch: 'ep-1' },
    proof,
    closedRecord: { closed: false, reason: 'none' },
    stop: async () => {},
    workspaceRetained: true,
  } as unknown as FacebookSessionIdentity;

  const fakeKernel = {
    withSummary: async (
      _peer: Peer,
      fn: (port: { inventory: () => Promise<unknown> }) => Promise<unknown>,
    ) =>
      fn({
        inventory: async () => ({
          version: 2,
          profileId: 'prof-lease',
          browserSessionEpoch: 'ep-1',
          workspaceMain: proof,
          tabs: [{ state: 'READY', proof }],
          operations: [],
        }),
      }),
    inspectIdleFacebookPage: async () => fakeIdentity,
    connectFacebook: async () => {
      events.push(`connect-${connectCount + 1}`);
      return makeConn();
    },
  };

  await withBrowserSession(
    {
      core: fakeCore as never,
      kernel: fakeKernel as never,
      profileLifecycle: {
        launch: async () => {},
        closeProfile: async () => {
          events.push('closeProfile');
        },
      } as never,
    },
    {
      profileId: 'prof-lease',
      jobId: 'job-happy',
      closeBrowserOnFinish: true,
      signal: new AbortController().signal,
      customGuard: () => {},
      beforePrepare: () => {
        events.push('beforePrepare');
      },
      afterPrepare: () => {
        events.push('afterPrepare');
      },
      inspectIdentityFn: async () => fakeIdentity,
    },
    async (lease) => {
      events.push(`inWork:${lease.accountId}`);
      await lease.reconnectWithFiles(['/tmp/a.jpg'], async () => {
        events.push('beforeReconnect');
      });
    },
  );

  assert.deepEqual(events, [
    'beforePrepare',
    'afterPrepare',
    'connect-1',
    'inWork:acc-lease',
    'close-1',
    'beforeReconnect',
    'connect-2',
    'close-2',
    'closeProfile',
  ]);
  assert.equal(closedConns, 2);

  // Error path inside fn(lease) MUST close currentConnection in finally and rethrow
  events.length = 0;
  closedConns = 0;
  connectCount = 0;
  await assert.rejects(
    withBrowserSession(
      {
        core: fakeCore as never,
        kernel: fakeKernel as never,
      },
      {
        profileId: 'prof-lease',
        jobId: 'job-err',
        signal: new AbortController().signal,
        customGuard: () => {},
        inspectIdentityFn: async () => fakeIdentity,
      },
      async () => {
        throw new Error('BOOM_INSIDE_LEASE');
      },
    ),
    /BOOM_INSIDE_LEASE/,
  );
  assert.equal(closedConns, 1);

  // Verify gs-context tryClaimProfile & releaseProfile integration alongside lease
  const reg = new FeatureExecutionRegistry();
  const dummyCtx = createGoogleSheetsContext(
    {} as never,
    {
      workspace: {} as WorkspaceService,
      groupBumper: {} as GroupBumperService,
      oauth: {} as GoogleOAuthPort,
      sheetsApi: {} as GoogleSheetsApiPort,
      imageHost: {} as SheetImageHostPort,
      featureExecution: reg,
    },
    async () => {},
  );
  const claimed = await tryClaimProfile(dummyCtx, 'prof-x', {
    linkId: 'l1',
    kind: 'post_records',
    title: 'L1',
    status: 'running',
  });
  assert.equal(claimed, true);
  assert.equal(await reg.isProfileBusy('prof-x'), true);
  releaseProfile(dummyCtx, 'prof-x', 'l1');
  assert.equal(await reg.isProfileBusy('prof-x'), false);
});

test('W12-9: server-routes-wiring syncConcurrency does not call googleSheetsService.syncMaxConcurrency to overwrite persisted link concurrency', () => {
  const wiringSrc = readFileSync(
    path.join(SRC_ROOT, 'infrastructure/server-routes-wiring.ts'),
    'utf8',
  );
  const start = wiringSrc.indexOf('const syncConcurrency = async');
  assert.notEqual(start, -1);
  const block = wiringSrc.slice(start, start + 650);
  assert.equal(block.includes('googleSheetsService'), false);
  assert.equal(block.includes('workboard.setConcurrencyLimits'), true);
});

test('W12-10: BridgeConnectionPanel & GoogleSheetsAuthPanel enforce visibility pause, sseConnected cadence, and AbortController cleanup', () => {
  const settingsPanelsSrc = readFileSync(
    path.join(SRC_ROOT, 'renderer/workspace-settings-panels.tsx'),
    'utf8',
  );
  assert.equal(settingsPanelsSrc.includes('sseConnected = false'), true);
  assert.equal(settingsPanelsSrc.includes('document.hidden'), true);
  assert.equal(settingsPanelsSrc.includes('visibilitychange'), true);
  assert.equal(
    settingsPanelsSrc.includes(
      'sseConnected ? 20_000 : pendingCountRef.current > 0 ? 5_000 : 15_000',
    ),
    true,
  );
  assert.equal(settingsPanelsSrc.includes('controller.abort()'), true);

  const sheetsAuthSrc = readFileSync(
    path.join(SRC_ROOT, 'renderer/modules/sheets/google-sheets-auth-panel.tsx'),
    'utf8',
  );
  assert.equal(sheetsAuthSrc.includes('document.hidden'), true);
  assert.equal(sheetsAuthSrc.includes('new AbortController()'), true);
  assert.equal(sheetsAuthSrc.includes('controller.abort()'), true);
});
