import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright-core';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import {
  createGoogleSheetsContext,
  type GoogleSheetsServiceDeps,
} from '../src/application/google-sheets/gs-context-and-library.js';
import { appendPostToRecordsSheet as appendPostHelper } from '../src/application/google-sheets/gs-schedule-helpers.js';
import type {
  DirectPostBumpResult,
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import { trySharePostToStory } from '../src/infrastructure/bluestacks-device/story-share-helper.js';
import type { ScreenOps } from '../src/infrastructure/bluestacks-device-manager.js';
import {
  SqliteBluestacksRepository,
  deterministicBluestacksId,
} from '../src/infrastructure/bluestacks-store.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import {
  attachBumperDailyRiskChecker,
  canAttemptBumperStoryShare,
  isBumperStoryShareLimitReached,
} from '../src/infrastructure/group-bumper/bumper-post-flow.js';
import type { BumperRunStats } from '../src/infrastructure/group-bumper/bumper-core.js';
import type { BumperSessionRuntime } from '../src/infrastructure/group-bumper/bumper-session.js';
import { WorkspaceStore, workspaceSchemaVersion } from '../src/infrastructure/workspace-store.js';
import { evaluateBluestacksRiskQuota } from '../src/shared/bluestacks.js';
import {
  DEFAULT_DAILY_RISK_LIMIT_SETTINGS,
  DailyRiskLimitOverrideSchema,
  DailyRiskLimitRuleSchema,
} from '../src/shared/daily-risk-limits.js';
import {
  LibraryExportMode,
  PostRecordsSheetConfig,
  UpdateSheetLinkInput,
} from '../src/shared/google-sheets.js';
import {
  BumperSettings,
  BumperSettingsPatch,
  type BumperState,
} from '../src/shared/group-bumper.js';
import { GroupInviterSettings } from '../src/shared/group-inviter.js';

