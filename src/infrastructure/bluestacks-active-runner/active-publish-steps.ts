import { existsSync } from 'node:fs';
import { skipStep, type ActivePublishStepContext } from '../bluestacks-active-runner.js';
import {
  extractGalleryGridTiles,
  filterClickableNodes,
  navigateInFbLite,
  type ScreenOps,
} from '../bluestacks-device-manager.js';
import {
  POST_CONFIRM_TOAST_RE,
  POST_ERROR_OCR_RE,
  STORY_READBACK_RE,
  STORY_SHARE_CTA_RE,
} from '../bluestacks-device/story-share-helper.js';
import {
  detectHomeTabBar,
  extractActionBars,
  findTextInputNode,
  flattenLiteNodes,
  getRegionSignature,
  isGalleryCameraTile,
  isSolidBlueButton,
  makeCanonicalRect,
  signatureSimilarity,
  type RectBounds,
} from '../bluestacks-vision.js';

export const STORY_UPLOADING_RE =
  /addingstory|正在添加|正在发布|正在發佈|正在上传|正在上傳|正在处理|posting|uploading/i;
export const STORY_CREATE_RE = /(?:创建|建立|create|addto)(?:快拍|限時動態|story)/i;
export const STORY_TEXT_MODE_RE = /(?:aa\s*)?(?:文字|文本|text|စာ|văn\s*bản|ข้อความ)/i;
export const STORY_TEXT_EXCLUDE_RE =
  /音乐|音樂|music|相机|相機|camera|选择|選擇|select|图库|相册|gallery/i;
export const VIDEO_FILE_RE = /\.(?:mp4|mov|m4v|webm|mkv|avi)$/i;

export const pasteWithSignatureCheck = async (
  ops: ScreenOps,
  initialPng: Buffer,
  x: number,
  y: number,
  bounds: RectBounds | null,
  text: string,
): Promise<boolean> => {
  const beforeSig = bounds ? await getRegionSignature(initialPng, bounds).catch(() => null) : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    await ops.paste(x, y, text);
    await ops.wait(900);
    const afterSig =
      beforeSig && bounds
        ? await getRegionSignature(await ops.png(), bounds).catch(() => null)
        : null;
    if (!beforeSig || !afterSig || signatureSimilarity(beforeSig, afterSig) < 0.992) {
      return true;
    }
  }
  return false;
};

export interface VerifyPublishOutcomeOpts {
  timeoutMs: number;
  abortLabel: string;
  errReason: string;
  unconfirmedReason: string;
  timeoutReason: string;
  homeWaitMs: number;
  homeRect: ReturnType<typeof makeCanonicalRect>;
  checkHome: (homeText: string, homeXml: Awaited<ReturnType<ScreenOps['xml']>>) => boolean;
  allowHomeUploadingPoll?: boolean;
  onHomeUnconfirmed?: () => Promise<boolean>;
}

