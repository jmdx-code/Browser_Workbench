import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromeKernelBackend } from '../extension/kernel-backend.js';
import { KernelJournal } from '../src/application/kernel-journal.js';
import { MemoryKernelStorage } from './fixtures/kernel-storage.js';

interface MockTabRecord {
  id: number;
  windowId: number;
  url: string;
}

test('BUG-02: agent-browser clears stale UNKNOWN rows and accepts blank create fast without 5s poll', async () => {
  const originalChrome = Reflect.get(globalThis, 'chrome');
  const tabs: MockTabRecord[] = [];
  let nextTabId = 41;

  Reflect.set(globalThis, 'chrome', {
    tabs: {
      create: async (opts: { url?: string }) => {
        const created = { id: nextTabId++, windowId: 1, url: opts.url ?? 'about:blank' };
        tabs.push(created);
        return created;
      },
      query: async () => tabs.map((t) => ({ id: t.id, windowId: t.windowId, url: t.url })),
      remove: async (tabId: number) => {
        const idx = tabs.findIndex((t) => t.id === tabId);
        if (idx < 0) throw Error(`No tab with id: ${tabId}`);
        tabs.splice(idx, 1);
      },
    },
    windows: {
      update: async () => ({}),
    },
    debugger: {
      getTargets: async () =>
        tabs.map((t) => ({
          id: `target-${t.id}`,
          tabId: t.id,
          type: 'page',
          url: '',
        })),
      sendCommand: async () => ({}),
      detach: async () => {},
    },
  });

  try {
    const journal = new KernelJournal(new MemoryKernelStorage());
    await journal.initialize(randomUUID(), randomUUID());
    const staleId = randomUUID();
    await journal.prepareTab(staleId, 'https://translate.google.com/');
    await journal.tabState(staleId, 'UNKNOWN', 'CREATE_RESULT_UNKNOWN');

    const backend = new ChromeKernelBackend(
      journal,
      () => true,
      'agent-browser',
      () => true,
    );
    const started = Date.now();
    const ownershipId = randomUUID();
    const res = await backend.create('about:blank', ownershipId, false);
    const elapsedMs = Date.now() - started;

    assert.equal(res.tabId, 41);
    assert.ok(elapsedMs < 1_000, `expected fast about:blank accept, got ${elapsedMs}ms`);

    const snap = await journal.snapshot();
    const staleRow = snap.tabs.find((r) => r.ownershipId === staleId);
    const newRow = snap.tabs.find((r) => r.ownershipId === ownershipId);
    assert.equal(staleRow?.state, 'LOST');
    assert.equal(staleRow?.reason, 'AGENT_BROWSER_STALE_CREATE_CLEARED');
    assert.equal(newRow?.state, 'READY');
    assert.ok(newRow?.proof, 'new agent-browser blank tab should hold proof');
  } finally {
    Reflect.set(globalThis, 'chrome', originalChrome);
  }
});

test('BUG-02: create catch marks already-gone tab CLOSED while facebook-task keeps UNKNOWN review gate', async () => {
  const originalChrome = Reflect.get(globalThis, 'chrome');
  let nextTabId = 71;

  Reflect.set(globalThis, 'chrome', {
    tabs: {
      create: async (opts: { url?: string }) => ({
        id: nextTabId++,
        windowId: 1,
        url: opts.url ?? 'about:blank',
      }),
      query: async () => [],
      remove: async (tabId: number) => {
        throw Error(`No tab with id: ${tabId}.`);
      },
    },
    windows: {
      update: async () => ({}),
    },
    debugger: {
      getTargets: async () => [
        {
          id: 'target-71',
          tabId: 71,
          type: 'devtools',
          url: 'about:blank',
        },
      ],
      sendCommand: async () => ({}),
      detach: async () => {},
    },
  });

  try {
    const journal = new KernelJournal(new MemoryKernelStorage());
    await journal.initialize(randomUUID(), randomUUID());
    const agentBackend = new ChromeKernelBackend(
      journal,
      () => true,
      'agent-browser',
      () => true,
    );

    const abortedId = randomUUID();
    await assert.rejects(
      agentBackend.create('about:blank', abortedId, false),
      /KERNEL_TARGET_IDENTITY_MISSING/,
    );
    const afterAbort = await journal.snapshot();
    const abortedRow = afterAbort.tabs.find((r) => r.ownershipId === abortedId);
    assert.equal(abortedRow?.state, 'CLOSED');
    assert.equal(abortedRow?.reason, 'CREATE_ABORTED_CLEANED');

    const fbJournal = new KernelJournal(new MemoryKernelStorage());
    await fbJournal.initialize(randomUUID(), randomUUID());
    const fbStale = randomUUID();
    await fbJournal.prepareTab(fbStale, 'https://www.facebook.com/');
    await fbJournal.tabState(fbStale, 'UNKNOWN', 'CREATE_RESULT_UNKNOWN');

    const fbBackend = new ChromeKernelBackend(
      fbJournal,
      () => true,
      'facebook-task',
      () => true,
    );
    await assert.rejects(
      fbBackend.create('https://www.facebook.com/', randomUUID(), false),
      /KERNEL_TAB_CREATE_REVIEW_REQUIRED/,
    );
  } finally {
    Reflect.set(globalThis, 'chrome', originalChrome);
  }
});

