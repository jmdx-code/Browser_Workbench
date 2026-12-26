import type {
  PluginTabWorkerHandle,
  UnifiedPostRecord,
} from '../../../../src/shared/plugin-sdk.js';
import type { AdapterExtractResult, TabWorkerTimingOptions } from './adapter.js';
import { evaluateGenericDateWindow, type DateWindowState } from './shared-helpers.js';
import {
  extractYtBrowseContinuationToken,
  extractYtChannelListCandidates,
  extractYtVideoIdFromUrl,
  normalizeYtTargetUrl,
  parseYtWatchPayloads,
  stubToUnifiedFallbackRecord,
  type YtChannelCandidateStub,
} from './yt-packet-parser.js';
import { isReelPost, type ExportMode } from '../types.js';

const DAY_MS = 86_400_000;

export interface YtGateSummary {
  readonly status: 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';
  readonly reason?: string;
}

export interface YtSsrAndGateResult {
  readonly url: string;
  readonly title: string;
  readonly gate: YtGateSummary;
  readonly scripts: readonly string[];
}

export interface YtDrainPacketsResult {
  readonly packets: ReadonlyArray<{
    readonly seq: number;
    readonly url: string;
    readonly status: number;
    readonly rawText: string;
  }>;
  readonly nextCursor: number;
}

interface FetchYtWatchDataResult {
  readonly ok: boolean;
  readonly status: number;
  readonly url: string;
  readonly gate: YtGateSummary;
  readonly ytPlayer: unknown;
  readonly ytInitialData: unknown;
}

interface YtInnertubeResolveUrlResult {
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateSummary;
  readonly browseId: string | null;
  readonly params: string | null;
  readonly canonicalBaseUrl: string | null;
  readonly errorCode?: string;
}

interface YtInnertubeBrowseResult {
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateSummary;
  readonly payload: unknown;
  readonly continuationToken: string | null;
  readonly errorCode?: string;
}

interface YtInnertubePlayerResult {
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateSummary;
  readonly ytPlayer: unknown;
  readonly hasCaptions?: boolean;
  readonly errorCode?: string;
}

interface YtInnertubeNextResult {
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateSummary;
  readonly payload: unknown;
  readonly errorCode?: string;
}

interface YtInnertubeReelWatchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly gate: YtGateSummary;
  readonly ytPlayer: unknown;
  readonly payload: unknown;
  readonly errorCode?: string;
}

export interface YtTabWorkerExtractDeps {
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly handle: PluginTabWorkerHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number) => void;
  readonly navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>;
  readonly timing?: TabWorkerTimingOptions;
  readonly sleepAbortable: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly readSsrAndGate: (
    handle: PluginTabWorkerHandle,
    platform: 'youtube',
    signal: AbortSignal,
    includeScripts?: boolean,
  ) => Promise<YtSsrAndGateResult>;
  readonly drainPackets: (
    handle: PluginTabWorkerHandle,
    cursor: number,
    signal: AbortSignal,
  ) => Promise<YtDrainPacketsResult>;
  readonly scrollStep: (
    handle: PluginTabWorkerHandle,
    deltaY: number,
    waitMs: number,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly humanizedScrollStep: (
    handle: PluginTabWorkerHandle,
    signal: AbortSignal,
    round: number,
  ) => Promise<void>;
  readonly makeGateErrorResult: (
    gate: YtGateSummary,
    posts: UnifiedPostRecord[],
    warnings: string[],
  ) => AdapterExtractResult;
}

interface YtEnrichBatchState {
  acceptedPosts: UnifiedPostRecord[];
  dateState: DateWindowState;
  innertubePlayerSupported: boolean;
  watchFetchSupported: boolean;
  detailRequestCount: number;
  processedCount: number;
  stoppedEarly: boolean;
}