const uid = () => randomUUID();
const SPREADSHEET_ID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=101`;

function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-w10-test-'));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    });
}

function makeStats(): BumperRunStats {
  return {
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
}

function makeOAuthStub(): GoogleOAuthPort {
  const statusObj = {
    hasCredentials: true,
    clientIdHint: 'c',
    authorized: true,
    authorizedEmail: 'a@b.com',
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

function makeWorkspaceStub(
  profiles: Array<{
    id: string;
    alias: string;
    browserName?: string;
    groupId: string | null;
    order: number;
    online: boolean;
    phase: 'READY' | 'PAUSED' | 'OFFLINE';
    synced: boolean;
    unresolved: number;
    extensionVersion: string;
    capabilities: string[];
    account: { state: 'logged-in'; id: string; name: string; avatar: null };
  }> = [],
  folders: Array<{
    id: string;
    listKind: 'shared_groups' | 'bumper_pages';
    name: string;
    sortOrder: number;
    createdAt: number;
  }> = [],
): WorkspaceService {
  return {
    snapshot: async () => ({
      schemaVersion: 1,
      groups: [],
      profiles,
      combinations: [],
      records: [],
      support: {
        activeTasks: 0,
        queuedTasks: 0,
        runningTargets: [],
        lastError: null,
      },
    }),
    repository: {
      targetFolders: async () => folders,
    },
  } as unknown as WorkspaceService;
}

function makeBumperStateStub(
  groups: BumperState['groups'] = [],
  pages: BumperState['pages'] = [],
): GroupBumperService {
  const state: BumperState = {
    groups,
    pages,
    settings: BumperSettings.parse({}),
    pageSettings: BumperSettings.parse({}),
    comments: [],
    pageComments: [],
    total: 0,
    pageTotal: 0,
    running: false,
    pageBumperRunning: false,
    statusText: '',
    profileCounts: {},
    pageBumperProfileCounts: {},
  };
  return { state: async () => state } as unknown as GroupBumperService;
}

test('W10-1: Zero-default Zod patches & W10 defaults (risk limits 200/50/50/300/50/5, inviter 50, bumper story 10)', () => {
  const riskRule = DailyRiskLimitRuleSchema.parse({});
  assert.equal(riskRule.dailyMaxTotalActions, 200);
  assert.equal(riskRule.dailyMaxBumps, 50);
  assert.equal(riskRule.dailyMaxPosts, 50);
  assert.equal(riskRule.dailyMaxInvites, 300);
  assert.equal(riskRule.dailyMaxActiveLikes, 50);
  assert.equal(riskRule.dailyMaxStoryShares, 5);
  assert.equal(DEFAULT_DAILY_RISK_LIMIT_SETTINGS.dailyMaxStoryShares, 5);
  assert.equal(DailyRiskLimitRuleSchema.parse({ dailyMaxInvites: 1000 }).dailyMaxInvites, 1000);

  const ov = DailyRiskLimitOverrideSchema.parse({ dailyMaxBumps: 12 });
  assert.deepEqual(ov, { dailyMaxBumps: 12 });
  assert.equal('dailyMaxTotalActions' in ov, false);
  assert.equal('dailyMaxStoryShares' in ov, false);

  assert.equal(BumperSettings.parse({}).shareToStoryProbability, 10);
  assert.equal(GroupInviterSettings.parse({}).invitesPerGroup, 50);
  const bPatch = BumperSettingsPatch.parse({ maxLikesPerPost: 3 });
  assert.deepEqual(bPatch, { maxLikesPerPost: 3 });
  assert.equal('likeProbability' in bPatch, false);
  assert.equal('shareToStoryProbability' in bPatch, false);

  const schedPatch = UpdateSheetLinkInput.parse({
    id: uid(),
    scheduleConfig: { pollIntervalMinutes: 15 },
  });
  assert.deepEqual(schedPatch.scheduleConfig, { pollIntervalMinutes: 15 });
  assert.equal('enabled' in (schedPatch.scheduleConfig ?? {}), false);

  const recPatch = UpdateSheetLinkInput.parse({
    id: uid(),
    recordsConfig: {
      bumperSettings: { maxLikesPerPost: 3 },
      pageBumperSettings: { shareToStoryProbability: 25 },
    },
  });
  assert.deepEqual(recPatch.recordsConfig, {
    bumperSettings: { maxLikesPerPost: 3 },
    pageBumperSettings: { shareToStoryProbability: 25 },
  });
  assert.equal('enabled' in (recPatch.recordsConfig ?? {}), false);
  assert.equal('machineName' in (recPatch.recordsConfig ?? {}), false);

  const fullRec = PostRecordsSheetConfig.parse({});
  assert.equal(fullRec.groupBumpMode, 'time_sort');
  assert.equal(fullRec.groupFallbackToDirect, true);
  assert.equal(fullRec.pageBumpMode, 'page_timeline');
  assert.equal(fullRec.pageFallbackToDirect, true);
  assert.equal(fullRec.useSeparatePageComments, false);
  assert.equal(fullRec.pageBumperSettings.shareToStoryProbability, 10);
  assert.equal(LibraryExportMode.parse('append'), 'append');
  assert.equal(LibraryExportMode.parse('overwrite'), 'overwrite');
});

test('W10-2: syncMaxConcurrency + interleaved partial updateLink calls never wipe sibling fields', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const rec = repo.createLink({
      kind: 'post_records',
      title: '发帖记录',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: 'PC-Alpha',
        bumperProfileGroupIds: ['grp-alpha'],
        groupBumpMode: 'page_group_feed',
        groupFallbackToDirect: false,
        pageBumpMode: 'direct',
        pageFallbackToDirect: false,
        useSeparatePageComments: true,
        commentPool: ['G1', 'G2', 'G3'],
        pageCommentPool: ['P1', 'P2'],
        bumperSettings: {
          maxLikesPerPost: 7,
          likeProbability: 85,
          consumeCommentOnUse: true,
          shareToStoryProbability: 22,
        },
        pageBumperSettings: {
          maxLikesPerPost: 4,
          likeProbability: 90,
          consumeCommentOnUse: true,
          shareToStoryProbability: 33,
        },
      },
    });
    const sched = repo.createLink({
      kind: 'post_schedule',
      title: '排贴表',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 102,
      sheetName: '排贴表',
      spreadsheetUrl: SPREADSHEET_URL,
      scheduleConfig: {
        enabled: true,
        targetRecordLinkId: rec.id,
        executionCarrier: 'bluestacks',
        pollIntervalMinutes: 7,
      },
    });

    const service = new GoogleSheetsService(repo, {
      workspace: makeWorkspaceStub(),
      groupBumper: makeBumperStateStub(),
      oauth: makeOAuthStub(),
      sheetsApi: {} as GoogleSheetsApiPort,
      imageHost: {} as SheetImageHostPort,
    });

    await Promise.all([
      service.syncMaxConcurrency(14, 9),
      Promise.resolve().then(() =>
        repo.updateLink({ id: rec.id, recordsConfig: { commentPool: ['G2', 'G3'] } }),
      ),
      Promise.resolve().then(() =>
        repo.updateLink({ id: rec.id, recordsConfig: { pageCommentPool: ['P2'] } }),
      ),
      Promise.resolve().then(() =>
        repo.updateLink({ id: rec.id, recordsConfig: { bumperSettings: { likeProbability: 75 } } }),
      ),
      Promise.resolve().then(() =>
        repo.updateLink({ id: sched.id, scheduleConfig: { pollIntervalMinutes: 11 } }),
      ),
    ]);

    const afterRec = repo.getLink(rec.id);
    const afterSched = repo.getLink(sched.id);
    assert.ok(afterRec?.recordsConfig);
    assert.equal(afterRec.recordsConfig.enabled, true);
    assert.equal(afterRec.recordsConfig.machineName, 'PC-Alpha');
    assert.deepEqual(afterRec.recordsConfig.bumperProfileGroupIds, ['grp-alpha']);
    assert.equal(afterRec.recordsConfig.groupBumpMode, 'page_group_feed');
    assert.equal(afterRec.recordsConfig.groupFallbackToDirect, false);
    assert.equal(afterRec.recordsConfig.pageBumpMode, 'direct');
    assert.equal(afterRec.recordsConfig.pageFallbackToDirect, false);
    assert.equal(afterRec.recordsConfig.useSeparatePageComments, true);
    assert.deepEqual(afterRec.recordsConfig.commentPool, ['G2', 'G3']);
    assert.deepEqual(afterRec.recordsConfig.pageCommentPool, ['P2']);
    assert.equal(afterRec.recordsConfig.bumperSettings.maxLikesPerPost, 7);
    assert.equal(afterRec.recordsConfig.bumperSettings.likeProbability, 75);
    assert.equal(afterRec.recordsConfig.bumperSettings.shareToStoryProbability, 22);
    assert.equal(afterRec.recordsConfig.bumperSettings.maxConcurrentProfiles, 14);
    assert.equal(afterRec.recordsConfig.pageBumperSettings.maxLikesPerPost, 4);
    assert.equal(afterRec.recordsConfig.pageBumperSettings.likeProbability, 90);
    assert.equal(afterRec.recordsConfig.pageBumperSettings.shareToStoryProbability, 33);
    assert.equal(afterRec.recordsConfig.pageBumperSettings.maxConcurrentProfiles, 14);

    assert.ok(afterSched?.scheduleConfig);
    assert.equal(afterSched.scheduleConfig.enabled, true);
    assert.equal(afterSched.scheduleConfig.targetRecordLinkId, rec.id);
    assert.equal(afterSched.scheduleConfig.executionCarrier, 'bluestacks');
    assert.equal(afterSched.scheduleConfig.pollIntervalMinutes, 11);
  } finally {
    db.close();
  }
});

test('W10-3: Migration v64 -> v65 upgrades defaults while preserving enabled, custom values, overrides & FK integrity', async () =>
  withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'v64-upgrade.sqlite');
    const store1 = await WorkspaceStore.open(dbPath);
    const pCustom = uid();
    store1.ensureProfileOrders([pCustom]);
    const rec = store1.googleSheets.createLink({
      kind: 'post_records',
      title: '记录表',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: 'PC-1',
        bumperSettings: { shareToStoryProbability: 0, maxLikesPerPost: 42 },
        pageBumperSettings: { shareToStoryProbability: 0, maxLikesPerPost: 19 },
      },
    });
    await store1.close();

    const raw = new DatabaseSync(dbPath);
    const bsCustom = deterministicBluestacksId('Pie64_v64');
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
        perTargetOverrides: { [pCustom]: { dailyMaxBumps: 99 } },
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
        perInstanceOverrides: { [bsCustom]: { dailyMaxPosts: 7 } },
      })}',
          bumper_settings = '{"maxLikesPerPost":77,"shareToStoryProbability":0}',
          page_bumper_settings = '{"maxPostsPerPage":5,"shareToStoryProbability":35}'
      WHERE id = 1;
      UPDATE group_inviter_settings SET invites_per_group = 30 WHERE id = 1;
      UPDATE group_bumper_settings SET body = '{"maxLikesPerPost":66,"shareToStoryProbability":0}' WHERE id = 1;
      UPDATE page_bumper_settings SET value = '{"maxPostsPerPage":4,"shareToStoryProbability":25}' WHERE id = 1;
      PRAGMA user_version = 64;
    `);
    raw.close();

    const store2 = await WorkspaceStore.open(dbPath);
    try {
      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const ver = (checkDb.prepare('PRAGMA user_version').get() as { user_version: number })
          .user_version;
        assert.equal(ver, workspaceSchemaVersion);
        assert.equal(workspaceSchemaVersion, 65);
        assert.deepEqual(checkDb.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        checkDb.close();
      }

      const bRisk = store2.activityStats.getBrowserRiskLimits();
      assert.equal(bRisk.enabled, false);
      assert.equal(bRisk.dailyMaxTotalActions, 200);
      assert.equal(bRisk.dailyMaxBumps, 50);
      assert.equal(bRisk.dailyMaxPosts, 50);
      assert.equal(bRisk.dailyMaxInvites, 300);
      assert.equal(bRisk.dailyMaxActiveLikes, 50);
      assert.equal(bRisk.dailyMaxStoryShares, 5);
      assert.deepEqual(bRisk.perTargetOverrides[pCustom], { dailyMaxBumps: 99 });

      const bs = store2.bluestacks.savedSettings();
      assert.equal(bs.riskLimitSettings.enabled, false);
      assert.equal(bs.riskLimitSettings.dailyMaxTotalActions, 200);
      assert.equal(bs.riskLimitSettings.dailyMaxInvites, 300);
      assert.equal(bs.riskLimitSettings.dailyMaxStoryShares, 5);
      assert.deepEqual(bs.riskLimitSettings.perInstanceOverrides[bsCustom], { dailyMaxPosts: 7 });
      assert.equal(bs.bumperSettings.shareToStoryProbability, 10);
      assert.equal(bs.bumperSettings.maxLikesPerPost, 77);
      assert.equal(bs.pageBumperSettings.shareToStoryProbability, 35);
      assert.equal(bs.inviterSettings.invitesPerGroup, 50);
      assert.equal(bs.posterSettings.maxGroupsPerInstance, 3);

      assert.equal(store2.groupInviter.getSettings().invitesPerGroup, 50);
      assert.equal(store2.groupBumper.settings().shareToStoryProbability, 10);
      assert.equal(store2.groupBumper.settings().maxLikesPerPost, 66);
      assert.equal(store2.groupBumper.pageSettings().shareToStoryProbability, 25);

      const recAfter = store2.googleSheets.getLink(rec.id);
      assert.equal(recAfter?.recordsConfig?.bumperSettings.shareToStoryProbability, 10);
      assert.equal(recAfter?.recordsConfig?.bumperSettings.maxLikesPerPost, 42);
      assert.equal(recAfter?.recordsConfig?.pageBumperSettings.shareToStoryProbability, 10);
      assert.equal(recAfter?.recordsConfig?.pageBumperSettings.maxLikesPerPost, 19);
    } finally {
      await store2.close();
    }
  }));

