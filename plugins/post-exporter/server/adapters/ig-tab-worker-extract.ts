import type {
  PluginTabWorkerHandle,
  UnifiedPostRecord,
} from '../../../../src/shared/plugin-sdk.js';
import type { AdapterExtractResult, TabWorkerTimingOptions } from './adapter.js';
import {
  createIgStreamAccumulator,
  extractIgUsernameFromUrl,
  filterIgPostsForTarget,
  type ParsedIgPost,
} from './ig-packet-parser.js';
import { evaluateGenericDateWindow, type DateWindowState } from './shared-helpers.js';
import { isReelPost, type ExportMode } from '../types.js';

export interface IgGateSummary {
  readonly status: 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';
  readonly reason?: string;
}

interface IgApiCallDiag {
  readonly endpoint?: string;
  readonly status?: number;
  readonly errorCode?: string;
  readonly hasCsrf?: boolean;
  readonly appId?: string;
}

interface FetchIgProfileApiResult {
  readonly ok: boolean;
  readonly status: number;
  readonly url: string;
  readonly gate: IgGateSummary;
  readonly fallbackRecommended?: boolean;
  readonly payload: unknown;
  readonly nextMaxId: string | null;
  readonly moreAvailable: boolean | null;
  readonly userId: string | null;
  readonly errorCode?: string;
  readonly diag?: IgApiCallDiag;
}

function formatIgDiag(
  fallbackEndpoint: string,
  res?: FetchIgProfileApiResult | null,
  err?: unknown,
): string {
  if (err !== undefined) {
    const msg = err instanceof Error ? err.message : String(err);
    return `endpoint=${fallbackEndpoint}, error=${msg.slice(0, 120)}`;
  }
  const d = res?.diag;
  const endpoint = d?.endpoint ?? fallbackEndpoint;
  const status = d?.status ?? res?.status ?? 0;
  const errorCode = d?.errorCode ?? res?.errorCode ?? (status > 0 ? `HTTP_${status}` : 'UNKNOWN');
  const hasCsrf = d?.hasCsrf !== undefined ? String(d.hasCsrf) : 'unknown';
  const appId = d?.appId ?? 'unknown';
  return `endpoint=${endpoint}, status=${status}, errorCode=${errorCode}, hasCsrf=${hasCsrf}, appId=${appId}`;
}

export interface IgWebApiExtractDeps {
  readonly mode: ExportMode;
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly onlyReels: boolean;
  readonly handle: PluginTabWorkerHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number) => void;
  readonly timing?: TabWorkerTimingOptions;
  readonly sleepAbortable: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly makeGateErrorResult: (
    gate: IgGateSummary,
    posts: UnifiedPostRecord[],
    warnings: string[],
  ) => AdapterExtractResult;
  readonly toUnifiedFromParsed: (post: ParsedIgPost) => UnifiedPostRecord;
}

