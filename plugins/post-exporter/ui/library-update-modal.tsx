import { useEffect, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { platformDisplayName, type LibraryPageRecord } from './library-api.js';
import { runWithServicePreflight, type PreflightModalLaunchContext } from './service-preflight.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import {
  BUILTIN_IMPORT_PRESET_FALLBACKS,
  fetchLibraryImportPresetsApi,
  resetLibraryImportPresetsApi,
  saveLibraryImportPresetApi,
  type ImportPresetConfig,
  type LibraryImportPresetRecord,
} from './library-group-import-api.js';
import { IconAlert, IconCheckCircle, IconClose, IconRefresh } from './library-icons.js';
import {
  previewSinglePageUpdateApi,
  startSinglePageUpdateApi,
  type SinglePageUpdateOptionsInput,
  type SinglePageWritePreviewSummary,
  type Stage2ASandboxStatus,
  type WriteBatchRecord,
} from './library-write-api.js';
import { getClient, type AiStudioThinkingLevel } from './types.js';
import { DEFAULT_AI_STUDIO_MODELS, useAiStudioModels } from './use-ai-studio-models.js';

export interface ImportScenePresetBarProps {
  readonly directoryId: string | null | undefined;
  readonly disabled: boolean;
  readonly currentConfig: Partial<ImportPresetConfig>;
  readonly onApplyPreset: (preset: LibraryImportPresetRecord) => void;
  readonly testIdPrefix?: string;
  readonly deferFetchUntilInteract?: boolean;
}

