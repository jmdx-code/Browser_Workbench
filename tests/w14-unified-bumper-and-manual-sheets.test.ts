import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { BluestacksService } from '../src/application/bluestacks-service.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import { deterministicBluestacksId } from '../src/infrastructure/bluestacks-store.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import { WorkspaceStore, workspaceSchemaVersion } from '../src/infrastructure/workspace-store.js';
import {
  DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
  evaluateBluestacksRiskQuota,
} from '../src/shared/bluestacks.js';
import { DEFAULT_DAILY_RISK_LIMIT_SETTINGS } from '../src/shared/daily-risk-limits.js';
import {
  PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
  PostRecordsSheetConfig,
  PostRecordsSheetConfigPatch,
} from '../src/shared/google-sheets.js';
import {
  BumperSettings,
  BumperSettingsPatch,
  type BumperState,
} from '../src/shared/group-bumper.js';
import type { PosterLog } from '../src/shared/group-poster.js';
import type { PostBumpRecordsPort } from '../src/shared/post-bump-records.js';
import type { ProfileLifecyclePort } from '../src/shared/profile-lifecycle.js';

const uid = () => randomUUID();
const SPREADSHEET_ID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=101`;

function withTempDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-w14-test-'));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    });
}

function makeOAuthStub(): GoogleOAuthPort {
  const statusObj = {
    hasCredentials: true,
    clientIdHint: 'client',
    authorized: true,
    authorizedEmail: 'ops@example.com',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    pendingAuthUrl: null,
    pendingAuthStartedAt: null,
    lastError: null,
  };
  return {
    status: async () => statusObj,
    importCredentialsJson: async () => statusObj,
    startAuthSession: async () => ({
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      status: statusObj,
    }),
    completeManualAuth: async () => statusObj,
    revokeAuth: async () => ({ ...statusObj, authorized: false }),
    getValidAccessToken: async () => 'token',
    shutdown: async () => {},
  };
}

function makeWorkspaceStub(
  profiles: Array<{
    id: string;
    alias: string;
    browserName: string;
    groupId: string | null;
    order: number;
    online: boolean;
    phase: 'READY' | 'PAUSED' | 'OFFLINE';
    synced: boolean;
    unresolved: number;
    extensionVersion: string;
    capabilities: string[];
    account: { state: 'logged-in'; id: string; name: string; avatar: string | null };
  }> = [],
): WorkspaceService {
  return {
    snapshot: async () => ({
      groups: [],
      profiles,
      combinations: [],
      records: [],
      support: { comboExecution: true, accountIdentity: true, reason: '' },
    }),
  } as unknown as WorkspaceService;
}

function makeBumperStateStub(groups: Array<{ id: string; name: string }> = []): GroupBumperService {
  const settings = BumperSettings.parse({});
  const stateObj: BumperState = {
    groups: groups.map((g, idx) => ({
      id: g.id,
      name: g.name,
      avatarUrl: null,
      folderId: null,
      sortOrder: idx,
      totalBumpedCount: 0,
      createdAt: 1,
      updatedAt: 1,
    })),
    pages: [],
    settings,
    pageSettings: settings,
    comments: [],
    pageComments: [],
    total: 0,
    pageTotal: 0,
    running: false,
    statusText: '',
    profileCounts: {},
    pageBumperRunning: false,
    pageBumperStatusText: '',
    pageBumperProfileCounts: {},
  };
  return { state: async () => stateObj } as unknown as GroupBumperService;
}

test('W14-1: SQLite v67 migration losslessly unifies comments, strips dailyMaxLikesPerAccount, and cleans recordsConfig', async () =>
  withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'v66-seed.sqlite');
    const store1 = await WorkspaceStore.open(dbPath);
    const rec = store1.googleSheets.createLink({
      kind: 'post_records',
      title: '记录表',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
    });
    await store1.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM group_bumper_comments;
      INSERT INTO group_bumper_comments (id, scope, comment_text, used_count, created_at)
      VALUES
        ('cmt-g1', 'group', 'Amen!', 1, 100),
        ('cmt-p1', 'page', 'Amen!', 0, 110),
        ('cmt-p2', 'page', 'God bless you!', 0, 120);
      UPDATE group_bumper_settings
      SET body = '{"maxLikesPerPost":42,"dailyMaxLikesPerAccount":19,"shareToStoryProbability":15}'
      WHERE id = 1;
      UPDATE page_bumper_settings
      SET value = '{"maxLikesPerPost":9,"dailyMaxLikesPerAccount":5}'
      WHERE id = 1;
      UPDATE bluestacks_settings
      SET bumper_settings = '{"maxLikesPerPost":77,"dailyMaxLikesPerAccount":25}',
          page_bumper_settings = '{"maxLikesPerPost":11,"dailyMaxLikesPerAccount":3}'
      WHERE id = 1;
      UPDATE google_sheet_links
      SET config_json = '${JSON.stringify({
        enabled: true,
        machineName: 'PC-1',
        groupBumpMode: 'time_sort',
        groupFallbackToDirect: true,
        pageBumpMode: 'page_timeline',
        pageFallbackToDirect: true,
        bumperSettings: { maxLikesPerPost: 12, dailyMaxLikesPerAccount: 30 },
        pageBumperSettings: { maxLikesPerPost: 5, dailyMaxLikesPerAccount: 9 },
        useSeparatePageComments: true,
        commentPool: ['GroupOnly', 'SharedLine'],
        pageCommentPool: ['SharedLine', 'PageExtra'],
      })}'
      WHERE id = '${rec.id}';
      PRAGMA user_version = 66;
    `);
    raw.close();

    const store2 = await WorkspaceStore.open(dbPath);
    try {
      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const verRow = checkDb.prepare('PRAGMA user_version').get() as { user_version?: number };
        assert.equal(verRow.user_version, 67);
        assert.equal(workspaceSchemaVersion, 67);
        assert.deepEqual(checkDb.prepare('PRAGMA foreign_key_check').all(), []);

        const gRow = checkDb
          .prepare('SELECT body FROM group_bumper_settings WHERE id = 1')
          .get() as {
          body: string;
        };
        assert.equal('dailyMaxLikesPerAccount' in JSON.parse(gRow.body), false);
        const bsRow = checkDb
          .prepare(
            'SELECT bumper_settings, page_bumper_settings FROM bluestacks_settings WHERE id = 1',
          )
          .get() as { bumper_settings: string; page_bumper_settings: string };
        assert.equal('dailyMaxLikesPerAccount' in JSON.parse(bsRow.bumper_settings), false);
        assert.equal(bsRow.bumper_settings, bsRow.page_bumper_settings);

        const recRow = checkDb
          .prepare('SELECT config_json FROM google_sheet_links WHERE id = ?')
          .get(rec.id) as { config_json: string };
        const recRaw = JSON.parse(recRow.config_json) as Record<string, unknown>;
        assert.equal('pageBumperSettings' in recRaw, false);
        assert.equal('useSeparatePageComments' in recRaw, false);
        assert.equal('pageCommentPool' in recRaw, false);
      } finally {
        checkDb.close();
      }

      // Comments merged deduplicated into unified pool
      assert.deepEqual(
        store2.groupBumper.comments('group').map((c) => c.text),
        ['Amen!', 'God bless you!'],
      );
      assert.deepEqual(
        store2.groupBumper.comments('page').map((c) => c.text),
        ['Amen!', 'God bless you!'],
      );
      assert.equal(store2.groupBumper.settings().maxLikesPerPost, 42);
      assert.equal(store2.groupBumper.pageSettings().maxLikesPerPost, 42);
      assert.equal(store2.bluestacks.savedSettings().bumperSettings.maxLikesPerPost, 77);
      assert.equal(store2.bluestacks.savedSettings().pageBumperSettings.maxLikesPerPost, 77);

      const recAfter = store2.googleSheets.getLink(rec.id);
      assert.deepEqual(recAfter?.recordsConfig?.commentPool, [
        'GroupOnly',
        'SharedLine',
        'PageExtra',
      ]);
      assert.equal(recAfter?.recordsConfig?.bumperSettings.maxLikesPerPost, 12);
    } finally {
      await store2.close();
    }
  }));