function jitteredInt(min: number, max: number): number {
  const lo = Math.max(0, Math.trunc(min));
  const hi = Math.max(lo, Math.trunc(max));
  if (hi <= 0) return 0;
  if (lo === hi) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function resolveIgPageDelayMs(timing?: TabWorkerTimingOptions): number {
  const min = timing?.igPageDelayMinMs ?? 600;
  const max = timing?.igPageDelayMaxMs ?? Math.max(min, 1_200);
  return jitteredInt(min, max);
}

/**
 * Attempts same-origin Instagram Web API extraction (`feed/user/<username>/username/` and/or
 * `users/web_profile_info/`) on a warm `https://www.instagram.com/` TabWorker tab.
 *
 * Returns `{ handled: true, result }` on success OR on mandatory security/login gate halts
 * (ZERO retry / ZERO bypass). Returns `{ handled: false }` when HTTP 401/403/429 or unsupported
 * so the caller falls back cleanly to Polaris SPA navigation + passive GraphQL capture.
 */
export async function tryExtractIgProfileViaWebApi(deps: IgWebApiExtractDeps): Promise<{
  readonly handled: boolean;
  readonly result?: AdapterExtractResult;
  readonly fallbackDiag?: string;
}> {
  const {
    mode,
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    onlyReels,
    handle,
    signal,
    onProgress,
    timing,
  } = deps;
  if (mode !== 'profile') return { handled: false };

  const username = extractIgUsernameFromUrl(targetUrl);
  if (!username) return { handled: false };

  const warnings: string[] = [];
  const acc = createIgStreamAccumulator(targetUrl, mode);
  const acceptedIds = new Set<string>();
  const acceptedPosts: ParsedIgPost[] = [];
  let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };
  let stopEarly = false;

  const absorbFresh = (): number => {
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
      if (onlyReels && !isReelPost({ postType: post.postType ?? '其他', postUrl: post.postUrl })) {
        continue;
      }
      acceptedPosts.push(post);
    }
    if (evalRes.shouldStopEarly) stopEarly = true;
    onProgress?.(acceptedPosts.length);
    return fresh.length;
  };

  let firstRes: FetchIgProfileApiResult;
  try {
    firstRes = await handle.call<FetchIgProfileApiResult>(
      'fetchIgProfileApi',
      { username, endpoint: 'feed_user', count: 12 },
      { timeoutMs: 20_000, signal },
    );
  } catch (err) {
    return { handled: false, fallbackDiag: formatIgDiag('feed_user', null, err) };
  }

  // Mandatory immediate halt on challenge_required / checkpoint_required / login_required (0 retry, 0 fallback!)
  if (firstRes?.gate && firstRes.gate.status !== 'OK') {
    return {
      handled: true,
      result: deps.makeGateErrorResult(firstRes.gate, [], warnings),
    };
  }

  // On HTTP 429 rate-limit immediately fall back to Polaris SPA without hammering another API endpoint
  if (!firstRes?.ok && firstRes?.status === 429) {
    return { handled: false, fallbackDiag: formatIgDiag('feed_user', firstRes) };
  }

  let activeRes = firstRes;
  let usedWebProfileInfo = false;

  // If feed_user returned non-429 failure (e.g. 400/401/403/404), try web_profile_info once
  if (!activeRes?.ok || !activeRes.payload) {
    const firstDiag = formatIgDiag('feed_user', activeRes);
    try {
      const profileRes = await handle.call<FetchIgProfileApiResult>(
        'fetchIgProfileApi',
        { username, endpoint: 'web_profile_info' },
        { timeoutMs: 20_000, signal },
      );
      if (profileRes?.gate && profileRes.gate.status !== 'OK') {
        return {
          handled: true,
          result: deps.makeGateErrorResult(profileRes.gate, [], warnings),
        };
      }
      if (!profileRes?.ok || !profileRes.payload) {
        return {
          handled: false,
          fallbackDiag: `${firstDiag}; ${formatIgDiag('web_profile_info', profileRes)}`,
        };
      }
      activeRes = profileRes;
      usedWebProfileInfo = true;
    } catch (err) {
      return {
        handled: false,
        fallbackDiag: `${firstDiag}; ${formatIgDiag('web_profile_info', null, err)}`,
      };
    }
  }

  acc.ingestJsonObject(activeRes.payload, 'ig_web_api', activeRes.url);
  absorbFresh();

  // If feed_user succeeded with 200 but yielded 0 timeline posts while web_profile_info wasn't tried yet, try once
  if (!usedWebProfileInfo && acc.finalize().length === 0) {
    try {
      const profileRes = await handle.call<FetchIgProfileApiResult>(
        'fetchIgProfileApi',
        { username, endpoint: 'web_profile_info' },
        { timeoutMs: 20_000, signal },
      );
      if (profileRes?.gate && profileRes.gate.status !== 'OK') {
        return {
          handled: true,
          result: deps.makeGateErrorResult(profileRes.gate, [], warnings),
        };
      }
      if (profileRes?.ok && profileRes.payload) {
        acc.ingestJsonObject(profileRes.payload, 'ig_web_api', profileRes.url);
        absorbFresh();
        usedWebProfileInfo = true;
      }
    } catch {
      // Keep primary result
    }
  }

  let nextMaxId = activeRes.nextMaxId;
  let moreAvailable = activeRes.moreAvailable ?? acc.hasNextPage();
  const resolvedUserId = activeRes.userId;
  const seenCursors = new Set<string>();
  const maxPages = Math.min(40, Math.max(4, Math.ceil(maxCount / 10) + 4));

  for (let page = 1; page < maxPages; page++) {
    if (signal.aborted || stopEarly || acceptedPosts.length >= maxCount) break;
    if (moreAvailable === false || !nextMaxId || seenCursors.has(nextMaxId)) break;
    seenCursors.add(nextMaxId);

    const delayMs = resolveIgPageDelayMs(timing);
    if (delayMs > 0) await deps.sleepAbortable(delayMs, signal);

    let pageRes: FetchIgProfileApiResult;
    try {
      pageRes = await handle.call<FetchIgProfileApiResult>(
        'fetchIgProfileApi',
        {
          username,
          ...(resolvedUserId ? { userId: resolvedUserId } : {}),
          endpoint: 'feed_user',
          count: 12,
          maxId: nextMaxId,
        },
        { timeoutMs: 20_000, signal },
      );
    } catch {
      break;
    }

    if (pageRes?.gate && pageRes.gate.status !== 'OK') {
      return {
        handled: true,
        result: deps.makeGateErrorResult(
          pageRes.gate,
          acceptedPosts.map(deps.toUnifiedFromParsed),
          warnings,
        ),
      };
    }

    if (!pageRes?.ok || !pageRes.payload) {
      if (acceptedPosts.length === 0) {
        return { handled: false, fallbackDiag: formatIgDiag('feed_user', pageRes) };
      }
      warnings.push(`Instagram 分页请求返回 HTTP ${pageRes?.status ?? 0}，已保留前序采集结果`);
      break;
    }

    acc.ingestJsonObject(pageRes.payload, 'ig_web_api', pageRes.url);
    const added = absorbFresh();
    nextMaxId = pageRes.nextMaxId;
    moreAvailable = pageRes.moreAvailable ?? acc.hasNextPage();
    if (added === 0 && !nextMaxId) break;
  }

  const latestById = new Map(acc.finalize().map((p) => [p.postId, p]));
  const finalPosts = acceptedPosts.slice(0, maxCount).map((p) => {
    const updated = latestById.get(p.postId) ?? p;
    return deps.toUnifiedFromParsed(updated);
  });
  if (finalPosts.length === 0) {
    warnings.push(`未在 instagram 主页中解析出符合条件的贴文 (${targetUrl})`);
  }
  return {
    handled: true,
    result: { status: 'OK', posts: finalPosts, warnings },
  };
}

