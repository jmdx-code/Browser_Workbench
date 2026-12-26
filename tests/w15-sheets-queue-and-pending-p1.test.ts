import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import type { BluestacksService } from '../src/application/bluestacks-service.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import { createGoogleSheetsContext } from '../src/application/google-sheets/gs-context-and-library.js';
import { runRecordsPoll } from '../src/application/google-sheets/gs-records-poller.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import { createTestWorkboard } from '../src/application/workboard.js';
import type { BluestacksDeviceManager } from '../src/infrastructure/bluestacks-device-manager.js';
import { BluestacksGroupPosterRunner } from '../src/infrastructure/bluestacks-poster-runner.js';
import { deterministicBluestacksId } from '../src/infrastructure/bluestacks-store.js';
import { parseLiteXml, type RectBounds } from '../src/infrastructure/bluestacks-vision.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import {
  SqlitePostBumpRecordsRepository,
  ensurePostBumpRecordsSchema,
} from '../src/infrastructure/post-bump-records-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import { PAGE_TIMELINE_SYNTHETIC_GROUP_ID } from '../src/shared/google-sheets.js';
import { BumperSettings, type BumperTarget } from '../src/shared/group-bumper.js';
import type { PosterLog, PosterMaterial } from '../src/shared/group-poster.js';

const SPREADSHEET_ID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=101`;

const xmlDoc = (inner: string) =>
  parseLiteXml(
    `<hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,0][900,1600]">${inner}</node></hierarchy>`,
    900,
    1600,
  );

const nodeXml = (
  index: number,
  text: string,
  bounds: string,
  opts: { cls?: string; click?: boolean; desc?: string; childrenXml?: string } = {},
) =>
  `<node index="${index}" text="${text}" resource-id="" class="${opts.cls ?? 'android.view.View'}" package="com.facebook.lite" content-desc="${opts.desc ?? ''}" clickable="${opts.click ? 'true' : 'false'}" long-clickable="false" focused="false" scrollable="false" bounds="${bounds}">${opts.childrenXml ?? ''}</node>`;

function mkPng(
  draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void,
): Buffer {
  const c = createCanvas(900, 1600);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 900, 1600);
  draw?.(ctx);
  return c.toBuffer('image/png');
}

