import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PluginHostSdk, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import { lookupEphemeralMediaHint } from './adapters/fb-packet-parser.js';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  OCR_CHUNK_SIZE,
  resolveAudioStreamBatchSize,
} from './enrichment-stream-runner.js';
import {
  GENERATED_OCR_SOURCE_SENTINEL,
  GENERATED_TRANSCRIPT_SOURCE_SENTINEL,
  computeSourceTextFingerprint,
  formatBackfillAudioProviderLabel,
  formatBackfillOcrProviderLabel,
  formatBackfillTranslationProviderLabel,
  type BackfillFieldItemDetail,
  type BackfillFieldKey,
  type BackfillThinkingLevel,
  type MutableBackfillServiceCalls,
  type StagedBackfillPlanPayload,
} from './library-backfill-schema.js';
import {
  defaultSimulatedBackfillProviders,
  type BackfillSimulatedProviders,
  type RuntimeBackfillControl,
} from './library-backfill-settle.js';
import type { PostLibraryBackfillStore } from './library-backfill-store.js';
import {
  PostLibraryEnrichmentCacheStore,
  classifyNegativeCacheableError,
  computeSourceHash,
  isNonNegativeCacheableError,
  type EnrichmentCacheFieldKey,
} from './library-enrichment-cache.js';
import { translateBatchWithRouter } from './translation-router.js';
import { DEFAULT_MAX_AUDIO_DURATION_SEC } from './types.js';
import { captureVideoFrameAtOneSecond } from './video-frame-capture.js';

const OcrItemResultSchema = z.object({
  source: z.string().optional(),
  status: z.string(),
  outcomeKind: z.string().optional(),
  ocrText: z.string().default(''),
  translatedText: z.string().default(''),
  error: z.string().optional(),
});

const OcrResponseSchema = z.object({
  status: z.string(),
  results: z.array(OcrItemResultSchema).default([]),
  error: z.string().optional(),
});

const TranscribeItemResultSchema = z.object({
  postUrl: z.string().optional(),
  mediaUrl: z.string().optional(),
  status: z.string().optional(),
  transcript: z.string().default(''),
  translation: z.string().default(''),
  error: z.string().optional(),
});

const TranscribeResponseSchema = z.object({
  status: z.string().optional(),
  ok: z.boolean().optional(),
  results: z.array(TranscribeItemResultSchema).optional(),
  transcript: z.string().optional(),
  translation: z.string().optional(),
  error: z.string().optional(),
});

const PollDirectStreamItemSchema = z.object({
  seq: z.number().int(),
  itemIndex: z.number().int(),
  result: TranscribeItemResultSchema,
});

const PollDirectStreamResponseSchema = z.object({
  ok: z.boolean().optional(),
  found: z.boolean().optional(),
  items: z.array(PollDirectStreamItemSchema).default([]),
  done: z.boolean().optional(),
  error: z.string().optional(),
});

export interface BackfillBatchEnrichContext {
  readonly accountScope: string;
  readonly batchId: string;
  readonly platform: PostPlatform;
  readonly stagedPlan: StagedBackfillPlanPayload;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly ctrl: RuntimeBackfillControl;
  readonly isStopFlagged: () => boolean;
  readonly serviceCalls: MutableBackfillServiceCalls;
  readonly persistServiceCallsSnapshot: () => void;
  readonly updateProgress: (counts: {
    readonly ocrDone: number;
    readonly audioDone: number;
    readonly translateDone: number;
    readonly waitingService: string | null;
  }) => void;
  readonly now: () => number;
}

export interface BackfillProvidersWithBatch extends BackfillSimulatedProviders {
  readonly runBatchEnrich?: (ctx: BackfillBatchEnrichContext) => Promise<void>;
}

export interface ProductionBackfillProvidersOptions {
  readonly host: PluginHostSdk;
  readonly cacheStore?: PostLibraryEnrichmentCacheStore | null;
  readonly targetLang?: string;
  readonly maxAudioDurationSec?: number;
  readonly maxAudioBytes?: number;
  readonly ocrConcurrency?: number;
  readonly audioConcurrency?: number;
  readonly aiTranslateBatchSize?: number;
  readonly streamPollIntervalMs?: number;
}

