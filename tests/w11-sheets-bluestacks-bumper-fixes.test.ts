import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import { GoogleSheetsService } from '../src/application/google-sheets-service.js';
import type {
  DirectPostBumpResult,
  GoogleOAuthPort,
  GoogleSheetsApiPort,
  SheetAutomationBridgePort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { GoogleSheetsServiceDeps } from '../src/application/google-sheets/gs-context-and-library.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import {
  BluestacksGroupBumperRunner,
  checkBumperRiskLimit,
  submitCommentWithReason,
  switchGroupSortToNewest,
  type BluestacksBumperRunnerRepo,
} from '../src/infrastructure/bluestacks-bumper-runner.js';
import {
  buildFbLitePageUrl,
  type BluestacksDeviceManager,
  type ScreenOps,
} from '../src/infrastructure/bluestacks-device-manager.js';
import { createDeviceRuntimeContext } from '../src/infrastructure/bluestacks-device/device-runtime-and-adb.js';
import { copyLinkFromMoreMenu } from '../src/infrastructure/bluestacks-device/device-ui-and-media.js';
import { trySharePostToStory } from '../src/infrastructure/bluestacks-device/story-share-helper.js';
import { deterministicBluestacksId } from '../src/infrastructure/bluestacks-store.js';
import {
  classifyAbnormalScreenText,
  extractActionBars,
  extractPostCards,
  findGroupSortButtonNode,
  isBottomSheetOpen,
  parseDumpsysTop,
  parseLiteXml,
  type OcrRecognizer,
  type RectBounds,
} from '../src/infrastructure/bluestacks-vision.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import type { Profile } from '../src/shared/contracts.js';
import { devDiag } from '../src/shared/dev-diagnostics.js';
import { inferBumperSourceMode } from '../src/shared/google-sheets-metrics.js';
import { BumperSettings } from '../src/shared/group-bumper.js';

const SPREADSHEET_ID = '1CpXEEOO9X4S8TJhIlImzVQFnVCXLgv7Nk1eU6D0SI3U';
const SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=101`;

const rect = (x1: number, y1: number, x2: number, y2: number): RectBounds => ({
  x1,
  y1,
  x2,
  y2,
  w: x2 - x1,
  h: y2 - y1,
  cx: Math.round((x1 + x2) / 2),
  cy: Math.round((y1 + y2) / 2),
});

const xmlDoc = (inner: string) =>
  parseLiteXml(
    `<hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,0][900,1600]">${inner}</node></hierarchy>`,
    900,
    1600,
  );

const nodeXml = (
  i: number,
  text: string,
  bounds: string,
  opts: {
    cls?: string;
    click?: boolean;
    long?: boolean;
    focused?: boolean;
    scrollable?: boolean;
    desc?: string;
    childrenXml?: string;
  } = {},
) =>
  opts.childrenXml
    ? `<node index="${i}" text="${text}" resource-id="" class="${opts.cls ?? 'android.view.ViewGroup'}" package="com.facebook.lite" content-desc="${opts.desc ?? text}" clickable="${Boolean(opts.click)}" long-clickable="${Boolean(opts.long)}" focused="${Boolean(opts.focused)}" scrollable="${Boolean(opts.scrollable)}" bounds="${bounds}">${opts.childrenXml}</node>`
    : `<node index="${i}" text="${text}" resource-id="" class="${opts.cls ?? 'android.view.View'}" package="com.facebook.lite" content-desc="${opts.desc ?? text}" clickable="${Boolean(opts.click)}" long-clickable="${Boolean(opts.long)}" focused="${Boolean(opts.focused)}" scrollable="${Boolean(opts.scrollable)}" bounds="${bounds}" />`;

const mkPng = (
  draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void,
): Buffer => {
  const c = createCanvas(900, 1600);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 900, 1600);
  draw?.(ctx);
  return c.toBuffer('image/png');
};

const mkInst = (key: string): BluestacksInstance => ({
  id: deterministicBluestacksId(key),
  instanceKey: key,
  displayName: key,
  alias: null,
  folderId: null,
  sortOrder: 0,
  adbPort: 5695,
  serial: '127.0.0.1:5695',
  fbWidth: 900,
  fbHeight: 1600,
  online: true,
  fbLiteInstalled: true,
  accountState: 'logged-in',
  accountId: '61595197074470',
  accountName: 'Yadanar Oo',
  numericAccountId: '61595197074470',
  identityType: 'personal',
  managedIdentities: [],
  avatarUrl: null,
  lastStatus: null,
  updatedAt: Date.now(),
  fbLiteVersion: '524.0.0.7.106',
});

test('W11-1: inferBumperSourceMode prioritizes page post URLs and groupId===pageId over non-empty groupId', () => {
  assert.equal(
    inferBumperSourceMode({
      groupId: '61587568170454',
      pageId: '61587568170454',
      postUrl: 'https://www.facebook.com/61587568170454/posts/122139627861252272/',
    }),
    'page',
  );
  assert.equal(
    inferBumperSourceMode({
      groupId: '1440042514893981',
      pageId: '61587568170454',
      postUrl: 'https://www.facebook.com/groups/1440042514893981/posts/1498562235708675/',
    }),
    'group',
  );
  assert.equal(
    inferBumperSourceMode({
      groupId: '1440042514893981',
      pageId: '61587568170454',
      postUrl: 'https://www.facebook.com/share/p/1AbCdEfG/',
    }),
    'group',
  );
  assert.equal(
    inferBumperSourceMode({
      groupId: '61587568170454',
      pageId: '61587568170454',
      postUrl: 'https://www.facebook.com/share/p/1AbCdEfG/',
    }),
    'page',
  );
  assert.equal(
    inferBumperSourceMode({
      groupId: '999',
      pageId: '61587568170454',
      postUrl: 'https://www.facebook.com/reel/1234567890/',
    }),
    'page',
  );
});

