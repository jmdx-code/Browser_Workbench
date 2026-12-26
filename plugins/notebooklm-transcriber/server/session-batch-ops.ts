import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import type {
  NotebookDriver,
  NotebookSessionContext,
  NotebookUploadSession,
} from './notebook-driver.js';
import { normalizeYoutubeDirectUrl } from './notebook-protocol.js';
import { writeTranscriptResultToSheet } from './sheets-sink.js';
import type { NotebookLmStore } from './store.js';
import type { BatchTranslationSourceItem } from './translation-protocol.js';
import {
  type DownloadEngineMode,
  type TranscriptTaskItemInput,
  type TranscriptTaskResult,
  isAudioTooLongErrorMessage,
  parseNotebookId,
  sanitizeFileName,
} from './types.js';

export { runDynamicNotebookCarrierPool } from './direct-stream-helpers.js';

export interface NotebookSessionOps {
  getSourceSummary(): Promise<{ totalSources: number; sourceIds: string[] }>;
  pollSources(): Promise<
    Array<{ sourceId: string; title: string; ready: boolean; failed: boolean }>
  >;
  prepareUploadSession(params: {
    fileName: string;
    fileSizeBytes: number;
    mimeType: string;
  }): Promise<NotebookUploadSession>;
  addYoutubeSource?: (params: { youtubeUrl: string }) => Promise<{ sourceId: string }>;
  waitForTranscript(params: { sourceId: string; timeoutMs: number }): Promise<string>;
  getTranscript(sourceId: string): Promise<string>;
  translateBatch(params: {
    items: readonly BatchTranslationSourceItem[];
    targetLang: string;
    customPrompt: string;
  }): Promise<{ translations: Map<string, string>; errors: Map<string, string> }>;
  deleteSource(sourceId: string): Promise<void>;
}

export type UploadMediaWithOpsFn = (params: {
  itemLabel: string;
  profileId: string;
  notebookId: string;
  fileName: string;
  mediaUrl: string;
  mediaHintUrl?: string;
  downloadEngine: DownloadEngineMode;
  transcodeMode: 'audio-only' | 'compact-480p';
  enabledColabProfileIds?: readonly string[];
  enableLocalYtDlp?: boolean;
  maxAudioDurationSec?: number;
  maxAudioBytes?: number;
  sessionOps?: NotebookSessionOps;
  signal: AbortSignal;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}) => Promise<{ sourceId: string; engineUsed: 'colab' | 'local'; backendLabel: string }>;

export function isGateErrorMessage(msg: string): boolean {
  return msg.startsWith('LOGIN_REQUIRED:') || msg.startsWith('VERIFICATION_REQUIRED:');
}

