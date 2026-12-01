import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GoogleSheetsService } from '../dist/src/application/google-sheets-service.js';
import { Workboard } from '../dist/src/application/workboard.js';
import { trySharePostToStory } from '../dist/src/infrastructure/bluestacks-device/story-share-helper.js';
import { deterministicBluestacksId } from '../dist/src/infrastructure/bluestacks-store.js';
import { SqliteGoogleSheetsRepository } from '../dist/src/infrastructure/google-sheets-store.js';
import {
  attachBumperDailyRiskChecker,
  canAttemptBumperStoryShare,
} from '../dist/src/infrastructure/group-bumper/bumper-post-flow.js';
import {
  WorkspaceStore,
  workspaceSchemaVersion,
} from '../dist/src/infrastructure/workspace-store.js';
import {
  DailyRiskLimitOverrideSchema,
  DailyRiskLimitSettingsSchema,
} from '../dist/src/shared/daily-risk-limits.js';
import { BumperSettings } from '../dist/src/shared/group-bumper.js';

const uid = () => randomUUID();
const SPREADSHEET_ID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=101`;

function makeOAuthStub() {
  const statusObj = {
    hasCredentials: true,
    clientIdHint: 'chaos',
    authorized: true,
    authorizedEmail: 'chaos@example.com',
    scopes: [],
    pendingAuthUrl: null,
    pendingAuthStartedAt: null,
    lastError: null,
  };
  return {
    status: async () => statusObj,
    importCredentialsJson: async () => statusObj,
    startAuthSession: async () => ({ authUrl: 'https://example.com', status: statusObj }),
    completeManualAuth: async () => statusObj,
    revokeAuth: async () => ({ ...statusObj, authorized: false }),
    getValidAccessToken: async () => 'tok',
    shutdown: async () => {},
  };
}

function makeImageHostStub() {
  return {
    uploadDataUrlOrUrl: async ({ filenameHint }) => ({
      remoteUrl: `https://i.gyazo.com/${filenameHint}.png`,
      host: 'gyazo',
      cached: false,
    }),
    testUpload: async () => ({ remoteUrl: 'https://i.gyazo.com/test.png', host: 'gyazo' }),
  };
}