test('W11-2: copyLinkFromMoreMenu never blind-taps cy=1370 when Copy Link row is missing; sends Back and logs warning', async () => {
  const adbCalls: string[][] = [];
  const baselineSeq = devDiag.recent(1).at(-1)?.seq ?? 0;
  const sheetDump = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=4321',
    '    View Hierarchy:',
    '      com.android.internal.policy.DecorView{100 V.E...... ........ 0,0-900,1600}',
    '        android.widget.FrameLayout{101 V.E...... ........ 0,0-900,1600}',
    '          android.view.ViewGroup{103 V.E...C.. ........ 0,1220-900,1310}',
    '          android.view.ViewGroup{104 V.E...C.. ........ 0,1320-900,1410}',
  ].join('\n');
  const feedPng = mkPng((ctx) => {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, 900, 1180);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 1180, 900, 420);
  });

  const ctx = createDeviceRuntimeContext(
    {
      savedSettings: () =>
        ({}) as ReturnType<Parameters<typeof createDeviceRuntimeContext>[0]['savedSettings']>,
      listInstances: () => [],
      getInstance: () => null,
      upsertDiscoveredInstances: () => [],
      saveInspectionResult: () => mkInst('Pie64_14'),
      saveLastStatus: () => {},
    },
    {
      recognizeBounds: async () => '隐藏帖子',
      close: () => {},
    },
    {
      adbPath: 'adb',
      runProc: async (_exe, args) => {
        adbCalls.push(args);
        if (args.includes('screencap')) return feedPng;
        if (args.includes('dumpsys')) return Buffer.from(sheetDump, 'utf8');
        return Buffer.alloc(0);
      },
    },
  );
  const clip = await copyLinkFromMoreMenu(ctx, '127.0.0.1:5695', rect(830, 600, 885, 655));
  assert.equal(clip, null);
  assert.equal(
    adbCalls.some((a) => a.includes('tap') && a.includes('450') && a.includes('1370')),
    false,
    'Must never blind-tap y=1370 when Copy Link row is not found',
  );
  assert.ok(
    adbCalls.some((a) => a.includes('keyevent') && a.includes('4')),
    'Must close bottom sheet with Back when Copy Link row is missing',
  );
  const emittedEvents = devDiag
    .recent(50)
    .filter((e) => e.seq > baselineSeq)
    .map((e) => e.event);
  assert.ok(emittedEvents.includes('BLUESTACKS_MORE_SHEET_COPY_LINK_NOT_FOUND'));
});

test('W11-3: findGroupSortButtonNode & switchGroupSortToNewest match live FB Lite 524 90x40 sort label and non-zero scroll', async () => {
  // Real Pie64_14 dumpsys geometry: [0,1140-900,1230] with 90x40 left label + 45x45 right icon
  const liveSortDump = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=4321',
    '    View Hierarchy:',
    '      com.android.internal.policy.DecorView{100 V.E...... ........ 0,0-900,1600}',
    '        android.widget.FrameLayout{101 V.E...... ........ 0,0-900,1600}',
    '          X.0kW{102 V.E...... ........ 0,1140-900,1230}',
    '            android.view.View{103 V.E...... ........ 23,33-113,73}',
    '            android.view.View{104 V.E...C.. ........ 833,30-878,75}',
  ].join('\n');
  const parsed = parseDumpsysTop(liveSortDump, 900, 1600);
  assert.ok(parsed);
  const sortNode = findGroupSortButtonNode(parsed);
  assert.ok(sortNode, '90x40 sort label must not be misidentified as a card avatar');
  assert.equal(sortNode.bounds.cx, 856);
  assert.equal(sortNode.bounds.cy, 1193);

  // Real Pie64_12 A/B variant: "最相关" + clickable text button "排序" (63x40 at x=[815..878])
  const liveSortTextDump = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=4321',
    '    View Hierarchy:',
    '      com.android.internal.policy.DecorView{100 V.E...... ........ 0,0-900,1600}',
    '        android.widget.FrameLayout{101 V.E...... ........ 0,0-900,1600}',
    '          X.0kW{102 V.E...... ........ 0,1140-900,1230}',
    '            android.view.View{103 V.E...... ........ 23,33-113,73}',
    '            android.view.View{104 V.E...C.. ........ 815,33-878,73}',
  ].join('\n');
  const parsedTextSort = parseDumpsysTop(liveSortTextDump, 900, 1600);
  assert.ok(parsedTextSort);
  const sortTextNode = findGroupSortButtonNode(parsedTextSort);
  assert.ok(sortTextNode, '63x40 text sort button "排序" must match findGroupSortButtonNode');
  assert.equal(sortTextNode.bounds.cx, 847);
  assert.equal(sortTextNode.bounds.cy, 1193);

  // Even when a post card is visible on screen 1 above sort bar, switchGroupSortToNewest scrolls to reveal sort bar
  const cardOnlyXml = xmlDoc(
    nodeXml(0, '', '[0,700][900,820]', {
      cls: 'X.0kT',
      childrenXml:
        nodeXml(0, '', '[14,712][100,798]', { click: true }) +
        nodeXml(1, '', '[110,712][800,798]', {
          childrenXml: nodeXml(0, 'Other Author', '[110,715][450,750]', { click: true }),
        }) +
        nodeXml(2, '', '[835,712][890,768]', { click: true }),
    }),
  );
  assert.equal(extractPostCards(cardOnlyXml).length, 1);
  let swiped = 0;
  let sortedNow = false;
  const sortSheetXml = xmlDoc(
    nodeXml(0, '最相关', '[0,1300][900,1390]', { click: true }) +
      nodeXml(1, '新帖子', '[0,1400][900,1490]', { click: true }),
  );
  const sheetPng = mkPng((ctx) => {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, 900, 1240);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 1240, 900, 360);
  });
  let inSheet = false;
  const ops = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => (inSheet ? sortSheetXml : swiped > 0 ? parsed : cardOnlyXml),
    png: async () => (inSheet ? sheetPng : mkPng()),
    capture: async () => ({
      xml: inSheet ? sortSheetXml : swiped > 0 ? parsed : cardOnlyXml,
      png: inSheet ? sheetPng : mkPng(),
    }),
    swipe: async () => {
      swiped++;
    },
    tap: async (_x: number, y: number) => {
      if (y >= 1170 && y <= 1220) inSheet = true;
      else if (y >= 1400 && y <= 1490) {
        inSheet = false;
        sortedNow = true;
      }
    },
    back: async () => {
      inSheet = false;
    },
    ocr: async (_png: Buffer, b: RectBounds) => {
      if (b.y1 >= 1290 && b.y2 <= 1395) return '最相关';
      if (b.y1 >= 1395 && b.y2 <= 1500) return '新帖子';
      return sortedNow ? '新帖子' : '最相关';
    },
  } as unknown as ScreenOps;
  const switched = await switchGroupSortToNewest(ops);
  assert.equal(switched, true);
  assert.ok(swiped >= 1, 'Must scroll once to locate sort bar even if card is already visible');
});

