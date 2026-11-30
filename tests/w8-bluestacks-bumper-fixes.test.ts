import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import {
  BluestacksGroupBumperRunner,
  enterAndVerifyGroup,
  extractGroupSortSheetRows,
  findCommentSendButtonNode,
  isCleanOcrAuthorText,
  matchPostTarget,
  recoverToFeedIfNeeded,
  submitCommentWithReason,
  switchGroupSortToNewest,
  type BluestacksBumperContext,
} from '../src/infrastructure/bluestacks-bumper-runner.js';
import type {
  BluestacksDeviceManager,
  ScreenOps,
} from '../src/infrastructure/bluestacks-device-manager.js';
import { createDeviceRuntimeContext } from '../src/infrastructure/bluestacks-device/device-runtime-and-adb.js';
import {
  copyLinkFromMoreMenu,
  isLoginOrLoggedOutXml,
} from '../src/infrastructure/bluestacks-device/device-ui-and-media.js';
import { navigateInFbLite } from '../src/infrastructure/bluestacks-device/runner-helpers.js';
import { deterministicBluestacksId } from '../src/infrastructure/bluestacks-store.js';
import {
  compareAvatarToRegion,
  cropToDataUrl,
  extractActionBars,
  extractPostCards,
  findGroupSortButtonNode,
  hasPageTopBar,
  isBottomSheetOpen,
  isDarkScreenOrReelMode,
  isVideoWrapperContainer,
  makeCanonicalRect,
  parseDumpsysTop,
  parseLiteXml,
  type LiteXmlNode,
  type RectBounds,
} from '../src/infrastructure/bluestacks-vision.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import { devDiag } from '../src/shared/dev-diagnostics.js';
import { BumperSettings, type BumperTarget } from '../src/shared/group-bumper.js';
import { relativePostAge } from '../src/shared/relative-post-age.js';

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
    rid?: string;
    desc?: string;
  } = {},
) =>
  `<node index="${i}" text="${text}" resource-id="${opts.rid ?? ''}" class="${opts.cls ?? 'android.view.View'}" package="com.facebook.lite" content-desc="${opts.desc ?? text}" clickable="${Boolean(opts.click)}" long-clickable="${Boolean(opts.long)}" focused="${Boolean(opts.focused)}" scrollable="${Boolean(opts.scrollable)}" bounds="${bounds}" />`;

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
  adbPort: 5565,
  serial: '127.0.0.1:5565',
  fbWidth: 900,
  fbHeight: 1600,
  online: true,
  fbLiteInstalled: true,
  accountState: 'logged-in',
  accountId: '61591261366732',
  accountName: 'Mawi Lee',
  numericAccountId: '61591261366732',
  identityType: 'personal',
  managedIdentities: [],
  avatarUrl: null,
  lastStatus: null,
  updatedAt: Date.now(),
  fbLiteVersion: '488.0.0.10.107',
});

const grp = (id: string, name = `Group ${id}`): BumperTarget => ({
  id,
  name,
  avatarUrl: null,
  folderId: null,
  sortOrder: 0,
  totalBumpedCount: 0,
  createdAt: 0,
  updatedAt: 0,
});

test('W8-1: parseDumpsysTop + selectMainFeedScope ignores X.13r tall video_view wrapper and extracts outer feed cards & action bars', () => {
  const dumpsys = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=4321',
    '    mResumed=true mStopped=false',
    '    View Hierarchy:',
    '      com.android.internal.policy.DecorView{100 V.E...... ........ 0,0-900,1600}',
    '        android.widget.FrameLayout{101 V.E...... ........ 0,0-900,1600}',
    '          com.facebook.lite.widget.LiteSwipeRefreshLayout{102 V.E...... ........ 0,104-900,1528}',
    '            X.10N{103 V.E...... ........ 0,0-900,1424}',
    '              android.view.ViewGroup{104 V.E...... ........ 0,16-900,106}',
    '                android.view.View{105 V.E...C.. ........ 18,12-84,78}',
    '                android.view.ViewGroup{106 V.E...... ........ 96,12-760,78}',
    '                  android.view.View{107 V.E...C.. ........ 0,0-344,32}',
    '                  android.view.View{108 V.E...... ........ 0,36-144,64}',
    '                android.view.View{109 V.E...C.. ........ 822,12-882,72}',
    '              X.13r{110 V.E...... ........ 0,106-900,1107}',
    '                android.widget.FrameLayout{111 V.E...... ........ 0,0-900,1001}',
    '                  android.view.TextureView{112 V.E...... ........ 0,0-900,1001 #7f0a0001 app:id/video_view}',
    '                  android.view.View{113 V.E...C.. ........ 820,920-880,980}',
    '              android.view.ViewGroup{114 V.E...... ........ 0,1121-900,1191}',
    '                android.view.View{115 V.E...C.. ........ 18,5-298,65}',
    '                android.view.View{116 V.E...C.. ........ 308,5-588,65}',
    '                android.view.View{117 V.E...C.. ........ 598,5-878,65}',
    '              android.view.ViewGroup{118 V.E...... ........ 0,1216-900,1306}',
    '                android.view.View{119 V.E...C.. ........ 18,12-84,78}',
    '                android.view.ViewGroup{120 V.E...... ........ 96,12-760,78}',
    '                  android.view.View{121 V.E...C.. ........ 0,0-364,32}',
    '                  android.view.View{122 V.E...... ........ 0,36-154,64}',
    '                android.view.View{123 V.E...C.. ........ 822,12-882,72}',
    '              android.view.ViewGroup{124 V.E...... ........ 0,1352-900,1424}',
    '                android.view.View{125 V.E...C.. ........ 18,4-298,68}',
    '                android.view.View{126 V.E...C.. ........ 308,4-588,68}',
    '                android.view.View{127 V.E...C.. ........ 598,4-878,68}',
  ].join('\n');

  const root = parseDumpsysTop(dumpsys, 900, 1600);
  assert.ok(root);

  const findByClass = (n: LiteXmlNode, cls: string): LiteXmlNode | null => {
    if (n.className === cls) return n;
    for (const c of n.children) {
      const hit = findByClass(c, cls);
      if (hit) return hit;
    }
    return null;
  };
  const videoWrapper = findByClass(root, 'X.13r');
  assert.ok(videoWrapper);
  assert.equal(isVideoWrapperContainer(videoWrapper), true);
  assert.equal(videoWrapper.scrollable, false);

  const bars = extractActionBars(root);
  assert.equal(bars.length, 2);
  assert.equal(bars[0]?.y1, 1230);
  assert.equal(bars[1]?.y2, 1524);

  const cards = extractPostCards(root);
  assert.equal(cards.length, 2);
  assert.ok(cards[0]?.actionBar);
  assert.ok(cards[1]?.actionBar);
});

