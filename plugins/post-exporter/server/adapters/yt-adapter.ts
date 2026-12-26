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
  extractYtChannelListCandidates,
  normalizeYtTargetUrl,
  parseYtWatchHtml,
  parseYtWatchPayloads,
  stubToUnifiedFallbackRecord,
  type YtChannelCandidateStub,
} from './yt-packet-parser.js';

export type YtSecurityGateStatus = 'OK' | 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';

const DAY_MS = 86_400_000;

export function detectYtSecurityGate(
  url: string,
  bodyText: string,
): { status: YtSecurityGateStatus; reason: string | null } {
  const lowerUrl = url.toLowerCase();
  const lowerBody = bodyText.toLowerCase();

  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerBody.includes('g-recaptcha') ||
    lowerBody.includes('recaptcha') ||
    lowerBody.includes('unusual traffic from your computer') ||
    lowerBody.includes("confirm you're not a bot") ||
    lowerBody.includes('confirm you’re not a bot') ||
    lowerBody.includes('sign in to confirm you’re not a bot') ||
    lowerBody.includes("sign in to confirm you're not a bot") ||
    bodyText.includes('确认您不是机器人') ||
    bodyText.includes('异常流量')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 YouTube / Google 反机器人验证或验证码门禁，按风控规范立即终止。',
    };
  }

  if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin')
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Google 登录拦截页，需要人工登录该配置文件后重试。',
    };
  }

  return { status: 'OK', reason: null };
}

async function readYtGlobals(session: AdapterExtractInput['session']): Promise<{
  ytPlayer: unknown;
  ytInitialData: unknown;
}> {
  return session.page.evaluate(() => {
    const win = window as unknown as {
      ytInitialPlayerResponse?: unknown;
      ytInitialData?: unknown;
    };
    return {
      ytPlayer: win.ytInitialPlayerResponse ?? null,
      ytInitialData: win.ytInitialData ?? null,
    };
  });
}