test('W11-4: Burmese comment confirms via 3-signal visual fallback when OCR cannot read Myanmar script, and still rejects errors', async () => {
  const prePanelXml = xmlDoc(
    nodeXml(0, 'Prev Cmt', '[20,300][400,360]') +
      nodeXml(1, '', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
        focused: true,
      }) +
      nodeXml(2, '', '[827,1455][884,1515]', { click: true }),
  );
  const typedPanelXml = xmlDoc(
    nodeXml(0, 'Prev Cmt', '[20,300][400,360]') +
      nodeXml(1, 'အာမင်', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
        focused: true,
      }) +
      nodeXml(2, '', '[827,1455][884,1515]', { click: true }),
  );
  const afterSentXml = xmlDoc(
    nodeXml(0, 'Prev Cmt', '[20,300][400,360]') +
      nodeXml(1, '', '[20,400][350,470]') +
      nodeXml(2, '', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
      }) +
      nodeXml(3, '', '[827,1455][884,1515]', { click: true }),
  );
  const beforePng = mkPng((ctx) => {
    ctx.fillStyle = '#1877f2';
    ctx.fillRect(834, 1462, 42, 42);
  });
  const afterPng = mkPng((ctx) => {
    ctx.fillStyle = '#222222';
    ctx.fillRect(40, 410, 260, 40);
    ctx.fillStyle = '#b0b3b8';
    ctx.fillRect(834, 1462, 42, 42);
  });
  let phase = 0;
  const okOps = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => (phase === 0 ? prePanelXml : phase === 1 ? typedPanelXml : afterSentXml),
    png: async () => (phase >= 2 ? afterPng : beforePng),
    capture: async () => ({
      xml: phase === 0 ? prePanelXml : phase === 1 ? typedPanelXml : afterSentXml,
      png: phase >= 2 ? afterPng : beforePng,
    }),
    tap: async (x: number, y: number) => {
      if (x >= 827 && y >= 1455) phase = 2;
    },
    paste: async () => {
      phase = 1;
    },
    back: async () => {},
    ocr: async () => '', // Windows OCR returns empty on Burmese text
  } as unknown as ScreenOps;
  const okRes = await submitCommentWithReason(okOps, rect(300, 800, 600, 860), 'အာမင်');
  assert.equal(okRes.ok, true);

  // If error banner appears after tap, must reject
  let errPhase = 0;
  const errOps = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => (errPhase === 0 ? prePanelXml : errPhase === 1 ? typedPanelXml : afterSentXml),
    png: async () => (errPhase >= 2 ? afterPng : beforePng),
    capture: async () => ({
      xml: errPhase === 0 ? prePanelXml : errPhase === 1 ? typedPanelXml : afterSentXml,
      png: errPhase >= 2 ? afterPng : beforePng,
    }),
    tap: async (x: number, y: number) => {
      if (x >= 827 && y >= 1455) errPhase = 2;
    },
    paste: async () => {
      errPhase = 1;
    },
    back: async () => {},
    ocr: async () => (errPhase >= 2 ? '无法评论，请稍后再试' : ''),
  } as unknown as ScreenOps;
  const errRes = await submitCommentWithReason(errOps, rect(300, 800, 600, 860), 'အာမင်');
  assert.equal(errRes.ok, false);
});

