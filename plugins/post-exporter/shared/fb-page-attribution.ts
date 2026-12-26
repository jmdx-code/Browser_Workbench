import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';

export type FbPageAttributionStatus = 'verified' | 'unverifiable' | 'conflict';

export type FbPageAttributionReasonCode =
  | 'AUTHOR_ID_MISMATCH'
  | 'PERMALINK_OWNER_MISMATCH'
  | 'AUTHOR_AND_PERMALINK_MISMATCH'
  | 'TARGET_OWNER_CONFLICT'
  | 'TARGET_OWNER_UNRESOLVED';

export interface FbPageAttributionEvaluation {
  readonly status: FbPageAttributionStatus;
  readonly targetOwnerId: string | null;
  readonly authorOwnerId: string | null;
  readonly permalinkOwnerId: string | null;
  readonly reasonCode: FbPageAttributionReasonCode | null;
  readonly message: string | null;
}

export interface FbAttributionCandidateLike {
  readonly platform: PostPlatform;
  readonly postId: string;
  readonly postUrl: string;
  readonly authorId: string;
  readonly originType?: string | null;
  readonly attributionAuthorIds?: readonly string[];
  readonly attributionUrls?: readonly string[];
}

const NUMERIC_ID_RE = /^\d{5,}$/;

function parseFacebookUrl(rawUrl: string | null | undefined): URL | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  const withScheme =
    /^https?:\/\//i.test(trimmed) || trimmed.startsWith('//')
      ? trimmed.startsWith('//')
        ? `https:${trimmed}`
        : trimmed
      : /^(?:www\.|m\.|mbasic\.|web\.)?(?:facebook|fb)\.com\//i.test(trimmed)
        ? `https://${trimmed}`
        : trimmed;
  try {
    const parsed = new URL(withScheme);
    const host = parsed.hostname.toLowerCase();
    const isFbHost =
      host === 'facebook.com' ||
      host.endsWith('.facebook.com') ||
      host === 'fb.com' ||
      host.endsWith('.fb.com');
    return isFbHost ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeFacebookNumericId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || !NUMERIC_ID_RE.test(trimmed)) return null;
  return trimmed;
}

const RESERVED_VANITY_SEGMENTS = new Set([
  'profile.php',
  'people',
  'pages',
  'groups',
  'reel',
  'reels',
  'watch',
  'video',
  'videos',
  'photo',
  'photos',
  'story.php',
  'permalink.php',
  'posts',
  'events',
  'marketplace',
  'gaming',
  'share',
  'sharer',
  'sharer.php',
  'hashtag',
  'login',
  'recover',
  'checkpoint',
  'help',
  'settings',
  'notifications',
  'messages',
  'friends',
  'bookmarks',
  'pg',
  'p',
  'plugins',
  'ajax',
  'api',
]);

/**
 * Extracts a canonical vanity/username slug from a non-numeric Facebook Page URL
 * (e.g. `https://www.facebook.com/JaSengTawngOfficial/` -> `jasengtawngofficial`).
 * Returns `null` for numeric ID URLs, reserved paths, multi-segment post/group paths, or non-Facebook URLs.
 */
export function extractFacebookPageVanitySlug(pageUrl: string | null | undefined): string | null {
  if (extractFacebookPageNumericId(pageUrl)) return null;
  const parsed = parseFacebookUrl(pageUrl);
  if (!parsed) return null;
  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;
  // Support `/<slug>`, `/<slug>/posts`, `/<slug>/reels`, `/<slug>/videos`, `/<slug>/about`
  if (
    segments.length > 2 ||
    (segments.length === 2 && !/^(?:posts|reels|videos|about|photos)$/i.test(segments[1] ?? ''))
  ) {
    return null;
  }
  const first = (segments[0] ?? '').toLowerCase();
  if (!first || RESERVED_VANITY_SEGMENTS.has(first) || NUMERIC_ID_RE.test(first)) {
    return null;
  }
  if (!/^[a-z0-9._-]{2,100}$/i.test(first)) {
    return null;
  }
  return first;
}