export function createYouTubeAdapter(): PlatformPostAdapter {
  return {
    platform: 'youtube',
    phase: 1,
    enabled: true,
    supportedModes: ['single', 'batch', 'profile'],
    resolveInitialUrl: () => 'about:blank',
    extractWithTabWorker(input) {
      return extractPlatformWithTabWorker({ ...input, platform: 'youtube' });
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
          errorCode: 'YOUTUBE_GROUP_NOT_SUPPORTED',
          errorMessage: 'YouTube 平台不支持「小组」采集模式，请改用单贴、批量或主页模式。',
          warnings: [],
        };
      }

      const warnings: string[] = [];
      const nextPayloads: unknown[] = [];
      const browsePayloads: unknown[] = [];
      const pendingReads = new Set<Promise<void>>();

      const detach = session.onResponse(
        (res) =>
          res.status >= 200 &&
          res.status < 400 &&
          (res.url.includes('/youtubei/v1/next') ||
            res.url.includes('/youtubei/v1/browse') ||
            res.url.includes('/youtubei/v1/player')),
        (res) => {
          const p = (async () => {
            try {
              const text = await res.text();
              const parsed: unknown = JSON.parse(text);
              if (res.url.includes('/youtubei/v1/browse')) {
                browsePayloads.push(parsed);
              } else {
                nextPayloads.push(parsed);
              }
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

      const normalizedUrl = normalizeYtTargetUrl(targetUrl, mode);

      try {
        session.guard();
        await session.page.goto(normalizedUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 35_000,
        });
        await session.page.waitForTimeout(2_200);
        session.guard();
        await flushPending();

        const initialGate = detectYtSecurityGate(
          session.page.url(),
          await readPageTextSummary(session),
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
          let globals = await readYtGlobals(session);
          let post = parseYtWatchPayloads({
            ytPlayer: globals.ytPlayer,
            ytInitialData: globals.ytInitialData,
            nextPayloads,
            targetUrl,
            mode,
            sourceUrl: targetUrl,
          });

          if ((!post || post.commentsCount === null) && !targetUrl.includes('/shorts/')) {
            session.guard();
            await scrollPageDown(session, 0.7);
            await session.page.waitForTimeout(1_600);
            session.guard();
            await flushPending();
            globals = await readYtGlobals(session);
            const refreshed = parseYtWatchPayloads({
              ytPlayer: globals.ytPlayer,
              ytInitialData: globals.ytInitialData,
              nextPayloads,
              targetUrl,
              mode,
              sourceUrl: targetUrl,
            });
            if (refreshed) post = refreshed;
          }

          if (!post) {
            warnings.push(`未能在 YouTube 页面变量中解析出视频数据 (${targetUrl})`);
            onProgress?.(0);
            return { status: 'OK', posts: [], warnings };
          }

          onProgress?.(1);
          return {
            status: 'OK',
            posts: [post],
            warnings,
          };
        }

        // Profile mode Stage A: Collect video stubs from initial data + streamed /youtubei/v1/browse pagination
        const candidatesById = new Map<string, YtChannelCandidateStub>();
        let channelMeta = { authorId: '', authorName: '' };
        let processedBrowseIdx = 0;

        const absorbBrowsePayload = (payload: unknown) => {
          const parsed = extractYtChannelListCandidates(payload, channelMeta, targetUrl);
          channelMeta = parsed.channelMeta;
          let added = 0;
          for (const c of parsed.candidates) {
            if (!candidatesById.has(c.videoId)) {
              candidatesById.set(c.videoId, c);
              added += 1;
            }
          }
          return added;
        };

        const globals = await readYtGlobals(session);
        absorbBrowsePayload(globals.ytInitialData);
        while (processedBrowseIdx < browsePayloads.length) {
          absorbBrowsePayload(browsePayloads[processedBrowseIdx++]);
        }

        const candidateTargetLimit = Math.min(
          240,
          dateFromMs ? Math.max(maxCount * 4, 60) : maxCount,
        );
        let zeroNewScrolls = 0;
        const maxScrollRounds = Math.min(40, Math.max(4, Math.ceil(candidateTargetLimit / 15) + 3));

        for (let round = 0; round < maxScrollRounds; round++) {
          if (signal.aborted || candidatesById.size >= candidateTargetLimit) break;

          // Coarse relative-date check: if recent candidates are clearly > 45 days older than dateFromMs, stop scrolling
          if (dateFromMs !== null && candidatesById.size >= Math.min(maxCount, 15)) {
            const list = [...candidatesById.values()];
            const tail = list.slice(-5);
            const allMuchOlder =
              tail.length === 5 &&
              tail.every(
                (s) =>
                  s.approxPublishedAtEpochMs !== null &&
                  s.approxPublishedAtEpochMs < dateFromMs - 45 * DAY_MS,
              );
            if (allMuchOlder) break;
          }

          session.guard();
          await scrollPageDown(session, 1.0);
          await session.page.waitForTimeout(2_000);
          session.guard();
          await flushPending();

          let added = 0;
          while (processedBrowseIdx < browsePayloads.length) {
            added += absorbBrowsePayload(browsePayloads[processedBrowseIdx++]);
          }
          if (added === 0) {
            zeroNewScrolls += 1;
            if (zeroNewScrolls >= 3) break;
          } else {
            zeroNewScrolls = 0;
          }
        }

        const allCandidates = [...candidatesById.values()].slice(0, candidateTargetLimit);
        const acceptedPosts: UnifiedPostRecord[] = [];
        let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };

        // Profile mode Stage B: Enrich each video via same-origin fetch('/watch?v=...') to obtain exact ISO publishDate & likesCount
        for (const stub of allCandidates) {
          if (signal.aborted || acceptedPosts.length >= maxCount) break;
          session.guard();

          let post: UnifiedPostRecord | null = null;
          let htmlGateStatus: YtSecurityGateStatus = 'OK';
          let htmlGateReason: string | null = null;

          try {
            const watchPath = stub.isShort
              ? `/shorts/${encodeURIComponent(stub.videoId)}`
              : `/watch?v=${encodeURIComponent(stub.videoId)}`;
            const fetchRes = await session.page.evaluate(async (pathArg) => {
              const resp = await fetch(pathArg, { credentials: 'include' });
              return {
                ok: resp.ok,
                status: resp.status,
                url: resp.url,
                html: await resp.text(),
              };
            }, watchPath);

            const gate = detectYtSecurityGate(fetchRes.url, fetchRes.html.slice(0, 6000));
            if (gate.status !== 'OK') {
              htmlGateStatus = gate.status;
              htmlGateReason = gate.reason;
            } else if (fetchRes.ok) {
              post = parseYtWatchHtml(fetchRes.html, stub.postUrl, mode, targetUrl);
            }
          } catch {
            // Fall back cleanly to channel stub if individual video watch fetch failed
          }

          if (htmlGateStatus !== 'OK') {
            return {
              status: htmlGateStatus,
              posts: acceptedPosts,
              errorCode: htmlGateStatus,
              errorMessage: htmlGateReason ?? htmlGateStatus,
              warnings,
            };
          }

          if (!post) {
            warnings.push(`视频 ${stub.videoId} 详情页回读未就绪，已降级保留频道列表基础字段`);
            post = stubToUnifiedFallbackRecord(stub, mode, targetUrl);
          }

          const evalRes = evaluateGenericDateWindow(
            [{ ...post, isPinned: false }],
            dateFromMs,
            dateToMs,
            dateState,
          );
          dateState = evalRes.state;
          for (const accPost of evalRes.accepted) {
            if (acceptedPosts.length >= maxCount) break;
            const { isPinned: _drop, ...cleanPost } = accPost;
            if (onlyReels && !isReelPost(cleanPost)) continue;
            acceptedPosts.push(cleanPost);
            onProgress?.(acceptedPosts.length);
          }
          if (evalRes.shouldStopEarly) {
            break;
          }

          await session.page.waitForTimeout(300);
        }

        if (acceptedPosts.length === 0) {
          warnings.push(`未在 YouTube 频道中解析出符合条件的视频 (${targetUrl})`);
        }

        return {
          status: 'OK',
          posts: acceptedPosts,
          warnings,
        };
      } finally {
        detach();
      }
    },
  };
}
