import { isReelPost } from '../types.js';
import {
  evaluateDateWindowAndEarlyStop,
  type DateWindowState,
  type FinalizedFbPostEntry,
  type ParsedFbPost,
} from './fb-packet-parser.js';

export interface FbProfileCandidateTrackerOptions {
  readonly dateFromMs: number | null;
  readonly dateToMs: number | null;
  readonly maxCount: number;
  readonly onlyReels: boolean;
}

export interface FbProfileCandidateAbsorbResult {
  readonly newlySeenCount: number;
  readonly updatedExistingCount: number;
  readonly acceptedCount: number;
  readonly shouldStopEarly: boolean;
}

export interface FbProfileCandidateTracker {
  absorbSnapshot(entries: readonly FinalizedFbPostEntry[]): FbProfileCandidateAbsorbResult;
  snapshotLatest(entries: readonly FinalizedFbPostEntry[]): ParsedFbPost[];
  getAcceptedCount(): number;
  shouldStopEarly(): boolean;
}

function didFbPostMateriallyUpdate(prev: ParsedFbPost, next: ParsedFbPost): boolean {
  if (
    prev.postId !== next.postId ||
    prev.postUrl !== next.postUrl ||
    prev.authorId !== next.authorId ||
    prev.contentText !== next.contentText ||
    prev.originType !== next.originType ||
    prev.publishedAtEpochMs !== next.publishedAtEpochMs ||
    prev.postType !== next.postType
  ) {
    return true;
  }
  const prevAuth = prev.attributionAuthorIds ?? [];
  const nextAuth = next.attributionAuthorIds ?? [];
  if (prevAuth.length !== nextAuth.length) return true;
  const prevUrls = prev.attributionUrls ?? [];
  const nextUrls = next.attributionUrls ?? [];
  return prevUrls.length !== nextUrls.length;
}

/**
 * Shared cross-round candidate tracker for Facebook profile/group extraction (both session and tab-worker).
 * Tracks logical outer stories by their accumulator-internal `recordKey` (`mergeKey`) so that when a Reel
 * placeholder (`videoId`) upgrades in-place to its formal outer `post_id` in a later round:
 * - The existing slot is replaced IN PLACE while preserving first-seen order.
 * - `maxCount`, progress, attribution filtering, and gate early-return NEVER keep stale placeholder duplicates
 *   or lose sibling posts due to double-counting.
 * - `recordKey` lives strictly inside this crawl session and is NEVER persisted as a post ID.
 */
export function createFbProfileCandidateTracker(
  options: FbProfileCandidateTrackerOptions,
): FbProfileCandidateTracker {
  const { dateFromMs, dateToMs, maxCount, onlyReels } = options;
  const seenKeys = new Set<string>();
  const pendingDateKeys = new Set<string>();
  const acceptedOrder: string[] = [];
  const acceptedByKey = new Map<string, ParsedFbPost>();
  let dateState: DateWindowState = { consecutiveOlderNonPinned: 0 };
  let stopEarly = false;

  const hasDateWindow = dateFromMs !== null || dateToMs !== null;
  const isEligibleAfterUpdate = (post: ParsedFbPost): boolean => {
    const ts = post.publishedAtEpochMs;
    if (hasDateWindow && ts === null) return false;
    if (dateToMs !== null && ts !== null && ts > dateToMs) return false;
    if (dateFromMs !== null && ts !== null && ts < dateFromMs) return false;
    if (onlyReels && !isReelPost({ postType: post.postType ?? '其他', postUrl: post.postUrl })) {
      return false;
    }
    return true;
  };

  return {
    absorbSnapshot(entries: readonly FinalizedFbPostEntry[]): FbProfileCandidateAbsorbResult {
      const latestByKey = new Map<string, ParsedFbPost>();
      for (const entry of entries) {
        latestByKey.set(entry.recordKey, entry.post);
      }

      // 1. Update already-accepted entries IN PLACE first (preserving original order) before checking maxCount.
      let updatedExistingCount = 0;
      for (let i = acceptedOrder.length - 1; i >= 0; i -= 1) {
        const key = acceptedOrder[i];
        if (!key) continue;
        const latest = latestByKey.get(key);
        if (!latest) continue;
        const prev = acceptedByKey.get(key);
        if (!isEligibleAfterUpdate(latest)) {
          acceptedOrder.splice(i, 1);
          acceptedByKey.delete(key);
          updatedExistingCount += 1;
          continue;
        }
        if (!prev || didFbPostMateriallyUpdate(prev, latest)) {
          updatedExistingCount += 1;
        }
        acceptedByKey.set(key, latest);
      }

      // 2. Evaluate strictly fresh entries (or previously null-date placeholders upgraded with a timestamp).
      const freshEntries: FinalizedFbPostEntry[] = [];
      let newlySeenCount = 0;
      for (const entry of entries) {
        if (!seenKeys.has(entry.recordKey)) {
          seenKeys.add(entry.recordKey);
          newlySeenCount += 1;
          if (hasDateWindow && entry.post.publishedAtEpochMs === null) {
            pendingDateKeys.add(entry.recordKey);
          }
          freshEntries.push(entry);
          continue;
        }
        if (pendingDateKeys.has(entry.recordKey) && entry.post.publishedAtEpochMs !== null) {
          pendingDateKeys.delete(entry.recordKey);
          updatedExistingCount += 1;
          freshEntries.push(entry);
        }
      }

      if (freshEntries.length > 0) {
        const keyByPostRef = new Map<ParsedFbPost, string>();
        const freshPosts: ParsedFbPost[] = [];
        for (const entry of freshEntries) {
          keyByPostRef.set(entry.post, entry.recordKey);
          freshPosts.push(entry.post);
        }
        const evalRes = evaluateDateWindowAndEarlyStop(freshPosts, dateFromMs, dateToMs, dateState);
        dateState = evalRes.state;
        for (const post of evalRes.accepted) {
          if (acceptedOrder.length >= maxCount) break;
          if (
            onlyReels &&
            !isReelPost({ postType: post.postType ?? '其他', postUrl: post.postUrl })
          ) {
            continue;
          }
          const key = keyByPostRef.get(post);
          if (!key || acceptedByKey.has(key)) continue;
          acceptedOrder.push(key);
          acceptedByKey.set(key, post);
        }
        if (evalRes.shouldStopEarly) {
          stopEarly = true;
        }
      }

      return {
        newlySeenCount,
        updatedExistingCount,
        acceptedCount: acceptedOrder.length,
        shouldStopEarly: stopEarly,
      };
    },

    snapshotLatest(entries: readonly FinalizedFbPostEntry[]): ParsedFbPost[] {
      const latestByKey = new Map<string, ParsedFbPost>();
      for (const entry of entries) {
        latestByKey.set(entry.recordKey, entry.post);
      }
      const out: ParsedFbPost[] = [];
      for (const key of acceptedOrder) {
        if (out.length >= maxCount) break;
        const latest = latestByKey.get(key) ?? acceptedByKey.get(key);
        if (!latest) continue;
        if (!isEligibleAfterUpdate(latest)) continue;
        out.push(latest);
      }
      return out;
    },

    getAcceptedCount(): number {
      return acceptedOrder.length;
    },

    shouldStopEarly(): boolean {
      return stopEarly;
    },
  };
}
