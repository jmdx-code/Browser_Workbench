import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { BluestacksService } from '../src/application/bluestacks-service.js';
import {
  createGoogleSheetsContext,
  loadSheetColumnIndexMap,
} from '../src/application/google-sheets/gs-context-and-library.js';
import { resetStuckRowsForLink } from '../src/application/google-sheets/gs-schedule-helpers.js';
import type {
  GoogleOAuthPort,
  GoogleSheetsRepositoryPort,
  SheetImageHostPort,
} from '../src/application/google-sheets-ports.js';
import type { GroupBumperService } from '../src/application/group-bumper-service.js';
import type { WorkspaceService } from '../src/application/workspace-service.js';
import type { CompatibleRepository } from '../src/domain/persistence.js';
import { BluestacksActiveRunner } from '../src/infrastructure/bluestacks-active-runner.js';
import type { SheetScheduleItemPortRecord } from '../src/application/google-sheets-ports.js';
import {
  BluestacksEvidenceRecorder,
  collectRecentBluestacksEvidenceForZip,
  sanitizeEvidenceText,
} from '../src/infrastructure/bluestacks-device/bs-evidence-recorder.js';
import {
  findMenuProfileCard,
  hasHomeFeedStoryStrip,
} from '../src/infrastructure/bluestacks-device/device-identity-and-inspect.js';
import {
  attachGalleryMedia,
  dismissMediaPermissionPrompts,
  extractGalleryGridTiles,
  type RunnerDevicePort,
} from '../src/infrastructure/bluestacks-device/runner-helpers.js';
import { BluestacksGroupPosterRunner } from '../src/infrastructure/bluestacks-poster-runner.js';
import {
  parseLiteXml,
  type OcrRecognizer,
  type RectBounds,
} from '../src/infrastructure/bluestacks-vision.js';
import { GoogleSheetsRestClient } from '../src/infrastructure/google-sheets-client.js';
import {
  DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
  isFacebookShareUrl,
  type BluestacksInstance,
} from '../src/shared/bluestacks.js';
import { CreateCombination } from '../src/shared/contracts.js';
import { sanitizeSheetCellValue, type GoogleSheetLink } from '../src/shared/google-sheets.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
import type { PosterMaterial } from '../src/shared/group-poster.js';

const HOME_TAB_BAR_NODES =
  '<node index="0" clickable="true" class="X.0hp" bounds="[0,97][150,169]"/>' +
  '<node index="1" clickable="true" class="X.0hp" bounds="[150,97][300,169]"/>' +
  '<node index="2" clickable="true" class="X.0hp" bounds="[300,97][450,169]"/>' +
  '<node index="3" clickable="true" class="X.0hp" bounds="[450,97][600,169]"/>' +
  '<node index="4" clickable="true" class="X.0hp" bounds="[600,97][750,169]"/>' +
  '<node index="5" clickable="true" class="X.0hp" bounds="[750,97][900,169]"/>';

const xmlDoc = (inner: string, pkg = 'com.facebook.lite') =>
  parseLiteXml(
    `<hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${pkg}" content-desc="" clickable="false" long-clickable="false" focused="false" scrollable="false" bounds="[0,0][900,1600]">${inner}</node></hierarchy>`,
    900,
    1600,
  );