function jitteredInt(min: number, max: number): number {
  const lo = Math.max(0, Math.trunc(min));
  const hi = Math.max(lo, Math.trunc(max));
  if (hi <= 0) return 0;
  if (lo === hi) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function resolveYtRequestDelayMs(timing?: TabWorkerTimingOptions): number {
  const min = timing?.ytRequestDelayMinMs ?? 250;
  const max = timing?.ytRequestDelayMaxMs ?? Math.max(min, 500);
  return jitteredInt(min, max);
}

function isMethodUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNKNOWN_METHOD') || msg.includes('Missing mock method');
}

function urlsPointToSamePath(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (
      ua.origin.toLowerCase() === ub.origin.toLowerCase() &&
      ua.pathname.replace(/\/+$/, '') === ub.pathname.replace(/\/+$/, '') &&
      ua.search === ub.search
    );
  } catch {
    return a.trim() === b.trim();
  }
}

async function fetchYtStage2Comments(params: {
  readonly handle: PluginTabWorkerHandle;
  readonly videoId: string;
  readonly isShort: boolean;
  readonly signal: AbortSignal;
}): Promise<{
  readonly gate: YtGateSummary;
  readonly payload: unknown;
  readonly rawPacketSource: string;
}> {
  const { handle, videoId, isShort, signal } = params;
  if (isShort) {
    try {
      const reelRes = await handle.call<YtInnertubeReelWatchResult>(
        'ytInnertubeReelWatch',
        { videoId, disablePlayerResponse: true },
        { timeoutMs: 20_000, signal },
      );
      if (reelRes?.gate && reelRes.gate.status !== 'OK') {
        return { gate: reelRes.gate, payload: null, rawPacketSource: 'yt_innertube_reel_watch' };
      }
      if (reelRes?.ok && reelRes.payload) {
        return {
          gate: { status: 'OK' },
          payload: reelRes.payload,
          rawPacketSource: 'yt_innertube_reel_watch',
        };
      }
    } catch {
      // Fall through to /next below
    }
  }

  try {
    const nextRes = await handle.call<YtInnertubeNextResult>(
      'ytInnertubeNext',
      { videoId },
      { timeoutMs: 20_000, signal },
    );
    if (nextRes?.gate && nextRes.gate.status !== 'OK') {
      return { gate: nextRes.gate, payload: null, rawPacketSource: 'yt_innertube_next' };
    }
    if (nextRes?.ok && nextRes.payload) {
      return {
        gate: { status: 'OK' },
        payload: nextRes.payload,
        rawPacketSource: 'yt_innertube_next',
      };
    }
  } catch {
    // Stage 2 is best-effort for commentsCount; keep Stage 1 player record intact
  }

  return { gate: { status: 'OK' }, payload: null, rawPacketSource: 'yt_innertube_player' };
}

async function tryExtractYtSingleViaInnertube(
  deps: YtTabWorkerExtractDeps,
  warnings: string[],
): Promise<{ readonly handled: boolean; readonly result?: AdapterExtractResult }> {
  const { mode, targetUrl, handle, signal, onProgress, timing } = deps;
  const videoId = extractYtVideoIdFromUrl(targetUrl);
  if (!videoId) return { handled: false };

  let playerRes: YtInnertubePlayerResult;
  try {
    playerRes = await handle.call<YtInnertubePlayerResult>(
      'ytInnertubePlayer',
      { videoId },
      { timeoutMs: 20_000, signal },
    );
  } catch {
    return { handled: false };
  }

  if (playerRes?.gate && playerRes.gate.status !== 'OK') {
    return { handled: true, result: deps.makeGateErrorResult(playerRes.gate, [], warnings) };
  }
  if (!playerRes?.ok || !playerRes.ytPlayer) {
    return { handled: false };
  }

  let post = parseYtWatchPayloads({
    ytPlayer: playerRes.ytPlayer,
    ytInitialData: null,
    targetUrl,
    mode,
    sourceUrl: targetUrl,
    rawPacketSource: 'yt_innertube_player',
  });
  if (!post) return { handled: false };

  if (post.commentsCount === null) {
    const delayMs = resolveYtRequestDelayMs(timing);
    if (delayMs > 0) await deps.sleepAbortable(delayMs, signal);

    const isShort = post.postType === '短视频' || targetUrl.includes('/shorts/');
    const stage2 = await fetchYtStage2Comments({ handle, videoId, isShort, signal });
    if (stage2.gate.status !== 'OK') {
      return { handled: true, result: deps.makeGateErrorResult(stage2.gate, [post], warnings) };
    }
    if (stage2.payload) {
      const enriched = parseYtWatchPayloads({
        ytPlayer: playerRes.ytPlayer,
        ytInitialData: null,
        nextPayloads: [stage2.payload],
        targetUrl,
        mode,
        sourceUrl: targetUrl,
        rawPacketSource: stage2.rawPacketSource,
      });
      if (enriched) post = enriched;
    }
  }

  onProgress?.(1);
  return { handled: true, result: { status: 'OK', posts: [post], warnings } };
}