function resolvePostKey(postId: string, postUrl: string): string {
  return postId.trim() || postUrl.trim() || 'unknown';
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAlreadyTerminalOrGenerated(status: string): boolean {
  return (
    status === 'generated' ||
    status === 'confirmed' ||
    status === 'skipped' ||
    status === 'quarantined' ||
    status === 'conflict'
  );
}

function resolveMediaHint(postId: string, postUrl: string): string | undefined {
  const byUrl = postUrl.trim() ? lookupEphemeralMediaHint(postUrl) : null;
  if (byUrl) return byUrl;
  const byId = postId.trim() ? lookupEphemeralMediaHint(postId) : null;
  return byId ?? undefined;
}

function isRiskOrGateError(msg: string): boolean {
  return /VERIFICATION_REQUIRED|LOGIN_REQUIRED|FB_RATE_LIMITED|CRAWL_THROTTLED|AUTH_EXPIRED|CHECKPOINT|CAPTCHA/i.test(
    msg,
  );
}

function isVideoHtmlPostUrlForOcr(source: string, postUrl: string, postType: string): boolean {
  const trimmed = source.trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return false;
  if (/\.(?:jpg|jpeg|png|webp|gif|bmp)(?:\?|#|$)/i.test(trimmed)) return false;
  const isVideoType =
    postType === '短视频' ||
    postType === '视频' ||
    /\/(reel|reels|shorts|video|videos|watch)\b/i.test(trimmed);
  if (trimmed === postUrl.trim() && isVideoType) return true;
  return /^https?:\/\/(?:www\.|m\.)?(?:facebook\.com|fb\.watch|instagram\.com|tiktok\.com|youtube\.com|youtu\.be)\//i.test(
    trimmed,
  );
}

export function createProductionBackfillProviders(
  opts: ProductionBackfillProvidersOptions,
): BackfillProvidersWithBatch {
  const sim = defaultSimulatedBackfillProviders();
  const targetLang = opts.targetLang ?? 'zh-CN';
  const maxAudioDurationSec = opts.maxAudioDurationSec ?? DEFAULT_MAX_AUDIO_DURATION_SEC;
  const maxAudioBytes = opts.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  const ocrConcurrency = Math.max(1, Math.min(8, opts.ocrConcurrency ?? 3));
  const audioConcurrency = Math.max(1, Math.min(8, opts.audioConcurrency ?? 4));
  const aiTranslateBatchSize = Math.max(1, Math.min(40, opts.aiTranslateBatchSize ?? 12));
  const pollIntervalMs = Math.max(100, opts.streamPollIntervalMs ?? 350);
  const cacheStore = opts.cacheStore ?? null;

  const invokeOcrForUrls = async (params: {
    readonly images: readonly string[];
    readonly profileId?: string;
    readonly signal: AbortSignal;
  }) => {
    const raw = await opts.host.capabilities.invoke(
      'chrome-ocr-translate:ocr-image',
      {
        images: [...params.images],
        sourceLang: 'auto',
        targetLang,
        provider: 'google-lens',
        strictLensOnly: true,
        fallbackToTranslateOnFailure: false,
        skipTranslation: true,
        ...(params.profileId ? { profileId: params.profileId } : {}),
      },
      params.signal,
    );
    return OcrResponseSchema.safeParse(raw);
  };

  const invokeAiTranslate = async (params: {
    readonly texts: readonly string[];
    readonly labels: readonly string[];
    readonly profileId?: string;
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: BackfillThinkingLevel;
    readonly context: 'post' | 'ocr' | 'audio';
    readonly signal: AbortSignal;
  }) => {
    const availableCaps = new Set(opts.host.capabilities.list().map((c) => c.id));
    return await translateBatchWithRouter({
      host: opts.host,
      texts: [...params.texts],
      itemLabels: [...params.labels],
      targetLang,
      engine: 'ai-only',
      disallowGoogleFallback: true,
      ...(params.aiStudioModelId ? { aiStudioModelId: params.aiStudioModelId } : {}),
      ...(params.aiStudioThinkingLevel
        ? { aiStudioThinkingLevel: params.aiStudioThinkingLevel }
        : {}),
      context: params.context,
      ...(params.profileId ? { fallbackProfileId: params.profileId } : {}),
      availableCaps,
      shouldProbeCap: true,
      signal: params.signal,
    });
  };

  const extractOcr: NonNullable<BackfillSimulatedProviders['extractOcr']> = async ({
    target,
    provider,
    signal,
  }) => {
    if (provider !== 'prod_google_lens') {
      return sim.extractOcr
        ? sim.extractOcr({ batchId: '', target, provider, signal })
        : { status: 'no_text', reason: '无 OCR 提供方' };
    }
    if (signal.aborted) throw signal.reason ?? Error('ABORTED');
    const source = target.sourceTextSnapshot.trim();
    if (!source) {
      return { status: 'no_text', reason: '无图片链接，跳过 OCR' };
    }
    const postKey = resolvePostKey(target.postId, target.postUrl);
    const sourceHash = computeSourceHash(source);
    const cached = cacheStore?.get({ platform: 'facebook', postKey, fieldKey: 'ocr', sourceHash });
    if (cached) {
      if (cached.status === 'no_text') {
        return { status: 'no_text', reason: '缓存命中：图片无文字' };
      }
      if (cached.status === 'ok' && cached.valueText) {
        return { status: 'ok', text: cached.valueText };
      }
    }

    let imageInput = source;
    if (isVideoHtmlPostUrlForOcr(source, target.postUrl, target.postType)) {
      const captured = await captureVideoFrameAtOneSecond({ videoUrl: source, signal });
      if (!captured.ok) {
        return { status: 'no_text', reason: '无封面图/截图可用于视频 OCR' };
      }
      imageInput = captured.dataUrl;
    }

    const parsed = await invokeOcrForUrls({ images: [imageInput], signal });
    if (!parsed.success) {
      throw Error('OCR_INVALID_RESPONSE: Google Lens OCR 返回格式异常');
    }
    if (parsed.data.status !== 'OK' && parsed.data.results.length === 0) {
      throw Error(parsed.data.error ?? `OCR_FAILED: ${parsed.data.status}`);
    }
    const item = parsed.data.results[0];
    if (!item) {
      throw Error('OCR_EMPTY_RESULT: 未返回识别条目');
    }
    if (item.outcomeKind === 'no_text' || (item.status === 'OK' && !item.ocrText.trim())) {
      cacheStore?.setPositive({
        platform: 'facebook',
        postKey,
        fieldKey: 'ocr',
        sourceHash,
        status: 'no_text',
        valueText: null,
      });
      return { status: 'no_text', reason: '图片无可见文字' };
    }
    if (item.status !== 'OK') {
      throw Error(item.error ?? `OCR_ITEM_FAILED: ${item.status}`);
    }
    cacheStore?.setPositive({
      platform: 'facebook',
      postKey,
      fieldKey: 'ocr',
      sourceHash,
      status: 'ok',
      valueText: item.ocrText,
    });
    return { status: 'ok', text: item.ocrText };
  };

  const transcribeAudio: BackfillSimulatedProviders['transcribeAudio'] = async ({
    batchId,
    target,
    provider,
    signal,
  }) => {
    if (provider !== 'prod_colab_notebooklm') {
      return sim.transcribeAudio({ batchId, target, provider, signal });
    }
    if (signal.aborted) throw signal.reason ?? Error('ABORTED');
    const postKey = resolvePostKey(target.postId, target.postUrl);
    const sourceHash = computeSourceHash(`${target.postUrl}\0${target.postType}`);

    const cachedPos = cacheStore?.get({
      platform: 'facebook',
      postKey,
      fieldKey: 'audio_transcript',
      sourceHash,
    });
    if (cachedPos?.status === 'ok' && cachedPos.valueText) {
      return { status: 'ok', text: cachedPos.valueText };
    }
    const cachedNeg = cacheStore?.get({
      platform: 'facebook',
      postKey,
      fieldKey: 'media_neg_cache',
      sourceHash,
    });
    if (cachedNeg) {
      return {
        status: 'no_audio_track',
        reason: `24h负缓存命中(${cachedNeg.status}): ${cachedNeg.errorCode ?? '无音轨或链接失效'}`,
      };
    }

    const mediaHintUrl = resolveMediaHint(target.postId, target.postUrl);
    const raw = await opts.host.capabilities.invoke(
      'notebooklm-transcriber:transcribe',
      {
        items: [
          {
            postUrl: target.postUrl,
            ...(mediaHintUrl ? { mediaHintUrl } : {}),
            videoTitle: target.shortCopy || target.postId,
          },
        ],
        downloadEngine: 'colab',
        enableTranslation: false,
        autoDeleteSource: true,
        maxAudioDurationSec,
        maxAudioBytes,
      },
      signal,
    );
    const parsed = TranscribeResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw Error('TRANSCRIBE_INVALID_RESPONSE: Colab + NotebookLM 返回格式异常');
    }
    if (isRiskOrGateError(parsed.data.status ?? '') || isRiskOrGateError(parsed.data.error ?? '')) {
      throw Error(parsed.data.error ?? parsed.data.status ?? 'VERIFICATION_REQUIRED');
    }
    const item = parsed.data.results?.[0];
    const transcript = item?.transcript ?? parsed.data.transcript ?? '';
    const itemStatus = item?.status ?? parsed.data.status ?? '';
    const errText = item?.error ?? parsed.data.error ?? '';
    if ((itemStatus === 'OK' || itemStatus === 'completed') && transcript.trim().length > 0) {
      cacheStore?.setPositive({
        platform: 'facebook',
        postKey,
        fieldKey: 'audio_transcript',
        sourceHash,
        status: 'ok',
        valueText: transcript,
      });
      return { status: 'ok', text: transcript };
    }
    const combinedErr = `${itemStatus} ${errText}`.trim();
    const negKind = classifyNegativeCacheableError(combinedErr);
    if (negKind) {
      cacheStore?.setNegative({
        platform: 'facebook',
        postKey,
        fieldKey: 'media_neg_cache',
        sourceHash,
        status: negKind,
        errorCode: errText || itemStatus,
      });
      return { status: 'no_audio_track', reason: errText || negKind };
    }
    throw Error(errText || `AUDIO_TRANSCRIBE_FAILED: ${itemStatus || 'unknown'}`);
  };

  const translateText: BackfillSimulatedProviders['translateText'] = async ({
    batchId,
    kind,
    target,
    sourceText,
    provider,
    signal,
  }) => {
    if (provider !== 'prod_ai_studio') {
      return sim.translateText({ batchId, kind, target, sourceText, provider, signal });
    }
    if (signal.aborted) throw signal.reason ?? Error('ABORTED');
    const postKey = resolvePostKey(target.postId, target.postUrl);
    const cacheField: EnrichmentCacheFieldKey = kind;
    const sourceHash = computeSourceHash(sourceText);
    const cached = cacheStore?.get({
      platform: 'facebook',
      postKey,
      fieldKey: cacheField,
      sourceHash,
    });
    if (cached?.status === 'ok' && cached.valueText) {
      return { text: cached.valueText };
    }
    const routed = await invokeAiTranslate({
      texts: [sourceText],
      labels: [target.postId],
      context: kind === 'audio_zh' ? 'audio' : kind === 'ocr_zh' ? 'ocr' : 'post',
      signal,
    });
    const out = routed.translations[0] ?? '';
    if (!out.trim()) {
      throw Error(routed.warnings[0] ?? 'AI_STUDIO_TRANSLATION_EMPTY');
    }
    cacheStore?.setPositive({
      platform: 'facebook',
      postKey,
      fieldKey: cacheField,
      sourceHash,
      status: 'ok',
      valueText: out,
    });
    return { text: out };
  };

  const runBatchEnrich = async (ctx: BackfillBatchEnrichContext): Promise<void> => {
    const {
      accountScope,
      platform,
      stagedPlan,
      backfillStore,
      ctrl,
      isStopFlagged,
      serviceCalls,
      persistServiceCallsSnapshot,
      updateProgress,
      now,
    } = ctx;
    const optsCfg = stagedPlan.serviceOptions;
    const useProdOcr = optsCfg.ocrProvider === 'prod_google_lens';
    const useProdAudio = optsCfg.audioProvider === 'prod_colab_notebooklm';
    const useProdTrans = optsCfg.translationProvider === 'prod_ai_studio';

    const items = backfillStore.listCombinedItems(accountScope, ctx.batchId);
    const itemsById = new Map(items.map((it) => [it.target.id, it]));
    const dependentsByParentId = new Map<string, BackfillFieldItemDetail[]>();
    for (const it of items) {
      if (it.target.dependsOnTargetId) {
        const list = dependentsByParentId.get(it.target.dependsOnTargetId) ?? [];
        list.push(it);
        dependentsByParentId.set(it.target.dependsOnTargetId, list);
      }
    }

    const countDone = () => {
      const latest = backfillStore.listCombinedItems(accountScope, ctx.batchId);
      const ocrDone = latest.filter(
        (i) => i.target.fieldKey === 'ocr' && isAlreadyTerminalOrGenerated(i.result.status),
      ).length;
      const audioDone = latest.filter(
        (i) =>
          i.target.fieldKey === 'audio_transcript' && isAlreadyTerminalOrGenerated(i.result.status),
      ).length;
      const translateDone = latest.filter(
        (i) =>
          (i.target.fieldKey === 'zh' ||
            i.target.fieldKey === 'ocr_zh' ||
            i.target.fieldKey === 'audio_zh') &&
          isAlreadyTerminalOrGenerated(i.result.status),
      ).length;
      return { ocrDone, audioDone, translateDone };
    };

    const emitProgress = (waitingService: string | null) => {
      updateProgress({ ...countDone(), waitingService });
    };

    const recordReused = (fk: BackfillFieldKey) => {
      if (fk === 'zh') serviceCalls.breakdown.zhTranslate.reused += 1;
      else if (fk === 'ocr') serviceCalls.breakdown.ocrExtract.reused += 1;
      else if (fk === 'ocr_zh') serviceCalls.breakdown.ocrTranslate.reused += 1;
      else if (fk === 'audio_transcript') serviceCalls.breakdown.audioTranscribe.reused += 1;
      else if (fk === 'audio_zh') serviceCalls.breakdown.audioTranslate.reused += 1;
    };

    const bumpAttempt = (fk: BackfillFieldKey, n = 1) => {
      if (fk === 'zh') {
        serviceCalls.breakdown.zhTranslate.attempts += n;
        serviceCalls.zhTranslate = serviceCalls.breakdown.zhTranslate.attempts;
      } else if (fk === 'ocr') {
        serviceCalls.breakdown.ocrExtract.attempts += n;
        serviceCalls.ocrExtract = serviceCalls.breakdown.ocrExtract.attempts;
      } else if (fk === 'ocr_zh') {
        serviceCalls.breakdown.ocrTranslate.attempts += n;
        serviceCalls.ocrTranslate = serviceCalls.breakdown.ocrTranslate.attempts;
      } else if (fk === 'audio_transcript') {
        serviceCalls.breakdown.audioTranscribe.attempts += n;
        serviceCalls.audioTranscribe = serviceCalls.breakdown.audioTranscribe.attempts;
      } else if (fk === 'audio_zh') {
        serviceCalls.breakdown.audioTranslate.attempts += n;
        serviceCalls.audioTranslate = serviceCalls.breakdown.audioTranslate.attempts;
      }
    };

    const bumpOutcome = (fk: BackfillFieldKey, ok: boolean, n = 1) => {
      const bucket =
        fk === 'zh'
          ? serviceCalls.breakdown.zhTranslate
          : fk === 'ocr'
            ? serviceCalls.breakdown.ocrExtract
            : fk === 'ocr_zh'
              ? serviceCalls.breakdown.ocrTranslate
              : fk === 'audio_transcript'
                ? serviceCalls.breakdown.audioTranscribe
                : serviceCalls.breakdown.audioTranslate;
      if (ok) bucket.succeeded += n;
      else bucket.failed += n;
    };

    const isPending = (it: BackfillFieldItemDetail) =>
      it.result.status === 'planned' || it.result.status === 'service_failed';

    const cascadeChildTerminalStatus = (
      parentTargetId: string,
      status: 'skipped' | 'service_failed',
      reason: string,
    ): void => {
      for (const dep of dependentsByParentId.get(parentTargetId) ?? []) {
        backfillStore.updateResult(accountScope, dep.target.id, {
          status,
          ...(status === 'skipped' ? { conflictMessage: reason } : { serviceError: reason }),
          nowMs: now(),
        });
      }
    };

    // 1. Pre-resolve cache hits for OCR & Audio before network/carrier dispatch
    if (cacheStore) {
      for (const it of items) {
        if (!isPending(it)) continue;
        const postKey = resolvePostKey(it.target.postId, it.target.postUrl);
        if (it.target.fieldKey === 'ocr' && useProdOcr) {
          const source = it.target.sourceTextSnapshot.trim();
          const hit = source
            ? cacheStore.get({
                platform,
                postKey,
                fieldKey: 'ocr',
                sourceHash: computeSourceHash(source),
              })
            : null;
          if (hit?.status === 'ok' && hit.valueText) {
            recordReused('ocr');
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'generated',
              generatedValue: hit.valueText,
              sourceValueFingerprint: it.target.sourceFingerprint,
              serviceProvider: 'prod_google_lens',
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
          } else if (hit?.status === 'no_text') {
            recordReused('ocr');
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'skipped',
              conflictMessage: '缓存命中：图片无文字',
              nowMs: now(),
            });
            for (const dep of dependentsByParentId.get(it.target.id) ?? []) {
              backfillStore.updateResult(accountScope, dep.target.id, {
                status: 'skipped',
                conflictMessage: '图片无文字，跳过 OCR 译文',
                nowMs: now(),
              });
            }
          }
        } else if (it.target.fieldKey === 'audio_transcript' && useProdAudio) {
          const sourceHash = computeSourceHash(`${it.target.postUrl}\0${it.target.postType}`);
          const hitPos = cacheStore.get({
            platform,
            postKey,
            fieldKey: 'audio_transcript',
            sourceHash,
          });
          if (hitPos?.status === 'ok' && hitPos.valueText) {
            recordReused('audio_transcript');
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'generated',
              generatedValue: hitPos.valueText,
              sourceValueFingerprint: it.target.sourceFingerprint,
              serviceProvider: 'prod_colab_notebooklm',
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            continue;
          }
          const hitNeg = cacheStore.get({
            platform,
            postKey,
            fieldKey: 'media_neg_cache',
            sourceHash,
          });
          if (hitNeg) {
            recordReused('audio_transcript');
            const reason = `24h负缓存命中(${hitNeg.status}): ${hitNeg.errorCode ?? '无音轨或媒体失效'}`;
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'skipped',
              conflictMessage: reason,
              nowMs: now(),
            });
            for (const dep of dependentsByParentId.get(it.target.id) ?? []) {
              backfillStore.updateResult(accountScope, dep.target.id, {
                status: 'skipped',
                conflictMessage: reason,
                nowMs: now(),
              });
            }
          }
        }
      }
      persistServiceCallsSnapshot();
    }

    // 2. Concurrent Phase: Production 0-CDP OCR + Production 4-concurrent streaming Audio
    const runOcrPhase = async (): Promise<void> => {
      if (!useProdOcr) return;
      const pendingOcr = backfillStore
        .listCombinedItems(accountScope, ctx.batchId)
        .filter((it) => it.target.fieldKey === 'ocr' && isPending(it));
      if (pendingOcr.length === 0) return;

      const queue = [...pendingOcr];
      const runChunk = async (
        chunk: readonly BackfillFieldItemDetail[],
        profileId: string | undefined,
      ): Promise<boolean> => {
        if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) return false;
        const runnable: Array<{
          readonly item: BackfillFieldItemDetail;
          readonly imageInput: string;
        }> = [];
        for (const cand of chunk) {
          const rawSrc = cand.target.sourceTextSnapshot.trim();
          if (!rawSrc) {
            backfillStore.updateResult(accountScope, cand.target.id, {
              status: 'skipped',
              conflictMessage: '无可用图片链接，跳过 OCR',
              nowMs: now(),
            });
            cascadeChildTerminalStatus(cand.target.id, 'skipped', '无可用图片链接，跳过 OCR 译文');
            continue;
          }
          if (isVideoHtmlPostUrlForOcr(rawSrc, cand.target.postUrl, cand.target.postType)) {
            const captured = await captureVideoFrameAtOneSecond({
              videoUrl: rawSrc,
              signal: ctrl.controller.signal,
            });
            if (!captured.ok) {
              backfillStore.updateResult(accountScope, cand.target.id, {
                status: 'skipped',
                conflictMessage: '无封面图/截图可用于视频 OCR',
                nowMs: now(),
              });
              cascadeChildTerminalStatus(cand.target.id, 'skipped', '无封面图/截图可用于视频 OCR');
              continue;
            }
            runnable.push({ item: cand, imageInput: captured.dataUrl });
          } else {
            runnable.push({ item: cand, imageInput: rawSrc });
          }
        }
        if (runnable.length === 0) return false;

        for (const entry of runnable) {
          backfillStore.updateResult(accountScope, entry.item.target.id, {
            status: 'generating',
            serviceProvider: 'prod_google_lens',
            serviceError: null,
            nowMs: now(),
          });
        }
        emitProgress(formatBackfillOcrProviderLabel('prod_google_lens'));
        bumpAttempt('ocr', runnable.length);

        try {
          const parsed = await invokeOcrForUrls({
            images: runnable.map((entry) => entry.imageInput),
            ...(profileId ? { profileId } : {}),
            signal: ctrl.controller.signal,
          });
          if (!parsed.success) {
            throw Error('OCR_INVALID_RESPONSE: Google Lens OCR 返回格式异常');
          }
          if (isRiskOrGateError(parsed.data.status) || isRiskOrGateError(parsed.data.error ?? '')) {
            const gateReason = parsed.data.error ?? parsed.data.status;
            for (const entry of runnable) {
              bumpOutcome('ocr', false, 1);
              backfillStore.updateResult(accountScope, entry.item.target.id, {
                status: 'service_failed',
                serviceError: gateReason,
                nowMs: now(),
              });
              cascadeChildTerminalStatus(
                entry.item.target.id,
                'service_failed',
                `依赖的 OCR 提取失败：${gateReason}`,
              );
            }
            persistServiceCallsSnapshot();
            return true;
          }
          for (let j = 0; j < runnable.length; j += 1) {
            const entry = runnable[j];
            if (!entry) continue;
            const it = entry.item;
            const resItem = parsed.data.results[j];
            const postKey = resolvePostKey(it.target.postId, it.target.postUrl);
            const sourceHash = computeSourceHash(it.target.sourceTextSnapshot.trim());
            if (!resItem || resItem.status !== 'OK') {
              bumpOutcome('ocr', false, 1);
              const errMsg = resItem?.error ?? parsed.data.error ?? 'OCR_FAILED';
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'service_failed',
                serviceError: errMsg,
                nowMs: now(),
              });
              cascadeChildTerminalStatus(
                it.target.id,
                'service_failed',
                `依赖的 OCR 提取失败：${errMsg}`,
              );
              continue;
            }
            bumpOutcome('ocr', true, 1);
            if (resItem.outcomeKind === 'no_text' || !resItem.ocrText.trim()) {
              cacheStore?.setPositive({
                platform,
                postKey,
                fieldKey: 'ocr',
                sourceHash,
                status: 'no_text',
                valueText: null,
              });
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'skipped',
                conflictMessage: '图片无可见文字',
                nowMs: now(),
              });
              cascadeChildTerminalStatus(it.target.id, 'skipped', '图片无可见文字，跳过 OCR 译文');
            } else {
              cacheStore?.setPositive({
                platform,
                postKey,
                fieldKey: 'ocr',
                sourceHash,
                status: 'ok',
                valueText: resItem.ocrText,
              });
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'generated',
                generatedValue: resItem.ocrText,
                sourceValueFingerprint: it.target.sourceFingerprint,
                serviceProvider: 'prod_google_lens',
                serviceError: null,
                generatedAtMs: now(),
                nowMs: now(),
              });
            }
          }
          persistServiceCallsSnapshot();
          emitProgress(null);
        } catch (err) {
          bumpOutcome('ocr', false, runnable.length);
          const msg = err instanceof Error ? err.message : String(err);
          const aborted = ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted;
          for (const entry of runnable) {
            backfillStore.updateResult(accountScope, entry.item.target.id, {
              status: aborted ? 'planned' : 'service_failed',
              ...(aborted ? {} : { serviceError: msg }),
              nowMs: now(),
            });
            if (!aborted) {
              cascadeChildTerminalStatus(
                entry.item.target.id,
                'service_failed',
                `依赖的 OCR 提取失败：${msg}`,
              );
            }
          }
          persistServiceCallsSnapshot();
        }
        return false;
      };

      const excluded = new Set<string>();
      const poolRes = await runDynamicCarrierPool({
        serviceId: 'google-lens',
        host: opts.host,
        hasRemainingWork: () =>
          queue.length > 0 &&
          !ctrl.pauseRequested &&
          !isStopFlagged() &&
          !ctrl.controller.signal.aborted,
        getMaxConcurrency: () => ocrConcurrency,
        signal: ctrl.controller.signal,
        excludedProfileIds: excluded,
        runWorker: async (profileId, workerCtx) => {
          while (
            queue.length > 0 &&
            workerCtx.isStillReady() &&
            !ctrl.pauseRequested &&
            !isStopFlagged()
          ) {
            const chunk = queue.splice(0, Math.min(OCR_CHUNK_SIZE, queue.length));
            if (chunk.length === 0) break;
            const gateHit = await runChunk(chunk, profileId);
            if (gateHit) {
              excluded.add(profileId);
              break;
            }
          }
        },
      });
      if (poolRes.joinedProfileIds.length === 0 && queue.length > 0) {
        while (queue.length > 0 && !ctrl.pauseRequested && !isStopFlagged()) {
          const chunk = queue.splice(0, Math.min(OCR_CHUNK_SIZE, queue.length));
          await runChunk(chunk, undefined);
        }
      }
    };

    const runAudioPhase = async (): Promise<void> => {
      if (!useProdAudio) return;
      const pendingAudio = backfillStore
        .listCombinedItems(accountScope, ctx.batchId)
        .filter((it) => it.target.fieldKey === 'audio_transcript' && isPending(it));
      if (pendingAudio.length === 0) return;

      const queue = [...pendingAudio];
      const supportsPoll = opts.host.capabilities
        .list()
        .some((c) => c.id === 'notebooklm-transcriber:poll-direct-stream');

      const runAudioBatch = async (
        batchItems: readonly BackfillFieldItemDetail[],
        profileId: string | undefined,
      ): Promise<boolean> => {
        if (
          batchItems.length === 0 ||
          ctrl.pauseRequested ||
          isStopFlagged() ||
          ctrl.controller.signal.aborted
        ) {
          return false;
        }
        const streamBatchId = supportsPoll ? `bf_audio_${randomUUID().slice(0, 10)}` : undefined;
        const absorbedIds = new Set<string>();
        let streamSettled = false;

        for (const it of batchItems) {
          backfillStore.updateResult(accountScope, it.target.id, {
            status: 'generating',
            serviceProvider: 'prod_colab_notebooklm',
            serviceError: null,
            nowMs: now(),
          });
        }
        emitProgress(formatBackfillAudioProviderLabel('prod_colab_notebooklm'));
        bumpAttempt('audio_transcript', batchItems.length);

        const absorbAudioResult = (
          it: BackfillFieldItemDetail,
          resItem: z.infer<typeof TranscribeItemResultSchema>,
        ) => {
          if (absorbedIds.has(it.target.id)) return;
          absorbedIds.add(it.target.id);
          const postKey = resolvePostKey(it.target.postId, it.target.postUrl);
          const sourceHash = computeSourceHash(`${it.target.postUrl}\0${it.target.postType}`);
          const st = resItem.status ?? '';
          const transcript = resItem.transcript ?? '';
          if ((st === 'OK' || st === 'completed') && transcript.trim().length > 0) {
            bumpOutcome('audio_transcript', true, 1);
            cacheStore?.setPositive({
              platform,
              postKey,
              fieldKey: 'audio_transcript',
              sourceHash,
              status: 'ok',
              valueText: transcript,
            });
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'generated',
              generatedValue: transcript,
              sourceValueFingerprint: it.target.sourceFingerprint,
              serviceProvider: 'prod_colab_notebooklm',
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            emitProgress(null);
            return;
          }

          const errText = resItem.error ?? st;
          const negKind = classifyNegativeCacheableError(`${st} ${errText}`);
          if (negKind) {
            bumpOutcome('audio_transcript', true, 1);
            cacheStore?.setNegative({
              platform,
              postKey,
              fieldKey: 'media_neg_cache',
              sourceHash,
              status: negKind,
              errorCode: errText || negKind,
            });
            const reason = `${negKind === 'no_audio_track' ? '无音轨' : '媒体链接失效'}: ${errText || negKind}`;
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'skipped',
              conflictMessage: reason,
              nowMs: now(),
            });
            for (const dep of dependentsByParentId.get(it.target.id) ?? []) {
              backfillStore.updateResult(accountScope, dep.target.id, {
                status: 'skipped',
                conflictMessage: reason,
                nowMs: now(),
              });
            }
            emitProgress(null);
            return;
          }

          bumpOutcome('audio_transcript', false, 1);
          backfillStore.updateResult(accountScope, it.target.id, {
            status: 'service_failed',
            serviceError: errText || 'AUDIO_TRANSCRIBE_FAILED',
            nowMs: now(),
          });
          for (const dep of dependentsByParentId.get(it.target.id) ?? []) {
            backfillStore.updateResult(accountScope, dep.target.id, {
              status: 'service_failed',
              serviceError: `依赖的音频转写失败：${errText || 'AUDIO_TRANSCRIBE_FAILED'}`,
              nowMs: now(),
            });
          }
          emitProgress(null);
        };

        const pollLoop = async (): Promise<void> => {
          if (!streamBatchId) return;
          let afterSeq = 0;
          while (!streamSettled && !ctrl.controller.signal.aborted && !isStopFlagged()) {
            await sleepAbortable(pollIntervalMs, ctrl.controller.signal);
            if (streamSettled || ctrl.controller.signal.aborted || isStopFlagged()) break;
            try {
              const rawPoll = await opts.host.capabilities.invoke(
                'notebooklm-transcriber:poll-direct-stream',
                { streamBatchId, afterSeq },
                ctrl.controller.signal,
              );
              const parsedPoll = PollDirectStreamResponseSchema.safeParse(rawPoll);
              if (!parsedPoll.success || !parsedPoll.data.found) continue;
              for (const entry of parsedPoll.data.items) {
                const targetItem = batchItems[entry.itemIndex];
                if (targetItem) absorbAudioResult(targetItem, entry.result);
                if (entry.seq > afterSeq) afterSeq = entry.seq;
              }
              if (parsedPoll.data.done) break;
            } catch {
              break;
            }
          }
        };

        const pollPromise = streamBatchId ? pollLoop() : Promise.resolve();
        try {
          const raw = await opts.host.capabilities.invoke(
            'notebooklm-transcriber:transcribe',
            {
              items: batchItems.map((it) => {
                const hint = resolveMediaHint(it.target.postId, it.target.postUrl);
                return {
                  postUrl: it.target.postUrl,
                  ...(hint ? { mediaHintUrl: hint } : {}),
                  videoTitle: it.target.shortCopy || it.target.postId,
                };
              }),
              downloadEngine: 'colab',
              enableTranslation: false,
              autoDeleteSource: true,
              maxAudioDurationSec,
              maxAudioBytes,
              ...(profileId ? { profileId } : {}),
              ...(streamBatchId ? { streamBatchId } : {}),
            },
            ctrl.controller.signal,
          );
          streamSettled = true;
          await pollPromise.catch(() => {});

          const parsed = TranscribeResponseSchema.safeParse(raw);
          if (!parsed.success) {
            throw Error('TRANSCRIBE_INVALID_RESPONSE: Colab + NotebookLM 返回格式异常');
          }
          const gateMsg = parsed.data.error ?? parsed.data.status ?? '';
          if (isRiskOrGateError(gateMsg)) {
            for (const it of batchItems) {
              if (absorbedIds.has(it.target.id)) continue;
              absorbedIds.add(it.target.id);
              bumpOutcome('audio_transcript', false, 1);
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'service_failed',
                serviceError: gateMsg,
                nowMs: now(),
              });
              cascadeChildTerminalStatus(
                it.target.id,
                'service_failed',
                `依赖的音频转写失败：${gateMsg}`,
              );
            }
            persistServiceCallsSnapshot();
            return true;
          }

          const results = parsed.data.results ?? [];
          for (let j = 0; j < batchItems.length; j += 1) {
            const it = batchItems[j];
            if (!it || absorbedIds.has(it.target.id)) continue;
            const resItem = results[j] ?? {
              status: parsed.data.status ?? 'failed',
              transcript: parsed.data.transcript ?? '',
              translation: '',
              error: parsed.data.error,
            };
            absorbAudioResult(it, resItem);
          }
          persistServiceCallsSnapshot();
        } catch (err) {
          streamSettled = true;
          await pollPromise.catch(() => {});
          const msg = err instanceof Error ? err.message : String(err);
          const aborted = ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted;
          for (const it of batchItems) {
            if (absorbedIds.has(it.target.id)) continue;
            if (aborted) {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'planned',
                nowMs: now(),
              });
              continue;
            }
            bumpOutcome('audio_transcript', false, 1);
            const negKind = isNonNegativeCacheableError(msg)
              ? null
              : classifyNegativeCacheableError(msg);
            if (negKind) {
              const postKey = resolvePostKey(it.target.postId, it.target.postUrl);
              const sourceHash = computeSourceHash(`${it.target.postUrl}\0${it.target.postType}`);
              cacheStore?.setNegative({
                platform,
                postKey,
                fieldKey: 'media_neg_cache',
                sourceHash,
                status: negKind,
                errorCode: msg,
              });
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'skipped',
                conflictMessage: msg,
                nowMs: now(),
              });
              cascadeChildTerminalStatus(it.target.id, 'skipped', msg);
            } else {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'service_failed',
                serviceError: msg,
                nowMs: now(),
              });
              cascadeChildTerminalStatus(
                it.target.id,
                'service_failed',
                `依赖的音频转写失败：${msg}`,
              );
            }
          }
          persistServiceCallsSnapshot();
        }
        return false;
      };

      const excluded = new Set<string>();
      const batchSize = resolveAudioStreamBatchSize(audioConcurrency);
      const poolRes = await runDynamicCarrierPool({
        serviceId: 'notebooklm',
        host: opts.host,
        hasRemainingWork: () =>
          queue.length > 0 &&
          !ctrl.pauseRequested &&
          !isStopFlagged() &&
          !ctrl.controller.signal.aborted,
        getMaxConcurrency: () => audioConcurrency,
        signal: ctrl.controller.signal,
        excludedProfileIds: excluded,
        runWorker: async (profileId, workerCtx) => {
          while (
            queue.length > 0 &&
            workerCtx.isStillReady() &&
            !ctrl.pauseRequested &&
            !isStopFlagged()
          ) {
            const batch = queue.splice(0, Math.min(batchSize, queue.length));
            if (batch.length === 0) break;
            const gateHit = await runAudioBatch(batch, profileId);
            if (gateHit) {
              excluded.add(profileId);
              break;
            }
          }
        },
      });
      if (poolRes.joinedProfileIds.length === 0 && queue.length > 0) {
        while (queue.length > 0 && !ctrl.pauseRequested && !isStopFlagged()) {
          const batch = queue.splice(0, Math.min(batchSize, queue.length));
          await runAudioBatch(batch, undefined);
        }
      }
    };

    await Promise.all([runOcrPhase(), runAudioPhase()]);

    if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) return;

    // 3. Translation Phase (AI Studio 0-Google-fallback + dynamic carrier pool + cache reuse)
    if (!useProdTrans) return;

    interface PendingTransJob {
      readonly item: BackfillFieldItemDetail;
      readonly fieldKey: 'zh' | 'ocr_zh' | 'audio_zh';
      readonly sourceText: string;
      readonly sourceFp: string;
    }

    const refreshedItems = backfillStore.listCombinedItems(accountScope, ctx.batchId);
    const refreshedById = new Map(refreshedItems.map((it) => [it.target.id, it]));
    const transJobs: PendingTransJob[] = [];

    for (const it of refreshedItems) {
      if (!isPending(it)) continue;
      if (
        it.target.fieldKey !== 'zh' &&
        it.target.fieldKey !== 'ocr_zh' &&
        it.target.fieldKey !== 'audio_zh'
      ) {
        continue;
      }
      let sourceText = it.target.sourceTextSnapshot;
      if (it.target.fieldKey === 'ocr_zh') {
        const isDep =
          Boolean(it.target.dependsOnTargetId) ||
          it.target.sourceFingerprint === GENERATED_OCR_SOURCE_SENTINEL;
        if (isDep && it.target.dependsOnTargetId) {
          const parent = refreshedById.get(it.target.dependsOnTargetId);
          if (
            !parent ||
            parent.result.status === 'skipped' ||
            parent.result.status === 'service_failed'
          ) {
            if (parent?.result.status === 'service_failed') {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'service_failed',
                serviceError: parent.result.serviceError ?? '依赖的 OCR 提取失败，跳过 OCR 译文',
                nowMs: now(),
              });
            } else {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'skipped',
                conflictMessage: parent?.result.conflictMessage ?? '前置 OCR 未产出，跳过 OCR 译文',
                nowMs: now(),
              });
            }
            continue;
          }
          sourceText = parent.result.generatedValue ?? '';
        }
      } else if (it.target.fieldKey === 'audio_zh') {
        const isDep =
          Boolean(it.target.dependsOnTargetId) ||
          it.target.sourceFingerprint === GENERATED_TRANSCRIPT_SOURCE_SENTINEL;
        if (isDep && it.target.dependsOnTargetId) {
          const parent = refreshedById.get(it.target.dependsOnTargetId);
          if (
            !parent ||
            parent.result.status === 'skipped' ||
            parent.result.status === 'service_failed'
          ) {
            if (parent?.result.status === 'service_failed') {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'service_failed',
                serviceError: parent.result.serviceError ?? '依赖的音频转写失败，跳过音频译文',
                nowMs: now(),
              });
            } else {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'skipped',
                conflictMessage: parent?.result.conflictMessage ?? '前置音频未产出，跳过音频译文',
                nowMs: now(),
              });
            }
            continue;
          }
          sourceText = parent.result.generatedValue ?? '';
        }
      }

      if (!sourceText.trim()) {
        backfillStore.updateResult(accountScope, it.target.id, {
          status: 'skipped',
          conflictMessage: '无可用源文本，跳过翻译',
          nowMs: now(),
        });
        continue;
      }

      const postKey = resolvePostKey(it.target.postId, it.target.postUrl);
      const sourceHash = computeSourceHash(sourceText);
      const cached = cacheStore?.get({
        platform,
        postKey,
        fieldKey: it.target.fieldKey,
        sourceHash,
      });
      if (cached?.status === 'ok' && cached.valueText) {
        recordReused(it.target.fieldKey);
        backfillStore.updateResult(accountScope, it.target.id, {
          status: 'generated',
          generatedValue: cached.valueText,
          sourceValueFingerprint: computeSourceTextFingerprint(sourceText),
          serviceProvider: 'prod_ai_studio',
          serviceError: null,
          generatedAtMs: now(),
          nowMs: now(),
        });
        continue;
      }

      transJobs.push({
        item: it,
        fieldKey: it.target.fieldKey,
        sourceText,
        sourceFp: computeSourceTextFingerprint(sourceText),
      });
    }
    persistServiceCallsSnapshot();
    if (transJobs.length === 0) return;

    const transQueue = [...transJobs];
    const runTransChunk = async (
      chunk: readonly PendingTransJob[],
      profileId: string | undefined,
    ): Promise<void> => {
      if (
        chunk.length === 0 ||
        ctrl.pauseRequested ||
        isStopFlagged() ||
        ctrl.controller.signal.aborted
      ) {
        return;
      }
      for (const job of chunk) {
        backfillStore.updateResult(accountScope, job.item.target.id, {
          status: 'generating',
          serviceProvider: 'prod_ai_studio',
          serviceError: null,
          nowMs: now(),
        });
        bumpAttempt(job.fieldKey, 1);
      }
      emitProgress(formatBackfillTranslationProviderLabel('prod_ai_studio'));

      const firstContext =
        chunk[0]?.fieldKey === 'audio_zh'
          ? 'audio'
          : chunk[0]?.fieldKey === 'ocr_zh'
            ? 'ocr'
            : 'post';

      try {
        const routed = await invokeAiTranslate({
          texts: chunk.map((j) => j.sourceText),
          labels: chunk.map((j) => j.item.target.postId),
          ...(profileId ? { profileId } : {}),
          ...(optsCfg.aiStudioModelId ? { aiStudioModelId: optsCfg.aiStudioModelId } : {}),
          ...(optsCfg.aiStudioThinkingLevel
            ? { aiStudioThinkingLevel: optsCfg.aiStudioThinkingLevel }
            : {}),
          context: firstContext,
          signal: ctrl.controller.signal,
        });
        for (let i = 0; i < chunk.length; i += 1) {
          const job = chunk[i];
          if (!job) continue;
          const translated = routed.translations[i] ?? '';
          if (!translated.trim()) {
            bumpOutcome(job.fieldKey, false, 1);
            backfillStore.updateResult(accountScope, job.item.target.id, {
              status: 'service_failed',
              serviceError:
                routed.warnings[i] ?? routed.warnings[0] ?? 'AI_STUDIO_TRANSLATION_EMPTY',
              nowMs: now(),
            });
            continue;
          }
          bumpOutcome(job.fieldKey, true, 1);
          const postKey = resolvePostKey(job.item.target.postId, job.item.target.postUrl);
          cacheStore?.setPositive({
            platform,
            postKey,
            fieldKey: job.fieldKey,
            sourceHash: computeSourceHash(job.sourceText),
            status: 'ok',
            valueText: translated,
          });
          backfillStore.updateResult(accountScope, job.item.target.id, {
            status: 'generated',
            generatedValue: translated,
            sourceValueFingerprint: job.sourceFp,
            serviceProvider: 'prod_ai_studio',
            serviceError: null,
            generatedAtMs: now(),
            nowMs: now(),
          });
        }
        persistServiceCallsSnapshot();
        emitProgress(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const aborted = ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted;
        for (const job of chunk) {
          if (!aborted) bumpOutcome(job.fieldKey, false, 1);
          backfillStore.updateResult(accountScope, job.item.target.id, {
            status: aborted ? 'planned' : 'service_failed',
            ...(aborted ? {} : { serviceError: msg }),
            nowMs: now(),
          });
        }
        persistServiceCallsSnapshot();
      }
    };

    const poolRes = await runDynamicCarrierPool({
      serviceId: 'ai-studio',
      host: opts.host,
      hasRemainingWork: () =>
        transQueue.length > 0 &&
        !ctrl.pauseRequested &&
        !isStopFlagged() &&
        !ctrl.controller.signal.aborted,
      getMaxConcurrency: () => 4,
      signal: ctrl.controller.signal,
      runWorker: async (profileId, workerCtx) => {
        while (
          transQueue.length > 0 &&
          workerCtx.isStillReady() &&
          !ctrl.pauseRequested &&
          !isStopFlagged()
        ) {
          const chunk = transQueue.splice(0, Math.min(aiTranslateBatchSize, transQueue.length));
          if (chunk.length === 0) break;
          await runTransChunk(chunk, profileId);
        }
      },
    });
    if (poolRes.joinedProfileIds.length === 0 && transQueue.length > 0) {
      while (transQueue.length > 0 && !ctrl.pauseRequested && !isStopFlagged()) {
        const chunk = transQueue.splice(0, Math.min(aiTranslateBatchSize, transQueue.length));
        await runTransChunk(chunk, undefined);
      }
    }
    void itemsById;
  };

  return {
    extractOcr,
    transcribeAudio,
    translateText,
    runBatchEnrich,
  };
}