test('W8-2: isBottomSheetOpen & isDarkScreenOrReelMode distinguish colored theme headers, 3-row sort sheets (y=1244), white feeds, and dark/Reels frames', async () => {
  const coloredThemes = ['#1f7a4c', '#1b5fd1', '#6b3fa0'];
  for (const hex of coloredThemes) {
    const coloredFeedPng = mkPng((ctx) => {
      ctx.fillStyle = hex;
      ctx.fillRect(0, 0, 900, 110);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 110, 900, 1490);
    });
    assert.equal(
      await isBottomSheetOpen(coloredFeedPng),
      false,
      `${hex} group header with white feed must not be detected as bottom sheet`,
    );
    assert.equal(
      await isDarkScreenOrReelMode(coloredFeedPng),
      false,
      `${hex} group header with white feed must not be detected as dark/Reels`,
    );
  }

  // Green/white header dimmed behind scrim + 3-row sort bottom sheet starting at y=1244
  const sortSheetPng = mkPng((ctx) => {
    ctx.fillStyle = '#14442b';
    ctx.fillRect(0, 0, 900, 110);
    ctx.fillStyle = '#5a5c5e';
    ctx.fillRect(0, 110, 900, 1134);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 1244, 900, 356);
    ctx.fillStyle = '#222222';
    ctx.fillRect(80, 1300, 220, 26);
    ctx.fillRect(80, 1390, 220, 26);
    ctx.fillRect(80, 1480, 220, 26);
  });
  assert.equal(await isBottomSheetOpen(sortSheetPng), true);
  assert.equal(await isDarkScreenOrReelMode(sortSheetPng), false);

  const normalWhitePng = mkPng();
  assert.equal(await isBottomSheetOpen(normalWhitePng), false);
  assert.equal(await isDarkScreenOrReelMode(normalWhitePng), false);

  const fullDarkReelPng = mkPng((ctx) => {
    ctx.fillStyle = '#0f0f0f';
    ctx.fillRect(0, 0, 900, 1600);
  });
  assert.equal(await isBottomSheetOpen(fullDarkReelPng), false);
  assert.equal(await isDarkScreenOrReelMode(fullDarkReelPng), true);

  // Reels screen with varied bright video texture on top half (not uniform colored bar) and dark bottom controls
  const brightTopReelPng = mkPng((ctx) => {
    for (let x = 0; x < 900; x += 24) {
      ctx.fillStyle = (x / 24) % 2 === 0 ? '#d8c49a' : '#4a5d4e';
      ctx.fillRect(x, 0, 24, 480);
    }
    ctx.fillStyle = '#2a332b';
    ctx.fillRect(0, 480, 900, 920);
    ctx.fillStyle = '#121212';
    ctx.fillRect(0, 1400, 900, 200);
  });
  assert.equal(await isBottomSheetOpen(brightTopReelPng), false);
  assert.equal(await isDarkScreenOrReelMode(brightTopReelPng), true);
});

test('W8-3: findGroupSortButtonNode supports 2-child (h=68) and 4-child All topics (h=162) bars while rejecting post headers and related-groups carousels', () => {
  // 1. Standard 2-child sort bar (h=68)
  const twoChildXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,520][900,588]">` +
      nodeXml(0, '最相关', '[18,538][140,570]', { click: false }) +
      nodeXml(1, '', '[846,536][882,572]', { click: true }) +
      `</node>`,
  );
  const twoChildBtn = findGroupSortButtonNode(twoChildXml);
  assert.ok(twoChildBtn);
  assert.equal(twoChildBtn.bounds.x1, 846);
  assert.equal(twoChildBtn.bounds.y1, 536);

  // 2. Group 3 All topics 4-child sort bar (h=162, y=1004..1166)
  const fourChildXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,1004][900,1166]">` +
      nodeXml(0, '最相关', '[18,1030][90,1062]', { click: false }) +
      nodeXml(1, '', '[846,1028][882,1064]', { click: true }) +
      nodeXml(2, 'All topics', '[18,1094][200,1148]', { click: true }) +
      nodeXml(3, 'Prayer', '[216,1094][360,1148]', { click: true }) +
      `</node>`,
  );
  const fourChildBtn = findGroupSortButtonNode(fourChildXml);
  assert.ok(fourChildBtn);
  assert.equal(fourChildBtn.bounds.x1, 846);
  assert.equal(fourChildBtn.bounds.y1, 1028);

  // 3. Reject post header (has avatar child) & related-groups carousel (has RecyclerView child)
  const nonSortXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,400][900,490]">` +
      nodeXml(0, '', '[18,412][76,470]', { click: true }) +
      nodeXml(1, 'Author Name', '[90,412][260,444]', { click: false }) +
      nodeXml(2, '', '[840,410][882,452]', { click: true }) +
      `</node>` +
      `<node index="1" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,640][900,820]">` +
      nodeXml(0, 'Related groups', '[18,656][260,688]', { click: false }) +
      nodeXml(1, '', '[846,654][882,690]', { click: true }) +
      nodeXml(2, '', '[0,700][900,810]', {
        cls: 'androidx.recyclerview.widget.RecyclerView',
        scrollable: true,
      }) +
      `</node>`,
  );
  assert.equal(findGroupSortButtonNode(nonSortXml), null);
});

