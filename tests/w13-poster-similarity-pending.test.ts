import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import {
  comparePostMediaSimilarity,
  computePostTextSimilarity,
  extractMediaVisualVariants,
  makeCanonicalRect,
  resolveSharePostUrl,
} from '../src/infrastructure/bluestacks-vision.js';
import {
  readDomCreatedPostFallback,
  scanPendingApprovalPostUrls,
} from '../src/infrastructure/group-poster-runner/poster-support.js';
import { runDirectPosterForSheet } from '../src/application/bluestacks/bs-scheduled-and-sheets.js';
import { createBluestacksServiceContext } from '../src/application/bluestacks/bs-types.js';
import type { BluestacksInstance } from '../src/shared/bluestacks.js';
import type { PosterMaterial } from '../src/shared/group-poster.js';

test('resolveSharePostUrl handles 302 /pending_posts/, multi-hop redirects, and unresolved /share/ links without fake hashes', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // 1. Direct /pending_posts/ URL
  const directPending = await resolveSharePostUrl(
    'https://www.facebook.com/groups/778899/pending_posts/123456789012/?app=fbl',
    '778899',
    'group',
  );
  assert.equal(directPending.postId, 'pending-123456789012');
  assert.equal(
    directPending.postUrl,
    'https://www.facebook.com/groups/778899/pending_posts/123456789012/',
  );
  assert.equal(directPending.pendingApproval, true);

  // 2. 302 redirect from /share/1abc/ -> /groups/<gid>/pending_posts/<pid>/
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://www.facebook.com/share/1pending/') {
      return new Response(null, {
        status: 302,
        headers: { location: '/groups/991122/pending_posts/5566778899/' },
      });
    }
    if (url === 'https://www.facebook.com/share/1twohop/') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://m.facebook.com/share/p/2hopTarget/' },
      });
    }
    if (url === 'https://m.facebook.com/share/p/2hopTarget/') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.facebook.com/groups/334455/posts/8877665544/' },
      });
    }
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  const redirectedPending = await resolveSharePostUrl(
    'https://www.facebook.com/share/1pending/',
    '991122',
    'group',
  );
  assert.equal(redirectedPending.postId, 'pending-5566778899');
  assert.equal(
    redirectedPending.postUrl,
    'https://www.facebook.com/groups/991122/pending_posts/5566778899/',
  );
  assert.equal(redirectedPending.pendingApproval, true);

  // 3. 2-hop redirect to regular group post
  const twoHop = await resolveSharePostUrl(
    'https://www.facebook.com/share/1twohop/',
    '334455',
    'group',
  );
  assert.equal(twoHop.postId, '8877665544');
  assert.equal(twoHop.postUrl, 'https://www.facebook.com/groups/334455/posts/8877665544/');

  // 4. Unresolved /share/1xxx/ MUST return empty postId/postUrl (never fabricated SHA256 digits)
  const unresolved = await resolveSharePostUrl(
    'https://www.facebook.com/share/1unresolvedToken/',
    '334455',
    'group',
  );
  assert.deepEqual(unresolved, { postId: '', postUrl: '', pendingApproval: false });
});

test('extractMediaVisualVariants + comparePostMediaSimilarity matches cropped image and rejects distinct image', async () => {
  const buildRefPng = () => {
    const c = createCanvas(320, 240);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#0f3d75';
    ctx.fillRect(0, 0, 320, 120);
    ctx.fillStyle = '#f4b400';
    ctx.fillRect(0, 120, 320, 120);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(90, 60, 140, 120);
    return Buffer.from(c.toBuffer('image/png'));
  };
  const buildScreenWithSubCrop = (variant: 'match' | 'different') => {
    const screen = createCanvas(900, 1600);
    const ctx = screen.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 900, 1600);
    if (variant === 'match') {
      ctx.fillStyle = '#0f3d75';
      ctx.fillRect(40, 320, 820, 240);
      ctx.fillStyle = '#f4b400';
      ctx.fillRect(40, 560, 820, 240);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(250, 440, 400, 240);
    } else {
      ctx.fillStyle = '#d93025';
      ctx.fillRect(40, 320, 410, 480);
      ctx.fillStyle = '#188038';
      ctx.fillRect(450, 320, 410, 480);
    }
    return Buffer.from(screen.toBuffer('image/png'));
  };

  assert.equal(await extractMediaVisualVariants(Buffer.from('not-an-image')), null);

  const refVariants = await extractMediaVisualVariants(buildRefPng());
  assert.ok(refVariants && refVariants.length >= 3);

  const targetBounds = makeCanonicalRect(40, 320, 860, 800);
  const sameSim = await comparePostMediaSimilarity(
    refVariants,
    buildScreenWithSubCrop('match'),
    targetBounds,
  );
  const diffSim = await comparePostMediaSimilarity(
    refVariants,
    buildScreenWithSubCrop('different'),
    targetBounds,
  );
  assert.ok(sameSim >= 0.85, `expected cropped match >= 0.85, got ${sameSim}`);
  assert.ok(diffSim < 0.72, `expected distinct image < 0.72, got ${diffSim}`);
  assert.ok(sameSim > diffSim + 0.15);
});