test('W14-2: Zod schemas silently strip removed legacy keys while still rejecting genuine typos', () => {
  const s = BumperSettings.parse({ maxLikesPerPost: 8, dailyMaxLikesPerAccount: 99 });
  assert.equal(s.maxLikesPerPost, 8);
  assert.equal('dailyMaxLikesPerAccount' in s, false);

  const sPatch = BumperSettingsPatch.parse({ likeProbability: 70, dailyMaxLikesPerAccount: 50 });
  assert.deepEqual(sPatch, { likeProbability: 70 });

  const rc = PostRecordsSheetConfig.parse({
    groupBumpMode: 'direct',
    pageBumperSettings: { maxLikesPerPost: 3 },
    useSeparatePageComments: true,
    pageCommentPool: ['legacy'],
    bumperSettings: { maxLikesPerPost: 6, dailyMaxLikesPerAccount: 12 },
  });
  assert.equal(rc.groupBumpMode, 'direct');
  assert.equal(rc.bumperSettings.maxLikesPerPost, 6);

  const rcPatch = PostRecordsSheetConfigPatch.parse({
    pageBumperSettings: { maxLikesPerPost: 3 },
    bumperSettings: { shareToStoryProbability: 20, dailyMaxLikesPerAccount: 15 },
  });
  assert.deepEqual(rcPatch, { bumperSettings: { shareToStoryProbability: 20 } });

  assert.throws(() => BumperSettings.parse({ bogusTypoKey: 1 }));
  assert.throws(() => PostRecordsSheetConfig.parse({ unknownSheetField: true }));
});

