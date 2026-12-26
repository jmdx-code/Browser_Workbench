import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import {
  INITIAL_BKF_STATE,
  INITIAL_DIR_STATE,
  INITIAL_ENRICH,
  applyBkfInspect,
  applyBkfPreset,
  applyDirInspect,
  applyDirPreset,
  buildBackfillScenarioBindings,
  buildWorkflowConfig,
  clearCompletedJobsApi,
  copyExportTsvApi,
  downloadExportFileApi,
  inspectSheetApi,
  retryFailedJobApi,
  startBackfillApi,
  startDirectoryBatchApi,
  startQuickExportApi,
  writeSheetsManualApi,
  type DirectoryBatchState,
  type PostBackfillState,
} from './exporter-api.js';
import {
  ALL_COLUMN_OPTIONS,
  buildFieldEntriesFromPreset,
  type ExportPreset,
  type FieldOrderEntry,
  type PresetColumn,
} from './field-order-builder.js';
import { runWithServicePreflight, type PreflightModalLaunchContext } from './service-preflight.js';
import {
  DEFAULT_UI_ENRICH_CONFIG,
  PAGE_LIMIT,
  PLUGIN_ID,
  getClient,
  inferPlatformAndModeFromUrls,
  isRouteMissingError,
  type BannerState,
  type CrawlLimitMode,
  type DirectoryColumnMapping,
  type DuplicateRowPolicy,
  type EnrichConfig,
  type ExportMode,
  type LegacyStatePayload,
  type PlatformId,
  type PostsPagePayload,
  type RuntimePayload,
  type WorkflowMode,
  type WorkflowPreset,
} from './types.js';

const DRAFT_STORAGE_KEY = 'wb_post_exporter_draft_v1';

interface PersistedExporterDraft {
  readonly workflowMode?: WorkflowMode;
  readonly presetId?: string;
  readonly dir?: Partial<
    Pick<
      DirectoryBatchState,
      | 'sheetUrl'
      | 'targetKind'
      | 'defaultPlatform'
      | 'colMap'
      | 'limitMode'
      | 'recentDays'
      | 'maxCount'
      | 'onlyReels'
      | 'minLikes'
      | 'duplicatePolicy'
      | 'skipExportedToday'
      | 'startRow'
      | 'endRow'
      | 'subTemplateUrl'
      | 'subFolderUrl'
    >
  >;
  readonly bkf?: Partial<
    Pick<
      PostBackfillState,
      | 'sheetUrl'
      | 'postUrlHeader'
      | 'postIdHeader'
      | 'platformHeader'
      | 'defaultPlatform'
      | 'overwrite'
      | 'startRow'
      | 'endRow'
      | 'bindings'
    >
  >;
  readonly quick?: {
    readonly platform?: PlatformId;
    readonly mode?: ExportMode;
    readonly limitMode?: CrawlLimitMode;
    readonly recentDays?: number;
    readonly maxCount?: number;
    readonly onlyReels?: boolean;
    readonly minLikes?: number;
    readonly duplicatePolicy?: DuplicateRowPolicy;
    readonly sheetsUrl?: string;
  };
  readonly enrich?: Partial<
    Pick<
      EnrichConfig,
      | 'targetLang'
      | 'requireColabForAudio'
      | 'maxAudioDurationSec'
      | 'textTranslationEngine'
      | 'audioTranslationEngine'
      | 'disallowGoogleFallback'
      | 'disallowGoogleFallbackForAudio'
      | 'aiStudioModelId'
      | 'aiStudioThinkingLevel'
      | 'skipVideoCoverOcrWhenAudioEnabled'
    >
  >;
}

function loadExporterDraft(): PersistedExporterDraft | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as PersistedExporterDraft) : null;
  } catch {
    return null;
  }
}

