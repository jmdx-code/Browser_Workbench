import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import type { BluestacksService } from '../src/application/bluestacks-service.js';
import { syncOnlineInstanceIdentityForSheet } from '../src/application/bluestacks/bs-scheduled-and-sheets.js';
import {
  createBluestacksServiceContext,
  type BluestacksBumperRunnerPort,
  type BluestacksDeviceController,
  type BluestacksServiceRepository,
} from '../src/application/bluestacks/bs-types.js';
import { FeatureExecutionRegistry } from '../src/application/feature-execution-registry.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import {
  createGoogleSheetsContext,
  readGrid,
} from '../src/application/google-sheets/gs-context-and-library.js';
import { runRecordsPoll } from '../src/application/google-sheets/gs-records-poller.js';
import {
  collectDueScheduleRows,
  resetStuckRowsForLink,
} from '../src/application/google-sheets/gs-schedule-helpers.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import { createTestWorkboard } from '../src/application/workboard.js';
import { switchGroupSortToNewest } from '../src/infrastructure/bluestacks-bumper-runner/bumper-nav-and-match.js';
import type {
  BluestacksDeviceManager,
  ScreenOps,
} from '../src/infrastructure/bluestacks-device-manager.js';
import { BluestacksGroupPosterRunner } from '../src/infrastructure/bluestacks-poster-runner.js';
import { deterministicBluestacksId } from '../src/infrastructure/bluestacks-store.js';
import {
  findGroupSortButtonNode,
  parseLiteXml,
  type OcrRecognizer,
  type RectBounds,
} from '../src/infrastructure/bluestacks-vision.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import {
  SqlitePostBumpRecordsRepository,
  ensurePostBumpRecordsSchema,
} from '../src/infrastructure/post-bump-records-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import {
  PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
  resolveScheduleColumns,
} from '../src/shared/google-sheets.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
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
  opts: {
    cls?: string;
    click?: boolean;
    scrollable?: boolean;
    desc?: string;
    childrenXml?: string;
  } = {},
) =>
  `<node index="${index}" text="${text}" resource-id="" class="${opts.cls ?? 'android.view.View'}" package="com.facebook.lite" content-desc="${opts.desc ?? ''}" clickable="${opts.click ? 'true' : 'false'}" long-clickable="false" focused="false" scrollable="${opts.scrollable ? 'true' : 'false'}" bounds="${bounds}">${opts.childrenXml ?? ''}</node>`;

const HOME_TAB_BAR_NODES = [0, 1, 2, 3, 4, 5]
  .map((i) => nodeXml(i, '', `[${i * 150},90][${(i + 1) * 150},160]`, { click: true }))
  .join('');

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

const mkInstance = (
  key: string,
  overrides: Partial<BluestacksInstance> = {},
): BluestacksInstance => ({
  id: deterministicBluestacksId(key),
  instanceKey: key,
  displayName: 'BlueStacks App Player 13',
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
  accountName: '',
  numericAccountId: '100011223344',
  identityType: 'personal',
  managedIdentities: [],
  avatarUrl: null,
  lastStatus: null,
  updatedAt: 1000,
  ...overrides,
});

const mkMaterial = (id: string, caption = 'W15 poster caption'): PosterMaterial => ({
  id,
  caption,
  mediaSource: '',
  mediaKind: 'none',
  background: 'plain',
  aiLabel: 'default',
  localFilePath: null,
  hasThumbnail: false,
  cacheStatus: 'ready',
  cacheError: null,
  selected: true,
  usedCount: 0,
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
});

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

