import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import type { StudioPromptExecutor } from './job-executors.js';
import { StudioCooldownRegistry, isStudioRateLimitError } from './model-and-cooldown-guard.js';
import { isFatalStudioError } from './prompt-engine.js';
import type { StudioPromptExecutionResult } from './studio-driver.js';
import type { SafeTextSegment } from './text-segmenter.js';
import {
  buildTranslateBatchPrompt,
  parseTranslateBatchJson,
  type DirectTranslateBatchRequest,
} from './translate-batch.js';
import type { ThinkingLevel } from './types.js';

export interface PendingTranslateSegmentItem {
  readonly idx: number;
  readonly origItemIdx: number;
  readonly segment: SafeTextSegment;
  readonly text: string;
}

export interface DirectTranslatePoolResult {
  readonly gateError: string | null;
  readonly quotaError: string | null;
  readonly lastError: string;
  readonly observedThinkingLevel: string | undefined;
  readonly observedThinkingFallback: boolean;
  readonly segmentTranslations: ReadonlyMap<number, ReadonlyMap<number, string>>;
  readonly joinedProfileIds: readonly string[];
}

export async function runDirectTranslateDynamicPool(params: {
  readonly host: PluginHostSdk;
  readonly req: DirectTranslateBatchRequest;
  readonly initialUsableProfiles: readonly string[];
  readonly initialReservedLegacy: readonly string[];
  readonly lockedFixedProfileIds?: readonly string[];
  readonly chunks: ReadonlyArray<ReadonlyArray<PendingTranslateSegmentItem>>;
  readonly modelId: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly responseTimeoutSeconds: number;
  readonly cooldownRegistry: StudioCooldownRegistry;
  readonly combinedSignal: AbortSignal;
  readonly withProfileExecutor: <T>(
    profileId: string,
    opLabel: string,
    signal: AbortSignal,
    fn: (executePrompt: StudioPromptExecutor) => Promise<T>,
  ) => Promise<T>;
  readonly onThinkingFallback: (
    modelId: string,
    thinkingLevel: ThinkingLevel,
    res: StudioPromptExecutionResult,
  ) => void;
  readonly pollIntervalMs?: number;
}): Promise<DirectTranslatePoolResult> {
  const {
    host,
    req,
    initialUsableProfiles,
    initialReservedLegacy,
    lockedFixedProfileIds,
    chunks,
    modelId,
    thinkingLevel,
    responseTimeoutSeconds,
    cooldownRegistry,
    combinedSignal,
    withProfileExecutor,
    onThinkingFallback,
    pollIntervalMs,
  } = params;

  const batchQueue: Array<Array<PendingTranslateSegmentItem>> = chunks.map((c) => [...c]);
  const initialUsableSet = new Set(initialUsableProfiles);
  const initialLegacySet = new Set(initialReservedLegacy);
  const excludedProfileIds = new Set<string>();
  const activeWorkersSet = new Set<string>();

  let gateError: string | null = null;
  let quotaError: string | null = null;
  let lastError = '';
  let observedThinkingLevel: string | undefined;
  let observedThinkingFallback = false;
  const requeuedBatches = new Set<string>();
  const itemAttempts = new Map<number, number>();
  const segmentTranslations = new Map<number, Map<number, string>>();
  const MAX_ATTEMPTS_PER_ITEM = 4;

  const poolRes = await runDynamicCarrierPool({
    serviceId: 'ai-studio',
    host,
    initialProfileIds: initialUsableProfiles,
    ...(lockedFixedProfileIds && lockedFixedProfileIds.length > 0
      ? { fixedProfileIds: lockedFixedProfileIds }
      : {}),
    excludedProfileIds,
    hasRemainingWork: () => batchQueue.length > 0 && !combinedSignal.aborted,
    getMaxConcurrency: () => Math.max(1, host.workboard.getBrowserConcurrency()),
    signal: combinedSignal,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    runWorker: async (profileId, ctx) => {
      if (cooldownRegistry.getActiveCooldown(profileId, modelId)) {
        excludedProfileIds.add(profileId);
        return;
      }

      let workerOwnedLegacyReservation = false;
      if (!initialUsableSet.has(profileId) && !initialLegacySet.has(profileId)) {
        const isNonCdp = Boolean(host.workers?.isSupported(profileId));
        if (!isNonCdp) {
          const res = await host.workboard.tryReserve([profileId]);
          if (!res.reservedIds.includes(profileId)) {
            return;
          }
          workerOwnedLegacyReservation = true;
        }
      }

      activeWorkersSet.add(profileId);
      try {
        while (!combinedSignal.aborted && ctx.isStillReady()) {
          if (cooldownRegistry.getActiveCooldown(profileId, modelId)) {
            excludedProfileIds.add(profileId);
            break;
          }
          const batch = batchQueue.shift();
          if (!batch || batch.length === 0) break;

          const remaining = new Map(batch.map((it) => [it.idx, it]));
          let carrierBroken = false;
          let hitRateLimit = false;
          const maxLoopAttempts = batch.length === 1 ? 2 : 1;

          for (let attempt = 1; attempt <= maxLoopAttempts && remaining.size > 0; attempt += 1) {
            if (combinedSignal.aborted) break;
            const reqItems = [...remaining.values()];
            for (const it of reqItems) {
              itemAttempts.set(it.idx, (itemAttempts.get(it.idx) ?? 0) + 1);
            }
            const expectedIndices = reqItems.map((it) => it.idx);
            const sourceByIndex = new Map(reqItems.map((it) => [it.idx, it.text]));
            try {
              const prompt = buildTranslateBatchPrompt(
                reqItems.map((it) => ({ idx: it.idx, text: it.text })),
                req.targetLang,
                req.context,
              );
              const res = await withProfileExecutor(
                profileId,
                'ai-studio-workbench:translate-batch',
                combinedSignal,
                (executePrompt) =>
                  executePrompt({
                    prompt,
                    modelId,
                    thinkingLevel,
                    timeoutMs: responseTimeoutSeconds * 1000,
                    signal: combinedSignal,
                  }),
              );
              if (res.actualThinkingLevel) {
                observedThinkingLevel = res.actualThinkingLevel;
              }
              if (res.thinkingFallbackUsed) {
                observedThinkingFallback = true;
                onThinkingFallback(modelId, thinkingLevel, res);
              }
              if (!res.ok) {
                throw Error(res.error || 'AI Studio 翻译返回失败');
              }
              const parsed = parseTranslateBatchJson(res.text, expectedIndices, {
                sourceByIndex,
                targetLang: req.targetLang,
              });
              const batchCorrupted =
                parsed.duplicateIndices.length > 0 ||
                parsed.unexpectedIndices.length > 0 ||
                parsed.invalidItems.some(
                  (inv) =>
                    inv.reason === 'CROSS_ITEM_URL_MERGED' ||
                    inv.reason === 'JSON_BATCH_ARTIFACT_LEAK',
                );
              if (batchCorrupted && reqItems.length > 1) {
                lastError = `AI Studio 批量返回结构异常（重复=${parsed.duplicateIndices.length} 越界=${parsed.unexpectedIndices.length} 校验拦截=${parsed.invalidItems.length}），将自动拆批重试`;
                break;
              }
              for (const [idx, translatedText] of parsed.translations.entries()) {
                const segItem = remaining.get(idx);
                if (segItem) {
                  let perItem = segmentTranslations.get(segItem.origItemIdx);
                  if (!perItem) {
                    perItem = new Map<number, string>();
                    segmentTranslations.set(segItem.origItemIdx, perItem);
                  }
                  perItem.set(segItem.segment.segmentIndex, translatedText);
                }
                remaining.delete(idx);
              }
              if (parsed.missingIndices.length > 0) {
                const invSummary = parsed.invalidItems
                  .slice(0, 3)
                  .map((inv) => `#${inv.idx}:${inv.reason}`)
                  .join(', ');
                lastError = invSummary
                  ? `AI Studio 漏回或复验拦截 ${parsed.missingIndices.length} 条（${invSummary}）`
                  : `AI Studio 漏回 ${parsed.missingIndices.length} 条翻译结果`;
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              lastError = msg;
              if (isFatalStudioError(msg) || isStudioRateLimitError(msg)) {
                carrierBroken = true;
                excludedProfileIds.add(profileId);
                if (
                  msg.startsWith('VERIFICATION_REQUIRED:') ||
                  msg.includes('VERIFICATION_REQUIRED')
                ) {
                  gateError = msg;
                } else if (isStudioRateLimitError(msg)) {
                  hitRateLimit = true;
                  quotaError = msg;
                  cooldownRegistry.recordCooldown({
                    profileId,
                    modelId,
                    durationMs: 60_000,
                    reason: msg,
                  });
                }
                break;
              }
            }
          }

          if (carrierBroken) {
            // Strictly respect rate limits: NEVER requeue to rotate other accounts on quota/rate-limit!
            if (!hitRateLimit) {
              const leftItems = [...remaining.values()];
              const batchKey = leftItems.map((it) => it.idx).join(',');
              if (
                leftItems.length > 0 &&
                !requeuedBatches.has(batchKey) &&
                !combinedSignal.aborted
              ) {
                requeuedBatches.add(batchKey);
                batchQueue.push(leftItems);
              }
            }
            break;
          }

          if (remaining.size > 0 && !combinedSignal.aborted) {
            const retryable = [...remaining.values()].filter(
              (it) => (itemAttempts.get(it.idx) ?? 0) < MAX_ATTEMPTS_PER_ITEM,
            );
            if (retryable.length > 0 && (batch.length > 1 || retryable.length < batch.length)) {
              const nextChunkSize =
                retryable.length > 5
                  ? 5
                  : retryable.length > 1
                    ? Math.max(1, Math.floor(retryable.length / 2))
                    : 1;
              for (let s = 0; s < retryable.length; s += nextChunkSize) {
                batchQueue.unshift(retryable.slice(s, s + nextChunkSize));
              }
            }
          }
        }
      } finally {
        activeWorkersSet.delete(profileId);
        if (workerOwnedLegacyReservation) {
          host.workboard.releaseReservation([profileId]);
        }
      }
    },
  });

  return {
    gateError,
    quotaError,
    lastError,
    observedThinkingLevel,
    observedThinkingFallback,
    segmentTranslations,
    joinedProfileIds: poolRes.joinedProfileIds,
  };
}
