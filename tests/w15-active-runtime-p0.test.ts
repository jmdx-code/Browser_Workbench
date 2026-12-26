import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import type { Page } from 'playwright-core';
import { Workboard } from '../src/application/workboard.js';
import { Core } from '../src/bridge/core.js';
import { Store } from '../src/bridge/store.js';
import {
  ActiveAccountRuntime,
  formatActiveRuntimeFailureReason,
  isActiveSessionDisconnectError,
  KERNEL_DEBUGGER_CANCELED_ZH,
} from '../src/infrastructure/active-account-runtime.js';
import { navigateViaFacebookUI } from '../src/infrastructure/active-account-runtime/facebook-spa-navigator.js';
import { withBrowserSession } from '../src/infrastructure/browser-session-lease.js';
import { createZipArchiveAsync } from '../src/infrastructure/diagnostic-package.js';
import { startEventLoopMonitor } from '../src/infrastructure/event-loop-monitor.js';
import type { KernelBridge } from '../src/infrastructure/kernel-bridge.js';
import {
  DEFAULT_KERNEL_OPERATION_FINISH_TIMEOUT_MS,
  finishKernelOperation,
} from '../src/infrastructure/kernel-operation-finish.js';
import { devDiag, type DevDiagEntry } from '../src/shared/dev-diagnostics.js';
import { profileTaskResultLabel } from '../src/shared/profile-task-result.js';
import { ProfileTaskResult } from '../src/shared/task-contracts.js';
import { makeRuntimeProfiles, workspaceFixture } from './fixtures/workspace-fixture.js';

function createNavigatorPageMock(initialUrl: string, onGoto: (url: string) => void): Page {
  let currentUrl = initialUrl;
  const pageLike = {
    url: () => currentUrl,
    evaluate: async () => false,
    locator: () => ({
      count: async () => 1,
      first: () => ({
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          throw new Error('Execution context was destroyed');
        },
      }),
      nth: () => ({
        isVisible: async () => true,
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          throw new Error('Execution context was destroyed');
        },
      }),
    }),
    goto: async (targetUrl: string) => {
      onGoto(targetUrl);
      currentUrl = targetUrl;
      return null;
    },
    keyboard: {
      press: async () => {},
      type: async () => {},
    },
  };
  return pageLike as unknown as Page;
}

test('W15: navigateViaFacebookUI live getPage() switches to new active Page after reconnect before gotoFallback', async () => {
  const gotoTargetsPage1: string[] = [];
  const gotoTargetsPage2: string[] = [];
  const page1 = createNavigatorPageMock('https://www.facebook.com/groups/feed/', (u) => {
    gotoTargetsPage1.push(u);
    throw new Error('Target page, context or browser has been closed');
  });
  const page2 = createNavigatorPageMock('https://www.facebook.com/groups/feed/', (u) => {
    gotoTargetsPage2.push(u);
  });

  let activePage = page1;
  const ac = new AbortController();
  const execOp = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    if (label === 'spa-nav-selector') {
      // Simulate reconnect replacing lease.page before gotoFallback runs
      activePage = page2;
    }
    return work();
  };

  const result = await navigateViaFacebookUI(
    execOp,
    () => activePage,
    () => {},
    ac.signal,
    {
      kind: 'selector',
      selector: 'a[href="/"]',
      fallbackUrl: 'https://www.facebook.com/',
    },
    {
      timeoutMs: 250,
      capabilities: {
        onFacebook: true,
        isPageIdentity: false,
        hasTopHome: true,
        hasTopReels: true,
        hasTopMarketplace: true,
        hasTopGroups: true,
        hasSearchBox: true,
        hasMenuButton: false,
        hasNotificationsButton: true,
        ownProfileHref: null,
      },
    },
  );

  assert.equal(result.status, 'navigated');
  assert.equal(result.method, 'fallback_goto');
  assert.equal(result.url, 'https://www.facebook.com/');
  assert.equal(gotoTargetsPage1.length, 0, 'closed pre-reconnect page1 must never receive goto');
  assert.deepEqual(gotoTargetsPage2, ['https://www.facebook.com/']);
});