test('W11-5: trySharePostToStory matches FB Lite 524 foreground tile "快拍" and confirms non-Home group feed without Back', async () => {
  const sheetXml = xmlDoc(
    // Background feed nodes inside same tree
    nodeXml(0, '', '[0,1265][135,1400]', { click: true }) +
      // Foreground bottom sheet container [0,466][900,1510] with nested h=311 composer card above tile grid
      nodeXml(1, '', '[0,466][900,1510]', {
        childrenXml:
          nodeXml(0, '', '[29,645][869,956]', {
            childrenXml: nodeXml(0, '立即分享', '[696,855][846,938]', { click: true }),
          }) +
          nodeXml(1, '', '[40,1060][170,1180]', { click: true }) +
          nodeXml(2, '', '[260,1060][390,1180]', { click: true }),
      }),
  );
  const sheetPng = mkPng((ctx) => {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, 900, 466);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 466, 900, 1044);
  });
  const previewXml = xmlDoc(nodeXml(0, '立即分享', '[620,1320][860,1410]', { click: true }));
  // Returned to group post screen with action bar (no Home Tab Bar!)
  const returnedGroupPostXml = xmlDoc(
    nodeXml(0, '', '[0,960][300,1034]', { click: true, long: true, desc: '赞' }) +
      nodeXml(1, '', '[300,960][600,1034]', { click: true, desc: '评论' }) +
      nodeXml(2, '', '[600,960][900,1034]', { click: true, desc: '分享' }),
  );
  assert.equal(extractActionBars(returnedGroupPostXml).length, 1);

  let stage: 'feed' | 'sheet' | 'preview' | 'returned' = 'feed';
  let backCalls = 0;
  const ops = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () =>
      stage === 'feed' || stage === 'returned'
        ? returnedGroupPostXml
        : stage === 'sheet'
          ? sheetXml
          : previewXml,
    png: async () => (stage === 'sheet' ? sheetPng : mkPng()),
    capture: async () => ({
      xml:
        stage === 'feed' || stage === 'returned'
          ? returnedGroupPostXml
          : stage === 'sheet'
            ? sheetXml
            : previewXml,
      png: stage === 'sheet' ? sheetPng : mkPng(),
    }),
    tap: async (_x: number, y: number) => {
      if (stage === 'feed' && y >= 950 && y <= 1040) stage = 'sheet';
      else if (stage === 'sheet' && y >= 1050 && y <= 1200) stage = 'preview';
      else if (stage === 'preview' && y >= 1310) stage = 'returned';
    },
    back: async () => {
      backCalls++;
    },
    dismissDiscard: async () => {},
    findOcr: async () => null,
    ocr: async (_png: Buffer, b: RectBounds) => {
      if (stage === 'sheet' && b.x1 <= 170 && b.y2 >= 1180) return '快拍';
      return '';
    },
  } as unknown as ScreenOps;
  assert.equal(await isBottomSheetOpen(sheetPng), true);
  const ok = await trySharePostToStory({
    inst: { identityType: 'personal' },
    ops,
    shareBounds: rect(600, 960, 900, 1034),
    shareState: { enabled: true, probability: 100, limitHit: false },
    skipProbabilityRoll: true,
  });
  assert.equal(ok, true);
  assert.equal(backCalls, 0, 'Must not press Back after returning to group post feed');
});