export function useExporterState() {
  const initialDraft = useMemo(() => loadExporterDraft(), []);
  const [runtime, setRuntime] = useState<RuntimePayload | null>(null);
  const [serviceSnapshot, setServiceSnapshot] = useState<BrowserServiceMatrixSnapshot | null>(null);
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>(
    initialDraft?.workflowMode ?? 'directory-batch',
  );
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [postsPage, setPostsPage] = useState<PostsPagePayload>({
    posts: [],
    total: 0,
    offset: 0,
    limit: PAGE_LIMIT,
  });
  const [postsOffset, setPostsOffset] = useState<number>(0);
  const [busy, setBusy] = useState<boolean>(false);
  const [clearingCompleted, setClearingCompleted] = useState<boolean>(false);
  const [retryingJobId, setRetryingJobId] = useState<string>('');
  const [inspecting, setInspecting] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [preflightModal, setPreflightModal] = useState<PreflightModalLaunchContext | null>(null);

  const [selectedWfPresetId, setSelectedWfPresetId] = useState<string>('');
  const [showPresetSaveBox, setShowPresetSaveBox] = useState<boolean>(false);
  const [newWfPresetName, setNewWfPresetName] = useState<string>('');

  const [presetId, setPresetId] = useState<string>(initialDraft?.presetId || 'standard-17');
  const [fieldEntries, setFieldEntries] = useState<FieldOrderEntry[]>(() =>
    buildFieldEntriesFromPreset(ALL_COLUMN_OPTIONS.slice(0, 17)),
  );
  const activeColumns = useMemo<PresetColumn[]>(
    () =>
      fieldEntries
        .filter((entry) => entry.enabled)
        .map((entry) => ({ key: entry.key, header: entry.header })),
    [fieldEntries],
  );

  const [dirState, setDirState] = useState<DirectoryBatchState>(() =>
    initialDraft?.dir
      ? {
          ...INITIAL_DIR_STATE,
          ...initialDraft.dir,
          colMap: { ...INITIAL_DIR_STATE.colMap, ...(initialDraft.dir.colMap ?? {}) },
        }
      : INITIAL_DIR_STATE,
  );
  const [bkfState, setBkfState] = useState<PostBackfillState>(() =>
    initialDraft?.bkf
      ? {
          ...INITIAL_BKF_STATE,
          ...initialDraft.bkf,
          bindings:
            Array.isArray(initialDraft.bkf.bindings) && initialDraft.bkf.bindings.length > 0
              ? initialDraft.bkf.bindings
              : INITIAL_BKF_STATE.bindings,
        }
      : INITIAL_BKF_STATE,
  );

  const [quickPlatform, setQuickPlatform] = useState<PlatformId>(
    initialDraft?.quick?.platform ?? 'facebook',
  );
  const [quickMode, setQuickMode] = useState<ExportMode>(initialDraft?.quick?.mode ?? 'single');
  const [quickUrlsText, setQuickUrlsText] = useState<string>('');
  const [quickAutoDetected, setQuickAutoDetected] = useState<boolean>(false);
  const [quickLimitMode, setQuickLimitMode] = useState<CrawlLimitMode>(
    initialDraft?.quick?.limitMode ?? 'recent_days',
  );
  const [quickRecentDays, setQuickRecentDays] = useState<number>(
    initialDraft?.quick?.recentDays ?? 7,
  );
  const [quickMaxCount, setQuickMaxCount] = useState<number>(initialDraft?.quick?.maxCount ?? 30);
  const [quickOnlyReels, setQuickOnlyReels] = useState<boolean>(
    initialDraft?.quick?.onlyReels ?? false,
  );
  const [quickMinLikes, setQuickMinLikes] = useState<number>(initialDraft?.quick?.minLikes ?? 0);
  const [quickDuplicatePolicy, setQuickDuplicatePolicy] = useState<DuplicateRowPolicy>(
    initialDraft?.quick?.duplicatePolicy ?? 'update_metrics',
  );

  const [enrich, setEnrich] = useState<EnrichConfig>(() => {
    const saved = initialDraft?.enrich;
    if (!saved) return DEFAULT_UI_ENRICH_CONFIG;
    return {
      ...DEFAULT_UI_ENRICH_CONFIG,
      ...(typeof saved.targetLang === 'string' && saved.targetLang.trim()
        ? { targetLang: saved.targetLang.trim() }
        : {}),
      ...(typeof saved.requireColabForAudio === 'boolean'
        ? { requireColabForAudio: saved.requireColabForAudio }
        : {}),
      ...(typeof saved.maxAudioDurationSec === 'number' &&
      Number.isFinite(saved.maxAudioDurationSec)
        ? { maxAudioDurationSec: saved.maxAudioDurationSec }
        : {}),
      ...(saved.textTranslationEngine === 'google' || saved.textTranslationEngine === 'ai-studio'
        ? { textTranslationEngine: saved.textTranslationEngine }
        : {}),
      ...(saved.audioTranslationEngine === 'notebooklm' ||
      saved.audioTranslationEngine === 'google' ||
      saved.audioTranslationEngine === 'ai-studio'
        ? { audioTranslationEngine: saved.audioTranslationEngine }
        : {}),
      ...(typeof saved.disallowGoogleFallback === 'boolean'
        ? { disallowGoogleFallback: saved.disallowGoogleFallback }
        : saved.textTranslationEngine === 'google'
          ? { disallowGoogleFallback: false }
          : {}),
      ...(typeof saved.disallowGoogleFallbackForAudio === 'boolean'
        ? { disallowGoogleFallbackForAudio: saved.disallowGoogleFallbackForAudio }
        : {}),
      ...(typeof saved.aiStudioModelId === 'string' && saved.aiStudioModelId.trim()
        ? { aiStudioModelId: saved.aiStudioModelId.trim() }
        : {}),
      ...(saved.aiStudioThinkingLevel === 'Minimal' ||
      saved.aiStudioThinkingLevel === 'Low' ||
      saved.aiStudioThinkingLevel === 'Medium' ||
      saved.aiStudioThinkingLevel === 'High'
        ? { aiStudioThinkingLevel: saved.aiStudioThinkingLevel }
        : {}),
      ...(typeof saved.skipVideoCoverOcrWhenAudioEnabled === 'boolean'
        ? { skipVideoCoverOcrWhenAudioEnabled: saved.skipVideoCoverOcrWhenAudioEnabled }
        : {}),
    };
  });

  const [sheetsUrl, setSheetsUrl] = useState<string>(initialDraft?.quick?.sheetsUrl ?? '');

  useEffect(() => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      const payload: PersistedExporterDraft = {
        workflowMode,
        presetId,
        dir: {
          sheetUrl: dirState.sheetUrl,
          targetKind: dirState.targetKind,
          defaultPlatform: dirState.defaultPlatform,
          colMap: dirState.colMap,
          limitMode: dirState.limitMode,
          recentDays: dirState.recentDays,
          maxCount: dirState.maxCount,
          onlyReels: dirState.onlyReels,
          minLikes: dirState.minLikes,
          duplicatePolicy: dirState.duplicatePolicy,
          skipExportedToday: dirState.skipExportedToday,
          startRow: dirState.startRow,
          endRow: dirState.endRow,
          subTemplateUrl: dirState.subTemplateUrl,
          subFolderUrl: dirState.subFolderUrl,
        },
        bkf: {
          sheetUrl: bkfState.sheetUrl,
          postUrlHeader: bkfState.postUrlHeader,
          postIdHeader: bkfState.postIdHeader,
          platformHeader: bkfState.platformHeader,
          defaultPlatform: bkfState.defaultPlatform,
          overwrite: bkfState.overwrite,
          startRow: bkfState.startRow,
          endRow: bkfState.endRow,
          bindings: bkfState.bindings,
        },
        quick: {
          platform: quickPlatform,
          mode: quickMode,
          limitMode: quickLimitMode,
          recentDays: quickRecentDays,
          maxCount: quickMaxCount,
          onlyReels: quickOnlyReels,
          minLikes: quickMinLikes,
          duplicatePolicy: quickDuplicatePolicy,
          sheetsUrl,
        },
        enrich: {
          targetLang: enrich.targetLang,
          ...(typeof enrich.requireColabForAudio === 'boolean'
            ? { requireColabForAudio: enrich.requireColabForAudio }
            : {}),
          ...(typeof enrich.maxAudioDurationSec === 'number'
            ? { maxAudioDurationSec: enrich.maxAudioDurationSec }
            : {}),
          ...(enrich.textTranslationEngine
            ? { textTranslationEngine: enrich.textTranslationEngine }
            : {}),
          ...(enrich.audioTranslationEngine
            ? { audioTranslationEngine: enrich.audioTranslationEngine }
            : {}),
          ...(typeof enrich.disallowGoogleFallback === 'boolean'
            ? { disallowGoogleFallback: enrich.disallowGoogleFallback }
            : {}),
          ...(typeof enrich.disallowGoogleFallbackForAudio === 'boolean'
            ? { disallowGoogleFallbackForAudio: enrich.disallowGoogleFallbackForAudio }
            : {}),
          ...(enrich.aiStudioModelId ? { aiStudioModelId: enrich.aiStudioModelId } : {}),
          ...(enrich.aiStudioThinkingLevel
            ? { aiStudioThinkingLevel: enrich.aiStudioThinkingLevel }
            : {}),
          ...(typeof enrich.skipVideoCoverOcrWhenAudioEnabled === 'boolean'
            ? { skipVideoCoverOcrWhenAudioEnabled: enrich.skipVideoCoverOcrWhenAudioEnabled }
            : {}),
        },
      };
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota or sandbox restrictions
    }
  }, [
    workflowMode,
    presetId,
    dirState.sheetUrl,
    dirState.targetKind,
    dirState.defaultPlatform,
    dirState.colMap,
    dirState.limitMode,
    dirState.recentDays,
    dirState.maxCount,
    dirState.onlyReels,
    dirState.minLikes,
    dirState.duplicatePolicy,
    dirState.skipExportedToday,
    dirState.startRow,
    dirState.endRow,
    dirState.subTemplateUrl,
    dirState.subFolderUrl,
    bkfState.sheetUrl,
    bkfState.postUrlHeader,
    bkfState.postIdHeader,
    bkfState.platformHeader,
    bkfState.defaultPlatform,
    bkfState.overwrite,
    bkfState.startRow,
    bkfState.endRow,
    bkfState.bindings,
    quickPlatform,
    quickMode,
    quickLimitMode,
    quickRecentDays,
    quickMaxCount,
    quickOnlyReels,
    quickMinLikes,
    quickDuplicatePolicy,
    sheetsUrl,
    enrich.targetLang,
    enrich.requireColabForAudio,
    enrich.maxAudioDurationSec,
    enrich.textTranslationEngine,
    enrich.audioTranslationEngine,
    enrich.disallowGoogleFallback,
    enrich.disallowGoogleFallbackForAudio,
    enrich.aiStudioModelId,
    enrich.aiStudioThinkingLevel,
    enrich.skipVideoCoverOcrWhenAudioEnabled,
  ]);

  const lastInspectedDirRef = useRef<string>('');
  const lastInspectedBkfRef = useRef<string>('');
  const selectedJobIdRef = useRef<string>(selectedJobId);
  selectedJobIdRef.current = selectedJobId;
  const postsOffsetRef = useRef<number>(postsOffset);
  postsOffsetRef.current = postsOffset;
  const runtimeSeqRef = useRef<number>(0);
  const postsSeqRef = useRef<number>(0);

  const applyLegacyState = useCallback(
    (legacy: LegacyStatePayload, jobFilter?: string, offset = 0) => {
      setRuntime(legacy);
      setSelectedJobId((prev) => {
        if (jobFilter) return jobFilter;
        if (prev && legacy.jobs.some((j) => j.id === prev)) return prev;
        return legacy.jobs[0]?.id ?? '';
      });
      if (!jobFilter) {
        const total = legacy.posts.length;
        const clampedOffset =
          total > 0 && offset >= total ? Math.floor((total - 1) / PAGE_LIMIT) * PAGE_LIMIT : offset;
        setPostsOffset(clampedOffset);
        setPostsPage({
          posts: legacy.posts.slice(clampedOffset, clampedOffset + PAGE_LIMIT),
          total,
          offset: clampedOffset,
          limit: PAGE_LIMIT,
        });
      }
    },
    [],
  );

  const loadRuntimeOnly = useCallback(
    async (jobFilter?: string): Promise<{ usedLegacyFallback: boolean; resolvedJobId: string }> => {
      const client = getClient();
      if (!client) return { usedLegacyFallback: false, resolvedJobId: jobFilter ?? '' };
      const seq = ++runtimeSeqRef.current;
      const targetJob = jobFilter ?? selectedJobIdRef.current;
      const query = targetJob ? `/runtime?jobId=${encodeURIComponent(targetJob)}` : '/runtime';
      try {
        const payload = (await client.get(PLUGIN_ID, query)) as RuntimePayload;
        if (seq !== runtimeSeqRef.current) {
          return { usedLegacyFallback: false, resolvedJobId: targetJob };
        }
        setRuntime(payload);
        let resolved = targetJob;
        if (jobFilter) {
          resolved = jobFilter;
          setSelectedJobId(jobFilter);
        } else if (!targetJob || !payload.jobs.some((j) => j.id === targetJob)) {
          resolved = payload.selectedJobId ?? payload.jobs[0]?.id ?? '';
          setSelectedJobId(resolved);
        }
        return { usedLegacyFallback: false, resolvedJobId: resolved };
      } catch (err) {
        if (seq === runtimeSeqRef.current && isRouteMissingError(err)) {
          const legacy = (await client.get(PLUGIN_ID, '/state')) as LegacyStatePayload;
          if (seq === runtimeSeqRef.current) {
            applyLegacyState(legacy, jobFilter, postsOffsetRef.current);
          }
          const resolved =
            jobFilter ||
            (selectedJobIdRef.current && legacy.jobs.some((j) => j.id === selectedJobIdRef.current)
              ? selectedJobIdRef.current
              : (legacy.jobs[0]?.id ?? ''));
          return { usedLegacyFallback: true, resolvedJobId: resolved };
        }
        return { usedLegacyFallback: false, resolvedJobId: targetJob };
      }
    },
    [applyLegacyState],
  );

  const loadPostsPage = useCallback(async (jobId: string, targetOffset: number) => {
    const client = getClient();
    if (!client) return;
    const seq = ++postsSeqRef.current;
    const safeOffset = Math.max(0, targetOffset);
    const params = new URLSearchParams();
    params.set('offset', String(safeOffset));
    params.set('limit', String(PAGE_LIMIT));
    if (jobId) params.set('jobId', jobId);
    try {
      const page = (await client.get(PLUGIN_ID, `/posts?${params.toString()}`)) as PostsPagePayload;
      if (seq !== postsSeqRef.current) return;
      if (page.total > 0 && safeOffset >= page.total) {
        const lastOffset = Math.max(0, Math.floor((page.total - 1) / PAGE_LIMIT) * PAGE_LIMIT);
        if (lastOffset !== safeOffset) {
          setPostsOffset(lastOffset);
          params.set('offset', String(lastOffset));
          const clamped = (await client.get(
            PLUGIN_ID,
            `/posts?${params.toString()}`,
          )) as PostsPagePayload;
          if (seq === postsSeqRef.current) setPostsPage(clamped);
          return;
        }
      }
      setPostsPage(page);
    } catch (err) {
      if (seq !== postsSeqRef.current || !isRouteMissingError(err)) return;
      try {
        const q = jobId
          ? `/jobs/posts?jobId=${encodeURIComponent(jobId)}&limit=500`
          : '/jobs/posts?limit=500';
        const legacyPosts = (await client.get(PLUGIN_ID, q)) as {
          posts: PostsPagePayload['posts'];
          total?: number;
        };
        if (seq !== postsSeqRef.current) return;
        const total = legacyPosts.total ?? legacyPosts.posts.length;
        const clampedOffset =
          total > 0 && safeOffset >= total
            ? Math.floor((total - 1) / PAGE_LIMIT) * PAGE_LIMIT
            : safeOffset;
        if (clampedOffset !== safeOffset) setPostsOffset(clampedOffset);
        setPostsPage({
          posts: legacyPosts.posts.slice(clampedOffset, clampedOffset + PAGE_LIMIT),
          total,
          offset: clampedOffset,
          limit: PAGE_LIMIT,
        });
      } catch {
        // Quiet retry on next SSE or manual refresh
      }
    }
  }, []);

  const refreshAll = useCallback(
    async (jobFilter?: string, overrideOffset?: number) => {
      const targetOffset = overrideOffset ?? postsOffsetRef.current;
      const { usedLegacyFallback, resolvedJobId } = await loadRuntimeOnly(jobFilter);
      if (!usedLegacyFallback || jobFilter) {
        await loadPostsPage(resolvedJobId, targetOffset);
      }
    },
    [loadPostsPage, loadRuntimeOnly],
  );

  useEffect(() => {
    void refreshAll();
    const client = getClient();
    if (!client) return;
    const unsubEv = client.subscribeEvents(
      () => {
        void refreshAll();
      },
      { pluginId: PLUGIN_ID, topics: ['plugins', 'profiles'], debounceMs: 250 },
    );
    return () => {
      unsubEv();
    };
  }, [refreshAll]);

  const handleSelectJob = useCallback(
    (jobId: string) => {
      setSelectedJobId(jobId);
      setPostsOffset(0);
      void loadPostsPage(jobId, 0);
    },
    [loadPostsPage],
  );

  const handlePageChange = useCallback(
    (nextOffset: number) => {
      const safeOffset = Math.max(0, nextOffset);
      setPostsOffset(safeOffset);
      void loadPostsPage(selectedJobIdRef.current, safeOffset);
    },
    [loadPostsPage],
  );

  const handleInspectSheet = useCallback(
    async (
      target: 'directory' | 'backfill',
      overrideUrl?: string,
      _overrideTab?: string,
      silent?: boolean,
    ) => {
      const rawUrl = (
        overrideUrl ?? (target === 'directory' ? dirState.sheetUrl : bkfState.sheetUrl)
      ).trim();
      if (!rawUrl) {
        if (!silent) setBanner({ kind: 'warn', text: '请先粘贴 Google Sheet 链接或表格 ID' });
        return;
      }
      setInspecting(true);
      if (!silent) setBanner(null);
      try {
        const resp = await inspectSheetApi(rawUrl);
        if (target === 'directory') {
          lastInspectedDirRef.current = rawUrl;
          setDirState((prev) => applyDirInspect(prev, resp));
        } else {
          lastInspectedBkfRef.current = rawUrl;
          setBkfState((prev) => applyBkfInspect(prev, resp));
        }
        if (!silent) {
          setBanner({
            kind: 'ok',
            text: `已自动识别《${resp.spreadsheetTitle}》·「${resp.defaultTab.title}」(${resp.defaultTab.headers.length} 列，${resp.defaultTab.rowCount} 行)`,
          });
        }
      } catch (err) {
        if (!silent) {
          setBanner({ kind: 'err', text: err instanceof Error ? err.message : '解析表头失败' });
        }
      } finally {
        setInspecting(false);
      }
    },
    [dirState.sheetUrl, bkfState.sheetUrl],
  );

  useEffect(() => {
    const trimmed = dirState.sheetUrl.trim();
    if (
      !trimmed.includes('docs.google.com/spreadsheets/d/') ||
      trimmed === lastInspectedDirRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void handleInspectSheet('directory', trimmed, undefined, true);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [dirState.sheetUrl, handleInspectSheet]);

  useEffect(() => {
    const trimmed = bkfState.sheetUrl.trim();
    if (
      !trimmed.includes('docs.google.com/spreadsheets/d/') ||
      trimmed === lastInspectedBkfRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void handleInspectSheet('backfill', trimmed, undefined, true);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [bkfState.sheetUrl, handleInspectSheet]);

  const activeJob = useMemo(
    () => (runtime?.jobs ?? []).find((j) => j.id === selectedJobId) ?? null,
    [runtime?.jobs, selectedJobId],
  );

  const previewColumns = useMemo(() => {
    if (activeJob?.customColumns && activeJob.customColumns.length > 0) {
      return activeJob.customColumns;
    }
    return activeColumns;
  }, [activeJob, activeColumns]);

  const presetList = runtime?.presets ?? [];
  const workflowPresetsForMode = useMemo(
    () => (runtime?.workflowPresets ?? []).filter((p) => p.workflowMode === workflowMode),
    [runtime?.workflowPresets, workflowMode],
  );

  const handleSelectColumnPreset = (nextId: string) => {
    setPresetId(nextId);
    const found = presetList.find((p) => p.id === nextId);
    if (found && found.columns.length > 0) {
      setFieldEntries(buildFieldEntriesFromPreset(found.columns));
    }
  };

  const handleSaveColumnPreset = async (name: string, columns: readonly PresetColumn[]) => {
    const client = getClient();
    if (!client) return;
    const resp = (await client.post(PLUGIN_ID, '/presets', { name, columns })) as {
      preset?: ExportPreset;
    };
    if (resp.preset?.id) setPresetId(resp.preset.id);
    client.toast(`列模板「${name}」已保存`);
    await refreshAll();
  };

  const applyWorkflowPreset = (preset: WorkflowPreset) => {
    setSelectedWfPresetId(preset.id);
    const c = preset.config;
    if (c.presetId) handleSelectColumnPreset(c.presetId);
    if (c.customColumns && c.customColumns.length > 0) {
      setFieldEntries(buildFieldEntriesFromPreset(c.customColumns));
    }
    if (c.enrich) {
      const nextEnrich = c.enrich;
      setEnrich({
        autoEnrich: nextEnrich.autoEnrich ?? true,
        rehostImages: nextEnrich.rehostImages,
        translateText: nextEnrich.translateText,
        ocrImages: nextEnrich.ocrImages,
        translateOcr: nextEnrich.translateOcr,
        transcribeAudio: nextEnrich.transcribeAudio,
        targetLang: nextEnrich.targetLang || 'zh-CN',
        requireColabForAudio:
          nextEnrich.requireColabForAudio ?? INITIAL_ENRICH.requireColabForAudio ?? true,
        maxAudioDurationSec:
          nextEnrich.maxAudioDurationSec ?? INITIAL_ENRICH.maxAudioDurationSec ?? 900,
        textTranslationEngine:
          nextEnrich.textTranslationEngine ?? INITIAL_ENRICH.textTranslationEngine ?? 'google',
        audioTranslationEngine:
          nextEnrich.audioTranslationEngine ??
          INITIAL_ENRICH.audioTranslationEngine ??
          'notebooklm',
        ...(typeof nextEnrich.disallowGoogleFallback === 'boolean'
          ? { disallowGoogleFallback: nextEnrich.disallowGoogleFallback }
          : {}),
        ...(typeof nextEnrich.disallowGoogleFallbackForAudio === 'boolean'
          ? { disallowGoogleFallbackForAudio: nextEnrich.disallowGoogleFallbackForAudio }
          : {}),
        aiStudioModelId: nextEnrich.aiStudioModelId ?? INITIAL_ENRICH.aiStudioModelId,
        aiStudioThinkingLevel:
          nextEnrich.aiStudioThinkingLevel ?? INITIAL_ENRICH.aiStudioThinkingLevel ?? 'Low',
        skipVideoCoverOcrWhenAudioEnabled:
          nextEnrich.skipVideoCoverOcrWhenAudioEnabled ??
          INITIAL_ENRICH.skipVideoCoverOcrWhenAudioEnabled ??
          true,
      });
    }
    if (preset.workflowMode === 'directory-batch') {
      setDirState((prev) => applyDirPreset(prev, c));
    } else if (preset.workflowMode === 'post-backfill') {
      setBkfState((prev) => applyBkfPreset(prev, c));
    } else {
      if (c.defaultPlatform) setQuickPlatform(c.defaultPlatform);
      if (c.mode) setQuickMode(c.mode);
      if (c.limitMode) setQuickLimitMode(c.limitMode);
      if (c.recentDays !== undefined) setQuickRecentDays(c.recentDays);
      if (c.maxCount !== undefined) setQuickMaxCount(c.maxCount);
      if (c.onlyReels !== undefined) setQuickOnlyReels(c.onlyReels);
      if (c.minLikes !== undefined) setQuickMinLikes(c.minLikes);
      if (c.duplicatePolicy !== undefined) setQuickDuplicatePolicy(c.duplicatePolicy);
      if (c.spreadsheetUrlOrId !== undefined) setSheetsUrl(c.spreadsheetUrlOrId);
    }
    setBanner({ kind: 'ok', text: `已载入预设「${preset.name}」` });
  };

  const handleSaveWorkflowPreset = async (overwriteSelected?: boolean) => {
    const client = getClient();
    if (!client) return;
    const activePreset = workflowPresetsForMode.find((p) => p.id === selectedWfPresetId);
    const cleanName =
      overwriteSelected && activePreset ? activePreset.name : newWfPresetName.trim();
    if (!cleanName) {
      setBanner({ kind: 'warn', text: '请输入预设名称后再保存' });
      return;
    }
    try {
      const config = buildWorkflowConfig({
        workflowMode,
        dirState,
        bkfState,
        quickPlatform,
        quickMode,
        quickLimitMode,
        quickRecentDays,
        quickMaxCount,
        quickOnlyReels,
        quickMinLikes,
        quickDuplicatePolicy,
        sheetsUrl,
        presetId,
        activeColumns,
        enrich,
      });
      const resp = (await client.post(PLUGIN_ID, '/workflow-presets', {
        ...(overwriteSelected && activePreset ? { id: activePreset.id } : {}),
        name: cleanName,
        workflowMode,
        config,
      })) as { preset?: WorkflowPreset };
      if (resp.preset?.id) setSelectedWfPresetId(resp.preset.id);
      setNewWfPresetName('');
      setShowPresetSaveBox(false);
      client.toast(overwriteSelected ? `已更新预设「${cleanName}」` : `已保存预设「${cleanName}」`);
      await refreshAll();
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '保存预设失败' });
    }
  };

  const handleDeleteWorkflowPreset = async () => {
    const client = getClient();
    if (!client || !selectedWfPresetId) return;
    try {
      await client.post(PLUGIN_ID, '/workflow-presets/delete', { id: selectedWfPresetId });
      setSelectedWfPresetId('');
      client.toast('已删除工作流预设');
      await refreshAll();
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '删除预设失败' });
    }
  };

  const handleApplyBackfillScenario = (scenario: 'likes' | 'audio' | 'translate') => {
    const next = buildBackfillScenarioBindings(scenario, bkfState.headers);
    setBkfState((prev) => ({
      ...prev,
      overwrite: next.overwrite,
      bindings: next.bindings,
    }));
    setBanner({ kind: 'ok', text: next.message });
  };

  const executeStartDirectoryBatch = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      const resp = await startDirectoryBatchApi(dirState, enrich, presetId, activeColumns);
      if (resp.job?.id) {
        setPostsOffset(0);
        client.toast(`已启动目录批量队列：共 ${resp.job.totalTargets} 个目标`);
      }
      await refreshAll(resp.job?.id, 0);
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '启动目录表批量任务失败',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleStartDirectoryBatch = async () => {
    const client = getClient();
    if (!client) return;
    if (!dirState.sheetUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先粘贴母表（专页/小组列表）Google Sheet 链接' });
      return;
    }
    await runWithServicePreflight({
      entryKind: 'legacy-directory',
      platforms: [dirState.defaultPlatform],
      ocrEnabled: enrich.ocrImages,
      translateEnabled: enrich.translateText || enrich.translateOcr,
      textTranslationEngine: enrich.textTranslationEngine,
      audioEnabled: enrich.transcribeAudio,
      audioTranslateEnabled: enrich.transcribeAudio,
      audioTranslationEngine: enrich.audioTranslationEngine,
      ...(serviceSnapshot ? { serviceSnapshot } : {}),
      onOpenPreflight: (ctx) => setPreflightModal(ctx),
      onProceed: executeStartDirectoryBatch,
    });
  };

  const executeStartPostBackfill = async () => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      const resp = await startBackfillApi(bkfState, enrich);
      if (resp.job?.id) {
        setPostsOffset(0);
        const skippedMsg =
          resp.skippedPreFilledRows && resp.skippedPreFilledRows > 0
            ? `（预跳过 ${resp.skippedPreFilledRows} 行已有值）`
            : '';
        client.toast(`回填队列已启动：${resp.job.totalTargets} 条${skippedMsg}`);
      }
      await refreshAll(resp.job?.id, 0);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '启动精准回填失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleStartPostBackfill = async () => {
    const client = getClient();
    if (!client) return;
    if (!bkfState.sheetUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先粘贴贴文表 Google Sheet 链接' });
      return;
    }
    const cleanBindings = bkfState.bindings.filter((b) => b.fieldKey && b.targetHeader.trim());
    if (cleanBindings.length === 0) {
      setBanner({ kind: 'warn', text: '请至少配置 1 组「数据字段 -> 表格列」绑定' });
      return;
    }
    await runWithServicePreflight({
      entryKind: 'legacy-backfill',
      platforms: [bkfState.defaultPlatform],
      backfillFieldKeys: cleanBindings.map((b) => b.fieldKey),
      textTranslationEngine: enrich.textTranslationEngine,
      audioTranslationEngine: enrich.audioTranslationEngine,
      ...(serviceSnapshot ? { serviceSnapshot } : {}),
      onOpenPreflight: (ctx) => setPreflightModal(ctx),
      onProceed: executeStartPostBackfill,
    });
  };

  const executeStartQuickExport = async (urls: string[]) => {
    const client = getClient();
    if (!client) return;
    setBusy(true);
    setBanner(null);
    try {
      const resp = await startQuickExportApi({
        platform: quickPlatform,
        mode: quickMode,
        urls,
        limitMode: quickLimitMode,
        recentDays: quickRecentDays,
        maxCount: quickMaxCount,
        onlyReels: quickOnlyReels,
        minLikes: quickMinLikes,
        duplicatePolicy: quickDuplicatePolicy,
        enrich,
        presetId,
        activeColumns,
        sheetsUrl,
      });
      if (resp.job?.id) {
        setPostsOffset(0);
        client.toast('即时采集任务已启动');
      }
      await refreshAll(resp.job?.id, 0);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '启动采集任务失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleStartQuickExport = async () => {
    const client = getClient();
    if (!client) return;
    const urls = quickUrlsText
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length === 0) {
      setBanner({ kind: 'warn', text: '请先粘贴至少 1 条贴文 / 主页 / 小组链接' });
      return;
    }
    const inferredPlatforms = new Set<PlatformId>();
    for (const u of urls) {
      const inf = inferPlatformAndModeFromUrls(u);
      if (inf.platform) inferredPlatforms.add(inf.platform);
    }
    const platforms =
      inferredPlatforms.size > 0 ? ([...inferredPlatforms] as PlatformId[]) : [quickPlatform];
    await runWithServicePreflight({
      entryKind: 'legacy-quick',
      platforms,
      ocrEnabled: enrich.ocrImages,
      translateEnabled: enrich.translateText || enrich.translateOcr,
      textTranslationEngine: enrich.textTranslationEngine,
      audioEnabled: enrich.transcribeAudio,
      audioTranslateEnabled: enrich.transcribeAudio,
      audioTranslationEngine: enrich.audioTranslationEngine,
      ...(serviceSnapshot ? { serviceSnapshot } : {}),
      onOpenPreflight: (ctx) => setPreflightModal(ctx),
      onProceed: () => executeStartQuickExport(urls),
    });
  };

  const handleClearCompletedJobs = async () => {
    const client = getClient();
    if (!client) return;
    setClearingCompleted(true);
    setBanner(null);
    try {
      const res = await clearCompletedJobsApi();
      const deletedCount = res.deletedCount ?? 0;
      client.toast(
        deletedCount > 0
          ? `已一键清空 ${deletedCount} 条已完成/已停止任务（本地贴文库无损）`
          : '暂无已完成/已停止的历史任务可清理',
      );
      await refreshAll();
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '清空已完成任务失败',
      });
    } finally {
      setClearingCompleted(false);
    }
  };

  const closePreflightModal = () => setPreflightModal(null);

  const confirmPreflightModal = async () => {
    const ctx = preflightModal;
    setPreflightModal(null);
    if (ctx) {
      await ctx.onConfirm();
    }
  };

  const handleStopJob = async (jobId: string) => {
    const client = getClient();
    if (!client) return;
    await client.post(PLUGIN_ID, '/jobs/stop', { jobId });
    client.toast('已停止导出任务');
    await refreshAll(jobId);
  };

  const handleDeleteJob = async (jobId: string) => {
    const client = getClient();
    if (!client) return;
    await client.post(PLUGIN_ID, '/jobs/delete', { jobId });
    client.toast('已删除任务记录');
    await refreshAll();
  };

  const handleRetryFailedJob = async (jobId: string) => {
    const client = getClient();
    if (!client) return;
    setRetryingJobId(jobId);
    setBanner(null);
    try {
      const resp = await retryFailedJobApi(jobId);
      const count = resp.retriedCount ?? resp.job?.totalTargets ?? 0;
      client.toast(count > 0 ? `已启动失败行重试：${count} 条` : '已启动失败行重试');
      if (resp.job?.id) {
        setPostsOffset(0);
        await refreshAll(resp.job.id, 0);
      } else {
        await refreshAll(jobId);
      }
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '重试失败行失败',
      });
    } finally {
      setRetryingJobId('');
    }
  };

  const handleCopyTsv = async () => {
    const client = getClient();
    if (!client) return;
    try {
      await copyExportTsvApi(selectedJobId, presetId);
      client.toast(`已复制 ${postsPage.total || postsPage.posts.length} 条贴文 TSV`);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '复制 TSV 失败' });
    }
  };

  const handleDownload = async (format: 'csv' | 'json') => {
    const client = getClient();
    try {
      await downloadExportFileApi(selectedJobId, presetId, format);
      client?.toast(`已导出 ${format.toUpperCase()} 文件`);
    } catch (err) {
      setBanner({ kind: 'err', text: err instanceof Error ? err.message : '导出下载失败' });
    }
  };

  const handleManualWriteSheets = async () => {
    const client = getClient();
    if (!client) return;
    if (!sheetsUrl.trim()) {
      setBanner({ kind: 'warn', text: '请先粘贴 Google Sheet 链接（含 #gid= 可定位子表）' });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const msg = await writeSheetsManualApi({
        selectedJobId,
        presetId,
        sheetsUrl,
        duplicatePolicy:
          workflowMode === 'quick-export' ? quickDuplicatePolicy : dirState.duplicatePolicy,
      });
      client.toast(msg);
      setBanner({ kind: 'ok', text: msg });
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '写入 Google Sheets 失败',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleQuickUrlsChange = (nextText: string) => {
    setQuickUrlsText(nextText);
    const inferred = inferPlatformAndModeFromUrls(nextText);
    if (inferred.platform) {
      setQuickPlatform(inferred.platform);
      setQuickAutoDetected(true);
    }
    if (inferred.mode) setQuickMode(inferred.mode);
  };

  return {
    runtime,
    serviceSnapshot,
    setServiceSnapshot,
    workflowMode,
    setWorkflowMode,
    selectedJobId,
    postsPage,
    postsOffset,
    busy,
    clearingCompleted,
    retryingJobId,
    inspecting,
    banner,
    setBanner,
    preflightModal,
    closePreflightModal,
    confirmPreflightModal,
    selectedWfPresetId,
    setSelectedWfPresetId,
    showPresetSaveBox,
    setShowPresetSaveBox,
    newWfPresetName,
    setNewWfPresetName,
    presetId,
    fieldEntries,
    setFieldEntries,
    activeColumns,
    dirState,
    setDirState,
    bkfState,
    setBkfState,
    quickPlatform,
    setQuickPlatform,
    quickMode,
    setQuickMode,
    quickUrlsText,
    quickAutoDetected,
    setQuickAutoDetected,
    quickLimitMode,
    setQuickLimitMode,
    quickRecentDays,
    setQuickRecentDays,
    quickMaxCount,
    setQuickMaxCount,
    quickOnlyReels,
    setQuickOnlyReels,
    quickMinLikes,
    setQuickMinLikes,
    quickDuplicatePolicy,
    setQuickDuplicatePolicy,
    enrich,
    setEnrich,
    sheetsUrl,
    setSheetsUrl,
    activeJob,
    previewColumns,
    presetList,
    workflowPresetsForMode,
    refreshAll,
    handleSelectJob,
    handlePageChange,
    handleInspectSheet,
    handleSelectColumnPreset,
    handleSaveColumnPreset,
    applyWorkflowPreset,
    handleSaveWorkflowPreset,
    handleDeleteWorkflowPreset,
    handleApplyBackfillScenario,
    handleStartDirectoryBatch,
    handleStartPostBackfill,
    handleStartQuickExport,
    handleClearCompletedJobs,
    handleStopJob,
    handleDeleteJob,
    handleRetryFailedJob,
    handleCopyTsv,
    handleDownload,
    handleManualWriteSheets,
    handleQuickUrlsChange,
    updateDirColMap: (patch: Partial<DirectoryColumnMapping>) =>
      setDirState((prev) => ({ ...prev, colMap: { ...prev.colMap, ...patch } })),
  };
}