export const delayAbortable = async (ms: number, signal: AbortSignal): Promise<void> => {
  if (ms <= 0 || signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

export function createStandaloneNotebookOps(
  driver: NotebookDriver,
  profileId: string,
  notebookId: string,
  signal: AbortSignal,
): NotebookSessionOps {
  return {
    getSourceSummary: () => driver.getSourceSummary(profileId, notebookId, signal),
    pollSources: () => driver.pollNotebookSources(profileId, notebookId, signal),
    prepareUploadSession: (p) =>
      driver.prepareUploadSession({
        profileId,
        notebookId,
        fileName: p.fileName,
        fileSizeBytes: p.fileSizeBytes,
        mimeType: p.mimeType,
        signal,
      }),
    addYoutubeSource: (p) =>
      driver.addYoutubeSource({
        profileId,
        notebookId,
        youtubeUrl: p.youtubeUrl,
        signal,
      }),
    waitForTranscript: (p) =>
      driver.waitForTranscript({
        profileId,
        notebookId,
        sourceId: p.sourceId,
        timeoutMs: p.timeoutMs,
        signal,
      }),
    getTranscript: (sourceId) => driver.getTranscript(profileId, notebookId, sourceId, signal),
    translateBatch: async (p) => {
      if (typeof driver.translateBatchInNotebookChat === 'function') {
        return driver.translateBatchInNotebookChat({
          profileId,
          notebookId,
          items: p.items,
          targetLang: p.targetLang,
          customPrompt: p.customPrompt,
          signal,
        });
      }
      const translations = new Map<string, string>();
      const errors = new Map<string, string>();
      for (const item of p.items) {
        if (signal.aborted) {
          throw new Error('ABORTED');
        }
        try {
          const txt = await driver.translateInNotebookChat({
            profileId,
            notebookId,
            sourceId: item.sourceId,
            sourceName: item.sourceName,
            transcriptText: item.transcriptText ?? '',
            targetLang: p.targetLang,
            customPrompt: p.customPrompt,
            signal,
          });
          translations.set(item.rowId, txt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isGateErrorMessage(msg)) {
            throw err;
          }
          errors.set(item.rowId, msg);
        }
      }
      return { translations, errors };
    },
    deleteSource: (sourceId) => driver.deleteSource(profileId, notebookId, sourceId, signal),
  };
}

export function createSessionNotebookOps(
  driver: NotebookDriver,
  ctxSession: NotebookSessionContext,
  notebookId: string,
): NotebookSessionOps {
  return {
    getSourceSummary: () => driver.getSourceSummaryInSession(ctxSession, notebookId),
    pollSources: () => driver.pollNotebookSourcesInSession(ctxSession, notebookId),
    prepareUploadSession: (p) =>
      driver.prepareUploadSessionInSession(ctxSession, {
        notebookId,
        fileName: p.fileName,
        fileSizeBytes: p.fileSizeBytes,
        mimeType: p.mimeType,
      }),
    addYoutubeSource: (p) =>
      driver.addYoutubeSourceInSession(ctxSession, {
        notebookId,
        youtubeUrl: p.youtubeUrl,
      }),
    waitForTranscript: (p) =>
      driver.waitForTranscriptInSession(ctxSession, {
        notebookId,
        sourceId: p.sourceId,
        timeoutMs: p.timeoutMs,
      }),
    getTranscript: (sourceId) => driver.getTranscriptInSession(ctxSession, notebookId, sourceId),
    translateBatch: (p) =>
      driver.translateBatchInNotebookChatInSession(ctxSession, {
        notebookId,
        items: p.items,
        targetLang: p.targetLang,
        customPrompt: p.customPrompt,
      }),
    deleteSource: (sourceId) => driver.deleteSourceInSession(ctxSession, notebookId, sourceId),
  };
}

export async function runWithNotebookSession<T>(
  driver: NotebookDriver,
  opts: {
    profileId: string;
    notebookId: string;
    preferredTabId?: number;
    signal: AbortSignal;
    purpose: string;
  },
  work: (ops: NotebookSessionOps) => Promise<T>,
): Promise<T> {
  if (typeof driver.withNotebookSession === 'function') {
    return driver.withNotebookSession(opts, (ctxSession) =>
      work(createSessionNotebookOps(driver, ctxSession, opts.notebookId)),
    );
  }
  return work(createStandaloneNotebookOps(driver, opts.profileId, opts.notebookId, opts.signal));
}

export function capYoutubeDirectTranscript(
  transcript: string,
  maxAudioDurationSec?: number,
): string {
  const trimmed = transcript.trim();
  if (!trimmed) return trimmed;
  const maxSec = maxAudioDurationSec && maxAudioDurationSec > 0 ? maxAudioDurationSec : 0;
  if (maxSec <= 0) return trimmed;
  // ~15-20 chars/sec upper bound for Burmese/English speech (~18,000 chars for 900s = 15 min)
  // Leaves <=15m videos untouched while preventing 2-hour sermons (>50k chars) from exceeding
  // Google Sheets' 50,000-char cell limit or wasting translation quota.
  const maxChars = Math.min(48_000, Math.max(15_000, Math.round(maxSec * 20)));
  if (trimmed.length <= maxChars) return trimmed;
  const minutes = Math.max(1, Math.round(maxSec / 60));
  const suffix = `\n…[长视频已按约前 ${minutes} 分钟截取]`;
  const budget = Math.max(1_000, maxChars - suffix.length);
  let cut = trimmed.slice(0, budget);
  const lastBreak = Math.max(
    cut.lastIndexOf('\n'),
    cut.lastIndexOf('။'),
    cut.lastIndexOf('。'),
    cut.lastIndexOf('. '),
  );
  if (lastBreak > Math.floor(budget * 0.7)) {
    cut = cut.slice(0, lastBreak + 1);
  }
  return `${cut.trimEnd()}${suffix}`;
}

export async function runTaskBatchWithOps(params: {
  host: PluginHostSdk;
  store: NotebookLmStore;
  driver: NotebookDriver;
  uploadMedia: UploadMediaWithOpsFn;
  profileId: string;
  sessionNotebookId: string;
  sessionOps: NotebookSessionOps;
  items: readonly TranscriptTaskItemInput[];
  downloadEngine: DownloadEngineMode;
  transcodeMode: 'audio-only' | 'compact-480p';
  enableTranslation: boolean;
  targetLang: string;
  autoDeleteSource: boolean;
  sourcePollTimeoutMs: number;
  maxSourcesPerNotebook: number;
  maxAudioDurationSec?: number;
  maxAudioBytes?: number;
  enableLocalYtDlp?: boolean;
  customPrompt: string;
  writeToSheet: boolean;
  signal: AbortSignal;
  waitIfPaused?: () => Promise<void>;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  onItemResult?: (res: TranscriptTaskResult, itemIndex: number) => void;
  maxConcurrency?: number;
}): Promise<{
  results: TranscriptTaskResult[];
  gateError?: string;
  unfinishedItems: TranscriptTaskItemInput[];
}> {
  const withTargetOps = async <R>(
    targetNotebook: string,
    purpose: string,
    fn: (ops: NotebookSessionOps) => Promise<R>,
  ): Promise<R> => {
    if (targetNotebook === params.sessionNotebookId) {
      return fn(params.sessionOps);
    }
    return runWithNotebookSession(
      params.driver,
      {
        profileId: params.profileId,
        notebookId: targetNotebook,
        signal: params.signal,
        purpose,
      },
      fn,
    );
  };

  interface PreparedTranscript {
    itemIndex: number;
    rawItem: TranscriptTaskItemInput;
    itemId: string;
    postUrl: string;
    mediaUrl: string;
    fileName: string;
    targetNotebook: string;
    sourceId: string;
    engineUsed: 'colab' | 'local' | 'youtube-direct';
    transcript: string;
    translation: string;
    translationError: string;
  }

  const transcribed: PreparedTranscript[] = [];
  const results: TranscriptTaskResult[] = [];
  let gateError: string | undefined;
  const unfinishedItems: TranscriptTaskItemInput[] = [];

  const requestedConcurrency = Math.max(1, Math.trunc(params.maxConcurrency ?? 1));
  if (!params.enableTranslation && params.items.length > 1 && requestedConcurrency > 1) {
    const workerCount = Math.min(requestedConcurrency, params.items.length);
    const resultsByIndex = new Map<number, TranscriptTaskResult>();
    const pendingByNotebook = new Map<string, number>();
    let quotaLock: Promise<void> = Promise.resolve();
    let nextIdx = 0;

    const reserveNotebookSlot = async (
      targetNotebook: string,
      itemId: string,
      ops: NotebookSessionOps,
    ): Promise<void> => {
      const prevLock = quotaLock;
      let releaseLock: () => void = () => {};
      quotaLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevLock;
      try {
        const pendingCount = pendingByNotebook.get(targetNotebook) ?? 0;
        let summary = await ops.getSourceSummary().catch(() => null);
        if (summary && summary.totalSources + pendingCount >= params.maxSourcesPerNotebook) {
          const polled = await ops.pollSources().catch(() => []);
          const failedSources = polled.filter((s) => s.failed && s.sourceId);
          if (failedSources.length > 0) {
            let deletedCount = 0;
            for (const fs of failedSources) {
              if (params.signal.aborted) break;
              try {
                await ops.deleteSource(fs.sourceId);
                deletedCount += 1;
              } catch {
                // Ignore individual source delete failure; re-check total count below
              }
            }
            if (deletedCount > 0) {
              params.onLog?.(
                'warn',
                `[${itemId}] 笔记本来源已满，已自动清理 ${deletedCount} 个失败来源以释放配额`,
              );
              summary = await ops.getSourceSummary().catch(() => null);
            }
          }
          if (summary && summary.totalSources + pendingCount >= params.maxSourcesPerNotebook) {
            throw new Error(
              `NOTEBOOK_QUOTA_FULL: 笔记本来源已达 ${summary.totalSources}/${params.maxSourcesPerNotebook} 上限，请清理来源后重试`,
            );
          }
        }
        pendingByNotebook.set(targetNotebook, pendingCount + 1);
      } finally {
        releaseLock();
      }
    };

    const releaseNotebookSlot = (targetNotebook: string): void => {
      const prev = pendingByNotebook.get(targetNotebook) ?? 0;
      if (prev <= 1) {
        pendingByNotebook.delete(targetNotebook);
      } else {
        pendingByNotebook.set(targetNotebook, prev - 1);
      }
    };

    const runSingleConcurrentItem = async (idx: number): Promise<void> => {
      const task = params.items[idx];
      if (!task) return;
      if (params.waitIfPaused) {
        await params.waitIfPaused();
      }
      if (params.signal.aborted || gateError) {
        return;
      }

      const itemId = task.id || `item_${Date.now()}_${idx}`;
      const mediaUrl = task.videoUrl || task.postUrl;
      const postUrl = task.postUrl || mediaUrl;
      const ext = params.transcodeMode === 'audio-only' ? '.mp3' : '.mp4';
      const fileName = sanitizeFileName(
        task.fileName || task.authorName || `post_${Date.now()}_${idx}`,
        ext,
      );
      const targetNotebook =
        (task.notebookId ? parseNotebookId(task.notebookId) : null) || params.sessionNotebookId;

      let itemResult: TranscriptTaskResult;
      try {
        const res = await withTargetOps(
          targetNotebook,
          `notebooklm:task-${itemId}`,
          async (ops) => {
            await reserveNotebookSlot(targetNotebook, itemId, ops);
            try {
              const canonicalYoutubeUrl =
                normalizeYoutubeDirectUrl(mediaUrl) ?? normalizeYoutubeDirectUrl(postUrl);
              if (canonicalYoutubeUrl && typeof ops.addYoutubeSource === 'function') {
                let directSourceId = '';
                try {
                  const added = await ops.addYoutubeSource({ youtubeUrl: canonicalYoutubeUrl });
                  directSourceId = added.sourceId;
                  const directTranscript = await ops.waitForTranscript({
                    sourceId: directSourceId,
                    timeoutMs: Math.min(params.sourcePollTimeoutMs, 60_000),
                  });
                  if (directTranscript.trim().length > 0) {
                    const boundedTranscript = capYoutubeDirectTranscript(
                      directTranscript,
                      params.maxAudioDurationSec,
                    );
                    const trimmedNote =
                      boundedTranscript.length < directTranscript.trim().length
                        ? `，已截取至 ${boundedTranscript.length} 字`
                        : '';
                    params.onLog?.(
                      'info',
                      `[${itemId}] YouTube 直传 NotebookLM 转录成功 (${directTranscript.length} 字${trimmedNote})`,
                    );
                    return {
                      uploaded: {
                        sourceId: directSourceId,
                        engineUsed: 'youtube-direct' as const,
                        backendLabel: 'youtube-direct',
                      },
                      transcript: boundedTranscript,
                    };
                  }
                  if (directSourceId && params.autoDeleteSource && !params.signal.aborted) {
                    await ops.deleteSource(directSourceId).catch(() => {});
                  }
                } catch (ytDirectErr) {
                  const ytMsg =
                    ytDirectErr instanceof Error ? ytDirectErr.message : String(ytDirectErr);
                  if (isGateErrorMessage(ytMsg) || params.signal.aborted) {
                    throw ytDirectErr;
                  }
                  if (directSourceId && params.autoDeleteSource && !params.signal.aborted) {
                    await ops.deleteSource(directSourceId).catch(() => {});
                  }
                  params.onLog?.(
                    'warn',
                    `[${itemId}] YouTube 直传 NotebookLM 未就绪 (${ytMsg})，自动回退音频下载截断链路`,
                  );
                }
              }

              let uploadedSourceId = '';
              const uploaded = await params.uploadMedia({
                itemLabel: itemId,
                profileId: params.profileId,
                notebookId: targetNotebook,
                fileName,
                mediaUrl,
                ...(task.mediaHintUrl ? { mediaHintUrl: task.mediaHintUrl } : {}),
                downloadEngine: params.downloadEngine,
                transcodeMode: params.transcodeMode,
                ...(params.enableLocalYtDlp !== undefined
                  ? { enableLocalYtDlp: params.enableLocalYtDlp }
                  : {}),
                ...(params.maxAudioDurationSec
                  ? { maxAudioDurationSec: params.maxAudioDurationSec }
                  : {}),
                ...(params.maxAudioBytes ? { maxAudioBytes: params.maxAudioBytes } : {}),
                sessionOps: ops,
                signal: params.signal,
                onLog: params.onLog,
              });
              uploadedSourceId = uploaded.sourceId;
              let transcript: string;
              try {
                transcript = await ops.waitForTranscript({
                  sourceId: uploadedSourceId,
                  timeoutMs: params.sourcePollTimeoutMs,
                });
              } catch (pollErr) {
                const pollMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
                if (
                  uploadedSourceId &&
                  params.autoDeleteSource &&
                  !params.signal.aborted &&
                  !isGateErrorMessage(pollMsg)
                ) {
                  await ops.deleteSource(uploadedSourceId).catch(() => {});
                }
                throw pollErr;
              }
              return { uploaded, transcript };
            } finally {
              releaseNotebookSlot(targetNotebook);
            }
          },
        );

        let sheetSynced = false;
        if (params.writeToSheet && !params.signal.aborted) {
          try {
            const settings = params.store.getSettings();
            sheetSynced = await writeTranscriptResultToSheet({
              host: params.host,
              settings,
              rowNumber: task.rowNumber,
              postUrl,
              transcript: res.transcript,
              translation: '',
            });
          } catch (sheetErr) {
            params.onLog?.(
              'warn',
              `[${itemId}] Google Sheets 写回失败: ${sheetErr instanceof Error ? sheetErr.message : String(sheetErr)}`,
            );
          }
        }

        if (
          params.autoDeleteSource &&
          res.transcript &&
          res.uploaded.sourceId &&
          !params.signal.aborted
        ) {
          try {
            await withTargetOps(
              targetNotebook,
              `notebooklm:delete-${res.uploaded.sourceId}`,
              (ops) => ops.deleteSource(res.uploaded.sourceId),
            );
          } catch (delErr) {
            params.onLog?.(
              'warn',
              `[${itemId}] 自动清理来源失败 (sourceId=${res.uploaded.sourceId}): ${delErr instanceof Error ? delErr.message : String(delErr)}`,
            );
          }
        }

        itemResult = {
          itemId,
          rowNumber: task.rowNumber,
          postUrl,
          videoUrl: mediaUrl,
          sourceId: res.uploaded.sourceId,
          notebookId: targetNotebook,
          engineUsed: res.uploaded.engineUsed,
          transcript: res.transcript,
          translation: '',
          status: 'completed',
          sheetSynced,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isGateErrorMessage(msg)) {
          gateError = msg;
          return;
        }
        itemResult = {
          itemId,
          rowNumber: task.rowNumber,
          postUrl,
          videoUrl: mediaUrl,
          notebookId: targetNotebook,
          engineUsed: params.downloadEngine === 'colab' ? 'colab' : 'local',
          transcript: '',
          translation: '',
          status: isAudioTooLongErrorMessage(msg) ? 'skipped' : 'failed',
          error: msg,
          sheetSynced: false,
        };
        params.onLog?.(
          itemResult.status === 'skipped' ? 'warn' : 'error',
          `[${task.id ?? mediaUrl}] ${itemResult.status === 'skipped' ? '已跳过' : '失败'}: ${msg}`,
        );
      }

      resultsByIndex.set(idx, itemResult);
      params.onItemResult?.(itemResult, idx);
    };

    const workers = Array.from({ length: workerCount }, async () => {
      while (!params.signal.aborted && !gateError) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= params.items.length) break;
        await runSingleConcurrentItem(idx);
      }
    });
    await Promise.all(workers);

    for (let i = 0; i < params.items.length; i += 1) {
      const doneRes = resultsByIndex.get(i);
      if (doneRes) {
        if (gateError && doneRes.status === 'completed') {
          const rawItem = params.items[i];
          if (rawItem) unfinishedItems.push(rawItem);
        } else {
          results.push(doneRes);
        }
      } else {
        const rawItem = params.items[i];
        if (rawItem) unfinishedItems.push(rawItem);
      }
    }
    return { results, gateError, unfinishedItems };
  }

  for (let idx = 0; idx < params.items.length; idx += 1) {
    const task = params.items[idx];
    if (!task) continue;
    if (params.waitIfPaused) {
      await params.waitIfPaused();
    }
    if (params.signal.aborted) {
      unfinishedItems.push(...params.items.slice(idx));
      break;
    }

    const itemId = task.id || `item_${Date.now()}_${idx}`;
    const mediaUrl = task.videoUrl || task.postUrl;
    const postUrl = task.postUrl || mediaUrl;
    const ext = params.transcodeMode === 'audio-only' ? '.mp3' : '.mp4';
    const fileName = sanitizeFileName(
      task.fileName || task.authorName || `post_${Date.now()}_${idx}`,
      ext,
    );
    const targetNotebook =
      (task.notebookId ? parseNotebookId(task.notebookId) : null) || params.sessionNotebookId;

    try {
      const res = await withTargetOps(targetNotebook, `notebooklm:task-${itemId}`, async (ops) => {
        let summary = await ops.getSourceSummary().catch(() => null);
        if (summary && summary.totalSources >= params.maxSourcesPerNotebook) {
          const polled = await ops.pollSources().catch(() => []);
          const failedSources = polled.filter((s) => s.failed && s.sourceId);
          if (failedSources.length > 0) {
            let deletedCount = 0;
            for (const fs of failedSources) {
              if (params.signal.aborted) break;
              try {
                await ops.deleteSource(fs.sourceId);
                deletedCount += 1;
              } catch {
                // Ignore individual source delete failure; re-check total count below
              }
            }
            if (deletedCount > 0) {
              params.onLog?.(
                'warn',
                `[${itemId}] 笔记本来源已满，已自动清理 ${deletedCount} 个失败来源以释放配额`,
              );
              summary = await ops.getSourceSummary().catch(() => null);
            }
          }
          if (summary && summary.totalSources >= params.maxSourcesPerNotebook) {
            throw new Error(
              `NOTEBOOK_QUOTA_FULL: 笔记本来源已达 ${summary.totalSources}/${params.maxSourcesPerNotebook} 上限，请清理来源后重试`,
            );
          }
        }
        const canonicalYoutubeUrl =
          normalizeYoutubeDirectUrl(mediaUrl) ?? normalizeYoutubeDirectUrl(postUrl);
        if (canonicalYoutubeUrl && typeof ops.addYoutubeSource === 'function') {
          let directSourceId = '';
          try {
            const added = await ops.addYoutubeSource({ youtubeUrl: canonicalYoutubeUrl });
            directSourceId = added.sourceId;
            const directTranscript = await ops.waitForTranscript({
              sourceId: directSourceId,
              timeoutMs: Math.min(params.sourcePollTimeoutMs, 60_000),
            });
            if (directTranscript.trim().length > 0) {
              const boundedTranscript = capYoutubeDirectTranscript(
                directTranscript,
                params.maxAudioDurationSec,
              );
              const trimmedNote =
                boundedTranscript.length < directTranscript.trim().length
                  ? `，已截取至 ${boundedTranscript.length} 字`
                  : '';
              params.onLog?.(
                'info',
                `[${itemId}] YouTube 直传 NotebookLM 转录成功 (${directTranscript.length} 字${trimmedNote})`,
              );
              return {
                uploaded: {
                  sourceId: directSourceId,
                  engineUsed: 'youtube-direct' as const,
                  backendLabel: 'youtube-direct',
                },
                transcript: boundedTranscript,
              };
            }
            if (directSourceId && params.autoDeleteSource && !params.signal.aborted) {
              await ops.deleteSource(directSourceId).catch(() => {});
            }
          } catch (ytDirectErr) {
            const ytMsg = ytDirectErr instanceof Error ? ytDirectErr.message : String(ytDirectErr);
            if (isGateErrorMessage(ytMsg) || params.signal.aborted) {
              throw ytDirectErr;
            }
            if (directSourceId && params.autoDeleteSource && !params.signal.aborted) {
              await ops.deleteSource(directSourceId).catch(() => {});
            }
            params.onLog?.(
              'warn',
              `[${itemId}] YouTube 直传 NotebookLM 未就绪 (${ytMsg})，自动回退音频下载截断链路`,
            );
          }
        }

        let uploadedSourceId = '';
        const uploaded = await params.uploadMedia({
          itemLabel: itemId,
          profileId: params.profileId,
          notebookId: targetNotebook,
          fileName,
          mediaUrl,
          ...(task.mediaHintUrl ? { mediaHintUrl: task.mediaHintUrl } : {}),
          downloadEngine: params.downloadEngine,
          transcodeMode: params.transcodeMode,
          ...(params.enableLocalYtDlp !== undefined
            ? { enableLocalYtDlp: params.enableLocalYtDlp }
            : {}),
          ...(params.maxAudioDurationSec
            ? { maxAudioDurationSec: params.maxAudioDurationSec }
            : {}),
          ...(params.maxAudioBytes ? { maxAudioBytes: params.maxAudioBytes } : {}),
          sessionOps: ops,
          signal: params.signal,
          onLog: params.onLog,
        });
        uploadedSourceId = uploaded.sourceId;
        let transcript: string;
        try {
          transcript = await ops.waitForTranscript({
            sourceId: uploadedSourceId,
            timeoutMs: params.sourcePollTimeoutMs,
          });
        } catch (pollErr) {
          const pollMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
          if (
            uploadedSourceId &&
            params.autoDeleteSource &&
            !params.signal.aborted &&
            !isGateErrorMessage(pollMsg)
          ) {
            await ops.deleteSource(uploadedSourceId).catch(() => {});
          }
          throw pollErr;
        }
        return { uploaded, transcript };
      });
      transcribed.push({
        itemIndex: idx,
        rawItem: task,
        itemId,
        postUrl,
        mediaUrl,
        fileName,
        targetNotebook,
        sourceId: res.uploaded.sourceId,
        engineUsed: res.uploaded.engineUsed,
        transcript: res.transcript,
        translation: '',
        translationError: '',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isGateErrorMessage(msg)) {
        gateError = msg;
        unfinishedItems.push(...transcribed.map((t) => t.rawItem), ...params.items.slice(idx));
        transcribed.length = 0;
        break;
      }
      if (isAudioTooLongErrorMessage(msg)) {
        const skippedRes: TranscriptTaskResult = {
          itemId,
          rowNumber: task.rowNumber,
          postUrl,
          videoUrl: mediaUrl,
          notebookId: targetNotebook,
          engineUsed: params.downloadEngine === 'colab' ? 'colab' : 'local',
          transcript: '',
          translation: '',
          status: 'skipped',
          error: msg,
          sheetSynced: false,
        };
        results.push(skippedRes);
        params.onItemResult?.(skippedRes, idx);
        params.onLog?.('warn', `[${task.id ?? mediaUrl}] 已跳过: ${msg}`);
        continue;
      }
      const failedRes: TranscriptTaskResult = {
        itemId,
        rowNumber: task.rowNumber,
        postUrl,
        videoUrl: mediaUrl,
        notebookId: targetNotebook,
        engineUsed: params.downloadEngine === 'colab' ? 'colab' : 'local',
        transcript: '',
        translation: '',
        status: 'failed',
        error: msg,
        sheetSynced: false,
      };
      results.push(failedRes);
      params.onItemResult?.(failedRes, idx);
      params.onLog?.('error', `[${task.id ?? mediaUrl}] 失败: ${msg}`);
    }
  }

  if (!gateError && params.enableTranslation && transcribed.length > 0 && !params.signal.aborted) {
    const byNotebook = new Map<string, PreparedTranscript[]>();
    for (const entry of transcribed) {
      const list = byNotebook.get(entry.targetNotebook) ?? [];
      list.push(entry);
      byNotebook.set(entry.targetNotebook, list);
    }
    for (const [nbId, group] of byNotebook.entries()) {
      if (params.signal.aborted) break;
      try {
        const batchRes = await withTargetOps(
          nbId,
          `notebooklm:translate-batch-${group.length}`,
          (ops) =>
            ops.translateBatch({
              items: group.map((g) => ({
                rowId: g.itemId,
                sourceId: g.sourceId,
                sourceName: g.fileName,
                transcriptText: g.transcript,
              })),
              targetLang: params.targetLang,
              customPrompt: params.customPrompt,
            }),
        );
        for (const g of group) {
          const tr = batchRes.translations.get(g.itemId);
          if (tr) {
            g.translation = tr;
          } else {
            g.translationError =
              batchRes.errors.get(g.itemId) ??
              'NOTEBOOK_TRANSLATE_MISSING: NotebookLM 对话翻译未返回有效结果';
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isGateErrorMessage(msg)) {
          gateError = msg;
          unfinishedItems.push(...transcribed.map((t) => t.rawItem));
          transcribed.length = 0;
          break;
        }
        for (const g of group) {
          g.translationError = msg;
        }
      }
    }
  }

  for (const entry of transcribed) {
    let sheetSynced = false;
    if (params.writeToSheet && !entry.translationError && !params.signal.aborted) {
      try {
        const settings = params.store.getSettings();
        sheetSynced = await writeTranscriptResultToSheet({
          host: params.host,
          settings,
          rowNumber: entry.rawItem.rowNumber,
          postUrl: entry.postUrl,
          transcript: entry.transcript,
          translation: entry.translation,
        });
      } catch (sheetErr) {
        params.onLog?.(
          'warn',
          `[${entry.itemId}] Google Sheets 写回失败: ${sheetErr instanceof Error ? sheetErr.message : String(sheetErr)}`,
        );
      }
    }

    const readyForAutoDelete =
      Boolean(entry.transcript) && (!params.enableTranslation || Boolean(entry.translation));
    if (params.autoDeleteSource && readyForAutoDelete && entry.sourceId && !params.signal.aborted) {
      try {
        await withTargetOps(entry.targetNotebook, `notebooklm:delete-${entry.sourceId}`, (ops) =>
          ops.deleteSource(entry.sourceId),
        );
      } catch (delErr) {
        params.onLog?.(
          'warn',
          `[${entry.itemId}] 自动清理来源失败 (sourceId=${entry.sourceId}): ${delErr instanceof Error ? delErr.message : String(delErr)}`,
        );
      }
    }

    if (entry.translationError) {
      params.onLog?.('error', `[${entry.itemId}] 翻译失败: ${entry.translationError}`);
      const failedRes: TranscriptTaskResult = {
        itemId: entry.itemId,
        rowNumber: entry.rawItem.rowNumber,
        postUrl: entry.postUrl,
        videoUrl: entry.mediaUrl,
        sourceId: entry.sourceId,
        notebookId: entry.targetNotebook,
        engineUsed: entry.engineUsed,
        transcript: entry.transcript,
        translation: '',
        status: 'failed',
        error: entry.translationError,
        sheetSynced: false,
      };
      results.push(failedRes);
      params.onItemResult?.(failedRes, entry.itemIndex);
    } else {
      const completedRes: TranscriptTaskResult = {
        itemId: entry.itemId,
        rowNumber: entry.rawItem.rowNumber,
        postUrl: entry.postUrl,
        videoUrl: entry.mediaUrl,
        sourceId: entry.sourceId,
        notebookId: entry.targetNotebook,
        engineUsed: entry.engineUsed,
        transcript: entry.transcript,
        translation: entry.translation,
        status: 'completed',
        sheetSynced,
      };
      results.push(completedRes);
      params.onItemResult?.(completedRes, entry.itemIndex);
    }
  }

  return { results, gateError, unfinishedItems };
}
