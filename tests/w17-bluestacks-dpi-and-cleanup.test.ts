import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  extractPostCards,
  extractActionBars,
  findGroupSortButtonNode,
  detectHomeTabBar,
  type LiteXmlNode,
  type OcrRecognizer,
  makeCanonicalRect,
} from '../src/infrastructure/bluestacks-vision.js';
import {
  findMenuProfileCard,
  isPlaceholderAccountString,
  sanitizeMenuCardName,
} from '../src/infrastructure/bluestacks-device/device-identity-and-inspect.js';
import {
  isProfileMenuSubtitlePlaceholder,
  relativePostAge,
  sanitizeBsMenuAccountName,
} from '../src/shared/bluestacks.js';
import { runFeedBumperFlow } from '../src/infrastructure/bluestacks-bumper-runner/feed-bumper-runner.js';
import { BumperSettings, type BumperLog } from '../src/shared/group-bumper.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';

function node(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  opts: Partial<LiteXmlNode> = {},
): LiteXmlNode {
  return {
    index: 0,
    text: '',
    resourceId: '',
    className: 'X.0hp',
    packageName: 'com.facebook.lite',
    contentDesc: '',
    clickable: false,
    longClickable: false,
    focused: false,
    scrollable: false,
    bounds: makeCanonicalRect(x1, y1, x2, y2),
    children: [],
    ...opts,
  };
}

test('W17: 320 DPI 900x1600 post card (104x104 avatar) & action bar (300x80) detected, activity rows excluded', () => {
  // Exact geometry from diag_20261221/5-bs-evidence/2026-12-20T23-58-54-616Z
  const activityRow1 = node(0, 131, 900, 270, {
    clickable: true,
    children: [node(56, 160, 136, 240, { clickable: true })],
  });
  const sharedInnerHeader = node(32, 1227, 868, 1350, {
    clickable: true,
    children: [
      node(48, 1243, 136, 1331, { clickable: true }),
      node(164, 1243, 858, 1334, { clickable: true }),
    ],
  });
  const realHeader320 = node(0, 566, 900, 702, {
    clickable: true,
    children: [
      node(16, 582, 120, 686, { clickable: true }), // 104x104 avatar!
      node(132, 582, 828, 673, {
        clickable: true,
        children: [
          node(134, 594, 394, 639, { clickable: true }), // author name
          node(134, 639, 210, 673, { clickable: true }), // "AI 内容" short box
        ],
      }),
      node(828, 582, 890, 654, { clickable: true }), // more "..."
    ],
  });
  const bar320 = [
    node(0, 1140, 300, 1220, { clickable: true, longClickable: true }),
    node(300, 1140, 600, 1220, { clickable: true }),
    node(600, 1140, 900, 1220, { clickable: true }),
  ];
  const root = node(0, 0, 900, 1600, {
    children: [
      node(0, 120, 900, 1580, {
        className: 'androidx.recyclerview.widget.RecyclerView',
        scrollable: true,
        children: [activityRow1, realHeader320, ...bar320, sharedInnerHeader],
      }),
    ],
  });

  const cards = extractPostCards(root);
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.ok(card);
  assert.equal(card.header.avatarBounds.w, 104);
  assert.equal(card.header.avatarBounds.h, 104);
  assert.ok(card.actionBar, 'Action bar should attach to 320 DPI post card');
  assert.ok(
    card.header.timestampBounds.x2 >= 400,
    `timestampBounds.x2 (${card.header.timestampBounds.x2}) must widen past short "AI 内容" node`,
  );
});