test('W10-4: Unified Story Share daily limit (5) merges bumper story_shared=1 + active story_shares and blocks Page identities', async () => {
  const store = await WorkspaceStore.open(':memory:');
  try {
    const p1 = uid();
    store.ensureProfileOrders([p1]);
    store.updateProfileAccountCache(p1, {
      id: '1000999888',
      name: 'Personal One',
      state: 'logged-in',
      avatar: null,
    });
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      store.postBumpRecords.insert({
        recordType: i === 2 ? 'page_bump' : 'group_bump',
        carrier: 'browser',
        status: 'success',
        profileId: p1,
        accountId: '1000999888',
        accountName: 'Personal One',
        groupId: i === 2 ? '-' : `grp-${i}`,
        groupName: i === 2 ? '' : `Group ${i}`,
        pageId: 'pg-1',
        pageName: 'Page 1',
        postId: `p-${i}`,
        postUrl: `https://www.facebook.com/posts/p-${i}/`,
        liked: true,
        storyShared: true,
        createdAt: now,
      });
    }
    store.activityStats.recordDailyActivity({
      carrier: 'browser',
      profileId: p1,
      accountId: '1000999888',
      storySharesDelta: 2,
      at: now,
    });
    const usage = store.activityStats.browserDailyUsage(now);
    assert.equal(usage.totalStoryShares, 5);
    assert.equal(usage.perTarget[p1]?.storySharesToday, 5);
    const browserCheck = store.activityStats.checkBrowserRiskLimit(p1, 'story-share', now);
    assert.equal(browserCheck.allowed, false);
    assert.match(browserCheck.reason ?? '', /5\/5/);
    const statsRes = store.activityStats.queryStats({ carrier: 'browser', groupBy: 'profile' });
    assert.equal(statsRes.rows.find((r) => r.profileId === p1)?.storyShares, 5);

    const pageSession = {
      getPage: () =>
        ({
          evaluate: async () => true,
        }) as unknown as Page,
    } as unknown as BumperSessionRuntime;
    const pageStats = makeStats();
    attachBumperDailyRiskChecker(pageStats, (id, kind) =>
      store.activityStats.checkBrowserRiskLimit(id, kind, now),
    );
    const pageGate = await canAttemptBumperStoryShare({
      profileId: p1,
      session: pageSession,
      stats: pageStats,
    });
    assert.deepEqual(pageGate, { allowed: false, reason: 'page_identity_unsupported' });

    const personalSession = {
      getPage: () =>
        ({
          evaluate: async () => false,
        }) as unknown as Page,
    } as unknown as BumperSessionRuntime;
    const personalStats = makeStats();
    attachBumperDailyRiskChecker(personalStats, (id, kind) =>
      store.activityStats.checkBrowserRiskLimit(id, kind, now),
    );
    const limitGate = await canAttemptBumperStoryShare({
      profileId: p1,
      session: personalSession,
      stats: personalStats,
    });
    assert.equal(limitGate.allowed, false);
    assert.equal(limitGate.reason, 'daily_limit_reached');
    assert.equal(isBumperStoryShareLimitReached(personalStats), true);

    const bsRepo = store.bluestacks as SqliteBluestacksRepository;
    const bsKey = 'Pie64_story';
    const bsId = deterministicBluestacksId(bsKey);
    bsRepo.upsertDiscoveredInstances([
      {
        instanceKey: bsKey,
        displayName: 'BS Story',
        adbPort: 5565,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ]);
    for (let i = 0; i < 3; i++) {
      store.postBumpRecords.insert({
        recordType: 'group_bump',
        carrier: 'bluestacks',
        status: 'success',
        profileId: bsId,
        accountId: '2000111222',
        accountName: 'BS Personal',
        groupId: `bs-grp-${i}`,
        groupName: `BS Group ${i}`,
        pageId: 'pg-2',
        pageName: 'Page 2',
        postId: `bs-p-${i}`,
        postUrl: `https://www.facebook.com/groups/bs-grp-${i}/posts/${100 + i}/`,
        liked: true,
        storyShared: true,
        createdAt: now,
      });
    }
    bsRepo.recordDailyActiveAction(bsId, 'story-share', 2, now);
    const bsUsage = bsRepo.dailyInstanceUsage(now);
    assert.equal(bsUsage.totalStoryShares, 5);
    assert.equal(bsUsage.perInstance[bsId]?.storySharesToday, 5);
    const bsRisk = bsRepo.savedSettings().riskLimitSettings;
    const bsCounts = bsUsage.perInstance[bsId];
    assert.ok(bsCounts);
    const bsCheck = evaluateBluestacksRiskQuota(bsRisk, bsId, bsCounts, 'story-share');
    assert.equal(bsCheck.allowed, false);
    assert.match(bsCheck.reason ?? '', /5\/5/);

    let bsTapCount = 0;
    const noopOps = {
      tap: async () => {
        bsTapCount++;
      },
    } as unknown as ScreenOps;
    const pageBsShare = await trySharePostToStory({
      inst: { identityType: 'page' },
      ops: noopOps,
      shareBounds: { x1: 600, y1: 1200, x2: 880, y2: 1260, w: 280, h: 60, cx: 740, cy: 1230 },
      shareState: { enabled: true, probability: 100, limitHit: false },
      skipProbabilityRoll: true,
    });
    assert.equal(pageBsShare, false);
    assert.equal(bsTapCount, 0);
  } finally {
    await store.close();
  }
});