test('computePostTextSimilarity scores exact, OCR-noisy, and unrelated captions accurately', () => {
  const caption = '今天新品到货，欢迎大家私信咨询价格与尺码！';
  const exactInCard = computePostTextSimilarity(
    caption,
    'Grace Shop · 刚刚\n今天新品到货，欢迎大家私信咨询价格与尺码！\n赞 评论 分享',
  );
  assert.ok(exactInCard >= 0.9, `expected >= 0.9 for exact substring, got ${exactInCard}`);

  const ocrNoisy = computePostTextSimilarity(
    'Yangon Wholesale Jewelry New Arrival Today',
    'Yangon Wholcsale Jewelry New ArrivaI Today',
  );
  assert.ok(ocrNoisy >= 0.62, `expected >= 0.62 for OCR-noisy match, got ${ocrNoisy}`);

  const unrelated = computePostTextSimilarity(
    caption,
    'Completely different group post about weather forecast tomorrow',
  );
  assert.ok(unrelated < 0.25, `expected < 0.25 for unrelated text, got ${unrelated}`);
});

test('Chrome poster-support detects /pending_posts/ URLs and text/media fallback candidates', async () => {
  const anchors = await scanPendingApprovalPostUrls(
    {
      evaluate: async () => [
        {
          postId: 'pending-998877',
          postUrl: 'https://www.facebook.com/groups/555666/pending_posts/998877/',
          authorMatched: true,
          text: 'Pending test caption here',
        },
      ],
    } as never,
    { effectiveGroupId: '555666', accountId: '100088' },
  );
  assert.equal(anchors[0]?.postId, 'pending-998877');
  assert.equal(anchors[0]?.postUrl, 'https://www.facebook.com/groups/555666/pending_posts/998877/');

  const domByCaption = await readDomCreatedPostFallback(
    {
      evaluate: async () => ({
        candidates: [
          {
            postId: 'pending-445566',
            postUrl: 'https://www.facebook.com/groups/555666/pending_posts/445566/',
            pendingApproval: true,
            authorMatched: true,
            timeTexts: ['20m'],
            text: 'Fresh spring collection arrival in stock now',
            hasImage: true,
            hasVideo: false,
          },
        ],
        transcoding: false,
      }),
    } as never,
    {
      accountId: '100088',
      effectiveGroupId: '555666',
      isPageTimeline: false,
      preSubmitPostIds: new Set(),
      expectedCaption: 'Fresh spring collection arrival in stock now',
      mediaKind: 'image',
    },
  );
  assert.equal(domByCaption.postId, 'pending-445566');
  assert.equal(
    domByCaption.postUrl,
    'https://www.facebook.com/groups/555666/pending_posts/445566/',
  );
  assert.equal(domByCaption.pendingApproval, true);
});