test('W8-4: switchGroupSortToNewest closed-loop verification & runFeedBumperFlow pinned-post tolerance + maxScrolls scaling', async () => {
  const sortBarXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,520][900,588]">` +
      nodeXml(0, '', '[18,538][140,570]', { click: false }) +
      nodeXml(1, '', '[846,536][882,572]', { click: true }) +
      `</node>`,
  );
  const sortSheetXml = xmlDoc(
    nodeXml(0, '', '[0,1370][900,1450]', { click: true }) +
      nodeXml(1, '', '[0,1460][900,1540]', { click: true }),
  );
  const coloredFeedPng = mkPng((ctx) => {
    ctx.fillStyle = '#1f7a4c';
    ctx.fillRect(0, 0, 900, 110);
  });

  // Case A: dual check — even when isBottomSheetOpen(sheetPng) is false, OCR rows switch to New posts & confirm true
  let sortPhase: 'init' | 'sheet' | 'after' = 'init';
  const tappedSort: Array<[number, number]> = [];
  const dualOps = {
    serial: '127.0.0.1:5565',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => (sortPhase === 'sheet' ? sortSheetXml : sortBarXml),
    png: async () => coloredFeedPng,
    capture: async () => ({
      xml: sortPhase === 'sheet' ? sortSheetXml : sortBarXml,
      png: coloredFeedPng,
    }),
    tap: async (x: number, y: number) => {
      tappedSort.push([x, y]);
      if (sortPhase === 'init' && x >= 840) sortPhase = 'sheet';
      else if (sortPhase === 'sheet' && y >= 1460) sortPhase = 'after';
    },
    swipe: async () => {},
    back: async () => {},
    ocr: async (_png: Buffer, b: RectBounds) => {
      if (sortPhase === 'init') return 'Most relevant';
      if (sortPhase === 'sheet') {
        if (b.y1 >= 1450) return 'New posts';
        if (b.y1 >= 1360) return 'Most relevant';
      }
      if (sortPhase === 'after') return 'New posts';
      return '';
    },
  } as unknown as ScreenOps;
  assert.equal(await switchGroupSortToNewest(dualOps), true);
  assert.ok(tappedSort.some(([, y]) => y === 1500));

  // Case B: missing sort button emits BLUESTACKS_BUMPER_SORT_SWITCH_UNCONFIRMED and returns false
  const diagEvents: Array<{ code: string; reason?: string }> = [];
  const origEmit = devDiag.emit.bind(devDiag);
  devDiag.emit = ((lvl, mod, code, payload) => {
    diagEvents.push({ code, reason: payload?.reason });
    return origEmit(lvl, mod, code, payload);
  }) as typeof devDiag.emit;
  try {
    const noSortOps = {
      ...dualOps,
      xml: async () => xmlDoc(nodeXml(0, 'Plain Feed', '[20,200][300,260]')),
      capture: async () => ({
        xml: xmlDoc(nodeXml(0, 'Plain Feed', '[20,200][300,260]')),
        png: coloredFeedPng,
      }),
    } as unknown as ScreenOps;
    assert.equal(await switchGroupSortToNewest(noSortOps), false);
    assert.ok(
      diagEvents.some(
        (e) =>
          e.code === 'BLUESTACKS_BUMPER_SORT_SWITCH_UNCONFIRMED' &&
          e.reason === 'sort_button_not_found',
      ),
    );
  } finally {
    devDiag.emit = origEmit;
  }

  // Case C: recoverToFeedIfNeeded does NOT trigger false reload on colored header with feed chrome
  let openedCount = 0;
  let backCount = 0;
  const healthyFeedXml = xmlDoc(sortBarXml ? '' : '');
  const groupCardXml = (author: string) =>
    xmlDoc(
      `<node index="0" text="" resource-id="" class="androidx.recyclerview.widget.RecyclerView" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="true" bounds="[0,104][900,1528]">` +
        `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,180][900,270]">` +
        nodeXml(0, '', '[20,190][76,246]', { click: true }) +
        `<node index="1" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[90,190][740,256]">` +
        nodeXml(0, author, '[90,190][360,220]', { click: true }) +
        nodeXml(1, '2 天', '[90,224][210,254]') +
        `</node>` +
        nodeXml(2, '', '[820,190][885,250]', { click: true }) +
        `</node>` +
        `<node index="1" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,520][900,590]">` +
        nodeXml(0, '', '[10,525][295,585]', { click: true, long: true }) +
        nodeXml(1, '', '[305,525][595,585]', { click: true }) +
        nodeXml(2, '', '[605,525][890,585]', { click: true }) +
        `</node></node>`,
    );
  assert.ok(healthyFeedXml);
  const recOps = {
    serial: '127.0.0.1:5565',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => groupCardXml('Page P1'),
    png: async () => coloredFeedPng,
    capture: async () => ({ xml: groupCardXml('Page P1'), png: coloredFeedPng }),
    back: async () => {
      backCount++;
    },
    open: async () => {
      openedCount++;
    },
    swipe: async () => {},
    tap: async () => {},
    ocr: async () => '',
  } as unknown as ScreenOps;
  const recOut = await recoverToFeedIfNeeded(
    recOps,
    'https://www.facebook.com/groups/111/',
    () => {},
  );
  assert.equal(recOut.reopened, false);
  assert.equal(backCount, 0);
  assert.equal(openedCount, 0);

  // Case D: runFeedBumperFlow pinned old-post tolerance + maxScrolls > 22 when maxPostAgeHours >= 16
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-w8-flow-'));
  const store = await WorkspaceStore.open(path.join(dir, 'workspace.sqlite'));
  try {
    const inst = mkInst('Pie64_w8_flow');
    store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_w8_flow',
        displayName: 'p023',
        adbPort: 5565,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ]);
    store.bluestacks.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61591261366732',
      numericAccountId: '61591261366732',
      accountName: 'Mawi Lee',
    });
    store.groupBumper.upsertTargets('groups', {
      items: [{ id: '1116799701798635', name: 'Group 1', folderId: null }],
    });
    store.groupBumper.upsertTargets('pages', {
      items: [{ id: '615900000001', name: 'Faith Beacon', folderId: null }],
    });

    // Subcase D1: Sort confirmed -> 2 pinned old posts tolerated, hits fresh target post on scroll 24 (proving maxScrolls > 22 AND pinned tolerance >= 3)
    const runScenario = async (
      sortConfirmed: boolean,
      targetScrollIdx: number,
      oldCount: number,
    ) => {
      let scrollCount = 0;
      let liked = false;
      let sortTapped = false;
      const runner = new BluestacksGroupBumperRunner(
        store.bluestacks,
        { applyResolvedTargetMetadata: () => {} },
        {
          ensureReadyAndLoggedIn: async () => store.bluestacks.getInstance(inst.id) ?? inst,
          openDeepLink: async () => {
            scrollCount = 0;
            liked = false;
            sortTapped = false;
          },
          detectAbnormalScreen: async () => null,
          dumpXml: async () => {
            if (!sortTapped && sortConfirmed) return sortBarXml;
            if (scrollCount < oldCount || scrollCount === targetScrollIdx) {
              return groupCardXml(scrollCount === targetScrollIdx ? 'Faith Beacon' : 'Old Author');
            }
            return xmlDoc('');
          },
          screencap: async () =>
            mkPng((c) => {
              c.fillStyle = '#1f7a4c';
              c.fillRect(0, 0, 900, 110);
              if (liked) {
                c.fillStyle = '#1877f2';
                c.fillRect(120, 540, 50, 30);
              }
            }),
          swipe900: async () => {
            scrollCount++;
            liked = false;
          },
          tap900: async (_s: string, x: number, y: number) => {
            if (x >= 840 && y >= 520 && y <= 588) sortTapped = true;
            if (y >= 520 && y <= 590 && x < 300) liked = true;
          },
          keyevent: async () => {},
          copyLinkFromMoreMenu: async () =>
            `https://www.facebook.com/groups/1116799701798635/posts/${900000 + scrollCount}/`,
        } as unknown as BluestacksDeviceManager,
        {
          recognizeBounds: async (_png, b) => {
            // Sort label check at y=520..588
            if (b.x1 <= 20 && b.x2 <= 460 && b.y1 >= 500 && b.y2 <= 610) {
              return sortConfirmed ? 'New posts' : 'Most relevant';
            }
            // Author check
            if (b.y1 >= 180 && b.y2 <= 230) {
              return scrollCount === targetScrollIdx ? 'Faith Beacon' : `Old Author ${scrollCount}`;
            }
            // Timestamp check
            if (b.y1 >= 215 && b.y2 <= 265) {
              return scrollCount < oldCount ? '3 天' : '2 小时';
            }
            return '';
          },
          close: () => {},
        },
      );

      let bumped = 0;
      await runner.run(
        inst.id,
        [grp('1116799701798635', 'Group 1')],
        [{ ...grp('615900000001', 'Faith Beacon'), id: '615900000001' }],
        BumperSettings.parse({
          searchMode: 'time_sort',
          maxPostAgeHours: 16,
          maxPostsPerGroupPage: 1,
          likeProbability: 100,
          commentProbability: 0,
        }),
        new AbortController().signal,
        {
          status: () => {},
          added: () => {
            bumped++;
          },
        },
      );
      return { bumped, scrollCount };
    };

    // 2 pinned old posts (scroll 0, 1) + empty filler scrolls 2..23 + fresh match at scroll 24?
    // Note: maxEmptyScrolls is 6, so let's keep cards non-empty (fresh non-target posts) through scroll 23, then target at scroll 24!
    let d1Scroll = 0;
    let d1Liked = false;
    const runnerD1 = new BluestacksGroupBumperRunner(
      store.bluestacks,
      { applyResolvedTargetMetadata: () => {} },
      {
        ensureReadyAndLoggedIn: async () => store.bluestacks.getInstance(inst.id) ?? inst,
        openDeepLink: async () => {
          d1Scroll = 0;
          d1Liked = false;
        },
        detectAbnormalScreen: async () => null,
        dumpXml: async () => groupCardXml(d1Scroll === 24 ? 'Faith Beacon' : `Other ${d1Scroll}`),
        screencap: async () =>
          mkPng((c) => {
            c.fillStyle = '#1f7a4c';
            c.fillRect(0, 0, 900, 110);
            if (d1Liked) {
              c.fillStyle = '#1877f2';
              c.fillRect(120, 540, 50, 30);
            }
          }),
        swipe900: async () => {
          d1Scroll++;
          d1Liked = false;
        },
        tap900: async (_s: string, x: number, y: number) => {
          if (y >= 520 && y <= 590 && x < 300) d1Liked = true;
        },
        keyevent: async () => {},
        copyLinkFromMoreMenu: async () =>
          `https://www.facebook.com/groups/1116799701798635/posts/${990000 + d1Scroll}/`,
      } as unknown as BluestacksDeviceManager,
      {
        recognizeBounds: async (_png, b) => {
          // Top sort button not present on groupCardXml -> sort unconfirmed unless we include sortBarXml;
          // Wait: let's test BOTH: here we put 2 old posts (0, 1) and fresh non-targets (2..23) and target at 24!
          if (b.y1 >= 180 && b.y2 <= 230) {
            return d1Scroll === 24 ? 'Faith Beacon' : `Other Page ${d1Scroll}`;
          }
          if (b.y1 >= 215 && b.y2 <= 265) {
            return d1Scroll < 2 ? '5 天' : '2 小时';
          }
          return '';
        },
        close: () => {},
      },
    );
    let d1Bumped = 0;
    // Also inject sortBar on first xml read to confirm sort = true (so expireThreshold = 3, tolerates 2 pinned old posts)
    let xmlReadsD1 = 0;
    const origDumpD1 = runnerD1.devices.dumpXml;
    runnerD1.devices.dumpXml = async (s, w, h, sig) => {
      xmlReadsD1++;
      if (xmlReadsD1 === 1) return sortBarXml;
      return origDumpD1(s, w, h, sig);
    };
    const origOcrD1 = (
      runnerD1 as unknown as {
        ocr: { recognizeBounds: (p: Buffer, b: RectBounds) => Promise<string> };
      }
    ).ocr.recognizeBounds;
    (
      runnerD1 as unknown as {
        ocr: { recognizeBounds: (p: Buffer, b: RectBounds) => Promise<string> };
      }
    ).ocr.recognizeBounds = async (p, b) => {
      if (xmlReadsD1 === 1 && b.y1 >= 500 && b.y2 <= 610) return 'New posts';
      return origOcrD1(p, b);
    };
    await runnerD1.run(
      inst.id,
      [grp('1116799701798635', 'Group 1')],
      [grp('615900000001', 'Faith Beacon')],
      BumperSettings.parse({
        searchMode: 'time_sort',
        maxPostAgeHours: 16,
        maxPostsPerGroupPage: 1,
        likeProbability: 100,
        commentProbability: 0,
      }),
      new AbortController().signal,
      {
        status: () => {},
        added: () => {
          d1Bumped++;
        },
      },
    );
    assert.equal(
      d1Bumped,
      1,
      'confirmed sort must tolerate 2 pinned old posts and scan past scroll 22 to scroll 24',
    );
    assert.ok(d1Scroll >= 24);

    // Subcase D2: Unconfirmed sort (no sort button) tolerates 5 consecutive expired posts (threshold = 6), hitting fresh match on scroll 5
    const unconfirmed5 = await runScenario(false, 5, 5);
    assert.equal(
      unconfirmed5.bumped,
      1,
      'unconfirmed sort must tolerate 5 old posts (threshold 6)',
    );

    // Subcase D3: Confirmed sort stops at 3rd consecutive expired post (scrolls 0, 1, 2 -> breaks before scroll 3!)
    const confirmed3Stop = await runScenario(true, 4, 3);
    assert.equal(confirmed3Stop.bumped, 0, 'confirmed sort must stop at consecutiveExpired >= 3');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W8-5: matchPostTarget handles Burmese OCR gibberish without 0.92 penalty, matches bilingual English suffix, and rejects false friends', async () => {
  assert.equal(isCleanOcrAuthorText('甲 引 、 CDO.)O)CßCSII'), false);
  assert.equal(isCleanOcrAuthorText('Thi Thet'), true);
  assert.equal(isCleanOcrAuthorText('€OGooogfi000CSO)COBGC•o: - LittIe Beacon 0f Gospel'), false);

  const avatarBounds = makeCanonicalRect(18, 190, 84, 256);
  const authorBounds = makeCanonicalRect(96, 190, 620, 222);

  // Create distinct recognizable avatar image
  const makeAvatarPng = (primary: string, accent: string) =>
    mkPng((ctx) => {
      ctx.fillStyle = primary;
      ctx.beginPath();
      ctx.arc(51, 223, 30, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.fillRect(34, 208, 34, 16);
    });

  const burmesePng = makeAvatarPng('#1f6feb', '#ffd33d');
  const burmeseAvatarUrl = await cropToDataUrl(burmesePng, avatarBounds, 96);
  assert.ok(burmeseAvatarUrl);
  const simCheck = await compareAvatarToRegion(burmesePng, avatarBounds, burmeseAvatarUrl);
  assert.ok(simCheck >= 0.88, `expected avatarSim >= 0.88, got ${simCheck}`);

  // Different avatar for false-friend tests
  const otherPng = makeAvatarPng('#c93c37', '#111111');
  const otherAvatarUrl = await cropToDataUrl(otherPng, avatarBounds, 96);
  assert.ok(otherAvatarUrl);
  const crossSim = await compareAvatarToRegion(burmesePng, avatarBounds, otherAvatarUrl);
  assert.ok(crossSim < 0.72, `expected low cross avatarSim < 0.72, got ${crossSim}`);

  const mkCtx = (ocrText: string): BluestacksBumperContext => ({
    repo: {} as BluestacksBumperContext['repo'],
    targetAvatarUpdater: { applyResolvedTargetMetadata: () => {} },
    devices: {} as BluestacksDeviceManager,
    ocr: {
      recognizeBounds: async () => ocrText,
      close: () => {},
    },
    postClaims: new Set(),
    commentClaims: new Set(),
  });

  const dummyCard = {
    cardBounds: makeCanonicalRect(0, 180, 900, 600),
    header: {
      bounds: makeCanonicalRect(0, 180, 900, 270),
      avatarBounds,
      authorNameBounds: authorBounds,
      timestampBounds: makeCanonicalRect(96, 224, 240, 254),
      moreMenuBounds: makeCanonicalRect(820, 190, 885, 250),
    },
    actionBar: null,
  };

  // 1. Burmese-only page with OCR gibberish ("甲 引 、 CDO.)O)CßCSII") + high avatarSim matches!
  const burmeseTarget: BumperTarget = {
    ...grp('615900111222', 'ဧဝံဂေလိတရားတော်'),
    avatarUrl: burmeseAvatarUrl,
  };
  const burmeseHit = await matchPostTarget(
    mkCtx('甲 引 、 CDO.)O)CßCSII'),
    burmesePng,
    dummyCard,
    [burmeseTarget],
    false,
  );
  assert.ok(burmeseHit, 'Burmese-only page with OCR gibberish and high avatarSim must match');
  assert.equal(burmeseHit.target.id, '615900111222');

  // 2. Bilingual Burmese + English suffix (>= 10 readable chars, >= 0.78 segment similarity) + avatarSim >= 0.72 matches!
  const bilingualTarget: BumperTarget = {
    ...grp('615900333444', 'အလင်းရောင် - Little Beacon of Gospel'),
    avatarUrl: burmeseAvatarUrl,
  };
  const bilingualHit = await matchPostTarget(
    mkCtx('CDO.)O)C - Little Beacon of Gospel'),
    burmesePng,
    dummyCard,
    [bilingualTarget],
    false,
  );
  assert.ok(
    bilingualHit,
    'Bilingual Burmese+English suffix with >= 0.78 sim and avatarSim >= 0.72 must match',
  );
  assert.equal(bilingualHit.target.id, '615900333444');

  // 3. False friends with dissimilar avatars and low similarity MUST NOT match
  const falseFriend1: BumperTarget = {
    ...grp('61587568170454', 'မြန်မာ - Peace Found in Christ Daily'),
    avatarUrl: otherAvatarUrl,
  };
  const falseHit1 = await matchPostTarget(
    mkCtx('Abiding in Christ Daily'),
    burmesePng,
    dummyCard,
    [falseFriend1],
    false,
  );
  assert.equal(
    falseHit1,
    null,
    '"Peace Found in Christ Daily" vs "Abiding in Christ Daily" must NOT match',
  );

  const falseFriend2: BumperTarget = {
    ...grp('61588452821652', 'မြန်မာ - Spiritual Goal'),
    avatarUrl: otherAvatarUrl,
  };
  const falseHit2 = await matchPostTarget(
    mkCtx('The spiritual journey of faith'),
    burmesePng,
    dummyCard,
    [falseFriend2],
    false,
  );
  assert.equal(
    falseHit2,
    null,
    '"- Spiritual Goal" vs "The spiritual journey of faith" must NOT match',
  );
});