async function runStorm1() {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const rec = repo.createLink({
      kind: 'post_records',
      title: 'Chaos Records',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'ChaosBook',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: 'CHAOS-PC-1',
        bumperProfileGroupIds: ['grp-chaos-1', 'grp-chaos-2'],
        groupBumpMode: 'page_group_feed',
        groupFallbackToDirect: false,
        pageBumpMode: 'direct',
        pageFallbackToDirect: false,
        useSeparatePageComments: true,
        commentPool: ['GC1', 'GC2', 'GC3'],
        pageCommentPool: ['PC1', 'PC2', 'PC3'],
        bumperSettings: {
          maxLikesPerPost: 9,
          likeProbability: 88,
          consumeCommentOnUse: true,
          shareToStoryProbability: 17,
        },
        pageBumperSettings: {
          maxLikesPerPost: 6,
          likeProbability: 92,
          consumeCommentOnUse: true,
          shareToStoryProbability: 23,
        },
      },
    });
    const sched = repo.createLink({
      kind: 'post_schedule',
      title: 'Chaos Schedule',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'ChaosBook',
      sheetId: 102,
      sheetName: '排贴表',
      spreadsheetUrl: SPREADSHEET_URL,
      scheduleConfig: {
        enabled: true,
        targetRecordLinkId: rec.id,
        executionCarrier: 'bluestacks',
        pollIntervalMinutes: 5,
      },
    });
    const svc = new GoogleSheetsService(repo, {
      workspace: {
        snapshot: async () => ({
          schemaVersion: 1,
          groups: [],
          profiles: [],
          combinations: [],
          records: [],
          support: { activeTasks: 0, queuedTasks: 0, runningTargets: [], lastError: null },
        }),
      },
      groupBumper: {
        state: async () => ({
          groups: [],
          pages: [],
          settings: BumperSettings.parse({}),
          comments: [],
          total: 0,
          running: false,
          statusText: '',
          profileCounts: {},
        }),
      },
      oauth: makeOAuthStub(),
      sheetsApi: {},
      imageHost: makeImageHostStub(),
    });

    const ops = [];
    for (let i = 0; i < 200; i++) {
      const mod = i % 5;
      if (mod === 0) {
        ops.push(svc.syncMaxConcurrency(8 + (i % 7), 4 + (i % 3)));
      } else if (mod === 1) {
        ops.push(
          Promise.resolve().then(() =>
            repo.updateLink({
              id: rec.id,
              recordsConfig: { commentPool: [`GC-${i}`, 'GC-TAIL'] },
            }),
          ),
        );
      } else if (mod === 2) {
        ops.push(
          Promise.resolve().then(() =>
            repo.updateLink({
              id: rec.id,
              recordsConfig: { pageCommentPool: [`PC-${i}`, 'PC-TAIL'] },
            }),
          ),
        );
      } else if (mod === 3) {
        ops.push(
          Promise.resolve().then(() =>
            repo.updateLink({
              id: rec.id,
              recordsConfig: { bumperSettings: { maxPostAgeHours: 24 + (i % 48) } },
            }),
          ),
        );
      } else {
        ops.push(
          Promise.resolve().then(() =>
            repo.updateLink({
              id: sched.id,
              scheduleConfig: { pollIntervalMinutes: 2 + (i % 10) },
            }),
          ),
        );
      }
    }
    await Promise.all(ops);

    const finalRec = repo.getLink(rec.id);
    const finalSched = repo.getLink(sched.id);
    assert.ok(finalRec?.recordsConfig);
    assert.equal(finalRec.recordsConfig.enabled, true);
    assert.equal(finalRec.recordsConfig.machineName, 'CHAOS-PC-1');
    assert.deepEqual(finalRec.recordsConfig.bumperProfileGroupIds, ['grp-chaos-1', 'grp-chaos-2']);
    assert.equal(finalRec.recordsConfig.groupBumpMode, 'page_group_feed');
    assert.equal(finalRec.recordsConfig.groupFallbackToDirect, false);
    assert.equal(finalRec.recordsConfig.pageBumpMode, 'direct');
    assert.equal(finalRec.recordsConfig.pageFallbackToDirect, false);
    assert.equal(finalRec.recordsConfig.useSeparatePageComments, true);
    assert.equal(finalRec.recordsConfig.bumperSettings.maxLikesPerPost, 9);
    assert.equal(finalRec.recordsConfig.bumperSettings.shareToStoryProbability, 17);
    assert.equal(finalRec.recordsConfig.pageBumperSettings.maxLikesPerPost, 6);
    assert.equal(finalRec.recordsConfig.pageBumperSettings.shareToStoryProbability, 23);

    assert.ok(finalSched?.scheduleConfig);
    assert.equal(finalSched.scheduleConfig.enabled, true);
    assert.equal(finalSched.scheduleConfig.targetRecordLinkId, rec.id);
    assert.equal(finalSched.scheduleConfig.executionCarrier, 'bluestacks');
  } finally {
    db.close();
  }
}