/**
 * Extracts an explicit numeric Page/Profile owner ID from a known Facebook page URL.
 * Covers `profile.php?id=<digits>` and `/people/<name>/<digits>/`.
 * Returns `null` for vanity/nickname URLs, group URLs, non-Facebook URLs, or missing/non-numeric IDs.
 * Numeric IDs are strictly preserved as strings (never coerced to Number).
 */
export function extractFacebookPageNumericId(pageUrl: string | null | undefined): string | null {
  const parsed = parseFacebookUrl(pageUrl);
  if (!parsed) return null;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const lowerPath = pathname.toLowerCase();

  if (lowerPath === '/profile.php') {
    return normalizeFacebookNumericId(parsed.searchParams.get('id'));
  }

  const peopleMatch = /^\/people\/[^/]+\/(\d{5,})(?:\/|$)/i.exec(pathname);
  if (peopleMatch?.[1]) {
    return normalizeFacebookNumericId(peopleMatch[1]);
  }

  return null;
}

/**
 * Extracts ONLY the explicit outer owner numeric ID from a Facebook post permalink URL.
 * - Matches `/permalink.php?...&id=<digits>` (ignoring `story_fbid`!).
 * - Matches `/<digits>/(posts|videos|photos)/...` and `/people/<name>/<digits>/(posts|videos|photos)/...`.
 * - NEVER extracts `/reel/<videoId>`, `/videos/<videoId>`, `/posts/<postId>`, `/groups/<groupId>`,
 *   `story_fbid`, `fbid`, or nickname path segments.
 */
export function extractFacebookPostUrlOwnerNumericId(
  postUrl: string | null | undefined,
): string | null {
  const parsed = parseFacebookUrl(postUrl);
  if (!parsed) return null;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const lowerPath = pathname.toLowerCase();

  if (lowerPath === '/permalink.php') {
    return normalizeFacebookNumericId(parsed.searchParams.get('id'));
  }

  const directOwnerPath = /^\/(\d{5,})\/(?:posts|videos|photos)(?:\/|$)/i.exec(pathname);
  if (directOwnerPath?.[1]) {
    return normalizeFacebookNumericId(directOwnerPath[1]);
  }

  const peopleOwnerPath = /^\/people\/[^/]+\/(\d{5,})\/(?:posts|videos|photos)(?:\/|$)/i.exec(
    pathname,
  );
  if (peopleOwnerPath?.[1]) {
    return normalizeFacebookNumericId(peopleOwnerPath[1]);
  }

  return null;
}

