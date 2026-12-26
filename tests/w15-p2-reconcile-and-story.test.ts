import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  ScheduleReconcileTargetResult,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import { createGoogleSheetsContext } from '../src/application/google-sheets/gs-context-and-library.js';
import { runSchedulePoll } from '../src/application/google-sheets/gs-schedule-poller.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import type { ScreenOps } from '../src/infrastructure/bluestacks-device-manager.js';
import {
  SHARE_TO_STORY_OPTION_RE,
  trySharePostToStory,
} from '../src/infrastructure/bluestacks-device/story-share-helper.js';
import {
  makeCanonicalRect,
  parseLiteXml,
  type LiteXmlNode,
  type RectBounds,
} from '../src/infrastructure/bluestacks-vision.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import {
  SqlitePostBumpRecordsRepository,
  ensurePostBumpRecordsSchema,
} from '../src/infrastructure/post-bump-records-store.js';
import { devDiag } from '../src/shared/dev-diagnostics.js';
import { PAGE_TIMELINE_SYNTHETIC_GROUP_ID } from '../src/shared/google-sheets.js';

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

function createTestRepos() {
  const db = new DatabaseSync(':memory:');
  ensurePostBumpRecordsSchema(db);
  const repo = new SqliteGoogleSheetsRepository(db);
  const postBumpRecords = new SqlitePostBumpRecordsRepository(db);
  return { db, repo, postBumpRecords };
}

function makeReconcileHarness(opts: {
  sheets: Record<string, string[][]>;
  profiles?: Array<{ id: string; accountId: string; online: boolean }>;
  groups?: Array<{ id: string; name: string; folderId: string | null }>;
  now?: () => number;
  automation?: Partial<AutoPort>;
  postBumpRecords?: SqlitePostBumpRecordsRepository;
}) {
  const { sheets } = opts;
  const oauth: GoogleOAuthPort = {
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
  };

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

  return {
    workspace,
    groupBumper,
    oauth,
    sheetsApi,
    imageHost,
    automation,
    ...(opts.postBumpRecords ? { postBumpRecords: opts.postBumpRecords } : {}),
    claimVerifyDelayMs: 0,
    ...(opts.now ? { now: opts.now } : {}),
  } satisfies GoogleSheetsService['deps'];
}

function mkPng(
  draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void,
): Buffer {
  const canvas = createCanvas(900, 1600);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 900, 1600);
  draw?.(ctx);
  return canvas.toBuffer('image/png');
}

function xmlNode(
  idx: number,
  text: string,
  bounds: string,
  opts?: { cls?: string; click?: boolean; desc?: string; scrollable?: boolean; children?: string },
): string {
  const cls = opts?.cls ?? 'android.view.View';
  return `<node index="${idx}" text="${text}" content-desc="${opts?.desc ?? ''}" class="${cls}" clickable="${opts?.click ? 'true' : 'false'}" scrollable="${opts?.scrollable ? 'true' : 'false'}" bounds="${bounds}">${opts?.children ?? ''}</node>`;
}

function xmlDoc(body: string): LiteXmlNode | null {
  return parseLiteXml(
    `<hierarchy rotation="0"><node index="0" bounds="[0,0][900,1600]">${body}</node></hierarchy>`,
  );
}

function makeStoryOps(cfg: {
  capture: () => Promise<{ xml: LiteXmlNode | null; png: Buffer }>;
  tap: (x: number, y: number, waitMs?: number) => Promise<void>;
  swipe: (x1: number, y1: number, x2: number, y2: number) => Promise<void>;
  ocr: (png: Buffer, rect: RectBounds) => Promise<string>;
  back?: () => Promise<void>;
}): ScreenOps {
  const noop = async () => {};
  return {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: noop,
    xml: async () => (await cfg.capture()).xml,
    png: async () => (await cfg.capture()).png,
    capture: cfg.capture,
    captureFailureEvidence: async () => null,
    reportAbnormalAndThrow: async () => {
      throw new Error('ABNORMAL_STUB');
    },
    tap: (x, y) => cfg.tap(x, y),
    swipe: (x1, y1, x2, y2) => cfg.swipe(x1, y1, x2, y2),
    back: () => (cfg.back ? cfg.back() : noop()),
    keyevent: noop,
    open: noop,
    openInspect: async () => cfg.capture(),
    healthy: noop,
    abnormal: async () => null,
    abnormalDetail: async () => null,
    paste: noop,
    tapLike: async () => ({ ok: true, afterPng: mkPng() }),
    ocr: cfg.ocr,
    findOcr: async (png, nodes, pat) => {
      for (const n of nodes) {
        const txt = await cfg.ocr(png, n.bounds);
        if (pat.test(txt.replace(/\s+/g, ''))) return { node: n, text: txt };
      }
      return null;
    },
    attachMedia: async () => false,
    dismissMediaPermissions: async () => false,
    dismissDiscard: noop,
    dismissComposerInterstitial: async () => false,
    waitForComposerReady: async () => false,
    tapHomeTab0: async () => null,
    openOwnProfileTimeline: async () => null,
  };
}