async function runStorm2() {
  const store = await WorkspaceStore.open(':memory:');
  try {
    const now = Date.now();
    const profileIds = Array.from({ length: 50 }, () => uid());
    store.ensureProfileOrders(profileIds);
    const overrides = {};
    for (let i = 0; i < profileIds.length; i++) {
      const pid = profileIds[i];
      store.updateProfileAccountCache(pid, {
        id: `10009000${String(i).padStart(4, '0')}`,
        name: `Storm2-User-${i}`,
        state: 'logged-in',
        avatar: null,
      });
      overrides[pid] = DailyRiskLimitOverrideSchema.parse({ dailyMaxBumps: 30 + i });
      assert.deepEqual(Object.keys(overrides[pid]), ['dailyMaxBumps']);
    }
    const savedRisk = store.activityStats.saveBrowserRiskLimits({
      ...DailyRiskLimitSettingsSchema.parse({}),
      perTargetOverrides: overrides,
    });
    for (let i = 0; i < profileIds.length; i++) {
      assert.deepEqual(savedRisk.perTargetOverrides[profileIds[i]], { dailyMaxBumps: 30 + i });
    }

    // Mix bumper story_shared=1 + active story_shares concurrently across 50 targets
    await Promise.all(
      profileIds.map(async (pid, i) => {
        const bumperCount = i % 4; // 0..3
        const activeCount = 5 - bumperCount; // total = 5 for every target
        for (let b = 0; b < bumperCount; b++) {
          store.postBumpRecords.insert({
            recordType: 'group_bump',
            carrier: 'browser',
            status: 'success',
            profileId: pid,
            accountId: `10009000${String(i).padStart(4, '0')}`,
            accountName: `Storm2-User-${i}`,
            groupId: `g-${b}`,
            groupName: `G-${b}`,
            pageId: `pg-${b}`,
            pageName: `PG-${b}`,
            postId: `p-${i}-${b}`,
            postUrl: `https://www.facebook.com/groups/g-${b}/posts/${i}${b}/`,
            liked: true,
            storyShared: true,
            createdAt: now,
          });
        }
        if (activeCount > 0) {
          store.activityStats.recordDailyActivity({
            carrier: 'browser',
            profileId: pid,
            accountId: `10009000${String(i).padStart(4, '0')}`,
            storySharesDelta: activeCount,
            at: now,
          });
        }
      }),
    );

    const usage = store.activityStats.browserDailyUsage(now);
    assert.equal(usage.totalStoryShares, 250);
    for (const pid of profileIds) {
      assert.equal(usage.perTarget[pid]?.storySharesToday, 5);
      const chk = store.activityStats.checkBrowserRiskLimit(pid, 'story-share', now);
      assert.equal(chk.allowed, false);
    }

    // Page identity hard block (Chrome + BlueStacks) = 0 shares
    const pageSession = { getPage: () => ({ evaluate: async () => true }) };
    const pageStats = {
      groupsEntered: 0,
      skippedGroups: 0,
      expectedGroupSkips: 0,
      lastGroupError: '',
      matchedAuthorPosts: 0,
      filteredByAgePosts: 0,
      skippedByQuotaPosts: 0,
      sessionBumped: 0,
      quotaReached: false,
      commentRestrictedInSession: false,
      consecutiveUnconfirmed: 0,
    };
    attachBumperDailyRiskChecker(pageStats, (id, k) =>
      store.activityStats.checkBrowserRiskLimit(id, k, now),
    );
    const gate = await canAttemptBumperStoryShare({
      profileId: profileIds[0],
      session: pageSession,
      stats: pageStats,
    });
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'page_identity_unsupported');

    let bsTaps = 0;
    const bsRes = await trySharePostToStory({
      inst: { identityType: 'page' },
      ops: { tap: async () => bsTaps++ },
      shareBounds: { x1: 600, y1: 1200, x2: 880, y2: 1260, w: 280, h: 60, cx: 740, cy: 1230 },
      shareState: { enabled: true, probability: 100, limitHit: false },
      skipProbabilityRoll: true,
    });
    assert.equal(bsRes, false);
    assert.equal(bsTaps, 0);
  } finally {
    await store.close();
  }
}