export function ImportScenePresetBar({
  directoryId,
  disabled,
  currentConfig,
  onApplyPreset,
  testIdPrefix = 'pl-qi',
  deferFetchUntilInteract = false,
}: ImportScenePresetBarProps): ReactElement {
  const [presets, setPresets] = useState<readonly LibraryImportPresetRecord[]>(
    BUILTIN_IMPORT_PRESET_FALLBACKS,
  );
  const [loadedDirId, setLoadedDirId] = useState<string | null>(null);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [busy, setBusy] = useState(false);
  const [presetMsg, setPresetMsg] = useState<string | null>(null);

  const loadPresetsNow = (dir: string) => {
    if (!dir || !getClient() || loadedDirId === dir) return;
    setLoadedDirId(dir);
    void fetchLibraryImportPresetsApi(dir)
      .then((res) => {
        if (Array.isArray(res?.presets) && res.presets.length > 0) {
          setPresets(res.presets);
        }
      })
      .catch(() => {
        setPresets(BUILTIN_IMPORT_PRESET_FALLBACKS);
      });
  };

  useEffect(() => {
    const dir = directoryId?.trim();
    if (!dir || !getClient()) {
      setPresets(BUILTIN_IMPORT_PRESET_FALLBACKS);
      setLoadedDirId(null);
      return;
    }
    if (deferFetchUntilInteract) return;
    let cancelled = false;
    setLoadedDirId(dir);
    void fetchLibraryImportPresetsApi(dir)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.presets) && res.presets.length > 0) {
          setPresets(res.presets);
        }
      })
      .catch(() => {
        if (!cancelled) setPresets(BUILTIN_IMPORT_PRESET_FALLBACKS);
      });
    return () => {
      cancelled = true;
    };
  }, [directoryId, deferFetchUntilInteract]);

  const activePreset = presets.find((p) => p.id === activePresetId) ?? null;

  const handleSavePreset = async (asNew: boolean) => {
    const dir = directoryId?.trim();
    if (!dir) return;
    const targetName = asNew ? saveName.trim() : saveName.trim() || activePreset?.name || '';
    if (!targetName) {
      setPresetMsg('请填写预设名称');
      return;
    }
    setBusy(true);
    setPresetMsg(null);
    try {
      const canUpdateExisting = !asNew && activePreset && !activePreset.id.startsWith('builtin_');
      const res = await saveLibraryImportPresetApi({
        directoryId: dir,
        ...(canUpdateExisting ? { id: activePreset.id } : {}),
        name: targetName,
        config: currentConfig,
      });
      if (Array.isArray(res.presets) && res.presets.length > 0) {
        setPresets(res.presets);
      }
      if (res.preset?.id) {
        setActivePresetId(res.preset.id);
      }
      setSaveOpen(false);
      setSaveName('');
    } catch (err) {
      setPresetMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetPresets = async () => {
    const dir = directoryId?.trim();
    if (!dir) return;
    setBusy(true);
    setPresetMsg(null);
    try {
      const res = await resetLibraryImportPresetsApi({ directoryId: dir });
      if (Array.isArray(res.presets) && res.presets.length > 0) {
        setPresets(res.presets);
      }
    } catch (err) {
      setPresetMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="pl-preset-bar"
      data-testid={`${testIdPrefix}-preset-bar`}
      onMouseEnter={() => {
        if (deferFetchUntilInteract && directoryId) loadPresetsNow(directoryId.trim());
      }}
      onFocus={() => {
        if (deferFetchUntilInteract && directoryId) loadPresetsNow(directoryId.trim());
      }}
    >
      <div className="pl-preset-pills">
        <span style={{ fontSize: 11, color: 'var(--pl-muted)', flex: 'none' }}>场景预设</span>
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`pl-preset-pill ${activePresetId === p.id ? 'is-active' : ''}`}
            data-testid={`${testIdPrefix}-preset-pill-${p.presetKind || p.id}`}
            disabled={disabled || busy}
            onClick={() => {
              setActivePresetId(p.id);
              setPresetMsg(null);
              onApplyPreset(p);
            }}
          >
            {p.name}
          </button>
        ))}
      </div>
      {directoryId ? (
        <div className="pl-preset-actions-mini">
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-sm"
            data-testid={`${testIdPrefix}-preset-save-toggle`}
            disabled={disabled || busy}
            onClick={() => {
              setSaveOpen((v) => !v);
              setSaveName(activePreset?.name ?? '');
              setPresetMsg(null);
            }}
          >
            保存预设
          </button>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-sm"
            data-testid={`${testIdPrefix}-preset-reset-btn`}
            disabled={disabled || busy}
            onClick={() => void handleResetPresets()}
          >
            重置默认
          </button>
        </div>
      ) : null}
      {saveOpen ? (
        <div className="pl-preset-save-inline" data-testid={`${testIdPrefix}-preset-save-form`}>
          <input
            type="text"
            className="pl-input"
            style={{ flex: 1, minHeight: 28, fontSize: 11.5 }}
            data-testid={`${testIdPrefix}-preset-name-input`}
            placeholder="输入预设名称..."
            value={saveName}
            disabled={busy}
            onChange={(e) => setSaveName(e.target.value)}
          />
          {activePreset && !activePreset.id.startsWith('builtin_') ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid={`${testIdPrefix}-preset-update-btn`}
              disabled={busy}
              onClick={() => void handleSavePreset(false)}
            >
              更新当前
            </button>
          ) : null}
          <button
            type="button"
            className="pl-btn pl-btn-primary pl-btn-sm"
            data-testid={`${testIdPrefix}-preset-save-new-btn`}
            disabled={busy}
            onClick={() => void handleSavePreset(true)}
          >
            存为新预设
          </button>
        </div>
      ) : null}
      {presetMsg ? (
        <div style={{ width: '100%', fontSize: 11, color: 'var(--pl-amber)' }}>{presetMsg}</div>
      ) : null}
    </div>
  );
}

type ExtendedUpdateEnrichInput = NonNullable<SinglePageUpdateOptionsInput['enrich']> & {
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
};

type ExtendedSinglePageUpdateOptions = SinglePageUpdateOptionsInput & {
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
};