test('W17: 320 DPI 720x1280 scaled geometry (130x130 avatar, 170px header, 100px actionBar, 175px menu card, 75px sort btn)', () => {
  const headerScaled = node(0, 200, 900, 370, {
    clickable: true,
    children: [
      node(20, 220, 150, 350, { clickable: true }), // 130x130
      node(166, 220, 740, 340, {
        clickable: true,
        children: [
          node(168, 232, 460, 286, { clickable: true }),
          node(168, 290, 260, 332, { clickable: true }),
        ],
      }),
      node(770, 220, 888, 330, { clickable: true }), // 118x110
    ],
  });
  const barScaled = [
    node(0, 900, 300, 1000, { clickable: true, longClickable: true }), // 100px height
    node(300, 900, 600, 1000, { clickable: true }),
    node(600, 900, 900, 1000, { clickable: true }),
  ];
  const feedRoot = node(0, 0, 900, 1600, {
    children: [
      node(0, 120, 900, 1580, {
        className: 'androidx.recyclerview.widget.RecyclerView',
        scrollable: true,
        children: [headerScaled, ...barScaled],
      }),
    ],
  });
  const cards = extractPostCards(feedRoot);
  assert.equal(cards.length, 1);
  assert.equal(extractActionBars(feedRoot).length, 1);

  const menuRoot = node(0, 0, 900, 1600, {
    children: [node(0, 130, 900, 305, { clickable: true })], // 175px menu profile card
  });
  assert.ok(findMenuProfileCard(menuRoot));

  const sortRoot = node(0, 0, 900, 1600, {
    children: [
      node(24, 420, 220, 480, { clickable: false }),
      node(730, 412, 890, 487, { clickable: true }), // 160x75 sort button
    ],
  });
  assert.ok(findGroupSortButtonNode(sortRoot));

  const tabRoot = node(0, 0, 900, 1600, {
    children: [
      node(0, 150, 180, 275, { clickable: true }),
      node(180, 150, 360, 275, { clickable: true }),
      node(360, 150, 540, 275, { clickable: true }),
      node(540, 150, 720, 275, { clickable: true }),
      node(720, 150, 900, 275, { clickable: true }),
    ],
  });
  assert.equal(detectHomeTabBar(tabRoot)?.identityHint, 'personal');
});