test('W14-3: Unified Chrome & BlueStacks settings/comments + unlimited when global risk disabled + per-post cap intact', async () => {
  const store = await WorkspaceStore.open(':memory:');
  try {
    const p1 = uid();
    const bsInst = deterministicBluestacksId('Pie64_w14');
    store.ensureProfileOrders([p1]);
    store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_w14',
        displayName: 'w14-bs',
        adbPort: 5577,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ]);

    // Saving page settings / comments updates both Chrome & BlueStacks unified views
    store.groupBumper.savePageSettings({ maxLikesPerPost: 2, shareToStoryProbability: 30 });
    assert.equal(store.groupBumper.settings().maxLikesPerPost, 2);
    assert.equal(store.groupBumper.pageSettings().shareToStoryProbability, 30);

    store.groupBumper.saveComments({ texts: ['Line1', 'Line2'] }, 'page');
    assert.deepEqual(
      store.groupBumper.comments('group').map((c) => c.text),
      ['Line1', 'Line2'],
    );
    assert.deepEqual(
      store.bluestacks.comments('page').map((c) => c.text),
      ['Line1', 'Line2'],
    );

    // Global Browser risk limit disabled -> multiple posts same day allowed, but maxLikesPerPost=2 enforced
    store.activityStats.saveBrowserRiskLimits({
      ...DEFAULT_DAILY_RISK_LIMIT_SETTINGS,
      enabled: false,
    });
    for (let i = 0; i < 6; i++) {
      const ok = store.groupBumper.record({
        id: uid(),
        profileId: p1,
        accountId: '1000888',
        groupId: '111',
        groupName: 'G',
        pageId: '615',
        pageName: 'P',
        postId: `9900${i}`,
        postUrl: `https://www.facebook.com/groups/111/posts/9900${i}/`,
        liked: true,
        commentText: null,
        bumpedAt: Date.now(),
        sourceMode: 'group',
      });
      assert.equal(ok, true);
    }
    assert.equal(store.groupBumper.eligibility('1000888', p1, '99009').allowed, true);
    store.groupBumper.record({
      id: uid(),
      profileId: uid(),
      accountId: '1000999',
      groupId: '111',
      groupName: 'G',
      pageId: '615',
      pageName: 'P',
      postId: '99000',
      postUrl: 'https://www.facebook.com/groups/111/posts/99000/',
      liked: true,
      commentText: null,
      bumpedAt: Date.now(),
      sourceMode: 'group',
    });
    assert.equal(store.groupBumper.eligibility('1000777', uid(), '99000').allowed, false);

    // BlueStacks: daily quota comes from global riskLimitSettings, not bumperSettings
    store.bluestacks.savePageBumperSettings({ maxLikesPerPost: 2 });
    assert.equal(store.bluestacks.savedSettings().bumperSettings.maxLikesPerPost, 2);
    store.bluestacks.saveRiskLimitSettings({
      ...DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      enabled: false,
    });
    assert.equal(store.bluestacks.eligibility(bsInst, 'acc-1', '55001').allowed, true);
    store.bluestacks.saveRiskLimitSettings({
      ...DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      enabled: true,
      dailyMaxBumps: 1,
    });
    const blocked = evaluateBluestacksRiskQuota(
      store.bluestacks.savedSettings().riskLimitSettings,
      bsInst,
      {
        groupBumpsToday: 1,
        pageBumpsToday: 0,
        postsToday: 0,
        invitesToday: 0,
        activeLikesToday: 0,
        activeActionsToday: 1,
      },
      'bump',
    );
    assert.equal(blocked.allowed, false);
  } finally {
    await store.close();
  }
});