test('W11-6: BluestacksGroupBumperRunner.runDirectPosts pre-filters strangers cards and hot-reloads config & enabled=false mid-run', async () => {
  const cardFeedXml = xmlDoc(
    // Stranger card [0,200][900,320] with its own action bar
    nodeXml(0, '', '[0,200][900,320]', {
      cls: 'X.0kT',
      childrenXml:
        nodeXml(0, '', '[14,212][94,292]', { click: true }) +
        nodeXml(1, '', '[110,212][800,295]', {
          childrenXml: nodeXml(0, 'Stranger Page', '[110,215][460,250]', { click: true }),
        }) +
        nodeXml(2, '', '[835,212][890,268]', { click: true }),
    }) +
      nodeXml(1, '', '[0,350][300,420]', { click: true, long: true, desc: 'Like' }) +
      nodeXml(2, '', '[300,350][600,420]', { click: true, desc: 'Comment' }) +
      nodeXml(3, '', '[600,350][900,420]', { click: true, desc: 'Share' }) +
      // Matching page card [0,500][900,620] with its own action bar
      nodeXml(4, '', '[0,500][900,620]', {
        cls: 'X.0kT',
        childrenXml:
          nodeXml(0, '', '[14,512][94,592]', { click: true }) +
          nodeXml(1, '', '[110,512][800,595]', {
            childrenXml: nodeXml(0, 'Abiding in Christ Daily', '[110,515][600,550]', {
              click: true,
            }),
          }) +
          nodeXml(2, '', '[835,512][890,568]', { click: true }),
      }) +
      nodeXml(5, '', '[0,650][300,720]', { click: true, long: true, desc: 'Like' }) +
      nodeXml(6, '', '[300,650][600,720]', { click: true, desc: 'Comment' }) +
      nodeXml(7, '', '[600,650][900,720]', { click: true, desc: 'Share' }),
  );
  const inst = mkInst('Pie64_14');
  const recorded: Array<{ commentText: string | null; sourceMode?: string; postId: string }> = [];
  const copyMenuTapY: number[] = [];
  const baseSettings = BumperSettings.parse({
    likeProbability: 100,
    commentProbability: 100,
    shareToStoryProbability: 0,
  });
  const liveCfg = {
    enabled: true,
    settings: baseSettings,
    pageSettings: baseSettings,
    groupBumpMode: 'random_browse' as const,
    groupFallbackToDirect: false,
    pageBumpMode: 'direct' as const,
    pageFallbackToDirect: false,
    commentPool: [] as string[],
    pageCommentPool: [] as string[],
    useSeparatePageComments: false,
  };

  let inCommentPanel = false;
  const commentPanelXml = xmlDoc(
    nodeXml(0, '', '[18,1445][815,1525]', {
      cls: 'com.facebook.primitive.textinput.TextInputView',
      click: true,
    }) + nodeXml(1, '发送', '[827,1455][884,1515]', { click: true }),
  );
  const afterCommentXml = xmlDoc(
    nodeXml(0, 'အာမင်', '[80,400][300,450]') +
      nodeXml(1, '', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
      }) +
      nodeXml(2, '发送', '[827,1455][884,1515]', { click: true }),
  );
  let liked = false;
  let commentTyped = false;
  let commentSent = false;
  const cardFeedPng = () =>
    mkPng((ctx) => {
      if (liked) {
        ctx.fillStyle = '#1877F2';
        ctx.fillRect(40, 660, 220, 50);
      }
    });
  const afterSentPng = () =>
    mkPng((ctx) => {
      if (commentSent) {
        ctx.fillStyle = '#111111';
        ctx.fillRect(80, 400, 240, 50);
      }
    });

  const repo: BluestacksBumperRunnerRepo = {
    eligibility: () => ({ today: 0, postCount: 0, duplicate: false, allowed: true }),
    pickComment: () => null,
    recordBump: (log) => {
      recorded.push({
        commentText: log.commentText,
        sourceMode: log.sourceMode,
        postId: log.postId,
      });
      return true;
    },
    saveInspectionResult: () => inst,
  };
  const ocr: OcrRecognizer = {
    recognizeBounds: async (_png, b) => {
      if (b.y1 <= 100 && b.y2 >= 400 && !inCommentPanel) return 'Group 1';
      if (b.y1 >= 200 && b.y2 <= 300) return 'Stranger Page';
      if (b.y1 >= 500 && b.y2 <= 600) return 'Abiding in Christ Daily';
      if (commentSent) return 'အာမင်';
      return '';
    },
    close: () => {},
  };
  const devices = {
    ensureReadyAndLoggedIn: async () => inst,
    readLiveScreenSize: async () => ({ width: 900, height: 1600 }),
    setInstanceSoundEnabled: async () => {},
    screencap: async () => (inCommentPanel ? afterSentPng() : cardFeedPng()),
    dumpXml: async () =>
      inCommentPanel ? (commentSent ? afterCommentXml : commentPanelXml) : cardFeedXml,
    openDeepLink: async () => {},
    tap900: async (_serial: string, x: number, y: number) => {
      if (!inCommentPanel && y >= 650 && y <= 720 && x < 300) {
        liked = true;
      } else if (!inCommentPanel && y >= 650 && y <= 720 && x >= 300 && x < 600) {
        inCommentPanel = true;
      } else if (inCommentPanel && x >= 827 && y >= 1455 && commentTyped) {
        commentSent = true;
      }
    },
    swipe900: async () => {},
    keyevent: async () => {
      inCommentPanel = false;
    },
    pasteIntoFocused: async () => {
      commentTyped = true;
    },
    dismissDiscardDialog: async () => {},
    copyLinkFromMoreMenu: async (_s: string, moreBounds: RectBounds) => {
      copyMenuTapY.push(moreBounds.cy);
      liveCfg.commentPool = ['အာမင်'];
      return 'https://www.facebook.com/groups/1440042514893981/posts/1498562235708675/';
    },
  } as unknown as BluestacksDeviceManager;

  const runner = new BluestacksGroupBumperRunner(
    repo,
    { applyResolvedTargetMetadata: async () => {} },
    devices,
    ocr,
  );
  const res = await runner.runDirectPosts(
    inst.id,
    [
      {
        postCode: 'G-1',
        postId: '1498562235708675',
        postUrl: 'https://www.facebook.com/groups/1440042514893981/posts/1498562235708675/',
        groupId: '1440042514893981',
        groupName: 'Group 1',
        pageId: '61587568170454',
        pageName: 'ခရစ်တော်၌တည်ခြင်း - Abiding in Christ Daily',
      },
      {
        postCode: 'P-1',
        postId: '122139627861252272',
        postUrl: 'https://www.facebook.com/61587568170454/posts/122139627861252272/',
        groupId: '61587568170454',
        groupName: 'Abiding',
        pageId: '61587568170454',
        pageName: 'Abiding in Christ Daily',
      },
    ],
    baseSettings,
    [],
    new AbortController().signal,
    {
      status: () => {},
      onPostDone: async () => {
        // Turn off enabled mid-run right after post #1 completes
        liveCfg.enabled = false;
      },
    },
    {
      groupBumpMode: 'random_browse',
      groupFallbackToDirect: false,
      pageBumpMode: 'direct',
      knownPages: [
        {
          id: '61587568170454',
          name: 'ခရစ်တော်၌တည်ခြင်း - Abiding in Christ Daily',
          avatarUrl: null,
          folderId: null,
          sortOrder: 0,
          totalBumpedCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      resolveLiveConfig: async () => ({
        ...liveCfg,
        commentPool: [...liveCfg.commentPool],
        pageCommentPool: [...liveCfg.pageCommentPool],
      }),
    },
  );
  assert.equal(
    copyMenuTapY.length,
    1,
    'Stranger card at y=240 must be skipped without opening ... menu',
  );
  assert.ok((copyMenuTapY[0] ?? 0) > 400, 'Must only open ... menu on matched card');
  assert.equal(res.bumped, 1, 'Must stop before page bucket after enabled becomes false mid-run');
  assert.equal(recorded[0]?.commentText, 'အာမင်');
});

test('W11-7: runRecordsPoll reloads recordsConfig live between queued workers and stops when maxLikesPerPost lowers', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const repo = new SqliteGoogleSheetsRepository(db);
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const link = repo.createLink({
      kind: 'post_records',
      title: '发帖记录',
      spreadsheetId: SPREADSHEET_ID,
      spreadsheetTitle: 'Book',
      sheetId: 101,
      sheetName: '发帖记录',
      spreadsheetUrl: SPREADSHEET_URL,
      recordsConfig: {
        enabled: true,
        machineName: '电脑1号',
        bumperProfileGroupIds: ['grp-1'],
        bumperSettings: { maxLikesPerPost: 10, maxConcurrentProfiles: 1, maxPostAgeHours: 48 },
        commentPool: [],
      },
    });
    const gridRows: string[][] = [
      ['发帖日期', '小组id', '小组名字', '专页id', '专页名字', '贴文链接', '贴文编号', '电脑1号'],
      [
        '2026-12-01',
        '1440042514893981',
        'G1',
        '61587568170454',
        'P1',
        'https://www.facebook.com/groups/1440042514893981/posts/1498562235708675/',
        'POST-1',
        '0',
      ],
    ];
    const sheetsApi: GoogleSheetsApiPort = {
      getSpreadsheetMeta: async () => ({
        spreadsheetId: link.spreadsheetId,
        title: 'Book',
        url: link.spreadsheetUrl,
        tabs: [{ sheetId: link.sheetId, title: link.sheetName, rowCount: 50, columnCount: 10 }],
      }),
      readSheetValues: async () => ({
        formulaRows: gridRows.map((r) => [...r]),
        formattedRows: gridRows.map((r) => [...r]),
      }),
      readHeaderRow: async () => [...(gridRows[0] ?? [])],
      readColumnValues: async (_s, _n, idx) => gridRows.map((r) => r[idx] ?? ''),
      ensureHeaderColumn: async (_s, _n, h, title) => {
        const i = h.indexOf(title);
        return i >= 0 ? i : h.length;
      },
      appendRows: async () => {},
      batchUpdateCells: async () => {},
      deleteRowsDescending: async () => {},
    };
    const makeProfile = (i: number): Profile => ({
      id: `p-${i}`,
      alias: `号${i}`,
      browserName: `号${i}`,
      groupId: 'grp-1',
      order: i,
      online: true,
      phase: 'READY',
      synced: true,
      unresolved: 0,
      extensionVersion: '0.3.92',
      capabilities: [],
      account: { state: 'logged-in', id: `100${i}`, name: `U${i}`, avatar: null },
    });
    const calls: Array<{ profileId: string; commentPool: string[]; livePool: string[] | null }> =
      [];
    const automation: SheetAutomationBridgePort = {
      prepareMaterialMedia: async () => ({
        localFilePath: '',
        mediaKind: 'image',
        thumbnailDataUrl: null,
      }),
      publishScheduledMaterial: async () => ({ postedCount: 0, timelinePosted: false }),
      scrapePostMetrics: async () => [],
      bumpDirectPosts: async (input) => {
        const out: DirectPostBumpResult[] = [];
        const liveSnap = await input.resolveLiveConfig?.();
        calls.push({
          profileId: input.profileId,
          commentPool: [...input.commentPool],
          livePool: liveSnap ? [...liveSnap.commentPool] : null,
        });
        if (input.profileId === 'p-1') {
          await input.onPostBumped({
            postCode: 'POST-1',
            postUrl: input.posts[0]?.postUrl ?? '',
            bumped: true,
            liked: true,
            commented: false,
          });
          // Simulate user adding comments AND lowering maxLikesPerPost to 2 while worker 1 is running
          repo.updateLink({
            id: link.id,
            recordsConfig: { commentPool: ['AmenLive'], bumperSettings: { maxLikesPerPost: 2 } },
          });
        } else if (input.profileId === 'p-2') {
          await input.onPostBumped({
            postCode: 'POST-1',
            postUrl: input.posts[0]?.postUrl ?? '',
            bumped: true,
            liked: true,
            commented: true,
          });
        }
        return out;
      },
    };
    const svc = new GoogleSheetsService(repo, {
      workspace: {
        snapshot: async () => ({
          profiles: [makeProfile(1), makeProfile(2), makeProfile(3)],
          groups: [],
          combinations: [],
        }),
      } as unknown as WorkspaceService,
      groupBumper: {
        getState: async () => ({}),
        addTarget: async () => {},
        updateTargetMetadata: async () => {},
      } as unknown as GroupBumperService,
      oauth: {
        status: async () => ({
          hasCredentials: true,
          clientIdHint: 'c',
          authorized: true,
          authorizedEmail: 'a@b.com',
          scopes: [],
          pendingAuthUrl: null,
          pendingAuthStartedAt: null,
          lastError: null,
        }),
        getValidAccessToken: async () => 'tok',
      } as unknown as GoogleOAuthPort,
      sheetsApi,
      imageHost: {} as unknown as SheetImageHostPort,
      automation,
      now: () => nowMs,
    } as unknown as GoogleSheetsServiceDeps);

    await svc.triggerRecordsPoll(link.id);
    assert.equal(
      calls.length,
      2,
      'p-3 must NOT be dispatched once live maxLikesPerPost=2 is reached by p-1 + p-2',
    );
    assert.deepEqual(calls[0]?.commentPool, []);
    assert.deepEqual(calls[1]?.commentPool, ['AmenLive']);
  } finally {
    db.close();
  }
});