test('W8-6: findCommentSendButtonNode picks inline send button over comment-row button above, and submitCommentWithReason retries refocus+paste', async () => {
  const commentPanelXml = xmlDoc(
    nodeXml(0, '', '[852,1359][888,1395]', { click: true }) +
      nodeXml(1, '', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
        long: true,
        focused: true,
      }) +
      nodeXml(2, '', '[827,1455][884,1515]', { click: true }),
  );
  const inputNode =
    commentPanelXml?.children.find((n) => n.className.includes('TextInputView')) ?? null;
  assert.ok(inputNode);

  const sendNode = findCommentSendButtonNode(commentPanelXml, inputNode);
  assert.ok(sendNode, 'Must locate inline send button');
  assert.equal(sendNode.bounds.x2, 884);
  assert.equal(sendNode.bounds.cy, 1485);

  // submitCommentWithReason retries refocus + paste once when send button is not blue on first check
  let pasteCalls = 0;
  let tapCalls: Array<[number, number]> = [];
  let sent = false;
  const afterCommentXml = xmlDoc(
    nodeXml(0, 'Amen', '[90,320][300,370]') +
      nodeXml(1, '', '[18,1445][815,1525]', {
        cls: 'com.facebook.primitive.textinput.TextInputView',
        click: true,
      }),
  );
  const retryOps = {
    serial: '127.0.0.1:5565',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => (sent ? afterCommentXml : commentPanelXml),
    png: async () =>
      mkPng((ctx) => {
        if (pasteCalls >= 2) {
          ctx.fillStyle = '#1877f2';
          ctx.fillRect(834, 1462, 42, 42);
        }
      }),
    capture: async () => ({
      xml: sent ? afterCommentXml : commentPanelXml,
      png: mkPng((ctx) => {
        if (pasteCalls >= 2) {
          ctx.fillStyle = '#1877f2';
          ctx.fillRect(834, 1462, 42, 42);
        }
      }),
    }),
    tap: async (x: number, y: number) => {
      tapCalls.push([x, y]);
      if (x >= 827 && y >= 1455 && pasteCalls >= 2) sent = true;
    },
    paste: async () => {
      pasteCalls++;
    },
    back: async () => {},
    swipe: async () => {},
    tapLike: async () => ({ ok: true, afterPng: mkPng() }),
    ocr: async () => (sent ? 'Amen' : ''),
  } as unknown as ScreenOps;

  const res = await submitCommentWithReason(retryOps, rect(305, 800, 595, 860), 'Amen');
  assert.equal(res.ok, true);
  assert.equal(
    pasteCalls,
    2,
    'must retry refocus + paste once when first paste did not turn send button blue',
  );
  assert.ok(tapCalls.some(([x, y]) => x === 856 && y === 1485));
});