test('W15: disconnect regex matches Target closed message and maps KERNEL_DEBUGGER_CANCELED_BY_USER to Chinese', () => {
  assert.equal(
    isActiveSessionDisconnectError('page.goto: Target page, context or browser has been closed'),
    true,
  );
  assert.equal(isActiveSessionDisconnectError('KERNEL_DEBUGGER_CANCELED_BY_USER'), true);
  assert.equal(isActiveSessionDisconnectError('FACEBOOK_POST_SUBMIT_NOT_READY'), false);

  assert.equal(
    formatActiveRuntimeFailureReason('KERNEL_DEBUGGER_CANCELED_BY_USER'),
    KERNEL_DEBUGGER_CANCELED_ZH,
  );
  assert.match(KERNEL_DEBUGGER_CANCELED_ZH, /取消.*调试横幅/);
  assert.equal(formatActiveRuntimeFailureReason('OTHER_ERR'), 'OTHER_ERR');
});

test('W15: ActiveAccountRuntime emits ACTIVE_LOW_MEMORY_WARNING when concurrency >= 6 and free memory < 2GB', async () =>
  workspaceFixture(async (store, _file, dir) => {
    const bridgeStore = new Store(':memory:');
    const core = new Core(bridgeStore);
    const workboard = new Workboard({ browserConcurrency: 6, launchConcurrency: 2 });
    const [p1] = makeRuntimeProfiles(1);
    assert.ok(p1);
    const combo = store.createCombination({
      name: 'Low Memory Check',
      note: '',
      steps: [{ id: randomUUID(), type: 'feed', durationMinutes: 1, maxLikes: 0, minLikeCount: 0 }],
      randomOrder: false,
      loop: { mode: 'finite', rounds: 1 },
    });
    const emitted: DevDiagEntry[] = [];
    devDiag.setSink((entry) => {
      emitted.push(entry);
    });
    const runtime = new ActiveAccountRuntime({
      workboard,
      store,
      core,
      kernel: {} as unknown as KernelBridge,
      getFreeMemoryBytes: () => 1024 ** 3,
      profileSource: {
        profiles: () => [
          {
            id: p1.id,
            alias: 'P1',
            groupId: null,
            order: 0,
            online: false,
            synced: false,
            phase: 'OFFLINE' as const,
            unresolved: 0,
            extensionVersion: '0.3.92',
            capabilities: [],
            account: p1.account,
          },
        ],
        records: () => [],
        stop: () => {},
      },
      dataDirectory: dir,
      uploadCacheRoot: dir,
    });
    try {
      await runtime.start({
        requestId: randomUUID(),
        combinationId: combo.id,
        version: combo.version,
        profileIds: [p1.id],
      });
      const warnEntry = emitted.find((e) => e.event === 'ACTIVE_LOW_MEMORY_WARNING');
      assert.ok(warnEntry, 'Expected ACTIVE_LOW_MEMORY_WARNING diagnostic when free memory < 2GB');
      assert.equal(warnEntry.level, 'WARN');
      assert.match(warnEntry.reason ?? '', /降低并发/);
    } finally {
      devDiag.setSink(null);
      await runtime.close();
      await core.shutdown();
      bridgeStore.close();
    }
  }));

test('W15: finishKernelOperation default timeout >= 12000ms and preserves explicit smaller overrides', async () => {
  assert.ok(DEFAULT_KERNEL_OPERATION_FINISH_TIMEOUT_MS >= 12_000);

  let defaultClock = 0;
  await assert.rejects(
    finishKernelOperation(
      async () => {
        throw Error('KERNEL_OPERATION_STILL_IN_FLIGHT');
      },
      () => {},
      {
        now: () => defaultClock,
        wait: async () => {
          defaultClock += 100;
        },
      },
    ),
    /KERNEL_OPERATION_FINISH_TIMEOUT/,
  );
  assert.ok(defaultClock >= 12_000, `expected default timeout >= 12000ms, got ${defaultClock}ms`);

  let customClock = 0;
  await assert.rejects(
    finishKernelOperation(
      async () => {
        throw Error('KERNEL_OPERATION_STILL_IN_FLIGHT');
      },
      () => {},
      {
        timeoutMs: 1_500,
        now: () => customClock,
        wait: async () => {
          customClock += 100;
        },
      },
    ),
    /KERNEL_OPERATION_FINISH_TIMEOUT/,
  );
  assert.equal(customClock, 1_600);
});