test('AC-1/AC-2/AC-3/AC-4: agent-browser joins Workbench tab group, adopts/releases user tab without closing, and closes ephemeral tabs on stop', async () => {
  const originalChrome = Reflect.get(globalThis, 'chrome');
  interface RichTab {
    id: number;
    windowId: number;
    groupId: number;
    url: string;
    active: boolean;
  }
  const tabs: RichTab[] = [
    { id: 10, windowId: 1, groupId: 500, url: 'https://www.facebook.com/', active: true },
    {
      id: 22,
      windowId: 1,
      groupId: -1,
      url: 'https://notebooklm.google.com/notebook/0bfbca5c-adb6-4a67-8741-635d3dfe095f',
      active: false,
    },
  ];
  const groups: Array<{ id: number; windowId: number; title?: string; color?: string }> = [
    { id: 500, windowId: 1, title: '浏览器工作台', color: 'grey' },
  ];
  const mainStorage: Record<string, unknown> = {
    workbenchWorkspaceMainPageV1: {
      version: 1,
      proof: {
        ownershipId: randomUUID(),
        profileId: randomUUID(),
        browserSessionEpoch: randomUUID(),
        tabId: 10,
        targetId: 'target-10',
      },
      windowId: 1,
      groupId: 500,
    },
  };
  let nextTabId = 60;
  let detachedCount = 0;

  Reflect.set(globalThis, 'chrome', {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: mainStorage[k] }),
        set: async (obj: Record<string, unknown>) => {
          Object.assign(mainStorage, obj);
        },
      },
    },
    tabs: {
      get: async (tabId: number) => {
        const t = tabs.find((row) => row.id === tabId);
        if (!t) throw Error(`No tab with id: ${tabId}`);
        return { ...t };
      },
      create: async (opts: { url?: string; windowId?: number; active?: boolean }) => {
        const created: RichTab = {
          id: nextTabId++,
          windowId: opts.windowId ?? 1,
          groupId: -1,
          url: opts.url ?? 'about:blank',
          active: Boolean(opts.active),
        };
        tabs.push(created);
        return { ...created };
      },
      query: async (q: { groupId?: number }) =>
        tabs
          .filter((t) => q.groupId === undefined || t.groupId === q.groupId)
          .map((t) => ({ ...t })),
      group: async (opts: { tabIds: number[]; groupId?: number }) => {
        const gid = opts.groupId ?? 900;
        if (!groups.some((g) => g.id === gid)) {
          groups.push({ id: gid, windowId: 1 });
        }
        for (const id of opts.tabIds) {
          const found = tabs.find((t) => t.id === id);
          if (found) found.groupId = gid;
        }
        return gid;
      },
      update: async (tabId: number, patch: { active?: boolean }) => {
        const found = tabs.find((t) => t.id === tabId);
        if (found && patch.active !== undefined) found.active = patch.active;
        return found ?? {};
      },
      remove: async (tabId: number) => {
        const idx = tabs.findIndex((t) => t.id === tabId);
        if (idx < 0) throw Error(`No tab with id: ${tabId}`);
        tabs.splice(idx, 1);
      },
    },
    windows: {
      get: async (windowId: number) => ({ id: windowId, state: 'normal', focused: true }),
      update: async () => ({}),
    },
    tabGroups: {
      query: async () => groups.map((g) => ({ ...g })),
      update: async (groupId: number, patch: { title?: string; color?: string }) => {
        const g = groups.find((row) => row.id === groupId);
        if (g) Object.assign(g, patch);
        return g ?? { id: groupId };
      },
    },
    debugger: {
      getTargets: async () =>
        tabs.map((t) => ({
          id: `target-${t.id}`,
          tabId: t.id,
          type: 'page',
          url: t.url,
          title: 'Mock',
          attached: false,
        })),
      attach: async () => {},
      sendCommand: async (source: { tabId?: number }, method: string) => {
        if (method === 'Target.getTargetInfo') {
          const found = tabs.find((t) => t.id === source.tabId);
          return {
            targetInfo: {
              targetId: `target-${source.tabId ?? 0}`,
              type: 'page',
              title: 'Mock',
              url: found?.url ?? 'about:blank',
              attached: true,
            },
          };
        }
        return {};
      },
      detach: async () => {
        detachedCount++;
      },
    },
  });

  try {
    const journal = new KernelJournal(new MemoryKernelStorage());
    const mainProof = (
      mainStorage.workbenchWorkspaceMainPageV1 as {
        proof: { profileId: string; browserSessionEpoch: string };
      }
    ).proof;
    await journal.initialize(mainProof.profileId, mainProof.browserSessionEpoch);

    const backend = new ChromeKernelBackend(
      journal,
      () => true,
      'agent-browser',
      () => true,
    );

    // 1. Refuse adopting facebook-task WorkspaceMainPage (tab 10)
    await assert.rejects(backend.adoptBrowserTab({ tabId: 10 }), /KERNEL_TAB_ADOPTION_REJECTED/);

    // 2. Adopt user's open NotebookLM tab (tab 22) -> placed in Workbench group, WorkspaceMainPage untouched
    const adopted = await backend.adoptBrowserTab({
      urlMatch: 'notebooklm.google.com/notebook/0bfbca5c',
    });
    assert.equal(adopted.tabId, 22);
    assert.equal(tabs.find((t) => t.id === 22)?.groupId, 500);
    assert.equal(
      (mainStorage.workbenchWorkspaceMainPageV1 as { proof: { tabId: number } }).proof.tabId,
      10,
    );

    // 3. Attach then releaseTab(22) -> detaches, marks LOST, keeps tab 22 open in Chrome!
    await backend.attach(22);
    await backend.releaseTab(22);
    assert.equal(detachedCount, 1);
    assert.ok(
      tabs.some((t) => t.id === 22),
      'adopted user tab must stay open after releaseTab',
    );
    const snapAfterRelease = await journal.snapshot();
    assert.equal(
      snapAfterRelease.tabs.filter((r) => r.state === 'READY').length,
      0,
      'releaseTab must leave zero READY rows in journal',
    );

    // 4. Create 1 ephemeral tab (60) + 1 keepTabOpen tab (61) -> both join group 500
    const ephOwnership = randomUUID();
    const keptOwnership = randomUUID();
    const eph = await backend.create('about:blank', ephOwnership, false, false);
    const kept = await backend.create(
      'https://aistudio.google.com/prompts/new_chat',
      keptOwnership,
      false,
      true,
    );
    assert.equal(eph.tabId, 60);
    assert.equal(kept.tabId, 61);
    assert.equal(tabs.find((t) => t.id === 60)?.groupId, 500);
    assert.equal(tabs.find((t) => t.id === 61)?.groupId, 500);

    // 5. cleanupAgentTabsOnStop closes ONLY ephemeral tab (60) and detaches kept tab (61) as LOST
    await backend.cleanupAgentTabsOnStop();
    assert.equal(
      tabs.some((t) => t.id === 60),
      false,
      'ephemeral tab 60 must be closed on stop',
    );
    assert.equal(
      tabs.some((t) => t.id === 61),
      true,
      'keepTabOpen tab 61 must survive stop',
    );
    const finalSnap = await journal.snapshot();
    assert.equal(finalSnap.tabs.find((r) => r.ownershipId === ephOwnership)?.state, 'CLOSED');
    assert.equal(finalSnap.tabs.find((r) => r.ownershipId === keptOwnership)?.state, 'LOST');
    assert.equal(
      finalSnap.tabs.filter((r) => r.state === 'READY').length,
      0,
      'no READY agent-browser rows remain to collide with facebook-task',
    );
  } finally {
    Reflect.set(globalThis, 'chrome', originalChrome);
  }
});

