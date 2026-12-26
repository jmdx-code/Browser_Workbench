import type {
  PluginTabWorkerHandle,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import type { FbGraphqlFeedKind } from '../browser/_fb-graphql.js';
import {
  evaluateCrawlCoverageSummary,
  type AdapterCheckpointSnapshot,
  type AdapterExtractResult,
  type CrawlStopReason,
  type TabWorkerTimingOptions,
} from './adapters/adapter.js';
import {
  createFbStreamAccumulator,
  filterPostsForTargetUrl,
  type ParsedFbPost,
} from './adapters/fb-packet-parser.js';
import { createFbProfileCandidateTracker } from './adapters/fb-profile-candidate-tracker.js';
import { partitionFacebookProfileCandidates } from '../shared/fb-page-attribution.js';
import {
  createIgStreamAccumulator,
  filterIgPostsForTarget,
  type ParsedIgPost,
} from './adapters/ig-packet-parser.js';
import {
  enrichIgProfileFromDomLinks,
  tryExtractIgProfileViaWebApi,
} from './adapters/ig-tab-worker-extract.js';
import { evaluateGenericDateWindow, type DateWindowState } from './adapters/shared-helpers.js';
import {
  createTikTokStreamAccumulator,
  filterTikTokPostsForTarget,
  type ParsedTikTokPost,
} from './adapters/tt-packet-parser.js';
import { normalizeYtTargetUrl } from './adapters/yt-packet-parser.js';
import { extractYouTubeTabWorker } from './adapters/yt-tab-worker-extract.js';
import { DEFAULT_SAFE_PAGES_PER_ROUND } from './crawl-risk-limits.js';
import { isReelPost, type ExportMode } from './types.js';

export type { TabWorkerTimingOptions };

export interface SsrAndGateResult {
  readonly url: string;
  readonly title: string;
  readonly gate: {
    readonly status: 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';
    readonly reason?: string;
  };
  readonly scripts: readonly string[];
  readonly hasPostGrid?: boolean;
}

export interface DrainPacketsResult {
  readonly packets: ReadonlyArray<{
    readonly seq: number;
    readonly url: string;
    readonly status: number;
    readonly rawText: string;
  }>;
  readonly nextCursor: number;
}

export interface ScrollAndDrainStepResult {
  readonly scroll?: ScrollStepResult;
  readonly ssrAndGate?: SsrAndGateResult;
  readonly drained?: DrainPacketsResult;
}

export interface TabWorkerExtractInput {
  readonly platform: PostPlatform;
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly minLikes?: number;
  readonly onlyReels?: boolean;
  readonly handle: PluginTabWorkerHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number, progressToken?: string) => void;
  readonly onCheckpoint?: (snapshot: AdapterCheckpointSnapshot) => void;
  readonly navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>;
  readonly useIgWebApi?: boolean;
  readonly timing?: TabWorkerTimingOptions;
  readonly knownPostIds?: ReadonlySet<string>;
  readonly knownStopThreshold?: number;
  readonly maxRounds?: number;
  readonly onPageOutcome?: (outcome: {
    readonly pagesDelta: number;
    readonly postsCapturedDelta: number;
    readonly isEmpty200: boolean;
    readonly throttleReason?: string;
  }) => void;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw Error(typeof signal.reason === 'string' ? signal.reason : 'ABORTED');
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Error(typeof signal.reason === 'string' ? signal.reason : 'ABORTED'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function toUnifiedFromParsed(
  post: ParsedFbPost | ParsedIgPost | ParsedTikTokPost,
): UnifiedPostRecord {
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
    ...(post.attributionAuthorIds && post.attributionAuthorIds.length > 0
      ? { attributionAuthorIds: [...post.attributionAuthorIds] }
      : {}),
    ...(post.attributionUrls && post.attributionUrls.length > 0
      ? { attributionUrls: [...post.attributionUrls] }
      : {}),
    sourceType: post.sourceType,
    sourceUrl: post.sourceUrl,
    rawPacketSource: post.rawPacketSource,
    capturedAtMs: post.capturedAtMs,
  };
}

export function resolveNavigationUrlForPlatform(
  platform: PostPlatform,
  targetUrl: string,
  mode: ExportMode,
): string {
  if (platform === 'youtube') {
    return normalizeYtTargetUrl(targetUrl, mode);
  }
  return targetUrl;
}

/**
 * Returns a single-tab warm origin URL for platforms that support fixed same-origin JSON APIs
 * without reloading per channel/profile (`tab-worker-session-loop.ts` reuses this tab across items).
 * Instagram opens `<username>/` directly because live 2026 IG returns HTTP 404 on `/api/v1/*` profile endpoints
 * and relies on native Polaris `POST /graphql/query` capture.
 */
export function resolveWarmOriginUrlForPlatform(
  platform: PostPlatform,
  _mode: ExportMode,
): string | null {
  if (platform === 'youtube') {
    return 'https://www.youtube.com/';
  }
  return null;
}

async function readSsrAndGate(
  handle: PluginTabWorkerHandle,
  platform: PostPlatform,
  signal: AbortSignal,
  includeScripts = true,
): Promise<SsrAndGateResult> {
  return handle.call<SsrAndGateResult>(
    'readSsrAndGate',
    includeScripts ? { platform } : { platform, includeScripts: false },
    { timeoutMs: 20_000, signal },
  );
}

function jitteredInt(min: number, max: number): number {
  const lo = Math.max(0, Math.trunc(min));
  const hi = Math.max(lo, Math.trunc(max));
  if (hi <= 0) return 0;
  if (lo === hi) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

async function drainPackets(
  handle: PluginTabWorkerHandle,
  cursor: number,
  signal: AbortSignal,
): Promise<DrainPacketsResult> {
  return handle.call<DrainPacketsResult>('drainPackets', { cursor }, { timeoutMs: 15_000, signal });
}

interface InstallInterceptorResult {
  readonly ok?: boolean;
  readonly patched?: boolean;
  readonly bufferedCount?: number;
}

interface ScrollStepResult {
  readonly scrollY?: number;
  readonly scrollHeight?: number;
  readonly viewportHeight?: number;
  readonly inFlightRequests?: number;
}

function computeScrollStepParams(
  round: number,
  platform: PostPlatform,
  timing?: TabWorkerTimingOptions,
): { readonly deltaY: number; readonly waitMs: number } {
  const deltaY = platform === 'facebook' ? jitteredInt(1_400, 2_200) : jitteredInt(720, 1_080);
  if (platform === 'tiktok') {
    const minWait = timing?.tiktokScrollWaitMinMs ?? timing?.scrollWaitMs ?? 3_000;
    const maxWait =
      timing?.tiktokScrollWaitMaxMs ?? timing?.scrollWaitMs ?? Math.max(minWait, 4_500);
    return { deltaY, waitMs: jitteredInt(minWait, maxWait) };
  }
  const baseWait =
    timing?.scrollWaitMs !== undefined
      ? Math.max(0, Math.trunc(timing.scrollWaitMs))
      : platform === 'facebook'
        ? jitteredInt(2_400, 3_600)
        : jitteredInt(1_650, 2_750);
  const readingPause =
    timing?.scrollWaitMs !== undefined
      ? 0
      : round > 0 && round % 5 === 0
        ? jitteredInt(500, 1_100)
        : 0;
  return { deltaY, waitMs: baseWait + readingPause };
}

function isUnsupportedScrollAndDrainError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('UNKNOWN_METHOD') ||
    msg.includes('Missing mock method') ||
    msg.includes('Unsupported method') ||
    msg.includes('Unknown method') ||
    msg.includes('scrollAndDrainStep')
  );
}