test('W10-5: Cloud Sheets split Group vs Page bumping (maxLikesPerPost, modes, fallback, separate comments)', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const rec = repo.createLink({
      kind: 'post_records',
      title: '分流顶贴记录',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: '电脑1号',
        bumperProfileGroupIds: ['grp-w10'],
        groupBumpMode: 'page_group_feed',
        groupFallbackToDirect: false,
        pageBumpMode: 'direct',
        pageFallbackToDirect: true,
        useSeparatePageComments: true,
        commentPool: ['GroupCmt1', 'GroupCmt2'],
        pageCommentPool: ['PageCmt1', 'PageCmt2'],
        bumperSettings: {
          maxLikesPerPost: 3,
          consumeCommentOnUse: true,
          maxPostAgeHours: 48,
        },
        pageBumperSettings: {
          maxLikesPerPost: 2,
          consumeCommentOnUse: true,
          maxPostAgeHours: 48,
        },
      },
    });

    const gridRows: string[][] = [
      ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '贴文编号', '电脑1号'],
      [
        '2026-12-01 09:00',
        '111222333444',
        'Group One',
        '555666777888',
        'Page One',
        'https://www.facebook.com/groups/111222333444/posts/900001/',
        'POST-G1',
        '0',
      ],
      [
        '2026-12-01 09:05',
        '-',
        '专页时间线',
        '555666777888',
        'Page One',
        'https://www.facebook.com/555666777888/posts/900002/',
        'POST-P1',
        '0',
      ],
    ];

    const capturedInputs: Array<Parameters<SheetAutomationBridgePort['bumpDirectPosts']>[0]> = [];
    const sheetsApi: GoogleSheetsApiPort = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: rec.spreadsheetId,
        title: 'Book',
        url: rec.spreadsheetUrl,
        tabs: [{ sheetId: rec.sheetId, title: rec.sheetName, rowCount: 100, columnCount: 20 }],
      }),
      readSheetValues: async () => ({
        formulaRows: gridRows.map((r) => [...r]),
        formattedRows: gridRows.map((r) => [...r]),
      }),
      readHeaderRow: async () => [...(gridRows[0] ?? [])],
      readColumnValues: async (_sid, _name, colIdx) => gridRows.map((r) => r[colIdx] ?? ''),
      ensureHeaderColumn: async (_sid, _name, headers, colTitle) => {
        const idx = headers.indexOf(colTitle);
        if (idx >= 0) return idx;
        gridRows[0]?.push(colTitle);
        return (gridRows[0]?.length ?? 1) - 1;
      },
      appendRows: async () => {},
      batchUpdateCells: async (_sid, _name, updates) => {
        for (const u of updates) {
          const row = gridRows[u.rowNumber - 1];
          if (row) row[u.colIndex] = u.value;
        }
      },
      deleteRowsDescending: async () => {},
    };

    const profiles = [1, 2, 3, 4].map((i) => ({
      id: `p-${i}`,
      alias: `号${i}`,
      browserName: `号${i}`,
      groupId: 'grp-w10',
      order: i,
      online: true,
      phase: 'READY' as const,
      synced: true,
      unresolved: 0,
      extensionVersion: '0.3.92',
      capabilities: [],
      account: { state: 'logged-in' as const, id: `1000${i}`, name: `U${i}`, avatar: null },
    }));

    const automation: SheetAutomationBridgePort = {
      prepareMaterialMedia: async () => ({
        localFilePath: '',
        mediaKind: 'image',
        thumbnailDataUrl: null,
      }),
      cleanupPreparedMedia: async () => {},
      publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
      bumpDirectPosts: async (input) => {
        capturedInputs.push(input);
        const out: DirectPostBumpResult[] = [];
        for (const post of input.posts) {
          const isPage = post.groupId === '-';
          const res: DirectPostBumpResult = {
            postCode: post.postCode,
            postUrl: post.postUrl,
            bumped: true,
            liked: true,
            commented: true,
          };
          await input.onPostBumped(res);
          if (isPage) await input.onPageCommentConsumed?.('PageCmt1');
          else await input.onCommentConsumed?.('GroupCmt1');
          out.push(res);
        }
        return out;
      },
      scrapePostMetrics: async () => [],
    };

    const svc = new GoogleSheetsService(repo, {
      workspace: makeWorkspaceStub(profiles),
      groupBumper: makeBumperStateStub(),
      oauth: makeOAuthStub(),
      sheetsApi,
      imageHost: {} as SheetImageHostPort,
      automation,
      now: () => nowMs,
    });

    await svc.triggerRecordsPoll(rec.id);

    assert.ok(capturedInputs.length >= 1);
    const firstCall = capturedInputs[0];
    assert.ok(firstCall);
    assert.equal(firstCall.settings.maxLikesPerPost, 3);
    assert.equal(firstCall.pageSettings?.maxLikesPerPost, 2);
    assert.equal(firstCall.groupBumpMode, 'page_group_feed');
    assert.equal(firstCall.groupFallbackToDirect, false);
    assert.equal(firstCall.pageBumpMode, 'direct');
    assert.equal(firstCall.pageFallbackToDirect, true);
    assert.equal(firstCall.useSeparatePageComments, true);
    assert.deepEqual(firstCall.pageCommentPool, ['PageCmt1', 'PageCmt2']);

    const afterLink = repo.getLink(rec.id);
    assert.deepEqual(afterLink?.recordsConfig?.commentPool, ['GroupCmt2']);
    assert.deepEqual(afterLink?.recordsConfig?.pageCommentPool, ['PageCmt2']);

    const grpRecord = repo.getRecordPost(rec.id, 'POST-G1');
    const pageRecord = repo.getRecordPost(rec.id, 'POST-P1');
    assert.equal(grpRecord?.localBumpedCount, 3);
    assert.equal(pageRecord?.localBumpedCount, 2);
  } finally {
    db.close();
  }
});