test('W17: Traditional Chinese profile subtitle detection, avatar-edge OCR noise cleanup & SQLite legacy cleanup', async () => {
  assert.equal(isProfileMenuSubtitlePlaceholder('查看你的個人檔案'), true);
  assert.equal(isProfileMenuSubtitlePlaceholder('查看你的個人檔案,…'), true);
  assert.equal(isProfileMenuSubtitlePlaceholder('檢視你的個人檔案'), true);
  assert.equal(isProfileMenuSubtitlePlaceholder('查看你的主页'), true);
  assert.equal(isProfileMenuSubtitlePlaceholder('View your profile'), true);
  assert.equal(isProfileMenuSubtitlePlaceholder('Abner Joan'), false);

  assert.equal(isPlaceholderAccountString('查看你的個人檔案', 'Pie64_1', '127.0.0.1:6435'), true);
  assert.equal(sanitizeMenuCardName('查看你的個人檔案'), '');
  assert.equal(sanitizeBsMenuAccountName('\\ Alle Austen'), 'Alle Austen');
  assert.equal(sanitizeBsMenuAccountName('、 Nway Hsu'), 'Nway Hsu');
  assert.equal(sanitizeBsMenuAccountName('《 Lisa Katrine'), 'Lisa Katrine');
  assert.equal(sanitizeBsMenuAccountName('Luksamu Luksamu 下'), 'Luksamu Luksamu');
  assert.equal(sanitizeBsMenuAccountName('Abner Joan · 查看你的個人檔案'), 'Abner Joan');
  // WinRT OCR misreads "小时" as "小的" on real 320 DPI screenshots
  assert.equal(relativePostAge('2 小 的'), 2);
  assert.equal(relativePostAge('AI 内 容 ． 9 小 的 ·'), 9);
  assert.equal(relativePostAge('2个的'), null);

  const dir = await mkdtemp(path.join(tmpdir(), 'bw-w17-tc-'));
  const dbPath = path.join(dir, 'workspace.sqlite');
  let store = await WorkspaceStore.open(dbPath);
  try {
    const repo = store.bluestacks;
    repo.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_10',
        displayName: 'TestTC',
        adbPort: 5655,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ]);
    const inst = repo.listInstances(['Pie64_10'])[0];
    assert.ok(inst);
    repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountName: '查看你的個人檔案',
    });
    // Re-open store to verify initBluestacksSchema clears legacy poisoned account_name
    await store.close();
    store = await WorkspaceStore.open(dbPath);
    const cleaned = store.bluestacks.getInstance(inst.id);
    assert.equal(cleaned?.accountName, '');
  } finally {
    try {
      store.close();
    } catch {}
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('W17: runFeedBumperFlow detects 320 DPI post card and executes like (bumped >= 1)', async () => {
  const xmlTree = node(0, 0, 900, 1600, {
    children: [
      node(0, 120, 900, 1580, {
        className: 'androidx.recyclerview.widget.RecyclerView',
        scrollable: true,
        children: [
          node(0, 200, 900, 336, {
            clickable: true,
            children: [
              node(16, 216, 120, 320, { clickable: true }), // 104x104
              node(132, 216, 828, 307, {
                clickable: true,
                children: [
                  node(134, 228, 394, 273, { clickable: true }),
                  node(134, 273, 210, 307, { clickable: true }),
                ],
              }),
              node(828, 216, 890, 288, { clickable: true }),
            ],
          }),
          node(0, 1140, 300, 1220, { clickable: true, longClickable: true }),
          node(300, 1140, 600, 1220, { clickable: true }),
          node(600, 1140, 900, 1220, { clickable: true }),
        ],
      }),
    ],
  });
  let likeTapped = 0;
  let bumpedCount = 0;
  const { createCanvas } = await import('@napi-rs/canvas');
  const makeSolidPng = (color: string) => {
    const c = createCanvas(900, 1600);
    const g = c.getContext('2d');
    g.fillStyle = color;
    g.fillRect(0, 0, 900, 1600);
    return Buffer.from(c.toBuffer('image/png'));
  };
  const unlikedPng = makeSolidPng('#ffffff');
  const likedPng = (() => {
    const c = createCanvas(900, 1600);
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 900, 1600);
    g.fillStyle = '#1877f2';
    g.fillRect(80, 1160, 80, 40);
    return Buffer.from(c.toBuffer('image/png'));
  })();
  const ocr: OcrRecognizer = {
    recognizeBounds: async (_png, b) => {
      if (b.y1 >= 260 && b.y1 <= 285) return 'AI 内容 · 17小时';
      if (b.y1 >= 210 && b.y1 <= 240) return 'Target Page';
      return '';
    },
    close: () => {},
  };
  const fakeInst = {
    id: '00000000-0000-4000-8000-000000000001',
    instanceKey: 'Pie64_79',
    displayName: 'Violette',
    alias: null,
    folderId: null,
    sortOrder: 0,
    adbPort: 6345,
    serial: '127.0.0.1:6345',
    fbWidth: 900,
    fbHeight: 1600,
    online: true,
    fbLiteInstalled: true,
    accountState: 'logged-in' as const,
    accountId: '12345678',
    accountName: 'Violette',
    avatarUrl: null,
    lastStatus: null,
    updatedAt: Date.now(),
    identityType: 'personal' as const,
  };
  const fakeDevices = {
    ensureReadyAndLoggedIn: async () => fakeInst,
    dumpXml: async () => xmlTree,
    screencap: async () => (likeTapped > 0 ? likedPng : unlikedPng),
    openDeepLink: async () => {},
    tap900: async (_s: string, x: number, y: number) => {
      if (x >= 0 && x <= 300 && y >= 1140 && y <= 1220) likeTapped++;
    },
    swipe900: async () => {},
    keyevent: async () => {},
    copyLinkFromMoreMenu: async () =>
      'https://www.facebook.com/groups/565171497948522/posts/123456789012345/',
  };
  const bumperCfg = BumperSettings.parse({
    searchMode: 'page_group_feed',
    maxPostAgeHours: 24,
    maxPostsPerGroupPage: 1,
    maxPostsPerPage: 1,
    maxConcurrentProfiles: 1,
    maxLikesPerPost: 40,
    likeProbability: 100,
    commentProbability: 0,
    shareToStoryProbability: 0,
    consumeCommentOnUse: false,
    enableSound: false,
    useLongPressReaction: false,
    reactionTypes: ['like'],
    closeBrowserOnFinish: false,
  });
  await runFeedBumperFlow(
    {
      repo: {
        savedSettings: () => ({
          bumperSettings: bumperCfg,
        }),
        eligibility: () => ({ today: bumpedCount, postCount: 0, duplicate: false, allowed: true }),
        pickComment: () => null,
        recordBump: (log: BumperLog) => {
          if (log.liked) bumpedCount++;
          return true;
        },
        saveInspectionResult: () => fakeInst,
      } as never,
      targetAvatarUpdater: { applyResolvedTargetMetadata: () => {} },
      devices: fakeDevices as never,
      ocr,
      postClaims: new Set(),
      commentClaims: new Set(),
    },
    fakeInst.id,
    [
      {
        id: '565171497948522',
        name: 'Test Group',
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    [
      {
        id: '61593477509964',
        name: 'Target Page',
        avatarUrl: null,
        folderId: null,
        sortOrder: 0,
        totalBumpedCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    bumperCfg,
    new AbortController().signal,
    { status: () => {}, added: () => {} },
    'group',
  );
  assert.equal(likeTapped, 1, 'Should tap like on 320 DPI post card');
  assert.equal(bumpedCount, 1, 'Should record bump for 320 DPI post card');
});