test('W11-8: buildFbLitePageUrl uses profile.php for numeric page IDs and classifyAbnormalScreenText catches human CAPTCHA', () => {
  assert.equal(
    buildFbLitePageUrl('61587568170454'),
    'https://www.facebook.com/profile.php?id=61587568170454',
  );
  assert.equal(
    buildFbLitePageUrl('AbidingInChristDaily'),
    'https://www.facebook.com/AbidingInChristDaily',
  );
  assert.equal(
    classifyAbnormalScreenText('请验证你是真人 请输入图片中的文字 听取验证码或获取新验证码'),
    'verification',
  );
});

test('W11-9: checkBumperRiskLimit works through PersistenceClient-like Proxy without calling unexposed checkRiskLimit', async () => {
  const instId = deterministicBluestacksId('Pie64_16');
  let storySharesToday = 0;
  const makeProxyRepo = () =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'savedSettings') {
            return async () => ({
              bumperSettings: BumperSettings.parse({}),
              pageBumperSettings: BumperSettings.parse({}),
              riskLimitSettings: {
                enabled: true,
                dailyMaxTotalActions: 200,
                dailyMaxBumps: 50,
                dailyMaxPosts: 50,
                dailyMaxInvites: 300,
                dailyMaxActiveLikes: 50,
                dailyMaxStoryShares: 5,
                perInstanceOverrides: {},
              },
            });
          }
          if (prop === 'dailyInstanceUsage') {
            return async () => ({
              ymd: '2026-12-01',
              perInstance: {
                [instId]: {
                  groupBumpsToday: 1,
                  pageBumpsToday: 0,
                  postsToday: 0,
                  invitesToday: 0,
                  activeLikesToday: 0,
                  activeActionsToday: 0,
                  storySharesToday,
                  groupJoinsToday: 0,
                },
              },
            });
          }
          if (prop === 'then') return undefined;
          return async () => {
            throw new Error(`PERSISTENCE_PATH_REJECTED: workspace.bluestacks.${String(prop)}`);
          };
        },
      },
    ) as unknown as BluestacksBumperRunnerRepo;

  const proxyRepo = makeProxyRepo();
  const okRes = await checkBumperRiskLimit(proxyRepo, instId, 'story-share');
  assert.deepEqual(okRes, { allowed: true, reason: null });

  storySharesToday = 5;
  const blockedRes = await checkBumperRiskLimit(proxyRepo, instId, 'story-share');
  assert.equal(blockedRes.allowed, false);
  assert.ok(blockedRes.reason?.includes('5'));
});

