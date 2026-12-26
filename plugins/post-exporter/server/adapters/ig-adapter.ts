import type { UnifiedPostRecord } from '../../../../src/shared/plugin-sdk.js';
import { extractPlatformWithTabWorker } from '../tab-worker-platform-extract.js';
import { isReelPost } from '../types.js';
import type { AdapterExtractInput, AdapterExtractResult, PlatformPostAdapter } from './adapter.js';
import {
  createIgStreamAccumulator,
  filterIgPostsForTarget,
  type ParsedIgPost,
} from './ig-packet-parser.js';
import {
  evaluateGenericDateWindow,
  readPageJsonScripts,
  readPageTextSummary,
  scrollPageDown,
  type DateWindowState,
} from './shared-helpers.js';

export type IgSecurityGateStatus = 'OK' | 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';

export function detectIgSecurityGate(
  url: string,
  bodyText: string,
  extractedCount = 0,
): { status: IgSecurityGateStatus; reason: string | null } {
  const lowerUrl = url.toLowerCase();
  const lowerBody = bodyText.toLowerCase();

  if (
    lowerUrl.includes('/challenge/') ||
    lowerUrl.includes('/accounts/suspended') ||
    lowerUrl.includes('two_factor') ||
    lowerBody.includes('g-recaptcha') ||
    lowerBody.includes('recaptcha') ||
    lowerBody.includes("confirm it's you") ||
    lowerBody.includes('confirm your account') ||
    lowerBody.includes('help us confirm it') ||
    lowerBody.includes('we suspended your account') ||
    bodyText.includes('安全验证') ||
    bodyText.includes('确认这是你本人') ||
    bodyText.includes('验证码')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Instagram 安全检查 / 账号确认 / 验证码门禁，按风控规范立即终止。',
    };
  }

  const isLoginUrl = lowerUrl.includes('/accounts/login') || lowerUrl.includes('/accounts/onetap');
  const hasBlockingLoginText =
    lowerBody.includes('log in to see photos and videos') ||
    lowerBody.includes('sign up to see photos and videos') ||
    bodyText.includes('登录即可查看') ||
    bodyText.includes('登录 Instagram');

  if (isLoginUrl || (extractedCount === 0 && hasBlockingLoginText)) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Instagram 登录拦截墙，需要人工登录该配置文件（例如 IG1）后重试。',
    };
  }

  return { status: 'OK', reason: null };
}

function toUnifiedPostRecord(post: ParsedIgPost): UnifiedPostRecord {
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

export function createInstagramAdapter(): PlatformPostAdapter {
  return {
    platform: 'instagram',
    phase: 1,
    enabled: true,
    supportedModes: ['single', 'batch', 'profile'],
    resolveInitialUrl: () => 'about:blank',
    extractWithTabWorker(input) {
      return extractPlatformWithTabWorker({ ...input, platform: 'instagram' });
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
          errorCode: 'INSTAGRAM_GROUP_NOT_SUPPORTED',
          errorMessage: 'Instagram 平台不支持「小组」采集模式，请改用单贴、批量或主页模式。',
          warnings: [],
        };
      }

      const warnings: string[] = [];
      const acc = createIgStreamAccumulator(targetUrl, mode);
      const pendingReads = new Set<Promise<void>>();

      const detach = session.onResponse(
        (res) =>
          res.status >= 200 &&
          res.status < 400 &&
          (res.url.includes('/api/graphql') ||
            res.url.includes('/graphql/query') ||
            res.url.includes('/api/v1/feed/') ||
            res.url.includes('/api/v1/media/') ||
            res.url.includes('/api/v1/clips/')),
        (res) => {
          const p = (async () => {
            try {
              const body = await res.text();
              acc.ingestResponseText(body, res.url);
            } catch {
              // Ignore aborted response reads
            }
          })();
          pendingReads.add(p);
          void p.finally(() => {
            pendingReads.delete(p);
          });
        },
      );

      const flushPendingResponses = async () => {
        if (pendingReads.size === 0) return;
        await Promise.allSettled([...pendingReads]);
      };

      const ingestSsrScripts = async () => {
        const scripts = await readPageJsonScripts(session, 'script[type="application/json"]', [
          'edge_owner_to_timeline_media',
          'xdt_api__v1__feed',
          'shortcode_media',
          'media_type',
          'caption',
          'items',
        ]);
        for (const text of scripts) {
          acc.ingestSsrScriptText(text);
        }
      };

      try {
        session.guard();
        await session.page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 35_000,
        });
        await session.page.waitForTimeout(2_600);
        session.guard();
        await flushPendingResponses();
        await ingestSsrScripts();

        const preFiltered = filterIgPostsForTarget(acc.finalize(), targetUrl, mode);
        const initialGate = detectIgSecurityGate(
          session.page.url(),
          await readPageTextSummary(session),
          preFiltered.length,
        );
        if (initialGate.status !== 'OK') {
          return {
            status: initialGate.status,
            posts: [],
            errorCode: initialGate.status,
            errorMessage: initialGate.reason ?? initialGate.status,
            warnings,
          };
        }

        if (mode === 'single' || mode === 'batch') {
          if (preFiltered.length === 0) {
            await session.page.waitForTimeout(1_200);
            session.guard();
            await flushPendingResponses();
            await ingestSsrScripts();
          }
          const matched = filterIgPostsForTarget(acc.finalize(), targetUrl, mode).map(
            toUnifiedPostRecord,
          );
          if (matched.length === 0) {
            warnings.push(`未在 Instagram SSR/GraphQL 数据包中解析出目标贴文 (${targetUrl})`);
          }
          onProgress?.(matched.length);
          return {
            status: 'OK',
            posts: matched,
            warnings,
          };
        }

        const acceptedIds = new Set<string>();
        const acceptedPosts: ParsedIgPost[] = [];
        let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };
        let zeroNewScrolls = 0;
        let stopEarly = false;

        const absorbNewPosts = () => {
          const snapshot = filterIgPostsForTarget(acc.finalize(), targetUrl, mode);
          const fresh: ParsedIgPost[] = [];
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

        const maxScrollRounds = Math.min(80, Math.max(10, Math.ceil(maxCount / 4) + 8));
        for (let round = 0; round < maxScrollRounds; round++) {
          if (
            signal.aborted ||
            stopEarly ||
            acceptedPosts.length >= maxCount ||
            acc.hasNextPage() === false
          ) {
            break;
          }
          session.guard();
          await scrollPageDown(session);
          await session.page.waitForTimeout(2_300);
          session.guard();
          await flushPendingResponses();

          const currentSnapshot = filterIgPostsForTarget(acc.finalize(), targetUrl, mode);
          const gate = detectIgSecurityGate(
            session.page.url(),
            await readPageTextSummary(session),
            currentSnapshot.length,
          );
          if (gate.status !== 'OK') {
            return {
              status: gate.status,
              posts: acceptedPosts.map(toUnifiedPostRecord),
              errorCode: gate.status,
              errorMessage: gate.reason ?? gate.status,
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
          warnings.push(`未在 Instagram 主页中解析出符合条件的贴文 (${targetUrl})`);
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
