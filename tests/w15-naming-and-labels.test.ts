import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bluestacksDisplayTitle } from '../src/shared/bluestacks.js';
import {
  formatDeviceAccountLabel,
  isSyntheticProfileAlias,
  profileDisplayName,
} from '../src/shared/contracts.js';
import { LocalBrowserLabels } from '../src/infrastructure/local-browser-labels.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';
import { SqliteBluestacksRepository } from '../src/infrastructure/bluestacks-store.js';
import {
  isOcrGarbleAccountName,
  isPlaceholderAccountString,
  isSuspiciousOcrDigitLookalike,
  resolveEffectiveMenuAccountName,
  sanitizeMenuCardName,
} from '../src/infrastructure/bluestacks-device/device-identity-and-inspect.js';

test('W15: isSyntheticProfileAlias, profileDisplayName priority, and formatDeviceAccountLabel dedupe', () => {
  const id = '1a761215-0000-4000-8000-000000000001';
  assert.equal(isSyntheticProfileAlias('Chrome 1a761215'), true);
  assert.equal(isSyntheticProfileAlias('  chrome abcdef123456  '), true);
  assert.equal(isSyntheticProfileAlias('用户9'), false);
  assert.equal(isSyntheticProfileAlias('Chrome主号'), false);
  assert.equal(isSyntheticProfileAlias(null), false);

  // non-synthetic alias > browserName > account.name > fallback > friendly short label
  assert.equal(
    profileDisplayName({
      id,
      alias: '主号别名',
      browserName: '用户9',
      account: { name: 'Pwint Nilar' },
    }),
    '主号别名',
  );
  assert.equal(
    profileDisplayName({
      id,
      alias: 'Chrome 1a761215',
      browserName: '用户9',
      account: { name: 'Pwint Nilar' },
    }),
    '用户9',
  );
  assert.equal(
    profileDisplayName({
      id,
      alias: 'Chrome 1a761215',
      browserName: '   ',
      account: { name: 'Pwint Nilar' },
    }),
    'Pwint Nilar',
  );
  assert.equal(
    profileDisplayName({ id, alias: 'Chrome 1a761215', browserName: '' }, '自定义兜底'),
    '自定义兜底',
  );
  assert.equal(
    profileDisplayName({ id, alias: 'Chrome 1a761215', browserName: '' }),
    '浏览器 · 1a761215',
  );

  // formatDeviceAccountLabel deduplicates case-insensitively
  assert.equal(formatDeviceAccountLabel('Pwint Nilar', 'Pwint Nilar'), 'Pwint Nilar');
  assert.equal(formatDeviceAccountLabel('Pwint Nilar', 'pwint nilar'), 'Pwint Nilar');
  assert.equal(formatDeviceAccountLabel('蓝蝶 #19', 'Pwint Nilar'), '蓝蝶 #19 · Pwint Nilar');
  assert.equal(formatDeviceAccountLabel('蓝蝶 #19', ''), '蓝蝶 #19');
  assert.equal(formatDeviceAccountLabel('蓝蝶 #19', null), '蓝蝶 #19');

  // BlueStacks display title avoids raw BlueStacks App Player prefix
  assert.equal(
    bluestacksDisplayTitle({
      alias: '',
      displayName: 'BlueStacks App Player 19',
      instanceKey: 'Pie64_19',
    }),
    '蓝蝶 #19',
  );
});