test('W11-10: trySharePostToStory isolates lower-half OCR on 132x192 tile and confirms 1-tap direct share via bottom toast', async () => {
  const sheetXml = xmlDoc(
    nodeXml(0, '', '[6,473][891,1501]', {
      childrenXml:
        nodeXml(0, '', '[29,645][869,956]', { click: true }) +
        nodeXml(1, '', '[36,1064][168,1256]', { click: true }) +
        nodeXml(2, '', '[268,1064][399,1256]', { click: true }),
    }),
  );
  const sheetPng = mkPng((ctx) => {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, 900, 466);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 466, 900, 1044);
  });
  const postFeedXml = xmlDoc(
    nodeXml(0, '', '[0,360][300,435]', { click: true, long: true, desc: '赞' }) +
      nodeXml(1, '', '[300,360][600,435]', { click: true, desc: '评论' }) +
      nodeXml(2, '', '[600,360][900,435]', { click: true, desc: '分享' }),
  );
  let stage: 'feed' | 'sheet' | 'toast1' | 'toastDone' = 'feed';
  let backCalls = 0;
  const ops = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {
      if (stage === 'toast1') stage = 'toastDone';
    },
    xml: async () => (stage === 'sheet' ? sheetXml : postFeedXml),
    png: async () => (stage === 'sheet' ? sheetPng : mkPng()),
    capture: async () => ({
      xml: stage === 'sheet' ? sheetXml : postFeedXml,
      png: stage === 'sheet' ? sheetPng : mkPng(),
    }),
    tap: async (_x: number, y: number) => {
      if (stage === 'feed' && y >= 360 && y <= 435) stage = 'sheet';
      else if (stage === 'sheet' && y >= 1060 && y <= 1260) stage = 'toast1';
    },
    back: async () => {
      backCalls++;
    },
    dismissDiscard: async () => {},
    findOcr: async () => null,
    ocr: async (_png: Buffer, b: RectBounds) => {
      // Exact full tile [36,1064,168,1256] returns ""; only lower-half label band returns '快拍'
      if (stage === 'sheet' && b.x1 < 36 && b.y1 >= 1150 && b.y2 <= 1300) return '快拍';
      if (stage === 'toast1' && b.y2 >= 1580) return '正在分享照片';
      return '';
    },
  } as unknown as ScreenOps;
  const baseSeq = devDiag.recent(1).at(-1)?.seq ?? 0;
  const ok = await trySharePostToStory({
    inst: { identityType: 'personal' },
    ops,
    shareBounds: rect(600, 360, 900, 435),
    shareState: { enabled: true, probability: 100, limitHit: false },
    skipProbabilityRoll: true,
  });
  assert.equal(ok, true);
  assert.equal(backCalls, 0);
  const outcomes = devDiag
    .recent(15)
    .filter((e) => e.seq > baseSeq && e.event === 'BLUESTACKS_STORY_SHARE_OUTCOME');
  assert.ok(outcomes.some((e) => (e.data as { ok?: boolean } | undefined)?.ok === true));
});