test('W8-7: copyLinkFromMoreMenu falls back to bottom-row XML/OCR inspection when isBottomSheetOpen is false', async () => {
  const coloredFeedPng = mkPng((ctx) => {
    ctx.fillStyle = '#1f7a4c';
    ctx.fillRect(0, 0, 900, 110);
  });
  const sheetDump = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=4321',
    '    mResumed=true mStopped=false',
    '    View Hierarchy:',
    '      com.android.internal.policy.DecorView{100 V.E...... ........ 0,0-900,1600}',
    '        android.widget.FrameLayout{101 V.E...... ........ 0,0-900,1600}',
    '          android.view.View{102 V.E...... ........ 0,100-900,1200}',
    '          android.view.ViewGroup{103 V.E...C.. ........ 0,1220-900,1310}',
    '          android.view.ViewGroup{104 V.E...C.. ........ 0,1320-900,1410}',
    '          android.view.ViewGroup{105 V.E...C.. ........ 0,1420-900,1510}',
    '          android.view.View{106 V.E...... ........ 20,1330-80,1390}',
    '          android.view.View{107 V.E...... ........ 100,1340-400,1380}',
  ].join('\n');

  const adbCalls: string[][] = [];
  let rowInspectPhase = 0;
  const ctx = createDeviceRuntimeContext(
    {
      savedSettings: () => ({}) as ReturnType<DeviceRuntimeContextRepo['savedSettings']>,
      listInstances: () => [],
      getInstance: () => null,
      upsertDiscoveredInstances: () => [],
      saveInspectionResult: () => mkInst('Pie64_1'),
      saveLastStatus: () => {},
    },
    {
      recognizeBounds: async (_png, b) => {
        if (b.y1 >= 1310 && b.y2 <= 1420) return '复制链接';
        return '保存帖子';
      },
      close: () => {},
    },
    {
      adbPath: 'adb',
      runProc: async (_exe, args) => {
        adbCalls.push(args);
        if (args.includes('screencap')) return coloredFeedPng;
        if (args.includes('dumpsys')) {
          rowInspectPhase++;
          if (rowInspectPhase > 1) return Buffer.alloc(0);
          return Buffer.from(sheetDump, 'utf8');
        }
        return Buffer.alloc(0);
      },
    },
  );

  // Confirm isBottomSheetOpen(coloredFeedPng) is false so fallback path is exercised
  assert.equal(await isBottomSheetOpen(coloredFeedPng), false);

  await copyLinkFromMoreMenu(ctx, '127.0.0.1:5565', makeCanonicalRect(820, 190, 885, 250));
  assert.ok(
    adbCalls.some((a) => a.includes('tap') && a.includes('450') && a.includes('1365')),
    'copyLinkFromMoreMenu must tap OCR-matched 复制链接 row (cy=1365) even when isBottomSheetOpen is false',
  );
});