test('W15: profileTaskResultLabel renders amber 部分完成 for partial success and red 上次失败 when completedSteps === 0', () => {
  const base = ProfileTaskResult.parse({
    profileId: randomUUID(),
    source: 'task',
    runId: randomUUID(),
    name: '日常养号',
    state: 'FAILED',
    reason: 'PARTIAL_STEP_FAILURE',
    finishedAt: Date.now(),
    failedSteps: 1,
    skippedSteps: 0,
  });

  const partialWithCounts = profileTaskResultLabel({ ...base, completedSteps: 2 });
  assert.equal(partialWithCounts.tone, 'warn');
  assert.equal(partialWithCounts.text, '部分完成 (2/3) · 日常养号');

  const partialWithoutCompleted = profileTaskResultLabel(base);
  assert.equal(partialWithoutCompleted.tone, 'warn');
  assert.equal(partialWithoutCompleted.text, '部分完成 · 日常养号');

  const partialByCountsOnly = profileTaskResultLabel({
    ...base,
    reason: 'STEP_ERROR',
    completedSteps: 1,
    failedSteps: 2,
    skippedSteps: 1,
  });
  assert.equal(partialByCountsOnly.tone, 'warn');
  assert.equal(partialByCountsOnly.text, '部分完成 (1/4) · 日常养号');

  const zeroCompletedFail = profileTaskResultLabel({
    ...base,
    reason: 'BROWSER_OFFLINE',
    completedSteps: 0,
    failedSteps: 1,
  });
  assert.equal(zeroCompletedFail.tone, 'err');
  assert.equal(zeroCompletedFail.text, '上次失败 · 日常养号');
});

test('W15: withBrowserSession logs SESSION_RECONNECT_FAILED instead of silently swallowing reconnect error', async () => {
  const emitted: DevDiagEntry[] = [];
  devDiag.setSink((entry) => {
    emitted.push(entry);
  });
  const ac = new AbortController();
  let connectCount = 0;
  const peer = {
    profileId: 'p-reconnect-log',
    online: true,
    synced: true,
    phase: 'PAUSED' as const,
    epoch: 'epoch-1',
    browserWindowCount: 1,
    capabilities: [],
  };
  const fakePage = { url: () => 'https://www.facebook.com/' };
  const kernel = {
    withSummary: async (_p: unknown, fn: (port: unknown) => Promise<unknown>) =>
      fn({ inventory: async () => ({ profileId: 'p-reconnect-log', tabs: [], operations: [] }) }),
    inspectIdleFacebookPage: async () => ({
      actor: { accountId: 'acc1', name: 'Tester' },
      proof: { tabId: 1, profileId: 'p-reconnect-log', ownershipId: 'own1' },
    }),
    connectFacebook: async () => {
      connectCount += 1;
      if (connectCount > 1) throw new Error('RECONNECT_PIPE_BROKEN');
      return {
        proof: { tabId: 1, profileId: 'p-reconnect-log', ownershipId: 'own1' },
        failureReason: null,
        browser: { contexts: () => [{ pages: () => [fakePage] }] },
        context: async () => null,
        execute: async () => ({ value: null, binding: {}, targetUnavailableBeforeInput: false }),
        reconcile: async () => {},
        revokeInput: () => {},
        close: async () => {},
      };
    },
  } as unknown as KernelBridge;

  try {
    await assert.rejects(
      withBrowserSession(
        {
          core: {
            peers: new Map([['p-reconnect-log', peer]]),
            inspectKernelProfileIdle: async () => ({ idle: true, reason: 'IDLE' }),
          } as unknown as Core,
          kernel,
        },
        { profileId: 'p-reconnect-log', jobId: 'job-1', signal: ac.signal, allowAutoLaunch: false },
        async (lease) => lease.execOp('op1', async () => 'unreachable'),
      ),
      /FACEBOOK_EXECUTION_CONTEXT_LOST/,
    );
    const diagEntry = emitted.find((e) => e.event === 'SESSION_RECONNECT_FAILED');
    assert.ok(diagEntry, 'Expected SESSION_RECONNECT_FAILED diagnostic log');
    assert.match(diagEntry.reason ?? '', /RECONNECT_PIPE_BROKEN/);
  } finally {
    devDiag.setSink(null);
  }
});