test('W11-11: executeBarActions runs story-share before comment so trailing comment back cannot exit permalink first', async () => {
  const { executeBarActions } = await import('../src/infrastructure/bluestacks-bumper-runner.js');
  const order: Array<'like' | 'comment' | 'story-share'> = [];
  const sheetXml = xmlDoc(
    nodeXml(0, '', '[6,473][891,1501]', {
      childrenXml: nodeXml(0, '', '[36,1064][168,1256]', { click: true }),
    }),
  );
  const postFeedXml = xmlDoc(
    nodeXml(0, '', '[0,360][300,435]', { click: true, long: true, desc: '赞' }) +
      nodeXml(1, '', '[300,360][600,435]', { click: true, desc: '评论' }) +
      nodeXml(2, '', '[600,360][900,435]', { click: true, desc: '分享' }),
  );
  const homeXml = xmlDoc(nodeXml(0, '分享新鲜事', '[40,200][860,290]', { click: true }));
  const commentPanelXml = xmlDoc(
    nodeXml(0, '', '[18,1445][815,1525]', {
      cls: 'com.facebook.primitive.textinput.TextInputView',
      click: true,
    }) + nodeXml(1, '发送', '[827,1455][884,1515]', { click: true }),
  );
  const commentSentXml = xmlDoc(
    nodeXml(0, 'အာမင်', '[40,1200][860,1290]') +
      nodeXml(1, '', '[14,1396][780,1486]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
      }) +
      nodeXml(2, '发送', '[827,1455][884,1515]', { click: true }),
  );
  const sheetPng = mkPng((ctx) => {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, 900, 466);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 466, 900, 1044);
  });
  let screen: 'post' | 'sheet' | 'toast1' | 'commentBox' | 'sent' | 'home' = 'post';
  const ops = {
    serial: '127.0.0.1:5695',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {
      if (screen === 'toast1') screen = 'post';
    },
    xml: async () => {
      if (screen === 'sheet') return sheetXml;
      if (screen === 'home') return homeXml;
      if (screen === 'commentBox') return commentPanelXml;
      if (screen === 'sent') return commentSentXml;
      return postFeedXml;
    },
    png: async () => (screen === 'sheet' ? sheetPng : mkPng()),
    capture: async () => ({
      xml:
        screen === 'sheet'
          ? sheetXml
          : screen === 'home'
            ? homeXml
            : screen === 'commentBox'
              ? commentPanelXml
              : screen === 'sent'
                ? commentSentXml
                : postFeedXml,
      png: screen === 'sheet' ? sheetPng : mkPng(),
    }),
    tap: async (x: number, y: number) => {
      if (screen === 'post' && x >= 600 && y >= 360 && y <= 435) screen = 'sheet';
      else if (screen === 'sheet' && y >= 1060 && y <= 1260) screen = 'toast1';
      else if (screen === 'post' && x >= 300 && x < 600 && y >= 360 && y <= 435) {
        screen = 'commentBox';
      } else if (screen === 'commentBox' && x >= 820) {
        screen = 'sent';
      }
    },
    back: async () => {
      // Simulate Direct Permalink back exiting to Home right after comment submission
      if (screen === 'sent' || screen === 'commentBox') screen = 'home';
    },
    paste: async () => {},
    dismissDiscard: async () => {},
    findOcr: async () => null,
    ocr: async (_png: Buffer, b: RectBounds) => {
      if (screen === 'sheet' && b.x1 < 36 && b.y1 >= 1150 && b.y2 <= 1300) return '快拍';
      if (screen === 'toast1' && b.y2 >= 1580) return '正在分享照片';
      return '';
    },
  } as unknown as ScreenOps;
  const bar = {
    likeBounds: rect(0, 360, 300, 435),
    commentBounds: rect(300, 360, 600, 435),
    shareBounds: rect(600, 360, 900, 435),
  };
  const settings = BumperSettings.parse({
    likeProbability: 0,
    useLongPressReaction: false,
    commentProbability: 100,
    shareToStoryProbability: 100,
  });
  const res = await executeBarActions(ops, bar, settings, false, 'အာမင်', (m) => order.push(m), {
    inst: { identityType: 'personal' },
    wantStoryShare: true,
    shareState: { enabled: true, probability: 100, limitHit: false },
  });
  assert.deepEqual(order, ['story-share', 'comment']);
  assert.equal(res.didStoryShare, true);
  assert.equal(res.didComment, 'အာမင်');
});
