import type { UnifiedPostRecord } from '../../../../src/shared/plugin-sdk.js';
import {
  classifyFacebookGate,
  classifyFacebookGateSignals,
  FB_GATE_SERIALIZABLE_RULES,
  type FacebookGateDecision,
  type FacebookGateDomFeatures,
  type FacebookGateSerializableRules,
  type FacebookGateSignals,
  type FacebookGateStatus,
} from '../../shared/fb-gate-rules.js';
import { partitionFacebookProfileCandidates } from '../../shared/fb-page-attribution.js';
import { extractPlatformWithTabWorker } from '../tab-worker-platform-extract.js';
import {
  evaluateCrawlCoverageSummary,
  type AdapterExtractInput,
  type AdapterExtractResult,
  type CrawlStopReason,
  type PlatformPostAdapter,
} from './adapter.js';
import {
  createFbStreamAccumulator,
  filterPostsForTargetUrl,
  type ParsedFbPost,
} from './fb-packet-parser.js';
import { createFbProfileCandidateTracker } from './fb-profile-candidate-tracker.js';

export type FbSecurityGateStatus = FacebookGateStatus;

export function detectFbSecurityGate(
  url: string,
  bodyText: string,
  dom?: FacebookGateDomFeatures,
): { status: FbSecurityGateStatus; reason: string | null } {
  return classifyFacebookGate({
    url,
    bodyText,
    ...(dom ? { dom } : {}),
  });
}

