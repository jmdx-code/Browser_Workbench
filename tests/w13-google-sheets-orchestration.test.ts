import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import { createGoogleSheetsContext } from '../src/application/google-sheets/gs-context-and-library.js';
import {
  recordPostSkipCooldown,
  runRecordsPoll,
} from '../src/application/google-sheets/gs-records-poller.js';
import {
  buildScheduleTargets,
  computeScheduleRetryState,
  isTerminalScheduleError,
} from '../src/application/google-sheets/gs-schedule-helpers.js';
import { runSchedulePoll } from '../src/application/google-sheets/gs-schedule-poller.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import type { Core } from '../src/bridge/core.js';
import { GoogleSheetsAutomationBridge } from '../src/infrastructure/google-sheets-automation-bridge.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import type {
  FilesystemPosterMediaPreparer,
  GroupPosterBrowserAdapter,
} from '../src/infrastructure/group-poster-runner.js';
import type { SqliteGroupBumperRepository } from '../src/infrastructure/group-bumper-store.js';
import type { KernelBridge } from '../src/infrastructure/kernel-bridge.js';
import {
  SqlitePostBumpRecordsRepository,
  ensurePostBumpRecordsSchema,
  syncPosterLogToPostBumpRecords,
} from '../src/infrastructure/post-bump-records-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import { isDirectFacebookPostUrl } from '../src/shared/google-sheets-metrics.js';
import type { PosterLog } from '../src/shared/group-poster.js';

const SID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SCHED_HDR =
  '发帖专页,发帖日期,发帖时间,发帖文案,发帖素材,是否发时间线,发多少小组,资源编号,发布状态,已发小组数量'.split(
    ',',
  );
const REC_HDR = '发帖日期,小组id,小组名字,专页id,专页名字,贴文链接,贴文编号'.split(',');

const fmtDue = (ms: number): [string, string] => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return [
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    `${p(d.getHours())}:${p(d.getMinutes())}`,
  ];
};

type AutoPort = NonNullable<GoogleSheetsService['deps']['automation']>;
type BsPort = NonNullable<GoogleSheetsService['deps']['bluestacks']>;

function createTestRepos() {
  const db = new DatabaseSync(':memory:');
  ensurePostBumpRecordsSchema(db);
  const repo = new SqliteGoogleSheetsRepository(db);
  const postBumpRecords = new SqlitePostBumpRecordsRepository(db);
  return { db, repo, postBumpRecords };
}