function UpdateAiStudioModelControls(props: {
  readonly modelId: string;
  readonly thinkingLevel: AiStudioThinkingLevel;
  readonly onChangeModelId: (value: string) => void;
  readonly onChangeThinkingLevel: (value: AiStudioThinkingLevel) => void;
}): ReactElement {
  const [liveFetcherActive, setLiveFetcherActive] = useState(false);
  if (!liveFetcherActive) {
    return (
      <div className="pl-ai-model-row" style={{ gridColumn: '1 / -1' }}>
        <select
          className="pl-select"
          style={{ flex: 1, minWidth: 150 }}
          data-testid="pl-update-ai-model"
          value={props.modelId}
          onFocus={() => setLiveFetcherActive(true)}
          onChange={(e) => {
            setLiveFetcherActive(true);
            props.onChangeModelId(e.target.value);
          }}
        >
          <option value="">
            AI 模型：默认 ({DEFAULT_AI_STUDIO_MODELS[0]?.id ?? 'gemini-3.8-flash'})
          </option>
          {DEFAULT_AI_STUDIO_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="pl-btn pl-btn-sm"
          data-testid="pl-update-ai-model-refresh"
          title="从当前在线 AI Studio 页面刷新可用模型列表"
          onClick={() => setLiveFetcherActive(true)}
        >
          <IconRefresh />
          <span>刷新模型</span>
        </button>
        <select
          className="pl-select"
          data-testid="pl-update-ai-thinking"
          value={props.thinkingLevel}
          onChange={(e) => props.onChangeThinkingLevel(e.target.value as AiStudioThinkingLevel)}
        >
          <option value="Minimal">Thinking：Minimal</option>
          <option value="Low">Thinking：Low</option>
          <option value="Medium">Thinking：Medium</option>
          <option value="High">Thinking：High</option>
        </select>
      </div>
    );
  }
  return <LiveUpdateAiStudioModelControls {...props} />;
}

function LiveUpdateAiStudioModelControls(props: {
  readonly modelId: string;
  readonly thinkingLevel: AiStudioThinkingLevel;
  readonly onChangeModelId: (value: string) => void;
  readonly onChangeThinkingLevel: (value: AiStudioThinkingLevel) => void;
}): ReactElement {
  const { models, defaultModelId, discovering, discoverModels } = useAiStudioModels();
  return (
    <div className="pl-ai-model-row" style={{ gridColumn: '1 / -1' }}>
      <select
        className="pl-select"
        style={{ flex: 1, minWidth: 150 }}
        data-testid="pl-update-ai-model"
        value={props.modelId}
        onChange={(e) => props.onChangeModelId(e.target.value)}
      >
        <option value="">AI 模型：默认 ({defaultModelId})</option>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="pl-btn pl-btn-sm"
        data-testid="pl-update-ai-model-refresh"
        disabled={discovering}
        title="从当前在线 AI Studio 页面刷新可用模型列表"
        onClick={() => void discoverModels()}
      >
        <IconRefresh spinning={discovering} />
        <span>{discovering ? '刷新中' : '刷新模型'}</span>
      </button>
      <select
        className="pl-select"
        data-testid="pl-update-ai-thinking"
        value={props.thinkingLevel}
        onChange={(e) => props.onChangeThinkingLevel(e.target.value as AiStudioThinkingLevel)}
      >
        <option value="Minimal">Thinking：Minimal</option>
        <option value="Low">Thinking：Low</option>
        <option value="Medium">Thinking：Medium</option>
        <option value="High">Thinking：High</option>
      </select>
    </div>
  );
}

export interface SinglePageUpdateModalProps {
  readonly page: LibraryPageRecord;
  readonly sandbox: Stage2ASandboxStatus;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onOpenPreflight?: (context: PreflightModalLaunchContext) => void;
  readonly onClose: () => void;
  readonly onStarted: (batch: WriteBatchRecord) => void;
}

function buildSinglePageUpdateOptions(params: {
  readonly recentDays: number | null;
  readonly maxCount: number;
  readonly minLikes: number;
  readonly onlyReels: boolean;
  readonly duplicatePolicy: 'update_metrics' | 'skip' | 'overwrite_all';
  readonly translateText: boolean;
  readonly ocrImages: boolean;
  readonly transcribeAudio: boolean;
  readonly textTranslationEngine: 'google' | 'ai-studio';
  readonly audioTranslationEngine: 'notebooklm' | 'google' | 'ai-studio';
  readonly aiStudioModelId: string;
  readonly aiStudioThinkingLevel: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled: boolean;
  readonly autoTriggerBackfill: boolean;
  readonly backfillFieldGroup: BackfillFieldGroup;
  readonly minLikesForAudio: number;
}): ExtendedSinglePageUpdateOptions {
  const usesAiStudio =
    params.autoTriggerBackfill ||
    (params.translateText && params.textTranslationEngine === 'ai-studio') ||
    (params.transcribeAudio && params.audioTranslationEngine === 'ai-studio');
  const extendedEnrich: ExtendedUpdateEnrichInput = {
    translateText: params.translateText,
    ocrImages: params.ocrImages,
    translateOcr: params.ocrImages && params.translateText,
    transcribeAudio: params.transcribeAudio,
    textTranslationEngine: params.textTranslationEngine,
    audioTranslationEngine: params.audioTranslationEngine,
    ...(params.transcribeAudio && params.audioTranslationEngine === 'ai-studio'
      ? { disallowGoogleFallbackForAudio: true }
      : {}),
    ...(usesAiStudio
      ? {
          ...(params.aiStudioModelId.trim()
            ? { aiStudioModelId: params.aiStudioModelId.trim() }
            : {}),
          aiStudioThinkingLevel: params.aiStudioThinkingLevel,
        }
      : {}),
    ...(params.ocrImages && params.transcribeAudio
      ? { skipVideoCoverOcrWhenAudioEnabled: params.skipVideoCoverOcrWhenAudioEnabled }
      : {}),
  };
  return {
    recentDays: params.recentDays,
    maxCount: params.maxCount,
    minLikes: params.minLikes,
    onlyReels: params.onlyReels,
    duplicatePolicy: params.duplicatePolicy,
    enrich: extendedEnrich,
    ...(params.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
    ...(params.autoTriggerBackfill ? { backfillFieldGroup: params.backfillFieldGroup } : {}),
    ...(params.autoTriggerBackfill && params.minLikesForAudio > 0
      ? { minLikesForAudio: params.minLikesForAudio }
      : {}),
  };
}

export function SinglePageUpdateModal({
  page,
  sandbox,
  serviceSnapshot = null,
  onOpenPreflight,
  onClose,
  onStarted,
}: SinglePageUpdateModalProps): ReactElement {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const [recentDays, setRecentDays] = useState<number | null>(7);
  const [maxCount, setMaxCount] = useState(50);
  const [minLikes, setMinLikes] = useState(0);
  const [onlyReels, setOnlyReels] = useState(false);
  const [duplicatePolicy, setDuplicatePolicy] = useState<
    'update_metrics' | 'skip' | 'overwrite_all'
  >('update_metrics');
  const [translateText, setTranslateText] = useState(true);
  const [ocrImages, setOcrImages] = useState(false);
  const [transcribeAudio, setTranscribeAudio] = useState(false);
  const [textTranslationEngine, setTextTranslationEngine] = useState<'google' | 'ai-studio'>(
    'ai-studio',
  );
  const [audioTranslationEngine, setAudioTranslationEngine] = useState<
    'notebooklm' | 'google' | 'ai-studio'
  >('notebooklm');
  const [aiStudioModelId, setAiStudioModelId] = useState('');
  const [aiStudioThinkingLevel, setAiStudioThinkingLevel] = useState<AiStudioThinkingLevel>('Low');
  const [skipVideoCoverOcrWhenAudioEnabled, setSkipVideoCoverOcrWhenAudioEnabled] = useState(true);
  const [autoTriggerBackfill, setAutoTriggerBackfill] = useState(false);
  const [backfillFieldGroup, setBackfillFieldGroup] = useState<BackfillFieldGroup>('all');
  const [minLikesForAudio, setMinLikesForAudio] = useState(0);

  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preparingPlan, setPreparingPlan] = useState(false);
  const [starting, setStarting] = useState(false);
  const [previewBatchId, setPreviewBatchId] = useState<string | null>(null);
  const [preview, setPreview] = useState<SinglePageWritePreviewSummary | null>(null);
  const [previewOptionsKey, setPreviewOptionsKey] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const pageTitle = page.pageName || page.pageNameZh || `第 ${page.sheetRowNumber} 行`;
  const usesAiStudio =
    autoTriggerBackfill ||
    (translateText && textTranslationEngine === 'ai-studio') ||
    (transcribeAudio && audioTranslationEngine === 'ai-studio');
  const currentOptions = buildSinglePageUpdateOptions({
    recentDays,
    maxCount,
    minLikes,
    onlyReels,
    duplicatePolicy,
    translateText,
    ocrImages,
    transcribeAudio,
    textTranslationEngine,
    audioTranslationEngine,
    aiStudioModelId,
    aiStudioThinkingLevel,
    skipVideoCoverOcrWhenAudioEnabled,
    autoTriggerBackfill,
    backfillFieldGroup,
    minLikesForAudio,
  });
  const currentOptionsKey = JSON.stringify(currentOptions);
  const previewInvalidatedByEdit = Boolean(preview && previewOptionsKey !== currentOptionsKey);
  const attributionConflictCount = preview
    ? preview.conflicts.filter((c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT').length
    : 0;
  const blockedAllAttributionConflict = Boolean(
    preview &&
    preview.hasCandidatePayload &&
    preview.newAppendCount === 0 &&
    preview.updateCellCount === 0 &&
    attributionConflictCount > 0,
  );

  const executePreview = async (preparePlan = false) => {
    if (preparePlan) {
      setPreparingPlan(true);
    } else {
      setLoadingPreview(true);
    }
    setError(null);
    const snapKey = JSON.stringify(currentOptions);
    try {
      const res = await previewSinglePageUpdateApi({
        pageId: page.id,
        options: currentOptions,
        ...(preparePlan ? { preparePlan: true } : {}),
      });
      setPreviewBatchId(res.batch.id);
      setPreview(res.preview);
      setPreviewOptionsKey(snapKey);
    } catch (err) {
      setPreview(null);
      setPreviewBatchId(null);
      setPreviewOptionsKey('');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPreview(false);
      setPreparingPlan(false);
    }
  };

  const runPreview = async (preparePlan = false) => {
    if (preparePlan && onOpenPreflight) {
      await runWithServicePreflight({
        entryKind: 'library-single-update',
        title: `单页更新前置检查 · ${pageTitle}`,
        subtitle: '确认所需平台与 AI 载体状态后生成写入计划',
        platforms: [page.platform],
        ocrEnabled: ocrImages,
        translateEnabled: translateText,
        textTranslationEngine,
        audioEnabled: transcribeAudio,
        audioTranslationEngine,
        serviceSnapshot,
        onOpenPreflight,
        onProceed: () => executePreview(true),
      });
      return;
    }
    await executePreview(preparePlan);
  };

  useEffect(() => {
    void runPreview(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  const handleConfirmStart = async () => {
    if (!preview || !previewBatchId || !preview.hasCandidatePayload || previewInvalidatedByEdit) {
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const res = await startSinglePageUpdateApi({
        pageId: page.id,
        previewBatchId,
        confirmSandboxTarget: true,
        options: currentOptions,
      });
      onStarted(res.batch);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-single-update-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal pl-modal-sm"
        role="dialog"
        aria-modal="true"
        aria-label="单专页更新预览"
      >
        <div className="pl-modal-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h2 className="pl-modal-title">更新单专页贴文</h2>
              <span className="pl-pill-sandbox" data-testid="pl-update-sandbox-badge">
                {sandbox.badgeLabel || '测试副本'}
              </span>
            </div>
            <div className="pl-modal-sub">
              {platformDisplayName(page.platform)} · {pageTitle} · 母表第 {page.sheetRowNumber} 行
            </div>
          </div>
          <button type="button" className="pl-btn pl-btn-icon" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body">
          <ImportScenePresetBar
            directoryId={page.directoryId}
            disabled={loadingPreview || preparingPlan || starting}
            testIdPrefix="pl-update"
            deferFetchUntilInteract={true}
            currentConfig={{
              recentDays: recentDays ?? 7,
              maxCount,
              minLikes,
              translateWithAiOnly: translateText && textTranslationEngine === 'ai-studio',
              autoTriggerBackfill,
              fieldGroup: backfillFieldGroup,
              minLikesForAudio,
              aiStudioModelId: aiStudioModelId.trim(),
              aiStudioThinkingLevel,
              skipVideoCoverOcrWhenAudioEnabled,
            }}
            onApplyPreset={(preset) => {
              const c = preset.config;
              const nextTextEngine =
                c.translationProvider === 'sim_google' ? 'google' : 'ai-studio';
              const nextModelId = c.aiStudioModelId.trim() || aiStudioModelId;
              setRecentDays(c.recentDays);
              setMaxCount(c.maxCount);
              setMinLikes(c.minLikes);
              setDuplicatePolicy('skip');
              setTranslateText(c.translateWithAiOnly);
              setTextTranslationEngine(nextTextEngine);
              setOcrImages(false);
              setTranscribeAudio(false);
              setAutoTriggerBackfill(c.autoTriggerBackfill);
              setBackfillFieldGroup(c.fieldGroup);
              setMinLikesForAudio(c.minLikesForAudio);
              if (c.aiStudioModelId.trim()) {
                setAiStudioModelId(c.aiStudioModelId.trim());
              }
              setAiStudioThinkingLevel(c.aiStudioThinkingLevel);
              setSkipVideoCoverOcrWhenAudioEnabled(c.skipVideoCoverOcrWhenAudioEnabled);
              if (preview && !preview.hasCandidatePayload) {
                setPreviewOptionsKey(
                  JSON.stringify(
                    buildSinglePageUpdateOptions({
                      recentDays: c.recentDays,
                      maxCount: c.maxCount,
                      minLikes: c.minLikes,
                      onlyReels,
                      duplicatePolicy: 'skip',
                      translateText: c.translateWithAiOnly,
                      ocrImages: false,
                      transcribeAudio: false,
                      textTranslationEngine: nextTextEngine,
                      audioTranslationEngine,
                      aiStudioModelId: nextModelId,
                      aiStudioThinkingLevel: c.aiStudioThinkingLevel,
                      skipVideoCoverOcrWhenAudioEnabled: c.skipVideoCoverOcrWhenAudioEnabled,
                      autoTriggerBackfill: c.autoTriggerBackfill,
                      backfillFieldGroup: c.fieldGroup,
                      minLikesForAudio: c.minLikesForAudio,
                    }),
                  ),
                );
              }
            }}
          />

          <div className="pl-kv-grid">
            <div className="pl-kv-row">
              <span className="pl-kv-label">目标子表</span>
              <span className="pl-kv-val">
                {preview?.target.subSheetTitle || page.subSheetTitle || '待校验'} (gid=
                {preview?.target.subSheetGid ?? page.subSheetGid ?? '缺失'})
              </span>
            </div>
            <div className="pl-kv-row">
              <span className="pl-kv-label">已匹配写入列</span>
              <span className="pl-kv-val">
                {preview ? `${preview.target.matchedColumns.length} 列` : '校验中…'}
              </span>
            </div>
            <div className="pl-kv-row">
              <span className="pl-kv-label">重复处理策略</span>
              <span className="pl-kv-val">
                {duplicatePolicy === 'update_metrics'
                  ? '仅刷互动（保留正文/译文）'
                  : duplicatePolicy === 'skip'
                    ? '跳过重复（仅追加新贴）'
                    : '覆盖全部有效字段'}
              </span>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 10,
              fontSize: 12,
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-muted)' }}>抓取时间范围</span>
              <select
                className="pl-select"
                value={recentDays === null ? 'all' : String(recentDays)}
                onChange={(e) => {
                  const v = e.target.value;
                  setRecentDays(v === 'all' ? null : Number(v));
                }}
              >
                {recentDays !== null && ![3, 7, 15, 30].includes(recentDays) ? (
                  <option value={String(recentDays)}>最近 {recentDays} 天</option>
                ) : null}
                <option value="3">近 3 天</option>
                <option value="7">近 7 天（推荐）</option>
                <option value="15">近 15 天</option>
                <option value="30">近 30 天</option>
                <option value="all">不限天数（按条数上限）</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-muted)' }}>单次最多读取条数</span>
              <input
                type="number"
                className="pl-input"
                min={1}
                max={2000}
                value={maxCount}
                onChange={(e) =>
                  setMaxCount(Math.max(1, Math.min(2000, Number(e.target.value) || 50)))
                }
              />
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-muted)' }}>重复策略</span>
              <select
                className="pl-select"
                value={duplicatePolicy}
                onChange={(e) =>
                  setDuplicatePolicy(e.target.value as 'update_metrics' | 'skip' | 'overwrite_all')
                }
              >
                <option value="update_metrics">仅刷互动（推荐）</option>
                <option value="skip">跳过重复（只追加新贴）</option>
                <option value="overwrite_all">覆盖全部（慎用）</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-muted)' }}>最低点赞门槛</span>
              <input
                type="number"
                className="pl-input"
                min={0}
                value={minLikes}
                onChange={(e) => setMinLikes(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={onlyReels}
              onChange={(e) => setOnlyReels(e.target.checked)}
            />
            <span>仅采集 Reels / 短视频（更改过滤条件不会误判全量完成）</span>
          </label>

          <div
            data-testid="pl-update-enrich-options"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 8,
              padding: '8px 10px',
              borderRadius: 8,
              border: '1px solid var(--pl-line)',
              background: 'var(--pl-surface-2, rgba(255,255,255,0.02))',
              fontSize: 12,
            }}
          >
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                data-testid="pl-enrich-translate-toggle"
                checked={translateText}
                onChange={(e) => setTranslateText(e.target.checked)}
              />
              <span>正文翻译</span>
            </label>
            <select
              className="pl-select"
              data-testid="pl-enrich-text-engine"
              disabled={!translateText}
              value={textTranslationEngine}
              onChange={(e) => setTextTranslationEngine(e.target.value as 'google' | 'ai-studio')}
            >
              <option value="google">Google 翻译</option>
              <option value="ai-studio">AI Studio</option>
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                data-testid="pl-enrich-ocr-toggle"
                checked={ocrImages}
                onChange={(e) => setOcrImages(e.target.checked)}
              />
              <span>图片 OCR</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                data-testid="pl-enrich-audio-toggle"
                checked={transcribeAudio}
                onChange={(e) => setTranscribeAudio(e.target.checked)}
              />
              <span>音频转录/译文</span>
            </label>
            {transcribeAudio ? (
              <select
                className="pl-select"
                data-testid="pl-enrich-audio-engine"
                style={{ gridColumn: '1 / -1' }}
                value={audioTranslationEngine}
                onChange={(e) =>
                  setAudioTranslationEngine(e.target.value as 'notebooklm' | 'google' | 'ai-studio')
                }
              >
                <option value="notebooklm">音频译文：NotebookLM</option>
                <option value="google">音频译文：Google 翻译</option>
                <option value="ai-studio">音频译文：AI Studio</option>
              </select>
            ) : null}
            {ocrImages && transcribeAudio ? (
              <label
                style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 6 }}
                data-testid="pl-update-skip-video-cover-ocr"
              >
                <input
                  type="checkbox"
                  checked={skipVideoCoverOcrWhenAudioEnabled}
                  onChange={(e) => setSkipVideoCoverOcrWhenAudioEnabled(e.target.checked)}
                />
                <span>音频转写时跳过视频封面 OCR</span>
              </label>
            ) : null}
            {usesAiStudio ? (
              <UpdateAiStudioModelControls
                modelId={aiStudioModelId}
                thinkingLevel={aiStudioThinkingLevel}
                onChangeModelId={setAiStudioModelId}
                onChangeThinkingLevel={setAiStudioThinkingLevel}
              />
            ) : null}
          </div>

          <div className="pl-stage-ab-box" data-testid="pl-update-stage-ab-box">
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                data-testid="pl-update-auto-backfill-toggle"
                checked={autoTriggerBackfill}
                onChange={(e) => setAutoTriggerBackfill(e.target.checked)}
              />
              <span>阶段 A 入库后自动后台补齐（阶段 B）</span>
            </label>
            {autoTriggerBackfill ? (
              <>
                <select
                  className="pl-select"
                  data-testid="pl-update-backfill-field-group"
                  value={backfillFieldGroup}
                  onChange={(e) => setBackfillFieldGroup(e.target.value as BackfillFieldGroup)}
                >
                  <option value="all">全量（正文+OCR+音频）</option>
                  <option value="both">正文+音频</option>
                  <option value="ocr">仅图片 OCR</option>
                  <option value="audio">仅音频</option>
                  <option value="zh">仅中文文案</option>
                </select>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ color: 'var(--pl-muted)' }}>音频最低赞</span>
                  <input
                    type="number"
                    className="pl-input"
                    style={{ width: 84, minHeight: 28 }}
                    data-testid="pl-update-min-likes-audio"
                    min={0}
                    max={100000000}
                    value={minLikesForAudio}
                    onChange={(e) =>
                      setMinLikesForAudio(Math.max(0, Math.trunc(Number(e.target.value) || 0)))
                    }
                  />
                </label>
              </>
            ) : null}
          </div>

          {loadingPreview || preparingPlan ? (
            <div className="pl-precheck-card">
              <span className="pl-state-ok">
                <IconRefresh spinning />{' '}
                {preparingPlan
                  ? '正在读取贴文并生成真实写入计划（不写表，完成后即释放浏览器）…'
                  : '正在核对测试副本目标表、gid 与列映射…'}
              </span>
            </div>
          ) : error ? (
            <div className="pl-amber-alert" data-testid="pl-update-preview-error">
              <IconAlert />
              <span>{error}</span>
            </div>
          ) : previewInvalidatedByEdit ? (
            <div className="pl-amber-alert" data-testid="pl-update-preview-stale">
              <IconAlert />
              <span>参数已修改，原预览已失效。请重新生成写入计划后再确认写入。</span>
            </div>
          ) : preview ? (
            <div className="pl-precheck-card" data-testid="pl-update-preview-summary">
              <div
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
              >
                <span className="pl-state-ok" style={{ fontWeight: 600 }}>
                  <IconCheckCircle />{' '}
                  {preview.hasCandidatePayload
                    ? '真实写入计划已就绪（浏览器已释放，等待确认）'
                    : '目标核对通过（仅写入已放行测试副本）'}
                </span>
                <button
                  type="button"
                  className="pl-btn pl-btn-ghost pl-btn-sm"
                  onClick={() => void runPreview(false)}
                >
                  重新核对
                </button>
              </div>
              <div style={{ color: 'var(--pl-text-2)' }}>
                {preview.hasCandidatePayload
                  ? attributionConflictCount > 0
                    ? `真实计划：发现 ${preview.incomingCount} 条 · 可新增 ${preview.newAppendCount} 条 · 归属待核对 ${attributionConflictCount} 条 · 更新 ${preview.updateRowCount} 行（${preview.updateCellCount} 格）· 跳过无变化 ${preview.skippedUnchangedCount}${preview.newAppendCount > 0 || preview.updateCellCount > 0 ? '（仅导入通过核对的项目）' : '（全部冲突，禁止确认，不计为正常查空）'}`
                    : `真实计划：预计新增 ${preview.newAppendCount} 条 · 更新 ${preview.updateRowCount} 行（${preview.updateCellCount} 格）· 跳过无变化 ${preview.skippedUnchangedCount} · 冲突 ${preview.conflictCount} · 超长隔离 ${preview.oversizeCount}`
                  : '目标核对已通过。请点击下方「读取并生成真实计划」先完成读取与补齐（不写表，完成后即释放浏览器），再确认本次写入计划。'}
              </div>
              {preview.hasCandidatePayload && preview.conflicts.length > 0 ? (
                <div
                  data-testid="pl-update-preview-conflicts"
                  style={{ fontSize: 11.5, color: 'var(--pl-amber)' }}
                >
                  冲突明细（将跳过不覆盖）：
                  {preview.conflicts.slice(0, 3).map((c, idx) => (
                    <div key={`${c.postId}-${idx}`}>
                      · {c.postId || `第 ${c.sheetRowNumber ?? '?'} 行`}：{c.message}
                    </div>
                  ))}
                  {preview.conflicts.length > 3 ? (
                    <div>· 另有 {preview.conflicts.length - 3} 项冲突</div>
                  ) : null}
                </div>
              ) : null}
              {preview.hasCandidatePayload && preview.oversizePreview.length > 0 ? (
                <div
                  data-testid="pl-update-preview-oversize"
                  style={{ fontSize: 11.5, color: 'var(--pl-amber)' }}
                >
                  超长隔离预览（先保存全文到本地，不截断直写）：
                  {preview.oversizePreview.slice(0, 3).map((o, idx) => (
                    <div key={`${o.postId}-${o.columnHeader}-${idx}`}>
                      · {o.postId} · {o.columnHeader}（{o.charLength.toLocaleString()} 字符）
                    </div>
                  ))}
                </div>
              ) : null}
              <div style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
                文本与贴文 ID 按字面值保存（保留大小写、前导零与 #），公式格默认保护不覆盖，超过
                49,500
                字符的字段先落盘本地全文再逐格隔离。确认后若源表发生变化将停下并要求重新预览。
              </div>
            </div>
          ) : null}
        </div>

        <div className="pl-modal-foot">
          <button type="button" className="pl-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={
              preview?.hasCandidatePayload && !previewInvalidatedByEdit
                ? 'pl-btn'
                : 'pl-btn pl-btn-primary'
            }
            data-testid="pl-prepare-plan-btn"
            disabled={loadingPreview || preparingPlan || starting}
            onClick={() => void runPreview(true)}
          >
            {preparingPlan
              ? '生成计划中…'
              : preview?.hasCandidatePayload && !previewInvalidatedByEdit
                ? '重新生成真实计划'
                : '读取并生成真实计划'}
          </button>
          <button
            type="button"
            className="pl-btn pl-btn-primary"
            data-testid="pl-confirm-start-update-btn"
            disabled={
              loadingPreview ||
              preparingPlan ||
              starting ||
              !preview ||
              !previewBatchId ||
              !preview.hasCandidatePayload ||
              previewInvalidatedByEdit ||
              blockedAllAttributionConflict
            }
            onClick={() => void handleConfirmStart()}
          >
            {starting ? '启动中…' : '确认执行这份写入计划'}
          </button>
        </div>
      </div>
    </div>
  );
}
