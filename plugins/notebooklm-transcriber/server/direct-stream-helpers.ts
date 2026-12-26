import { type PluginHostSdk, parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';
import {
  type DynamicCarrierWorkerContext,
  runDynamicCarrierPool,
} from '../../_shared/dynamic-carrier-pool.js';
import type { ColabController } from './colab-controller.js';
import {
  type DownloadBackendSlot,
  type DownloadEngineMode,
  type TranscriptTaskItemInput,
  type WorkspacePipelineNotebookCounter,
  type WorkspacePipelineStatus,
} from './types.js';

export const ALLOWED_FB_CDN_HOST_SUFFIXES = ['fbcdn.net', 'facebook.com', 'fbsbx.com'] as const;
export const MAX_MEDIA_HINT_URL_LENGTH = 2048;

export function sanitizeDirectMediaHintUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MEDIA_HINT_URL_LENGTH) return undefined;
  const parsed = parseSafeRemoteHttpUrl(trimmed);
  if (!parsed || parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return undefined;
  const allowed = ALLOWED_FB_CDN_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
  return allowed ? parsed.href : undefined;
}

export function isValidDirectMediaHintUrl(raw: unknown): boolean {
  return sanitizeDirectMediaHintUrl(raw) !== undefined;
}

export type PermanentMediaFailureKind = 'dead_link' | 'no_audio_track';

export function classifyPermanentMediaFailure(errMsg: string): PermanentMediaFailureKind | null {
  const lower = errMsg.toLowerCase();
  if (
    lower.includes('429') ||
    lower.includes('fb_rate_limited') ||
    lower.includes('rate limit') ||
    lower.includes('login_required') ||
    lower.includes('verification_required') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  ) {
    return null;
  }
  if (
    lower.includes('dead_link:') ||
    lower.includes('dead_link') ||
    lower.includes('http error 404') ||
    lower.includes('http error 410') ||
    lower.includes('404 not found') ||
    lower.includes('410 gone') ||
    lower.includes('video unavailable') ||
    lower.includes("this video isn't available") ||
    lower.includes('this video is unavailable') ||
    lower.includes('has been removed') ||
    lower.includes('post does not exist')
  ) {
    return 'dead_link';
  }
  if (
    lower.includes('no_audio_stream') ||
    lower.includes('no_audio_track') ||
    lower.includes('non_video') ||
    lower.includes('非视频或图文贴') ||
    lower.includes('没有音轨')
  ) {
    return 'no_audio_track';
  }
  return null;
}

export function shouldSkipDirectHintFallback(errMsg: string): boolean {
  const upper = errMsg.toUpperCase();
  return (
    upper.includes('ABORTED') ||
    upper.includes('LOGIN_REQUIRED') ||
    upper.includes('VERIFICATION_REQUIRED') ||
    upper.includes('TAB_CLOSED') ||
    upper.includes('COLAB_NOT_READY') ||
    upper.includes('AUDIO_TOO_LONG')
  );
}

export function buildDirectStreamTaskItems(
  items: ReadonlyArray<{
    readonly postUrl: string;
    readonly mediaUrl?: string | null;
    readonly mediaHintUrl?: string | null;
    readonly videoTitle?: string;
    readonly authorName?: string;
  }>,
  notebookId: string,
  nowMs = Date.now(),
): TranscriptTaskItemInput[] {
  return items.map((item, idx) => {
    const targetMedia = ((item.mediaUrl ?? '') || item.postUrl).trim();
    if (!targetMedia) {
      throw new Error('DIRECT_MEDIA_URL_EMPTY: 缺少可转录的视频或贴文链接');
    }
    const hint = sanitizeDirectMediaHintUrl(item.mediaHintUrl);
    return {
      id: `direct_${nowMs}_${idx}`,
      postUrl: item.postUrl || targetMedia,
      videoUrl: targetMedia,
      ...(hint ? { mediaHintUrl: hint } : {}),
      authorName: item.authorName || '',
      fileName: item.videoTitle || '',
      notebookId,
    };
  });
}

export function resolveDynamicDownloadCandidates(params: {
  readonly mediaUrl: string;
  readonly downloadEngine: DownloadEngineMode;
  readonly fixedColabs: readonly string[];
  readonly colab: ColabController;
  readonly colabActiveByProfile: ReadonlyMap<string, number>;
  readonly allowLocal: boolean;
  readonly localActiveDownloads: number;
  readonly ytDlpAvailable: boolean;
  readonly rrCounter: number;
}): { readonly slots: DownloadBackendSlot[]; readonly nextRrCounter: number } {
  const requestedColabs =
    params.fixedColabs.length > 0
      ? params.fixedColabs
      : params.downloadEngine === 'local'
        ? []
        : params.colab.getReadyProfileIds();

  const slots: DownloadBackendSlot[] = [];
  if (params.downloadEngine !== 'local') {
    for (const pid of requestedColabs) {
      const node = params.colab.getNode(pid);
      const ready = Boolean(node && node.status === 'ready' && node.bridgeUrl);
      if (!ready) continue;
      const cooldownPenalty = (params.colab.getNodeCooldownRemainingMs?.(pid) ?? 0) > 0 ? 1000 : 0;
      slots.push({
        kind: 'colab',
        profileId: pid,
        load:
          (params.colabActiveByProfile.get(pid) ?? 0) +
          (node?.activeUploads ?? 0) +
          cooldownPenalty,
      });
    }
  }
  if (params.allowLocal) {
    const trimmed = params.mediaUrl.trim().toLowerCase();
    const isDrive = trimmed.includes('drive.google.com') || trimmed.includes('docs.google.com');
    if (isDrive || params.ytDlpAvailable) {
      slots.push({ kind: 'local', load: params.localActiveDownloads });
    }
  }
  let nextRrCounter = params.rrCounter;
  if (slots.length > 1) {
    slots.sort((a, b) => a.load - b.load);
    const minLoad = slots[0]?.load ?? 0;
    const minGroupSize = slots.filter((s) => s.load === minLoad).length;
    if (minGroupSize > 1) {
      const offset = nextRrCounter % minGroupSize;
      nextRrCounter += 1;
      if (offset > 0) {
        const picked = slots.splice(offset, 1);
        slots.unshift(...picked);
      }
    }
  }
  return { slots, nextRrCounter };
}