async function processYtCandidateBatch(params: {
  readonly deps: YtTabWorkerExtractDeps;
  readonly activeHandle: PluginTabWorkerHandle;
  readonly stubs: readonly YtChannelCandidateStub[];
  readonly candidateTargetLimit: number;
  readonly earlyStopThreshold: number;
  readonly state: YtEnrichBatchState;
  readonly warnings: string[];
}): Promise<AdapterExtractResult | null> {
  const { deps, activeHandle, stubs, candidateTargetLimit, earlyStopThreshold, state, warnings } =
    params;
  const {
    mode,
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    minLikes,
    onlyReels,
    signal,
    onProgress,
    timing,
  } = deps;

  for (const stub of stubs) {
    if (
      signal.aborted ||
      state.stoppedEarly ||
      state.acceptedPosts.length >= maxCount ||
      state.processedCount >= candidateTargetLimit
    ) {
      break;
    }
    state.processedCount += 1;

    // Coarse pre-skip for regular videos whose relative timestamp is clearly older than dateFromMs - 7 days
    if (
      dateFromMs !== null &&
      stub.approxPublishedAtEpochMs !== null &&
      stub.approxPublishedAtEpochMs < dateFromMs - 7 * DAY_MS
    ) {
      state.dateState = {
        consecutiveOlderNonPinned: state.dateState.consecutiveOlderNonPinned + 1,
      };
      if (state.dateState.consecutiveOlderNonPinned >= 3) {
        state.stoppedEarly = true;
        break;
      }
      continue;
    }

    if (state.detailRequestCount > 0) {
      const delayMs = resolveYtRequestDelayMs(timing);
      if (delayMs > 0) await deps.sleepAbortable(delayMs, signal);
    }
    state.detailRequestCount += 1;

    // Stage 1: Ultra-lean POST /youtubei/v1/player (~7 KB / ~195 ms)
    let stage1Player: unknown = null;
    let record: UnifiedPostRecord | null = null;
    let usedInnertubeStage1 = false;

    if (state.innertubePlayerSupported) {
      try {
        const playerRes = await activeHandle.call<YtInnertubePlayerResult>(
          'ytInnertubePlayer',
          { videoId: stub.videoId },
          { timeoutMs: 20_000, signal },
        );
        if (playerRes?.gate && playerRes.gate.status !== 'OK') {
          return deps.makeGateErrorResult(playerRes.gate, state.acceptedPosts, warnings);
        }
        if (playerRes?.ok && playerRes.ytPlayer) {
          stage1Player = playerRes.ytPlayer;
          record = parseYtWatchPayloads({
            ytPlayer: playerRes.ytPlayer,
            ytInitialData: null,
            targetUrl: stub.postUrl,
            mode,
            sourceUrl: targetUrl,
            rawPacketSource: 'yt_innertube_player',
          });
          usedInnertubeStage1 = record !== null;
        } else if (playerRes?.errorCode === 'YTCFG_UNAVAILABLE') {
          state.innertubePlayerSupported = false;
        }
      } catch (err) {
        if (isMethodUnsupportedError(err)) {
          state.innertubePlayerSupported = false;
        }
      }
    }

    // Fallback to HTML watch fetch ONLY if Innertube Stage 1 failed or is unavailable
    if (!record && state.watchFetchSupported) {
      const watchPath = stub.isShort
        ? `/shorts/${encodeURIComponent(stub.videoId)}`
        : `/watch?v=${encodeURIComponent(stub.videoId)}`;
      try {
        const detail = await activeHandle.call<FetchYtWatchDataResult>(
          'fetchYtWatchData',
          { path: watchPath },
          { timeoutMs: 20_000, signal },
        );
        if (detail?.gate && detail.gate.status !== 'OK') {
          return deps.makeGateErrorResult(detail.gate, state.acceptedPosts, warnings);
        }
        if (detail?.ok && (detail.ytPlayer || detail.ytInitialData)) {
          record = parseYtWatchPayloads({
            ytPlayer: detail.ytPlayer,
            ytInitialData: detail.ytInitialData,
            targetUrl: stub.postUrl,
            mode,
            sourceUrl: targetUrl,
            rawPacketSource: 'yt_watch_tab_fetch',
          });
        }
      } catch (err) {
        if (isMethodUnsupportedError(err)) {
          state.watchFetchSupported = false;
        }
      }
    }

    if (!record) {
      record = stubToUnifiedFallbackRecord(stub, mode, targetUrl);
    }

    // Apply date window + early-stop IMMEDIATELY after Stage 1 BEFORE Stage 2!
    const evalRes = evaluateGenericDateWindow(
      [{ ...record, isPinned: false }],
      dateFromMs,
      dateToMs,
      state.dateState,
      earlyStopThreshold,
    );
    state.dateState = evalRes.state;
    if (evalRes.shouldStopEarly) {
      state.stoppedEarly = true;
    }
    if (evalRes.accepted.length === 0) {
      if (state.stoppedEarly) break;
      continue;
    }

    const acceptedItem = evalRes.accepted[0];
    if (!acceptedItem) continue;
    const { isPinned: _drop, ...cleanRecord } = acceptedItem;

    // Apply onlyReels and minLikes IMMEDIATELY after Stage 1 BEFORE Stage 2!
    if (onlyReels && !isReelPost(cleanRecord)) {
      if (state.stoppedEarly) break;
      continue;
    }
    if (minLikes > 0 && cleanRecord.likesCount !== null && cleanRecord.likesCount < minLikes) {
      if (state.stoppedEarly) break;
      continue;
    }

    let finalRecord: UnifiedPostRecord = cleanRecord;

    // Stage 2 (ONLY for accepted in-window videos): fetch commentsCount via /reel_item_watch or /next
    if (usedInnertubeStage1 && finalRecord.commentsCount === null) {
      const stage2Delay = resolveYtRequestDelayMs(timing);
      if (stage2Delay > 0) await deps.sleepAbortable(stage2Delay, signal);

      const isShortVideo = finalRecord.postType === '短视频' || stub.isShort;
      const stage2 = await fetchYtStage2Comments({
        handle: activeHandle,
        videoId: stub.videoId,
        isShort: isShortVideo,
        signal,
      });
      if (stage2.gate.status !== 'OK') {
        return deps.makeGateErrorResult(stage2.gate, state.acceptedPosts, warnings);
      }
      if (stage2.payload) {
        const merged = parseYtWatchPayloads({
          ytPlayer: stage1Player,
          ytInitialData: null,
          nextPayloads: [stage2.payload],
          targetUrl: stub.postUrl,
          mode,
          sourceUrl: targetUrl,
          rawPacketSource: stage2.rawPacketSource,
        });
        if (merged) {
          finalRecord = merged;
        }
      }
    }

    state.acceptedPosts.push(finalRecord);
    onProgress?.(state.acceptedPosts.length);
    if (state.stoppedEarly) break;
  }

  return null;
}