test('W14-4: manualDispatchSchedule shares WorkPool across rows/accounts/groups, writes back, and handles Chrome & BlueStacks', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
    const futureText = '2099-12-31';

    const rec = repo.createLink({
      kind: 'post_records',
      title: '记录表',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: { enabled: true, machineName: '本机' },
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
        enabled: false,
        targetRecordLinkId: rec.id,
        executionCarrier: 'browser',
        autoWakeBumper: true,
      },
    });

    const schedRows: string[][] = [
      [
        '日期',
        '时间',
        '专页ID',
        '文案',
        '素材',
        '发时间线',
        '目标小组',
        '发布状态',
        '资源编号',
        '已发小组数',
        '缩略图',
      ],
      ['', '', 'pg-sheet-1', '无排期手动发贴文案', '', '', '', '', '', '', ''],
      [futureText, '23:00', 'pg-sheet-2', '未来排期提前手动发', '', '', '', '待发布', '', '', ''],
    ];
    const recRows: string[][] = [
      ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '贴文编号', '资源编号'],
    ];

    const sheetsApi: GoogleSheetsApiPort = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: SPREADSHEET_ID,
        title: 'Book',
        url: SPREADSHEET_URL,
        tabs: [
          { sheetId: 101, title: '发帖记录', rowCount: 100, columnCount: 20 },
          { sheetId: 102, title: '排贴表', rowCount: 100, columnCount: 20 },
        ],
      }),
      readSheetValues: async (_sid, sheetName) => {
        const src = sheetName === '发帖记录' ? recRows : schedRows;
        return { formulaRows: src.map((r) => [...r]), formattedRows: src.map((r) => [...r]) };
      },
      batchUpdateCells: async (_sid, sheetName, updates) => {
        const target = sheetName === '发帖记录' ? recRows : schedRows;
        for (const u of updates) {
          const row = target[u.rowNumber - 1];
          if (row) row[u.colIndex] = u.value;
        }
      },
      appendRows: async (_sid, sheetName, rows) => {
        const target = sheetName === '发帖记录' ? recRows : schedRows;
        for (const r of rows) target.push(r.map((c) => c ?? ''));
      },
      deleteRowsDescending: async () => {},
      ensureHeaderColumn: async (_sid, sheetName, headers, colTitle) => {
        const idx = headers.indexOf(colTitle);
        if (idx >= 0) return idx;
        const target = sheetName === '发帖记录' ? recRows : schedRows;
        target[0]?.push(colTitle);
        return (target[0]?.length ?? 1) - 1;
      },
    };

    type StubProfile = {
      id: string;
      alias: string;
      browserName: string;
      groupId: string | null;
      order: number;
      online: boolean;
      phase: 'READY' | 'PAUSED' | 'OFFLINE';
      synced: boolean;
      unresolved: number;
      extensionVersion: string;
      capabilities: string[];
      account: { state: 'logged-in'; id: string; name: string; avatar: string | null };
    };
    const pOnline: StubProfile = {
      id: 'prof-online',
      alias: '在线号1',
      browserName: '号1',
      groupId: null,
      order: 0,
      online: true,
      phase: 'READY',
      synced: true,
      unresolved: 0,
      extensionVersion: '0.3.93',
      capabilities: [],
      account: { state: 'logged-in', id: '1000111', name: 'Acct One', avatar: null },
    };
    const pOffline: StubProfile = {
      id: 'prof-offline',
      alias: '离线号2',
      browserName: '号2',
      groupId: null,
      order: 1,
      online: false,
      phase: 'OFFLINE',
      synced: false,
      unresolved: 0,
      extensionVersion: '0.3.93',
      capabilities: [],
      account: { state: 'logged-in', id: '1000222', name: 'Acct Two', avatar: null },
    };

    const launchedIds: string[] = [];
    const closedIds: string[] = [];
    const profileById = new Map<string, StubProfile>([
      [pOnline.id, pOnline],
      [pOffline.id, pOffline],
    ]);
    const profileLifecycle: ProfileLifecyclePort = {
      isLaunching: () => false,
      getStatus: async () => [],
      launchProfile: async (id) => ({
        profileId: id,
        browserName: id,
        action: 'open',
        ok: true,
        online: true,
        phase: 'PAUSED',
        synced: true,
        launchable: true,
        elapsedMs: 1,
      }),
      restartProfile: async (id) => ({
        profileId: id,
        browserName: id,
        action: 'restart',
        ok: true,
        online: true,
        phase: 'PAUSED',
        synced: true,
        launchable: true,
        elapsedMs: 1,
      }),
      ensureProfilesOnline: async (ids) => {
        launchedIds.push(...ids);
        for (const id of ids) {
          const target = profileById.get(id);
          if (target) {
            target.online = true;
            target.phase = 'READY';
            target.synced = true;
          }
        }
        return {
          requestedIds: [...ids],
          readyIds: [...ids],
          launchedIds: [...ids],
          failed: [],
          items: [],
        };
      },
      closeProfile: async (id) => {
        closedIds.push(id);
        const target = profileById.get(id);
        if (target) {
          target.online = false;
          target.phase = 'OFFLINE';
          target.synced = false;
        }
        return {
          profileId: id,
          browserName: id,
          action: 'close',
          ok: true,
          online: false,
          phase: 'OFFLINE',
          synced: false,
          launchable: true,
          elapsedMs: 1,
        };
      },
    };

    const chromeDelivered: string[] = [];
    const insertedBumpRecords: Array<Parameters<PostBumpRecordsPort['insert']>[0]> = [];
    let postSeq = 0;

    const automation: SheetAutomationBridgePort = {
      prepareMaterialMedia: async () => ({
        localFilePath: '',
        mediaKind: 'image',
        thumbnailDataUrl: null,
      }),
      cleanupPreparedMedia: async () => {},
      publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
      publishManualWorkPool: async (input) => {
        let postedCount = 0;
        let timelinePosted = false;
        while (!input.cancelled()) {
          const next = await input.claimNextTask();
          if (!next) break;
          postSeq++;
          const key = `${next.material.id}:${next.group.id}`;
          assert.equal(chromeDelivered.includes(key), false, `Duplicate delivery of ${key}`);
          chromeDelivered.push(key);
          const isTl = next.group.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID;
          if (isTl) timelinePosted = true;
          else postedCount++;
          const pid = `99100${postSeq}`;
          const log: PosterLog = {
            id: uid(),
            profileId: input.profileId,
            accountId: input.profileId === pOnline.id ? '1000111' : '1000222',
            accountName: input.profileId === pOnline.id ? 'Acct One' : 'Acct Two',
            accountAvatar: null,
            identityType: 'personal',
            materialId: next.material.id,
            groupId: isTl ? '-' : next.group.id,
            groupName: isTl ? '时间线' : next.group.name,
            groupAvatar: null,
            captionPreview: next.material.caption,
            postId: pid,
            postUrl: isTl
              ? `https://www.facebook.com/1000111/posts/${pid}/`
              : `https://www.facebook.com/groups/${next.group.id}/posts/${pid}/`,
            postedAt: nowMs + postSeq * 1000,
          };
          await input.onPosted(log, next.material, isTl);
        }
        return { postedCount, timelinePosted };
      },
      bumpDirectPosts: async () => [],
      scrapePostMetrics: async () => [],
    };

    const bsInstId = deterministicBluestacksId('Pie64_manual');
    const bsClaimedKeys: string[] = [];
    const bluestacks = {
      state: async () => ({
        config: {
          installDir: null,
          confPath: null,
          detectedInstallDir: null,
          detectedConfPath: null,
          adbReady: true,
          playerReady: true,
        },
        folders: [],
        instances: [
          {
            id: bsInstId,
            instanceKey: 'Pie64_manual',
            displayName: 'BS-M1',
            adbPort: 5588,
            adbSerial: '127.0.0.1:5588',
            fbWidth: 900,
            fbHeight: 1600,
            portrait: true,
            online: true,
            fbLiteInstalled: true,
            fbLiteVersionName: null,
            fbLiteVersionCode: null,
            accountState: 'logged-in',
            accountId: '1000999',
            numericAccountId: '1000999',
            identityType: 'personal',
            accountName: 'BS Personal',
            accountAvatar: null,
            managedIdentities: [],
            folderId: null,
            sortOrder: 0,
            totalBumpedCount: 0,
            lastStatus: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        bumperSettings: BumperSettings.parse({}),
        pageBumperSettings: BumperSettings.parse({}),
        running: false,
        statusText: '',
        profileCounts: {},
        total: 0,
        pageBumperRunning: false,
        pageBumperStatusText: '',
        pageBumperProfileCounts: {},
        pageTotal: 0,
        launchingIds: [],
        closingIds: [],
        inspectingIds: [],
      }),
      runDirectPosterForSheet: async (
        input: Parameters<BluestacksService['runDirectPosterForSheet']>[0],
      ) => {
        let postedCount = 0;
        let timelinePosted = false;
        while (input.claimNextGroupJob) {
          const job = await input.claimNextGroupJob();
          if (!job) break;
          bsClaimedKeys.push(`${job.material.id}:${job.group.id}`);
          const isTl = job.group.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID;
          if (isTl) timelinePosted = true;
          else postedCount++;
          const log: PosterLog = {
            id: uid(),
            profileId: input.instanceId,
            accountId: '1000999',
            accountName: 'BS Personal',
            accountAvatar: null,
            identityType: 'personal',
            materialId: job.material.id,
            groupId: isTl ? '-' : job.group.id,
            groupName: isTl ? '时间线' : job.group.name,
            groupAvatar: null,
            captionPreview: job.material.caption,
            postId: '888001',
            postUrl: isTl
              ? 'https://www.facebook.com/1000999/posts/888001/'
              : `https://www.facebook.com/groups/${job.group.id}/posts/888001/`,
            postedAt: nowMs + 9000,
          };
          await input.onPosted?.(log, isTl);
          input.releaseGroupJob?.(job.group.id, job.material.id, true);
        }
        return { postedCount, timelinePosted };
      },
      runDirectPostsForSheet: async () => ({ bumped: 0 }),
      closeInstanceForce: async () => {},
    } as unknown as BluestacksService;

    const svc = new GoogleSheetsService(repo, {
      workspace: makeWorkspaceStub([pOnline, pOffline]),
      groupBumper: makeBumperStateStub([
        { id: '111111', name: 'Group One' },
        { id: '222222', name: 'Group Two' },
      ]),
      oauth: makeOAuthStub(),
      sheetsApi,
      imageHost: {} as SheetImageHostPort,
      automation,
      profileLifecycle,
      bluestacks,
      postBumpRecords: {
        insert: (recInput: Parameters<PostBumpRecordsPort['insert']>[0]) =>
          insertedBumpRecords.push(recInput),
      } as unknown as PostBumpRecordsPort,
      now: () => nowMs,
    });

    // 1. Chrome manual dispatch: 2 rows x (2 groups + timeline) = 6 unique deliveries
    const chromeRes = await svc.manualDispatchSchedule({
      id: sched.id,
      rowNumbers: [2, 3],
      carrier: 'browser',
      accountIds: [pOnline.id, pOffline.id],
      groupIds: ['111111', '222222'],
      postToTimeline: true,
      closeOnFinish: true,
    });
    assert.equal(chromeRes.postedCount, 4);
    assert.equal(chromeRes.timelinePostedCount, 2);
    assert.equal(chromeRes.failedCount, 0);
    assert.equal(chromeDelivered.length, 6);
    assert.deepEqual(launchedIds, [pOffline.id]);
    assert.deepEqual(closedIds, [pOffline.id]);
    assert.equal(schedRows[1]?.[7], '已完成');
    assert.equal(schedRows[1]?.[9], "'2/2");
    assert.equal(schedRows[2]?.[7], '待发布(已手动发 2 组+时间线)');
    assert.equal(schedRows[2]?.[9], "'2/2");
    assert.equal(insertedBumpRecords.length, 6);
    assert.equal(recRows.length, 7); // header + 6 records

    // 2. BlueStacks manual dispatch: 1 row x (1 group + timeline) = 2 deliveries
    const bsRes = await svc.manualDispatchSchedule({
      id: sched.id,
      rowNumbers: [2],
      carrier: 'bluestacks',
      accountIds: [bsInstId],
      groupIds: ['111111'],
      postToTimeline: true,
      closeOnFinish: false,
    });
    assert.equal(bsRes.postedCount, 1);
    assert.equal(bsRes.timelinePostedCount, 1);
    assert.equal(bsClaimedKeys.length, 2);
    assert.ok(bsClaimedKeys.some((k) => k.endsWith(`:${PAGE_TIMELINE_SYNTHETIC_GROUP_ID}`)));
    assert.equal(insertedBumpRecords.length, 8);
  } finally {
    db.close();
  }
});