test('W10-6: Library export append vs overwrite + appendPostToRecordsSheet avatar writeback & host-failure fallback', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const grpLink = repo.createLink({
      kind: 'group_library',
      title: '小组表',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 201,
      sheetName: '小组表',
      spreadsheetUrl: SPREADSHEET_URL,
    });
    const recLink = repo.createLink({
      kind: 'post_records',
      title: '发帖记录',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 202,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
    });

    const grpSheetRows: string[][] = [
      ['类别', '小组名字', '小组id', '小组头像', '自定义备注'],
      ['常用', 'Group One', '111111111111111', '=IMAGE("https://i.gyazo.com/g1.png")', 'KeepMe'],
      ['备用', 'Sheet Only', '999999999999999', '', 'KeepSheetOnly'],
    ];
    const recSheetRows: Array<Array<string | null>> = [
      [
        '发帖日期',
        '小组id',
        '小组名字',
        '专页id',
        '专页名字',
        '贴文链接',
        '小组头像',
        '专页头像',
        '资源编号',
        '缩略图',
      ],
    ];

    const cellUpdateCalls: unknown[] = [];
    const deleteCalls: unknown[] = [];
    const uploadedHints: string[] = [];
    let failImageUpload = false;

    const sheetsApi: GoogleSheetsApiPort = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: grpLink.spreadsheetId,
        title: 'Book',
        url: grpLink.spreadsheetUrl,
        tabs: [],
      }),
      readSheetValues: async (_sid, sheetName) => {
        const src =
          sheetName === '小组表' ? grpSheetRows : recSheetRows.map((r) => r.map((c) => c ?? ''));
        return {
          formulaRows: src.map((r) => [...r]),
          formattedRows: src.map((r) => [...r]),
        };
      },
      readHeaderRow: async (_sid, sheetName) =>
        sheetName === '小组表'
          ? [...(grpSheetRows[0] ?? [])]
          : (recSheetRows[0] ?? []).map((c) => c ?? ''),
      ensureHeaderColumn: async (_sid, _name, headers, colTitle) => headers.indexOf(colTitle),
      appendRows: async (_sid, sheetName, rows) => {
        if (sheetName === '小组表') {
          for (const r of rows) grpSheetRows.push(r.map((c) => c ?? ''));
        } else {
          for (const r of rows) recSheetRows.push([...r]);
        }
      },
      batchUpdateCells: async (_sid, _sheet, updates) => {
        cellUpdateCalls.push(updates);
      },
      deleteRowsDescending: async (_sid, _sheetId, rowsDesc) => {
        deleteCalls.push(rowsDesc);
      },
    };

    const imageHost: SheetImageHostPort = {
      uploadDataUrlOrUrl: async ({ filenameHint }) => {
        uploadedHints.push(filenameHint);
        if (failImageUpload) throw new Error('GYAZO_503');
        return {
          remoteUrl: `https://i.gyazo.com/${filenameHint}.png`,
          host: 'gyazo',
          cached: false,
        };
      },
      testUpload: async () => ({
        remoteUrl: 'https://i.gyazo.com/test.png',
        host: 'gyazo',
      }),
    };

    const localGroups = [
      {
        id: '111111111111111',
        name: 'Group One Renamed',
        avatarUrl: `data:image/png;base64,${'A'.repeat(48)}`,
        folderId: 'f1',
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: '222222222222222',
        name: 'Group Two',
        avatarUrl: `data:image/png;base64,${'B'.repeat(48)}`,
        folderId: 'f1',
        sortOrder: 1,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const localPages = [
      {
        id: '555666777888',
        name: 'Page One',
        avatarUrl: `data:image/png;base64,${'P'.repeat(48)}`,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const deps: GoogleSheetsServiceDeps = {
      workspace: makeWorkspaceStub(
        [],
        [{ id: 'f1', listKind: 'shared_groups', name: '常用', sortOrder: 0, createdAt: 1 }],
      ),
      groupBumper: makeBumperStateStub(localGroups, localPages),
      oauth: makeOAuthStub(),
      sheetsApi,
      imageHost,
    };

    const service = new GoogleSheetsService(repo, deps);

    const appendRes = await service.syncLibraryToSheet(grpLink.id, 'append');
    assert.equal(appendRes.mode, 'append');
    assert.equal(appendRes.added, 1);
    assert.equal(appendRes.updated, 0);
    assert.equal(appendRes.deleted, 0);
    assert.equal(cellUpdateCalls.length, 0);
    assert.equal(deleteCalls.length, 0);
    assert.equal(uploadedHints.includes('group-111111111111111'), false);
    assert.equal(uploadedHints.includes('group-222222222222222'), true);

    const overwriteRes = await service.syncLibraryToSheet(grpLink.id, 'overwrite');
    assert.equal(overwriteRes.mode, 'overwrite');
    assert.equal(overwriteRes.deleted, 1);
    assert.equal(deleteCalls.length, 1);

    const ctx = createGoogleSheetsContext(repo, deps, async () => {});
    const headersCache = new Map<string, string[]>();
    await appendPostHelper(
      ctx,
      recLink.id,
      {
        postedAtMs: Date.UTC(2026, 11, 1, 10, 0, 0),
        groupId: '111111111111111',
        groupName: 'Group One',
        pageId: '555666777888',
        pageName: 'Page One',
        postUrl: 'https://www.facebook.com/groups/111111111111111/posts/7001/',
        postId: '7001',
        postCode: '20261201-AAA111',
        resourceCode: 'R1',
        thumbnailUrl: null,
      },
      headersCache,
    );
    assert.equal(recSheetRows[1]?.[6], '=IMAGE("https://i.gyazo.com/group-111111111111111.png")');
    assert.equal(recSheetRows[1]?.[7], '=IMAGE("https://i.gyazo.com/page-555666777888.png")');

    failImageUpload = true;
    await appendPostHelper(
      ctx,
      recLink.id,
      {
        postedAtMs: Date.UTC(2026, 11, 1, 10, 5, 0),
        groupId: '__page_timeline__',
        groupName: '专页时间线',
        pageId: '555666777888',
        pageName: 'Page One',
        postUrl: 'https://www.facebook.com/555666777888/posts/7002/',
        postId: '7002',
        postCode: '20261201-BBB222',
        resourceCode: 'R2',
        thumbnailUrl: null,
      },
      headersCache,
    );
    assert.equal(recSheetRows.length, 3);
    assert.equal(recSheetRows[2]?.[6], null);
    assert.equal(recSheetRows[2]?.[7], null);
  } finally {
    db.close();
  }
});

test('W10-7: SqliteBluestacksRepository persists partial inviterSettings & posterSettings across reopen', async () =>
  withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'bs-settings.sqlite');
    const db1 = new DatabaseSync(dbPath);
    try {
      const repo1 = new SqliteBluestacksRepository(db1);
      assert.equal(repo1.savedSettings().inviterSettings.invitesPerGroup, 50);
      assert.equal(repo1.savedSettings().inviterSettings.closeWindowOnFinish, false);
      assert.equal(repo1.savedSettings().posterSettings.maxGroupsPerInstance, 3);
      assert.equal(repo1.savedSettings().posterSettings.postToTimeline, false);

      repo1.saveInviterSettings({ invitesPerGroup: 88 });
      repo1.saveInviterSettings({ closeWindowOnFinish: true });
      repo1.savePosterSettings({ maxGroupsPerInstance: 15 });
      repo1.savePosterSettings({ postToTimeline: true });
    } finally {
      db1.close();
    }

    const db2 = new DatabaseSync(dbPath);
    try {
      const repo2 = new SqliteBluestacksRepository(db2);
      const saved = repo2.savedSettings();
      assert.equal(saved.inviterSettings.invitesPerGroup, 88);
      assert.equal(saved.inviterSettings.closeWindowOnFinish, true);
      assert.equal(saved.posterSettings.maxGroupsPerInstance, 15);
      assert.equal(saved.posterSettings.postToTimeline, true);
      assert.equal(saved.posterSettings.closeWindowOnFinish, false);
    } finally {
      db2.close();
    }
  }));