test('W8-8: navigateInFbLite handles Burmese group deep-link fallback and in-app group entry with sort-bar verification', async () => {
  const coloredFeedPng = mkPng((ctx) => {
    ctx.fillStyle = '#1f7a4c';
    ctx.fillRect(0, 0, 900, 110);
  });
  const homeXml = xmlDoc(
    nodeXml(0, 'Home', '[0,100][180,170]', { click: true }) +
      nodeXml(1, 'Friends', '[180,100][360,170]', { click: true }) +
      nodeXml(2, 'Reels', '[360,100][540,170]', { click: true }) +
      nodeXml(3, 'Groups', '[540,100][720,170]', { click: true }) +
      nodeXml(4, 'Menu', '[720,100][900,170]', { click: true }) +
      nodeXml(5, 'Search', '[700,30][780,95]', { click: true, desc: 'Search' }),
  );
  const groupEnteredXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,520][900,588]">` +
      nodeXml(0, '最相关', '[18,538][140,570]', { click: false }) +
      nodeXml(1, '', '[846,536][882,572]', { click: true }) +
      `</node>`,
  );

  // 1. Burmese-only group name skips in-app search (hasUnsupportedOcrScript) and enters via deep-link
  let openedUrl = '';
  const burmeseOps = {
    serial: '127.0.0.1:5565',
    sw: 900,
    sh: 1600,
    guard: () => {},
    wait: async () => {},
    xml: async () => homeXml,
    png: async () => coloredFeedPng,
    capture: async () => ({ xml: openedUrl ? groupEnteredXml : homeXml, png: coloredFeedPng }),
    open: async (url: string) => {
      openedUrl = url;
    },
    tap: async () => {},
    paste: async () => {},
    keyevent: async () => {},
    back: async () => {},
    swipe: async () => {},
    ocr: async () => '',
  } as unknown as ScreenOps;

  const burmeseNav = await navigateInFbLite(burmeseOps, {
    kind: 'group',
    groupId: '778848716706382',
    groupName: 'ဧဝံဂေလိတရားတော်',
  });
  assert.equal(burmeseNav.via, 'deep-link');
  assert.equal(openedUrl, 'https://www.facebook.com/groups/778848716706382/');

  // 2. Group list in-app entry: group with sort button & English name confirmed via verifyTargetEntered
  const groupsListXml = xmlDoc(
    nodeXml(0, 'Groups', '[20,50][200,100]') +
      nodeXml(1, 'Faith Fellowship', '[20,240][860,340]', { click: true }),
  );
  let inGroup = false;
  const listOps = {
    ...burmeseOps,
    capture: async () => ({ xml: inGroup ? groupEnteredXml : groupsListXml, png: coloredFeedPng }),
    tap: async (_x: number, y: number) => {
      if (y >= 240 && y <= 340) inGroup = true;
    },
    ocr: async (_png: Buffer, b: RectBounds) => {
      if (!inGroup && b.y2 <= 260) return 'Groups';
      if (inGroup) return 'Faith Fellowship';
      return '';
    },
  } as unknown as ScreenOps;
  const listNav = await navigateInFbLite(listOps, {
    kind: 'group',
    groupId: '1116799701798635',
    groupName: 'Faith Fellowship',
  });
  assert.equal(listNav.via, 'in-app-list');
});