const mkOAuthStub = (): GoogleOAuthPort => ({
  status: async () => ({
    hasCredentials: true,
    clientIdHint: 'c',
    authorized: true,
    authorizedEmail: 'ops@example.com',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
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
});

const mkBsInstance = (
  key: string,
  overrides: Partial<BluestacksInstance> = {},
): BluestacksInstance => ({
  id: deterministicBluestacksId(key),
  instanceKey: key,
  displayName: 'BlueStacks App Player 8',
  alias: null,
  folderId: null,
  sortOrder: 0,
  adbPort: 5565,
  serial: '127.0.0.1:5565',
  fbWidth: 900,
  fbHeight: 1600,
  online: true,
  fbLiteInstalled: true,
  accountState: 'logged-in',
  accountId: '100011223344',
  accountName: 'Mawi Page',
  numericAccountId: '100011223344',
  identityType: 'personal',
  managedIdentities: [],
  avatarUrl: null,
  lastStatus: null,
  updatedAt: 1000,
  ...overrides,
});

describe('W15 P1: Cloud Sheets Queue Telemetry & BlueStacks my_pending_content Fallback', () => {
  it('1. Schedule & Manual dispatch expose rich activeProfiles (carrier, deviceLabel, steps) and queuedJobs in overview()', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const repo = new SqliteGoogleSheetsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 15, 0, 0);
      const bsInst = mkBsInstance('Pie64_8', {
        accountId: '615900011122',
        numericAccountId: '615900011122',
        accountName: 'Grace Page',
        identityType: 'page',
      });
      const chromeProf = {
        id: 'prof-queue-1',
        alias: '',
        browserName: 'Chrome一号',
        groupId: null,
        order: 0,
        online: true,
        phase: 'READY' as const,
        synced: true,
        unresolved: 0,
        extensionVersion: '0.3.93',
        capabilities: [],
        account: {
          state: 'logged-in' as const,
          id: '615900099999',
          name: 'Acct Chrome',
          avatar: null,
        },
      };
      const sched = repo.createLink({
        kind: 'post_schedule',
        title: '排贴队列测试',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '排贴表',
        spreadsheetUrl: SPREADSHEET_URL,
        scheduleConfig: { enabled: true, executionCarrier: 'bluestacks', autoWakeBumper: false },
      });
      const schedRows: string[][] = [
        [
          '发帖专页',
          '发帖日期',
          '发帖时间',
          '发帖文案',
          '是否发时间线',
          '发多少小组',
          '资源编号',
          '发布状态',
          '已发小组数',
        ],
        [
          '615900011122',
          '2026-12-02',
          '14:00',
          'First row',
          '是',
          '0',
          '20261202-ROW1',
          '待发布',
          '',
        ],
        [
          '615900011122',
          '2026-12-02',
          '14:05',
          'Second queued row',
          '是',
          '0',
          '20261202-ROW2',
          '待发布',
          '',
        ],
      ];
      const sheetsApi: GoogleSheetsApiPort = {
        getSpreadsheetMeta: async () => ({
          spreadsheetId: SPREADSHEET_ID,
          title: 'Book',
          url: SPREADSHEET_URL,
          tabs: [{ sheetId: 101, title: '排贴表', rowCount: 30, columnCount: 10 }],
        }),
        readSheetValues: async () => ({
          formulaRows: schedRows.map((r) => [...r]),
          formattedRows: schedRows.map((r) => [...r]),
        }),
        batchUpdateCells: async (_sid, _sn, ups) => {
          for (const u of ups) {
            const row = schedRows[u.rowNumber - 1];
            if (row) row[u.colIndex] = u.value;
          }
        },
        appendRows: async () => {},
        deleteRowsDescending: async () => {},
        ensureHeaderColumn: async () => 0,
      };

      const capturedSnapshots: Array<{
        activeProfiles: Array<{
          profileId: string;
          carrier?: string;
          deviceLabel?: string;
          state?: string;
          steps?: Array<{ label: string; status: string }>;
        }>;
        queuedJobs: Array<{ id: string; resourceCode?: string; carrier: string }>;
      }> = [];

      let releaseRow1: () => void = () => {};
      let row1Entered = false;
      let svcRef: GoogleSheetsService | null = null;
      const bluestacks = {
        state: async () => ({ instances: [bsInst], folders: [] }),
        runDirectPosterForSheet: async (input: {
          material: PosterMaterial;
          onPosted?: (log: PosterLog, isTimeline: boolean) => Promise<void>;
        }) => {
          if (input.material.id === '20261202-ROW1' && !row1Entered) {
            row1Entered = true;
            if (svcRef) {
              const ov = await svcRef.overview();
              capturedSnapshots.push({
                activeProfiles: ov.activeProfiles,
                queuedJobs: ov.queuedJobs ?? [],
              });
            }
            await new Promise<void>((r) => {
              releaseRow1 = r;
            });
          }
          await input.onPosted?.(
            {
              id: randomUUID(),
              profileId: bsInst.id,
              accountId: '615900011122',
              accountName: 'Grace Page',
              accountAvatar: null,
              identityType: 'page',
              materialId: input.material.id,
              groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
              groupName: '时间线',
              groupAvatar: null,
              captionPreview: input.material.caption,
              postId: '12345',
              postUrl: 'https://www.facebook.com/615900011122/posts/12345/',
              postedAt: nowMs,
            },
            true,
          );
          return { postedCount: 0, timelinePosted: true };
        },
      } as unknown as BluestacksService;

      const svc = new GoogleSheetsService(repo, {
        workspace: {
          snapshot: async () => ({
            groups: [],
            profiles: [chromeProf],
            combinations: [],
            records: [],
          }),
        } as unknown as WorkspaceService,
        groupBumper: {
          state: async () => ({
            groups: [
              {
                id: '111',
                name: 'Group One',
                avatarUrl: null,
                folderId: null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            pages: [
              {
                id: '615900011122',
                name: 'Grace Page',
                avatarUrl: null,
                folderId: null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          }),
        } as unknown as GroupBumperService,
        oauth: mkOAuthStub(),
        sheetsApi,
        imageHost: {} as SheetImageHostPort,
        bluestacks,
        workboard: createTestWorkboard(),
        now: () => nowMs,
      });
      svcRef = svc;

      const pollPromise = svc.triggerSchedulePoll(sched.id);
      for (let i = 0; i < 40 && !row1Entered; i++) await new Promise((r) => setTimeout(r, 15));
      assert.equal(row1Entered, true);
      releaseRow1();
      await pollPromise;

      const mid = capturedSnapshots[0];
      assert.ok(mid);
      assert.equal(mid.activeProfiles[0]?.carrier, 'bluestacks');
      assert.equal(mid.activeProfiles[0]?.deviceLabel, '蓝蝶 #8');
      assert.equal(mid.activeProfiles[0]?.state, 'running');
      assert.equal(mid.activeProfiles[0]?.steps?.length, 3);
      assert.equal(mid.queuedJobs.length, 1);
      assert.equal(mid.queuedJobs[0]?.resourceCode, '20261202-ROW2');

      const afterOv = await svc.overview();
      assert.equal(afterOv.activeProfiles.length, 0);
      assert.equal((afterOv.queuedJobs ?? []).length, 0);

      // Manual Chrome dispatch also populates chrome carrier + queued target jobs cleanly
      let manualMidActive: (typeof capturedSnapshots)[0]['activeProfiles'] = [];
      let manualMidQueued: (typeof capturedSnapshots)[0]['queuedJobs'] = [];
      const manualSvc = new GoogleSheetsService(repo, {
        workspace: {
          snapshot: async () => ({
            groups: [],
            profiles: [chromeProf],
            combinations: [],
            records: [],
          }),
        } as unknown as WorkspaceService,
        groupBumper: {
          state: async () => ({
            groups: [
              {
                id: '111',
                name: 'Group One',
                avatarUrl: null,
                folderId: null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              },
              {
                id: '222',
                name: 'Group Two',
                avatarUrl: null,
                folderId: null,
                sortOrder: 1,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            pages: [],
          }),
        } as unknown as GroupBumperService,
        oauth: mkOAuthStub(),
        sheetsApi,
        imageHost: {} as SheetImageHostPort,
        automation: {
          prepareMaterialMedia: async () => ({
            localFilePath: '',
            mediaKind: 'image',
            thumbnailDataUrl: null,
          }),
          cleanupPreparedMedia: async () => {},
          publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
          publishManualWorkPool: async (inp) => {
            const first = await inp.claimNextTask();
            const ov = await manualSvc.overview();
            manualMidActive = ov.activeProfiles;
            manualMidQueued = ov.queuedJobs ?? [];
            while (await inp.claimNextTask()) {}
            return { postedCount: first ? 1 : 0, timelinePosted: false };
          },
          bumpDirectPosts: async () => [],
          scrapePostMetrics: async () => [],
        } satisfies SheetAutomationBridgePort,
        workboard: createTestWorkboard(),
        now: () => nowMs,
      });

      await manualSvc.manualDispatchSchedule({
        id: sched.id,
        rowNumbers: [2],
        carrier: 'browser',
        accountIds: [chromeProf.id],
        groupIds: ['111', '222'],
        postToTimeline: false,
        closeOnFinish: false,
      });
      assert.equal(manualMidActive[0]?.carrier, 'chrome');
      assert.equal(manualMidActive[0]?.deviceLabel, 'Chrome一号');
      assert.equal(manualMidActive[0]?.state, 'running');
      assert.equal(manualMidQueued.length, 1);
      assert.equal(manualMidQueued[0]?.carrier, 'chrome');
    } finally {
      db.close();
    }
  });

  it('2. runRecordsPoll exposes waiting carriers in queuedJobs & rich activeProfiles telemetry for Chrome + BlueStacks', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensurePostBumpRecordsSchema(db);
      const repo = new SqliteGoogleSheetsRepository(db);
      const postBumpRecords = new SqlitePostBumpRecordsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 16, 0, 0);
      const bs1 = mkBsInstance('Pie64_1', { online: true });
      const bs2 = mkBsInstance('Pie64_2', {
        online: true,
        adbPort: 5575,
        serial: '127.0.0.1:5575',
      });
      const recLink = repo.createLink({
        kind: 'post_records',
        title: '记录队列测试',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '发帖记录',
        spreadsheetUrl: SPREADSHEET_URL,
        recordsConfig: {
          enabled: true,
          machineName: 'PC1',
          bumperBluestacksIds: [bs1.id, bs2.id],
          bumperSettings: BumperSettings.parse({ maxLikesPerPost: 10 }),
        },
      });
      const recRows: string[][] = [
        ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '贴文编号', 'PC1'],
        [
          '2026-12-02',
          '111',
          'G1',
          '222',
          'P1',
          'https://www.facebook.com/groups/111/posts/901/',
          'C1',
          '0',
        ],
      ];
      const wb = createTestWorkboard({ bluestacksConcurrency: 1 });
      let sawWaitingBs = false;
      let sawRunningBs = false;

      const bluestacks = {
        state: async () => ({ instances: [bs1, bs2], folders: [] }),
        runDirectPostsForSheet: async (req: {
          instanceId: string;
          onPostDone?: (res: { postId: string }) => Promise<void>;
        }) => {
          const active = ctx.activeProfiles.get(req.instanceId);
          const queued = ctx.queuedJobsByLink.get(recLink.id) ?? [];
          if (
            active?.carrier === 'bluestacks' &&
            active.state === 'running' &&
            active.steps?.length === 3
          ) {
            sawRunningBs = true;
          }
          if (queued.some((q) => q.carrier === 'bluestacks')) sawWaitingBs = true;
          await req.onPostDone?.({ postId: 'C1' });
          return { bumped: 1 };
        },
      } as unknown as BluestacksService;

      const ctx = createGoogleSheetsContext(
        repo,
        {
          workspace: {
            snapshot: async () => ({ profiles: [], groups: [], combinations: [], records: [] }),
          } as unknown as WorkspaceService,
          groupBumper: {
            state: async () => ({ groups: [], pages: [] }),
          } as unknown as GroupBumperService,
          oauth: mkOAuthStub(),
          sheetsApi: {
            getSpreadsheetMeta: async () => ({
              spreadsheetId: SPREADSHEET_ID,
              title: 'Book',
              url: SPREADSHEET_URL,
              tabs: [{ sheetId: 101, title: '发帖记录', rowCount: 10, columnCount: 10 }],
            }),
            readSheetValues: async () => ({
              formulaRows: recRows.map((r) => [...r]),
              formattedRows: recRows.map((r) => [...r]),
            }),
            batchUpdateCells: async () => {},
            appendRows: async () => {},
            deleteRowsDescending: async () => {},
            ensureHeaderColumn: async (_s, _n, hdrs) => hdrs.indexOf('PC1'),
          },
          imageHost: {} as SheetImageHostPort,
          bluestacks,
          postBumpRecords,
          workboard: wb,
          now: () => nowMs,
        },
        async () => {},
      );

      await runRecordsPoll(ctx, recLink.id, wb);
      assert.equal(sawRunningBs, true);
      assert.equal(sawWaitingBs, true);
      assert.equal((ctx.queuedJobsByLink.get(recLink.id) ?? []).length, 0);
      assert.equal(ctx.activeProfiles.size, 0);
    } finally {
      db.close();
    }
  });

  it('3. BlueStacks Poster checks /groups/<gid>/my_pending_content before UNKNOWN and confirms matching pending post', async () => {
    const inst = mkBsInstance('Pie64_pend', {
      accountId: '1000888999',
      numericAccountId: '1000888999',
    });
    const pastedPng = mkPng((ctx) => {
      ctx.fillStyle = '#111111';
      ctx.fillRect(40, 320, 500, 60);
    });
    const runPendingCase = async (pendingHasMatch: boolean, copyUrl: string | null) => {
      let stage: 'group' | 'composer' | 'after' | 'pending_content' = 'group';
      let pasted = false;
      const openedUrls: string[] = [];
      const logs: PosterLog[] = [];
      const devices = {
        ensureReadyAndLoggedIn: async () => inst,
        screencap: async () => (stage === 'composer' && pasted ? pastedPng : mkPng()),
        dumpXml: async () => {
          if (stage === 'group')
            return xmlDoc(nodeXml(0, '', '[80,740][840,810]', { click: true }));
          if (stage === 'composer')
            return xmlDoc(
              nodeXml(0, '', '[30,300][860,650]', {
                cls: 'com.facebook.lite.TextInputView',
                click: true,
              }) + nodeXml(1, '发布', '[720,55][880,120]', { click: true }),
            );
          if (stage === 'pending_content' && pendingHasMatch) {
            return xmlDoc(
              nodeXml(0, '', '[0,300][900,410]', {
                childrenXml:
                  nodeXml(0, '', '[18,310][88,380]', { click: true }) +
                  nodeXml(1, '', '[96,310][600,395]', {
                    childrenXml: nodeXml(0, 'Mawi Page', '[96,310][320,350]', { click: true }),
                  }) +
                  nodeXml(2, '', '[820,315][888,380]', { click: true, desc: '更多' }),
              }) + nodeXml(1, 'Pending content group caption test', '[20,420][860,500]'),
            );
          }
          return xmlDoc(nodeXml(0, 'Empty feed', '[0,200][900,300]'));
        },
        openDeepLink: async (_s: string, url: string) => {
          openedUrls.push(url);
          if (url.includes('/my_pending_content')) stage = 'pending_content';
        },
        tap900: async (_s: string, x: number, y: number) => {
          if (stage === 'group' && y >= 740 && y <= 810) stage = 'composer';
          else if (stage === 'composer' && x >= 700 && y <= 130) stage = 'after';
        },
        swipe900: async () => {},
        keyevent: async () => {},
        pasteIntoFocused: async () => {
          pasted = true;
        },
        detectAbnormalScreen: async () => null,
        cleanupPushedMedia: async () => {},
        copyLinkFromMoreMenu: async () => (stage === 'pending_content' ? copyUrl : null),
      } as unknown as BluestacksDeviceManager;

      const runner = new BluestacksGroupPosterRunner(
        devices,
        {
          recognizeBounds: async (_p: Buffer, b: RectBounds) => {
            if (stage === 'group' && b.y1 >= 740 && b.y2 <= 810) return '写点什么';
            if (stage === 'composer' && b.y1 <= 130) return '发布';
            if (stage === 'pending_content' && pendingHasMatch) {
              return 'Pending content group caption test 刚刚';
            }
            return '';
          },
          close: () => {},
        },
        {
          recordPost: (log) => {
            logs.push(log);
            return true;
          },
        },
      );
      const groupTarget: BumperTarget = {
        id: '777888999',
        name: 'Pending Group',
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const mat: PosterMaterial = {
        id: 'mat-pend-1',
        caption: 'Pending content group caption test',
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
        createdAt: 1,
        updatedAt: 1,
      };
      const out = await runner.run(
        inst.id,
        [mat],
        [groupTarget],
        { maxGroupsPerInstance: 1, postToTimeline: false },
        AbortSignal.timeout(60_000),
        { status: () => {}, posted: () => {} },
      );
      return { out, openedUrls, logs };
    };

    const matchedWithUrl = await runPendingCase(
      true,
      'https://www.facebook.com/groups/777888999/pending_posts/123456789/',
    );
    assert.ok(
      matchedWithUrl.openedUrls.some((u) => u.endsWith('/groups/777888999/my_pending_content')),
    );
    assert.equal(matchedWithUrl.out.posted, 1);
    assert.equal(matchedWithUrl.logs[0]?.postId, 'pending-123456789');
    assert.equal(
      matchedWithUrl.logs[0]?.postUrl,
      'https://www.facebook.com/groups/777888999/pending_posts/123456789/',
    );

    const matchedFallbackUrl = await runPendingCase(true, null);
    assert.equal(matchedFallbackUrl.out.posted, 1);
    assert.equal(matchedFallbackUrl.logs[0]?.postId, 'pending_approval');
    assert.equal(
      matchedFallbackUrl.logs[0]?.postUrl,
      'https://www.facebook.com/groups/777888999/my_pending_content',
    );

    const unmatched = await runPendingCase(false, null);
    assert.equal(unmatched.out.posted, 0);
    assert.equal(unmatched.out.skipped, 1);
    assert.match(unmatched.out.notes[0] ?? '', /UNKNOWN:/);
  });
});