export async function runDynamicNotebookCarrierPool(params: {
  readonly host: PluginHostSdk;
  readonly signal: AbortSignal;
  readonly hasRemainingWork: () => boolean;
  readonly getMaxConcurrency: () => number;
  readonly initialProfileIds: readonly string[];
  readonly fixedProfileIds?: readonly string[];
  readonly isPaused?: () => boolean;
  readonly onCarrierJoined?: (profileId: string, activeCount: number) => void;
  readonly runWorker: (profileId: string, ctx: DynamicCarrierWorkerContext) => Promise<void>;
}): Promise<{ readonly joinedProfileIds: readonly string[] }> {
  return runDynamicCarrierPool({
    serviceId: 'notebooklm',
    host: params.host,
    signal: params.signal,
    hasRemainingWork: params.hasRemainingWork,
    getMaxConcurrency: params.getMaxConcurrency,
    initialProfileIds: params.initialProfileIds,
    ...(params.fixedProfileIds && params.fixedProfileIds.length > 0
      ? { fixedProfileIds: params.fixedProfileIds }
      : {}),
    ...(params.isPaused ? { isPaused: params.isPaused } : {}),
    ...(params.onCarrierJoined ? { onCarrierJoined: params.onCarrierJoined } : {}),
    runWorker: params.runWorker,
  });
}

export async function runDynamicColabWorkerJoiner(params: {
  readonly host: PluginHostSdk;
  readonly signal: AbortSignal;
  readonly initialColabIds: readonly string[];
  readonly hasRemainingWork: () => boolean;
  readonly slotsPerCarrier: number;
  readonly isPaused?: () => boolean;
  readonly runDownloadWorker: () => Promise<void>;
}): Promise<void> {
  if (!params.host.services) return;
  const initialSet = new Set(params.initialColabIds);
  await runDynamicCarrierPool({
    serviceId: 'colab',
    host: params.host,
    signal: params.signal,
    hasRemainingWork: params.hasRemainingWork,
    getMaxConcurrency: () => 16,
    getSlotsPerCarrier: () => params.slotsPerCarrier,
    initialProfileIds: params.initialColabIds,
    ...(params.isPaused ? { isPaused: params.isPaused } : {}),
    runWorker: async (profileId, ctx) => {
      // Initial colab carriers already have dedicated workers spawned at pipeline start
      if (initialSet.has(profileId)) return;
      if (!ctx.isStillReady()) return;
      await params.runDownloadWorker();
    },
  });
}

export function buildWorkspacePipelineStatus(params: {
  readonly active: boolean;
  readonly totalRows: number;
  readonly downloading: number;
  readonly downloadedBuffer: number;
  readonly completedRows: number;
  readonly failedRows: number;
  readonly waitingForQuota: boolean;
  readonly backpressureReason: string;
  readonly googleTranslating: number;
  readonly googleTranslateQueueLen: number;
  readonly notebookStates: ReadonlyArray<{
    readonly notebookId: string;
    readonly profileId: string;
    readonly displayName: string;
    readonly sourceCount: number;
    readonly maxSources: number;
    readonly uploading: number;
    readonly transcribingMapSize: number;
    readonly pendingTranslationsLen: number;
    readonly translating: number;
  }>;
}): WorkspacePipelineStatus {
  const nbCounters: WorkspacePipelineNotebookCounter[] = params.notebookStates.map((nb) => ({
    notebookId: nb.notebookId,
    profileId: nb.profileId,
    displayName: nb.displayName,
    sourceCount: nb.sourceCount,
    maxSources: nb.maxSources,
    uploading: nb.uploading,
    transcribing: nb.transcribingMapSize,
    translating: nb.translating,
    full: nb.sourceCount >= nb.maxSources,
  }));
  const totalUploading = nbCounters.reduce((acc, n) => acc + n.uploading, 0);
  const totalTranscribing = nbCounters.reduce((acc, n) => acc + n.transcribing, 0);
  const totalTranslating =
    nbCounters.reduce((acc, n) => acc + n.translating, 0) +
    params.notebookStates.reduce((acc, n) => acc + n.pendingTranslationsLen, 0) +
    params.googleTranslating +
    params.googleTranslateQueueLen;
  return {
    active: params.active,
    totalRows: params.totalRows,
    downloading: params.downloading,
    downloadedBuffer: params.downloadedBuffer,
    uploading: totalUploading,
    transcribing: totalTranscribing,
    translating: totalTranslating,
    completedRows: params.completedRows,
    failedRows: params.failedRows,
    waitingForQuota: params.waitingForQuota,
    backpressureReason: params.waitingForQuota ? params.backpressureReason : undefined,
    notebooks: nbCounters,
  };
}