async function tryExtractYtProfileViaInnertube(
  deps: YtTabWorkerExtractDeps,
  normalizedUrl: string,
  warnings: string[],
): Promise<{ readonly handled: boolean; readonly result?: AdapterExtractResult }> {
  const { targetUrl, dateFromMs, maxCount, handle, signal, timing } = deps;

  let resolveRes: YtInnertubeResolveUrlResult;
  try {
    resolveRes = await handle.call<YtInnertubeResolveUrlResult>(
      'ytInnertubeResolveUrl',
      { url: normalizedUrl },
      { timeoutMs: 20_000, signal },
    );
  } catch {
    return { handled: false };
  }

  if (resolveRes?.gate && resolveRes.gate.status !== 'OK') {
    return { handled: true, result: deps.makeGateErrorResult(resolveRes.gate, [], warnings) };
  }
  if (!resolveRes?.ok || !resolveRes.browseId) {
    return { handled: false };
  }

  let firstBrowse: YtInnertubeBrowseResult;
  try {
    firstBrowse = await handle.call<YtInnertubeBrowseResult>(
      'ytInnertubeBrowse',
      {
        browseId: resolveRes.browseId,
        ...(resolveRes.params ? { params: resolveRes.params } : {}),
      },
      { timeoutMs: 25_000, signal },
    );
  } catch {
    return { handled: false };
  }

  if (firstBrowse?.gate && firstBrowse.gate.status !== 'OK') {
    return { handled: true, result: deps.makeGateErrorResult(firstBrowse.gate, [], warnings) };
  }
  if (!firstBrowse?.ok || !firstBrowse.payload) {
    return { handled: false };
  }

  let channelMeta = { authorId: '', authorName: '' };
  const seenVideoIds = new Set<string>();
  const extractFreshStubs = (payload: unknown): YtChannelCandidateStub[] => {
    const parsed = extractYtChannelListCandidates(payload, channelMeta, targetUrl);
    channelMeta = parsed.channelMeta;
    const fresh: YtChannelCandidateStub[] = [];
    for (const c of parsed.candidates) {
      if (!seenVideoIds.has(c.videoId)) {
        seenVideoIds.add(c.videoId);
        fresh.push(c);
      }
    }
    return fresh;
  };

  const firstStubs = extractFreshStubs(firstBrowse.payload);
  if (firstStubs.length === 0 && !channelMeta.authorId) {
    return { handled: false };
  }

  const isShortsListing =
    normalizedUrl.toLowerCase().includes('/shorts') ||
    (firstStubs.length > 0 && firstStubs.every((c) => c.approxPublishedAtEpochMs === null));
  const candidateTargetLimit = isShortsListing
    ? Math.min(80, Math.max(maxCount, dateFromMs ? 36 : maxCount))
    : Math.min(240, dateFromMs ? Math.max(maxCount * 4, 60) : maxCount);
  const earlyStopThreshold = isShortsListing ? 3 : 5;
  const maxPages = isShortsListing ? 4 : 15;

  const state: YtEnrichBatchState = {
    acceptedPosts: [],
    dateState: { consecutiveOlderNonPinned: 0 },
    innertubePlayerSupported: true,
    watchFetchSupported: true,
    detailRequestCount: 0,
    processedCount: 0,
    stoppedEarly: false,
  };

  const page1Gate = await processYtCandidateBatch({
    deps,
    activeHandle: handle,
    stubs: firstStubs,
    candidateTargetLimit,
    earlyStopThreshold,
    state,
    warnings,
  });
  if (page1Gate) return { handled: true, result: page1Gate };

  // Lazy continuation pagination: ONLY fetch page 2+ if page 1 didn't hit maxCount / early-stop!
  let nextToken =
    firstBrowse.continuationToken ?? extractYtBrowseContinuationToken(firstBrowse.payload);
  const seenTokens = new Set<string>();

  for (let page = 1; page < maxPages; page++) {
    if (
      signal.aborted ||
      state.stoppedEarly ||
      state.acceptedPosts.length >= maxCount ||
      state.processedCount >= candidateTargetLimit ||
      !nextToken ||
      seenTokens.has(nextToken)
    ) {
      break;
    }
    seenTokens.add(nextToken);

    const delayMs = resolveYtRequestDelayMs(timing);
    if (delayMs > 0) await deps.sleepAbortable(delayMs, signal);

    let contRes: YtInnertubeBrowseResult;
    try {
      contRes = await handle.call<YtInnertubeBrowseResult>(
        'ytInnertubeBrowse',
        { continuation: nextToken },
        { timeoutMs: 25_000, signal },
      );
    } catch {
      break;
    }

    if (contRes?.gate && contRes.gate.status !== 'OK') {
      return {
        handled: true,
        result: deps.makeGateErrorResult(contRes.gate, state.acceptedPosts, warnings),
      };
    }
    if (!contRes?.ok || !contRes.payload) break;

    const freshStubs = extractFreshStubs(contRes.payload);
    nextToken = contRes.continuationToken ?? extractYtBrowseContinuationToken(contRes.payload);
    if (freshStubs.length === 0) break;

    const gateErr = await processYtCandidateBatch({
      deps,
      activeHandle: handle,
      stubs: freshStubs,
      candidateTargetLimit,
      earlyStopThreshold,
      state,
      warnings,
    });
    if (gateErr) return { handled: true, result: gateErr };
  }

  if (state.acceptedPosts.length === 0) {
    warnings.push(`未在 YouTube 频道中解析出符合条件的视频 (${targetUrl})`);
  }
  return { handled: true, result: { status: 'OK', posts: state.acceptedPosts, warnings } };
}

