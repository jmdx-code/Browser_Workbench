import type { UnifiedPostRecord } from '../../../../src/shared/plugin-sdk.js';
import { extractPlatformWithTabWorker } from '../tab-worker-platform-extract.js';
import { isReelPost } from '../types.js';
import type { AdapterExtractInput, AdapterExtractResult, PlatformPostAdapter } from './adapter.js';
import {
  evaluateGenericDateWindow,
  readPageTextSummary,
  scrollPageDown,
  type DateWindowState,
} from './shared-helpers.js';
import {
  createTikTokStreamAccumulator,
  filterTikTokPostsForTarget,
  type ParsedTikTokPost,
} from './tt-packet-parser.js';

export type TikTokSecurityGateStatus = 'OK' | 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';

export function detectTikTokSecurityGate(
  url: string,
  bodyText: string,
  hasCaptchaElement = false,
): { status: TikTokSecurityGateStatus; reason: string | null } {
  const lowerUrl = url.toLowerCase();
  const lowerBody = bodyText.toLowerCase();

  if (
    hasCaptchaElement ||
    lowerUrl.includes('/verify') ||
    lowerUrl.includes('captcha') ||
    lowerUrl.includes('secsdk') ||
    lowerBody.includes('verify to continue') ||
    lowerBody.includes('drag the slider') ||
    lowerBody.includes('slide to complete') ||
    bodyText.includes('验证以继续') ||
    bodyText.includes('拖动滑块') ||
    bodyText.includes('安全验证') ||
    bodyText.includes('请完成验证')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 TikTok 滑块 / SlardarWAF 反爬验证门禁，按风控规范立即终止（不绕过）。',
    };
  }

  const isLoginUrl = lowerUrl.includes('/login');
  const hasBlockingLoginText =
    lowerBody.includes('log in to tiktok') && lowerBody.includes('manage your account');
  if (isLoginUrl || hasBlockingLoginText) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 TikTok 登录拦截页，需要人工登录该配置文件后重试。',
    };
  }

  return { status: 'OK', reason: null };
}

function toUnifiedPostRecord(post: ParsedTikTokPost): UnifiedPostRecord {
  return {
    platform: post.platform,
    postId: post.postId,
    postUrl: post.postUrl,
    publishedAtIso: post.publishedAtIso,
    publishedAtEpochMs: post.publishedAtEpochMs,
    imageUrls: [...post.imageUrls],
    hostedImageUrl: post.hostedImageUrl,
    likesCount: post.likesCount,
    commentsCount: post.commentsCount,
    sharesCount: post.sharesCount,
    viewsCount: post.viewsCount,
    contentText: post.contentText,
    contentTextTranslated: post.contentTextTranslated,
    ocrText: post.ocrText,
    ocrTextTranslated: post.ocrTextTranslated,
    audioText: post.audioText,
    audioTextTranslated: post.audioTextTranslated,
    postType: post.postType,
    originType: post.originType,
    editedStatus: post.editedStatus,
    authorId: post.authorId,
    authorName: post.authorName,
    sourceType: post.sourceType,
    sourceUrl: post.sourceUrl,
    rawPacketSource: post.rawPacketSource,
    capturedAtMs: post.capturedAtMs,
  };
}

interface TikTokDomProbe {
  readonly universalText: string | null;
  readonly sigiText: string | null;
  readonly hasCaptchaElement: boolean;
  readonly scriptCount: number;
  readonly onlySlardarShell: boolean;
}

async function readTikTokDomProbe(
  session: AdapterExtractInput['session'],
): Promise<TikTokDomProbe> {
  return session.page.evaluate(() => {
    const u = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent ?? null;
    const s = document.getElementById('SIGI_STATE')?.textContent ?? null;
    const captchaEl = document.querySelector(
      '#captcha-verify-image, .captcha-verify-container, [id*="secsdk"], iframe[src*="captcha"]',
    );
    const scripts = Array.from(document.querySelectorAll('script'));
    const scriptIds = scripts.map((el) => el.id).filter(Boolean);
    const onlySlardarShell =
      !u &&
      !s &&
      (document.body?.innerText || '').trim().length < 40 &&
      (scripts.length === 0 || (scriptIds.length <= 2 && scriptIds.includes('slardar-config')));
    return {
      universalText: u,
      sigiText: s,
      hasCaptchaElement: captchaEl !== null,
      scriptCount: scripts.length,
      onlySlardarShell,
    };
  });
}