function makeSheetHarness(opts: {
  sheets: Record<string, string[][]>;
  profiles?: Array<{ id: string; accountId: string; online: boolean }>;
  groups?: Array<{ id: string; name: string; folderId: string | null }>;
  bsInstances?: Array<{
    id: string;
    name: string;
    accountId: string;
    accountName: string;
    online: boolean;
    folderId?: string | null;
  }>;
  now?: () => number;
  automation?: Partial<AutoPort>;
  bluestacks?: Partial<BsPort>;
  postBumpRecords?: SqlitePostBumpRecordsRepository;
}) {
  const { sheets } = opts;
  const oauth = {
    status: async () => ({
      hasCredentials: true,
      clientIdHint: 'c',
      authorized: true,
      authorizedEmail: 'a@b.c',
      scopes: [],
      pendingAuthUrl: null,
      pendingAuthStartedAt: null,
      lastError: null,
    }),
    importCredentialsJson: async () => {
      throw new Error('unused');
    },
    startAuthSession: async () => {
      throw new Error('unused');
    },
    completeManualAuth: async () => {
      throw new Error('unused');
    },
    revokeAuth: async () => {
      throw new Error('unused');
    },
    getValidAccessToken: async () => 'tok',
    shutdown: async () => {},
  } satisfies GoogleOAuthPort;

  const imageHost: SheetImageHostPort = {
    uploadDataUrlOrUrl: async () => ({
      remoteUrl: 'https://i.gyazo.com/s.png',
      host: 'gyazo',
      cached: false,
    }),
    testUpload: async () => ({ remoteUrl: 'https://i.gyazo.com/t.png', host: 'gyazo' }),
  };

  const sheetsApi: GoogleSheetsApiPort = {
    getSpreadsheetMeta: async (id) => ({
      spreadsheetId: id,
      title: 'Book',
      url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
      tabs: Object.keys(sheets).map((title, i) => ({
        sheetId: 100 + i,
        title,
        rowCount: 200,
        columnCount: 20,
      })),
    }),
    readSheetValues: async (_s, t) => {
      const r = (sheets[t] ?? []).map((x) => [...x]);
      return { formulaRows: r, formattedRows: r };
    },
    readHeaderRow: async (_s, t) => [...(sheets[t]?.[0] ?? [])],
    readColumnValues: async (_s, t, c) => (sheets[t] ?? []).map((x) => x[c] ?? ''),
    batchUpdateCells: async (_s, t, updates) => {
      const rows = sheets[t] ?? [];
      for (const u of updates) {
        while (rows.length < u.rowNumber) rows.push([]);
        const row = rows[u.rowNumber - 1];
        if (row) {
          while (row.length <= u.colIndex) row.push('');
          row[u.colIndex] = u.value;
        }
      }
    },
    appendRows: async (_s, t, nr) => {
      const rows = (sheets[t] ??= []);
      for (const r of nr) rows.push(r.map((c) => c ?? ''));
    },
    deleteRowsDescending: async () => {},
    ensureHeaderColumn: async (_s, t, hdr, title) => {
      const idx = hdr.findIndex((h) => h.trim() === title.trim());
      if (idx >= 0) return idx;
      const rows = (sheets[t] ??= [[]]);
      const h = (rows[0] ??= []);
      h[h.length] = title;
      return h.length - 1;
    },
  };

  const workspace = {
    repository: { targetFolders: async () => [], targetListCommand: async () => {} },
    snapshot: async () => ({
      profiles: (opts.profiles ?? []).map((p) => ({
        id: p.id,
        alias: p.id,
        browserName: p.id,
        groupId: null,
        online: p.online,
        phase: 'READY',
        synced: true,
        managedIdentities: [],
        account: { state: 'logged-in', id: p.accountId, name: p.id, avatar: null },
      })),
    }),
  } as unknown as WorkspaceService;

  const groupBumper = {
    state: async () => ({
      groups: (opts.groups ?? []).map((g) => ({
        ...g,
        avatarUrl: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 0,
        updatedAt: 0,
      })),
      pages: [],
    }),
  } as unknown as GroupBumperService;

  const automation: AutoPort = {
    prepareMaterialMedia: async () => ({
      localFilePath: '',
      mediaKind: 'image',
      thumbnailDataUrl: null,
    }),
    publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
    bumpDirectPosts: async () => [],
    scrapePostMetrics: async () => [],
    ...opts.automation,
  };

  const bluestacks = opts.bluestacks
    ? ({
        state: async () => ({
          instances: (opts.bsInstances ?? []).map((b) => ({
            id: b.id,
            name: b.name,
            displayName: b.name,
            alias: b.name,
            folderId: b.folderId ?? null,
            accountId: b.accountId,
            numericAccountId: b.accountId,
            accountName: b.accountName,
            accountState: 'logged-in',
            online: b.online,
            fbWidth: 720,
            fbHeight: 1280,
          })),
        }),
        isProfileRunning: () => false,
        runDirectPosterForSheet: async () => ({ postedCount: 0, timelinePosted: false }),
        runDirectPostsForSheet: async () => ({ bumped: 0, attempted: 0 }),
        closeInstanceForce: async () => {},
        ...opts.bluestacks,
      } as unknown as BsPort)
    : undefined;

  return {
    workspace,
    groupBumper,
    oauth,
    sheetsApi,
    imageHost,
    automation,
    ...(bluestacks ? { bluestacks } : {}),
    ...(opts.postBumpRecords ? { postBumpRecords: opts.postBumpRecords } : {}),
    claimVerifyDelayMs: 0,
    ...(opts.now ? { now: opts.now } : {}),
  } satisfies GoogleSheetsService['deps'];
}