test('W15: stores expose unified display titles instead of synthetic Chrome aliases, raw BlueStacks App Player, or raw UUIDs', async () => {
  const store = await WorkspaceStore.open(':memory:');
  try {
    const chromeId = randomUUID();
    const unknownProfileId = randomUUID();
    const bsInst = store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_19',
        displayName: 'BlueStacks App Player 19',
        adbPort: 5695,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ])[0];
    assert.ok(bsInst);

    store.ensureProfileOrders([chromeId]);
    store.renameProfile(chromeId, `Chrome ${chromeId.slice(0, 8)}`);
    store.upsertProfileLaunchBindings([
      {
        profileId: chromeId,
        browserKind: 'chrome',
        executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
        userDataDir: 'C:/Users/test/AppData/Local/Google/Chrome/User Data',
        profileDirectory: 'Profile 9',
        browserName: '用户9',
        windowName: 'Chrome · Profile 9',
        verifiedAt: Date.now(),
      },
    ]);
    store.updateProfileAccountCache(chromeId, {
      state: 'logged-in',
      id: '1000123456',
      name: 'Pwint Nilar',
      avatar: null,
    });

    const now = Date.now();
    store.postBumpRecords.insert({
      recordType: 'group_bump',
      carrier: 'browser',
      status: 'success',
      profileId: chromeId,
      accountId: '1000123456',
      accountName: 'Pwint Nilar',
      groupId: '999001',
      groupName: 'Test Group',
      postId: '888001',
      postUrl: 'https://www.facebook.com/groups/999001/posts/888001/',
      liked: true,
      createdAt: now,
    });
    store.postBumpRecords.insert({
      recordType: 'group_bump',
      carrier: 'bluestacks',
      status: 'success',
      profileId: bsInst.id,
      accountId: '',
      accountName: '',
      groupId: '999002',
      groupName: 'BS Group',
      postId: '888002',
      postUrl: 'https://www.facebook.com/groups/999002/posts/888002/',
      liked: true,
      createdAt: now + 10,
    });
    store.postBumpRecords.insert({
      recordType: 'post',
      carrier: 'browser',
      status: 'failed',
      profileId: unknownProfileId,
      accountId: '',
      accountName: '',
      groupId: '999003',
      groupName: 'Missing Profile Group',
      errorReason: '超时',
      createdAt: now + 20,
    });

    const records = store.postBumpRecords.list({ limit: 20 }).records;
    const recChrome = records.find((r) => r.profileId === chromeId);
    const recBs = records.find((r) => r.profileId === bsInst.id);
    const recUnknown = records.find((r) => r.profileId === unknownProfileId);
    assert.equal(recChrome?.windowName, '用户9');
    assert.equal(recBs?.windowName, '蓝蝶 #19');
    assert.equal(recBs?.accountName, '蓝蝶 #19');
    assert.equal(recUnknown?.windowName, `浏览器 · ${unknownProfileId.slice(0, 8)}`);

    store.activityStats.recordDailyActivity({
      carrier: 'browser',
      profileId: unknownProfileId,
      durationMsDelta: 5000,
      likesDelta: 1,
      at: now,
    });
    const statsRows = store.activityStats.queryStats({ groupBy: 'profile' }).rows;
    assert.equal(statsRows.find((r) => r.profileId === chromeId)?.windowName, '用户9');
    assert.equal(statsRows.find((r) => r.profileId === bsInst.id)?.windowName, '蓝蝶 #19');
    assert.equal(
      statsRows.find((r) => r.profileId === unknownProfileId)?.windowName,
      `浏览器 · ${unknownProfileId.slice(0, 8)}`,
    );

    store.groupInviter.recordInvites([
      {
        profileId: chromeId,
        accountId: '1000123456',
        friendId: '2000111222',
        friendName: 'Friend A',
        groupId: '999001',
        invitedAt: now,
      },
      {
        profileId: bsInst.id,
        accountId: '3000111222',
        friendId: '2000111333',
        friendName: 'Friend B',
        groupId: '999002',
        invitedAt: now + 5,
      },
      {
        profileId: unknownProfileId,
        accountId: '4000111222',
        friendId: '2000111444',
        friendName: 'Friend C',
        groupId: '999003',
        invitedAt: now + 8,
      },
    ]);
    const inviterRows = store.groupInviter.queryEnrichedLogs({ limit: 20 }).records;
    assert.equal(inviterRows.find((r) => r.profileId === chromeId)?.windowName, '用户9');
    assert.equal(inviterRows.find((r) => r.profileId === bsInst.id)?.windowName, '蓝蝶 #19');
    assert.equal(
      inviterRows.find((r) => r.profileId === unknownProfileId)?.windowName,
      `浏览器 · ${unknownProfileId.slice(0, 8)}`,
    );
  } finally {
    await store.close();
  }
});