async function runStorm3() {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-w10-chaos-v64-'));
  const dbPath = path.join(dir, 'v64.sqlite');
  try {
    const store1 = await WorkspaceStore.open(dbPath);
    const pOv = uid();
    store1.ensureProfileOrders([pOv]);
    const rec = store1.googleSheets.createLink({
      kind: 'post_records',
      title: 'v64-rec',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        bumperSettings: { shareToStoryProbability: 0, maxLikesPerPost: 25 },
        pageBumperSettings: { shareToStoryProbability: 45, maxLikesPerPost: 15 },
      },
    });
    await store1.close();

    const raw = new DatabaseSync(dbPath);
    const bsOv = deterministicBluestacksId('Pie64_chaos_v64');
    raw.exec(`
      UPDATE browser_risk_limit_settings
      SET body = '${JSON.stringify({
        enabled: false,
        dailyMaxTotalActions: 60,
        dailyMaxBumps: 30,
        dailyMaxPosts: 10,
        dailyMaxInvites: 20,
        dailyMaxActiveLikes: 25,
        dailyMaxStoryShares: 2,
        perTargetOverrides: { [pOv]: { dailyMaxPosts: 9 } },
      })}'
      WHERE id = 1;
      UPDATE bluestacks_settings
      SET risk_limit_settings = '${JSON.stringify({
        enabled: false,
        dailyMaxTotalActions: 60,
        dailyMaxBumps: 30,
        dailyMaxPosts: 10,
        dailyMaxInvites: 20,
        dailyMaxActiveLikes: 25,
        dailyMaxStoryShares: 2,
        perInstanceOverrides: { [bsOv]: { dailyMaxBumps: 18 } },
      })}',
          bumper_settings = '{"shareToStoryProbability":0}',
          page_bumper_settings = '{"shareToStoryProbability":0}'
      WHERE id = 1;
      UPDATE group_inviter_settings SET invites_per_group = 30 WHERE id = 1;
      UPDATE group_bumper_settings SET body = '{"shareToStoryProbability":0}' WHERE id = 1;
      UPDATE page_bumper_settings SET value = '{"shareToStoryProbability":22}' WHERE id = 1;
      PRAGMA user_version = 64;
    `);
    raw.close();

    // First upgrade v64 -> v65
    const store2 = await WorkspaceStore.open(dbPath);
    await store2.close();

    // Reopen to confirm idempotency & zero FK issues
    const store3 = await WorkspaceStore.open(dbPath);
    try {
      const ro = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(ro.prepare('PRAGMA user_version').get().user_version, 65);
        assert.equal(workspaceSchemaVersion, 65);
        assert.deepEqual(ro.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        ro.close();
      }
      const br = store3.activityStats.getBrowserRiskLimits();
      assert.equal(br.enabled, false);
      assert.equal(br.dailyMaxTotalActions, 200);
      assert.equal(br.dailyMaxBumps, 50);
      assert.equal(br.dailyMaxPosts, 50);
      assert.equal(br.dailyMaxInvites, 300);
      assert.equal(br.dailyMaxActiveLikes, 50);
      assert.equal(br.dailyMaxStoryShares, 5);
      assert.deepEqual(br.perTargetOverrides[pOv], { dailyMaxPosts: 9 });

      const bs = store3.bluestacks.savedSettings();
      assert.equal(bs.riskLimitSettings.enabled, false);
      assert.equal(bs.riskLimitSettings.dailyMaxTotalActions, 200);
      assert.equal(bs.riskLimitSettings.dailyMaxStoryShares, 5);
      assert.deepEqual(bs.riskLimitSettings.perInstanceOverrides[bsOv], { dailyMaxBumps: 18 });
      assert.equal(bs.bumperSettings.shareToStoryProbability, 10);
      assert.equal(bs.pageBumperSettings.shareToStoryProbability, 10);

      assert.equal(store3.groupInviter.getSettings().invitesPerGroup, 50);
      assert.equal(store3.groupBumper.settings().shareToStoryProbability, 10);
      assert.equal(store3.groupBumper.pageSettings().shareToStoryProbability, 22);

      const recAfter = store3.googleSheets.getLink(rec.id);
      assert.equal(recAfter?.recordsConfig?.bumperSettings.shareToStoryProbability, 10);
      assert.equal(recAfter?.recordsConfig?.pageBumperSettings.shareToStoryProbability, 45);
    } finally {
      await store3.close();
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

async function runStorm4() {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const rec = repo.createLink({
      kind: 'post_records',
      title: 'Storm4 Records',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: 'PC-STORM4',
        bumperProfileGroupIds: ['g-s4'],
        groupBumpMode: 'time_sort',
        groupFallbackToDirect: false,
        pageBumpMode: 'page_timeline',
        pageFallbackToDirect: true,
        useSeparatePageComments: true,
        commentPool: ['Grp1', 'Grp2', 'Grp3'],
        pageCommentPool: ['Pg1', 'Pg2'],
        bumperSettings: {
          maxLikesPerPost: 3,
          dailyMaxLikesPerAccount: 100,
          maxConcurrentProfiles: 20,
          maxPostAgeHours: 72,
        },
        pageBumperSettings: {
          maxLikesPerPost: 2,
          dailyMaxLikesPerAccount: 100,
          maxConcurrentProfiles: 20,
          maxPostAgeHours: 72,
        },
      },
    });

    const gridRows = [
      ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '贴文编号', 'PC-STORM4'],
    ];
    for (let i = 0; i < 30; i++) {
      const isPage = i % 2 === 1;
      gridRows.push([
        '2026-12-01 10:00',
        isPage ? '-' : `111000${i}`,
        isPage ? '专页时间线' : `Group-${i}`,
        `222000${i}`,
        `Page-${i}`,
        isPage
          ? `https://www.facebook.com/222000${i}/posts/${800000 + i}/`
          : `https://www.facebook.com/groups/111000${i}/posts/${800000 + i}/`,
        `S4-${String(i).padStart(2, '0')}`,
        '0',
      ]);
    }

    const profiles = Array.from({ length: 20 }, (_, i) => ({
      id: `s4-p-${i}`,
      alias: `Worker-${i}`,
      browserName: `Worker-${i}`,
      groupId: 'g-s4',
      order: i,
      online: true,
      phase: 'READY',
      synced: true,
      unresolved: 0,
      extensionVersion: '0.3.92',
      capabilities: [],
      account: { state: 'logged-in', id: `1000800${i}`, name: `W${i}`, avatar: null },
    }));

    const bumpCallsByCode = new Map();
    let simulateFirstPostFailure = true;
    const svc = new GoogleSheetsService(repo, {
      workboard: new Workboard({ browserConcurrency: 20, bluestacksConcurrency: 10 }),
      workspace: {
        snapshot: async () => ({
          schemaVersion: 1,
          groups: [],
          profiles,
          combinations: [],
          records: [],
          support: { activeTasks: 0, queuedTasks: 0, runningTargets: [], lastError: null },
        }),
      },
      groupBumper: {
        state: async () => ({
          groups: [],
          pages: [],
          settings: BumperSettings.parse({}),
          comments: [],
          total: 0,
          running: false,
          statusText: '',
          profileCounts: {},
        }),
      },
      oauth: makeOAuthStub(),
      sheetsApi: {
        getSpreadsheetMeta: async () => ({
          spreadsheetId: SPREADSHEET_ID,
          title: 'Book',
          url: SPREADSHEET_URL,
          tabs: [{ sheetId: 101, title: '发帖记录', rowCount: 100, columnCount: 20 }],
        }),
        readSheetValues: async () => ({
          formulaRows: gridRows.map((r) => [...r]),
          formattedRows: gridRows.map((r) => [...r]),
        }),
        readHeaderRow: async () => [...gridRows[0]],
        readColumnValues: async (_s, _n, c) => gridRows.map((r) => r[c] ?? ''),
        ensureHeaderColumn: async (_s, _n, headers, title) => headers.indexOf(title),
        appendRows: async () => {},
        batchUpdateCells: async (_s, _n, updates) => {
          for (const u of updates) {
            if (gridRows[u.rowNumber - 1]) gridRows[u.rowNumber - 1][u.colIndex] = u.value;
          }
        },
        deleteRowsDescending: async () => {},
      },
      imageHost: makeImageHostStub(),
      automation: {
        prepareMaterialMedia: async () => ({
          localFilePath: '',
          mediaKind: 'image',
          thumbnailDataUrl: null,
        }),
        cleanupPreparedMedia: async () => {},
        publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
        bumpDirectPosts: async (input) => {
          assert.equal(input.settings.maxLikesPerPost, 3);
          assert.equal(input.pageSettings?.maxLikesPerPost, 2);
          assert.equal(input.groupBumpMode, 'time_sort');
          assert.equal(input.groupFallbackToDirect, false);
          assert.equal(input.pageBumpMode, 'page_timeline');
          assert.equal(input.pageFallbackToDirect, true);
          assert.equal(input.useSeparatePageComments, true);
          assert.deepEqual(input.pageCommentPool, ['Pg1', 'Pg2']);
          const out = [];
          for (let idx = 0; idx < input.posts.length; idx++) {
            const p = input.posts[idx];
            await new Promise((r) => setTimeout(r, 2));
            if (
              simulateFirstPostFailure &&
              p.postCode === 'S4-00' &&
              input.profileId === 's4-p-0'
            ) {
              // Simulated single-post failure must isolate and not stop remaining posts
              simulateFirstPostFailure = false;
              out.push({
                postCode: p.postCode,
                postUrl: p.postUrl,
                bumped: false,
                liked: false,
                commented: false,
                skippedReason: '单帖异常隔离测试',
              });
              continue;
            }
            const res = {
              postCode: p.postCode,
              postUrl: p.postUrl,
              bumped: true,
              liked: true,
              commented: false,
            };
            bumpCallsByCode.set(p.postCode, (bumpCallsByCode.get(p.postCode) ?? 0) + 1);
            await input.onPostBumped(res);
            out.push(res);
          }
          return out;
        },
        scrapePostMetrics: async () => [],
      },
      now: () => nowMs,
    });

    await svc.triggerRecordsPoll(rec.id);
    // Poll 1: verify no over-bumps and per-post failure isolated cleanly
    let s400AfterPoll1 = repo.getRecordPost(rec.id, 'S4-00')?.localBumpedCount ?? 0;
    assert.ok(s400AfterPoll1 <= 3);

    // Poll 2: remaining 1 slot on S4-00 catches up cleanly while other 29 posts are skipped (0 over-bumps!)
    await svc.triggerRecordsPoll(rec.id);

    for (let i = 0; i < 30; i++) {
      const code = `S4-${String(i).padStart(2, '0')}`;
      const isPage = i % 2 === 1;
      const cap = isPage ? 2 : 3;
      const stored = repo.getRecordPost(rec.id, code);
      assert.ok(stored);
      assert.ok(
        stored.localBumpedCount <= cap,
        `Over-bump detected on ${code}: ${stored.localBumpedCount} > ${cap}`,
      );
      assert.equal(stored.localBumpedCount, cap);
      assert.equal(bumpCallsByCode.get(code), cap);
    }
  } finally {
    db.close();
  }
}