test('runDirectPosterForSheet blocks abnormal accountState and propagates partial/uncertain failures', async () => {
  const instBase: BluestacksInstance = {
    id: 'bs-pie-1',
    instanceKey: 'Pie64_13',
    displayName: 'Pie64_13',
    alias: null,
    folderId: null,
    sortOrder: 0,
    adbPort: 5565,
    serial: '127.0.0.1:5565',
    online: true,
    fbLiteInstalled: true,
    accountState: 'verification',
    accountId: '1000112233',
    numericAccountId: '1000112233',
    accountName: 'Test Account',
    avatarUrl: null,
    identityType: 'personal',
    fbWidth: 900,
    fbHeight: 1600,
    lastStatus: '异常拦截：账号触发自拍验证 (Selfie Checkpoint)',
    updatedAt: Date.now(),
  };
  let posterCalled = false;
  const material: PosterMaterial = {
    id: 'mat-1',
    caption: 'Test material caption',
    mediaSource: '',
    mediaKind: 'none',
    background: 'plain',
    aiLabel: 'default',
    localFilePath: null,
    cacheStatus: 'ready',
    cacheError: null,
    selected: true,
    usedCount: 0,
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const mkCtx = (inst: BluestacksInstance) =>
    createBluestacksServiceContext(
      {
        savedSettings: () => ({
          installDir: null,
          confPath: null,
          bumperSettings: { maxPostsPerPage: 2, dailyMaxLikesPerAccount: 10 } as never,
        }),
        getInstance: () => inst,
        listInstances: () => [inst],
        targets: () => [],
        saveLastStatus: () => {},
        dailyInstanceUsage: () => ({ date: '2026-12-02', perInstance: {} }),
      } as never,
      {
        getOnlineKeys: () => new Set(['Pie64_13']),
        discoverInstances: async () => ({
          instances: [inst],
          config: { installDir: '', confPath: '', adbPath: '' } as never,
        }),
        launchInstance: async () => inst,
        closeInstance: async () => {},
        inspectAccount: async () => inst,
        syncCurrentIdentityIfNeeded: async () => inst,
      },
      { run: async () => {} },
      undefined,
      {
        posterRunner: {
          run: async (_id, _mats, _groups, _opts, _sig, cbs) => {
            posterCalled = true;
            await cbs.onPostLog?.(
              {
                id: 'log-1',
                profileId: inst.id,
                accountId: inst.accountId,
                accountName: inst.accountName,
                accountAvatar: null,
                identityType: 'personal',
                groupId: 'g1',
                groupName: 'Group 1',
                groupAvatar: null,
                materialId: material.id,
                captionPreview: material.caption,
                postId: '11223344',
                postUrl: 'https://www.facebook.com/groups/g1/posts/11223344/',
                postedAt: Date.now(),
              },
              false,
            );
            await cbs.onTargetFailed?.({
              groupId: 'g2',
              groupName: 'Group 2',
              isTimeline: false,
              material,
              reason: 'UNKNOWN: 主动回查时间线/小组最新贴文未匹配到本次内容，请人工核对',
            });
            return {
              posted: 1,
              skipped: 1,
              notes: ['Group 2: UNKNOWN: 主动回查时间线/小组最新贴文未匹配到本次内容，请人工核对'],
            };
          },
        },
      },
    );

  // 1. Blocked when accountState !== 'logged-in'
  const mkTarget = (id: string, name: string) => ({
    id,
    name,
    folderId: null,
    avatarUrl: null,
    sortOrder: 0,
    totalBumpedCount: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  const blockedRes = await runDirectPosterForSheet(mkCtx(instBase), {
    instanceId: instBase.id,
    material,
    targets: [mkTarget('g1', 'Group 1')],
  });
  assert.equal(posterCalled, false);
  assert.equal(blockedRes.postedCount, 0);
  assert.match(blockedRes.error ?? '', /Selfie Checkpoint/);

  // 2. Partial failure + uncertain target propagated even when postedCount > 0
  const loggedInInst: BluestacksInstance = {
    ...instBase,
    accountState: 'logged-in',
    lastStatus: '在线',
  };
  const partialRes = await runDirectPosterForSheet(mkCtx(loggedInInst), {
    instanceId: loggedInInst.id,
    material,
    targets: [mkTarget('g1', 'Group 1'), mkTarget('g2', 'Group 2')],
  });
  assert.equal(partialRes.postedCount, 1);
  assert.equal(partialRes.failureRecorded, true);
  assert.match(partialRes.error ?? '', /UNKNOWN:/);
  assert.equal(partialRes.uncertainTargets?.length, 1);
  assert.equal(partialRes.uncertainTargets?.[0]?.groupId, 'g2');
});