test('W15: LocalBrowserLabels preserves valid labels & bindings when scan encounters readFailed (EBUSY)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'w15-labels-retain-'));
  const id = randomUUID();
  const idBound = randomUUID();
  const extension = 'a'.repeat(32);
  let now = 0;
  let simulateEbusy = false;
  let ebusyHits = 0;
  const storage = path.join(root, 'Profile 2', 'Local Extension Settings', extension);
  try {
    await mkdir(storage, { recursive: true });
    await writeFile(path.join(storage, '000001.log'), `profileId:${id}`);
    await writeFile(
      path.join(root, 'Local State'),
      JSON.stringify({ profile: { info_cache: { 'Profile 2': { name: '用户9' } } } }),
    );

    const labels = new LocalBrowserLabels(
      [extension],
      [root],
      () => now,
      { chrome: [] },
      async (location, size) => {
        if (simulateEbusy) {
          ebusyHits++;
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
        const { readFile } = await import('node:fs/promises');
        const buf = await readFile(location);
        return buf.subarray(0, size);
      },
    );

    // 1. Initial scan succeeds and caches label '用户9' (no executablePath so binding stays missing -> eligible for rescan)
    await labels.refresh([id]);
    assert.equal(labels.name(id), '用户9');
    assert.equal(labels.binding(id), undefined);

    // Hydrate a binding without a label (empty browserName) so needsScan is true and we also verify binding preservation
    labels.hydrateBindings(
      [
        {
          profileId: idBound,
          browserKind: 'chrome',
          executablePath: 'C:/chrome.exe',
          userDataDir: root,
          profileDirectory: 'Profile 2',
          browserName: '',
          windowName: 'Chrome · Profile 2',
          verifiedAt: 1,
        },
      ],
      new Set([idBound]),
    );
    assert.ok(labels.binding(idBound));

    // 2. Simulate EBUSY read failure during forced rescan -> must preserve label AND binding
    simulateEbusy = true;
    now += 150_000;
    await labels.refresh([id, idBound], { forceMissingBindings: true });
    assert.ok(ebusyHits > 0);
    assert.equal(labels.name(id), '用户9');
    assert.ok(labels.binding(idBound));

    // 3. When read succeeds cleanly (no readFailed) and ID is genuinely gone, delete stale label/binding
    simulateEbusy = false;
    await writeFile(path.join(storage, '000001.log'), 'no-matching-profile-id');
    now += 150_000;
    await labels.refresh([id, idBound], { forceMissingBindings: true });
    assert.equal(labels.name(id), undefined);
    assert.equal(labels.binding(idBound), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('W15: BlueStacks OCR garble guard rejects mixed-script garble (G 屙) and digit lookalikes (Yadanar 00) without overwriting valid stored accountName', () => {
  assert.equal(isOcrGarbleAccountName('G 屙'), true);
  assert.equal(isOcrGarbleAccountName('A 艹'), true);
  assert.equal(isOcrGarbleAccountName('G'), true);
  assert.equal(isOcrGarbleAccountName('12#'), true);
  assert.equal(isOcrGarbleAccountName('Yadanar Oo'), false);
  assert.equal(isOcrGarbleAccountName('Pwint Nilar'), false);
  assert.equal(isOcrGarbleAccountName('恩典小组'), false);
  assert.equal(isOcrGarbleAccountName('Thu'), false);

  assert.equal(sanitizeMenuCardName('G 屙'), '');
  assert.equal(sanitizeMenuCardName('Yadanar Oo | 查看你的主页'), 'Yadanar Oo');
  assert.equal(isPlaceholderAccountString('G 屙'), true);

  assert.equal(isSuspiciousOcrDigitLookalike('Yadanar 00', 'Yadanar Oo'), true);
  assert.equal(isSuspiciousOcrDigitLookalike('Page B', 'Page A'), false);
  assert.equal(isPlaceholderAccountString('Yadanar 00', undefined, undefined, 'Yadanar Oo'), true);

  // Stored valid accountName 'Yadanar Oo' is never overwritten by 'G 屙' or 'Yadanar 00'
  assert.equal(
    resolveEffectiveMenuAccountName({
      cleanName: 'G 屙',
      storedAccountName: 'Yadanar Oo',
    }),
    'Yadanar Oo',
  );
  assert.equal(
    resolveEffectiveMenuAccountName({
      cleanName: 'Yadanar 00',
      expectedHint: 'Yadanar Oo',
      storedAccountName: 'Yadanar Oo',
    }),
    'Yadanar Oo',
  );
  assert.equal(
    resolveEffectiveMenuAccountName({
      cleanName: 'Yadanar 00',
      expectedHint: 'Yadanar 00',
      storedAccountName: 'Yadanar Oo',
    }),
    'Yadanar Oo',
  );
  // Real account switch to another clean name still works
  assert.equal(
    resolveEffectiveMenuAccountName({
      cleanName: 'Mawi Lee',
      storedAccountName: 'Yadanar Oo',
    }),
    'Mawi Lee',
  );

  // Verify DB instance preservation helper behavior on repo
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteBluestacksRepository(db, {
      isAvailable: () => false,
      encryptBatch: (v) => [...v],
      decryptBatch: (v) => [...v],
    });
    const inst = repo.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_7',
        displayName: 'BlueStacks App Player 7',
        adbPort: 5565,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ])[0];
    assert.ok(inst);
    const saved = repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61580000123456',
      accountName: 'Yadanar Oo',
      numericAccountId: '61580000123456',
      identityType: 'personal',
      fbWidth: 900,
      fbHeight: 1600,
    });
    const resolved = resolveEffectiveMenuAccountName({
      cleanName: sanitizeMenuCardName('G 屙'),
      storedAccountName: saved.accountName,
      displayName: saved.displayName,
      serial: saved.serial,
    });
    assert.equal(resolved, 'Yadanar Oo');
  } finally {
    db.close();
  }
});