async function runStorm5() {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const grpLink = repo.createLink({
      kind: 'group_library',
      title: '小组表500',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book500',
      sheetId: 301,
      sheetName: '小组表',
      spreadsheetUrl: SPREADSHEET_URL,
    });
    const pageLink = repo.createLink({
      kind: 'page_library',
      title: '专页表200',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book500',
      sheetId: 302,
      sheetName: '专页表',
      spreadsheetUrl: SPREADSHEET_URL,
    });

    const grpRows = [['类别', '小组名字', '小组id', '小组头像', '自定义列']];
    for (let i = 0; i < 500; i++) {
      const id = `10000000000${String(1000 + i)}`;
      grpRows.push([
        `Cat-${i % 5}`,
        `SheetGroup-${i}`,
        i < 10 ? `'${id}` : id,
        '',
        `CustomNote-${i}`,
      ]);
    }
    grpRows.push(['保留类', 'ExtraSheetOnlyGroup', '999999999999888', '', 'MustSurviveAppend']);

    const pageRows = [['类别', '专页名字', '专页id', '专页头像', '自定义列']];
    for (let i = 0; i < 200; i++) {
      const id = `61580000000${String(1000 + i)}`;
      pageRows.push([`PageCat-${i % 3}`, `SheetPage-${i}`, id, '', `PageNote-${i}`]);
    }
    pageRows.push(['保留类', 'ExtraSheetOnlyPage', '615899999999777', '', 'MustSurvivePageAppend']);

    let localGroups = [];
    let localPages = [];
    const folders = new Map();
    const deleteHistory = [];

    const sheetsApi = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: SPREADSHEET_ID,
        title: 'Book500',
        url: SPREADSHEET_URL,
        tabs: [],
      }),
      readSheetValues: async (_s, name) => {
        const src = name === '小组表' ? grpRows : pageRows;
        return {
          formulaRows: src.map((r) => [...r]),
          formattedRows: src.map((r) => [...r]),
        };
      },
      readHeaderRow: async (_s, name) => [...(name === '小组表' ? grpRows[0] : pageRows[0])],
      ensureHeaderColumn: async () => 0,
      appendRows: async (_s, name, rows) => {
        const target = name === '小组表' ? grpRows : pageRows;
        for (const r of rows) {
          // Verify no 15+ digit ID was corrupted to scientific notation
          assert.equal(/e\+/i.test(r[2] ?? ''), false);
          target.push(r.map((c) => c ?? ''));
        }
      },
      batchUpdateCells: async (_s, name, updates) => {
        const target = name === '小组表' ? grpRows : pageRows;
        for (const u of updates) {
          assert.equal(/e\+/i.test(u.value), false);
          if (target[u.rowNumber - 1]) target[u.rowNumber - 1][u.colIndex] = u.value;
        }
      },
      deleteRowsDescending: async (_s, sheetId, rowNums) => {
        deleteHistory.push({ sheetId, count: rowNums.length });
        const target = sheetId === 301 ? grpRows : pageRows;
        for (const rn of rowNums) target.splice(rn - 1, 1);
      },
    };

    const svc = new GoogleSheetsService(repo, {
      workspace: {
        snapshot: async () => ({
          schemaVersion: 1,
          groups: [],
          profiles: [],
          combinations: [],
          records: [],
          support: { activeTasks: 0, queuedTasks: 0, runningTargets: [], lastError: null },
        }),
        repository: {
          targetFolders: async (listKind) => [...(folders.get(listKind)?.values() ?? [])],
          targetListCommand: async (cmd) => {
            if (cmd.action === 'create') {
              const m = folders.get(cmd.listKind) ?? new Map();
              const f = {
                id: uid(),
                listKind: cmd.listKind,
                name: cmd.name,
                sortOrder: m.size,
                createdAt: 1,
              };
              m.set(f.id, f);
              folders.set(cmd.listKind, m);
            }
          },
        },
      },
      groupBumper: {
        state: async () => ({
          groups: localGroups,
          pages: localPages,
          settings: BumperSettings.parse({}),
          comments: [],
          total: 0,
          running: false,
          statusText: '',
          profileCounts: {},
        }),
        manage: async (action, payload) => {
          if (action === 'groups/add') {
            const byId = new Map(localGroups.map((g) => [g.id, g]));
            for (const it of payload.items) {
              byId.set(it.id, {
                id: it.id,
                name: it.name,
                avatarUrl: byId.get(it.id)?.avatarUrl ?? null,
                folderId: it.folderId ?? null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              });
            }
            localGroups = [...byId.values()];
          } else if (action === 'pages/add') {
            const byId = new Map(localPages.map((p) => [p.id, p]));
            for (const it of payload.items) {
              byId.set(it.id, {
                id: it.id,
                name: it.name,
                avatarUrl: byId.get(it.id)?.avatarUrl ?? null,
                folderId: it.folderId ?? null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              });
            }
            localPages = [...byId.values()];
          } else if (action === 'groups/delete') {
            const del = new Set(payload.ids);
            localGroups = localGroups.filter((g) => !del.has(g.id));
          } else if (action === 'pages/delete') {
            const del = new Set(payload.ids);
            localPages = localPages.filter((p) => !del.has(p.id));
          }
        },
      },
      oauth: makeOAuthStub(),
      sheetsApi,
      imageHost: makeImageHostStub(),
    });

    // 1. Import Append (501 groups, 201 pages)
    const impG = await svc.importLibraryFromSheet(grpLink.id, 'incremental');
    const impP = await svc.importLibraryFromSheet(pageLink.id, 'incremental');
    assert.equal(impG.added, 501);
    assert.equal(impP.added, 201);
    assert.equal(localGroups.length, 501);
    assert.equal(localPages.length, 201);

    // 2. Remove 1 local group + 1 local page, add 5 new local groups + 3 new local pages
    localGroups = localGroups.filter((g) => g.id !== '999999999999888');
    localPages = localPages.filter((p) => p.id !== '615899999999777');
    for (let i = 0; i < 5; i++) {
      localGroups.push({
        id: `10000000009900${i}`,
        name: `NewLocalGroup-${i}`,
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    for (let i = 0; i < 3; i++) {
      localPages.push({
        id: `61580000009900${i}`,
        name: `NewLocalPage-${i}`,
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      });
    }

    // 3. Export Append -> 0 deletes, 0 existing rows mutated, ExtraSheetOnly preserved!
    const expAppendG = await svc.syncLibraryToSheet(grpLink.id, 'append');
    const expAppendP = await svc.syncLibraryToSheet(pageLink.id, 'append');
    assert.equal(expAppendG.added, 5);
    assert.equal(expAppendG.updated, 0);
    assert.equal(expAppendG.deleted, 0);
    assert.equal(expAppendP.added, 3);
    assert.equal(expAppendP.updated, 0);
    assert.equal(expAppendP.deleted, 0);
    assert.equal(deleteHistory.length, 0);
    assert.ok(grpRows.some((r) => r[2] === '999999999999888' && r[4] === 'MustSurviveAppend'));
    assert.ok(pageRows.some((r) => r[2] === '615899999999777' && r[4] === 'MustSurvivePageAppend'));

    // 4. Export Overwrite -> deletes the extra sheet-only rows cleanly
    const expOverwriteG = await svc.syncLibraryToSheet(grpLink.id, 'overwrite');
    const expOverwriteP = await svc.syncLibraryToSheet(pageLink.id, 'overwrite');
    assert.equal(expOverwriteG.deleted, 1);
    assert.equal(expOverwriteP.deleted, 1);
    assert.equal(grpRows.length, 506); // 1 header + 505 groups
    assert.equal(pageRows.length, 204); // 1 header + 203 pages

    // 5. Import Overwrite -> aligns local to sheet cleanly
    localGroups.push({
      id: '888888888888888',
      name: 'LocalExtra',
      avatarUrl: null,
      folderId: null,
      sortOrder: 0,
      totalBumpedCount: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const impOverwriteG = await svc.importLibraryFromSheet(grpLink.id, 'overwrite');
    assert.equal(impOverwriteG.deleted, 1);
    assert.equal(localGroups.length, 505);
  } finally {
    db.close();
  }
}

async function main() {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await runStorm1();
    await runStorm2();
    await runStorm3();
    await runStorm4();
    await runStorm5();
    console.log(
      JSON.stringify({
        ok: true,
        storm1: '200_concurrent_partial_updates_passed',
        storm2: '50_targets_overrides_story_5cap_page_guard_passed',
        storm3: 'v64_to_v65_upgrade_reopen_fk_clean',
        storm4: '20_workers_30_mixed_posts_split_config_passed',
        storm5: '500_groups_200_pages_4way_sync_passed',
      }),
    );
  } finally {
    clearInterval(keepAlive);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