describe('W15 P2: Cloud Sheets single-pass AUTO_RECONCILE & FB Lite Story Share hardening', () => {
  it('defers uncertain publish to one read-only AUTO_RECONCILE pass and settles to 已完成 when confirmed', async () => {
    let now = 1_765_000_000_000;
    const [d, t] = fmtDue(now - 60_000);
    const { repo, postBumpRecords } = createTestRepos();
    const recLink = repo.createLink({
      kind: 'post_records',
      title: 'Rec',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: 'Rec',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=101`,
    });
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: 'Sched',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 102,
      sheetName: 'Sched',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=102`,
      scheduleConfig: {
        pollIntervalMinutes: 2,
        executionCarrier: 'browser',
        targetRecordLinkId: recLink.id,
        autoWakeBumper: false,
      },
    });
    const sheets: Record<string, string[][]> = {
      Sched: [SCHED_HDR, ['pg1', d, t, 'Reconcile test caption', '', '否', 'g1', '', '待发布', '']],
      Rec: [REC_HDR],
    };
    let publishCalls = 0;
    let reconcileCalls = 0;
    const harness = makeReconcileHarness({
      sheets,
      profiles: [{ id: 'p1', accountId: 'pg1', online: true }],
      groups: [{ id: 'g1', name: 'Group One', folderId: null }],
      now: () => now,
      postBumpRecords,
      automation: {
        publishScheduledMaterial: async () => {
          publishCalls++;
          return {
            postedCount: 0,
            timelinePosted: false,
            error: 'DOM_CONFIRM_UNKNOWN',
            uncertainTargets: [
              {
                isTimeline: false,
                groupId: 'g1',
                groupName: 'Group One',
                reason: 'DOM_CONFIRM_UNKNOWN',
              },
            ],
          } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
        },
        reconcileUncertainSchedule: async (inp): Promise<ScheduleReconcileTargetResult[]> => {
          reconcileCalls++;
          assert.equal(inp.targets.length, 1);
          assert.equal(inp.targets[0]?.groupId, 'g1');
          return [
            {
              isTimeline: false,
              groupId: 'g1',
              verdict: 'published',
              postId: '987654321098',
              postUrl: 'https://www.facebook.com/groups/g1/posts/987654321098/',
            },
          ];
        },
      },
    });
    const ctx = createGoogleSheetsContext(repo, harness, async () => {});

    // Pass 1: publish fails with uncertain error -> scheduled for AUTO_RECONCILE, not 待人工核对
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(publishCalls, 1);
    assert.equal(reconcileCalls, 0);
    assert.ok(sheets.Sched?.[1]?.[8]?.startsWith('自动复核中'), `got ${sheets.Sched?.[1]?.[8]}`);
    const code = sheets.Sched?.[1]?.[7] ?? '';
    assert.ok(code.length > 0);
    const saved1 = repo.getScheduleItem(schedLink.id, code);
    assert.ok(saved1);
    assert.equal(saved1.status, 'pending');
    assert.equal(saved1.nextRetryAt, now + 35_000);
    assert.ok(saved1.lastError?.startsWith('AUTO_RECONCILE:'));

    // Before 35s elapses: skipped cleanly
    now += 15_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(publishCalls, 1);
    assert.equal(reconcileCalls, 0);

    // After 35s elapses: read-only reconcile confirms published -> settles to 已完成 WITHOUT re-publishing!
    now += 25_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(publishCalls, 1, 'AUTO_RECONCILE must NEVER re-call publishScheduledMaterial');
    assert.equal(reconcileCalls, 1);
    assert.equal(sheets.Sched?.[1]?.[8], '已完成');
    assert.equal(sheets.Sched?.[1]?.[9], "'1/1");
    const saved2 = repo.getScheduleItem(schedLink.id, code);
    assert.equal(saved2?.status, 'completed');
    assert.equal(saved2?.nextRetryAt, null);
    assert.equal(saved2?.lastError, null);
    assert.equal(postBumpRecords.list({ recordType: 'post' }).records.length, 1);
    assert.equal(sheets.Rec?.length, 2);
    assert.ok(sheets.Rec?.[1]?.[5]?.includes('/posts/987654321098/'));
  });

  it('preserves prior timeline+group progress during pending_approval AUTO_RECONCILE settlement', async () => {
    let now = 1_765_100_000_000;
    const [d, t] = fmtDue(now - 60_000);
    const { repo, postBumpRecords } = createTestRepos();
    const recLink = repo.createLink({
      kind: 'post_records',
      title: 'Rec',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 103,
      sheetName: 'Rec',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=103`,
    });
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: 'Sched',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 104,
      sheetName: 'Sched',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=104`,
      scheduleConfig: {
        pollIntervalMinutes: 2,
        executionCarrier: 'browser',
        targetRecordLinkId: recLink.id,
        autoWakeBumper: false,
      },
    });
    const sheets: Record<string, string[][]> = {
      Sched: [SCHED_HDR, ['pg1', d, t, 'Partial reconcile', '', '是', 'g1,g2', '', '待发布', '']],
      Rec: [REC_HDR],
    };
    const harness = makeReconcileHarness({
      sheets,
      profiles: [{ id: 'p1', accountId: 'pg1', online: true }],
      groups: [
        { id: 'g1', name: 'G1', folderId: null },
        { id: 'g2', name: 'G2', folderId: null },
      ],
      now: () => now,
      postBumpRecords,
      automation: {
        publishScheduledMaterial: async (inp) => {
          await inp.onPosted(
            {
              id: 'log-tl',
              profileId: 'p1',
              accountId: 'pg1',
              accountName: 'Page One',
              accountAvatar: null,
              identityType: 'page',
              groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
              groupName: '专页时间线',
              groupAvatar: null,
              materialId: 'm1',
              postId: '111222333',
              postUrl: 'https://www.facebook.com/pg1/posts/111222333/',
              captionPreview: 'Partial reconcile',
              postedAt: now,
            },
            true,
          );
          await inp.onPosted(
            {
              id: 'log-g1',
              profileId: 'p1',
              accountId: 'pg1',
              accountName: 'Page One',
              accountAvatar: null,
              identityType: 'page',
              groupId: 'g1',
              groupName: 'G1',
              groupAvatar: null,
              materialId: 'm1',
              postId: '222333444',
              postUrl: 'https://www.facebook.com/groups/g1/posts/222333444/',
              captionPreview: 'Partial reconcile',
              postedAt: now + 100,
            },
            false,
          );
          return {
            postedCount: 1,
            timelinePosted: true,
            error: '主动回查小组最新贴文未匹配到本次内容',
            uncertainTargets: [
              { isTimeline: false, groupId: 'g2', groupName: 'G2', reason: '未检测到发布成功提示' },
            ],
          } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
        },
        reconcileUncertainSchedule: async () => [
          {
            isTimeline: false,
            groupId: 'g2',
            verdict: 'pending_approval',
            postId: 'pending-777888999',
            postUrl: 'https://www.facebook.com/groups/g2/pending_posts/777888999/',
          },
        ],
      },
    });
    const ctx = createGoogleSheetsContext(repo, harness, async () => {});

    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(sheets.Sched?.[1]?.[8], '自动复核中(小组1/2)');
    const code = sheets.Sched?.[1]?.[7] ?? '';
    const s1 = repo.getScheduleItem(schedLink.id, code);
    assert.equal(s1?.status, 'partial');
    assert.equal(s1?.timelinePosted, true);
    assert.deepEqual(s1?.postedGroupIds, ['g1']);

    now += 40_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(sheets.Sched?.[1]?.[8], '已完成');
    assert.equal(sheets.Sched?.[1]?.[9], "'2/2");
    const s2 = repo.getScheduleItem(schedLink.id, code);
    assert.equal(s2?.timelinePosted, true);
    assert.deepEqual(s2?.postedGroupIds, ['g1', 'g2']);
    assert.equal(postBumpRecords.list({ recordType: 'post' }).records.length, 3);
    assert.ok(sheets.Rec?.some((r) => r[5]?.includes('/pending_posts/777888999/')));
  });

  it('escalates permanently to 待人工核对 on unconfirmed AUTO_RECONCILE and never triggers a 2nd reconcile', async () => {
    let now = 1_765_200_000_000;
    const [d, t] = fmtDue(now - 60_000);
    const { repo, postBumpRecords } = createTestRepos();
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: 'Sched',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 105,
      sheetName: 'Sched',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=105`,
      scheduleConfig: { pollIntervalMinutes: 2, executionCarrier: 'browser' },
    });
    const sheets: Record<string, string[][]> = {
      Sched: [SCHED_HDR, ['pg1', d, t, 'Missing reconcile', '', '否', 'g1', '', '待发布', '']],
    };
    let publishCalls = 0;
    let reconcileCalls = 0;
    const harness = makeReconcileHarness({
      sheets,
      profiles: [{ id: 'p1', accountId: 'pg1', online: true }],
      groups: [{ id: 'g1', name: 'G1', folderId: null }],
      now: () => now,
      postBumpRecords,
      automation: {
        publishScheduledMaterial: async () => {
          publishCalls++;
          return {
            postedCount: 0,
            timelinePosted: false,
            error: 'UNKNOWN: 发布状态未确认',
            uncertainTargets: [
              { isTimeline: false, groupId: 'g1', groupName: 'G1', reason: 'UNKNOWN' },
            ],
          } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
        },
        reconcileUncertainSchedule: async () => {
          reconcileCalls++;
          return [
            {
              isTimeline: false,
              groupId: 'g1',
              verdict: 'missing',
              reason: '未在小组与待审列表找到贴文',
            },
          ];
        },
      },
    });
    const ctx = createGoogleSheetsContext(repo, harness, async () => {});

    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    now += 40_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(publishCalls, 1);
    assert.equal(reconcileCalls, 1);
    assert.ok(sheets.Sched?.[1]?.[8]?.startsWith('待人工核对'), `got ${sheets.Sched?.[1]?.[8]}`);
    const code = sheets.Sched?.[1]?.[7] ?? '';
    const saved = repo.getScheduleItem(schedLink.id, code);
    assert.equal(saved?.status, 'failed');
    assert.equal(saved?.nextRetryAt, null);
    assert.ok(saved?.lastError?.startsWith('AUTO_RECONCILE_DONE:'));

    // Subsequent polls must NEVER schedule a 2nd reconcile or re-publish
    now += 120_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.equal(publishCalls, 1);
    assert.equal(reconcileCalls, 1);
  });

  it('matches multilingual Story Share labels, discovers Story in horizontal carousel swipe, and logs STORY_SHARE_CANDIDATES when missing', async () => {
    for (const label of [
      'Share to your story',
      'Your story',
      '限時動態',
      'ဇာတ်လမ်း',
      '分享到快拍',
      'แชร์ไปยังสตอรี่',
    ]) {
      assert.equal(
        SHARE_TO_STORY_OPTION_RE.test(label.replace(/\s+/g, '')),
        true,
        `expected match for ${label}`,
      );
    }
    assert.equal(SHARE_TO_STORY_OPTION_RE.test('SendinMessenger'), false);

    const feedXml = xmlDoc(
      xmlNode(0, '', '[0,60][900,145]', { desc: 'News Feed' }) +
        xmlNode(1, '', '[0,900][300,970]', { click: true, desc: 'Like' }) +
        xmlNode(2, '', '[600,900][900,970]', { click: true, desc: 'Share' }),
    );
    const carouselXmlBeforeSwipe = xmlDoc(
      xmlNode(0, '', '[0,1080][900,1600]', {
        children: xmlNode(0, '', '[0,1180][900,1420]', {
          cls: 'androidx.recyclerview.widget.RecyclerView',
          scrollable: true,
          children:
            xmlNode(0, '', '[30,1200][210,1360]', { click: true, desc: 'Send in Messenger' }) +
            xmlNode(1, '', '[230,1200][410,1360]', { click: true, desc: 'Copy link' }) +
            xmlNode(2, '', '[430,1200][610,1360]', { click: true, desc: 'Group' }),
        }),
      }),
    );
    const carouselXmlAfterSwipe = xmlDoc(
      xmlNode(0, '', '[0,1080][900,1600]', {
        children: xmlNode(0, '', '[0,1180][900,1420]', {
          cls: 'androidx.recyclerview.widget.RecyclerView',
          scrollable: true,
          children:
            xmlNode(0, '', '[30,1200][210,1360]', { click: true, desc: 'Your story' }) +
            xmlNode(1, '', '[230,1200][410,1360]', { click: true, desc: 'More' }),
        }),
      }),
    );
    const previewXml = xmlDoc(xmlNode(0, 'Share now', '[540,1420][860,1510]', { click: true }));
    const sheetPng = mkPng((ctx) => {
      ctx.fillStyle = '#404040';
      ctx.fillRect(0, 0, 900, 1080);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 1080, 900, 520);
    });
    const feedPng = mkPng();

    let stage: 'feed' | 'sheet' | 'preview' | 'posted' = 'feed';
    let horizSwipes = 0;
    let sharedCallbacks = 0;
    const ops1 = makeStoryOps({
      capture: async () => {
        if (stage === 'sheet') {
          return {
            xml: horizSwipes > 0 ? carouselXmlAfterSwipe : carouselXmlBeforeSwipe,
            png: sheetPng,
          };
        }
        if (stage === 'preview') return { xml: previewXml, png: feedPng };
        return { xml: feedXml, png: feedPng };
      },
      tap: async (x, y) => {
        if (stage === 'feed' && x >= 600 && y >= 900) {
          stage = 'sheet';
        } else if (stage === 'sheet' && horizSwipes > 0 && x <= 220 && y >= 1180) {
          stage = 'preview';
        } else if (stage === 'preview' && y >= 1400) {
          stage = 'posted';
        }
      },
      swipe: async (x1, _y1, x2) => {
        if (stage === 'sheet' && x1 > x2) horizSwipes++;
      },
      ocr: async (_png, rect) => {
        if (stage === 'posted' && rect.y1 <= 150) return 'Shared to your story';
        return '';
      },
    });
    const ok = await trySharePostToStory({
      inst: { identityType: 'personal' },
      ops: ops1,
      shareBounds: makeCanonicalRect(600, 900, 900, 970),
      shareState: { enabled: true, probability: 100, limitHit: false },
      skipProbabilityRoll: true,
      onStoryShare: () => {
        sharedCallbacks++;
      },
    });
    assert.equal(ok, true);
    assert.equal(horizSwipes, 1);
    assert.equal(sharedCallbacks, 1);

    const noStorySheetXml = xmlDoc(
      xmlNode(0, '', '[0,1150][900,1600]', {
        children:
          xmlNode(0, 'Send in Messenger', '[20,1210][880,1290]', { click: true }) +
          xmlNode(1, 'Copy link', '[20,1310][880,1390]', { click: true }),
      }),
    );
    let inBadSheet = false;
    let backed = 0;
    const ops2 = makeStoryOps({
      capture: async () =>
        inBadSheet ? { xml: noStorySheetXml, png: sheetPng } : { xml: feedXml, png: feedPng },
      tap: async () => {
        inBadSheet = true;
      },
      swipe: async () => {},
      ocr: async () => '',
      back: async () => {
        backed++;
        inBadSheet = false;
      },
    });
    const ok2 = await trySharePostToStory({
      inst: { identityType: 'personal' },
      ops: ops2,
      shareBounds: makeCanonicalRect(600, 900, 900, 970),
      shareState: { enabled: true, probability: 100, limitHit: false },
      skipProbabilityRoll: true,
    });
    assert.equal(ok2, false);
    assert.ok(backed >= 1);
    const diagEntry = devDiag
      .recent(50)
      .reverse()
      .find((e) => e.event === 'STORY_SHARE_CANDIDATES');
    assert.ok(diagEntry, 'expected STORY_SHARE_CANDIDATES diagnostic entry');
    const cands = diagEntry.data?.candidates as Array<{ label: string }> | undefined;
    assert.ok(Array.isArray(cands) && cands.length >= 2);
  });

  it('never records pending_approval for timeline posts when postUrl is missing or dirty in post_bump_records', async () => {
    let now = 1_765_300_000_000;
    const [d, t] = fmtDue(now - 60_000);
    const { repo, postBumpRecords } = createTestRepos();
    const recLink = repo.createLink({
      kind: 'post_records',
      title: 'Rec',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 106,
      sheetName: 'Rec',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=106`,
    });
    const schedLink = repo.createLink({
      kind: 'post_schedule',
      title: 'Sched',
      spreadsheetId: SID,
      spreadsheetTitle: 'Book',
      sheetId: 107,
      sheetName: 'Sched',
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=107`,
      scheduleConfig: {
        pollIntervalMinutes: 2,
        executionCarrier: 'browser',
        targetRecordLinkId: recLink.id,
        autoWakeBumper: false,
      },
    });
    const sheets: Record<string, string[][]> = {
      Sched: [
        SCHED_HDR,
        ['pg1', d, t, 'Timeline no-url test', '', '是', '0', '', '待发布', ''],
        ['pg1', d, t, 'Timeline reconcile dirty row', '', '是', '0', '', '待发布', ''],
      ],
      Rec: [REC_HDR],
    };

    const harness = makeReconcileHarness({
      sheets,
      profiles: [{ id: 'p1', accountId: 'pg1', online: true }],
      now: () => now,
      postBumpRecords,
      automation: {
        publishScheduledMaterial: async (inp) => {
          if (inp.material.caption === 'Timeline no-url test') {
            await inp.onPosted(
              {
                id: 'log-tl-nourl',
                profileId: 'p1',
                accountId: 'pg1',
                accountName: 'Page One',
                accountAvatar: null,
                identityType: 'page',
                groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                groupName: '专页时间线',
                groupAvatar: null,
                materialId: 'm1',
                postId: '',
                postUrl: '',
                captionPreview: 'Timeline no-url test',
                postedAt: now,
              },
              true,
            );
            return { postedCount: 0, timelinePosted: true };
          }
          // Second row fails with uncertain error after a dirty pending_approval timeline row exists
          postBumpRecords.insert({
            id: 'dirty-tl-pending',
            recordType: 'post',
            carrier: 'browser',
            status: 'success',
            profileId: 'p1',
            accountName: 'p1',
            groupId: '',
            groupName: '专页时间线',
            pageId: 'pg1',
            pageName: 'Page One',
            postId: 'pending_approval',
            postUrl: '',
            captionPreview: 'Timeline reconcile dirty row',
            createdAt: now,
          });
          return {
            postedCount: 0,
            timelinePosted: false,
            error: 'DOM_CONFIRM_UNKNOWN',
            uncertainTargets: [
              {
                isTimeline: true,
                groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                groupName: '专页时间线',
                reason: 'DOM_CONFIRM_UNKNOWN',
              },
            ],
          } as unknown as { postedCount: number; timelinePosted: boolean; error?: string };
        },
        reconcileUncertainSchedule: async () => [
          {
            isTimeline: true,
            groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
            verdict: 'missing',
            reason: '时间线未确认到贴文',
          },
        ],
      },
    });
    const ctx = createGoogleSheetsContext(repo, harness, async () => {});

    // Run poll #1: row 1 completes timeline without URL (must NOT write pending_approval); row 2 defers to AUTO_RECONCILE
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    const tlRecords = postBumpRecords
      .list({ recordType: 'post' })
      .records.filter((r) => r.captionPreview === 'Timeline no-url test');
    assert.equal(tlRecords.length, 1);
    assert.notEqual(tlRecords[0]?.postId, 'pending_approval');
    assert.equal(tlRecords[0]?.postId, '');
    const tlSheetRec = sheets.Rec?.find((r) => r[2] === '专页时间线');
    assert.ok(tlSheetRec);
    assert.equal(tlSheetRec[5], '');

    // Run poll #2 after delay: dirty pending_approval timeline row in post_bump_records must NOT confirm row 2
    now += 40_000;
    await runSchedulePoll(ctx, schedLink.id, false, undefined, { autoReconcileDelayMs: 35_000 });
    assert.ok(sheets.Sched?.[2]?.[8]?.startsWith('待人工核对'), `got ${sheets.Sched?.[2]?.[8]}`);
  });
});