async function abortOnAbnormalScreen(
  ops: ScreenOps,
  xml: Awaited<ReturnType<ScreenOps['xml']>>,
  png: Buffer,
  abortLabel: string,
): Promise<void> {
  const detail =
    typeof ops.abnormalDetail === 'function'
      ? await ops.abnormalDetail(xml, png)
      : await ops
          .abnormal(xml, png)
          .then((state) => (state ? { state, reason: '', ocrText: '', png } : null));
  if (!detail) return;
  const fallbackMsg = `账号异常 (${detail.state})，已中止${abortLabel}`;
  if (typeof ops.reportAbnormalAndThrow === 'function') {
    await ops.reportAbnormalAndThrow(detail.state, detail.reason || fallbackMsg, {
      xml,
      png: detail.png ?? png,
      ...(detail.ocrText ? { ocrText: detail.ocrText } : {}),
      stage: 'active-abnormal',
    });
  }
  await ops.captureFailureEvidence?.('active-abnormal', detail.reason || fallbackMsg, {
    xml,
    png: detail.png ?? png,
  });
  throw new Error(fallbackMsg);
}
export async function verifyPublishOutcome(
  ops: ScreenOps,
  opts: VerifyPublishOutcomeOpts,
): Promise<{ ok: boolean; reason?: string }> {
  for (const deadline = Date.now() + opts.timeoutMs; Date.now() < deadline;) {
    await ops.wait(1200);
    const { xml: afterXml, png: afterPng } = await ops.capture();
    await abortOnAbnormalScreen(ops, afterXml, afterPng, opts.abortLabel);
    const bodyText = (await ops.ocr(afterPng, makeCanonicalRect(0, 120, 900, 1480))).replace(
      /\s+/g,
      '',
    );
    if (POST_ERROR_OCR_RE.test(bodyText)) {
      await ops.captureFailureEvidence?.('active-publish-err', opts.errReason, {
        xml: afterXml,
        png: afterPng,
        ocrText: bodyText,
      });
      return { ok: false, reason: opts.errReason };
    }
    if (POST_CONFIRM_TOAST_RE.test(bodyText)) return { ok: true };
    if (detectHomeTabBar(afterXml)) {
      await ops.wait(opts.homeWaitMs);
      const { xml: homeXml, png: homePng } = await ops.capture();
      await abortOnAbnormalScreen(ops, homeXml, homePng, `${opts.abortLabel}核验`);
      const homeText = (await ops.ocr(homePng, opts.homeRect)).replace(/\s+/g, '');
      if (POST_ERROR_OCR_RE.test(homeText)) {
        await ops.captureFailureEvidence?.('active-publish-err', opts.errReason, {
          xml: homeXml,
          png: homePng,
          ocrText: homeText,
        });
        return { ok: false, reason: opts.errReason };
      }
      if (
        opts.allowHomeUploadingPoll &&
        STORY_UPLOADING_RE.test(homeText) &&
        Date.now() + 2500 < deadline
      ) {
        await ops.wait(1800);
        continue;
      }
      if (POST_CONFIRM_TOAST_RE.test(homeText) || opts.checkHome(homeText, homeXml)) {
        return { ok: true };
      }
      if (opts.onHomeUnconfirmed && (await opts.onHomeUnconfirmed())) return { ok: true };
      await ops.captureFailureEvidence?.('active-unconfirmed', opts.unconfirmedReason, {
        xml: homeXml,
        png: homePng,
        ocrText: homeText,
      });
      return { ok: false, reason: opts.unconfirmedReason };
    }
  }
  await ops.captureFailureEvidence?.('active-timeout', opts.timeoutReason);
  return { ok: false, reason: opts.timeoutReason };
}