async function scrollStep(
  handle: PluginTabWorkerHandle,
  deltaY: number,
  waitMs: number,
  signal: AbortSignal,
  nudgeBounce = false,
): Promise<ScrollStepResult> {
  const payload = nudgeBounce ? { deltaY, waitMs, nudgeBounce: true } : { deltaY, waitMs };
  const res = await handle.call<ScrollStepResult>('scrollStep', payload, {
    timeoutMs: 15_000,
    signal,
  });
  return res ?? {};
}

async function humanizedScrollStep(
  handle: PluginTabWorkerHandle,
  signal: AbortSignal,
  round: number,
  platform: PostPlatform,
  timing?: TabWorkerTimingOptions,
  nudgeBounce = false,
): Promise<ScrollStepResult> {
  const { deltaY, waitMs } = computeScrollStepParams(round, platform, timing);
  const res = await scrollStep(handle, deltaY, waitMs, signal, nudgeBounce);
  await sleepAbortable(waitMs, signal);
  return res;
}

export function resolveFbGraphqlFeedKind(
  platform: PostPlatform,
  mode: ExportMode,
  targetUrl: string,
): FbGraphqlFeedKind | null {
  if (platform !== 'facebook') return null;
  if (mode === 'single' || mode === 'batch') return null;
  if (mode === 'group' || /\/groups\//i.test(targetUrl)) return 'group';
  if (mode !== 'profile') return null;
  if (/\/reels(?:[/?#]|$)|[?&]sk=reels_tab\b/i.test(targetUrl)) return 'reels';
  if (/\/(?:reel|watch|events|photos)\b/i.test(targetUrl)) return null;
  return 'timeline';
}

interface FbTimelineTemplateStatus {
  readonly ready?: boolean;
  readonly docId?: string;
  readonly pageId?: string;
}

interface FbTimelineCursorPageRpcResult {
  readonly ok?: boolean;
  readonly packets?: DrainPacketsResult['packets'];
  readonly pageInfo?: {
    readonly hasNextPage?: boolean;
    readonly endCursor?: string | null;
  };
  readonly empty200?: boolean;
  readonly error?: string;
}

function makeGateErrorResult(
  gate: SsrAndGateResult['gate'],
  posts: UnifiedPostRecord[],
  warnings: string[],
): AdapterExtractResult {
  const status =
    gate.status === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'LOGIN_REQUIRED';
  return {
    status,
    posts,
    errorCode: status,
    errorMessage: gate.reason ?? status,
    warnings,
  };
}

function ingestTikTokSsrScript(
  acc: ReturnType<typeof createTikTokStreamAccumulator>,
  scriptText: string,
): void {
  try {
    const parsed: unknown = JSON.parse(scriptText);
    if (typeof parsed === 'object' && parsed !== null) {
      if ('__DEFAULT_SCOPE__' in parsed) {
        acc.ingestUniversalDataText(scriptText);
        return;
      }
      if ('ItemModule' in parsed || 'UserModule' in parsed) {
        acc.ingestSigiStateText(scriptText);
        return;
      }
    }
  } catch {
    // Fall back to parser helpers below
  }
  acc.ingestUniversalDataText(scriptText);
  acc.ingestSigiStateText(scriptText);
}

function urlsPointToSameTarget(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (
      ua.origin.toLowerCase() === ub.origin.toLowerCase() &&
      ua.pathname.replace(/\/+$/, '').toLowerCase() ===
        ub.pathname.replace(/\/+$/, '').toLowerCase()
    );
  } catch {
    return a.trim() === b.trim();
  }
}

export async function extractPlatformWithTabWorker(
  input: TabWorkerExtractInput,
): Promise<AdapterExtractResult> {
  const {
    platform,
    mode,
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    minLikes,
    onlyReels,
    handle,
    signal,
    onProgress,
    onCheckpoint,
    navigateToTarget,
    useIgWebApi,
    timing,
  } = input;
  if (platform !== 'facebook' && mode === 'group') {
    return {
      status: 'NOT_SUPPORTED',
      posts: [],
      errorCode: `${platform.toUpperCase()}_GROUP_NOT_SUPPORTED`,
      errorMessage: `${platform} 平台不支持「小组」采集模式，请改用单贴、批量或主页模式。`,
      warnings: [],
    };
  }

  // 1. YouTube: Innertube Fixed JSON API fast-path on warm origin tab + clean HTML fallback
  if (platform === 'youtube') {
    return extractYouTubeTabWorker({
      mode,
      targetUrl,
      dateFromMs,
      dateToMs,
      maxCount,
      minLikes: minLikes ?? 0,
      onlyReels: Boolean(onlyReels),
      handle,
      signal,
      ...(onProgress ? { onProgress } : {}),
      ...(navigateToTarget ? { navigateToTarget } : {}),
      ...(timing ? { timing } : {}),
      sleepAbortable,
      readSsrAndGate: (h, p, s, inc) => readSsrAndGate(h, p, s, inc),
      drainPackets,
      scrollStep: async (h, dy, w, s) => {
        await scrollStep(h, dy, w, s);
      },
      humanizedScrollStep: async (h, s, r) => {
        await humanizedScrollStep(h, s, r, 'youtube', timing);
      },
      makeGateErrorResult,
    });
  }

  const warnings: string[] = [];
  let activeHandle = handle;

  // 2. Instagram profile mode: default opens <username>/ directly for native Polaris GraphQL capture
  // (live 2026 IG returns HTTP 404 on /api/v1/feed/user & web_profile_info). Opt-in via useIgWebApi only.
  if (platform === 'instagram' && mode === 'profile' && useIgWebApi === true) {
    const preGate = await readSsrAndGate(activeHandle, 'instagram', signal, false);
    if (preGate.gate.status !== 'OK') {
      return makeGateErrorResult(preGate.gate, [], warnings);
    }

    const igApiResult = await tryExtractIgProfileViaWebApi({
      mode,
      targetUrl,
      dateFromMs,
      dateToMs,
      maxCount,
      onlyReels: Boolean(onlyReels),
      handle: activeHandle,
      signal,
      ...(onProgress ? { onProgress } : {}),
      ...(timing ? { timing } : {}),
      sleepAbortable,
      makeGateErrorResult,
      toUnifiedFromParsed,
    });
    if (igApiResult.handled && igApiResult.result) {
      return igApiResult.result;
    }
    if (igApiResult.fallbackDiag) {
      warnings.push(`IG Web API 降级至页面捕获 (${igApiResult.fallbackDiag})`);
    }

    // Fallback to Polaris SPA navigation + passive GraphQL capture
    if (navigateToTarget && !urlsPointToSameTarget(preGate.url || activeHandle.url, targetUrl)) {
      activeHandle = await navigateToTarget(targetUrl);
    }
  }

  const installRes = await activeHandle.call<InstallInterceptorResult>(
    'installInterceptor',
    { platform },
    { timeoutMs: 10_000, signal },
  );
  const diagPatched = installRes?.patched ?? true;
  const diagBufferedCount = installRes?.bufferedCount ?? 0;

  const fbAcc = platform === 'facebook' ? createFbStreamAccumulator(targetUrl, mode) : null;
  const igAcc = platform === 'instagram' ? createIgStreamAccumulator(targetUrl, mode) : null;
  const ttAcc = platform === 'tiktok' ? createTikTokStreamAccumulator(targetUrl, mode) : null;

  const absorbSsr = (scripts: readonly string[]) => {
    for (const text of scripts) {
      if (fbAcc) fbAcc.ingestSsrScriptText(text);
      else if (igAcc) igAcc.ingestSsrScriptText(text);
      else if (ttAcc) ingestTikTokSsrScript(ttAcc, text);
    }
  };
  const absorbPackets = (packets: DrainPacketsResult['packets']) => {
    for (const pkt of packets) {
      if (fbAcc) fbAcc.ingestNdjsonText(pkt.rawText);
      else if (igAcc) igAcc.ingestResponseText(pkt.rawText, pkt.url);
      else if (ttAcc) {
        try {
          const parsed: unknown = JSON.parse(pkt.rawText);
          ttAcc.ingestJsonObject(parsed, 'tt_api_packet', pkt.url);
        } catch {
          // Ignore non-JSON TikTok packet
        }
      }
    }
  };

  let initialSsr: SsrAndGateResult;
  let cursor = 0;
  let sawTikTokPostGrid: boolean | null = null;
  let diagSsrScripts = 0;
  let diagInitialPackets = 0;
  let diagScrollPackets = 0;
  let diagScrollY = 0;
  let diagDomLinks = 0;

  // 3. TikTok profile mode: active passive hydration polling (every 1.5s up to 12s, ZERO WAF bypass!)
  if (platform === 'tiktok' && mode === 'profile' && ttAcc) {
    initialSsr = await readSsrAndGate(activeHandle, 'tiktok', signal, true);
    if (initialSsr.gate.status !== 'OK') {
      return makeGateErrorResult(initialSsr.gate, [], warnings);
    }
    if (typeof initialSsr.hasPostGrid === 'boolean') {
      sawTikTokPostGrid = initialSsr.hasPostGrid;
    }
    let sawSsrScripts = initialSsr.scripts.length > 0;
    diagSsrScripts += initialSsr.scripts.length;
    absorbSsr(initialSsr.scripts);

    const firstDrain = await drainPackets(activeHandle, cursor, signal);
    cursor = firstDrain.nextCursor;
    diagInitialPackets += firstDrain.packets.length;
    absorbPackets(firstDrain.packets);

    const pollIntervalMs = Math.max(0, Math.trunc(timing?.tiktokHydrationPollIntervalMs ?? 1_500));
    const pollTimeoutMs = Math.max(0, Math.trunc(timing?.tiktokHydrationTimeoutMs ?? 18_000));
    const maxPolls =
      pollTimeoutMs <= 0
        ? 0
        : pollIntervalMs > 0
          ? Math.max(1, Math.ceil(pollTimeoutMs / pollIntervalMs))
          : 8;
    const deadlineMs = Date.now() + pollTimeoutMs;

    for (let attempt = 0; attempt < maxPolls; attempt++) {
      if (signal.aborted || ttAcc.finalize().length > 0) break;
      if (pollIntervalMs > 0 && Date.now() >= deadlineMs) break;

      if (pollIntervalMs > 0) {
        const waitMs = Math.min(pollIntervalMs, Math.max(0, deadlineMs - Date.now()));
        if (waitMs > 0) {
          await sleepAbortable(waitMs, signal);
        }
      }

      const pollSsr = await readSsrAndGate(activeHandle, 'tiktok', signal, !sawSsrScripts);
      if (pollSsr.gate.status !== 'OK') {
        return makeGateErrorResult(pollSsr.gate, [], warnings);
      }
      initialSsr = pollSsr;
      if (pollSsr.hasPostGrid === true) {
        sawTikTokPostGrid = true;
      } else if (sawTikTokPostGrid === null && pollSsr.hasPostGrid === false) {
        sawTikTokPostGrid = false;
      }
      if (pollSsr.scripts.length > 0) {
        sawSsrScripts = true;
        diagSsrScripts += pollSsr.scripts.length;
        absorbSsr(pollSsr.scripts);
      } else if (!pollSsr.title.trim()) {
        // Recover from TikTok client-side "Please wait..." interstitial reload without bypassing any gate
        await activeHandle
          .call('installInterceptor', { platform: 'tiktok' }, { timeoutMs: 10_000, signal })
          .catch(() => {});
      }

      const drained = await drainPackets(activeHandle, cursor, signal);
      cursor = drained.nextCursor;
      diagInitialPackets += drained.packets.length;
      absorbPackets(drained.packets);
    }
  } else {
    const defaultSettle = platform === 'instagram' || platform === 'tiktok' ? 2_400 : 1_800;
    const settleMs = timing?.initialSettleMs ?? defaultSettle;
    if (settleMs > 0) await sleepAbortable(settleMs, signal);

    initialSsr = await readSsrAndGate(activeHandle, platform, signal, true);
    if (initialSsr.gate.status !== 'OK') {
      return makeGateErrorResult(initialSsr.gate, [], warnings);
    }
    if (platform === 'tiktok' && initialSsr.scripts.length === 0 && !initialSsr.title.trim()) {
      const graceMs = timing?.initialSettleMs !== undefined ? timing.initialSettleMs : 3_000;
      if (graceMs > 0) await sleepAbortable(graceMs, signal);
      await activeHandle
        .call('installInterceptor', { platform }, { timeoutMs: 10_000, signal })
        .catch(() => {});
      initialSsr = await readSsrAndGate(activeHandle, platform, signal, true);
      if (initialSsr.gate.status !== 'OK') {
        return makeGateErrorResult(initialSsr.gate, [], warnings);
      }
    }

    const initialDrain = await drainPackets(activeHandle, 0, signal);
    const initialPackets = initialDrain?.packets ?? [];
    cursor = initialDrain?.nextCursor ?? 0;
    diagSsrScripts = initialSsr.scripts?.length ?? 0;
    diagInitialPackets = initialPackets.length;
    absorbSsr(initialSsr.scripts ?? []);
    absorbPackets(initialPackets);
  }

  const readMatchedSnapshot = (
    pageUrl: string,
  ): Array<ParsedFbPost | ParsedIgPost | ParsedTikTokPost> => {
    if (fbAcc) {
      const all = fbAcc.finalize();
      return mode === 'single' || mode === 'batch' ? filterPostsForTargetUrl(all, targetUrl) : all;
    }
    if (igAcc) return filterIgPostsForTarget(igAcc.finalize(), targetUrl, mode);
    if (ttAcc) return filterTikTokPostsForTarget(ttAcc.finalize(), targetUrl, mode, pageUrl);
    return [];
  };

  if (mode === 'single' || mode === 'batch') {
    let matched = readMatchedSnapshot(initialSsr.url);
    if (matched.length === 0) {
      const retryWaitMs = timing?.initialSettleMs !== undefined ? timing.initialSettleMs : 1_200;
      if (retryWaitMs > 0) await sleepAbortable(retryWaitMs, signal);
      const retrySsr = await readSsrAndGate(activeHandle, platform, signal, true);
      if (retrySsr.gate.status !== 'OK') {
        return makeGateErrorResult(retrySsr.gate, [], warnings);
      }
      const more = await drainPackets(activeHandle, cursor, signal);
      cursor = more.nextCursor;
      absorbPackets(more.packets);
      absorbSsr(retrySsr.scripts);
      matched = readMatchedSnapshot(retrySsr.url);
    }
    const posts = matched.map(toUnifiedFromParsed);
    if (posts.length === 0) {
      warnings.push(`未在数据包中解析出目标贴文 (${targetUrl})`);
    }
    onProgress?.(posts.length, `acc=${posts.length}|seen=${posts.length}|step=0`);
    return { status: 'OK', posts, warnings };
  }

  const knownIdSet = input.knownPostIds && input.knownPostIds.size > 0 ? input.knownPostIds : null;
  const knownStopThreshold = Math.max(1, Math.trunc(input.knownStopThreshold ?? 5));
  const knownCheckedIds = new Set<string>();
  let consecutiveKnownNonPinned = 0;
  let knownStopEarly = false;

  const evaluateKnownBatch = (
    postsBatch: ReadonlyArray<{ readonly postId: string; readonly isPinned?: boolean }>,
  ): void => {
    if (!knownIdSet || knownStopEarly) return;
    for (const post of postsBatch) {
      if (knownCheckedIds.has(post.postId)) continue;
      knownCheckedIds.add(post.postId);
      if (knownIdSet.has(post.postId)) {
        if (!post.isPinned) {
          consecutiveKnownNonPinned += 1;
          if (consecutiveKnownNonPinned >= knownStopThreshold) {
            knownStopEarly = true;
            break;
          }
        }
      } else if (!post.isPinned) {
        consecutiveKnownNonPinned = 0;
      }
    }
  };

  const evaluateKnownRunInFeedOrder = (
    orderedPosts: ReadonlyArray<{ readonly postId: string; readonly isPinned?: boolean }>,
  ): void => {
    if (!knownIdSet || knownStopEarly) return;
    let streak = 0;
    for (const post of orderedPosts) {
      if (knownIdSet.has(post.postId)) {
        if (!post.isPinned) {
          streak += 1;
          if (streak >= knownStopThreshold) {
            knownStopEarly = true;
            break;
          }
        }
      } else if (!post.isPinned) {
        streak = 0;
      }
    }
    consecutiveKnownNonPinned = streak;
  };

  const fbTracker = fbAcc
    ? createFbProfileCandidateTracker({
        dateFromMs,
        dateToMs,
        maxCount,
        onlyReels: Boolean(onlyReels),
      })
    : null;
  const acceptedIds = new Set<string>();
  const acceptedPosts: Array<ParsedFbPost | ParsedIgPost | ParsedTikTokPost> = [];
  let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };
  let zeroNewScrolls = 0;
  let stopEarly = false;
  let scrollStepIndex = 0;

  const getAcceptedCount = (): number =>
    fbTracker ? fbTracker.getAcceptedCount() : acceptedPosts.length;
  const isStopEarly = (): boolean =>
    knownStopEarly || (fbTracker ? fbTracker.shouldStopEarly() : stopEarly);

  const absorbFresh = (pageUrl: string, cursorAdvanced = false): number => {
    if (fbAcc && fbTracker) {
      const entries = fbAcc.finalizeEntries();
      const res = fbTracker.absorbSnapshot(entries);
      evaluateKnownRunInFeedOrder(entries.map((entry) => entry.post));
      if (
        res.newlySeenCount > 0 ||
        res.updatedExistingCount > 0 ||
        (res.acceptedCount === 0 && cursorAdvanced)
      ) {
        onProgress?.(
          res.acceptedCount,
          `acc=${res.acceptedCount}|seen=${entries.length}|step=${scrollStepIndex}`,
        );
      }
      return res.newlySeenCount + res.updatedExistingCount;
    }

    const snapshot = readMatchedSnapshot(pageUrl);
    const fresh: Array<ParsedFbPost | ParsedIgPost | ParsedTikTokPost> = [];
    for (const post of snapshot) {
      if (acceptedIds.has(post.postId)) continue;
      acceptedIds.add(post.postId);
      fresh.push(post);
    }
    if (fresh.length === 0) {
      if (acceptedPosts.length === 0 && cursorAdvanced) {
        onProgress?.(
          acceptedPosts.length,
          `acc=${acceptedPosts.length}|seen=${acceptedIds.size}|step=${scrollStepIndex}`,
        );
      }
      return 0;
    }

    evaluateKnownBatch(fresh);
    const evalRes = evaluateGenericDateWindow(fresh, dateFromMs, dateToMs, dateState);
    dateState = evalRes.state;
    for (const post of evalRes.accepted) {
      if (acceptedPosts.length >= maxCount) break;
      if (onlyReels && !isReelPost({ postType: post.postType ?? '其他', postUrl: post.postUrl })) {
        continue;
      }
      acceptedPosts.push(post);
    }
    if (evalRes.shouldStopEarly) stopEarly = true;
    onProgress?.(
      acceptedPosts.length,
      `acc=${acceptedPosts.length}|seen=${acceptedIds.size}|step=${scrollStepIndex}`,
    );
    return fresh.length;
  };

  const buildCollectedFinalPosts = (): UnifiedPostRecord[] => {
    if (fbAcc && fbTracker) {
      return fbTracker.snapshotLatest(fbAcc.finalizeEntries()).map(toUnifiedFromParsed);
    }
    const rawFinal = igAcc ? igAcc.finalize() : ttAcc ? ttAcc.finalize() : [];
    const latestById = new Map(rawFinal.map((p) => [p.postId, p]));
    return acceptedPosts.slice(0, maxCount).map((p) => {
      const updated = latestById.get(p.postId) ?? p;
      return toUnifiedFromParsed(updated);
    });
  };

  const buildConvergedPartitionedPosts = (): {
    readonly accepted: UnifiedPostRecord[];
    readonly attributionConflicts: UnifiedPostRecord[];
    readonly resolvedTargetOwnerId: string | null;
  } => {
    const rawFinalPosts = buildCollectedFinalPosts();
    if (platform === 'facebook' && mode === 'profile') {
      const resolvedTargetOwnerId = fbAcc?.getResolvedTargetOwnerId() ?? null;
      const { accepted, attributionConflicts } = partitionFacebookProfileCandidates(
        rawFinalPosts,
        targetUrl,
        resolvedTargetOwnerId,
      );
      return {
        accepted,
        attributionConflicts: attributionConflicts.map((c) => c.post),
        resolvedTargetOwnerId,
      };
    }
    return {
      accepted: rawFinalPosts,
      attributionConflicts: [],
      resolvedTargetOwnerId: null,
    };
  };

  let lastCheckpointRound = -1;
  const emitGateVerifiedCheckpoint = (round: number): void => {
    if (!onCheckpoint) return;
    const part = buildConvergedPartitionedPosts();
    if (part.accepted.length === 0 && part.attributionConflicts.length === 0) return;
    lastCheckpointRound = round;
    const cov = evaluateCrawlCoverageSummary({
      stopReason: 'timeout',
      posts: part.accepted,
      requestedDateFromMs: dateFromMs,
      requestedDateToMs: dateToMs,
    });
    onCheckpoint({
      round,
      posts: part.accepted,
      ...(part.attributionConflicts.length > 0
        ? { attributionConflicts: part.attributionConflicts }
        : {}),
      ...(part.resolvedTargetOwnerId ? { resolvedTargetOwnerId: part.resolvedTargetOwnerId } : {}),
      converged: true,
      stopReason: 'timeout',
      coverage: cov,
    });
  };

  const buildInterruptedPartialResult = (err: unknown): AdapterExtractResult | null => {
    const part = buildConvergedPartitionedPosts();
    if (part.accepted.length === 0 && part.attributionConflicts.length === 0) {
      return null;
    }
    const reasonStr =
      typeof signal.reason === 'string' && signal.reason.trim().length > 0
        ? signal.reason.trim()
        : err instanceof Error
          ? err.message
          : String(err);
    const errorCode =
      reasonStr === 'ITEM_TOTAL_TIMEOUT'
        ? 'ITEM_TOTAL_TIMEOUT'
        : reasonStr === 'ITEM_TIMEOUT'
          ? 'ITEM_TIMEOUT'
          : 'EXTRACTION_INTERRUPTED';
    const stopReason: CrawlStopReason =
      errorCode === 'ITEM_TOTAL_TIMEOUT'
        ? 'total_timeout'
        : errorCode === 'ITEM_TIMEOUT'
          ? 'timeout'
          : 'stopped';
    const coverage = evaluateCrawlCoverageSummary({
      stopReason,
      posts: part.accepted,
      requestedDateFromMs: dateFromMs,
      requestedDateToMs: dateToMs,
    });
    warnings.push(
      `采集在第 ${Math.max(0, lastCheckpointRound)} 轮后中断(${errorCode})，已保留 ${part.accepted.length} 条已过门禁可恢复候选`,
    );
    return {
      status: 'ERROR',
      partialRecoverable: true,
      posts: part.accepted,
      ...(part.resolvedTargetOwnerId ? { resolvedTargetOwnerId: part.resolvedTargetOwnerId } : {}),
      ...(part.attributionConflicts.length > 0
        ? { attributionConflicts: part.attributionConflicts }
        : {}),
      stopReason,
      coverage,
      errorCode,
      errorMessage: reasonStr || errorCode,
      warnings,
    };
  };

  const buildGateErrorForCollected = (gate: SsrAndGateResult['gate']): AdapterExtractResult => {
    const rawFinalPosts = buildCollectedFinalPosts();
    if (platform === 'facebook' && mode === 'profile') {
      const resolvedTargetOwnerId = fbAcc?.getResolvedTargetOwnerId() ?? null;
      const { accepted, attributionConflicts } = partitionFacebookProfileCandidates(
        rawFinalPosts,
        targetUrl,
        resolvedTargetOwnerId,
      );
      for (const item of attributionConflicts) {
        warnings.push(
          `归属待核对(${item.post.postId}): ${item.evaluation.message ?? '作者或链接与目标专页不一致'}`,
        );
      }
      return {
        ...makeGateErrorResult(gate, accepted, warnings),
        ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
        ...(attributionConflicts.length > 0
          ? { attributionConflicts: attributionConflicts.map((c) => c.post) }
          : {}),
      };
    }
    return makeGateErrorResult(gate, rawFinalPosts, warnings);
  };

  absorbFresh(initialSsr.url);
  emitGateVerifiedCheckpoint(0);

  let supportsAtomicScrollAndDrain = true;

  const runOneScrollAndDrain = async (
    round: number,
    nudgeBounce = false,
  ): Promise<{
    readonly gateError?: AdapterExtractResult;
    readonly added: number;
    readonly scrollY: number;
    readonly scrollHeight: number;
    readonly viewportHeight: number;
    readonly inFlightRequests: number;
  }> => {
    scrollStepIndex += 1;
    const prevCursor = cursor;
    let scrollRes: ScrollStepResult | undefined;
    let gateSsr: SsrAndGateResult | undefined;
    let more: DrainPacketsResult | undefined;
    let usedAtomicRpc = false;
    const { deltaY, waitMs } = computeScrollStepParams(round, platform, timing);

    if (supportsAtomicScrollAndDrain) {
      try {
        const atomicRes = await activeHandle.call<ScrollAndDrainStepResult>(
          'scrollAndDrainStep',
          {
            deltaY,
            waitMs,
            ...(nudgeBounce ? { nudgeBounce: true } : {}),
            platform,
            includeScripts: false,
            cursor,
          },
          { timeoutMs: 15_000, signal },
        );
        const hasAtomicShape =
          Boolean(atomicRes) &&
          typeof atomicRes === 'object' &&
          ('scroll' in atomicRes || 'drained' in atomicRes || 'ssrAndGate' in atomicRes);
        if (hasAtomicShape) {
          scrollRes = atomicRes?.scroll ?? {};
          gateSsr = atomicRes?.ssrAndGate ?? {
            url: targetUrl,
            title: '',
            gate: { status: 'OK' },
            scripts: [],
          };
          more = atomicRes?.drained ?? { packets: [], nextCursor: cursor };
          usedAtomicRpc = true;
        } else {
          supportsAtomicScrollAndDrain = false;
        }
      } catch (err) {
        if (signal.aborted || !isUnsupportedScrollAndDrainError(err)) {
          throw err;
        }
        supportsAtomicScrollAndDrain = false;
      }
    }

    if (!usedAtomicRpc) {
      scrollRes = await humanizedScrollStep(
        activeHandle,
        signal,
        round,
        platform,
        timing,
        nudgeBounce,
      );
      gateSsr = await readSsrAndGate(activeHandle, platform, signal, false);
    }

    const resScrollY =
      typeof scrollRes?.scrollY === 'number' && Number.isFinite(scrollRes.scrollY)
        ? scrollRes.scrollY
        : diagScrollY;
    const resScrollHeight =
      typeof scrollRes?.scrollHeight === 'number' && Number.isFinite(scrollRes.scrollHeight)
        ? scrollRes.scrollHeight
        : 0;
    const resViewportHeight =
      typeof scrollRes?.viewportHeight === 'number' && Number.isFinite(scrollRes.viewportHeight)
        ? scrollRes.viewportHeight
        : 0;
    const resInFlight =
      typeof scrollRes?.inFlightRequests === 'number' && Number.isFinite(scrollRes.inFlightRequests)
        ? Math.max(0, Math.trunc(scrollRes.inFlightRequests))
        : 0;
    if (typeof scrollRes?.scrollY === 'number' && Number.isFinite(scrollRes.scrollY)) {
      diagScrollY = scrollRes.scrollY;
    }

    if (!gateSsr || gateSsr.gate.status !== 'OK') {
      return {
        gateError: buildGateErrorForCollected(
          gateSsr?.gate ?? { status: 'VERIFICATION_REQUIRED', reason: '页面门禁异常' },
        ),
        added: 0,
        scrollY: resScrollY,
        scrollHeight: resScrollHeight,
        viewportHeight: resViewportHeight,
        inFlightRequests: resInFlight,
      };
    }

    const drained = more ?? (await drainPackets(activeHandle, cursor, signal));
    cursor = drained.nextCursor;
    const cursorAdvanced = cursor > prevCursor || drained.packets.length > 0;
    diagScrollPackets += drained.packets.length;
    absorbPackets(drained.packets);
    if (platform === 'tiktok' && gateSsr.hasPostGrid === true) {
      sawTikTokPostGrid = true;
    }
    const added = absorbFresh(gateSsr.url, cursorAdvanced);
    if (
      usedAtomicRpc &&
      waitMs > 0 &&
      !isStopEarly() &&
      getAcceptedCount() < maxCount &&
      !signal.aborted
    ) {
      await sleepAbortable(waitMs, signal);
    }
    return {
      added,
      scrollY: resScrollY,
      scrollHeight: resScrollHeight,
      viewportHeight: resViewportHeight,
      inFlightRequests: resInFlight,
    };
  };

  // For IG profile when passive ig_graphql missed the warm-cache initial request (0 initial posts),
  // go straight to deterministic DOM link -> same-origin SSR fetch instead of burning 4 empty scrolls first.
  let finalStopReason: CrawlStopReason = 'exhausted';
  const skipPreFallbackScroll = platform === 'instagram' && acceptedPosts.length === 0;
  if (!skipPreFallbackScroll) {
    const safePagesCap = Math.max(1, Math.trunc(input.maxRounds ?? DEFAULT_SAFE_PAGES_PER_ROUND));
    const minScrollRounds = platform === 'facebook' ? 12 : 8;
    const rawMaxScrollRounds = Math.min(
      250,
      Math.max(minScrollRounds, Math.ceil(maxCount / 2) + 8),
    );
    const maxScrollRounds =
      platform === 'facebook' ? Math.min(rawMaxScrollRounds, safePagesCap) : rawMaxScrollRounds;
    const maxZeroNewScrolls = platform === 'facebook' ? 5 : 4;
    let prevScrollY = -1;
    let prevScrollHeight = 0;
    let inFlightGraceUsed = 0;
    let hitScrollCap = true;
    const fbFeedKind = resolveFbGraphqlFeedKind(platform, mode, targetUrl);
    let fbGraphqlSupported = fbFeedKind !== null;
    let fbGraphqlAttempted = false;
    let consecutiveEmpty200 = 0;
    for (let round = 0; round < maxScrollRounds; round++) {
      const hasMore = igAcc
        ? igAcc.hasNextPage() !== false
        : ttAcc
          ? ttAcc.hasMore() !== false
          : true;
      if (signal.aborted) {
        hitScrollCap = false;
        finalStopReason =
          signal.reason === 'ITEM_TOTAL_TIMEOUT'
            ? 'total_timeout'
            : signal.reason === 'ITEM_TIMEOUT'
              ? 'timeout'
              : 'stopped';
        break;
      }
      if (isStopEarly()) {
        hitScrollCap = false;
        finalStopReason = knownStopEarly ? 'no_new_early_stop' : 'date_boundary';
        break;
      }
      if (getAcceptedCount() >= maxCount) {
        hitScrollCap = false;
        finalStopReason = 'max_count_cap';
        break;
      }
      if (!hasMore) {
        hitScrollCap = false;
        finalStopReason = 'exhausted';
        break;
      }

      let interruptedResult: AdapterExtractResult | null = null;
      try {
        const step = await runOneScrollAndDrain(
          round,
          platform === 'facebook' && zeroNewScrolls > 0,
        );
        if (step.gateError) return step.gateError;
        if (step.added > 0) {
          zeroNewScrolls = 0;
          inFlightGraceUsed = 0;
          consecutiveEmpty200 = 0;
          input.onPageOutcome?.({
            pagesDelta: 1,
            postsCapturedDelta: step.added,
            isEmpty200: false,
          });
          emitGateVerifiedCheckpoint(round + 1);
        } else {
          const domGrew = prevScrollHeight > 0 && step.scrollHeight > prevScrollHeight + 80;
          const inFlight = step.inFlightRequests > 0;
          if (inFlight && inFlightGraceUsed < 6) {
            inFlightGraceUsed += 1;
          } else if (!domGrew) {
            const nearBottom =
              step.scrollHeight <= 0 ||
              step.scrollY + Math.max(step.viewportHeight, 600) >= step.scrollHeight - 600;
            const scrollAdvanced =
              prevScrollY < 0 ? step.scrollY > 0 : step.scrollY > prevScrollY + 40;
            if (nearBottom || !scrollAdvanced) {
              zeroNewScrolls += 1;
            }
          }
        }
        if (step.scrollY > prevScrollY) {
          prevScrollY = step.scrollY;
        }
        if (step.scrollHeight > prevScrollHeight) {
          prevScrollHeight = step.scrollHeight;
        }

        if (
          fbGraphqlSupported &&
          fbFeedKind !== null &&
          !fbGraphqlAttempted &&
          round <= 1 &&
          !isStopEarly() &&
          getAcceptedCount() < maxCount &&
          !signal.aborted
        ) {
          const readTplMethod =
            fbFeedKind === 'timeline' ? 'readFbTimelineTemplate' : 'readFbGraphqlTemplate';
          const fetchPageMethod =
            fbFeedKind === 'timeline' ? 'fetchFbTimelineCursorPage' : 'fetchFbGraphqlCursorPage';
          const pageBatchSize = fbFeedKind === 'reels' ? 10 : fbFeedKind === 'group' ? 3 : 5;
          let tplStatus: FbTimelineTemplateStatus | null = null;
          try {
            tplStatus = await activeHandle.call<FbTimelineTemplateStatus>(
              readTplMethod,
              fbFeedKind === 'timeline' ? {} : { kind: fbFeedKind },
              { timeoutMs: 5_000, signal },
            );
          } catch (tplErr) {
            if (signal.aborted) {
              const partial = buildInterruptedPartialResult(tplErr);
              if (partial) return partial;
              throw tplErr;
            }
            fbGraphqlSupported = false;
          }

          if (tplStatus?.ready === true) {
            fbGraphqlAttempted = true;
            let gqlCursor: string | null = null;
            const beforeTimeSec = dateToMs !== null ? Math.floor(dateToMs / 1000) : null;
            const afterTimeSec =
              dateFromMs !== null ? Math.floor(dateFromMs / 1000) - 86_400 : null;
            const maxGqlPages = safePagesCap;
            let gqlDone = false;

            try {
              for (let gqlIdx = 0; gqlIdx < maxGqlPages; gqlIdx += 1) {
                if (signal.aborted) {
                  hitScrollCap = false;
                  finalStopReason =
                    signal.reason === 'ITEM_TOTAL_TIMEOUT'
                      ? 'total_timeout'
                      : signal.reason === 'ITEM_TIMEOUT'
                        ? 'timeout'
                        : 'stopped';
                  gqlDone = true;
                  break;
                }
                if (isStopEarly()) {
                  hitScrollCap = false;
                  finalStopReason = knownStopEarly ? 'no_new_early_stop' : 'date_boundary';
                  gqlDone = true;
                  break;
                }
                if (getAcceptedCount() >= maxCount) {
                  hitScrollCap = false;
                  finalStopReason = 'max_count_cap';
                  gqlDone = true;
                  break;
                }

                const gqlWaitMs =
                  timing?.scrollWaitMs !== undefined
                    ? Math.max(0, Math.trunc(timing.scrollWaitMs))
                    : jitteredInt(1_600, 2_600);
                await sleepAbortable(gqlWaitMs, signal);

                const gqlGate = await readSsrAndGate(activeHandle, 'facebook', signal, false);
                if (gqlGate.gate.status !== 'OK') {
                  return buildGateErrorForCollected(gqlGate.gate);
                }

                const gqlRes: FbTimelineCursorPageRpcResult | null | undefined =
                  await activeHandle.call<FbTimelineCursorPageRpcResult>(
                    fetchPageMethod,
                    {
                      ...(fbFeedKind === 'timeline' ? {} : { kind: fbFeedKind }),
                      cursor: gqlCursor,
                      count: pageBatchSize,
                      beforeTimeSec,
                      afterTimeSec,
                    },
                    { timeoutMs: 25_000, signal },
                  );
                const gqlPackets = gqlRes?.packets ?? [];
                const nextCursor: string | null = gqlRes?.pageInfo?.endCursor ?? null;
                if (!gqlRes?.ok) {
                  // Seamless fallback to DOM scroll loop without losing accepted posts
                  zeroNewScrolls = 0;
                  break;
                }
                if (gqlPackets.length === 0 && !nextCursor) {
                  consecutiveEmpty200 += 1;
                  input.onPageOutcome?.({
                    pagesDelta: 1,
                    postsCapturedDelta: 0,
                    isEmpty200: true,
                    throttleReason: 'FB_GRAPHQL_EMPTY_200',
                  });
                  if (consecutiveEmpty200 >= 2) {
                    warnings.push('连续 2 次空响应 200，触发温和冷却保护并交出载体');
                    hitScrollCap = false;
                    finalStopReason = 'exhausted';
                    gqlDone = true;
                    break;
                  }
                  if (gqlIdx + 1 < maxGqlPages) {
                    const emptyRetryPauseMs =
                      timing?.scrollWaitMs !== undefined
                        ? Math.max(0, Math.trunc(timing.scrollWaitMs))
                        : jitteredInt(900, 1_500);
                    await sleepAbortable(emptyRetryPauseMs, signal);
                    continue;
                  }
                  zeroNewScrolls = 0;
                  break;
                }

                scrollStepIndex += 1;
                diagScrollPackets += gqlPackets.length;
                absorbPackets(gqlPackets);
                const gqlAdded = absorbFresh(
                  gqlGate.url,
                  gqlPackets.length > 0 || Boolean(nextCursor),
                );
                if (gqlAdded > 0) {
                  consecutiveEmpty200 = 0;
                  zeroNewScrolls = 0;
                  input.onPageOutcome?.({
                    pagesDelta: 1,
                    postsCapturedDelta: gqlAdded,
                    isEmpty200: false,
                  });
                  emitGateVerifiedCheckpoint(scrollStepIndex);
                } else if (!nextCursor && getAcceptedCount() === 0 && gqlRes.empty200 === true) {
                  consecutiveEmpty200 += 1;
                  input.onPageOutcome?.({
                    pagesDelta: 1,
                    postsCapturedDelta: 0,
                    isEmpty200: true,
                    throttleReason: 'FB_GRAPHQL_EMPTY_200',
                  });
                  if (consecutiveEmpty200 >= 2) {
                    warnings.push('连续 2 次空响应 200，触发温和冷却保护并交出载体');
                    hitScrollCap = false;
                    finalStopReason = 'exhausted';
                    gqlDone = true;
                    break;
                  }
                  if (gqlIdx + 1 < maxGqlPages) {
                    const emptyRetryPauseMs =
                      timing?.scrollWaitMs !== undefined
                        ? Math.max(0, Math.trunc(timing.scrollWaitMs))
                        : jitteredInt(900, 1_500);
                    await sleepAbortable(emptyRetryPauseMs, signal);
                    continue;
                  }
                } else {
                  input.onPageOutcome?.({
                    pagesDelta: 1,
                    postsCapturedDelta: 0,
                    isEmpty200: false,
                  });
                }

                if (isStopEarly()) {
                  hitScrollCap = false;
                  finalStopReason = knownStopEarly ? 'no_new_early_stop' : 'date_boundary';
                  gqlDone = true;
                  break;
                }
                if (getAcceptedCount() >= maxCount) {
                  hitScrollCap = false;
                  finalStopReason = 'max_count_cap';
                  gqlDone = true;
                  break;
                }
                if (gqlRes.pageInfo?.hasNextPage !== true || !nextCursor) {
                  hitScrollCap = false;
                  finalStopReason = 'exhausted';
                  gqlDone = true;
                  break;
                }
                if (gqlIdx + 1 >= maxGqlPages) {
                  emitGateVerifiedCheckpoint(scrollStepIndex);
                  warnings.push(`达到单轮安全分页上限 (${maxGqlPages} 页)，已保存检查点并结束本轮`);
                  hitScrollCap = false;
                  finalStopReason = 'scroll_cap';
                  gqlDone = true;
                  break;
                }
                gqlCursor = nextCursor;
              }
              if (!gqlDone && gqlCursor) {
                // Reached maxGqlPages cap cleanly or fell back to DOM scroll
                zeroNewScrolls = 0;
              }
            } catch (gqlErr) {
              if (signal.aborted) {
                const partial = buildInterruptedPartialResult(gqlErr);
                if (partial) return partial;
                throw gqlErr;
              }
              // Fall back cleanly to DOM scroll on unexpected cursor RPC error
              zeroNewScrolls = 0;
            }
            if (gqlDone) {
              break;
            }
          }
        }
      } catch (scrollErr) {
        if (signal.aborted) {
          interruptedResult = buildInterruptedPartialResult(scrollErr);
          if (interruptedResult) return interruptedResult;
        }
        throw scrollErr;
      }
      if (zeroNewScrolls >= maxZeroNewScrolls) {
        hitScrollCap = false;
        finalStopReason = dateFromMs !== null ? 'no_new_early_stop' : 'exhausted';
        break;
      }
    }
    if (hitScrollCap) {
      finalStopReason = knownStopEarly
        ? 'no_new_early_stop'
        : isStopEarly()
          ? 'date_boundary'
          : getAcceptedCount() >= maxCount
            ? 'max_count_cap'
            : 'scroll_cap';
    }
  }

  if (signal.aborted) {
    const partial = buildInterruptedPartialResult(signal.reason ?? 'ABORTED');
    if (partial) return partial;
    throw Error(typeof signal.reason === 'string' ? signal.reason : 'ABORTED');
  }

  // Deterministic IG profile DOM -> same-origin SSR shortcode fallback when passive capture has < maxCount
  if (
    platform === 'instagram' &&
    mode === 'profile' &&
    !signal.aborted &&
    !stopEarly &&
    acceptedPosts.length < maxCount
  ) {
    const domRes = await enrichIgProfileFromDomLinks({
      targetUrl,
      dateFromMs,
      dateToMs,
      maxCount,
      onlyReels: Boolean(onlyReels),
      handle: activeHandle,
      signal,
      ...(onProgress ? { onProgress } : {}),
      ...(navigateToTarget ? { navigateToTarget } : {}),
      ...(timing ? { timing } : {}),
      acceptedIds,
      acceptedPosts: acceptedPosts as ParsedIgPost[],
      dateState,
      stopEarly,
      warnings,
      sleepAbortable,
      readGateOnly: async () => {
        const res = await readSsrAndGate(activeHandle, 'instagram', signal, false);
        return { gate: res.gate, url: res.url };
      },
      readFullSsrOnHandle: async (h) => {
        const res = await readSsrAndGate(h, 'instagram', signal, true);
        return { gate: res.gate, url: res.url, scripts: res.scripts };
      },
      drainPacketsOnHandle: (h, c) => drainPackets(h, c, signal),
      scrollAndDrainPassive: async (round) => {
        const step = await runOneScrollAndDrain(round);
        return {
          ...(step.gateError ? { gateError: step.gateError } : {}),
          passiveAdded: step.added,
        };
      },
      makeGateErrorResult,
      toUnifiedFromParsed,
    });
    diagDomLinks = domRes.domLinksCount;
    dateState = domRes.dateState;
    stopEarly = domRes.stopEarly;
    if (domRes.gateError) return domRes.gateError;
  }

  const rawFinalPosts = buildCollectedFinalPosts();

  if (platform === 'facebook' && mode === 'profile') {
    const resolvedTargetOwnerId = fbAcc?.getResolvedTargetOwnerId() ?? null;
    const { accepted, attributionConflicts } = partitionFacebookProfileCandidates(
      rawFinalPosts,
      targetUrl,
      resolvedTargetOwnerId,
    );
    for (const item of attributionConflicts) {
      warnings.push(
        `归属待核对(${item.post.postId}): ${item.evaluation.message ?? '作者或链接与目标专页不一致'}`,
      );
    }
    if (accepted.length === 0 && attributionConflicts.length === 0) {
      const diagSuffix = `(patched=${diagPatched}, bufferedCount=${diagBufferedCount}, ssrScripts=${diagSsrScripts}, initialPackets=${diagInitialPackets}, scrollPackets=${diagScrollPackets}, scrollY=${diagScrollY}, domLinks=${diagDomLinks})`;
      warnings.push(`未在 ${platform} 主页中解析出符合条件的贴文 (${targetUrl}) ${diagSuffix}`);
    }
    const finalCoverage = evaluateCrawlCoverageSummary({
      stopReason: finalStopReason,
      posts: accepted,
      requestedDateFromMs: dateFromMs,
      requestedDateToMs: dateToMs,
    });
    return {
      status: 'OK',
      posts: accepted,
      ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
      ...(attributionConflicts.length > 0
        ? { attributionConflicts: attributionConflicts.map((c) => c.post) }
        : {}),
      stopReason: finalStopReason,
      coverage: finalCoverage,
      warnings,
    };
  }

  if (rawFinalPosts.length === 0) {
    const diagSuffix = `(patched=${diagPatched}, bufferedCount=${diagBufferedCount}, ssrScripts=${diagSsrScripts}, initialPackets=${diagInitialPackets}, scrollPackets=${diagScrollPackets}, scrollY=${diagScrollY}, domLinks=${diagDomLinks})`;
    if (platform === 'tiktok' && mode === 'profile') {
      warnings.push(
        sawTikTokPostGrid === false
          ? `TikTok 页面水合超时或未触发 item_list（未渲染视频网格） (${targetUrl}) ${diagSuffix}`
          : `TikTok 页面水合超时或未触发 item_list (${targetUrl}) ${diagSuffix}`,
      );
    } else {
      warnings.push(`未在 ${platform} 主页中解析出符合条件的贴文 (${targetUrl}) ${diagSuffix}`);
    }
  }
  return {
    status: 'OK',
    posts: rawFinalPosts,
    stopReason: finalStopReason,
    coverage: evaluateCrawlCoverageSummary({
      stopReason: finalStopReason,
      posts: rawFinalPosts,
      requestedDateFromMs: dateFromMs,
      requestedDateToMs: dateToMs,
    }),
    warnings,
  };
}