interface IgDomPostLink {
  readonly shortcode: string;
  readonly path: string;
  readonly url: string;
  readonly isReel: boolean;
  readonly isPinned: boolean;
}

interface ReadIgDomPostLinksResult {
  readonly links: readonly IgDomPostLink[];
}

interface FetchIgShortcodeSsrResult {
  readonly ok: boolean;
  readonly status: number;
  readonly url: string;
  readonly gate: IgGateSummary;
  readonly scripts: readonly string[];
}

export interface IgDomFallbackDeps {
  readonly targetUrl: string;
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly onlyReels: boolean;
  readonly handle: PluginTabWorkerHandle;
  readonly signal: AbortSignal;
  readonly onProgress?: (extractedCount: number) => void;
  readonly navigateToTarget?: (urlOverride?: string) => Promise<PluginTabWorkerHandle>;
  readonly timing?: TabWorkerTimingOptions;
  readonly acceptedIds: Set<string>;
  readonly acceptedPosts: ParsedIgPost[];
  readonly dateState: DateWindowState;
  readonly stopEarly: boolean;
  readonly warnings: string[];
  readonly sleepAbortable: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly readGateOnly: () => Promise<{ readonly gate: IgGateSummary; readonly url: string }>;
  readonly readFullSsrOnHandle: (h: PluginTabWorkerHandle) => Promise<{
    readonly gate: IgGateSummary;
    readonly url: string;
    readonly scripts: readonly string[];
  }>;
  readonly drainPacketsOnHandle: (
    h: PluginTabWorkerHandle,
    cursor: number,
  ) => Promise<{
    readonly packets: ReadonlyArray<{ readonly url: string; readonly rawText: string }>;
    readonly nextCursor: number;
  }>;
  readonly scrollAndDrainPassive: (round: number) => Promise<{
    readonly gateError?: AdapterExtractResult;
    readonly passiveAdded: number;
  }>;
  readonly makeGateErrorResult: (
    gate: IgGateSummary,
    posts: UnifiedPostRecord[],
    warnings: string[],
  ) => AdapterExtractResult;
  readonly toUnifiedFromParsed: (post: ParsedIgPost) => UnifiedPostRecord;
}

function resolveIgShortcodeDelayMs(timing?: TabWorkerTimingOptions): number {
  const min = timing?.igPageDelayMinMs ?? 300;
  const max = timing?.igPageDelayMaxMs ?? Math.max(min, 600);
  return jitteredInt(min, max);
}

function isUnsupportedRpcError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNKNOWN_METHOD') || msg.includes('Missing mock method');
}