test('W14-5: startManualDispatchSchedule returns immediately, rejects concurrent double-start with 409, and runs in background', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const nowMs = Date.UTC(2026, 11, 2, 11, 0, 0);
    const sched = repo.createLink({
      kind: 'post_schedule',
      title: '排贴表异步',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 202,
      sheetName: '排贴表',
      spreadsheetUrl: SPREADSHEET_URL,
      scheduleConfig: {
        enabled: false,
        executionCarrier: 'browser',
        autoWakeBumper: false,
      },
    });
    const schedRows: string[][] = [
      ['专页ID', '文案', '发布状态', '资源编号', '已发小组数'],
      ['pg-1', '异步立即发帖文案', '待发布', '', ''],
    ];
    const sheetsApi: GoogleSheetsApiPort = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: SPREADSHEET_ID,
        title: 'Book',
        url: SPREADSHEET_URL,
        tabs: [{ sheetId: 202, title: '排贴表', rowCount: 50, columnCount: 10 }],
      }),
      readSheetValues: async () => ({
        formulaRows: schedRows.map((r) => [...r]),
        formattedRows: schedRows.map((r) => [...r]),
      }),
      batchUpdateCells: async (_sid, _sheet, updates) => {
        for (const u of updates) {
          const row = schedRows[u.rowNumber - 1];
          if (row) row[u.colIndex] = u.value;
        }
      },
      appendRows: async () => {},
      deleteRowsDescending: async () => {},
      ensureHeaderColumn: async (_sid, _sheet, headers, colTitle) => {
        const idx = headers.indexOf(colTitle);
        if (idx >= 0) return idx;
        schedRows[0]?.push(colTitle);
        return (schedRows[0]?.length ?? 1) - 1;
      },
    };

    const pOnline = {
      id: 'prof-async-1',
      alias: '异步号1',
      browserName: '异步号1',
      groupId: null,
      order: 0,
      online: true,
      phase: 'READY' as const,
      synced: true,
      unresolved: 0,
      extensionVersion: '0.3.93',
      capabilities: [],
      account: { state: 'logged-in' as const, id: '1000888', name: 'Async Acct', avatar: null },
    };

    let gateResolved = false;
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = () => {
        gateResolved = true;
        resolve();
      };
    });
    let deliveredCount = 0;

    const automation: SheetAutomationBridgePort = {
      prepareMaterialMedia: async () => ({
        localFilePath: '',
        mediaKind: 'image',
        thumbnailDataUrl: null,
      }),
      cleanupPreparedMedia: async () => {},
      publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
      publishManualWorkPool: async (input) => {
        await gate;
        let postedCount = 0;
        let timelinePosted = false;
        while (!input.cancelled()) {
          const next = await input.claimNextTask();
          if (!next) break;
          deliveredCount++;
          postedCount++;
          await input.onPosted(
            {
              id: uid(),
              profileId: input.profileId,
              accountId: '1000888',
              accountName: 'Async Acct',
              accountAvatar: null,
              identityType: 'personal',
              materialId: next.material.id,
              groupId: next.group.id,
              groupName: next.group.name,
              groupAvatar: null,
              captionPreview: next.material.caption,
              postId: '777001',
              postUrl: `https://www.facebook.com/groups/${next.group.id}/posts/777001/`,
              postedAt: nowMs + 2000,
            },
            next.material,
            false,
          );
        }
        return { postedCount, timelinePosted };
      },
      bumpDirectPosts: async () => [],
      scrapePostMetrics: async () => [],
    };

    const svc = new GoogleSheetsService(repo, {
      workspace: makeWorkspaceStub([pOnline]),
      groupBumper: makeBumperStateStub([{ id: '333333', name: 'Async Group' }]),
      oauth: makeOAuthStub(),
      sheetsApi,
      imageHost: {} as SheetImageHostPort,
      automation,
      now: () => nowMs,
    });

    await assert.rejects(
      () =>
        svc.startManualDispatchSchedule({
          id: sched.id,
          rowNumbers: [2],
          carrier: 'browser',
          accountIds: [pOnline.id],
          groupIds: [],
          postToTimeline: false,
          closeOnFinish: true,
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('请至少选择一个目标小组或开启「同时发时间线」'),
    );
    assert.equal((await svc.overview()).runningScheduleCount, 0);

    const started = await svc.startManualDispatchSchedule({
      id: sched.id,
      rowNumbers: [2],
      carrier: 'browser',
      accountIds: [pOnline.id],
      groupIds: ['333333'],
      postToTimeline: false,
      closeOnFinish: false,
    });
    assert.equal(gateResolved, false);
    assert.equal(started.started, true);
    assert.match(started.summary, /已启动手动发帖/);
    assert.equal((await svc.overview()).runningScheduleCount, 1);

    await assert.rejects(
      () =>
        svc.startManualDispatchSchedule({
          id: sched.id,
          rowNumbers: [2],
          carrier: 'browser',
          accountIds: [pOnline.id],
          groupIds: ['333333'],
          postToTimeline: false,
          closeOnFinish: false,
        }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'SHEET_SCHEDULE_BUSY' &&
        (err as { status?: number }).status === 409,
    );

    releaseGate();
    for (let i = 0; i < 60; i++) {
      if ((await svc.overview()).runningScheduleCount === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal((await svc.overview()).runningScheduleCount, 0);
    assert.equal(deliveredCount, 1);
    assert.equal(schedRows[1]?.[2], '已完成');
    const logs = repo.listLogs(10);
    assert.ok(logs.some((l) => l.action === 'manual_dispatch_started'));
    assert.ok(logs.some((l) => l.action === 'manual_dispatch_done'));
  } finally {
    db.close();
  }
});