export async function runPostOrStoryStep(
  ctx: ActivePublishStepContext,
): Promise<{ published: number; skipped: boolean; attempted: boolean; note?: string }> {
  const { ops, spec, signal, devices, onStatus, onAction } = ctx;
  const caption = spec.caption?.trim() ?? '',
    mediaPath = spec.mediaPath?.trim() ?? '',
    hasMedia = Boolean(mediaPath && existsSync(mediaPath)),
    isVideo = hasMedia && VIDEO_FILE_RE.test(mediaPath);
  if (!caption && !hasMedia) {
    return {
      published: 0,
      attempted: false,
      ...skipStep(onStatus, '跳过发布步骤：未提供有效文案或本地媒体文件'),
    };
  }
  const pushedRemote: string[] = [],
    safeBack = async () => {
      if (detectHomeTabBar(await ops.xml()) === null) await ops.back(0);
    };
  let published = false;
  try {
    if (hasMedia) {
      onStatus('正在推送媒体文件到模拟器相册…');
      pushedRemote.push(await devices.pushMediaToGallery(ops.serial, mediaPath, signal));
    }
    onStatus(spec.type === 'story' ? '正在打开发布快拍入口…' : '正在打开时间线发帖编辑页…');
    await navigateInFbLite(ops, 'home', {
      fallbackUrl: 'https://www.facebook.com/',
      waitMs: 2200,
    });
    if (spec.type === 'story') {
      const pickCard1 = async (xml: Awaited<ReturnType<ScreenOps['xml']>>, png: Buffer) => {
        const cands = filterClickableNodes(
          xml,
          (n) =>
            n.bounds.x1 <= 80 &&
            n.bounds.w >= 140 &&
            n.bounds.w <= 340 &&
            n.bounds.y1 >= 180 &&
            n.bounds.y2 <= 880 &&
            n.bounds.h >= 200,
          (a, b) => a.bounds.x1 - b.bounds.x1,
        );
        return (await ops.findOcr(png, cands, STORY_CREATE_RE))?.node ?? cands[0] ?? null;
      };
      let { xml: homeXml, png: homePng } = await ops.capture();
      let storyCard = await pickCard1(homeXml, homePng);
      let enteredStory = false;
      for (let attempt = 0; attempt < 3 && storyCard; attempt++) {
        const tapX = storyCard.bounds.cx;
        const tapY =
          attempt === 0
            ? storyCard.bounds.cy
            : attempt === 1
              ? Math.min(
                  storyCard.bounds.y2 - 40,
                  storyCard.bounds.y1 + Math.round(storyCard.bounds.h * 0.68),
                )
              : storyCard.bounds.y1 + Math.round(storyCard.bounds.h * 0.55);
        await ops.tap(tapX, tapY, attempt === 2 ? 2600 : 2400);
        await ops.dismissMediaPermissions?.();
        const afterXml = await ops.xml();
        if (afterXml && detectHomeTabBar(afterXml) === null) {
          enteredStory = true;
          break;
        }
        if (attempt === 1) {
          ({ xml: homeXml, png: homePng } = await ops.capture());
          storyCard = await pickCard1(homeXml, homePng);
        }
      }
      if (!enteredStory) {
        await ops.captureFailureEvidence?.(
          'active-story-entry',
          storyCard ? '点击创建快拍卡片后仍停留在首页' : '未找到首页创建快拍入口',
          { xml: homeXml, png: homePng },
        );
        return {
          published: 0,
          skipped: true,
          attempted: false,
          note: storyCard ? '未能进入快拍创建页，已安全退出' : '未找到首页创建快拍入口，已安全退出',
        };
      }
      if (pushedRemote.length > 0) {
        onStatus('正在选择快拍媒体…');
        let gridTiles: ReturnType<typeof extractGalleryGridTiles> = [];
        let pickerPng: Buffer | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await ops.wait(900);
          const { xml: pXml, png: pPng } = await ops.capture();
          pickerPng = pPng;
          const strictGrid = extractGalleryGridTiles(pXml).filter((t) => t.bounds.y1 >= 310);
          gridTiles =
            strictGrid.length > 0
              ? strictGrid
              : flattenLiteNodes(pXml)
                  .filter(
                    (n) =>
                      n.bounds.y1 >= 310 &&
                      n.bounds.y2 <= 1540 &&
                      n.bounds.w >= 160 &&
                      n.bounds.w <= 460 &&
                      n.bounds.h >= 180 &&
                      n.bounds.h <= 720,
                  )
                  .sort(
                    (a, b) =>
                      Math.round(a.bounds.y1 / 120) - Math.round(b.bounds.y1 / 120) ||
                      a.bounds.x1 - b.bounds.x1,
                  );
          if (gridTiles.length > 0) break;
        }
        let pickedTile: (typeof gridTiles)[number] | null = null;
        if (pickerPng) {
          for (let i = 0; i < Math.min(8, gridTiles.length); i++) {
            const tile = gridTiles[i];
            if (!tile) continue;
            const tTxt = (await ops.ocr(pickerPng, tile.bounds).catch(() => '')).replace(
              /\s+/g,
              '',
            );
            const nTxt = `${tile.text} ${tile.contentDesc}`.replace(/\s+/g, '');
            if (/相机|相機|camera|拍照|录像|錄影/i.test(tTxt + nTxt)) continue;
            if (i === 0 && (await isGalleryCameraTile(pickerPng, tile.bounds))) continue;
            if (isVideo && /\d+:\d{2}/.test(tTxt + nTxt)) {
              pickedTile = tile;
              break;
            }
            pickedTile ??= tile;
            if (!isVideo) break;
          }
        }
        if (!pickedTile) {
          await ops.captureFailureEvidence?.('active-story-gallery', '未在快拍相册找到媒体格');
          return (
            await safeBack(),
            {
              published: 0,
              skipped: true,
              attempted: false,
              note: '未在快拍相册找到可用图片/视频，已安全退出',
            }
          );
        }
        await ops.tap(pickedTile.bounds.cx, pickedTile.bounds.cy, 2200);
        await ops.dismissMediaPermissions?.();
      } else if (caption) {
        onStatus('正在进入纯文字快拍编辑页…');
        const { xml: entryXml, png: entryPng } = await ops.capture();
        const modeCands = filterClickableNodes(
          entryXml,
          (n) =>
            n.bounds.y1 >= 90 &&
            n.bounds.y2 <= 460 &&
            n.bounds.w >= 90 &&
            n.bounds.w <= 380 &&
            n.bounds.h >= 56 &&
            n.bounds.h <= 340,
          (a, b) => a.bounds.x1 - b.bounds.x1 || a.bounds.y1 - b.bounds.y1,
        );
        let textMode: (typeof modeCands)[number] | null = null;
        for (const mc of modeCands) {
          const label = (
            `${mc.text}${mc.contentDesc}` || (await ops.ocr(entryPng, mc.bounds).catch(() => ''))
          ).replace(/\s+/g, '');
          if (STORY_TEXT_EXCLUDE_RE.test(label)) continue;
          if (STORY_TEXT_MODE_RE.test(label)) {
            textMode = mc;
            break;
          }
        }
        textMode ??=
          modeCands.find((n) => n.bounds.x1 <= 80 && n.bounds.w >= 180 && n.bounds.h >= 90) ?? null;
        if (!textMode) {
          await ops.captureFailureEvidence?.('active-story-text-entry', '未找到文字快拍入口', {
            xml: entryXml,
            png: entryPng,
          });
          return (
            await safeBack(),
            {
              published: 0,
              skipped: true,
              attempted: false,
              note: '未找到文字快拍入口，已安全退出',
            }
          );
        }
        await ops.tap(textMode.bounds.cx, textMode.bounds.cy, 1900);
        const { xml: textXml, png: textPng } = await ops.capture();
        const textInput = findTextInputNode(textXml);
        await pasteWithSignatureCheck(
          ops,
          textPng,
          textInput?.bounds.cx ?? 450,
          textInput?.bounds.cy ?? 720,
          textInput?.bounds ?? null,
          caption,
        );
        const { xml: doneXml, png: donePng } = await ops.capture();
        const doneCands = filterClickableNodes(
          doneXml,
          (n) => n.bounds.y1 <= 200 && n.bounds.x1 >= 580 && n.bounds.h >= 24 && n.bounds.h <= 125,
        );
        const doneBtn = await ops.findOcr(
          donePng,
          doneCands,
          /^(?:完成|确定|done|ok|finished|ပြီးပြီ|xong|เสร็จสิ้น)$/i,
        );
        if (doneBtn) await ops.tap(doneBtn.node.bounds.cx, doneBtn.node.bounds.cy, 1500);
      }
      const { xml: storyXml, png: storyPng } = await ops.capture(),
        shareCands = filterClickableNodes(
          storyXml,
          (n) =>
            (n.bounds.y1 >= 1200 && n.bounds.w >= 120 && n.bounds.h >= 38) ||
            (n.bounds.y1 <= 180 && n.bounds.x1 >= 520 && n.bounds.h >= 34 && n.bounds.h <= 125),
          (a, b) => b.bounds.y1 - a.bounds.y1 || b.bounds.x2 - a.bounds.x2,
        );
      let shareBtn =
        shareCands.find((n) =>
          STORY_SHARE_CTA_RE.test(`${n.text}${n.contentDesc}`.replace(/\s+/g, '')),
        ) ??
        (await ops.findOcr(storyPng, shareCands, STORY_SHARE_CTA_RE))?.node ??
        null;
      if (!shareBtn) {
        for (const cand of shareCands) {
          if (cand.bounds.y1 >= 1280 && (await isSolidBlueButton(storyPng, cand.bounds))) {
            shareBtn = cand;
            break;
          }
        }
      }
      if (shareBtn) {
        onStatus('正在发布快拍…');
        await ops.tap(shareBtn.bounds.cx, shareBtn.bounds.cy);
        const check = await verifyPublishOutcome(ops, {
          timeoutMs: isVideo ? 45_000 : 32_000,
          abortLabel: '快拍发布',
          errReason: '快拍发布受限或失败',
          unconfirmedReason:
            'UNKNOWN: UNCONFIRMED 快拍提交后未观察到明确发布成功提示或快拍栏回读证据',
          timeoutReason: 'UNKNOWN: UNCONFIRMED 未能确认快拍发布完成，已安全退出',
          homeWaitMs: 1800,
          homeRect: makeCanonicalRect(0, 140, 900, 860),
          allowHomeUploadingPoll: true,
          checkHome: (t) => STORY_READBACK_RE.test(t),
        });
        if (check.ok) {
          return (
            (published = true),
            onAction(),
            { published: 1, skipped: false, attempted: true }
          );
        }
        return (
          await safeBack(),
          {
            published: 0,
            skipped: true,
            attempted: true,
            note: check.reason ?? 'UNKNOWN: UNCONFIRMED 快拍未确认',
          }
        );
      }
      await ops.captureFailureEvidence?.('active-story-no-share', '未找到快拍分享按钮', {
        xml: storyXml,
        png: storyPng,
      });
      return (
        await safeBack(),
        { published: 0, skipped: true, attempted: true, note: '未找到快拍分享按钮，已安全退出' }
      );
    }
    const { xml: homeXml, png: homePng } = await ops.capture();
    let openedComposer = findTextInputNode(homeXml) !== null;
    if (!openedComposer) {
      const cands = filterClickableNodes(
        homeXml,
        (n) =>
          n.bounds.y1 >= 110 &&
          n.bounds.y2 <= 620 &&
          n.bounds.w >= 260 &&
          n.bounds.h >= 38 &&
          n.bounds.h <= 135,
      );
      const hit =
        cands.find((n) =>
          /分享新鲜事|分享新鮮事|写点什么|寫點什麼|说点什么|說點什麼|what'?sonyourmind|createpost|တစ်ခုခုရေး|bạnđangnghĩgì/i.test(
            `${n.text} ${n.contentDesc}`.replace(/\s+/g, ''),
          ),
        ) ??
        (
          await ops.findOcr(
            homePng,
            cands,
            /分享新鲜事|分享新鮮事|写点什么|寫點什麼|说点什么|說點什麼|what'?sonyourmind|createpost|发布帖子|發佈貼文|တစ်ခုခုရေး|bạnđangnghĩgì/i,
          )
        )?.node ??
        null;
      for (const [x, y] of [
        ...(hit ? [[hit.bounds.cx, hit.bounds.cy] as [number, number]] : []),
        [420, 218] as [number, number],
        [420, 272] as [number, number],
      ]) {
        await ops.tap(x, y, 1800);
        if (await ops.waitForComposerReady(14000)) {
          openedComposer = true;
          break;
        }
        if (detectHomeTabBar(await ops.xml()) === null) break;
      }
    }
    let { xml: compXml, png: compPng } = await ops.capture();
    const inputNode = findTextInputNode(compXml);
    if (!openedComposer || !inputNode) {
      return (
        await safeBack(),
        {
          published: 0,
          skipped: true,
          attempted: false,
          note: '未能打开时间线发帖编辑框，已安全退出',
        }
      );
    }
    if (caption) {
      onStatus('正在输入帖子文案…');
      const captionVerified = await pasteWithSignatureCheck(
        ops,
        compPng,
        inputNode.bounds.cx,
        inputNode.bounds.cy,
        inputNode.bounds,
        caption,
      );
      if (!captionVerified && !hasMedia) {
        await ops.dismissDiscard().catch(() => null);
        return {
          published: 0,
          skipped: true,
          attempted: false,
          note: '未能确认帖子文案已粘贴进输入框，已取消防发空帖',
        };
      }
    }
    if (pushedRemote.length > 0) {
      onStatus('正在选择相册媒体…');
      const MEDIA_RE =
        /照片|视频|相片|影片|图库|相册|photo|video|gallery|media|image|ဓာတ်ပုံ|ဗီဒီယို|ảnh/i;
      const findMediaNode = async () => {
        ({ xml: compXml, png: compPng } = await ops.capture());
        const rows = filterClickableNodes(
          compXml,
          (n) =>
            n.bounds.y1 >= 420 &&
            n.bounds.y2 <= 1560 &&
            n.bounds.w >= 40 &&
            n.bounds.h >= 36 &&
            n.bounds.h <= 130,
          (a, b) => b.bounds.w - a.bounds.w || a.bounds.y1 - b.bounds.y1,
        );
        return (
          rows.find((n) =>
            MEDIA_RE.test(`${n.text} ${n.contentDesc} ${n.resourceId}`.replace(/\s+/g, '')),
          ) ??
          (await ops.findOcr(compPng, rows, MEDIA_RE))?.node ??
          null
        );
      };
      const mediaNode = (await findMediaNode()) ?? (await ops.back(700), await findMediaNode());
      const attached = mediaNode
        ? (await ops.tap(mediaNode.bounds.cx, mediaNode.bounds.cy, 2400),
          await ops.attachMedia(true, isVideo ? 'video' : 'image'))
        : false;
      if (!attached) {
        return (
          await ops.dismissDiscard(),
          {
            published: 0,
            skipped: true,
            attempted: false,
            note: '未能从模拟器相册附加图片/视频，已取消发布',
          }
        );
      }
    }
    ({ xml: compXml, png: compPng } = await ops.capture());
    const postBtnCands = filterClickableNodes(
      compXml,
      (n) =>
        (n.bounds.x2 >= 800 &&
          n.bounds.x1 >= 440 &&
          n.bounds.y1 <= 155 &&
          n.bounds.h >= 34 &&
          n.bounds.h <= 115) ||
        (n.bounds.w >= 450 && n.bounds.y1 >= 880 && n.bounds.y2 <= 1585 && n.bounds.h >= 40),
      (a, b) => b.bounds.y1 - a.bounds.y1,
    );
    for (const pb of postBtnCands) {
      const pt = await ops.ocr(compPng, pb.bounds);
      if (
        /发布|發佈|post|တင်|đăng|โพสต์/i.test(pt) ||
        (await isSolidBlueButton(compPng, pb.bounds))
      ) {
        onStatus('正在提交发布…');
        await ops.tap(pb.bounds.cx, pb.bounds.cy, 1500);
        const captionNorm = caption.replace(/\s+/g, '').slice(0, 14);
        const check = await verifyPublishOutcome(ops, {
          timeoutMs: pushedRemote.length > 0 ? (isVideo ? 45_000 : 24_000) : 14_000,
          abortLabel: '发帖',
          errReason: '时间线发帖受限或失败',
          unconfirmedReason: 'UNKNOWN: UNCONFIRMED 贴文提交后未确认到成功提示或信息流回读证据',
          timeoutReason: 'UNKNOWN: UNCONFIRMED 发帖结果未确认',
          homeWaitMs: 1500,
          homeRect: makeCanonicalRect(0, 160, 900, 1480),
          checkHome: (t, x) =>
            (captionNorm.length >= 4 && t.includes(captionNorm)) ||
            (/刚刚|剛剛|justnow|1分钟前|1m\b|ယခုလေးတင်|vừaxong|เมื่อสักครู่/i.test(t) &&
              extractActionBars(x).length > 0),
          onHomeUnconfirmed: async () => {
            const ownProf = await ops.openOwnProfileTimeline?.().catch(() => null);
            if (!ownProf) return false;
            await abortOnAbnormalScreen(ops, ownProf.xml, ownProf.png, '时间线核验');
            const profText = (
              await ops.ocr(ownProf.png, makeCanonicalRect(0, 120, 900, 1480))
            ).replace(/\s+/g, '');
            return (
              POST_CONFIRM_TOAST_RE.test(profText) ||
              (captionNorm.length >= 4 && profText.includes(captionNorm)) ||
              (/刚刚|剛剛|justnow|1分钟前|1m\b|ယခုလေးတင်|vừaxong|เมื่อสักครู่/i.test(profText) &&
                extractActionBars(ownProf.xml).length > 0)
            );
          },
        });
        if (check.ok) {
          return (
            (published = true),
            onAction(),
            { published: 1, skipped: false, attempted: true }
          );
        }
        return (
          await safeBack(),
          {
            published: 0,
            skipped: true,
            attempted: true,
            note: check.reason ?? 'UNKNOWN: UNCONFIRMED 发帖未确认',
          }
        );
      }
    }
    return (
      await safeBack(),
      { published: 0, skipped: true, attempted: true, note: '未能确认发布按钮或发布结果' }
    );
  } finally {
    if (pushedRemote.length > 0 && !published) {
      await devices.cleanupPushedMedia(ops.serial, pushedRemote).catch(() => {});
    }
  }
}