export function createTikTokAdapter(): PlatformPostAdapter {
  return {
    platform: 'tiktok',
    phase: 1,
    enabled: true,
    supportedModes: ['single', 'batch', 'profile'],
    resolveInitialUrl: () => 'about:blank',
    extractWithTabWorker(input) {
      return extractPlatformWithTabWorker({ ...input, platform: 'tiktok' });
    },
    async extract(input: AdapterExtractInput): Promise<AdapterExtractResult> {
      const {
        mode,
        targetUrl,
        dateFromMs,
        dateToMs,
        maxCount,
        onlyReels,
        session,
        signal,
        onProgress,
      } = input;

      if (mode === 'group') {
        return {
          status: 'NOT_SUPPORTED',
          posts: [],
          errorCode: 'TIKTOK_GROUP_NOT_SUPPORTED',
          errorMessage: 'TikTok 平台不支持「小组」采集模式，请改用单贴、批量或主页模式。',
          warnings: [],
        };
      }

      const warnings: string[] = [];
      const acc = createTikTokStreamAccumulator(targetUrl, mode);
      const pendingReads = new Set<Promise<void>>();

      const detach = session.onResponse(
        (res) =>
          res.status >= 200 &&
          res.status < 400 &&
          (res.url.includes('/api/post/item_list') ||
            res.url.includes('/api/item/detail') ||
            res.url.includes('/api/explore/item_list') ||
            res.url.includes('/api/challenge/item_list') ||
            res.url.includes('/api/user/detail')),
        (res) => {
          const p = (async () => {
            try {
              const text = await res.text();
              if (!text.trim()) return;
              const parsed: unknown = JSON.parse(text);
              acc.ingestJsonObject(parsed, 'tt_api_packet', res.url);
            } catch {
              // Ignore non-JSON or aborted responses
            }
          })();
          pendingReads.add(p);
          void p.finally(() => {
            pendingReads.delete(p);
          });
        },
      );

      const flushPending = async () => {
        if (pendingReads.size === 0) return;
        await Promise.allSettled([...pendingReads]);
      };

      try {
        // Warm up existing signed-in TikTok session via /explore first (zero WAF bypass; lets normal session cookies settle),
        // skipping warmup when the worker-reused tab is already on tiktok.com.
        session.guard();
        const currentUrl = session.page.url() || '';
        const alreadyOnTikTok = /^https:\/\/(?:[^/]*\.)?tiktok\.com(\/|$)/i.test(currentUrl);
        if (!alreadyOnTikTok) {
          try {
            await session.page.goto('https://www.tiktok.com/explore', {
              waitUntil: 'domcontentloaded',
              timeout: 25_000,
            });
            await session.page.waitForTimeout(2_500);
            session.guard();
            const warmupProbe = await readTikTokDomProbe(session);
            const warmupGate = detectTikTokSecurityGate(
              session.page.url(),
              await readPageTextSummary(session),
              warmupProbe.hasCaptchaElement,
            );
            if (warmupGate.status !== 'OK') {
              return {
                status: warmupGate.status,
                posts: [],
                errorCode: warmupGate.status,
                errorMessage: warmupGate.reason ?? warmupGate.status,
                warnings,
              };
            }
          } catch (err) {
            if (signal.aborted) throw err;
            warnings.push('TikTok /explore 预热加载超时，继续尝试目标页');
          }
        }

        // Reset/redirect to targetUrl now that warmup completed
        session.guard();
        await session.page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 35_000,
        });
        await session.page.waitForTimeout(3_000);
        session.guard();
        await flushPending();

        const probe = await readTikTokDomProbe(session);
        if (probe.universalText) acc.ingestUniversalDataText(probe.universalText);
        if (probe.sigiText) acc.ingestSigiStateText(probe.sigiText);

        const bodyText = await readPageTextSummary(session);
        const gate = detectTikTokSecurityGate(
          session.page.url(),
          bodyText,
          probe.hasCaptchaElement,
        );
        if (gate.status !== 'OK') {
          return {
            status: gate.status,
            posts: [],
            errorCode: gate.status,
            errorMessage: gate.reason ?? gate.status,
            warnings,
          };
        }

        const initialFiltered = filterTikTokPostsForTarget(
          acc.finalize(),
          targetUrl,
          mode,
          session.page.url(),
        );
        if (initialFiltered.length === 0 && probe.onlySlardarShell) {
          return {
            status: 'VERIFICATION_REQUIRED',
            posts: [],
            errorCode: 'TIKTOK_SLARDAR_WAF_BLOCK',
            errorMessage:
              '检测到 TikTok SlardarWAF / 反爬空白验证拦截，请在受控 TikTok 浏览器窗口中人工打开目标页并通过验证后重试。',
            warnings,
          };
        }

        if (mode === 'single' || mode === 'batch') {
          const matched = initialFiltered.map(toUnifiedPostRecord);
          if (matched.length === 0) {
            warnings.push(`未在 TikTok 数据包中解析出目标视频 (${targetUrl})`);
          }
          onProgress?.(matched.length);
          return {
            status: 'OK',
            posts: matched,
            warnings,
          };
        }

        const acceptedIds = new Set<string>();
        const acceptedPosts: ParsedTikTokPost[] = [];
        let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };
        let zeroNewScrolls = 0;
        let stopEarly = false;

        const absorbNewPosts = () => {
          const snapshot = filterTikTokPostsForTarget(
            acc.finalize(),
            targetUrl,
            mode,
            session.page.url(),
          );
          const fresh: ParsedTikTokPost[] = [];
          for (const post of snapshot) {
            if (acceptedIds.has(post.postId)) continue;
            acceptedIds.add(post.postId);
            fresh.push(post);
          }
          if (fresh.length === 0) return 0;

          const evalRes = evaluateGenericDateWindow(fresh, dateFromMs, dateToMs, dateState);
          dateState = evalRes.state;
          for (const post of evalRes.accepted) {
            if (acceptedPosts.length >= maxCount) break;
            if (onlyReels && !isReelPost(post)) continue;
            acceptedPosts.push(post);
          }
          if (evalRes.shouldStopEarly) {
            stopEarly = true;
          }
          onProgress?.(acceptedPosts.length);
          return fresh.length;
        };

        absorbNewPosts();

        const maxScrollRounds = Math.min(80, Math.max(8, Math.ceil(maxCount / 6) + 6));
        for (let round = 0; round < maxScrollRounds; round++) {
          if (
            signal.aborted ||
            stopEarly ||
            acceptedPosts.length >= maxCount ||
            acc.hasMore() === false
          ) {
            break;
          }
          session.guard();
          await scrollPageDown(session);
          await session.page.waitForTimeout(2_300);
          session.guard();
          await flushPending();

          const roundProbe = await readTikTokDomProbe(session);
          const roundGate = detectTikTokSecurityGate(
            session.page.url(),
            await readPageTextSummary(session),
            roundProbe.hasCaptchaElement,
          );
          if (roundGate.status !== 'OK') {
            return {
              status: roundGate.status,
              posts: acceptedPosts.map(toUnifiedPostRecord),
              errorCode: roundGate.status,
              errorMessage: roundGate.reason ?? roundGate.status,
              warnings,
            };
          }

          const newCount = absorbNewPosts();
          if (newCount === 0) {
            zeroNewScrolls += 1;
            if (zeroNewScrolls >= 4) break;
          } else {
            zeroNewScrolls = 0;
          }
        }

        const latestById = new Map(acc.finalize().map((p) => [p.postId, p]));
        const finalPosts = acceptedPosts.slice(0, maxCount).map((p) => {
          const updated = latestById.get(p.postId) ?? p;
          return toUnifiedPostRecord(updated);
        });
        if (finalPosts.length === 0) {
          warnings.push(`未在 TikTok 主页中解析出符合条件的贴文 (${targetUrl})`);
        }
        return {
          status: 'OK',
          posts: finalPosts,
          warnings,
        };
      } finally {
        detach();
      }
    },
  };
}