/**
 * Deterministic Instagram profile fallback when warm-cache Polaris fires its initial
 * `/graphql/query` before MV3 early injection can hook `window.fetch`:
 * reads rendered `<a href="/p/...">` / `<a href="/reel/...">` links directly from the live DOM
 * and fetches each shortcode's same-origin SSR HTML (`ig_ssr_script`, zero `/api/v1/*` 404s).
 */
export async function enrichIgProfileFromDomLinks(deps: IgDomFallbackDeps): Promise<{
  readonly gateError?: AdapterExtractResult;
  readonly domLinksCount: number;
  readonly dateState: DateWindowState;
  readonly stopEarly: boolean;
}> {
  const {
    targetUrl,
    dateFromMs,
    dateToMs,
    maxCount,
    onlyReels,
    handle,
    signal,
    onProgress,
    timing,
    acceptedIds,
    acceptedPosts,
    warnings,
  } = deps;

  const username = extractIgUsernameFromUrl(targetUrl) ?? '';
  let dateState = deps.dateState;
  let stopEarly = deps.stopEarly;
  let domLinksCount = 0;
  let fetchCount = 0;

  const seenShortcodes = new Set<string>();
  const syncAcceptedShortcodes = () => {
    for (const p of acceptedPosts) {
      if (p.code) seenShortcodes.add(p.code);
    }
  };
  syncAcceptedShortcodes();

  const readDomLinks = async (): Promise<readonly IgDomPostLink[] | null> => {
    try {
      const res = await handle.call<ReadIgDomPostLinksResult>(
        'readIgDomPostLinks',
        { username, limit: Math.min(200, Math.max(maxCount * 3, 48)) },
        { timeoutMs: 15_000, signal },
      );
      return Array.isArray(res?.links) ? res.links : [];
    } catch (err) {
      if (isUnsupportedRpcError(err)) return null;
      return [];
    }
  };

  let initialLinks = await readDomLinks();
  if (initialLinks === null) {
    return { domLinksCount: 0, dateState, stopEarly };
  }

  // Give Polaris grid a brief passive settle if links haven't mounted yet
  for (
    let waitRound = 0;
    waitRound < 2 && initialLinks.length === 0 && !signal.aborted;
    waitRound++
  ) {
    const settleMs = timing?.initialSettleMs !== undefined ? timing.initialSettleMs : 1_200;
    if (settleMs > 0) await deps.sleepAbortable(settleMs, signal);
    const gateCheck = await deps.readGateOnly();
    if (gateCheck.gate.status !== 'OK') {
      return {
        gateError: deps.makeGateErrorResult(
          gateCheck.gate,
          acceptedPosts.map(deps.toUnifiedFromParsed),
          warnings,
        ),
        domLinksCount,
        dateState,
        stopEarly,
      };
    }
    const retried = await readDomLinks();
    if (retried === null) return { domLinksCount: 0, dateState, stopEarly };
    initialLinks = retried;
  }

  let currentLinks: readonly IgDomPostLink[] = initialLinks;
  let zeroProgressRounds = 0;
  let fetchSsrSupported = true;
  let fetchSsrEmptyCount = 0;
  let navigatedAwayToShortcode = false;
  const maxRounds = Math.min(20, Math.max(3, Math.ceil(maxCount / 6) + 2));

  for (let round = 0; round < maxRounds; round++) {
    if (
      signal.aborted ||
      stopEarly ||
      acceptedPosts.length >= maxCount ||
      navigatedAwayToShortcode
    ) {
      break;
    }
    if (round > 0) {
      const scrollRes = await deps.scrollAndDrainPassive(round - 1);
      if (scrollRes.gateError) {
        return { gateError: scrollRes.gateError, domLinksCount, dateState, stopEarly };
      }
      syncAcceptedShortcodes();
      if (signal.aborted || stopEarly || acceptedPosts.length >= maxCount) break;

      const refreshed = await readDomLinks();
      if (refreshed === null) break;
      currentLinks = refreshed;
      if (scrollRes.passiveAdded > 0) {
        zeroProgressRounds = 0;
      }
    }

    domLinksCount = Math.max(domLinksCount, currentLinks.length);
    const unseenLinks = currentLinks.filter((l) => !seenShortcodes.has(l.shortcode));
    if (unseenLinks.length === 0) {
      zeroProgressRounds += 1;
      if (zeroProgressRounds >= 2) break;
      continue;
    }
    zeroProgressRounds = 0;

    for (const link of unseenLinks) {
      if (signal.aborted || stopEarly || acceptedPosts.length >= maxCount) break;
      seenShortcodes.add(link.shortcode);

      if (fetchCount > 0) {
        const delayMs = resolveIgShortcodeDelayMs(timing);
        if (delayMs > 0) await deps.sleepAbortable(delayMs, signal);
      }
      fetchCount += 1;

      const canonicalUrl = `https://www.instagram.com${link.path}`;
      const postAcc = createIgStreamAccumulator(canonicalUrl, 'single');
      let rawPacketSource = 'ig_dom_ssr_fallback';

      // Tier 2: Fast same-origin HTML SSR fetch (0 page navigation)
      if (fetchSsrSupported && !navigatedAwayToShortcode) {
        try {
          const ssrRes = await handle.call<FetchIgShortcodeSsrResult>(
            'fetchIgShortcodeSsr',
            { path: link.path },
            { timeoutMs: 20_000, signal },
          );
          if (ssrRes?.gate && ssrRes.gate.status !== 'OK') {
            return {
              gateError: deps.makeGateErrorResult(
                ssrRes.gate,
                acceptedPosts.map(deps.toUnifiedFromParsed),
                warnings,
              ),
              domLinksCount,
              dateState,
              stopEarly,
            };
          }
          if (ssrRes?.ok && Array.isArray(ssrRes.scripts) && ssrRes.scripts.length > 0) {
            for (const scriptText of ssrRes.scripts) {
              postAcc.ingestSsrScriptText(scriptText);
            }
          }
        } catch (err) {
          if (isUnsupportedRpcError(err)) {
            fetchSsrSupported = false;
          }
        }
      }

      let matched = filterIgPostsForTarget(postAcc.finalize(), canonicalUrl, 'single');

      // Tier 3: Real document navigation fallback (identical to proven IG single-post mode) if same-origin fetch() omitted SSR JSON
      if (matched.length === 0 && deps.navigateToTarget) {
        fetchSsrEmptyCount += 1;
        if (fetchSsrEmptyCount >= 2) {
          fetchSsrSupported = false;
        }
        navigatedAwayToShortcode = true;
        rawPacketSource = 'ig_dom_nav_ssr_fallback';
        try {
          const navHandle = await deps.navigateToTarget(canonicalUrl);
          await navHandle
            .call('installInterceptor', { platform: 'instagram' }, { timeoutMs: 10_000, signal })
            .catch(() => {});
          const navSettleMs =
            timing?.initialSettleMs !== undefined ? timing.initialSettleMs : 1_600;
          if (navSettleMs > 0) await deps.sleepAbortable(navSettleMs, signal);

          const navSsr = await deps.readFullSsrOnHandle(navHandle);
          if (navSsr.gate.status !== 'OK') {
            return {
              gateError: deps.makeGateErrorResult(
                navSsr.gate,
                acceptedPosts.map(deps.toUnifiedFromParsed),
                warnings,
              ),
              domLinksCount,
              dateState,
              stopEarly,
            };
          }
          for (const scriptText of navSsr.scripts) {
            postAcc.ingestSsrScriptText(scriptText);
          }
          const drained = await deps.drainPacketsOnHandle(navHandle, 0);
          for (const pkt of drained.packets) {
            postAcc.ingestResponseText(pkt.rawText, pkt.url);
          }
          matched = filterIgPostsForTarget(postAcc.finalize(), canonicalUrl, 'single');
        } catch {
          // Skip individual shortcode on transient navigation failure
        }
      }

      const primary = matched[0];
      if (!primary || acceptedIds.has(primary.postId)) continue;

      acceptedIds.add(primary.postId);
      const profilePost: ParsedIgPost = {
        ...primary,
        sourceType: 'profile',
        sourceUrl: targetUrl,
        isPinned: primary.isPinned || link.isPinned,
        fromTimeline: true,
        rawPacketSource,
      };

      const evalRes = evaluateGenericDateWindow([profilePost], dateFromMs, dateToMs, dateState);
      dateState = evalRes.state;
      if (evalRes.shouldStopEarly) stopEarly = true;

      for (const accPost of evalRes.accepted) {
        if (acceptedPosts.length >= maxCount) break;
        if (
          onlyReels &&
          !isReelPost({ postType: accPost.postType ?? '其他', postUrl: accPost.postUrl })
        ) {
          continue;
        }
        acceptedPosts.push(accPost);
        onProgress?.(acceptedPosts.length);
      }
    }
  }

  return { domLinksCount, dateState, stopEarly };
}