function toUnifiedPostRecord(post: ParsedFbPost): UnifiedPostRecord {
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

const FB_SSR_SCRIPT_KEYWORDS = [
  'creation_story',
  'comet_sections',
  'feedback',
  'attachments',
  'timeline_list_feed_units',
  'group_feed',
  'video_home',
  'short_form_video_context',
  'story',
  'delegate_page',
  'profile_id',
  'userID',
  'pageID',
  'vanity',
] as const;

async function readPageSsrJsonScripts(session: AdapterExtractInput['session']): Promise<string[]> {
  return session.page.evaluate(
    (keywords) => {
      const scripts = Array.from(document.querySelectorAll('script[type="application/json"]'));
      const out: string[] = [];
      for (const el of scripts) {
        const text = el.textContent;
        if (!text || text.trim().length <= 2) continue;
        if (!keywords.some((kw) => text.includes(kw))) continue;
        out.push(text);
      }
      return out;
    },
    [...FB_SSR_SCRIPT_KEYWORDS],
  );
}

/**
 * Evaluates Facebook gate signals strictly INSIDE the browser page using the shared
 * `FB_GATE_SERIALIZABLE_RULES` and returns ONLY fixed boolean flags — NEVER raw login text,
 * pairing codes, titles, cookies, or form input values.
 */
async function evaluatePageGateInBrowser(
  session: AdapterExtractInput['session'],
): Promise<FacebookGateDecision> {
  const signals = await session.page.evaluate(
    (arg: {
      readonly urlFallback: string;
      readonly rules: FacebookGateSerializableRules;
    }): FacebookGateSignals => {
      const pageUrl =
        typeof window !== 'undefined' && window.location?.href
          ? window.location.href
          : arg.urlFallback;
      const lowerUrl = pageUrl.toLowerCase();
      const title = document.title || '';
      const text = (document.body?.innerText || '').slice(0, 4000);
      const combined = title ? `${title}\n${text}` : text;
      const lowerCombined = combined.toLowerCase();
      const { rules } = arg;

      const hasVerificationSignal =
        rules.verificationUrlTokens.some((tok) => lowerUrl.includes(tok)) ||
        rules.verificationLowerSubstrings.some((tok) => lowerCombined.includes(tok)) ||
        rules.verificationExactSubstrings.some((tok) => combined.includes(tok)) ||
        rules.verificationRegexRules.some((r) => new RegExp(r.source, r.flags).test(combined));

      let stripped = combined;
      let hasQrLoginPairing = false;
      for (const r of rules.qrPairingRegexRules) {
        const re = new RegExp(r.source, r.flags);
        if (re.test(stripped)) {
          hasQrLoginPairing = true;
          re.lastIndex = 0;
          stripped = stripped.replace(re, ' ');
        }
      }
      const hasStandaloneCodeChallenge = rules.standaloneCodeChallengeRegexRules.some((r) =>
        new RegExp(r.source, r.flags).test(stripped),
      );

      const hasLoginUrlOrText =
        rules.loginUrlTokens.some((tok) => lowerUrl.includes(tok)) ||
        rules.loginLowerSubstrings.some((tok) => lowerCombined.includes(tok)) ||
        rules.loginExactSubstrings.some((tok) => combined.includes(tok));

      const hasLoginForm =
        document.querySelector('form input[name="email"], input#email') !== null &&
        document.querySelector('form input[name="pass"], input#pass') !== null;
      const hasLoginDialog =
        document.querySelector(
          '[role="dialog"] input[name="email"], [role="dialog"] input#email, [role="dialog"] input[name="pass"], [role="dialog"] input#pass, [aria-modal="true"] input[name="email"], [aria-modal="true"] input[name="pass"]',
        ) !== null;
      const hasFeedContent =
        document.querySelector('[role="feed"], [data-pagelet*="Feed"]') !== null;

      return {
        hasVerificationSignal,
        hasStandaloneCodeChallenge,
        hasQrLoginPairing,
        hasLoginUrlOrText,
        hasLoginForm,
        hasLoginDialog,
        hasFeedContent,
      };
    },
    { urlFallback: session.page.url(), rules: FB_GATE_SERIALIZABLE_RULES },
  );
  return classifyFacebookGateSignals(signals);
}

export function createFacebookAdapter(): PlatformPostAdapter {
  return {
    platform: 'facebook',
    phase: 1,
    enabled: true,
    resolveInitialUrl: () => 'about:blank',
    extractWithTabWorker(input) {
      return extractPlatformWithTabWorker({ ...input, platform: 'facebook' });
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
        onCheckpoint,
      } = input;
      const warnings: string[] = [];
      const acc = createFbStreamAccumulator(targetUrl, mode);
      const MAX_PENDING_RESPONSES = 120;
      interface BufferedRoundResponse {
        readonly round: number;
        readonly readText: () => Promise<string>;
      }
      let currentRound = 0;
      let closed = false;
      let pendingResponses: BufferedRoundResponse[] = [];

      const discardPending = () => {
        closed = true;
        pendingResponses = [];
      };

      const detach = session.onResponse(
        (res) => res.url.includes('/api/graphql') && res.status >= 200 && res.status < 400,
        (res) => {
          if (closed || signal.aborted) return;
          if (pendingResponses.length >= MAX_PENDING_RESPONSES) return;
          pendingResponses.push({
            round: currentRound,
            readText: () => res.text(),
          });
        },
      );

      const takePendingResponses = (): BufferedRoundResponse[] => {
        if (pendingResponses.length === 0) return [];
        const batch = pendingResponses;
        pendingResponses = [];
        return batch;
      };

      const ingestApprovedResponses = async (batch: readonly BufferedRoundResponse[]) => {
        for (const item of batch) {
          if (closed || signal.aborted) break;
          try {
            const body = await item.readText();
            if (closed || signal.aborted) break;
            acc.ingestNdjsonText(body);
          } catch {
            // Ignore aborted response body reads
          }
        }
      };

      /**
       * Checks the browser gate BEFORE draining/reading any buffered GraphQL responses.
       * Any responses arriving during the gate check itself are preserved and drained once OK,
       * while responses arriving DURING `ingestApprovedResponses` remain in `pendingResponses`
       * for the next gate check (never unconditionally dropped between passing rounds).
       */
      const verifyGateAndIngestPending = async (): Promise<
        | { readonly ok: true; readonly ingestedCount: number }
        | { readonly ok: false; readonly gate: FacebookGateDecision }
      > => {
        if (signal.aborted) {
          discardPending();
          return { ok: true, ingestedCount: 0 };
        }
        const gate = await evaluatePageGateInBrowser(session);
        if (gate.status !== 'OK') {
          discardPending();
          return { ok: false, gate };
        }
        if (signal.aborted) {
          discardPending();
          return { ok: true, ingestedCount: 0 };
        }
        const batch = takePendingResponses();
        if (batch.length > 0) {
          await ingestApprovedResponses(batch);
        }
        return { ok: true, ingestedCount: batch.length };
      };

      try {
        session.guard();
        await session.page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 35_000,
        });
        await session.page.waitForTimeout(2_000);
        session.guard();

        // Initial load: check gate FIRST, then ingest all buffered initial responses (including those arriving mid-gate)
        const initialCheck = await verifyGateAndIngestPending();
        if (!initialCheck.ok) {
          return {
            status: initialCheck.gate.status,
            posts: [],
            errorCode: initialCheck.gate.status,
            errorMessage: initialCheck.gate.reason ?? initialCheck.gate.status,
            warnings,
          };
        }

        const ssrScripts = await readPageSsrJsonScripts(session);
        for (const scriptText of ssrScripts) {
          acc.ingestSsrScriptText(scriptText);
        }

        if (mode === 'single' || mode === 'batch') {
          currentRound += 1;
          await session.page.waitForTimeout(1_200);
          session.guard();
          const waitCheck = await verifyGateAndIngestPending();
          if (!waitCheck.ok) {
            return {
              status: waitCheck.gate.status,
              posts: [],
              errorCode: waitCheck.gate.status,
              errorMessage: waitCheck.gate.reason ?? waitCheck.gate.status,
              warnings,
            };
          }
          // Bounded wrap-up if a response arrived while reading the wait batch (at most 1 extra gate check)
          if (!closed && !signal.aborted && pendingResponses.length > 0) {
            const tailCheck = await verifyGateAndIngestPending();
            if (!tailCheck.ok) {
              return {
                status: tailCheck.gate.status,
                posts: [],
                errorCode: tailCheck.gate.status,
                errorMessage: tailCheck.gate.reason ?? tailCheck.gate.status,
                warnings,
              };
            }
          }
          const all = acc.finalize();
          const filtered = filterPostsForTargetUrl(all, targetUrl).map(toUnifiedPostRecord);
          if (filtered.length === 0) {
            warnings.push(`未在数据包中解析出目标贴文 (${targetUrl})`);
          }
          onProgress?.(filtered.length);
          return {
            status: 'OK',
            posts: filtered,
            warnings,
          };
        }

        const tracker = createFbProfileCandidateTracker({
          dateFromMs,
          dateToMs,
          maxCount,
          onlyReels: Boolean(onlyReels),
        });
        let zeroNewScrolls = 0;

        const absorbNewPosts = () => {
          const res = tracker.absorbSnapshot(acc.finalizeEntries());
          if (res.newlySeenCount > 0 || res.updatedExistingCount > 0) {
            onProgress?.(res.acceptedCount);
          }
          return res.newlySeenCount + res.updatedExistingCount;
        };

        const buildFinalProfileResult = (
          status: AdapterExtractResult['status'],
          gateError?: FacebookGateDecision,
        ): AdapterExtractResult => {
          const rawFinalPosts = tracker
            .snapshotLatest(acc.finalizeEntries())
            .map(toUnifiedPostRecord);

          if (mode === 'profile') {
            const resolvedTargetOwnerId = acc.getResolvedTargetOwnerId();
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
              status,
              posts: accepted,
              ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
              ...(attributionConflicts.length > 0
                ? { attributionConflicts: attributionConflicts.map((c) => c.post) }
                : {}),
              ...(gateError
                ? {
                    errorCode: gateError.status,
                    errorMessage: gateError.reason ?? gateError.status,
                  }
                : {}),
              warnings,
            };
          }

          return {
            status,
            posts: rawFinalPosts,
            ...(gateError
              ? {
                  errorCode: gateError.status,
                  errorMessage: gateError.reason ?? gateError.status,
                }
              : {}),
            warnings,
          };
        };

        const emitGateVerifiedCheckpoint = (round: number): void => {
          if (!onCheckpoint) return;
          const res = buildFinalProfileResult('OK');
          if (res.posts.length === 0 && (res.attributionConflicts?.length ?? 0) === 0) return;
          onCheckpoint({
            round,
            posts: res.posts,
            ...(res.attributionConflicts && res.attributionConflicts.length > 0
              ? { attributionConflicts: res.attributionConflicts }
              : {}),
            ...(res.resolvedTargetOwnerId
              ? { resolvedTargetOwnerId: res.resolvedTargetOwnerId }
              : {}),
            converged: true,
            stopReason: 'timeout',
            coverage: evaluateCrawlCoverageSummary({
              stopReason: 'timeout',
              posts: res.posts,
              requestedDateFromMs: dateFromMs,
              requestedDateToMs: dateToMs,
            }),
          });
        };

        const buildInterruptedPartialResult = (err: unknown): AdapterExtractResult | null => {
          const res = buildFinalProfileResult('ERROR');
          if (res.posts.length === 0 && (res.attributionConflicts?.length ?? 0) === 0) {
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
          return {
            ...res,
            status: 'ERROR',
            partialRecoverable: true,
            stopReason,
            coverage: evaluateCrawlCoverageSummary({
              stopReason,
              posts: res.posts,
              requestedDateFromMs: dateFromMs,
              requestedDateToMs: dateToMs,
            }),
            errorCode,
            errorMessage: reasonStr || errorCode,
          };
        };

        absorbNewPosts();
        emitGateVerifiedCheckpoint(0);

        // Bounded drain if responses arrived while reading the initial batch and we still need posts
        for (let drainPass = 0; drainPass < 2; drainPass++) {
          if (
            closed ||
            signal.aborted ||
            tracker.shouldStopEarly() ||
            tracker.getAcceptedCount() >= maxCount ||
            pendingResponses.length === 0
          ) {
            break;
          }
          const tailCheck = await verifyGateAndIngestPending();
          if (!tailCheck.ok) {
            return buildFinalProfileResult(tailCheck.gate.status, tailCheck.gate);
          }
          if (absorbNewPosts() > 0) {
            emitGateVerifiedCheckpoint(0);
          }
        }

        let sessionStopReason: CrawlStopReason = 'scroll_cap';
        const maxScrollRounds = Math.min(250, Math.max(10, Math.ceil(maxCount / 2) + 8));
        for (let round = 0; round < maxScrollRounds; round++) {
          if (signal.aborted) {
            sessionStopReason =
              signal.reason === 'ITEM_TOTAL_TIMEOUT'
                ? 'total_timeout'
                : signal.reason === 'ITEM_TIMEOUT'
                  ? 'timeout'
                  : 'stopped';
            break;
          }
          if (tracker.shouldStopEarly()) {
            sessionStopReason = 'date_boundary';
            break;
          }
          if (tracker.getAcceptedCount() >= maxCount) {
            sessionStopReason = 'max_count_cap';
            break;
          }
          currentRound += 1;
          try {
            session.guard();
            await session.page.evaluate(() => {
              window.scrollBy({
                top: Math.max(700, window.innerHeight * 0.85),
                behavior: 'smooth',
              });
            });
            await session.page.waitForTimeout(2_200);
            session.guard();

            // Check gate BEFORE reading or parsing any buffered GraphQL responses from this round
            const scrollCheck = await verifyGateAndIngestPending();
            if (!scrollCheck.ok) {
              return buildFinalProfileResult(scrollCheck.gate.status, scrollCheck.gate);
            }

            const newCount = absorbNewPosts();
            if (newCount === 0) {
              zeroNewScrolls += 1;
              if (zeroNewScrolls >= 4) {
                sessionStopReason = dateFromMs !== null ? 'no_new_early_stop' : 'exhausted';
                break;
              }
            } else {
              zeroNewScrolls = 0;
              emitGateVerifiedCheckpoint(round + 1);
            }
          } catch (scrollErr) {
            if (signal.aborted) {
              const partial = buildInterruptedPartialResult(scrollErr);
              if (partial) return partial;
            }
            throw scrollErr;
          }
        }

        if (signal.aborted) {
          const partial = buildInterruptedPartialResult(signal.reason ?? 'ABORTED');
          if (partial) return partial;
          const reasonStr =
            typeof signal.reason === 'string' && signal.reason.trim().length > 0
              ? signal.reason.trim()
              : 'ABORTED';
          return {
            ...buildFinalProfileResult('ERROR'),
            status: 'ERROR',
            errorCode:
              reasonStr === 'ITEM_TOTAL_TIMEOUT'
                ? 'ITEM_TOTAL_TIMEOUT'
                : reasonStr === 'ITEM_TIMEOUT'
                  ? 'ITEM_TIMEOUT'
                  : 'EXTRACTION_INTERRUPTED',
            errorMessage: reasonStr,
          };
        }

        // Bounded wrap-up before returning OK: if unchecked responses arrived during final read, verify gate once more
        for (let tailPass = 0; tailPass < 2; tailPass++) {
          if (
            closed ||
            signal.aborted ||
            tracker.shouldStopEarly() ||
            tracker.getAcceptedCount() >= maxCount ||
            pendingResponses.length === 0
          ) {
            break;
          }
          const tailCheck = await verifyGateAndIngestPending();
          if (!tailCheck.ok) {
            return buildFinalProfileResult(tailCheck.gate.status, tailCheck.gate);
          }
          absorbNewPosts();
        }

        const finalOk = buildFinalProfileResult('OK');
        const resolvedStopReason: CrawlStopReason = tracker.shouldStopEarly()
          ? 'date_boundary'
          : tracker.getAcceptedCount() >= maxCount
            ? 'max_count_cap'
            : sessionStopReason;
        return {
          ...finalOk,
          stopReason: resolvedStopReason,
          coverage: evaluateCrawlCoverageSummary({
            stopReason: resolvedStopReason,
            posts: finalOk.posts,
            requestedDateFromMs: dateFromMs,
            requestedDateToMs: dateToMs,
          }),
        };
      } finally {
        discardPending();
        detach();
      }
    },
  };
}