function makePng(
  width = 900,
  height = 1600,
  draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void,
): Buffer {
  const c = createCanvas(width, height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  draw?.(ctx);
  return c.toBuffer('image/png');
}

const makeInstance = (overrides: Partial<BluestacksInstance> = {}): BluestacksInstance => ({
  id: '6f625a7b-4dc1-4c40-bb6f-4ca3b7cf28bc',
  instanceKey: 'Pie64_1',
  displayName: 'p023',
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
  managedIdentities: [{ name: 'Mawi Lee', identityType: 'personal', active: true }],
  avatarUrl: null,
  lastStatus: null,
  updatedAt: Date.now(),
  fbLiteVersion: '488.0.0.10.107',
  ...overrides,
});

const stubOcr = (fn: (bounds: RectBounds, png: Buffer) => string): OcrRecognizer => ({
  recognizeBounds: async (png, bounds) => fn(bounds, png),
  close: async () => {},
});

test('W8-A: EvidenceRecorder enforces rolling 48 cap, JPEG <=450x800, text sanitization, privacy lock, Zip bundling & path guard', async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'wb-w8a-'));
  try {
    assert.equal(
      sanitizeEvidenceText(
        'user=alice@example.com c_user=123456 xs=abc password=MySecret99 totp=JBSWY3DPEHPK3PXP Bearer ya29.abcdef1234567890 otp 482913 +66 81 234 5678',
      ),
      'user=[redacted-email] c_user=[redacted] xs=[redacted] password=[redacted] totp=[redacted] Bearer [redacted-token] otp [redacted-otp] [redacted-phone]',
    );

    let nowMs = 1_700_000_000_000;
    const recorder = new BluestacksEvidenceRecorder(tmpDir, undefined, () => ++nowMs);
    const png = makePng(900, 1600);
    const homeXml = xmlDoc(
      `<node index="0" text="btn" clickable="true" class="X.0hp" bounds="[10,10][80,80]"/>`,
    );

    // Privacy lock during sensitive stages or explicit flag
    for (const stage of ['login-submit', 'password-screen', '2fa-code', 'totp-entry']) {
      const blocked = await recorder.capture({
        instanceId: 'inst-1',
        instanceName: 'Pie64_1',
        stage,
        reason: 'should never persist',
        png,
        xml: homeXml,
      });
      assert.equal(blocked, null);
    }
    assert.equal(
      await recorder.capture({
        instanceId: 'inst-1',
        instanceName: 'Pie64_1',
        stage: 'poster-unconfirmed',
        reason: 'sensitive flag',
        png,
        xml: homeXml,
        sensitive: true,
      }),
      null,
    );
    assert.deepEqual(await readdir(recorder.dir).catch(() => []), []);

    // Rolling 48 cap + JPEG scaling <= 450x800 (spread across instances/stages to respect 10m cooldown)
    for (let i = 0; i < 50; i++) {
      const captured = await recorder.capture({
        instanceId: `6f625a7b-4dc1-4c40-bb6f-${i % 8}`,
        instanceName: `Pie_${i}`,
        fbLiteVersion: '488.0.0.10.107',
        stage: `poster-unconfirmed-${Math.floor(i / 8)}`,
        reason: `failure #${i} email alice@example.com 654321`,
        png,
        xml: homeXml,
        ocrSummary: 'token=EAA12345678901234567890',
      });
      assert.ok(captured);
    }

    const list = await recorder.list();
    assert.equal(list.total, 48);
    assert.equal(list.items.length, 48);
    const first = list.items[0];
    assert.ok(first);
    assert.doesNotMatch(first.reason, /alice@example\.com|654321/);
    const imgBuf = await recorder.readImage(first.fileName);
    assert.ok(imgBuf && imgBuf.length > 0);
    const loaded = await loadImage(imgBuf);
    assert.ok(loaded.width <= 450 && loaded.height <= 800);

    // Path traversal & invalid filename rejection
    await assert.rejects(() => recorder.readImage('../escape.jpg'), {
      code: 'INVALID_EVIDENCE_FILENAME',
    });
    await assert.rejects(() => recorder.readImage('sub/bad.jpg'), {
      code: 'INVALID_EVIDENCE_FILENAME',
    });

    // Zip bundling under 5-bs-evidence/ bounded by maxItems
    const zipEntries = await collectRecentBluestacksEvidenceForZip(tmpDir, 4, 800 * 1024);
    assert.equal(zipEntries.length, 8);
    assert.ok(zipEntries.every((e) => e.name.startsWith('5-bs-evidence/')));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('W8-B: isFacebookShareUrl rejects non-FB host clipboard leaks; 524 camera modal dismissed & 488 timeline readback extracts postUrl', async () => {
  // Host clipboard isolation
  assert.equal(isFacebookShareUrl('https://docs.google.com/spreadsheets/d/1CpXEEOO9/edit'), false);
  assert.equal(isFacebookShareUrl(''), false);
  assert.equal(isFacebookShareUrl('https://www.facebook.com/share/p/1AbCdEfG/'), true);
  assert.equal(
    isFacebookShareUrl('https://www.facebook.com/groups/947494681288203/posts/1001757165861954/'),
    true,
  );

  // 524 camera permission dialog sitting over TextInputView
  const taps: Array<[number, number]> = [];
  let modalDismissed = false;
  let pickedTile = false;
  const mockDevices: Pick<RunnerDevicePort, 'screencap' | 'dumpXml' | 'tap900'> = {
    screencap: async () => makePng(),
    dumpXml: async () => {
      if (!modalDismissed) {
        return xmlDoc(
          '<node index="0" class="X.0kT" clickable="true" bounds="[460,880][696,948]"/>' +
            '<node index="1" class="com.facebook.lite.TextInputView" clickable="true" bounds="[20,300][880,600]"/>',
        );
      }
      if (!pickedTile) {
        return xmlDoc(
          '<node index="0" resource-id="com.facebook.lite:id/gallery_item_image" class="GalleryImageView" clickable="false" bounds="[10,320][290,620]"/>' +
            '<node index="1" resource-id="com.facebook.lite:id/gallery_item_video_overlay" class="android.view.View" clickable="true" bounds="[305,320][590,620]"/>',
        );
      }
      return xmlDoc(
        '<node index="0" class="com.facebook.lite.TextInputView" clickable="true" bounds="[20,300][880,600]"/>',
      );
    },
    tap900: async (_serial, x, y) => {
      taps.push([x, y]);
      if (!modalDismissed && x >= 460 && y >= 880) modalDismissed = true;
      else if (modalDismissed && !pickedTile && y >= 320 && y <= 620) pickedTile = true;
    },
  };
  const ocr = stubOcr((b) => {
    if (!modalDismissed && b.y1 <= 150) return 'Allow Facebook Lite to access your camera?';
    if (!modalDismissed && b.x1 >= 450 && b.y1 >= 870) return 'Allow access';
    if (modalDismissed && !pickedTile && b.x1 >= 300) return '0:03';
    return '';
  });
  assert.equal(
    await dismissMediaPermissionPrompts(
      mockDevices,
      ocr,
      '127.0.0.1:5615',
      900,
      1600,
      AbortSignal.timeout(45000),
    ),
    true,
  );
  assert.equal(modalDismissed, true);

  modalDismissed = false;
  pickedTile = false;
  taps.length = 0;
  const attached = await attachGalleryMedia(
    mockDevices,
    ocr,
    '127.0.0.1:5615',
    900,
    1600,
    AbortSignal.timeout(45000),
    true,
    'video',
  );
  assert.equal(attached, true);
  assert.ok(
    taps.some(([x]) => x >= 300 && x <= 590),
    'Should select video tile on 524',
  );

  const gridTiles = extractGalleryGridTiles(
    xmlDoc(
      '<node index="0" class="GalleryImageView" clickable="false" bounds="[10,320][290,620]"/>',
    ),
  );
  assert.equal(gridTiles.length, 1);

  // 488 own-profile timeline readback + postUrl extraction
  const mat: PosterMaterial = {
    id: randomUUID(),
    caption: 'Grace timeline test #w8b488',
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
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  let stage: 'home' | 'composer' | 'submitted' | 'own_profile' = 'home';
  const postedLogs: Array<{ postId?: string; postUrl?: string }> = [];
  const dumpTimelineXml = async () => {
    if (stage === 'home') {
      return xmlDoc(
        HOME_TAB_BAR_NODES +
          '<node index="6" clickable="true" class="X.0hp" bounds="[80,180][820,250]"/>',
      );
    }
    if (stage === 'composer') {
      return xmlDoc(
        '<node index="0" class="com.facebook.lite.TextInputView" clickable="true" bounds="[30,300][860,650]"/>' +
          '<node index="1" text="发布" clickable="true" class="X.0hp" bounds="[720,55][880,120]"/>',
      );
    }
    if (stage === 'submitted') {
      return xmlDoc(HOME_TAB_BAR_NODES);
    }
    return xmlDoc(
      '<node index="0" clickable="false" bounds="[0,310][900,415]">' +
        '<node index="0" clickable="true" bounds="[18,320][88,390]"/>' +
        '<node index="1" clickable="false" bounds="[96,315][620,400]">' +
        '<node index="0" text="Mawi Lee" clickable="true" bounds="[96,315][320,355]"/>' +
        '<node index="1" text="刚刚" clickable="false" bounds="[96,360][220,395]"/>' +
        '</node>' +
        '<node index="2" content-desc="更多" clickable="true" bounds="[820,320][890,390]"/>' +
        '</node>' +
        '<node index="1" text="Grace timeline test #w8b488" clickable="false" bounds="[20,440][860,500]"/>' +
        '<node index="2" text="赞" clickable="true" bounds="[40,860][280,920]"/>' +
        '<node index="3" text="评论" clickable="true" bounds="[310,860][590,920]"/>' +
        '<node index="4" text="分享" clickable="true" bounds="[610,860][860,920]"/>',
    );
  };
  const fakeDevices = {
    ensureReadyAndLoggedIn: async () => makeInstance(),
    screencap: async () => makePng(),
    dumpXml: dumpTimelineXml,
    openDeepLink: async () => {},
    tap900: async (_s: string, x: number, y: number) => {
      if (stage === 'home' && y >= 170 && y <= 260) stage = 'composer';
      else if (stage === 'composer' && x >= 700 && y <= 130) stage = 'submitted';
    },
    swipe900: async () => {},
    keyevent: async () => {},
    pasteIntoFocused: async () => {},
    detectAbnormalScreen: async () => null,
    cleanupPushedMedia: async () => {},
    openOwnProfileTimeline: async () => {
      stage = 'own_profile';
      return {
        xml: await dumpTimelineXml(),
        png: makePng(),
      };
    },
    copyLinkFromMoreMenu: async () =>
      'https://www.facebook.com/61591261366732/posts/122131445703375378/',
  } as unknown as ConstructorParameters<typeof BluestacksGroupPosterRunner>[0];

  const posterOcr = stubOcr((b) => {
    if (stage === 'home' && b.y1 >= 170 && b.y2 <= 260) return '分享新鲜事';
    if (stage === 'composer' && b.y1 <= 130) return '发布';
    if (stage === 'own_profile') return 'Grace timeline test #w8b488 刚刚';
    return '';
  });
  const runner = new BluestacksGroupPosterRunner(fakeDevices, posterOcr, {
    recordPost: (log) => {
      postedLogs.push({ postId: log.postId, postUrl: log.postUrl });
      return true;
    },
  });
  const res = await runner.run(
    '6f625a7b-4dc1-4c40-bb6f-4ca3b7cf28bc',
    [mat],
    [],
    { postToTimeline: true, maxGroupsPerInstance: 1 },
    AbortSignal.timeout(45000),
    { status: () => {}, posted: () => {} },
  );
  assert.equal(res.posted, 1);
  assert.equal(postedLogs[0]?.postId, '122131445703375378');
  assert.equal(
    postedLogs[0]?.postUrl,
    'https://www.facebook.com/61591261366732/posts/122131445703375378/',
  );
});

test('W8-C: Home-feed story-strip guard, Text Story 33px Done + y=860 readback + safeBack, 488 group sort-to-newest video fallback, active combo schema & BatchLogin skip', async () => {
  // 1. hasHomeFeedStoryStrip & findMenuProfileCard guard against home feed bar
  const homeFeedXml = xmlDoc(
    '<node index="0" clickable="true" class="X.0hp" bounds="[9,179][889,256]"/>' +
      '<node index="1" clickable="true" class="X.0hp" bounds="[12,280][268,732]"/>' +
      '<node index="2" clickable="true" class="X.0hp" bounds="[275,281][528,731]"/>',
  );
  assert.equal(hasHomeFeedStoryStrip(homeFeedXml), true);
  assert.equal(findMenuProfileCard(homeFeedXml), undefined);

  const menuXml = xmlDoc(
    '<node index="0" clickable="true" class="X.0hp" bounds="[16,130][884,240]"/>' +
      '<node index="1" clickable="true" class="X.0hp" bounds="[16,280][435,390]"/>' +
      '<node index="2" clickable="true" class="X.0hp" bounds="[460,280][884,390]"/>',
  );
  assert.equal(hasHomeFeedStoryStrip(menuXml), false);
  assert.ok(findMenuProfileCard(menuXml));

  // 2. Active Text Story: picks Card 1 (x1<=80), clicks 33px-tall 完成 button, reads y=640..860, never calls back on home feed
  let screen: 'home' | 'story_picker' | 'text_editor' | 'story_preview' | 'published_home' = 'home';
  let backCalls = 0;
  let ocrReadStoryBand = false;
  const activeDevices = {
    ensureReadyAndLoggedIn: async () => makeInstance(),
    screencap: async () => makePng(),
    dumpXml: async () => {
      if (screen === 'home' || screen === 'published_home') {
        return xmlDoc(
          HOME_TAB_BAR_NODES +
            '<node index="6" clickable="true" class="X.0hp" bounds="[12,280][268,732]"/>' +
            '<node index="7" clickable="true" class="X.0hp" bounds="[275,281][528,731]"/>',
        );
      }
      if (screen === 'story_picker') {
        return xmlDoc(
          '<node index="0" clickable="true" class="X.0hp" bounds="[20,124][220,238]"/>',
        );
      }
      if (screen === 'text_editor') {
        return xmlDoc(
          '<node index="0" class="com.facebook.lite.TextInputView" clickable="true" bounds="[50,500][850,900]"/>' +
            '<node index="1" clickable="true" class="X.1Ek" bounds="[828,66][876,99]"/>',
        );
      }
      return xmlDoc(
        '<node index="0" text="分享到快拍" clickable="true" class="X.0hp" bounds="[550,1450][870,1540]"/>',
      );
    },
    openDeepLink: async () => {},
    tap900: async (_s: string, x: number, y: number) => {
      if (screen === 'home' && x <= 270 && y >= 280 && y <= 732) screen = 'story_picker';
      else if (screen === 'story_picker' && y <= 240) screen = 'text_editor';
      else if (screen === 'text_editor' && x >= 820 && y <= 105) screen = 'story_preview';
      else if (screen === 'story_preview' && y >= 1400) screen = 'published_home';
    },
    swipe900: async () => {},
    keyevent: async (_s: string, code: number) => {
      if (code === 4) backCalls++;
    },
    pasteIntoFocused: async () => {},
    detectAbnormalScreen: async () => null,
    cleanupPushedMedia: async () => {},
  } as unknown as ConstructorParameters<typeof BluestacksActiveRunner>[0];

  const activeOcr = stubOcr((b) => {
    if (screen === 'home') return b.x1 <= 80 ? '创建快拍' : '你的快拍';
    if (screen === 'story_picker') return 'Aa 文字';
    if (screen === 'text_editor' && b.x1 >= 580 && b.y1 <= 200) return '完成';
    if (screen === 'published_home' && b.y2 >= 800) {
      ocrReadStoryBand = true;
      return '你的快拍';
    }
    return '';
  });
  const activeRunner = new BluestacksActiveRunner(activeDevices, activeOcr);
  const storyOutcome = await activeRunner.run(
    '6f625a7b-4dc1-4c40-bb6f-4ca3b7cf28bc',
    [{ type: 'story', caption: 'Grace morning text story' }],
    AbortSignal.timeout(45000),
    { status: () => {}, action: () => {} },
  );
  assert.equal(storyOutcome.published, 1);
  assert.equal(storyOutcome.skippedSteps, 0);
  assert.equal(ocrReadStoryBand, true);
  assert.equal(backCalls, 0);

  // 3. 488 group MP4 video post triggers switchGroupSortToNewest + refresh fallback on 最相关 feed
  const tmpMediaDir = await mkdtemp(path.join(tmpdir(), 'wb-w8c-vid-'));
  try {
    const fakeVid = path.join(tmpMediaDir, 'test.mp4');
    await writeFile(fakeVid, Buffer.from('0000001866747970', 'hex'));
    const vidMat: PosterMaterial = {
      id: randomUUID(),
      caption: 'Evening video #w8c_488',
      mediaSource: fakeVid,
      mediaKind: 'video',
      background: 'plain',
      aiLabel: 'default',
      localFilePath: fakeVid,
      hasThumbnail: false,
      cacheStatus: 'ready',
      cacheError: null,
      selected: true,
      sortOrder: 0,
      usedCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    let gStage:
      'group' | 'composer' | 'gallery' | 'submitted_relevant' | 'sort_sheet' | 'newest_feed' =
      'group';
    let vidAttached = false;
    let sortSwitched = false;
    const vidDevices = {
      ensureReadyAndLoggedIn: async () => makeInstance(),
      screencap: async () =>
        gStage === 'sort_sheet'
          ? makePng(900, 1600, (c) => {
              c.fillStyle = '#0f172a';
              c.fillRect(0, 0, 900, 900);
            })
          : makePng(),
      pushMediaToGallery: async () => '/sdcard/DCIM/Camera/test.mp4',
      cleanupPushedMedia: async () => {},
      openDeepLink: async () => {},
      detectAbnormalScreen: async () => null,
      pasteIntoFocused: async () => {},
      swipe900: async () => {},
      keyevent: async () => {},
      tap900: async (_s: string, x: number, y: number) => {
        if (gStage === 'group' && y >= 660 && y <= 820) gStage = 'composer';
        else if (gStage === 'composer' && !vidAttached && y >= 420 && y <= 1400) gStage = 'gallery';
        else if (gStage === 'gallery') {
          vidAttached = true;
          gStage = 'composer';
        } else if (gStage === 'composer' && vidAttached && x >= 700 && y <= 130)
          gStage = 'submitted_relevant';
        else if (gStage === 'submitted_relevant' && x >= 800 && y >= 740 && y <= 820)
          gStage = 'sort_sheet';
        else if (gStage === 'sort_sheet' && y >= 1100) {
          sortSwitched = true;
          gStage = 'newest_feed';
        }
      },
      dumpXml: async () => {
        if (gStage === 'group') {
          return xmlDoc(
            '<node index="0" text="写点什么..." clickable="true" bounds="[80,740][840,800]"/>',
          );
        }
        if (gStage === 'gallery') {
          return xmlDoc(
            '<node index="0" resource-id="com.facebook.lite:id/gallery_item_video_overlay" clickable="true" bounds="[20,300][280,600]"/>',
          );
        }
        if (gStage === 'composer') {
          return xmlDoc(
            '<node index="0" class="com.facebook.lite.TextInputView" clickable="true" bounds="[30,220][860,400]"/>' +
              '<node index="1" text="照片/视频" clickable="true" bounds="[20,760][880,840]"/>' +
              '<node index="2" text="发布" clickable="true" bounds="[720,55][880,120]"/>',
          );
        }
        if (gStage === 'sort_sheet') {
          return xmlDoc(
            '<node index="0" text="最新帖子" clickable="true" bounds="[10,1200][880,1300]"/>',
          );
        }
        if (gStage === 'newest_feed') {
          return xmlDoc(
            '<node index="0" text="Evening video #w8c_488" clickable="false" bounds="[20,860][860,920]"/>' +
              '<node index="1" text="刚刚" clickable="false" bounds="[90,820][220,855]"/>' +
              '<node index="2" text="赞" clickable="true" bounds="[10,1160][295,1220]"/>' +
              '<node index="3" text="评论" clickable="true" bounds="[300,1160][595,1220]"/>' +
              '<node index="4" text="分享" clickable="true" bounds="[600,1160][890,1220]"/>',
          );
        }
        return xmlDoc(
          '<node index="0" clickable="false" bounds="[0,740][900,810]">' +
            '<node index="0" text="最相关" clickable="false" bounds="[16,755][220,795]"/>' +
            '<node index="1" content-desc="排序" clickable="true" bounds="[840,750][885,795]"/>' +
            '</node>' +
            '<node index="1" text="赞" clickable="true" bounds="[10,1160][295,1220]"/>' +
            '<node index="2" text="评论" clickable="true" bounds="[300,1160][595,1220]"/>' +
            '<node index="3" text="分享" clickable="true" bounds="[600,1160][890,1220]"/>',
        );
      },
    } as unknown as ConstructorParameters<typeof BluestacksGroupPosterRunner>[0];

    const vidOcr = stubOcr((b) => {
      if (gStage === 'group') return '写点什么...';
      if (gStage === 'gallery') return '0:03';
      if (gStage === 'composer') return b.y1 <= 130 ? '发布' : '照片/视频';
      if (gStage === 'sort_sheet') return '最新帖子';
      if (gStage === 'newest_feed') return 'Evening video #w8c_488 刚刚';
      return '';
    });
    const vidRunner = new BluestacksGroupPosterRunner(vidDevices, vidOcr);
    const vidOut = await vidRunner.run(
      '6f625a7b-4dc1-4c40-bb6f-4ca3b7cf28bc',
      [vidMat],
      [
        {
          id: '947494681288203',
          name: 'Test Group',
          avatarUrl: null,
          folderId: null,
          sortOrder: 0,
          totalBumpedCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      { postToTimeline: false, maxGroupsPerInstance: 1 },
      AbortSignal.timeout(60000),
      { status: () => {}, posted: () => {} },
    );
    assert.equal(vidOut.posted, 1);
    assert.equal(vidAttached, true);
    assert.equal(sortSwitched, true);
  } finally {
    await rm(tmpMediaDir, { recursive: true, force: true });
  }

  // 4. Schema validates add_suggested + resource-table post step cleanly
  const validCombo = CreateCombination.parse({
    value: {
      name: 'W8C Combo',
      note: '',
      steps: [
        {
          id: randomUUID(),
          type: 'friends',
          friendAction: 'add_suggested',
          durationMinutes: 2,
          acceptMode: 'count',
          maxAccepts: 5,
          maxLikes: 0,
          minLikeCount: 0,
        },
        {
          id: randomUUID(),
          type: 'post',
          destination: 'post',
          resourceMode: 'table',
          resourceDirectory: '',
          allowRepeat: true,
          forbidSameAccountRepeat: true,
          archivePublished: false,
          count: 1,
        },
      ],
      randomOrder: false,
      loop: { mode: 'finite', rounds: 1 },
    },
  });
  assert.equal(validCombo.value.steps.length, 2);

  // 5. Batch Login ifAlreadyLoggedIn: 'skip' preserves already-logged-in session
  const inst = makeInstance();
  let loginCalled = false;
  const defaultBumper = BumperSettings.parse({});
  const svc = new BluestacksService(
    {
      savedSettings: () => ({
        installDir: null,
        confPath: null,
        bumperSettings: defaultBumper,
        pageBumperSettings: defaultBumper,
        riskLimitSettings: DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      }),
      savePaths: () => ({
        installDir: null,
        confPath: null,
        bumperSettings: defaultBumper,
        pageBumperSettings: defaultBumper,
        riskLimitSettings: DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      }),
      saveBumperSettings: () => defaultBumper,
      savePageBumperSettings: () => defaultBumper,
      saveRiskLimitSettings: () => DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      recordDailyActiveAction: () => {},
      folders: () => [],
      createFolder: () => {
        throw new Error('unused');
      },
      renameFolder: () => {
        throw new Error('unused');
      },
      deleteFolder: () => {},
      reorderFolders: () => {},
      listInstances: () => [inst],
      getInstance: (id: string) => (id === inst.id ? inst : null),
      saveLastStatus: () => {},
      renameInstance: () => inst,
      reorderInstances: () => {},
      deleteInstances: () => 0,
      targets: () => [],
      todayCounts: () => ({}),
      total: () => 0,
    },
    {
      getOnlineKeys: () => new Set([inst.id]),
      discoverInstances: async () => ({
        instances: [inst],
        config: {
          installDir: null,
          confPath: null,
          detectedInstallDir: null,
          detectedConfPath: null,
          adbReady: true,
          playerReady: true,
          apkPath: null,
        },
      }),
      launchInstance: async () => inst,
      closeInstance: async () => {},
      loginAccountDetailed: async () => {
        loginCalled = true;
        return { instance: inst, skippedAlreadyLoggedIn: false };
      },
      inspectAccount: async () => inst,
    },
    {
      run: async () => {},
    },
  );
  const st = await svc.startBatchLogin({
    items: [{ instanceId: inst.id, account: 'skip@example.com', password: 'secret' }],
    ifAlreadyLoggedIn: 'skip',
    autoLaunch: false,
    autoInstallApk: false,
  });
  let doneState = st;
  for (let i = 0; i < 40 && doneState.batchLogin?.running; i++) {
    await new Promise((r) => setTimeout(r, 25));
    doneState = await svc.state(false);
  }
  assert.equal(doneState.batchLogin?.skipped, 1);
  assert.equal(loginCalled, false);
});

test('W8-D: GoogleSheetsRestClient readColumnValues stays bound under loadSheetColumnIndexMap, anti-scientific-notation & reset-stuck', async () => {
  // Real GoogleSheetsRestClient tested with detached lookup via loadSheetColumnIndexMap
  const oauth = {
    getValidAccessToken: async () => 'fake-access-token',
    status: async () => ({
      hasCredentials: true,
      clientIdHint: 'c',
      authorized: true,
      authorizedEmail: 'u@example.com',
      scopes: [],
    }),
    shutdown: async () => {},
  } as unknown as GoogleOAuthPort;
  const client = new GoogleSheetsRestClient(
    oauth,
    async () =>
      new Response(
        JSON.stringify({
          values: [['资源编号'], ['20261129-ROW1'], ['20261129-ROW2']],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  );

  const linkId = randomUUID();
  const schedLink: GoogleSheetLink = {
    id: linkId,
    kind: 'post_schedule',
    title: '排贴-E2E',
    spreadsheetId: 'sheet-id-1',
    spreadsheetTitle: 'Verify',
    sheetId: 1,
    sheetName: '排贴-E2E',
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-id-1/edit#gid=1',
    sortOrder: 0,
    enabled: true,
    scheduleConfig: {
      enabled: false,
      pollIntervalMinutes: 2,
      targetRecordLinkId: null,
      autoWakeBumper: true,
      executionCarrier: 'auto',
      bluestacksFolderIds: [],
      bluestacksInstanceIds: [],
      closeBluestacksOnFinish: true,
    },
    runtime: {
      lastSyncedAt: null,
      lastSyncSummary: '',
      lastError: null,
      pollingMode: 'idle',
      consecutiveIdlePolls: 0,
      nextPollAt: null,
      activeJobText: '',
      activeRunningCount: 0,
      totalRowCount: 0,
      lastMetricsRunAt: null,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const schedItem: SheetScheduleItemPortRecord = {
    linkId,
    resourceCode: '20261129-STUCK',
    pageId: '61594530994165',
    scheduledAt: Date.now(),
    caption: 'stuck',
    mediaSource: '',
    aiLabel: 'default',
    postTimeline: false,
    groupsSpec: '947494681288203',
    thumbnailUrl: null,
    status: 'running',
    timelinePosted: false,
    postedGroupIds: [],
    targetGroupCount: 1,
    postedGroupCount: 0,
    attemptCount: 0,
    nextRetryAt: null,
    lastError: null,
    errorMessage: null,
    updatedAt: Date.now(),
  };
  const batchUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
  let itemStatus = 'running';
  const ctx = createGoogleSheetsContext(
    {
      getLink: async () => schedLink,
      listLinks: async () => [schedLink],
      appendLog: async () => {},
      updateLinkRuntime: async () => {},
      getScheduleItem: async () => ({ ...schedItem }),
      listScheduleItems: async () => [{ ...schedItem }],
      upsertScheduleItem: async (item: SheetScheduleItemPortRecord) => {
        itemStatus = item.status;
      },
      getImageHostConfig: async () => ({
        preferredHost: 'gyazo',
        gyazoAccessToken: '',
        gyazoAccessTokens: [],
        defaultMachineName: '电脑1号',
      }),
    } as unknown as CompatibleRepository<GoogleSheetsRepositoryPort>,
    {
      workspace: {
        snapshot: async () => ({ profiles: [], groups: [], combinations: [], records: [] }),
      } as unknown as WorkspaceService,
      groupBumper: {
        state: async () => ({ groups: [], pages: [] }),
      } as unknown as GroupBumperService,
      oauth,
      sheetsApi: {
        ...client,
        readSheetValues: async () => ({
          formattedRows: [
            ['发帖专页', '发帖日期', '发帖时间', '发帖文案', '发帖素材', '资源编号', '发布状态'],
            [
              '61594530994165',
              '2026-11-29',
              '00:01',
              'Stuck',
              '',
              '20261129-STUCK',
              '发布中(电脑1号#9999)…',
            ],
          ],
          formulaRows: [
            ['发帖专页', '发帖日期', '发帖时间', '发帖文案', '发帖素材', '资源编号', '发布状态'],
            [
              '61594530994165',
              '2026-11-29',
              '00:01',
              'Stuck',
              '',
              '20261129-STUCK',
              '发布中(电脑1号#9999)…',
            ],
          ],
        }),
        batchUpdateCells: async (_sid, _sn, ups) => {
          batchUpdates.push(...ups);
        },
      },
      imageHost: {} as unknown as SheetImageHostPort,
    },
    async () => {},
  );

  // Detached call via loadSheetColumnIndexMap must NOT throw TypeError on readValuesRange
  const colMap = await loadSheetColumnIndexMap(ctx, schedLink, 0);
  assert.ok(colMap);
  assert.equal(colMap.get('20261129-ROW1'), 2);
  assert.equal(colMap.get('20261129-ROW2'), 3);

  // Anti-scientific-notation cell protection
  assert.equal(sanitizeSheetCellValue('947494681288203'), "'947494681288203");
  assert.equal(sanitizeSheetCellValue('61594530994165'), "'61594530994165");

  // Reset stuck row restores pending
  const rst = await resetStuckRowsForLink(ctx, linkId);
  assert.equal(rst.resetCount, 1);
  assert.deepEqual(rst.rowNumbers, [2]);
  assert.equal(itemStatus, 'pending');
  assert.equal(batchUpdates[0]?.value, '待发布');
});