test('W15-W3: createZipArchiveAsync compresses entries asynchronously with valid DEFLATE payloads, CRC32, and EOCD', async () => {
  const payload1 = JSON.stringify({ ok: true, lines: Array.from({ length: 40 }, (_, i) => i) });
  const payload2 = '';
  const payload3 = Buffer.from('diagnostic-log-line-1\ndiagnostic-log-line-2\n', 'utf8');

  const zip = await createZipArchiveAsync([
    { name: '1-snapshot.json', data: payload1 },
    { name: 'empty.txt', data: payload2 },
    { name: 'logs\\3-dev.jsonl', data: payload3 },
  ]);

  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const eocdOffset = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocdOffset), 0x06054b50);
  assert.equal(zip.readUInt16LE(eocdOffset + 8), 3);
  assert.equal(zip.readUInt16LE(eocdOffset + 10), 3);

  const parsed: Array<{ name: string; method: number; crc: number; body: Buffer }> = [];
  let cursor = 0;
  for (let i = 0; i < 3; i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x04034b50);
    const method = zip.readUInt16LE(cursor + 8);
    const crc = zip.readUInt32LE(cursor + 14);
    const compSize = zip.readUInt32LE(cursor + 18);
    const uncompSize = zip.readUInt32LE(cursor + 22);
    const nameLen = zip.readUInt16LE(cursor + 26);
    const extraLen = zip.readUInt16LE(cursor + 28);
    const nameStart = cursor + 30;
    const name = zip.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const compBytes = zip.subarray(dataStart, dataStart + compSize);
    const body = method === 8 ? inflateRawSync(compBytes) : Buffer.from(compBytes);
    assert.equal(body.length, uncompSize);
    assert.equal(crc32(body) >>> 0, crc);
    parsed.push({ name, method, crc, body });
    cursor = dataStart + compSize;
  }

  assert.equal(parsed[0]?.name, '1-snapshot.json');
  assert.equal(parsed[0]?.method, 8);
  assert.equal(parsed[0]?.body.toString('utf8'), payload1);

  assert.equal(parsed[1]?.name, 'empty.txt');
  assert.equal(parsed[1]?.method, 0);
  assert.equal(parsed[1]?.body.length, 0);

  assert.equal(parsed[2]?.name, 'logs/3-dev.jsonl');
  assert.equal(parsed[2]?.method, 8);
  assert.deepEqual(parsed[2]?.body, payload3);
});