function collectUniqueNormalizedIds(values: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const id = normalizeFacebookNumericId(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function collectUniquePermalinkOwnerIds(urls: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const ownerId = extractFacebookPostUrlOwnerNumericId(raw);
    if (ownerId && !seen.has(ownerId)) {
      seen.add(ownerId);
      out.push(ownerId);
    }
  }
  return out;
}

function collectUniqueRawStrings(values: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = (raw ?? '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Evaluates whether a candidate post (or aggregated evidence for the same exact post ID)
 * collected from a Facebook Page belongs to that target Page.
 * - Applies strictly to `platform === 'facebook'` when `targetPageUrl` yields an explicit numeric Page ID.
 * - Evaluates ALL collected outer `authorId`s and outer permalink owner IDs (order-independent).
 * - Never matches by author name, substring inclusion, `story_fbid`, video ID, or embedded reshare author.
 * - Never fabricates IDs or flags conflicts when the target is a vanity/nickname page or evidence is missing.
 */
export function evaluateFacebookPagePostAttribution(input: {
  readonly platform: PostPlatform;
  readonly targetPageUrl: string | null | undefined;
  readonly resolvedTargetOwnerId?: string | null;
  readonly authorId?: string | null;
  readonly postUrl?: string | null;
  readonly originType?: string | null;
  readonly attributionAuthorIds?: readonly string[];
  readonly attributionUrls?: readonly string[];
}): FbPageAttributionEvaluation {
  if (input.platform !== 'facebook') {
    return {
      status: 'unverifiable',
      targetOwnerId: null,
      authorOwnerId: null,
      permalinkOwnerId: null,
      reasonCode: null,
      message: null,
    };
  }

  const targetOwnerId =
    extractFacebookPageNumericId(input.targetPageUrl) ??
    normalizeFacebookNumericId(input.resolvedTargetOwnerId);
  if (!targetOwnerId) {
    return {
      status: 'unverifiable',
      targetOwnerId: null,
      authorOwnerId: null,
      permalinkOwnerId: null,
      reasonCode: null,
      message: null,
    };
  }

  const allAuthorIds = collectUniqueNormalizedIds([
    input.authorId,
    ...(input.attributionAuthorIds ?? []),
  ]);
  const allPermalinkOwnerIds = collectUniquePermalinkOwnerIds([
    input.postUrl,
    ...(input.attributionUrls ?? []),
  ]);

  const mismatchedAuthorIds = allAuthorIds.filter((id) => id !== targetOwnerId).sort();
  const mismatchedPermalinkIds = allPermalinkOwnerIds.filter((id) => id !== targetOwnerId).sort();

  const authorMismatch = mismatchedAuthorIds.length > 0;
  const permalinkMismatch = mismatchedPermalinkIds.length > 0;

  if (authorMismatch || permalinkMismatch) {
    const authorOwnerId = mismatchedAuthorIds[0] ?? allAuthorIds[0] ?? null;
    const permalinkOwnerId = mismatchedPermalinkIds[0] ?? allPermalinkOwnerIds[0] ?? null;
    const reasonCode: FbPageAttributionReasonCode =
      authorMismatch && permalinkMismatch
        ? 'AUTHOR_AND_PERMALINK_MISMATCH'
        : authorMismatch
          ? 'AUTHOR_ID_MISMATCH'
          : 'PERMALINK_OWNER_MISMATCH';

    const message =
      reasonCode === 'AUTHOR_AND_PERMALINK_MISMATCH'
        ? `归属待核对：外层发布者 ID（${authorOwnerId}）与外层永久链接所有者 ID（${permalinkOwnerId}）均与目标专页（${targetOwnerId}）不一致，已拦截不计入该专页新增`
        : reasonCode === 'AUTHOR_ID_MISMATCH'
          ? `归属待核对：外层发布者 ID（${authorOwnerId}）与目标专页（${targetOwnerId}）不一致，已拦截不计入该专页新增`
          : `归属待核对：外层永久链接所有者 ID（${permalinkOwnerId}）与目标专页（${targetOwnerId}）不一致（外层发布者 ID：${authorOwnerId ?? '缺失'}），已拦截不计入该专页新增`;

    return {
      status: 'conflict',
      targetOwnerId,
      authorOwnerId,
      permalinkOwnerId,
      reasonCode,
      message,
    };
  }

  const matchedAuthorId = allAuthorIds.includes(targetOwnerId) ? targetOwnerId : null;
  const matchedPermalinkId = allPermalinkOwnerIds.includes(targetOwnerId) ? targetOwnerId : null;
  if (matchedAuthorId !== null || matchedPermalinkId !== null) {
    return {
      status: 'verified',
      targetOwnerId,
      authorOwnerId: matchedAuthorId,
      permalinkOwnerId: matchedPermalinkId,
      reasonCode: null,
      message: null,
    };
  }

  return {
    status: 'unverifiable',
    targetOwnerId,
    authorOwnerId: null,
    permalinkOwnerId: null,
    reasonCode: null,
    message: null,
  };
}

export interface AggregatedFbPostAttributionEntry<T extends FbAttributionCandidateLike> {
  readonly exactPostId: string;
  readonly evaluation: FbPageAttributionEvaluation;
  readonly representativePost: T;
  readonly aggregatedAuthorIds: readonly string[];
  readonly aggregatedUrls: readonly string[];
}

/**
 * Aggregates outer attribution evidence across ALL candidates sharing the exact same `postId`
 * (strictly preserving case, `#` prefix, and leading zeros) BEFORE enrichment or deduplication.
 * If ANY candidate for an exact `postId` exhibits an outer mismatch against `targetPageUrl`,
 * the ENTIRE exact `postId` group is marked `conflict` (counted once, order-independent).
 */
export function evaluateFacebookProfileAttributionByExactId<T extends FbAttributionCandidateLike>(
  posts: readonly T[],
  targetPageUrl: string | null | undefined,
  resolvedTargetOwnerId?: string | null,
): ReadonlyMap<string, AggregatedFbPostAttributionEntry<T>> {
  const result = new Map<string, AggregatedFbPostAttributionEntry<T>>();
  const targetOwnerId =
    extractFacebookPageNumericId(targetPageUrl) ??
    normalizeFacebookNumericId(resolvedTargetOwnerId);
  if (!targetOwnerId) return result;

  const groups = new Map<string, T[]>();
  for (const post of posts) {
    if (post.platform !== 'facebook') continue;
    const exactId = post.postId.trim();
    if (!exactId) continue;
    const list = groups.get(exactId);
    if (list) list.push(post);
    else groups.set(exactId, [post]);
  }

  for (const [exactPostId, items] of groups.entries()) {
    const aggregatedAuthorIds = collectUniqueRawStrings(
      items.flatMap((p) => [p.authorId, ...(p.attributionAuthorIds ?? [])]),
    );
    const aggregatedUrls = collectUniqueRawStrings(
      items.flatMap((p) => [p.postUrl, ...(p.attributionUrls ?? [])]),
    );
    const evaluation = evaluateFacebookPagePostAttribution({
      platform: 'facebook',
      targetPageUrl,
      resolvedTargetOwnerId: targetOwnerId,
      attributionAuthorIds: aggregatedAuthorIds,
      attributionUrls: aggregatedUrls,
    });

    let representative = items[0];
    if (evaluation.status === 'conflict') {
      const conflictingCandidate = items.find(
        (p) =>
          evaluateFacebookPagePostAttribution({
            platform: p.platform,
            targetPageUrl,
            resolvedTargetOwnerId: targetOwnerId,
            authorId: p.authorId,
            postUrl: p.postUrl,
            ...(p.attributionAuthorIds ? { attributionAuthorIds: p.attributionAuthorIds } : {}),
            ...(p.attributionUrls ? { attributionUrls: p.attributionUrls } : {}),
          }).status === 'conflict',
      );
      if (conflictingCandidate) representative = conflictingCandidate;
    }

    if (representative) {
      const enrichedRep: T = {
        ...representative,
        ...(aggregatedAuthorIds.length > 0 ? { attributionAuthorIds: aggregatedAuthorIds } : {}),
        ...(aggregatedUrls.length > 0 ? { attributionUrls: aggregatedUrls } : {}),
      };
      result.set(exactPostId, {
        exactPostId,
        evaluation,
        representativePost: enrichedRep,
        aggregatedAuthorIds,
        aggregatedUrls,
      });
    }
  }

  return result;
}

export interface TrustedBoundOwnerResult {
  readonly ownerId: string | null;
  readonly conflict: boolean;
  readonly distinctOwnerIds: readonly string[];
}

/**
 * Derives a trusted owner ID strictly from an already-bound page's existing stock posts.
 * Never guesses by first post, display name, or majority vote: succeeds ONLY when all non-empty
 * numeric author IDs in existing stock agree on a single exact numeric ID.
 */
export function resolveTrustedBoundFacebookOwnerId(
  existingPosts: ReadonlyArray<{ readonly authorId?: string | null }>,
): TrustedBoundOwnerResult {
  const seen = new Set<string>();
  for (const post of existingPosts) {
    const cleaned = normalizeFacebookNumericId(String(post.authorId ?? '').replace(/^#/, ''));
    if (cleaned) seen.add(cleaned);
  }
  const distinct = [...seen].sort();
  if (distinct.length === 1 && distinct[0]) {
    return { ownerId: distinct[0], conflict: false, distinctOwnerIds: distinct };
  }
  if (distinct.length > 1) {
    return { ownerId: null, conflict: true, distinctOwnerIds: distinct };
  }
  return { ownerId: null, conflict: false, distinctOwnerIds: [] };
}

export interface ReconciledFacebookTargetOwner {
  readonly status: 'resolved' | 'conflict' | 'unresolved';
  readonly ownerId: string | null;
  readonly reason: string | null;
}

/**
 * Reconciles explicit numeric URL owner ID, gate-verified page entity owner ID, and trusted existing
 * bound subsheet owner ID. Any contradiction between verified sources yields `conflict` (`ownerId: null`).
 */
export function reconcileFacebookTargetOwner(input: {
  readonly targetPageUrl: string | null | undefined;
  readonly resolvedTargetOwnerId?: string | null;
  readonly trustedBoundOwnerId?: string | null;
  readonly ownerResolutionConflict?: boolean;
}): ReconciledFacebookTargetOwner {
  const explicitId = extractFacebookPageNumericId(input.targetPageUrl);
  const entityId = normalizeFacebookNumericId(input.resolvedTargetOwnerId);
  const boundId = normalizeFacebookNumericId(input.trustedBoundOwnerId);

  if (input.ownerResolutionConflict) {
    return {
      status: 'conflict',
      ownerId: null,
      reason: '目标专页实体解析出现多个矛盾页主 ID，已转入归属待核对',
    };
  }
  if (explicitId) {
    if (entityId && entityId !== explicitId) {
      return {
        status: 'conflict',
        ownerId: null,
        reason: `目标链接页主 ID（${explicitId}）与主页实体 ID（${entityId}）矛盾，已转入归属待核对`,
      };
    }
    if (boundId && boundId !== explicitId) {
      return {
        status: 'conflict',
        ownerId: null,
        reason: `目标链接页主 ID（${explicitId}）与既有绑定页主 ID（${boundId}）矛盾，已转入归属待核对`,
      };
    }
    return { status: 'resolved', ownerId: explicitId, reason: null };
  }
  if (entityId && boundId && entityId !== boundId) {
    return {
      status: 'conflict',
      ownerId: null,
      reason: `主页实体页主 ID（${entityId}）与既有绑定页主 ID（${boundId}）矛盾，已转入归属待核对`,
    };
  }
  const chosen = entityId ?? boundId;
  if (chosen) {
    return { status: 'resolved', ownerId: chosen, reason: null };
  }
  return {
    status: 'unresolved',
    ownerId: null,
    reason: '别名专页未解析到可信页主 ID，禁止猜测页主，已转入归属待核对',
  };
}

export interface PartitionFacebookCandidatesOptions {
  readonly ownerResolutionConflict?: boolean;
  readonly strictVanityOwnerRequired?: boolean;
  readonly conflictMessage?: string | null;
}

export function partitionFacebookProfileCandidates<T extends FbAttributionCandidateLike>(
  posts: readonly T[],
  targetPageUrl: string | null | undefined,
  resolvedTargetOwnerId?: string | null,
  options?: PartitionFacebookCandidatesOptions,
): {
  readonly accepted: T[];
  readonly conflictedPosts: T[];
  readonly attributionConflicts: Array<{
    readonly post: T;
    readonly evaluation: FbPageAttributionEvaluation;
  }>;
} {
  const effectiveOwnerId =
    extractFacebookPageNumericId(targetPageUrl) ??
    normalizeFacebookNumericId(resolvedTargetOwnerId);
  const isVanityTarget =
    extractFacebookPageNumericId(targetPageUrl) === null &&
    extractFacebookPageVanitySlug(targetPageUrl) !== null;
  const forceBlockAllFb =
    options?.ownerResolutionConflict === true ||
    (options?.strictVanityOwnerRequired === true && isVanityTarget && effectiveOwnerId === null);

  if (forceBlockAllFb) {
    const reasonCode: FbPageAttributionReasonCode =
      options?.ownerResolutionConflict === true
        ? 'TARGET_OWNER_CONFLICT'
        : 'TARGET_OWNER_UNRESOLVED';
    const message =
      options?.conflictMessage?.trim() ||
      (reasonCode === 'TARGET_OWNER_CONFLICT'
        ? '归属待核对：目标专页页主证据存在冲突，禁止补齐、写表或计为正常查空'
        : '归属待核对：别名专页未取得过门禁页主实体或可信既有绑定，禁止猜测页主或写表');
    const accepted: T[] = [];
    const conflictedPosts: T[] = [];
    const attributionConflicts: Array<{
      readonly post: T;
      readonly evaluation: FbPageAttributionEvaluation;
    }> = [];
    const emittedIds = new Set<string>();
    for (const post of posts) {
      if (post.platform !== 'facebook') {
        accepted.push(post);
        continue;
      }
      conflictedPosts.push(post);
      const exactId = post.postId.trim();
      const dedupeKey = exactId || `idx_${conflictedPosts.length}`;
      if (!emittedIds.has(dedupeKey)) {
        emittedIds.add(dedupeKey);
        attributionConflicts.push({
          post,
          evaluation: {
            status: 'conflict',
            targetOwnerId: null,
            authorOwnerId: normalizeFacebookNumericId(post.authorId),
            permalinkOwnerId: extractFacebookPostUrlOwnerNumericId(post.postUrl),
            reasonCode,
            message,
          },
        });
      }
    }
    return { accepted, conflictedPosts, attributionConflicts };
  }

  const grouped = evaluateFacebookProfileAttributionByExactId(
    posts,
    targetPageUrl,
    resolvedTargetOwnerId,
  );
  const accepted: T[] = [];
  const conflictedPosts: T[] = [];
  const attributionConflicts: Array<{
    readonly post: T;
    readonly evaluation: FbPageAttributionEvaluation;
  }> = [];
  const emittedConflictIds = new Set<string>();

  for (const post of posts) {
    if (post.platform !== 'facebook') {
      accepted.push(post);
      continue;
    }
    const exactId = post.postId.trim();
    if (!exactId) {
      const singleEval = evaluateFacebookPagePostAttribution({
        platform: post.platform,
        targetPageUrl,
        ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
        authorId: post.authorId,
        postUrl: post.postUrl,
        ...(post.originType !== undefined ? { originType: post.originType } : {}),
        ...(post.attributionAuthorIds ? { attributionAuthorIds: post.attributionAuthorIds } : {}),
        ...(post.attributionUrls ? { attributionUrls: post.attributionUrls } : {}),
      });
      if (singleEval.status === 'conflict') {
        conflictedPosts.push(post);
        attributionConflicts.push({ post, evaluation: singleEval });
      } else {
        accepted.push(post);
      }
      continue;
    }

    const entry = grouped.get(exactId);
    if (entry && entry.evaluation.status === 'conflict') {
      conflictedPosts.push(post);
      if (!emittedConflictIds.has(exactId)) {
        emittedConflictIds.add(exactId);
        attributionConflicts.push({
          post: entry.representativePost,
          evaluation: entry.evaluation,
        });
      }
    } else {
      accepted.push(post);
    }
  }

  return { accepted, conflictedPosts, attributionConflicts };
}
