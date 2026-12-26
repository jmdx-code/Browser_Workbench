import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import {
  AUDIO_CHUNK_SIZE,
  COLAB_NOTEBOOKLM_MISSING_WARNING,
  DEFAULT_MAX_AUDIO_BYTES,
  OCR_CHUNK_SIZE,
  type AudioTranscriptionHook,
  runConcurrentEnrichmentTracks,
} from './enrichment-stream-runner.js';
import { resolveEnrichPolicyDefaults, type ExportEnrichOptions } from './types.js';

export {
  AUDIO_CHUNK_SIZE,
  COLAB_NOTEBOOKLM_MISSING_WARNING,
  DEFAULT_MAX_AUDIO_BYTES,
  OCR_CHUNK_SIZE,
  type AudioTranscriptionHook,
};

export interface EnrichmentResult {
  readonly posts: UnifiedPostRecord[];
  readonly enrichedCount: number;
  readonly warnings: string[];
  readonly warningsByPostId?: Readonly<Record<string, readonly string[]>>;
}

export function resolveWarningsForPost(
  result: Pick<EnrichmentResult, 'warnings' | 'warningsByPostId'>,
  postId: string,
): readonly string[] {
  if (!result.warningsByPostId) {
    return result.warnings;
  }
  return result.warningsByPostId[postId] ?? [];
}

export async function runEnrichmentPipeline(input: {
  host: PluginHostSdk;
  posts: readonly UnifiedPostRecord[];
  options: ExportEnrichOptions;
  profileId?: string;
  ocrProfileId?: string;
  audioProfileId?: string;
  signal: AbortSignal;
  audioHook?: AudioTranscriptionHook;
  videoFrameHook?: (post: UnifiedPostRecord, signal: AbortSignal) => Promise<string | null>;
  onStageProgress?: (
    stage: string,
    posts: readonly UnifiedPostRecord[],
    warnings: readonly string[],
  ) => void;
}): Promise<EnrichmentResult> {
  const {
    host,
    options,
    profileId,
    ocrProfileId,
    audioProfileId,
    signal,
    audioHook,
    videoFrameHook,
    onStageProgress,
  } = input;
  const policy = resolveEnrichPolicyDefaults(options);
  const resolvedOcrProfileId = ocrProfileId ?? profileId;
  const resolvedAudioProfileId = audioProfileId ?? profileId;
  const warnings: string[] = [];
  const postWarningsMap = new Map<string, string[]>();
  const addPostWarning = (postId: string, msg: string): void => {
    warnings.push(msg);
    const list = postWarningsMap.get(postId) ?? [];
    list.push(msg);
    postWarningsMap.set(postId, list);
  };
  const working: UnifiedPostRecord[] = input.posts.map((p) => ({
    ...p,
    imageUrls: [...p.imageUrls],
  }));

  if (working.length === 0) {
    return { posts: [], enrichedCount: 0, warnings, warningsByPostId: {} };
  }

  const availableCaps = new Set(host.capabilities.list().map((c) => c.id));
  const shouldProbeCap = options.autoEnrich === true || availableCaps.size > 0;
  let anyStageRan = false;

  await runConcurrentEnrichmentTracks({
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
    videoFrameHook,
    warnings,
    addPostWarning,
    markStageRan: () => {
      anyStageRan = true;
    },
    patchPost: (postIdx, patch) => {
      const current = working[postIdx];
      if (!current) return;
      working[postIdx] = {
        ...current,
        ...patch,
      };
    },
    onStageProgress,
  });

  const warningsByPostId: Record<string, readonly string[]> = {};
  for (const [pid, list] of postWarningsMap.entries()) {
    warningsByPostId[pid] = list;
  }

  return {
    posts: working,
    enrichedCount: anyStageRan ? working.length : 0,
    warnings,
    warningsByPostId,
  };
}