test('KernelJournal rescues and clamps >4096 char URLs on initialize and adoptExistingTab', async () => {
  const profileId = randomUUID();
  const epoch = randomUUID();
  const longUrl = `https://accounts.google.com/v3/signin?continue=${'a'.repeat(5000)}`;
  const storage = new MemoryKernelStorage();
  await storage.write({
    version: 2,
    profileId,
    browserSessionEpoch: epoch,
    operations: [],
    tabs: [
      {
        ownershipId: randomUUID(),
        url: longUrl,
        state: 'LOST',
        proof: null,
        reason: 'AGENT_BROWSER_DETACHED',
      },
    ],
  } as never);

  const journal = new KernelJournal(storage);
  await journal.initialize(profileId, epoch);
  const initSnap = await journal.snapshot();
  assert.equal(initSnap.tabs[0]?.url.length, 4096);

  const ownershipId = randomUUID();
  await journal.adoptExistingTab(
    {
      ownershipId,
      profileId,
      browserSessionEpoch: epoch,
      tabId: 88,
      targetId: 'target-88',
    },
    longUrl,
  );
  const afterAdopt = await journal.snapshot();
  const adoptedRow = afterAdopt.tabs.find((r) => r.ownershipId === ownershipId);
  assert.equal(adoptedRow?.url.length, 4096);
});