async function discoverCandidatesViaFallbackPage(
  deps: YtTabWorkerExtractDeps,
  activeHandle: PluginTabWorkerHandle,
  ssr: YtSsrAndGateResult,
  initialPackets: YtDrainPacketsResult,
  warnings: string[],
): Promise<{
  readonly gateResult?: AdapterExtractResult;
  readonly candidatesById: Map<string, YtChannelCandidateStub>;
}> {
  const { targetUrl, dateFromMs, maxCount, signal } = deps;
  let cursor = initialPackets.nextCursor;
  let ytInitialData: unknown = null;
  for (const raw of ssr.scripts) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (rec.ytInitialData !== undefined && rec.ytInitialData !== null) {
          ytInitialData = rec.ytInitialData;
        }
      }
    } catch {
      // Ignore malformed SSR chunk
    }
  }

  const browsePayloads: unknown[] = [];
  const absorbPackets = (packets: YtDrainPacketsResult['packets']) => {
    for (const pkt of packets) {
      if (!pkt.url.includes('youtubei/v1/browse')) continue;
      try {
        browsePayloads.push(JSON.parse(pkt.rawText) as unknown);
      } catch {
        // Ignore non-JSON payloads
      }
    }
  };
  absorbPackets(initialPackets.packets);

  const candidatesById = new Map<string, YtChannelCandidateStub>();
  let channelMeta = { authorId: '', authorName: '' };
  let processedBrowseIdx = 0;
  const absorbBrowse = (payload: unknown): number => {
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
  absorbBrowse(ytInitialData);
  while (processedBrowseIdx < browsePayloads.length) {
    absorbBrowse(browsePayloads[processedBrowseIdx++]);
  }

  const isShortsListing =
    targetUrl.toLowerCase().includes('/shorts') ||
    (candidatesById.size > 0 &&
      [...candidatesById.values()].every((c) => c.approxPublishedAtEpochMs === null));
  const candidateTargetLimit = isShortsListing
    ? Math.min(80, Math.max(maxCount, dateFromMs ? 36 : maxCount))
    : Math.min(240, dateFromMs ? Math.max(maxCount * 4, 60) : maxCount);
  const maxScrollRounds = isShortsListing
    ? Math.min(6, Math.max(1, Math.ceil(candidateTargetLimit / 24)))
    : Math.min(40, Math.max(4, Math.ceil(candidateTargetLimit / 15) + 3));

  let zeroNewScrolls = 0;
  for (let round = 0; round < maxScrollRounds; round++) {
    if (signal.aborted || candidatesById.size >= candidateTargetLimit) break;
    if (dateFromMs !== null && candidatesById.size >= Math.min(maxCount, 12)) {
      const tail = [...candidatesById.values()].slice(-5);
      if (
        tail.length === 5 &&
        tail.every(
          (s) =>
            s.approxPublishedAtEpochMs !== null &&
            s.approxPublishedAtEpochMs < dateFromMs - 14 * DAY_MS,
        )
      ) {
        break;
      }
    }
    await deps.humanizedScrollStep(activeHandle, signal, round);
    const more = await deps.drainPackets(activeHandle, cursor, signal);
    cursor = more.nextCursor;
    absorbPackets(more.packets);
    const gateCheck = await deps.readSsrAndGate(activeHandle, 'youtube', signal, false);
    if (gateCheck.gate.status !== 'OK') {
      return {
        gateResult: deps.makeGateErrorResult(gateCheck.gate, [], warnings),
        candidatesById,
      };
    }
    let added = 0;
    while (processedBrowseIdx < browsePayloads.length) {
      added += absorbBrowse(browsePayloads[processedBrowseIdx++]);
    }
    zeroNewScrolls = added === 0 ? zeroNewScrolls + 1 : 0;
    if (zeroNewScrolls >= 3) break;
  }

  return { candidatesById };
}