test('W15-W3: startEventLoopMonitor emits EVENT_LOOP_LAG when drift exceeds threshold and cleans up on stop()', async () => {
  const emitted: DevDiagEntry[] = [];
  devDiag.setSink((entry) => {
    emitted.push(entry);
  });
  let fakeNow = 10_000;
  let tick = 0;
  let lagCount = 0;
  let ticksAfterStop = 0;
  let stopped = false;
  let monitor: ReturnType<typeof startEventLoopMonitor> | undefined;
  monitor = startEventLoopMonitor({
    intervalMs: 15,
    thresholdMs: 50,
    throttleMs: 200,
    now: () => {
      if (stopped) {
        ticksAfterStop += 1;
        return fakeNow;
      }
      tick += 1;
      if (tick === 1) return fakeNow; // init: expected = 10_015
      if (tick === 2) {
        fakeNow = 10_165; // lagMs = 150 > 50 -> emit #1
        return fakeNow;
      }
      if (tick === 3) {
        fakeNow = 10_280; // lagMs = 100 > 50, delta 115 < 200 -> throttled
        return fakeNow;
      }
      fakeNow += 15; // no further lag
      return fakeNow;
    },
    onLag: () => {
      lagCount += 1;
    },
  });

  try {
    const deadline = Date.now() + 1_500;
    while (tick < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    stopped = true;
    monitor.stop();
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(tick >= 3, `expected at least 3 timer ticks, got ${tick}`);
    assert.equal(lagCount, 1);
    assert.equal(ticksAfterStop, 0);
    const lagEntry = emitted.find((e) => e.event === 'EVENT_LOOP_LAG');
    assert.ok(lagEntry, 'Expected EVENT_LOOP_LAG diagnostic entry');
    assert.equal(lagEntry.level, 'WARN');
    assert.equal(lagEntry.category, 'SYSTEM');
    assert.equal(lagEntry.data?.lagMs, 150);
    assert.equal(lagEntry.data?.thresholdMs, 50);
    assert.equal(typeof lagEntry.data?.rssMb, 'number');
  } finally {
    monitor.stop();
    devDiag.setSink(null);
  }
});

test('W15-Audit: ActiveAccountRuntime maps between-step lease.guard() cancellation to KERNEL_DEBUGGER_CANCELED_ZH', async () =>
  workspaceFixture(async (store, _file, dir) => {
    const bridgeStore = new Store(':memory:');
    const core = new Core(bridgeStore);
    const workboard = new Workboard({ browserConcurrency: 2, launchConcurrency: 2 });
    const [p1] = makeRuntimeProfiles(1);
    assert.ok(p1);
    const combo = store.createCombination({
      name: 'Debugger Cancel Between Steps',
      note: '',
      steps: [{ id: randomUUID(), type: 'feed', durationMinutes: 1, maxLikes: 0, minLikeCount: 0 }],
      randomOrder: false,
      loop: { mode: 'finite', rounds: 1 },
    });

    const peer = {
      profileId: p1.id,
      online: true,
      synced: true,
      phase: 'PAUSED' as const,
      epoch: 'epoch-cancel-1',
      browserWindowCount: 1,
      capabilities: [],
      close: () => {},
    };
    const coreWithPeer = Object.assign(core, {
      peers: new Map([[p1.id, peer]]),
      inspectKernelProfileIdle: async () => ({ idle: true, reason: 'IDLE' }),
    });

    let connFailureReason: string | null = null;
    const origBind = store.tasks.bindPlanAccount.bind(store.tasks);
    store.tasks.bindPlanAccount = (id: string, accountId: string) => {
      const bound = origBind(id, accountId);
      // Simulate user clicking Chrome's "Cancel" debugging banner right before loop lease.guard()
      connFailureReason = 'KERNEL_DEBUGGER_CANCELED_BY_USER';
      return bound;
    };

    const fakePage = { url: () => 'https://www.facebook.com/' };
    const kernel = {
      withSummary: async (_p: unknown, fn: (port: unknown) => Promise<unknown>) =>
        fn({ inventory: async () => ({ profileId: p1.id, tabs: [], operations: [] }) }),
      inspectIdleFacebookPage: async () => ({
        actor: { accountId: p1.account.id ?? 'acc-1', name: 'Tester' },
        proof: { tabId: 1, profileId: p1.id, ownershipId: 'own-1' },
      }),
      connectFacebook: async () => ({
        proof: { tabId: 1, profileId: p1.id, ownershipId: 'own-1' },
        get failureReason() {
          return connFailureReason;
        },
        browser: { contexts: () => [{ pages: () => [fakePage] }] },
        context: async () => ({
          profileId: p1.id,
          accountId: p1.account.id ?? 'acc-1',
          leaseId: 'lease-1',
          epoch: peer.epoch,
        }),
        execute: async (_b: unknown, fn: () => Promise<unknown>) => ({
          value: await fn(),
          binding: {},
          targetUnavailableBeforeInput: false,
        }),
        reconcile: async () => {},
        revokeInput: () => {},
        close: async () => {},
      }),
    } as unknown as KernelBridge;

    const runtime = new ActiveAccountRuntime({
      workboard,
      store,
      core: coreWithPeer,
      kernel,
      profileSource: {
        profiles: () => [
          {
            id: p1.id,
            alias: 'P1',
            groupId: null,
            order: 0,
            online: true,
            synced: true,
            phase: 'PAUSED' as const,
            unresolved: 0,
            extensionVersion: '0.3.92',
            capabilities: [],
            account: p1.account,
          },
        ],
        records: () => [],
        stop: () => {},
      },
      dataDirectory: dir,
      uploadCacheRoot: dir,
    });

    try {
      const [plan] = await runtime.start({
        requestId: randomUUID(),
        combinationId: combo.id,
        version: combo.version,
        profileIds: [p1.id],
      });
      assert.ok(plan);
      await workboard.waitUntilCarrierIdle(p1.id, 3_000);
      const updated = store.tasks.get(plan.id);
      assert.equal(updated.state, 'FAILED');
      assert.equal(updated.reason, KERNEL_DEBUGGER_CANCELED_ZH);
    } finally {
      await runtime.close();
      await core.shutdown();
      bridgeStore.close();
    }
  }));