describe('W15 P0: BlueStacks Poster/Vision & Cloud Sheets Fixes', () => {
  it('1. Auto-Join tolerates J0ingroup & solid-blue wide fallback (excluding Invite/Joined) and uses bluestacksDisplayTitle', async () => {
    const blueBtnPng = mkPng((ctx) => {
      ctx.fillStyle = '#1877f2';
      ctx.fillRect(20, 620, 860, 56);
    });
    const pastedPng = mkPng((ctx) => {
      ctx.fillStyle = '#1877f2';
      ctx.fillRect(20, 620, 860, 56);
      ctx.fillStyle = '#111111';
      ctx.fillRect(40, 320, 500, 60);
    });
    const inst = mkInstance('Pie64_13', {
      accountName: '',
      displayName: 'BlueStacks App Player 13',
    });
    const runJoinCase = async (ocrLabel: string) => {
      let stage: 'group' | 'joined' | 'composer' | 'after' = 'group';
      let pasted = false;
      const taps: Array<{ x: number; y: number }> = [];
      const recordedLogs: PosterLog[] = [];
      const devices = {
        ensureReadyAndLoggedIn: async () => inst,
        screencap: async () => (pasted ? pastedPng : blueBtnPng),
        dumpXml: async () => {
          if (stage === 'group') {
            return xmlDoc(
              nodeXml(0, '', '[20,620][880,676]', { click: true }) +
                nodeXml(1, '', '[80,740][840,810]', { click: true }),
            );
          }
          if (stage === 'joined') {
            return xmlDoc(nodeXml(1, '', '[80,740][840,810]', { click: true }));
          }
          if (stage === 'composer') {
            return xmlDoc(
              nodeXml(0, '', '[30,300][860,650]', {
                cls: 'com.facebook.lite.TextInputView',
                click: true,
              }) + nodeXml(1, '发布', '[720,55][880,120]', { click: true }),
            );
          }
          return xmlDoc(
            nodeXml(0, '', '[0,300][900,410]', {
              childrenXml:
                nodeXml(0, '', '[18,310][88,380]', { click: true }) +
                nodeXml(1, '', '[96,310][600,395]', {
                  childrenXml: nodeXml(0, '蓝蝶 #13', '[96,310][320,350]', { click: true }),
                }) +
                nodeXml(2, '', '[820,315][888,380]', { click: true, desc: '更多' }),
            }),
          );
        },
        openDeepLink: async () => {},
        tap900: async (_s: string, x: number, y: number) => {
          taps.push({ x, y });
          if (stage === 'group' && y >= 620 && y <= 676) stage = 'joined';
          else if ((stage === 'group' || stage === 'joined') && y >= 740 && y <= 810)
            stage = 'composer';
          else if (stage === 'composer' && x >= 700 && y <= 130) stage = 'after';
        },
        swipe900: async () => {},
        keyevent: async () => {},
        pasteIntoFocused: async () => {
          pasted = true;
        },
        detectAbnormalScreen: async () => null,
        cleanupPushedMedia: async () => {},
        copyLinkFromMoreMenu: async () => 'https://www.facebook.com/groups/555666/posts/999001/',
      } as unknown as BluestacksDeviceManager;

      const ocr: OcrRecognizer = {
        recognizeBounds: async (_png: Buffer, b: RectBounds) => {
          if (stage === 'group' && b.y1 >= 620 && b.y2 <= 676) return ocrLabel;
          if ((stage === 'group' || stage === 'joined') && b.y1 >= 740 && b.y2 <= 810)
            return '写点什么';
          if (stage === 'after') return '已发布';
          return '';
        },
        close: () => {},
      };
      const runner = new BluestacksGroupPosterRunner(devices, ocr, {
        recordPost: (log) => {
          recordedLogs.push(log);
          return true;
        },
      });
      await runner.run(
        inst.id,
        [mkMaterial('m-join')],
        [
          {
            id: '555666',
            name: 'G',
            avatarUrl: null,
            folderId: null,
            sortOrder: 0,
            totalBumpedCount: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        { maxGroupsPerInstance: 1, postToTimeline: false },
        AbortSignal.timeout(15_000),
        { status: () => {}, posted: () => {} },
      );
      return { taps, recordedLogs };
    };

    const noisyJoin = await runJoinCase('J0ingroup');
    assert.ok(
      noisyJoin.taps.some((t) => t.y >= 620 && t.y <= 676),
      'must tap J0ingroup button',
    );
    assert.equal(noisyJoin.recordedLogs[0]?.accountName, '蓝蝶 #13');

    const fallbackJoin = await runJoinCase('l01n gr0up');
    assert.ok(
      fallbackJoin.taps.some((t) => t.y >= 620 && t.y <= 676),
      'must tap solid-blue wide button when OCR is noisy',
    );

    const excludedInvite = await runJoinCase('Invite');
    assert.equal(
      excludedInvite.taps.some((t) => t.y >= 620 && t.y <= 676),
      false,
      'must NOT tap Invite button',
    );
  });

  it('2. findGroupSortButtonNode matches nested FB Lite 524 containers & switchGroupSortToNewest tolerates 新帖芊', async () => {
    // Nested container with height > 240 where label & button sit in separate nested wrappers inside main feed RecyclerView
    const nested524Xml = xmlDoc(
      nodeXml(0, '', '[0,150][900,1550]', {
        cls: 'androidx.recyclerview.widget.RecyclerView',
        scrollable: true,
        childrenXml: nodeXml(0, '', '[0,360][900,820]', {
          childrenXml:
            nodeXml(0, '', '[0,360][900,450]', {
              childrenXml:
                nodeXml(0, '', '[12,380][280,435]', {
                  childrenXml: nodeXml(0, '最相关', '[20,388][150,428]', { click: false }),
                }) +
                nodeXml(1, '', '[790,378][888,438]', {
                  childrenXml: nodeXml(0, '', '[815,388][878,428]', { click: true }),
                }),
            }) + nodeXml(1, '', '[0,460][900,810]', { click: false }),
        }),
      }),
    );
    const sortBtn = findGroupSortButtonNode(nested524Xml);
    assert.ok(sortBtn, 'nested FB Lite 524 sort bar must match findGroupSortButtonNode');
    assert.equal(sortBtn.bounds.x1, 815);
    assert.equal(sortBtn.bounds.w, 63);

    // switchGroupSortToNewest accepts OCR typo "新帖芊"
    const whitePng = mkPng();
    const sheetPng = mkPng((ctx) => {
      ctx.fillStyle = '#303030';
      ctx.fillRect(0, 0, 900, 1200);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 1200, 900, 400);
    });
    const sortSheetXml = xmlDoc(
      nodeXml(0, '最相关', '[0,1290][900,1380]', { click: true }) +
        nodeXml(1, '新帖芊', '[0,1390][900,1490]', { click: true }),
    );
    let phase: 'init' | 'sheet' | 'after' = 'init';
    const tapped: number[] = [];
    const ops = {
      serial: '127.0.0.1:5615',
      sw: 900,
      sh: 1600,
      guard: () => {},
      wait: async () => {},
      xml: async () => (phase === 'sheet' ? sortSheetXml : nested524Xml),
      png: async () => (phase === 'sheet' ? sheetPng : whitePng),
      capture: async () => ({
        xml: phase === 'sheet' ? sortSheetXml : nested524Xml,
        png: phase === 'sheet' ? sheetPng : whitePng,
      }),
      tap: async (x: number, y: number) => {
        tapped.push(y);
        if (phase === 'init' && x >= 815) phase = 'sheet';
        else if (phase === 'sheet' && y >= 1390 && y <= 1490) phase = 'after';
      },
      back: async () => {},
      swipe: async () => {},
      ocr: async (_p: Buffer, b: RectBounds) => {
        if (phase === 'init') return '最相关';
        if (phase === 'sheet') return b.y1 === 1390 ? '新帖芊' : '最相关';
        return '新帖芊';
      },
    } as unknown as ScreenOps;
    assert.equal(await switchGroupSortToNewest(ops), true);
    assert.ok(tapped.includes(1440));
  });

  it('3. Timeline post scrolls own profile to reveal y1>=220 card before extracting URL, and never marks pending_approval', async () => {
    const inst = mkInstance('Pie64_tl');
    const makeCardXml = () =>
      xmlDoc(
        nodeXml(0, '', '[0,310][900,415]', {
          childrenXml:
            nodeXml(0, '', '[18,320][88,390]', { click: true }) +
            nodeXml(1, '', '[96,315][620,400]', {
              childrenXml:
                nodeXml(0, 'Page Owner', '[96,315][320,355]', { click: true }) +
                nodeXml(1, '刚刚', '[96,360][220,395]', { click: false }),
            }) +
            nodeXml(2, '', '[820,320][890,390]', { click: true, desc: '更多' }),
        }) + nodeXml(1, 'Timeline scroll test', '[20,440][860,500]'),
      );

    // Case A: 1 scroll needed on own profile timeline before card y1>=220 appears -> extracts URL
    let stage: 'home' | 'composer' | 'submitted' | 'profile_top' | 'profile_scrolled' = 'home';
    const logsA: PosterLog[] = [];
    const runnerA = new BluestacksGroupPosterRunner(
      {
        ensureReadyAndLoggedIn: async () => inst,
        screencap: async () => mkPng(),
        dumpXml: async () => {
          if (stage === 'home')
            return xmlDoc(
              HOME_TAB_BAR_NODES + nodeXml(6, '', '[80,180][820,250]', { click: true }),
            );
          if (stage === 'composer')
            return xmlDoc(
              nodeXml(0, '', '[30,300][860,650]', {
                cls: 'com.facebook.lite.TextInputView',
                click: true,
              }) + nodeXml(1, '发布', '[720,55][880,120]', { click: true }),
            );
          if (stage === 'submitted') return xmlDoc(HOME_TAB_BAR_NODES);
          if (stage === 'profile_top')
            return xmlDoc(nodeXml(0, 'Profile Header', '[0,80][900,800]'));
          return makeCardXml();
        },
        openDeepLink: async () => {},
        tap900: async (_s: string, x: number, y: number) => {
          if (stage === 'home' && y >= 170 && y <= 260) stage = 'composer';
          else if (stage === 'composer' && x >= 700 && y <= 130) stage = 'submitted';
        },
        swipe900: async () => {
          if (stage === 'profile_top') stage = 'profile_scrolled';
        },
        keyevent: async () => {},
        pasteIntoFocused: async () => {},
        detectAbnormalScreen: async () => null,
        cleanupPushedMedia: async () => {},
        openOwnProfileTimeline: async () => {
          stage = 'profile_top';
          return { xml: xmlDoc(nodeXml(0, 'Profile Header', '[0,80][900,800]')), png: mkPng() };
        },
        copyLinkFromMoreMenu: async () => 'https://www.facebook.com/100011223344/posts/777888999/',
      } as unknown as BluestacksDeviceManager,
      {
        recognizeBounds: async (_p: Buffer, b: RectBounds) => {
          if (stage === 'home' && b.y1 >= 170 && b.y2 <= 260) return '分享新鲜事';
          if (stage === 'composer' && b.y1 <= 130) return '发布';
          if (stage === 'submitted') return '已发布';
          if (stage === 'profile_scrolled') return '刚刚 Timeline scroll test';
          return '';
        },
        close: () => {},
      },
      {
        recordPost: (log) => {
          logsA.push(log);
          return true;
        },
      },
    );
    const outA = await runnerA.run(
      inst.id,
      [mkMaterial('m-tl-1', 'Timeline scroll test')],
      [],
      { postToTimeline: true, maxGroupsPerInstance: 0 },
      AbortSignal.timeout(15_000),
      { status: () => {}, posted: () => {} },
    );
    assert.equal(outA.posted, 1);
    assert.equal(logsA[0]?.postId, '777888999');
    assert.equal(logsA[0]?.postUrl, 'https://www.facebook.com/100011223344/posts/777888999/');

    // Case B: even when copyLink returns null on timeline, NEVER return pendingApproval or write pending_approval
    let stageB: 'home' | 'composer' | 'submitted' | 'profile' = 'home';
    const logsB: PosterLog[] = [];
    const runnerB = new BluestacksGroupPosterRunner(
      {
        ensureReadyAndLoggedIn: async () => inst,
        screencap: async () => mkPng(),
        dumpXml: async () => {
          if (stageB === 'home')
            return xmlDoc(
              HOME_TAB_BAR_NODES + nodeXml(6, '', '[80,180][820,250]', { click: true }),
            );
          if (stageB === 'composer')
            return xmlDoc(
              nodeXml(0, '', '[30,300][860,650]', {
                cls: 'com.facebook.lite.TextInputView',
                click: true,
              }) + nodeXml(1, '发布', '[720,55][880,120]', { click: true }),
            );
          if (stageB === 'submitted') return xmlDoc(HOME_TAB_BAR_NODES);
          return makeCardXml();
        },
        openDeepLink: async () => {},
        tap900: async (_s: string, x: number, y: number) => {
          if (stageB === 'home' && y >= 170 && y <= 260) stageB = 'composer';
          else if (stageB === 'composer' && x >= 700 && y <= 130) stageB = 'submitted';
        },
        swipe900: async () => {},
        keyevent: async () => {},
        pasteIntoFocused: async () => {},
        detectAbnormalScreen: async () => null,
        cleanupPushedMedia: async () => {},
        openOwnProfileTimeline: async () => {
          stageB = 'profile';
          return { xml: makeCardXml(), png: mkPng() };
        },
        copyLinkFromMoreMenu: async () => null,
      } as unknown as BluestacksDeviceManager,
      {
        recognizeBounds: async (_p: Buffer, b: RectBounds) => {
          if (stageB === 'home' && b.y1 >= 170 && b.y2 <= 260) return '分享新鲜事';
          if (stageB === 'composer' && b.y1 <= 130) return '发布';
          if (stageB === 'submitted') return '待审核';
          return '';
        },
        close: () => {},
      },
      {
        recordPost: (log) => {
          logsB.push(log);
          return true;
        },
      },
    );
    await runnerB.run(
      inst.id,
      [mkMaterial('m-tl-2', 'Timeline no-link test')],
      [],
      { postToTimeline: true, maxGroupsPerInstance: 0 },
      AbortSignal.timeout(15_000),
      { status: () => {}, posted: () => {} },
    );
    assert.notEqual(logsB[0]?.postId, 'pending_approval');
    assert.equal(logsB[0]?.postId, '');
  });

  it('4. resetStuckRowsForLink & collectDueScheduleRows resolve 4GGV4B partial deadlock without infinite failed retries', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const repo = new SqliteGoogleSheetsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
      const link = repo.createLink({
        kind: 'post_schedule',
        title: '排贴',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '排贴',
        spreadsheetUrl: SPREADSHEET_URL,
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
        ],
        [
          '61594530994165',
          '2026-12-02',
          '10:00',
          'Partial stuck row',
          '是',
          '2',
          '20261202-4GGV4B',
          '发布中(电脑1号#9999)…',
        ],
        [
          '61594530994165',
          '2026-12-02',
          '10:00',
          'Legacy stranded row',
          '是',
          '2',
          '20261202-LEGACY',
          '待发布',
        ],
        [
          '61594530994165',
          '2026-12-02',
          '10:00',
          'Genuinely maxed partial',
          '是',
          '2',
          '20261202-MAXED',
          '待发布',
        ],
      ];
      repo.upsertScheduleItem({
        linkId: link.id,
        resourceCode: '20261202-4GGV4B',
        pageId: '61594530994165',
        scheduledAt: nowMs - 60_000,
        caption: 'Partial stuck row',
        mediaSource: '',
        aiLabel: 'default',
        postTimeline: true,
        groupsSpec: '2',
        thumbnailUrl: null,
        status: 'running',
        timelinePosted: true,
        postedGroupIds: [],
        targetGroupCount: 2,
        postedGroupCount: 0,
        errorMessage: null,
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowMs - 10_000,
      });
      repo.upsertScheduleItem({
        linkId: link.id,
        resourceCode: '20261202-LEGACY',
        pageId: '61594530994165',
        scheduledAt: nowMs - 60_000,
        caption: 'Legacy stranded row',
        mediaSource: '',
        aiLabel: 'default',
        postTimeline: true,
        groupsSpec: '2',
        thumbnailUrl: null,
        status: 'partial',
        timelinePosted: true,
        postedGroupIds: [],
        targetGroupCount: 2,
        postedGroupCount: 0,
        errorMessage: null,
        attemptCount: 0,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowMs - 10_000,
      });
      repo.upsertScheduleItem({
        linkId: link.id,
        resourceCode: '20261202-MAXED',
        pageId: '61594530994165',
        scheduledAt: nowMs - 60_000,
        caption: 'Genuinely maxed partial',
        mediaSource: '',
        aiLabel: 'default',
        postTimeline: true,
        groupsSpec: '2',
        thumbnailUrl: null,
        status: 'partial',
        timelinePosted: true,
        postedGroupIds: [],
        targetGroupCount: 2,
        postedGroupCount: 0,
        errorMessage: 'max retries',
        attemptCount: 3,
        nextRetryAt: null,
        lastError: 'max retries',
        updatedAt: nowMs - 10_000,
      });

      const sheetsApi: GoogleSheetsApiPort = {
        getSpreadsheetMeta: async () => ({
          spreadsheetId: SPREADSHEET_ID,
          title: 'Book',
          url: SPREADSHEET_URL,
          tabs: [{ sheetId: 101, title: '排贴', rowCount: 20, columnCount: 10 }],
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
          sheetsApi,
          imageHost: {} as SheetImageHostPort,
          now: () => nowMs,
        },
        async () => {},
      );

      const rst = await resetStuckRowsForLink(ctx, link.id);
      assert.equal(rst.resetCount, 1);
      assert.equal(schedRows[1]?.[7], '待续跑(时间线已发·已发0组)');
      const item4g = repo.getScheduleItem(link.id, '20261202-4GGV4B');
      assert.equal(item4g?.status, 'partial');
      assert.equal(item4g?.nextRetryAt, nowMs);

      const grid = await ctx.readGrid(link.id, { force: true });
      const due = await collectDueScheduleRows(
        ctx,
        link,
        grid,
        resolveScheduleColumns(grid.headers),
        false,
      );
      const dueCodes = due.map((d) => d.existingResourceCode);
      assert.deepEqual(dueCodes, ['20261202-4GGV4B', '20261202-LEGACY']);
    } finally {
      db.close();
    }
  });

  it('5. gs-records-poller awaits syncOnlineInstanceIdentityForSheet BEFORE closeInstanceForce and evicts verification instance', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensurePostBumpRecordsSchema(db);
      const repo = new SqliteGoogleSheetsRepository(db);
      const postBumpRecords = new SqlitePostBumpRecordsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 13, 0, 0);
      const inst13 = mkInstance('Pie64_13', { online: false, updatedAt: 1000 });
      const recLink = repo.createLink({
        kind: 'post_records',
        title: '记录表',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '发帖记录',
        spreadsheetUrl: SPREADSHEET_URL,
        recordsConfig: {
          enabled: true,
          machineName: 'PC1',
          bumperBluestacksIds: [inst13.id],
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
        [
          '2026-12-02',
          '111',
          'G1',
          '222',
          'P1',
          'https://www.facebook.com/groups/111/posts/902/',
          'C2',
          '0',
        ],
        [
          '2026-12-02',
          '111',
          'G1',
          '222',
          'P1',
          'https://www.facebook.com/groups/111/posts/903/',
          'C3',
          '0',
        ],
      ];
      const callOrder: string[] = [];
      let syncCompleted = false;
      let runPostsCalls = 0;

      const bluestacks = {
        state: async () => ({
          instances: [inst13],
          folders: [],
        }),
        runDirectPostsForSheet: async (req: {
          posts: Array<{ postCode: string; postId: string }>;
          onPostSkipped?: (info: { postCode?: string; postId?: string; reason: string }) => void;
        }) => {
          runPostsCalls++;
          for (const p of req.posts) {
            req.onPostSkipped?.({
              postCode: p.postCode,
              postId: p.postId,
              reason: 'home_tab_bar: 跳转回首页未检测到目标帖子',
            });
          }
          return { bumped: 0 };
        },
        syncOnlineInstanceIdentityForSheet: async () => {
          callOrder.push('sync_start');
          await new Promise((r) => setTimeout(r, 20));
          syncCompleted = true;
          callOrder.push('sync_end');
          return { ...inst13, online: true, accountState: 'verification' as const };
        },
        closeInstanceForce: async () => {
          callOrder.push(syncCompleted ? 'close_after_sync' : 'close_before_sync');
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
              tabs: [{ sheetId: 101, title: '发帖记录', rowCount: 20, columnCount: 10 }],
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
          workboard: createTestWorkboard(),
          now: () => nowMs,
        },
        async () => {},
      );

      const wb = createTestWorkboard();
      await runRecordsPoll(ctx, recLink.id, wb);
      assert.deepEqual(callOrder, ['sync_start', 'sync_end', 'close_after_sync']);
      assert.equal(runPostsCalls, 1);
      assert.ok(
        repo.listLogs(10).some((l) => l.action === 'records_bump_bluestacks_evicted'),
        'must log eviction warning',
      );

      // Next poll round must NOT run Pie64_13 again (evicted from active rotation!)
      await runRecordsPoll(ctx, recLink.id, wb);
      assert.equal(runPostsCalls, 1);
    } finally {
      db.close();
    }
  });

  it('6. readGrid excludes empty template rows on post_schedule, and manualDispatch formats timeline+0/N partial status & preserves sheet postTimeline', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const repo = new SqliteGoogleSheetsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 14, 0, 0);
      const sched = repo.createLink({
        kind: 'post_schedule',
        title: '排贴表',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '排贴表',
        spreadsheetUrl: SPREADSHEET_URL,
        scheduleConfig: { enabled: false, executionCarrier: 'browser', autoWakeBumper: false },
      });
      const schedRows: string[][] = [
        [
          '发帖专页',
          '发帖日期',
          '发帖时间',
          '发帖文案',
          '发帖素材',
          '是否发时间线',
          '发多少小组',
          '资源编号',
          '发布状态',
          '已发小组数',
        ],
        [
          'pg-1',
          '2026-12-02',
          '10:00',
          'Real row QUMPTV',
          '',
          '否',
          '2',
          '20261202-QUMPTV',
          '待发布',
          '',
        ],
        // Template default row: only 是否发时间线='是' and 发多少小组='10' filled; all core columns empty!
        ['', '', '', '', '', '是', '10', '', '', ''],
      ];
      const sheetsApi: GoogleSheetsApiPort = {
        getSpreadsheetMeta: async () => ({
          spreadsheetId: SPREADSHEET_ID,
          title: 'Book',
          url: SPREADSHEET_URL,
          tabs: [{ sheetId: 101, title: '排贴表', rowCount: 50, columnCount: 12 }],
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
      const profile = {
        id: 'prof-w15-1',
        alias: '号1',
        browserName: '号1',
        groupId: null,
        order: 0,
        online: true,
        phase: 'READY' as const,
        synced: true,
        unresolved: 0,
        extensionVersion: '0.3.93',
        capabilities: [],
        account: { state: 'logged-in' as const, id: '1000555', name: 'Acct', avatar: null },
      };

      const ctx = createGoogleSheetsContext(
        repo,
        {
          workspace: {
            snapshot: async () => ({
              groups: [],
              profiles: [profile],
              combinations: [],
              records: [],
            }),
          } as unknown as WorkspaceService,
          groupBumper: {
            state: async () => ({
              groups: [
                {
                  id: '111',
                  name: 'G1',
                  avatarUrl: null,
                  folderId: null,
                  sortOrder: 0,
                  totalBumpedCount: 0,
                  createdAt: 1,
                  updatedAt: 1,
                },
                {
                  id: '222',
                  name: 'G2',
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
          now: () => nowMs,
        },
        async () => {},
      );
      const grid = await readGrid(ctx, sched.id, { force: true });
      assert.equal(grid.rows.length, 1);
      assert.equal(grid.rows[0]?.rowNumber, 2);

      // Manual dispatch where timeline succeeds, 0/2 groups succeed, and user stops -> clear status + preserves sheet postTimeline=false
      const svc = new GoogleSheetsService(repo, {
        workspace: {
          snapshot: async () => ({
            groups: [],
            profiles: [profile],
            combinations: [],
            records: [],
          }),
        } as unknown as WorkspaceService,
        groupBumper: {
          state: async () => ({
            groups: [
              {
                id: '111',
                name: 'G1',
                avatarUrl: null,
                folderId: null,
                sortOrder: 0,
                totalBumpedCount: 0,
                createdAt: 1,
                updatedAt: 1,
              },
              {
                id: '222',
                name: 'G2',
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
            if (first && first.group.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID) {
              await inp.onPosted(
                {
                  id: randomUUID(),
                  profileId: inp.profileId,
                  accountId: '1000555',
                  accountName: 'Acct',
                  accountAvatar: null,
                  identityType: 'personal',
                  materialId: first.material.id,
                  groupId: '-',
                  groupName: '时间线',
                  groupAvatar: null,
                  captionPreview: first.material.caption,
                  postId: '991122',
                  postUrl: 'https://www.facebook.com/1000555/posts/991122/',
                  postedAt: nowMs,
                },
                first.material,
                true,
              );
            }
            await svc.stopLinkWork(sched.id);
            return { postedCount: 0, timelinePosted: true };
          },
          bumpDirectPosts: async () => [],
          scrapePostMetrics: async () => [],
        } satisfies SheetAutomationBridgePort,
        now: () => nowMs,
      });

      await svc.manualDispatchSchedule({
        id: sched.id,
        rowNumbers: [2],
        carrier: 'browser',
        accountIds: [profile.id],
        groupIds: ['111', '222'],
        postToTimeline: true,
        closeOnFinish: false,
      });
      assert.equal(schedRows[1]?.[8], '部分完成(时间线已发·手动发 0/2 组·已手动停止)');
      const saved = repo.getScheduleItem(sched.id, '20261202-QUMPTV');
      assert.equal(saved?.status, 'partial');
      assert.equal(saved?.timelinePosted, true);
      assert.equal(
        saved?.postTimeline,
        false,
        'must preserve original sheet postTimeline=false intent',
      );
    } finally {
      db.close();
    }
  });

  it('7. syncOnlineInstanceIdentityForSheet bypasses google-sheets registry claim so gs-records-poller evicts verification instances', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensurePostBumpRecordsSchema(db);
      const repo = new SqliteGoogleSheetsRepository(db);
      const postBumpRecords = new SqlitePostBumpRecordsRepository(db);
      const nowMs = Date.UTC(2026, 11, 2, 15, 0, 0);
      const inst13 = mkInstance('Pie64_13', { online: true, updatedAt: 1000 });
      const registry = new FeatureExecutionRegistry();
      let syncDeviceCalls = 0;
      const bsCtx = createBluestacksServiceContext(
        {
          listInstances: () => [inst13],
          getInstance: () => inst13,
          saveLastStatus: () => {},
        } as unknown as BluestacksServiceRepository,
        {
          syncCurrentIdentityIfNeeded: async () => {
            syncDeviceCalls++;
            return {
              ...inst13,
              online: true,
              accountState: 'verification' as const,
              updatedAt: nowMs,
            };
          },
        } as unknown as BluestacksDeviceController,
        {} as BluestacksBumperRunnerPort,
        registry,
      );

      // Direct check: unrelated 'active' claim blocks sync; 'google-sheets' claim does NOT block sync
      await registry.tryReserve('active', [inst13.id]);
      const blockedByActive = await syncOnlineInstanceIdentityForSheet(bsCtx, inst13.id);
      assert.equal(blockedByActive, null);
      assert.equal(syncDeviceCalls, 0);
      registry.releaseReservation('active', [inst13.id]);

      const recLink = repo.createLink({
        kind: 'post_records',
        title: '记录表',
        spreadsheetId: SPREADSHEET_ID,
        spreadsheetTitle: 'Book',
        sheetId: 101,
        sheetName: '发帖记录',
        spreadsheetUrl: SPREADSHEET_URL,
        recordsConfig: {
          enabled: true,
          machineName: 'PC1',
          bumperBluestacksIds: [inst13.id],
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
        [
          '2026-12-02',
          '111',
          'G1',
          '222',
          'P1',
          'https://www.facebook.com/groups/111/posts/902/',
          'C2',
          '0',
        ],
        [
          '2026-12-02',
          '111',
          'G1',
          '222',
          'P1',
          'https://www.facebook.com/groups/111/posts/903/',
          'C3',
          '0',
        ],
      ];
      let runPostsCalls = 0;
      const bluestacks = {
        state: async () => ({ instances: [inst13], folders: [] }),
        runDirectPostsForSheet: async (req: {
          posts: Array<{ postCode: string; postId: string }>;
          onPostSkipped?: (info: { postCode?: string; postId?: string; reason: string }) => void;
        }) => {
          runPostsCalls++;
          for (const p of req.posts) {
            req.onPostSkipped?.({
              postCode: p.postCode,
              postId: p.postId,
              reason: 'home_tab_bar: 跳转回首页未检测到目标帖子',
            });
          }
          return { bumped: 0 };
        },
        syncOnlineInstanceIdentityForSheet: (instanceId: string, signal?: AbortSignal) =>
          syncOnlineInstanceIdentityForSheet(bsCtx, instanceId, signal),
        closeInstanceForce: async () => {},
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
              tabs: [{ sheetId: 101, title: '发帖记录', rowCount: 20, columnCount: 10 }],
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
          featureExecution: registry,
          postBumpRecords,
          workboard: createTestWorkboard(),
          now: () => nowMs,
        },
        async () => {},
      );

      const wb = createTestWorkboard();
      await runRecordsPoll(ctx, recLink.id, wb);
      assert.equal(runPostsCalls, 1);
      assert.equal(
        syncDeviceCalls,
        1,
        'real syncOnlineInstanceIdentityForSheet must run despite google-sheets claim',
      );
      assert.ok(
        repo.listLogs(10).some((l) => l.action === 'records_bump_bluestacks_evicted'),
        'must evict verification instance after sync under google-sheets claim',
      );
      await runRecordsPoll(ctx, recLink.id, wb);
      assert.equal(runPostsCalls, 1, 'evicted instance must not re-run next poll');
    } finally {
      db.close();
    }
  });
});
