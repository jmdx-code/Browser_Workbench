import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import { lookupEphemeralMediaHint } from './adapters/fb-packet-parser.js';
import { translateBatchWithRouter } from './translation-router.js';
import type { ExportEnrichOptions, ResolvedEnrichPolicy } from './types.js';
import { captureVideoFrameAtOneSecond, isVideoPost } from './video-frame-capture.js';

export const DEFAULT_MAX_AUDIO_BYTES = 30 * 1024 * 1024;
export const OCR_CHUNK_SIZE = 10;
export const AUDIO_CHUNK_SIZE = 6;
export function resolveAudioStreamBatchSize(concurrency = 4): number {
  return Math.max(1, Math.min(AUDIO_CHUNK_SIZE, Math.trunc(concurrency) || 4));
}
export const COLAB_NOTEBOOKLM_MISSING_WARNING =
  '未同时就绪 Colab + NotebookLM，音频转录与翻译已默认留空';

const STREAM_POLL_INTERVAL_MS = 350;

export interface AudioTranscriptionHook {
  transcribe(
    post: UnifiedPostRecord,
    targetLang: string,
    signal: AbortSignal,
  ): Promise<{ audioText: string; audioTextTranslated: string } | null>;
}

export interface StreamEnrichmentState {
  readonly host: PluginHostSdk;
  readonly working: UnifiedPostRecord[];
  readonly options: ExportEnrichOptions;
  readonly policy: ResolvedEnrichPolicy;
  readonly resolvedOcrProfileId: string | undefined;
  readonly resolvedAudioProfileId: string | undefined;
  readonly availableCaps: ReadonlySet<string>;
  readonly shouldProbeCap: boolean;
  readonly signal: AbortSignal;
  readonly audioHook?: AudioTranscriptionHook;
  readonly videoFrameHook?: (
    post: UnifiedPostRecord,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly warnings: string[];
  readonly addPostWarning: (postId: string, msg: string) => void;
  readonly markStageRan: () => void;
  readonly patchPost: (postIdx: number, patch: Partial<UnifiedPostRecord>) => void;
  readonly onStageProgress?: (
    stage: string,
    posts: readonly UnifiedPostRecord[],
    warnings: readonly string[],
  ) => void;
}

const OcrItemResultSchema = z.object({
  source: z.string().optional(),
  status: z.string(),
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
  nextSeq: z.number().int().optional(),
  done: z.boolean().optional(),
  error: z.string().optional(),
});

function isYoutubeVideoUrl(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  return (
    lower.includes('youtube.com/watch') ||
    lower.includes('youtube.com/shorts/') ||
    lower.includes('youtube.com/live/') ||
    lower.includes('youtu.be/')
  );
}

function pickPreferredOrFirstProfile(
  readyIds: readonly string[],
  fallbackProfileId?: string,
): string | undefined {
  if (readyIds.length === 0) return fallbackProfileId;
  if (fallbackProfileId && readyIds.includes(fallbackProfileId)) return fallbackProfileId;
  return readyIds[0];
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runTextTrack(ctx: StreamEnrichmentState): Promise<void> {
  const { host, working, options, policy, resolvedOcrProfileId, availableCaps, shouldProbeCap } =
    ctx;
  if (!options.translateText || ctx.signal.aborted) return;

  const indicesToTranslate: number[] = [];
  const textsToTranslate: string[] = [];
  const itemLabels: string[] = [];
  for (let i = 0; i < working.length; i++) {
    const post = working[i];
    if (!post) continue;
    if (post.contentText.trim().length > 0 && !post.contentTextTranslated.trim()) {
      indicesToTranslate.push(i);
      textsToTranslate.push(post.contentText);
      itemLabels.push(post.postId);
    }
  }
  if (textsToTranslate.length === 0) return;

  const routed = await translateBatchWithRouter({
    host,
    texts: textsToTranslate,
    itemLabels,
    targetLang: options.targetLang,
    engine: policy.disallowGoogleFallback ? 'ai-only' : policy.textTranslationEngine,
    disallowGoogleFallback: policy.disallowGoogleFallback,
    ...(policy.aiStudioModelId ? { aiStudioModelId: policy.aiStudioModelId } : {}),
    ...(policy.aiStudioThinkingLevel
      ? { aiStudioThinkingLevel: policy.aiStudioThinkingLevel }
      : {}),
    context: 'post',
    fallbackProfileId: resolvedOcrProfileId,
    availableCaps,
    shouldProbeCap,
    signal: ctx.signal,
  });
  if (routed.ranAny) ctx.markStageRan();
  ctx.warnings.push(...routed.warnings);
  for (let j = 0; j < indicesToTranslate.length; j += 1) {
    const postIdx = indicesToTranslate[j];
    const translatedText = routed.translations[j] ?? '';
    if (postIdx === undefined || !translatedText.trim()) continue;
    ctx.patchPost(postIdx, { contentTextTranslated: translatedText });
  }
  ctx.onStageProgress?.(`正文翻译完成 (${textsToTranslate.length} 条)`, working, ctx.warnings);
}

async function runImageAndOcrTrack(ctx: StreamEnrichmentState): Promise<void> {
  const {
    host,
    working,
    options,
    policy,
    resolvedOcrProfileId,
    availableCaps,
    shouldProbeCap,
    signal,
    videoFrameHook,
  } = ctx;

  // Stage 1: Rehost first image to Gyazo/Drive via host.imageHost
  if (options.rehostImages && !signal.aborted) {
    let rehostSuccess = 0;
    let rehostFallbacks = 0;
    for (let i = 0; i < working.length; i++) {
      if (signal.aborted) break;
      const post = working[i];
      if (!post || post.hostedImageUrl || post.imageUrls.length === 0) continue;
      const firstImage = post.imageUrls[0];
      if (!firstImage) continue;
      ctx.markStageRan();
      try {
        const uploaded = await host.imageHost.uploadDataUrlOrUrl({
          source: firstImage,
          filenameHint: `${post.platform}-${post.postId}.jpg`,
        });
        if (uploaded?.remoteUrl) {
          ctx.patchPost(i, { hostedImageUrl: uploaded.remoteUrl });
          rehostSuccess += 1;
        } else {
          rehostFallbacks += 1;
        }
      } catch {
        rehostFallbacks += 1;
      }
    }
    if (rehostFallbacks > 0 && rehostSuccess === 0) {
      ctx.warnings.push(
        `图床服务未配置或暂不可用（${rehostFallbacks} 条），已自动回退保留原始图片链接`,
      );
    } else if (rehostFallbacks > 0) {
      ctx.warnings.push(`有 ${rehostFallbacks} 条图片转存失败，已回退保留原始图片链接`);
    }
    ctx.onStageProgress?.(
      `图片转存完成 (${rehostSuccess}/${rehostSuccess + rehostFallbacks})`,
      working,
      ctx.warnings,
    );
  }

  // Stage 3: Multi-carrier batch image OCR (+ optional OCR translation) via chrome-ocr-translate:ocr-image
  if ((!options.ocrImages && !options.translateOcr) || signal.aborted) return;

  const strictNoGoogle = policy.disallowGoogleFallback === true;
  const useAiForOcrTranslation = strictNoGoogle;
  const skipVideoCoverOcr =
    options.transcribeAudio === true && policy.skipVideoCoverOcrWhenAudioEnabled === true;

  const candidateIndices: number[] = [];
  for (let i = 0; i < working.length; i++) {
    const post = working[i];
    if (!post) continue;
    if (skipVideoCoverOcr && isVideoPost(post) && post.postType !== '图文') continue;

    const alreadyHasRawOcr = post.ocrText.trim().length > 0;
    const alreadyComplete = useAiForOcrTranslation
      ? alreadyHasRawOcr
      : alreadyHasRawOcr && (!options.translateOcr || post.ocrTextTranslated.trim().length > 0);
    if (alreadyComplete) continue;
    const hasMediaOrVideo = isVideoPost(post)
      ? Boolean(post.postUrl.trim() || post.hostedImageUrl || post.imageUrls[0])
      : Boolean(post.hostedImageUrl || post.imageUrls[0]);
    if (hasMediaOrVideo) {
      candidateIndices.push(i);
    }
  }

  if (candidateIndices.length > 0) {
    if (shouldProbeCap && !availableCaps.has('chrome-ocr-translate:ocr-image')) {
      ctx.warnings.push('未挂载「Chrome OCR & 翻译」插件，图片 OCR 已自动回退跳过');
    } else {
      const indicesToOcr: number[] = [];
      const imagesToOcr: string[] = [];
      for (const i of candidateIndices) {
        if (signal.aborted) break;
        const post = working[i];
        if (!post) continue;
        if (isVideoPost(post)) {
          const coverThumb = post.hostedImageUrl || post.imageUrls[0] || '';
          let frameSource: string | null = null;
          if (videoFrameHook) {
            frameSource = await videoFrameHook(post, signal).catch(() => null);
          } else if (coverThumb) {
            frameSource = coverThumb;
          } else if (post.postUrl.trim()) {
            const captured = await captureVideoFrameAtOneSecond({
              videoUrl: post.postUrl,
              signal,
            });
            if (captured.ok) {
              frameSource = captured.dataUrl;
            }
          }
          const resolvedSource = frameSource || coverThumb;
          if (resolvedSource) {
            indicesToOcr.push(i);
            imagesToOcr.push(resolvedSource);
          } else {
            ctx.warnings.push(`视频贴文 ${post.postId} 截取 1s 画面与封面均不可用，已跳过 OCR`);
          }
          continue;
        }

        const imageSrc = post.hostedImageUrl || post.imageUrls[0];
        if (imageSrc) {
          indicesToOcr.push(i);
          imagesToOcr.push(imageSrc);
        }
      }

      if (imagesToOcr.length > 0) {
        const totalOcr = imagesToOcr.length;
        let processedOcr = 0;

        for (let offset = 0; offset < totalOcr; offset += OCR_CHUNK_SIZE) {
          if (signal.aborted) break;
          const chunkIndices = indicesToOcr.slice(offset, offset + OCR_CHUNK_SIZE);
          const chunkImages = imagesToOcr.slice(offset, offset + OCR_CHUNK_SIZE);
          let blockedByGate = false;

          try {
            const readyLensIds =
              (await host.services?.getReadyProfileIds('google-lens').catch((): string[] => [])) ??
              [];
            const readyTranslateIds = useAiForOcrTranslation
              ? []
              : ((await host.services
                  ?.getReadyProfileIds('google-translate')
                  .catch((): string[] => [])) ?? []);

            if (useAiForOcrTranslation && readyLensIds.length === 0) {
              ctx.warnings.push(
                '已禁用 Google 翻译回退：未就绪 Google Lens 载体，图片 OCR 已留空待识别',
              );
              blockedByGate = true;
              break;
            }

            ctx.markStageRan();
            const useStrictLens = useAiForOcrTranslation || readyLensIds.length > 0;
            const selectedProfileId = useStrictLens
              ? readyLensIds.length === 1
                ? readyLensIds[0]
                : undefined
              : readyTranslateIds.length === 1
                ? readyTranslateIds[0]
                : readyTranslateIds.length === 0
                  ? resolvedOcrProfileId
                  : undefined;

            const rawResp = await host.capabilities.invoke(
              'chrome-ocr-translate:ocr-image',
              useStrictLens
                ? {
                    images: chunkImages,
                    sourceLang: 'auto',
                    targetLang: options.targetLang,
                    provider: 'google-lens',
                    strictLensOnly: true,
                    fallbackToTranslateOnFailure: !useAiForOcrTranslation,
                    ...(useAiForOcrTranslation ? { skipTranslation: true } : {}),
                    ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
                  }
                : {
                    images: chunkImages,
                    sourceLang: 'auto',
                    targetLang: options.targetLang,
                    provider: 'google-translate',
                    ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
                  },
              signal,
            );
            const parsed = OcrResponseSchema.safeParse(rawResp);
            if (!parsed.success) {
              ctx.warnings.push('图片 OCR 能力返回格式异常，已保留基础数据');
            } else if (parsed.data.status === 'VERIFICATION_REQUIRED') {
              ctx.warnings.push(
                `图片 OCR 触发安全验证(${parsed.data.error ?? 'VERIFICATION_REQUIRED'})，已降级跳过`,
              );
              blockedByGate = true;
            } else if (parsed.data.status !== 'OK' && parsed.data.results.length === 0) {
              ctx.warnings.push(
                `图片 OCR 能力返回失败(${parsed.data.error ?? parsed.data.status})，已保留基础数据`,
              );
            } else {
              for (let j = 0; j < chunkIndices.length; j += 1) {
                const postIdx = chunkIndices[j];
                const item = parsed.data.results[j];
                if (postIdx === undefined || !item) continue;
                const post = working[postIdx];
                if (!post) continue;
                if (item.status === 'OK') {
                  if (useAiForOcrTranslation) {
                    ctx.patchPost(postIdx, {
                      ocrText: item.ocrText.trim() ? item.ocrText : post.ocrText,
                      ocrTextTranslated: post.ocrTextTranslated,
                    });
                  } else {
                    const nextTranslated = item.translatedText.trim()
                      ? item.translatedText
                      : post.ocrTextTranslated;
                    ctx.patchPost(postIdx, {
                      ocrText: item.ocrText,
                      ocrTextTranslated:
                        options.translateOcr || item.translatedText.trim().length > 0
                          ? nextTranslated
                          : post.ocrTextTranslated,
                    });
                  }
                } else if (item.error) {
                  ctx.warnings.push(`贴文 ${post.postId} OCR 失败: ${item.error}`);
                }
              }
            }
          } catch (err) {
            ctx.warnings.push(
              `调用图片 OCR 能力失败（已保留基础数据）: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          processedOcr = Math.min(totalOcr, offset + chunkImages.length);
          if (blockedByGate) break;
          if (processedOcr < totalOcr) {
            ctx.onStageProgress?.(
              `图片 OCR 进度 (${processedOcr}/${totalOcr} 条)`,
              working,
              ctx.warnings,
            );
          }
        }

        ctx.onStageProgress?.(
          `图片 OCR 完成 (${processedOcr}/${totalOcr} 条)`,
          working,
          ctx.warnings,
        );
      }
    }
  }

  // Stage 3b: Translate raw OCR texts via AI Studio when strictNoGoogle / ai-studio is active
  if (useAiForOcrTranslation && options.translateOcr && !signal.aborted) {
    const ocrIndices: number[] = [];
    const ocrTexts: string[] = [];
    const ocrLabels: string[] = [];
    for (let i = 0; i < working.length; i += 1) {
      const post = working[i];
      if (!post) continue;
      if (post.ocrText.trim().length > 0 && !post.ocrTextTranslated.trim()) {
        ocrIndices.push(i);
        ocrTexts.push(post.ocrText);
        ocrLabels.push(post.postId);
      }
    }
    if (ocrTexts.length > 0) {
      const routedOcr = await translateBatchWithRouter({
        host,
        texts: ocrTexts,
        itemLabels: ocrLabels,
        targetLang: options.targetLang,
        engine: strictNoGoogle ? 'ai-only' : policy.textTranslationEngine,
        disallowGoogleFallback: policy.disallowGoogleFallback,
        ...(policy.aiStudioModelId ? { aiStudioModelId: policy.aiStudioModelId } : {}),
        ...(policy.aiStudioThinkingLevel
          ? { aiStudioThinkingLevel: policy.aiStudioThinkingLevel }
          : {}),
        context: 'ocr',
        fallbackProfileId: resolvedOcrProfileId,
        availableCaps,
        shouldProbeCap,
        signal,
      });
      if (routedOcr.ranAny) ctx.markStageRan();
      ctx.warnings.push(...routedOcr.warnings);
      for (let j = 0; j < ocrIndices.length; j += 1) {
        const postIdx = ocrIndices[j];
        const translatedOcr = routedOcr.translations[j] ?? '';
        if (postIdx === undefined || !translatedOcr.trim()) continue;
        ctx.patchPost(postIdx, { ocrTextTranslated: translatedOcr });
      }
      ctx.onStageProgress?.(`图片文字 AI 翻译完成 (${ocrTexts.length} 条)`, working, ctx.warnings);
    }
  }
}

interface VideoTranscribeTarget {
  readonly index: number;
  readonly postId: string;
  readonly postUrl: string;
  readonly mediaUrl: string;
  readonly videoTitle: string;
}

async function runAudioStreamTrack(ctx: StreamEnrichmentState): Promise<void> {
  const {
    host,
    working,
    options,
    policy,
    resolvedOcrProfileId,
    resolvedAudioProfileId,
    availableCaps,
    shouldProbeCap,
    signal,
    audioHook,
  } = ctx;

  if (audioHook && !signal.aborted) {
    ctx.markStageRan();
    for (let i = 0; i < working.length; i++) {
      const post = working[i];
      if (!post) continue;
      try {
        const res = await audioHook.transcribe(post, options.targetLang, signal);
        if (res) {
          ctx.patchPost(i, {
            audioText: res.audioText || post.audioText,
            audioTextTranslated: res.audioTextTranslated || post.audioTextTranslated,
          });
        }
      } catch (err) {
        ctx.warnings.push(
          `贴文 ${post.postId} 音频转写 hook 异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return;
  }

  if (!options.transcribeAudio || signal.aborted) return;

  const videoTargets: VideoTranscribeTarget[] = [];
  for (let i = 0; i < working.length; i++) {
    const post = working[i];
    if (!post || !post.postUrl || post.audioText) continue;
    if (!isVideoPost(post)) continue;
    const rawTitle = (post.contentText || post.authorName || post.authorId || post.postId)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    videoTargets.push({
      index: i,
      postId: post.postId,
      postUrl: post.postUrl,
      mediaUrl: post.postUrl,
      videoTitle: rawTitle || post.postId,
    });
  }

  if (videoTargets.length === 0) return;

  if (shouldProbeCap && !availableCaps.has('notebooklm-transcriber:transcribe')) {
    ctx.warnings.push('未挂载「NotebookLM 转录工作台」插件，视频音频转录已自动回退跳过');
  } else {
    const [readyNotebookIds, readyColabIds] = host.services
      ? await Promise.all([
          host.services.getReadyProfileIds('notebooklm').catch((): string[] => []),
          host.services.getReadyProfileIds('colab').catch((): string[] => []),
        ])
      : [null, null];

    const notebookReady = readyNotebookIds === null || readyNotebookIds.length > 0;
    const colabReady = readyColabIds === null || readyColabIds.length > 0;
    const requireColab = host.services !== undefined && policy.requireColabForAudio;

    const runnableVideoTargets = !notebookReady
      ? []
      : requireColab && !colabReady
        ? videoTargets.filter((v) => isYoutubeVideoUrl(v.mediaUrl || v.postUrl))
        : videoTargets;
    const blockedByColabCount = videoTargets.length - runnableVideoTargets.length;

    if (blockedByColabCount > 0) {
      ctx.warnings.push(COLAB_NOTEBOOKLM_MISSING_WARNING);
      if (runnableVideoTargets.length === 0) {
        ctx.onStageProgress?.(
          '音频转录已留空（未同时就绪 Colab + NotebookLM）',
          working,
          ctx.warnings,
        );
      }
    }

    if (runnableVideoTargets.length > 0) {
      ctx.markStageRan();
      const useNotebookLmTranslation = policy.audioTranslationEngine === 'notebooklm';
      const needsPostAudioTranslation =
        policy.audioTranslationEngine === 'google' || policy.audioTranslationEngine === 'ai-studio';

      // Determine DISTINCT ready NotebookLM profiles so each profile gets at most ONE reservation/call (zero PROFILE_BUSY)
      const workerProfiles: Array<string | undefined> = (() => {
        if (readyNotebookIds !== null && readyNotebookIds.length >= 2) {
          const ordered =
            resolvedAudioProfileId && readyNotebookIds.includes(resolvedAudioProfileId)
              ? [
                  resolvedAudioProfileId,
                  ...readyNotebookIds.filter((id) => id !== resolvedAudioProfileId),
                ]
              : [...readyNotebookIds];
          const distinct = [...new Set(ordered)];
          return distinct.slice(0, Math.min(distinct.length, runnableVideoTargets.length));
        }
        const singleProfileId =
          readyNotebookIds !== null
            ? pickPreferredOrFirstProfile(readyNotebookIds, resolvedAudioProfileId)
            : resolvedAudioProfileId;
        return [singleProfileId];
      })();

      const partitionedTargets: VideoTranscribeTarget[][] = workerProfiles.map(() => []);
      for (let i = 0; i < runnableVideoTargets.length; i += 1) {
        const target = runnableVideoTargets[i];
        const bucket = partitionedTargets[i % workerProfiles.length];
        if (target && bucket) bucket.push(target);
      }

      const supportsStreamPoll = availableCaps.has('notebooklm-transcriber:poll-direct-stream');
      let processedAudio = 0;
      let gateStopped = false;
      const queuedTranslateIndices = new Set<number>();
      const translationTasks: Promise<void>[] = [];

      const disallowAudioGoogle = Boolean(
        policy.disallowGoogleFallback ||
        policy.disallowGoogleFallbackForAudio ||
        options.disallowGoogleFallbackForAudio,
      );

      const translateSinglePostAudio = async (postIdx: number): Promise<void> => {
        if (signal.aborted || !needsPostAudioTranslation) return;
        const post = working[postIdx];
        if (!post || !post.audioText.trim() || post.audioTextTranslated.trim()) return;
        const routedAudio = await translateBatchWithRouter({
          host,
          texts: [post.audioText],
          itemLabels: [post.postId],
          targetLang: options.targetLang,
          engine: policy.disallowGoogleFallback ? 'ai-only' : policy.audioTranslationEngine,
          disallowGoogleFallback: disallowAudioGoogle,
          ...(policy.aiStudioModelId ? { aiStudioModelId: policy.aiStudioModelId } : {}),
          ...(policy.aiStudioThinkingLevel
            ? { aiStudioThinkingLevel: policy.aiStudioThinkingLevel }
            : {}),
          context: 'audio',
          fallbackProfileId: resolvedOcrProfileId,
          availableCaps,
          shouldProbeCap,
          signal,
        });
        ctx.warnings.push(...routedAudio.warnings);
        const translatedAudio = routedAudio.translations[0] ?? '';
        if (translatedAudio.trim()) {
          ctx.patchPost(postIdx, { audioTextTranslated: translatedAudio });
        }
      };

      const absorbTranscribedItem = (
        target: VideoTranscribeTarget,
        item: z.infer<typeof TranscribeItemResultSchema>,
        absorbedTargets: Set<number>,
      ): void => {
        if (absorbedTargets.has(target.index)) return;
        absorbedTargets.add(target.index);
        processedAudio += 1;
        const post = working[target.index];
        if (!post) return;

        if (item.status === 'skipped') {
          ctx.addPostWarning(
            post.postId,
            `贴文 ${post.postId} 音频已跳过: ${item.error ?? 'AUDIO_TOO_LONG'}`,
          );
          return;
        }
        if (item.status && item.status !== 'OK' && item.status !== 'completed') {
          if (item.error) {
            ctx.addPostWarning(
              post.postId,
              `贴文 ${post.postId} NotebookLM 音频转录失败: ${item.error}`,
            );
          }
          return;
        }
        if (item.transcript || item.translation) {
          ctx.patchPost(target.index, {
            audioText: item.transcript || post.audioText,
            audioTextTranslated: useNotebookLmTranslation
              ? item.translation || post.audioTextTranslated
              : post.audioTextTranslated,
          });
        }
        if (
          needsPostAudioTranslation &&
          item.transcript.trim() &&
          !queuedTranslateIndices.has(target.index)
        ) {
          queuedTranslateIndices.add(target.index);
          translationTasks.push(translateSinglePostAudio(target.index));
        }
      };

      const runProfileStream = async (
        profileTargets: readonly VideoTranscribeTarget[],
        workerProfileId: string | undefined,
      ): Promise<void> => {
        if (profileTargets.length === 0 || signal.aborted || gateStopped) return;
        const streamBatchId = supportsStreamPoll ? `pe_audio_${randomUUID()}` : undefined;
        const absorbedTargets = new Set<number>();
        let streamSettled = false;

        const pollLoop = async (): Promise<void> => {
          if (!streamBatchId) return;
          let afterSeq = 0;
          while (!streamSettled && !signal.aborted && !gateStopped) {
            await sleepAbortable(STREAM_POLL_INTERVAL_MS, signal);
            if (streamSettled || signal.aborted || gateStopped) break;
            try {
              const rawPoll = await host.capabilities.invoke(
                'notebooklm-transcriber:poll-direct-stream',
                { streamBatchId, afterSeq },
                signal,
              );
              const parsedPoll = PollDirectStreamResponseSchema.safeParse(rawPoll);
              if (!parsedPoll.success || !parsedPoll.data.found) continue;
              for (const entry of parsedPoll.data.items) {
                const target = profileTargets[entry.itemIndex];
                if (target) {
                  absorbTranscribedItem(target, entry.result, absorbedTargets);
                }
                if (entry.seq > afterSeq) {
                  afterSeq = entry.seq;
                }
              }
              if (
                parsedPoll.data.items.length > 0 &&
                processedAudio < runnableVideoTargets.length
              ) {
                ctx.onStageProgress?.(
                  `音频转录进度 (${processedAudio}/${runnableVideoTargets.length} 条)`,
                  working,
                  ctx.warnings,
                );
              }
              if (parsedPoll.data.done) break;
            } catch {
              // Stop polling quietly if poll-direct-stream is unavailable on this host
              break;
            }
          }
        };

        const pollPromise = streamBatchId ? pollLoop() : Promise.resolve();
        try {
          const rawResp = await host.capabilities.invoke(
            'notebooklm-transcriber:transcribe',
            {
              items: profileTargets.map((v) => {
                const hintUrl =
                  lookupEphemeralMediaHint(v.postUrl) ?? lookupEphemeralMediaHint(v.postId);
                return {
                  postUrl: v.postUrl,
                  mediaUrl: v.mediaUrl,
                  ...(hintUrl ? { mediaHintUrl: hintUrl } : {}),
                  videoTitle: v.videoTitle,
                };
              }),
              targetLang: options.targetLang,
              enableTranslation: useNotebookLmTranslation,
              autoDeleteSource: true,
              ...(policy.requireColabForAudio ? { downloadEngine: 'colab' } : {}),
              maxAudioDurationSec: policy.maxAudioDurationSec,
              maxAudioBytes: DEFAULT_MAX_AUDIO_BYTES,
              ...(workerProfileId ? { profileId: workerProfileId } : {}),
              ...(streamBatchId ? { streamBatchId } : {}),
            },
            signal,
          );
          streamSettled = true;
          await pollPromise.catch(() => {});

          const parsed = TranscribeResponseSchema.safeParse(rawResp);
          if (!parsed.success) {
            ctx.warnings.push('NotebookLM 音频转录能力返回格式异常，已保留基础数据');
          } else if (parsed.data.status === 'VERIFICATION_REQUIRED') {
            ctx.warnings.push(
              `NotebookLM 音频转录触发安全验证(${parsed.data.error ?? 'VERIFICATION_REQUIRED'})，已降级跳过`,
            );
            gateStopped = true;
          } else if (Array.isArray(parsed.data.results)) {
            const results = parsed.data.results;
            if (
              parsed.data.status &&
              parsed.data.status !== 'OK' &&
              parsed.data.status !== 'completed' &&
              results.length === 0
            ) {
              ctx.warnings.push(
                `NotebookLM 音频转录能力返回失败(${parsed.data.error ?? parsed.data.status})，已保留基础数据`,
              );
            } else {
              const byUrl = new Map<string, z.infer<typeof TranscribeItemResultSchema>>();
              for (const item of results) {
                const key = (item.postUrl ?? item.mediaUrl ?? '').trim();
                if (key && !byUrl.has(key)) {
                  byUrl.set(key, item);
                }
              }
              for (let j = 0; j < profileTargets.length; j += 1) {
                const target = profileTargets[j];
                if (!target || absorbedTargets.has(target.index)) continue;
                const positional = results[j];
                const item =
                  byUrl.get(target.postUrl.trim()) ??
                  (positional && !positional.postUrl && !positional.mediaUrl
                    ? positional
                    : undefined);
                if (!item) continue;
                absorbTranscribedItem(target, item, absorbedTargets);
              }
            }
          } else {
            const transcript = parsed.data.transcript ?? '';
            const translation = parsed.data.translation ?? '';
            const firstTarget = profileTargets[0];
            if (
              firstTarget &&
              !absorbedTargets.has(firstTarget.index) &&
              (transcript || translation)
            ) {
              absorbTranscribedItem(
                firstTarget,
                {
                  postUrl: firstTarget.postUrl,
                  status: parsed.data.status ?? 'OK',
                  transcript,
                  translation,
                },
                absorbedTargets,
              );
            } else if (parsed.data.status && parsed.data.status !== 'OK') {
              ctx.warnings.push(
                `NotebookLM 音频转录能力返回失败(${parsed.data.error ?? parsed.data.status})，已保留基础数据`,
              );
            }
          }
        } catch (err) {
          streamSettled = true;
          await pollPromise.catch(() => {});
          ctx.warnings.push(
            `调用 NotebookLM 音频转录能力失败（已保留基础数据）: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          streamSettled = true;
        }
      };

      if (
        host.services &&
        !resolvedAudioProfileId &&
        readyNotebookIds &&
        readyNotebookIds.length > 0
      ) {
        const dynamicQueue = [...runnableVideoTargets];
        const perCarrierBatchSize = AUDIO_CHUNK_SIZE;
        await runDynamicCarrierPool({
          serviceId: 'notebooklm',
          host,
          initialProfileIds: workerProfiles.filter((p): p is string => Boolean(p)),
          hasRemainingWork: () => dynamicQueue.length > 0 && !signal.aborted && !gateStopped,
          getMaxConcurrency: () => 4,
          signal,
          runWorker: async (profileId, workerCtx) => {
            while (
              dynamicQueue.length > 0 &&
              workerCtx.isStillReady() &&
              !signal.aborted &&
              !gateStopped
            ) {
              const chunk = dynamicQueue.splice(
                0,
                Math.min(perCarrierBatchSize, dynamicQueue.length),
              );
              if (chunk.length === 0) break;
              await runProfileStream(chunk, profileId);
            }
          },
        });
      } else if (supportsStreamPoll) {
        await Promise.all(
          workerProfiles.map((pid, idx) => runProfileStream(partitionedTargets[idx] ?? [], pid)),
        );
      } else {
        const legacyChunks: VideoTranscribeTarget[][] = [];
        for (let off = 0; off < runnableVideoTargets.length; off += AUDIO_CHUNK_SIZE) {
          legacyChunks.push(runnableVideoTargets.slice(off, off + AUDIO_CHUNK_SIZE));
        }
        let nextChunkIdx = 0;
        await Promise.all(
          workerProfiles.map(async (wpId) => {
            while (!signal.aborted && !gateStopped) {
              const idx = nextChunkIdx;
              nextChunkIdx += 1;
              const chunk = legacyChunks[idx];
              if (!chunk) break;
              await runProfileStream(chunk, wpId);
            }
          }),
        );
      }
      await Promise.allSettled(translationTasks);

      ctx.onStageProgress?.(
        `音频转录完成 (${runnableVideoTargets.length} 条)`,
        working,
        ctx.warnings,
      );
    }
  }

  // Sweep any remaining untranslated audioText (e.g. pre-existing audioText or late stream items)
  if (
    !signal.aborted &&
    (policy.audioTranslationEngine === 'google' || policy.audioTranslationEngine === 'ai-studio')
  ) {
    const audioIndices: number[] = [];
    const audioTexts: string[] = [];
    const audioLabels: string[] = [];
    for (let i = 0; i < working.length; i += 1) {
      const post = working[i];
      if (!post) continue;
      if (post.audioText.trim().length > 0 && !post.audioTextTranslated.trim()) {
        audioIndices.push(i);
        audioTexts.push(post.audioText);
        audioLabels.push(post.postId);
      }
    }
    if (audioTexts.length > 0) {
      const disallowAudioGoogleSweep = Boolean(
        policy.disallowGoogleFallback ||
        policy.disallowGoogleFallbackForAudio ||
        options.disallowGoogleFallbackForAudio,
      );
      const routedAudio = await translateBatchWithRouter({
        host,
        texts: audioTexts,
        itemLabels: audioLabels,
        targetLang: options.targetLang,
        engine: policy.disallowGoogleFallback ? 'ai-only' : policy.audioTranslationEngine,
        disallowGoogleFallback: disallowAudioGoogleSweep,
        ...(policy.aiStudioModelId ? { aiStudioModelId: policy.aiStudioModelId } : {}),
        ...(policy.aiStudioThinkingLevel
          ? { aiStudioThinkingLevel: policy.aiStudioThinkingLevel }
          : {}),
        context: 'audio',
        fallbackProfileId: resolvedOcrProfileId,
        availableCaps,
        shouldProbeCap,
        signal,
      });
      if (routedAudio.ranAny) ctx.markStageRan();
      ctx.warnings.push(...routedAudio.warnings);
      for (let j = 0; j < audioIndices.length; j += 1) {
        const postIdx = audioIndices[j];
        const translatedAudio = routedAudio.translations[j] ?? '';
        if (postIdx === undefined || !translatedAudio.trim()) continue;
        ctx.patchPost(postIdx, { audioTextTranslated: translatedAudio });
      }
      ctx.onStageProgress?.(`音频翻译完成 (${audioTexts.length} 条)`, working, ctx.warnings);
    }
  }
}

export async function runConcurrentEnrichmentTracks(ctx: StreamEnrichmentState): Promise<void> {
  await Promise.all([runTextTrack(ctx), runImageAndOcrTrack(ctx), runAudioStreamTrack(ctx)]);
}