export async function extractYouTubeTabWorker(
  deps: YtTabWorkerExtractDeps,
): Promise<AdapterExtractResult> {
  const {
    mode,
    targetUrl,
    dateFromMs,
    maxCount,
    handle,
    signal,
    onProgress,
    navigateToTarget,
    timing,
  } = deps;
  const warnings: string[] = [];

  // Lightweight gate check first (avoids parsing homepage SSR scripts on warm origin tab)
  const initialGate = await deps.readSsrAndGate(handle, 'youtube', signal, false);
  if (initialGate.gate.status !== 'OK') {
    return deps.makeGateErrorResult(initialGate.gate, [], warnings);
  }

  // 1. Single / batch mode: try Innertube /player + Stage 2 first (0 full-HTML reload!)
  if (mode === 'single' || mode === 'batch') {
    const fast = await tryExtractYtSingleViaInnertube(deps, warnings);
    if (fast.handled && fast.result) {
      return fast.result;
    }

    // Fallback to page navigation + SSR/DOM extraction
    let activeHandle = handle;
    if (navigateToTarget && !urlsPointToSamePath(initialGate.url || handle.url, targetUrl)) {
      activeHandle = await navigateToTarget(targetUrl);
    }
    await activeHandle.call(
      'installInterceptor',
      { platform: 'youtube' },
      { timeoutMs: 10_000, signal },
    );
    const settleMs = timing?.initialSettleMs ?? 1_800;
    if (settleMs > 0) await deps.sleepAbortable(settleMs, signal);

    const ssr = await deps.readSsrAndGate(activeHandle, 'youtube', signal, true);
    if (ssr.gate.status !== 'OK') {
      return deps.makeGateErrorResult(ssr.gate, [], warnings);
    }
    const drained = await deps.drainPackets(activeHandle, 0, signal);
    let cursor = drained.nextCursor;
    let ytPlayer: unknown = null;
    let ytInitialData: unknown = null;
    const absorbScripts = (scripts: readonly string[]) => {
      for (const raw of scripts) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (typeof parsed !== 'object' || parsed === null) continue;
          const rec = parsed as Record<string, unknown>;
          if (rec.ytInitialPlayerResponse !== undefined && rec.ytInitialPlayerResponse !== null) {
            ytPlayer = rec.ytInitialPlayerResponse;
          }
          if (rec.ytInitialData !== undefined && rec.ytInitialData !== null) {
            ytInitialData = rec.ytInitialData;
          }
        } catch {
          // Ignore malformed SSR chunk
        }
      }
    };
    absorbScripts(ssr.scripts);
    const nextPayloads: unknown[] = [];
    const absorbPackets = (packets: YtDrainPacketsResult['packets']) => {
      for (const pkt of packets) {
        if (pkt.url.includes('youtubei/v1/browse')) continue;
        try {
          nextPayloads.push(JSON.parse(pkt.rawText) as unknown);
        } catch {
          // Ignore non-JSON payloads
        }
      }
    };
    absorbPackets(drained.packets);

    let post = parseYtWatchPayloads({
      ytPlayer,
      ytInitialData,
      nextPayloads,
      targetUrl,
      mode,
      sourceUrl: targetUrl,
    });
    if ((!post || post.commentsCount === null) && !targetUrl.includes('/shorts/')) {
      const scrollWait = timing?.scrollWaitMs ?? 1_600;
      await deps.scrollStep(activeHandle, 650, scrollWait, signal);
      const more = await deps.drainPackets(activeHandle, cursor, signal);
      cursor = more.nextCursor;
      absorbPackets(more.packets);
      const nextSsr = await deps.readSsrAndGate(activeHandle, 'youtube', signal, true);
      if (nextSsr.gate.status !== 'OK') {
        return deps.makeGateErrorResult(nextSsr.gate, post ? [post] : [], warnings);
      }
      absorbScripts(nextSsr.scripts);
      const refreshed = parseYtWatchPayloads({
        ytPlayer,
        ytInitialData,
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
    return { status: 'OK', posts: [post], warnings };
  }

  // 2. Profile mode: try Innertube resolve_url -> browse (lazy pagination) + 2-Stage detail fetch
  const normalizedUrl = normalizeYtTargetUrl(targetUrl, 'profile');
  const fastProfile = await tryExtractYtProfileViaInnertube(deps, normalizedUrl, warnings);
  if (fastProfile.handled && fastProfile.result) {
    return fastProfile.result;
  }

  // Fallback to channel page navigation + SSR/scroll discovery when Innertube browse fails
  let activeHandle = handle;
  if (navigateToTarget && !urlsPointToSamePath(initialGate.url || handle.url, normalizedUrl)) {
    activeHandle = await navigateToTarget(normalizedUrl);
  }
  await activeHandle.call(
    'installInterceptor',
    { platform: 'youtube' },
    { timeoutMs: 10_000, signal },
  );
  const settleMs = timing?.initialSettleMs ?? 1_800;
  if (settleMs > 0) await deps.sleepAbortable(settleMs, signal);

  const ssr = await deps.readSsrAndGate(activeHandle, 'youtube', signal, true);
  if (ssr.gate.status !== 'OK') {
    return deps.makeGateErrorResult(ssr.gate, [], warnings);
  }
  const drained = await deps.drainPackets(activeHandle, 0, signal);
  const fallbackDiscovery = await discoverCandidatesViaFallbackPage(
    deps,
    activeHandle,
    ssr,
    drained,
    warnings,
  );
  if (fallbackDiscovery.gateResult) {
    return fallbackDiscovery.gateResult;
  }

  const stubs = [...fallbackDiscovery.candidatesById.values()];
  const isShortsListing =
    normalizedUrl.toLowerCase().includes('/shorts') ||
    (stubs.length > 0 && stubs.every((c) => c.approxPublishedAtEpochMs === null));
  const candidateTargetLimit = isShortsListing
    ? Math.min(80, Math.max(maxCount, dateFromMs ? 36 : maxCount))
    : Math.min(240, dateFromMs ? Math.max(maxCount * 4, 60) : maxCount);
  const state: YtEnrichBatchState = {
    acceptedPosts: [],
    dateState: { consecutiveOlderNonPinned: 0 },
    innertubePlayerSupported: true,
    watchFetchSupported: true,
    detailRequestCount: 0,
    processedCount: 0,
    stoppedEarly: false,
  };
  const gateErr = await processYtCandidateBatch({
    deps,
    activeHandle,
    stubs,
    candidateTargetLimit,
    earlyStopThreshold: isShortsListing ? 3 : 5,
    state,
    warnings,
  });
  if (gateErr) return gateErr;

  if (state.acceptedPosts.length === 0) {
    warnings.push(`未在 YouTube 频道中解析出符合条件的视频 (${targetUrl})`);
  }
  return { status: 'OK', posts: state.acceptedPosts, warnings };
}