test('W8-9: FB Lite 524 (720x1280) action bar longClickable, non-overlapping timestampBounds, topBar y2=130 & age OCR fallback', async () => {
  const dump720 = [
    '  ACTIVITY com.facebook.lite/.MainActivity 9f8e7d6c pid=2772',
    '    mResumed=true mStopped=false',
    '    View Hierarchy:',
    '      DecorView@100[MainActivity]',
    '        android.widget.LinearLayout{101 V.E...... ........ 0,0-720,1280}',
    '          android.widget.FrameLayout{102 V.E...... ........ 0,36-720,1280}',
    '            X.0kY{103 V.E...... ........ 0,0-720,1172}',
    '              X.0kT{104 VFED..C.. ........ 0,0-72,68}',
    '              X.0kT{105 VFED..C.. ........ 641,0-714,68}',
    '              com.facebook.lite.ui.LiteSwipeRefreshLayout{106 V.ED..... ........ 0,70-720,1172}',
    '                X.0wX{107 VFED..... ........ 0,0-720,1102}',
    '                  X.0kT{108 VFED..C.. ........ 0,180-720,273}',
    '                    X.0kT{109 VFED..C.. ........ 11,11-80,80}',
    '                    X.0kT{110 VFED..C.. ........ 88,11-640,74}',
    '                      X.11x{111 VFED..C.. ........ 0,8-220,40}',
    '                      X.11x{112 V.ED..... ........ 0,40-96,64}',
    '                    X.0kT{113 VFED..C.. ........ 673,11-715,59}',
    '                  X.0kT{114 V.ED...L. ........ 0,955-240,1015}',
    '                  X.0kT{115 VFED..C.. ........ 240,955-480,1015}',
    '                  X.0kT{116 VFED..C.. ........ 480,955-720,1015}',
  ].join('\n');

  const root = parseDumpsysTop(dump720, 720, 1280);
  assert.ok(root);
  assert.equal(hasPageTopBar(root), true);
  assert.equal(isLoginOrLoggedOutXml(root), false);

  const cards = extractPostCards(root);
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.ok(card);
  assert.ok(card.actionBar, 'FB Lite 524 V.ED...L. already-liked bar must be detected');
  assert.ok(
    card.header.timestampBounds.x1 >= card.header.avatarBounds.x2 + 4,
    `timestampBounds.x1 (${card.header.timestampBounds.x1}) must not overlap avatarBounds.x2 (${card.header.avatarBounds.x2})`,
  );

  // relativePostAge fullwidth punctuation + narrow standalone lh/ih fallback
  assert.equal(relativePostAge('1 h ． 0'), 1);
  assert.equal(relativePostAge('Jun 24 ， 2025 ． 0')! >= 24, true);
  assert.equal(relativePostAge('lh · 0'), 1);
  assert.equal(relativePostAge('with'), null);
  assert.equal(relativePostAge('child'), null);
  assert.equal(relativePostAge('high'), null);

  // runFeedBumperFlow uses recognizeShortLine fallback when recognizeBounds returns empty on timestampBounds
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-w8-9-'));
  const store = await WorkspaceStore.open(path.join(dir, 'workspace.sqlite'));
  try {
    const inst = mkInst('Pie64_w8_9');
    store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_w8_9',
        displayName: 'Pie64_w8_9',
        adbPort: 5615,
        fbWidth: 720,
        fbHeight: 1280,
        online: true,
        fbLiteInstalled: true,
      },
    ]);
    store.bluestacks.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61591261366732',
      numericAccountId: '61591261366732',
      accountName: 'Mawi Lee',
    });
    const shortLineCalls: RectBounds[] = [];
    const png = mkPng((ctx) => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 900, 1600);
    });
    let swiped = false;
    const fakeDevices = {
      ensureReadyAndLoggedIn: async () => store.bluestacks.getInstance(inst.id) ?? inst,
      setMediaSoundEnabled: async () => {},
      screencap: async () => png,
      dumpXml: async () => (swiped ? xmlDoc('') : root),
      tap900: async () => {},
      swipe900: async () => {
        swiped = true;
      },
      keyevent: async () => {},
      openDeepLink: async () => {},
      detectAbnormalScreen: async () => null,
      copyLinkFromMoreMenu: async () =>
        'https://www.facebook.com/groups/1065694329782225/posts/1155820154102975/',
    } as unknown as BluestacksDeviceManager;
    const fakeOcr = {
      recognizeBounds: async (_p: Buffer, b: RectBounds) => {
        if (b.x1 >= 100 && b.y1 >= 190 && b.y2 <= 300) return 'Khin Test Page';
        return '';
      },
      recognizeShortLine: async (_p: Buffer, b: RectBounds) => {
        shortLineCalls.push(b);
        return '32m · 0';
      },
      close: () => {},
    };
    const runner = new BluestacksGroupBumperRunner(
      store.bluestacks,
      { applyResolvedTargetMetadata: () => {} },
      fakeDevices,
      fakeOcr,
    );
    await runner.run(
      inst.id,
      [grp('1065694329782225', 'Group 1')],
      [{ ...grp('61591945136584', 'Khin Test Page'), avatarUrl: null }],
      {
        ...BumperSettings.parse({}),
        searchMode: 'time_sort',
        maxPostAgeHours: 16,
        maxPostsPerGroupPage: 1,
        likeProbability: 0,
        commentProbability: 0,
      },
      new AbortController().signal,
      { status: () => {}, added: () => {} },
    );
    assert.ok(
      shortLineCalls.length >= 1,
      'recognizeShortLine fallback must be invoked when recognizeBounds returns empty',
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W8-10: enterAndVerifyGroup preserves group hero after auto-join & English 524 sort sheet selects New posts leaf row', async () => {
  const whitePng = mkPng();
  const groupHeroWithJoin = xmlDoc(
    nodeXml(0, 'Join group', '[18,620][882,684]', { click: true }) +
      nodeXml(1, 'Most relevant', '[23,1173][215,1213]') +
      nodeXml(2, '', '[833,1170][878,1215]', { click: true }),
  );
  const groupHeroJoined = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,1140][900,1230]">` +
      nodeXml(0, 'Most relevant', '[23,1173][215,1213]') +
      nodeXml(1, '', '[833,1170][878,1215]', { click: true }) +
      `</node>`,
  );
  const joinBluePng = mkPng((ctx) => {
    ctx.fillStyle = '#1877f2';
    ctx.fillRect(18, 620, 864, 64);
  });

  let joinedTapCount = 0;
  let backCalls = 0;
  const ctxMock = {
    repo: {
      saveInspectionResult: () => mkInst('Pie64_6'),
    },
    targetAvatarUpdater: { applyResolvedTargetMetadata: () => {} },
    devices: {},
    ocr: { recognizeBounds: async () => '', close: () => {} },
    postClaims: new Set<string>(),
    commentClaims: new Set<string>(),
  } as unknown as BluestacksBumperContext;

  const noQuestionOps = {
    serial: '127.0.0.1:5615',
    sw: 720,
    sh: 1280,
    guard: () => {},
    wait: async () => {},
    xml: async () => (joinedTapCount > 0 ? groupHeroJoined : groupHeroWithJoin),
    png: async () => (joinedTapCount > 0 ? whitePng : joinBluePng),
    capture: async () => ({
      xml: joinedTapCount > 0 ? groupHeroJoined : groupHeroWithJoin,
      png: joinedTapCount > 0 ? whitePng : joinBluePng,
    }),
    open: async () => {},
    tap: async (_x: number, y: number) => {
      if (y >= 620 && y <= 684) joinedTapCount++;
    },
    back: async () => {
      backCalls++;
    },
    swipe: async () => {},
    paste: async () => {},
    keyevent: async () => {},
    ocr: async () => '',
    abnormal: async () => null,
  } as unknown as ScreenOps;

  await enterAndVerifyGroup(
    ctxMock,
    noQuestionOps,
    mkInst('Pie64_6'),
    grp('1593510849152883', 'Group'),
    'time_sort',
    new AbortController().signal,
    () => {},
  );
  assert.equal(joinedTapCount, 1);
  assert.equal(
    backCalls,
    0,
    'must NOT call ops.back() after Join when still on group hero without modal',
  );

  // Case B: when Join opens membership question input, back() + re-open targetUrl is executed
  const questionModalXml = xmlDoc(
    nodeXml(0, 'Answer questions', '[40,220][860,300]', {
      cls: 'com.facebook.primitive.textinput.TextInputView',
      click: true,
    }),
  );
  let phase: 'hero' | 'questions' | 'reopened' = 'hero';
  let reopenedUrls: string[] = [];
  let qBackCalls = 0;
  const questionOps = {
    ...noQuestionOps,
    capture: async () => ({
      xml:
        phase === 'hero'
          ? groupHeroWithJoin
          : phase === 'questions'
            ? questionModalXml
            : groupHeroJoined,
      png: phase === 'hero' ? joinBluePng : whitePng,
    }),
    tap: async (_x: number, y: number) => {
      if (y >= 620 && y <= 684) phase = 'questions';
    },
    back: async () => {
      qBackCalls++;
    },
    open: async (url: string) => {
      reopenedUrls.push(url);
      if (reopenedUrls.length >= 2) phase = 'reopened';
    },
  } as unknown as ScreenOps;

  await enterAndVerifyGroup(
    ctxMock,
    questionOps,
    mkInst('Pie64_6'),
    grp('1072811415396195', 'Group Q'),
    'time_sort',
    new AbortController().signal,
    () => {},
  );
  assert.equal(qBackCalls, 1, 'must dismiss membership question overlay once');
  assert.equal(
    reopenedUrls.length,
    2,
    'must re-open target group URL after dismissing question modal',
  );

  // Case C: FB Lite 524 English sort sheet — extractGroupSortSheetRows prefers leaf sheet rows over RecyclerView feed nodes
  const fb524SheetXml = xmlDoc(
    `<node index="0" text="" resource-id="" class="androidx.recyclerview.widget.RecyclerView" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="true" bounds="[0,133][900,1510]">` +
      nodeXml(0, '', '[0,1350][900,1473]', { click: true }) +
      `</node>` +
      `<node index="1" text="" resource-id="" class="X.0kT" package="com.facebook.lite" content-desc="" clickable="true" long-clickable="false" focused="false" scrollable="false" bounds="[0,1124][900,1510]">` +
      nodeXml(0, '', '[0,1165][900,1300]', { click: true }) +
      nodeXml(1, '', '[0,1300][900,1405]', { click: true }) +
      nodeXml(2, '', '[0,1405][900,1510]', { click: true }) +
      `</node>`,
  );
  const extractedRows = extractGroupSortSheetRows(fb524SheetXml);
  assert.equal(extractedRows.length, 3);
  assert.equal(extractedRows[0]?.bounds.cy, 1458);
  assert.equal(extractedRows[1]?.bounds.cy, 1353);
  assert.equal(extractedRows[2]?.bounds.cy, 1233);

  const engSortBar = xmlDoc(
    `<node index="0" text="" resource-id="" class="android.view.ViewGroup" package="com.facebook.lite" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,1140][900,1230]">` +
      nodeXml(0, 'Most relevant', '[23,1173][360,1213]', { click: false }) +
      nodeXml(1, '', '[833,1170][878,1215]', { click: true }) +
      `</node>`,
  );
  assert.ok(
    findGroupSortButtonNode(engSortBar),
    'wide leftLabel x2=360 must match findGroupSortButtonNode',
  );
  let engPhase: 'init' | 'sheet' | 'after' = 'init';
  let tappedY: number[] = [];
  const engSortOps = {
    serial: '127.0.0.1:5615',
    sw: 720,
    sh: 1280,
    guard: () => {},
    wait: async () => {},
    xml: async () => (engPhase === 'sheet' ? fb524SheetXml : engSortBar),
    png: async () => whitePng,
    capture: async () => ({
      xml: engPhase === 'sheet' ? fb524SheetXml : engSortBar,
      png: whitePng,
    }),
    tap: async (x: number, y: number) => {
      tappedY.push(y);
      if (engPhase === 'init' && x >= 830) engPhase = 'sheet';
      else if (engPhase === 'sheet' && y >= 1405 && y <= 1510) engPhase = 'after';
    },
    back: async () => {},
    swipe: async () => {},
    ocr: async (_p: Buffer, b: RectBounds) => {
      if (engPhase === 'init') return 'Most relevant';
      if (engPhase === 'sheet') {
        if (b.y1 === 1405) return 'New posts Show recent posts first';
        if (b.y1 === 1300) return 'Recent activity Show posts with recent comments first';
        if (b.y1 === 1165) return 'Most relevant Show most relevant posts first';
      }
      return engPhase === 'after' ? 'New posts' : '';
    },
  } as unknown as ScreenOps;
  assert.equal(await switchGroupSortToNewest(engSortOps), true);
  assert.ok(
    tappedY.includes(1458),
    'must tap exact New posts row cy=1458 instead of background feed node',
  );

  // Case D: enterAndVerifyGroup rejects cleanly when deep-link bounces back to Home tab bar
  const bouncedHomeXml = xmlDoc(
    nodeXml(0, 'Home', '[0,100][180,170]', { click: true }) +
      nodeXml(1, 'Friends', '[180,100][360,170]', { click: true }) +
      nodeXml(2, 'Reels', '[360,100][540,170]', { click: true }) +
      nodeXml(3, 'Groups', '[540,100][720,170]', { click: true }) +
      nodeXml(4, 'Menu', '[720,100][900,170]', { click: true }),
  );
  const homeBounceOps = {
    ...noQuestionOps,
    capture: async () => ({ xml: bouncedHomeXml, png: whitePng }),
  } as unknown as ScreenOps;
  await assert.rejects(
    enterAndVerifyGroup(
      ctxMock,
      homeBounceOps,
      mkInst('Pie64_6'),
      grp('947494681288203', 'Dead Group'),
      'time_sort',
      new AbortController().signal,
      () => {},
    ),
    /947494681288203/,
  );
});

type DeviceRuntimeContextRepo = Parameters<typeof createDeviceRuntimeContext>[0];