describe('W13 Google Sheets orchestration', () => {
  it('treats UNKNOWN and unconfirmed errors as terminal and formats 待人工核对 status', () => {
    const samples = [
      'UNKNOWN: 主动回查时间线/小组最新贴文未匹配到本次内容',
      '未检测到发布成功提示',
      '主动回查小组最新贴文未匹配到本次内容',
      '发布结果未确认，请检查',
      '已记入待核对列表',
      '结果待核对',
      'FACEBOOK_REVIEW_CONTENT_OR_DOCUMENT_UNVERIFIED',
    ];
    for (const msg of samples) {
      assert.equal(isTerminalScheduleError(msg), true, `expected terminal: ${msg}`);
      const retry = computeScheduleRetryState(0, msg, 100_000, false);
      assert.equal(retry.terminal, true);
      assert.equal(retry.nextRetryAt, null);
      assert.equal(retry.status, 'failed');
      assert.ok(
        retry.sheetStatus.startsWith('待人工核对：'),
        `expected 待人工核对 prefix, got: ${retry.sheetStatus}`,
      );
    }

    const partialUncertain = computeScheduleRetryState(
      0,
      '\u001b[31mUNKNOWN: 主动回查未匹配\u001b[39m',
      100_000,
      true,
    );
    assert.equal(partialUncertain.terminal, true);
    assert.equal(partialUncertain.nextRetryAt, null);
    assert.equal(partialUncertain.status, 'partial');
    assert.ok(partialUncertain.sheetStatus.startsWith('待人工核对：'));
    assert.ok(!partialUncertain.sheetStatus.includes('\u001b'));
  });

  it('eliminates post_bump_records double-write, writes /pending_posts/<pid>/ to sheet while blocking bump, and quotes postedGroupsCount', async () => {
    const { db, repo, postBumpRecords } = createTestRepos();
    const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
    const [dStr, tStr] = fmtDue(nowMs - 120_000);
    const pendingUrl = 'https://www.facebook.com/groups/777888/pending_posts/999000111/';
    const sheets: Record<string, string[][]> = {
      排贴: [
        SCHED_HDR,
        ['1000111222', dStr, tStr, 'Pending approval test', '', '否', '1', '', '', ''],
      ],
      发帖记录: [REC_HDR],
    };

    const posterLog: PosterLog = {
      id: 'log-w13-dup-1',
      profileId: 'prof-1',
      accountId: '1000111222',
      accountName: 'Page One',
      accountAvatar: null,
      identityType: 'page',
      groupId: '777888',
      groupName: 'Group 777',
      groupAvatar: null,
      materialId: '20261202-P1',
      postId: 'pending-999000111',
      postUrl: pendingUrl,
      captionPreview: 'Pending approval test',
      postedAt: nowMs,
    };

    // Simulate poster runner already syncing PosterLog before handlePosted runs
    syncPosterLogToPostBumpRecords(db, posterLog);

    let bumpedUrls: string[] = [];
    const deps = makeSheetHarness({
      sheets,
      profiles: [
        { id: 'prof-1', accountId: '1000111222', online: true },
        { id: 'bump-1', accountId: '2000111222', online: true },
      ],
      groups: [{ id: '777888', name: 'Group 777', folderId: null }],
      postBumpRecords,
      now: () => nowMs,
      automation: {
        publishScheduledMaterial: async (input) => {
          await input.onPosted(posterLog, false);
          return { postedCount: 1, timelinePosted: false, failureRecorded: false };
        },
        bumpDirectPosts: async (input) => {
          bumpedUrls = input.posts.map((p) => p.postUrl);
          return [];
        },
      },
    });

    const ctx = createGoogleSheetsContext(repo, deps, async () => {});
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: '排贴测试',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 100,
      sheetName: '排贴',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`,
      scheduleConfig: { enabled: true },
    });
    const recLink = repo.createLink({
      kind: 'post_records',
      title: '发帖记录测试',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`,
      recordsConfig: {
        enabled: true,
        machineName: 'PC1',
        bumperProfileIds: ['bump-1'],
      },
    });
    repo.updateLink({ id: schedLink.id, scheduleConfig: { targetRecordLinkId: recLink.id } });

    await runSchedulePoll(ctx, schedLink.id, true);

    // 1. Single deduplicated post_bump_records row with id = 'pbp:' + log.id and sourceLogId = log.id
    const allPostRows = postBumpRecords.list({ recordType: 'post', limit: 50 }).records;
    assert.equal(allPostRows.length, 1);
    assert.equal(allPostRows[0]?.id, `pbp:${posterLog.id}`);
    assert.equal(allPostRows[0]?.sourceLogId, posterLog.id);
    assert.equal(allPostRows[0]?.postUrl, pendingUrl);
    assert.equal(allPostRows[0]?.postId, 'pending-999000111');

    // 2. 已发小组数量 written with leading quote `'1/1` to prevent Sheets date conversion
    const schedRow = sheets['排贴']?.[1] ?? [];
    assert.equal(schedRow[8], '已完成');
    assert.equal(schedRow[9], `'1/1`);

    // 3. /pending_posts/<pid>/ written to 发帖记录 sheet, synced to sheet_record_posts, but blocked from bumping
    assert.equal(sheets['发帖记录']?.length, 2);
    assert.equal(sheets['发帖记录']?.[1]?.[5], pendingUrl);
    assert.equal(isDirectFacebookPostUrl(pendingUrl), false);

    await runRecordsPoll(ctx, recLink.id);
    const cachedRecords = repo.listRecordPosts(recLink.id);
    assert.equal(cachedRecords.length, 1);
    assert.equal(cachedRecords[0]?.postUrl, pendingUrl);
    assert.deepEqual(bumpedUrls, []);

    db.close();
  });

  it('isolates UNKNOWN groups from partial retries, never retries UNKNOWN timeline, and avoids failure double-write', async () => {
    const { db, repo, postBumpRecords } = createTestRepos();
    const nowMs = Date.UTC(2026, 11, 2, 11, 0, 0);
    const [dStr, tStr] = fmtDue(nowMs - 120_000);
    const sheets: Record<string, string[][]> = {
      排贴: [
        SCHED_HDR,
        ['1000111222', dStr, tStr, 'Partial unknown', '', '否', 'g1,g2', '20261202-UNK1', '', ''],
        ['1000111222', dStr, tStr, 'Timeline unknown', '', '是', '0', '20261202-UNK2', '', ''],
      ],
    };

    const attemptedGroupsByRun: string[][] = [];
    let callIdx = 0;
    const deps = makeSheetHarness({
      sheets,
      profiles: [{ id: 'prof-1', accountId: '1000111222', online: true }],
      groups: [
        { id: 'g1', name: 'Group 1', folderId: null },
        { id: 'g2', name: 'Group 2', folderId: null },
      ],
      postBumpRecords,
      now: () => nowMs,
      automation: {
        publishScheduledMaterial: async (input) => {
          callIdx++;
          attemptedGroupsByRun.push(input.targets.map((t) => t.id));
          if (callIdx === 1) {
            await input.onPosted(
              {
                id: 'log-g1',
                profileId: 'prof-1',
                accountId: '1000111222',
                accountName: 'Page',
                accountAvatar: null,
                identityType: 'page',
                groupId: 'g1',
                groupName: 'Group 1',
                groupAvatar: null,
                materialId: '20261202-UNK1',
                postId: '12345',
                postUrl: 'https://www.facebook.com/groups/g1/posts/12345/',
                captionPreview: 'Partial unknown',
                postedAt: nowMs,
              },
              false,
            );
            return {
              postedCount: 1,
              timelinePosted: false,
              error: 'UNKNOWN: 主动回查未匹配',
              uncertainTargets: [
                {
                  isTimeline: false,
                  groupId: 'g2',
                  groupName: 'Group 2',
                  reason: 'UNKNOWN: 主动回查未匹配',
                },
              ],
              failureRecorded: true,
            } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
          }
          return {
            postedCount: 0,
            timelinePosted: false,
            error: 'UNKNOWN: 未检测到发布成功提示',
            uncertainTargets: [
              {
                isTimeline: true,
                groupId: '__page_timeline__',
                groupName: 'Page timeline',
                reason: 'UNKNOWN: 未检测到发布成功提示',
              },
            ],
            failureRecorded: true,
          } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
        },
      },
    });

    const ctx = createGoogleSheetsContext(repo, deps, async () => {});
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: '排贴隔离测试',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 100,
      sheetName: '排贴',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`,
      scheduleConfig: { enabled: true },
    });

    await runSchedulePoll(ctx, schedLink.id, true);

    const item1 = repo.getScheduleItem(schedLink.id, '20261202-UNK1');
    assert.equal(item1?.status, 'partial');
    assert.equal(item1?.nextRetryAt, null);
    assert.ok(sheets['排贴']?.[1]?.[8]?.startsWith('待人工核对'));
    assert.equal(sheets['排贴']?.[1]?.[9], `'1/2`);

    const item2 = repo.getScheduleItem(schedLink.id, '20261202-UNK2');
    assert.equal(item2?.status, 'failed');
    assert.equal(item2?.nextRetryAt, null);
    assert.ok(sheets['排贴']?.[2]?.[8]?.startsWith('待人工核对'));
    // failureRecorded: true prevented duplicate failed post_bump_records insert
    assert.equal(
      postBumpRecords.list({ recordType: 'post', status: 'failed', limit: 50 }).records.length,
      0,
    );

    // Even if user clears status for manual re-run, UNKNOWN group g2 is excluded from buildScheduleTargets
    const excluded = [
      ...(item1?.postedGroupIds ?? []),
      ...(ctx.uncertainGroupIdsByScheduleKey.get(`${schedLink.id}:20261202-UNK1`) ?? []),
    ];
    const remainingTargets = await buildScheduleTargets(
      ctx,
      'Page',
      false,
      'g1,g2',
      null,
      excluded,
    );
    assert.deepEqual(remainingTargets, []);

    if (sheets['排贴']?.[1]) sheets['排贴'][1][8] = '';
    await runSchedulePoll(ctx, schedLink.id, true);
    assert.equal(attemptedGroupsByRun.length, 2); // did NOT re-publish UNK1 or UNK2
    assert.ok(sheets['排贴']?.[1]?.[8]?.startsWith('待人工核对'));

    db.close();
  });

  it('applies content_unavailable 2-worker 6h global cooldown and per-worker 30m->2h skip backoff', async () => {
    const { db, repo } = createTestRepos();
    let nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
    const deps = makeSheetHarness({
      sheets: {
        发帖记录: [
          REC_HDR,
          [
            '2026-12-02 10:00:00',
            'g1',
            'Group 1',
            'p1',
            'Page 1',
            'https://www.facebook.com/groups/g1/posts/555666/',
            'CODE-UNAVAIL',
          ],
          [
            '2026-12-02 10:00:00',
            'g1',
            'Group 1',
            'p1',
            'Page 1',
            'https://www.facebook.com/groups/g1/posts/777888/',
            'CODE-SKIP',
          ],
          ['2026-12-02 10:00:00', 'g1', 'Group 1', 'p1', 'Page 1', '', 'CODE-LINKLESS'],
        ],
      },
      profiles: [
        { id: 'w1', accountId: '201', online: true },
        { id: 'w2', accountId: '202', online: true },
      ],
      now: () => nowMs,
      automation: {
        bumpDirectPosts: async (input) => {
          seenByWorker.push({
            workerId: input.profileId,
            codes: input.posts.map((p) => p.postCode),
          });
          return [];
        },
      },
    });
    const seenByWorker: Array<{ workerId: string; codes: string[] }> = [];
    const ctx = createGoogleSheetsContext(repo, deps, async () => {});

    // 1. content_unavailable: 1 worker does not cool globally, 2nd worker sets 6h cooldown
    const first = recordPostSkipCooldown(
      ctx,
      'link-1',
      'w1',
      'CODE-UNAVAIL',
      '内容不可用（此内容目前无法查看）',
    );
    assert.equal(first.globalCooled, false);
    const second = recordPostSkipCooldown(
      ctx,
      'link-1',
      'w2',
      'CODE-UNAVAIL',
      'content_unavailable',
    );
    assert.equal(second.globalCooled, true);
    assert.equal(
      ctx.unavailablePostConfirmations.get('link-1:CODE-UNAVAIL')?.cooledUntil,
      nowMs + 6 * 3_600_000,
    );

    // 2. Single worker skip backoff: 30m -> 2h
    const s1 = recordPostSkipCooldown(ctx, 'link-1', 'w1', 'CODE-SKIP', 'no_action_bar');
    assert.equal(s1.workerCooldownMs, 30 * 60_000);
    assert.equal(s1.isNavBarFailure, true);
    assert.equal(ctx.workerPostSkipCooldown.get('w1:CODE-SKIP')?.until, nowMs + 30 * 60_000);

    const s2 = recordPostSkipCooldown(ctx, 'link-1', 'w1', 'CODE-SKIP', 'home_tab_bar');
    assert.equal(s2.workerCooldownMs, 2 * 3_600_000);
    assert.equal(s2.isNavBarFailure, true);
    assert.equal(ctx.workerPostSkipCooldown.get('w1:CODE-SKIP')?.until, nowMs + 2 * 3_600_000);

    // Verify runRecordsPoll syncs CODE-LINKLESS to cache, blocks CODE-UNAVAIL globally,
    // blocks CODE-SKIP for w1 while allowing w2, and after 6h allows CODE-UNAVAIL again.
    const recLink = repo.createLink({
      kind: 'post_records',
      title: '记录冷却测试',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`,
      recordsConfig: {
        enabled: true,
        machineName: 'PC1',
        bumperProfileIds: ['w1', 'w2'],
      },
    });
    // Move unavailable confirmation onto recLink.id
    ctx.unavailablePostConfirmations.set(`${recLink.id}:CODE-UNAVAIL`, {
      workers: new Set(['w1', 'w2']),
      cooledUntil: nowMs + 6 * 3_600_000,
    });

    await runRecordsPoll(ctx, recLink.id);
    assert.ok(repo.getRecordPost(recLink.id, 'CODE-LINKLESS'));
    const w1Seen = seenByWorker.find((x) => x.workerId === 'w1')?.codes ?? [];
    const w2Seen = seenByWorker.find((x) => x.workerId === 'w2')?.codes ?? [];
    assert.deepEqual(w1Seen, []);
    assert.deepEqual(w2Seen, ['CODE-SKIP']);

    nowMs += 6 * 3_600_000 + 1000;
    seenByWorker.length = 0;
    await runRecordsPoll(ctx, recLink.id);
    const w1After = seenByWorker.find((x) => x.workerId === 'w1')?.codes ?? [];
    assert.ok(w1After.includes('CODE-UNAVAIL'));
    assert.ok(w1After.includes('CODE-SKIP'));

    db.close();
  });

  it('collects uncertainTargets in GoogleSheetsAutomationBridge.publishScheduledMaterial', async () => {
    const runProfileWorker: GroupPosterBrowserAdapter['runProfileWorker'] = async (
      _pid,
      _files,
      _cfg,
      hooks,
    ) => {
      const t1 = await hooks.claimNextTask();
      assert.ok(t1);
      hooks.onTargetError?.(t1.group.id, 'UNKNOWN: 主动回查未匹配');
    };
    const bridge = new GoogleSheetsAutomationBridge(
      { peers: new Map() } as unknown as Core,
      () => null,
      { runProfileWorker } as unknown as GroupPosterBrowserAdapter,
      {} as unknown as FilesystemPosterMediaPreparer,
      {} as unknown as SqliteGroupBumperRepository,
    );

    const res = await bridge.publishScheduledMaterial({
      profileId: 'p1',
      material: {
        id: 'm1',
        caption: 'hi',
        mediaSource: '',
        mediaKind: 'none',
        background: 'plain',
        aiLabel: 'default',
        localFilePath: null,
        hasThumbnail: false,
        cacheStatus: 'ready',
        cacheError: null,
        selected: true,
        sortOrder: 0,
        usedCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
      targets: [
        {
          id: 'grp-9',
          name: 'Nine',
          avatarUrl: null,
          folderId: null,
          sortOrder: 0,
          totalBumpedCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      onPosted: async () => {},
      onStatus: () => {},
      cancelled: () => false,
    });

    assert.equal(res.postedCount, 0);
    assert.equal(res.failureRecorded, false);
    assert.equal(res.uncertainTargets?.length, 1);
    assert.equal(res.uncertainTargets?.[0]?.groupId, 'grp-9');
    assert.equal(res.uncertainTargets?.[0]?.isTimeline, false);

    // Unused KernelBridge & BluestacksInstance type check
    const _kb: KernelBridge | null = null;
    const _bs: BluestacksInstance | null = null;
    assert.equal(_kb, null);
    assert.equal(_bs, null);
  });

  it('triggers BlueStacks identity sync after >=3 nav-bar skips and suppresses risk_limit failures in runRecordsPoll', async () => {
    const { db, repo, postBumpRecords } = createTestRepos();
    const nowMs = Date.UTC(2026, 11, 2, 13, 0, 0);
    const syncedIds: string[] = [];
    const deps = makeSheetHarness({
      sheets: {
        发帖记录: [
          REC_HDR,
          [
            '2026-12-02 10:00:00',
            'g1',
            'Group 1',
            'p1',
            'Page 1',
            'https://www.facebook.com/groups/g1/posts/101/',
            'C-101',
          ],
          [
            '2026-12-02 10:00:00',
            'g1',
            'Group 1',
            'p1',
            'Page 1',
            'https://www.facebook.com/groups/g1/posts/102/',
            'C-102',
          ],
          [
            '2026-12-02 10:00:00',
            'g1',
            'Group 1',
            'p1',
            'Page 1',
            'https://www.facebook.com/groups/g1/posts/103/',
            'C-103',
          ],
        ],
      },
      profiles: [{ id: 'w-risk', accountId: '301', online: true }],
      bsInstances: [
        {
          id: 'Pie64_13',
          name: 'BS-13',
          accountId: '401',
          accountName: 'Acc13',
          online: true,
        },
      ],
      postBumpRecords,
      now: () => nowMs,
      automation: {
        bumpDirectPosts: async () => {
          throw new Error('RISK_LIMIT: 今日操作已达上限');
        },
      },
      bluestacks: {
        runDirectPostsForSheet: async (rawInput) => {
          const input = rawInput as typeof rawInput & {
            onPostSkipped?: (info: { postCode?: string; postId?: string; reason: string }) => void;
          };
          for (const p of input.posts) {
            input.onPostSkipped?.({
              postCode: p.postCode,
              postId: p.postId,
              reason: 'no_action_bar',
            });
          }
          return { bumped: 0, attempted: input.posts.length };
        },
        syncOnlineInstanceIdentityForSheet: async (id) => {
          syncedIds.push(id);
          return null;
        },
      },
    });
    const ctx = createGoogleSheetsContext(repo, deps, async () => {});
    const recLink = repo.createLink({
      kind: 'post_records',
      title: '蓝蝶熔断测试',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit`,
      recordsConfig: {
        enabled: true,
        machineName: 'PC1',
        bumperProfileIds: ['w-risk'],
        bumperBluestacksIds: ['Pie64_13'],
      },
    });

    await runRecordsPoll(ctx, recLink.id);
    assert.deepEqual(syncedIds, ['Pie64_13']);
    // risk_limit error must NOT insert failed bump record
    assert.equal(postBumpRecords.list({ status: 'failed', limit: 50 }).records.length, 0);

    db.close();
  });
});
