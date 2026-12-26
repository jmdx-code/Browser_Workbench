import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { runWithServicePreflight, type PreflightModalLaunchContext } from './service-preflight.js';
import {
  formatTimeHm,
  runLibraryRowPrecheck,
  type LibraryPageRecord,
  type RowIdentitySnapshot,
  type RowSpecPrecheckSummary,
} from './library-api.js';
import {
  DEFAULT_UI_BACKFILL_SERVICE_OPTIONS,
  formatBackfillFieldChip,
  previewTargetedBackfillApi,
  startTargetedBackfillApi,
  type BackfillAudioProvider,
  type BackfillFieldGroup,
  type BackfillOcrProvider,
  type BackfillPreviewSummary,
  type BackfillServiceOptions,
  type BackfillTranslationProvider,
} from './library-backfill-api.js';
import { IconAlert, IconCheckCircle, IconClose, IconRefresh } from './library-icons.js';
import { buildPrecheckRequestKey } from './library-query-guard.js';
import type { Stage2ASandboxStatus, WriteBatchRecord } from './library-write-api.js';
import type { AiStudioThinkingLevel } from './types.js';
import { useAiStudioModels } from './use-ai-studio-models.js';

export interface RowBackfillModalProps {
  readonly page: LibraryPageRecord;
  readonly initialMode: 'selected' | 'spec';
  readonly initialFieldGroup?: BackfillFieldGroup;
  readonly selectedPostRowIds: readonly string[];
  readonly sandbox?: Stage2ASandboxStatus | null;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onOpenPreflight?: (context: PreflightModalLaunchContext) => void;
  readonly onClose: () => void;
  readonly onSwitchToLegacy: () => void;
  readonly onStarted?: (batch: WriteBatchRecord) => void;
}

export function RowBackfillModal({
  page,
  initialMode,
  initialFieldGroup = 'both',
  selectedPostRowIds,
  sandbox,
  serviceSnapshot = null,
  onOpenPreflight,
  onClose,
  onSwitchToLegacy,
  onStarted,
}: RowBackfillModalProps): ReactElement {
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
  const sandboxWritable = Boolean(sandbox?.activeDirectoryWritable);
  const [mode, setMode] = useState<'selected' | 'spec'>(initialMode);
  const [rowSpec, setRowSpec] = useState('50-56');
  const [fieldGroup, setFieldGroup] = useState<BackfillFieldGroup>(initialFieldGroup);
  const [serviceOptions, setServiceOptions] = useState<BackfillServiceOptions>(
    DEFAULT_UI_BACKFILL_SERVICE_OPTIONS,
  );
  const { models, defaultModelId, discovering, discoverModels } = useAiStudioModels();

  // Local SQLite estimation state (0 remote Sheets calls while typing!)
  const [localLoading, setLocalLoading] = useState(false);
  const [localSummary, setLocalSummary] = useState<RowSpecPrecheckSummary | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [recheckNonce, setRecheckNonce] = useState(0);
  const lastRequestedKeyRef = useRef<string | null>(null);
  const reqSeqRef = useRef(0);
  const baselineSnapshotsRef = useRef<readonly RowIdentitySnapshot[]>([]);
  const selectedIdsRef = useRef<readonly string[]>(selectedPostRowIds);
  selectedIdsRef.current = selectedPostRowIds;

  // Explicit sparse live verification state (Stage 2B writable sandbox ONLY)
  const [liveChecking, setLiveChecking] = useState(false);
  const [livePreview, setLivePreview] = useState<BackfillPreviewSummary | null>(null);
  const [liveVerifiedKey, setLiveVerifiedKey] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const requestKey = useMemo(
    () =>
      buildPrecheckRequestKey({
        pageId: page.id,
        mode,
        selectedPostRowIds,
        rowSpec,
        fieldGroup,
      }),
    [page.id, mode, selectedPostRowIds, rowSpec, fieldGroup],
  );

  const minLikesForAudio = Math.max(0, Math.trunc(serviceOptions.minLikesForAudio ?? 0));
  const liveOptionsKey = useMemo(
    () =>
      `${requestKey}|${fieldGroup}|${serviceOptions.audioProvider}|${serviceOptions.translationProvider}|${serviceOptions.ocrProvider ?? 'prod_google_lens'}|${minLikesForAudio}|${serviceOptions.aiStudioModelId ?? ''}|${serviceOptions.aiStudioThinkingLevel ?? 'Low'}`,
    [
      requestKey,
      fieldGroup,
      serviceOptions.audioProvider,
      serviceOptions.translationProvider,
      serviceOptions.ocrProvider,
      minLikesForAudio,
      serviceOptions.aiStudioModelId,
      serviceOptions.aiStudioThinkingLevel,
    ],
  );

  // Changing target, field group, or service provider invalidates previous live verification!
  const livePreviewStale = livePreview !== null && liveVerifiedKey !== liveOptionsKey;
  const effectiveLivePreview = livePreviewStale ? null : livePreview;

  // Local-only estimation while typing (strictly local SQLite, 0 remote Sheets calls!)
  useEffect(() => {
    const fullKey = `${requestKey}#${recheckNonce}`;
    if (lastRequestedKeyRef.current === fullKey) return;
    let active = true;
    const timer = setTimeout(() => {
      lastRequestedKeyRef.current = fullKey;
      const seq = (reqSeqRef.current += 1);
      setLocalLoading(true);
      setLocalError(null);
      const expectedRowIdentities =
        mode === 'spec' && recheckNonce > 0 && baselineSnapshotsRef.current.length > 0
          ? baselineSnapshotsRef.current
          : undefined;
      void runLibraryRowPrecheck({
        pageId: page.id,
        mode,
        selectedPostRowIds: selectedIdsRef.current,
        rowSpec,
        fieldGroup,
        ...(expectedRowIdentities ? { expectedRowIdentities } : {}),
      })
        .then((res) => {
          if (active && seq === reqSeqRef.current) {
            setLocalSummary(res.summary);
            if (!res.summary.requiresReconfirmation) {
              baselineSnapshotsRef.current = res.summary.rowIdentitySnapshots;
            }
          }
        })
        .catch((err) => {
          if (active && seq === reqSeqRef.current) {
            setLocalError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (active && seq === reqSeqRef.current) {
            setLocalLoading(false);
          }
        });
    }, 160);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [requestKey, recheckNonce, page.id, mode, rowSpec, fieldGroup]);

  const executeLiveCheck = async () => {
    if (!sandboxWritable) return;
    setLiveChecking(true);
    setLiveError(null);
    const keyAtStart = liveOptionsKey;
    try {
      const normalizedServiceOptions: BackfillServiceOptions = {
        audioProvider: serviceOptions.audioProvider,
        translationProvider: serviceOptions.translationProvider,
        ocrProvider: serviceOptions.ocrProvider ?? 'prod_google_lens',
        ...(minLikesForAudio > 0 ? { minLikesForAudio } : {}),
        ...(serviceOptions.aiStudioModelId?.trim()
          ? { aiStudioModelId: serviceOptions.aiStudioModelId.trim() }
          : {}),
        ...(serviceOptions.aiStudioThinkingLevel
          ? { aiStudioThinkingLevel: serviceOptions.aiStudioThinkingLevel }
          : {}),
      };
      const res = await previewTargetedBackfillApi({
        pageId: page.id,
        mode,
        selectedPostRowIds,
        rowSpec,
        fieldGroup,
        ...(minLikesForAudio > 0 ? { minLikesForAudio } : {}),
        serviceOptions: normalizedServiceOptions,
      });
      setLivePreview(res.preview);
      setLiveVerifiedKey(keyAtStart);
    } catch (err) {
      setLivePreview(null);
      setLiveVerifiedKey(null);
      setLiveError(err instanceof Error ? err.message : String(err));
    } finally {
      setLiveChecking(false);
    }
  };

  const handleRunLiveCheck = async () => {
    if (!sandboxWritable) return;
    if (onOpenPreflight) {
      await runWithServicePreflight({
        entryKind: 'library-backfill-2b',
        title: `精准回填前置检查 · ${page.pageName || page.pageNameZh || '当前专页'}`,
        subtitle: '仅检查真实执行所需载体（sim_* 仿真通道跳过浏览器载体检测）',
        audioProvider: serviceOptions.audioProvider,
        translationProvider: serviceOptions.translationProvider,
        ocrProvider: serviceOptions.ocrProvider ?? 'prod_google_lens',
        audioActive: fieldGroup === 'audio' || fieldGroup === 'both' || fieldGroup === 'all',
        translationActive: fieldGroup === 'zh' || fieldGroup === 'both' || fieldGroup === 'all',
        ocrActive: fieldGroup === 'ocr' || fieldGroup === 'all',
        serviceSnapshot,
        onOpenPreflight,
        onProceed: executeLiveCheck,
      });
      return;
    }
    await executeLiveCheck();
  };

  const handleConfirmStart = async () => {
    if (!effectiveLivePreview || effectiveLivePreview.actionablePostCount === 0) return;
    setStarting(true);
    setLiveError(null);
    try {
      const res = await startTargetedBackfillApi({
        pageId: page.id,
        previewBatchId: effectiveLivePreview.batchId,
        confirmSandboxTarget: true,
        optionsFingerprint: effectiveLivePreview.optionsFingerprint,
      });
      if (onStarted) {
        onStarted(res.batch);
      } else {
        onClose();
      }
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const canStart =
    sandboxWritable &&
    effectiveLivePreview !== null &&
    effectiveLivePreview.actionablePostCount > 0 &&
    effectiveLivePreview.plannedCellCount > 0 &&
    !liveChecking &&
    !starting;

  const cacheTimeText = page.subLastSyncedAtMs ? formatTimeHm(page.subLastSyncedAtMs) : '未同步';

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-precheck-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal pl-modal-backfill"
        role="dialog"
        aria-modal="true"
        aria-label={sandboxWritable ? '更新贴文内容' : '更新贴文内容（只读预检）'}
      >
        <div className="pl-modal-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 className="pl-modal-title">
                {sandboxWritable ? '更新贴文内容' : '更新贴文内容（只读预检）'}
              </h2>
              {sandboxWritable ? (
                <span className="pl-pill-sandbox">
                  {sandbox?.badgeLabel || '测试副本'} · 仅补空白
                </span>
              ) : (
                <span className="pl-pill-readonly">阶段 1 · 只读库</span>
              )}
            </div>
            <div className="pl-modal-sub">
              {page.pageName || page.pageNameZh} · {page.subSheetTitle || '子表'} · 本地缓存{' '}
              {cacheTimeText}
            </div>
          </div>
          <button type="button" className="pl-btn pl-btn-icon" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body">
          {/* Scope toggle */}
          <div>
            <div style={{ fontSize: 12, color: 'var(--pl-muted)', marginBottom: 6 }}>更新范围</div>
            <div className="pl-seg">
              <button
                type="button"
                data-testid="pl-backfill-mode-selected"
                className={`pl-seg-btn ${mode === 'selected' ? 'is-active' : ''}`}
                onClick={() => setMode('selected')}
              >
                选中的 {selectedPostRowIds.length} 条
              </button>
              <button
                type="button"
                data-testid="pl-backfill-mode-spec"
                className={`pl-seg-btn ${mode === 'spec' ? 'is-active' : ''}`}
                onClick={() => setMode('spec')}
              >
                指定子表行号
              </button>
            </div>
          </div>

          {mode === 'spec' ? (
            <div>
              <input
                type="text"
                className="pl-input"
                data-testid="pl-precheck-spec-input"
                placeholder="例如：50-56, 61, 72"
                value={rowSpec}
                onChange={(e) => setRowSpec(e.target.value)}
              />
              <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', marginTop: 5 }}>
                按子表原表行号解释（如 50,56 或 50-56, 61,
                72），连续与离散重叠自动去重，与当前排序/筛选无关。
              </div>
            </div>
          ) : null}

          {/* Field group toggle */}
          <div>
            <div style={{ fontSize: 12, color: 'var(--pl-muted)', marginBottom: 6 }}>
              要补齐的字段（首版仅补空白，已有内容保留）
            </div>
            <div className="pl-seg">
              {(
                [
                  { id: 'audio', label: '音频转写与翻译' },
                  { id: 'zh', label: '中文文案' },
                  { id: 'ocr', label: '图片 OCR' },
                  { id: 'both', label: '正文+音频' },
                  { id: 'all', label: '全量补齐' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`pl-backfill-field-${opt.id}`}
                  className={`pl-seg-btn ${fieldGroup === opt.id ? 'is-active' : ''}`}
                  onClick={() => setFieldGroup(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 2B Prod & Sandbox service selector (Stage 2B writable sandbox only) */}
          {sandboxWritable ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="pl-backfill-grid-3">
                <label className="pl-backfill-service-field">
                  <span>音频转写服务</span>
                  <select
                    className="pl-select"
                    data-testid="pl-backfill-audio-provider"
                    value={serviceOptions.audioProvider}
                    onChange={(e) =>
                      setServiceOptions((prev) => ({
                        ...prev,
                        audioProvider: e.target.value as BackfillAudioProvider,
                      }))
                    }
                  >
                    <option value="prod_colab_notebooklm">Colab + NLM（生产）</option>
                    <option value="sim_notebooklm">模拟 NotebookLM 转写</option>
                    <option value="sim_colab_whisper">模拟 Colab Whisper 转写</option>
                  </select>
                </label>
                <label className="pl-backfill-service-field">
                  <span>OCR 识图服务</span>
                  <select
                    className="pl-select"
                    data-testid="pl-backfill-ocr-provider"
                    value={serviceOptions.ocrProvider ?? 'prod_google_lens'}
                    onChange={(e) =>
                      setServiceOptions((prev) => ({
                        ...prev,
                        ocrProvider: e.target.value as BackfillOcrProvider,
                      }))
                    }
                  >
                    <option value="prod_google_lens">Lens 0-CDP（生产）</option>
                    <option value="sim_lens">模拟 Lens OCR</option>
                  </select>
                </label>
                <label className="pl-backfill-service-field">
                  <span>中文翻译服务</span>
                  <select
                    className="pl-select"
                    data-testid="pl-backfill-trans-provider"
                    value={serviceOptions.translationProvider}
                    onChange={(e) =>
                      setServiceOptions((prev) => ({
                        ...prev,
                        translationProvider: e.target.value as BackfillTranslationProvider,
                      }))
                    }
                  >
                    <option value="prod_ai_studio">AI Studio（生产）</option>
                    <option value="sim_google">模拟 Google 翻译</option>
                    <option value="sim_ai_studio">模拟 AI Studio 翻译</option>
                  </select>
                </label>
              </div>

              <div className="pl-stage-ab-box">
                {fieldGroup === 'audio' || fieldGroup === 'both' || fieldGroup === 'all' ? (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ color: 'var(--pl-muted)' }}>音频最低赞（0=全部）</span>
                    <input
                      type="number"
                      className="pl-input"
                      style={{ width: 88, minHeight: 28 }}
                      data-testid="pl-backfill-min-likes-audio"
                      min={0}
                      max={100000000}
                      value={minLikesForAudio}
                      onChange={(e) => {
                        const v = Math.max(0, Math.trunc(Number(e.target.value) || 0));
                        setServiceOptions((prev) => ({ ...prev, minLikesForAudio: v }));
                      }}
                    />
                  </label>
                ) : null}
                {serviceOptions.translationProvider === 'prod_ai_studio' ||
                serviceOptions.translationProvider === 'sim_ai_studio' ? (
                  <div className="pl-ai-model-row" style={{ flex: 1 }}>
                    <select
                      className="pl-select"
                      style={{ flex: 1, minWidth: 140 }}
                      data-testid="pl-backfill-ai-model"
                      value={serviceOptions.aiStudioModelId ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setServiceOptions((prev) => ({ ...prev, aiStudioModelId: val }));
                      }}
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
                      data-testid="pl-backfill-ai-model-refresh"
                      disabled={discovering}
                      onClick={() => void discoverModels()}
                    >
                      <IconRefresh spinning={discovering} />
                      <span>{discovering ? '刷新中' : '刷新模型'}</span>
                    </button>
                    <select
                      className="pl-select"
                      data-testid="pl-backfill-ai-thinking"
                      value={serviceOptions.aiStudioThinkingLevel ?? 'Low'}
                      onChange={(e) =>
                        setServiceOptions((prev) => ({
                          ...prev,
                          aiStudioThinkingLevel: e.target.value as AiStudioThinkingLevel,
                        }))
                      }
                    >
                      <option value="Minimal">Thinking：Minimal</option>
                      <option value="Low">Thinking：Low</option>
                      <option value="Medium">Thinking：Medium</option>
                      <option value="High">Thinking：High</option>
                    </select>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Local cache estimate (0 remote reads!) */}
          {localError ? (
            <div className="pl-banner pl-banner-err">{localError}</div>
          ) : localSummary ? (
            <div className="pl-precheck-card" data-testid="pl-precheck-summary">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span style={{ fontWeight: 600 }}>
                  {localLoading
                    ? '本地缓存估算中...'
                    : `本地估算 · 匹配 ${localSummary.matchedCount} 条 · 可更新 ${localSummary.actionableRowNumbers.length} 条`}
                </span>
                <span
                  style={{ fontSize: 11, color: 'var(--pl-muted)' }}
                  data-testid="pl-precheck-cache-time"
                >
                  缓存时间 {cacheTimeText} · 0 次远端读表
                </span>
              </div>
              <div style={{ color: 'var(--pl-text-2)' }}>
                跳过 {localSummary.skippedCompleteRowNumbers.length} 条已完整
                {localSummary.skippedNotApplicableRowNumbers.length > 0
                  ? `、${localSummary.skippedNotApplicableRowNumbers.length} 条非视频不适用`
                  : ''}
                ；默认只填空白，不覆盖已有内容。
              </div>
              {localSummary.actionableRowNumbers.length > 0 ? (
                <div style={{ color: 'var(--pl-muted)' }}>
                  估算原表行号：{localSummary.actionableRowNumbers.slice(0, 20).join('、')}
                  {localSummary.actionableRowNumbers.length > 20 ? ' 等' : ''}
                </div>
              ) : null}
              {localSummary.duplicateConflictRowNumbers.length > 0 ? (
                <div className="pl-state-warn">
                  拦截重复 ID 冲突行：{localSummary.duplicateConflictRowNumbers.join('、')}
                </div>
              ) : null}
              {localSummary.unreliableIdentityRowNumbers.length > 0 ? (
                <div className="pl-state-warn">
                  无可靠贴文 ID 行：{localSummary.unreliableIdentityRowNumbers.join('、')}
                </div>
              ) : null}
              {localSummary.missingOrStaleSelectedIds.length > 0 ? (
                <div className="pl-state-warn">
                  已忽略失效旧选择项：{localSummary.missingOrStaleSelectedIds.length} 条
                </div>
              ) : null}
              {localSummary.unloadedRowNumbers.length > 0 ? (
                <div className="pl-state-warn">
                  缓存未命中行号：{localSummary.unloadedRowNumbers.slice(0, 15).join('、')}
                </div>
              ) : null}
              {localSummary.rejectedHeaderRowNumbers.length > 0 ||
              localSummary.invalidTokens.length > 0 ? (
                <div className="pl-state-warn">
                  已拒绝无效或表头输入：
                  {[
                    ...localSummary.rejectedHeaderRowNumbers.map((r) => `第${r}行(表头)`),
                    ...localSummary.invalidTokens,
                  ].join('、')}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Explicit live verification result (Stage 2B writable sandbox) */}
          {livePreviewStale ? (
            <div className="pl-amber-alert" data-testid="pl-backfill-stale-notice">
              <IconAlert />
              <span>目标范围、字段或模拟服务已变更，请重新点击「核对范围」后再确认执行。</span>
            </div>
          ) : null}

          {liveError ? (
            <div className="pl-banner pl-banner-err" data-testid="pl-backfill-live-error">
              {liveError}
            </div>
          ) : null}

          {effectiveLivePreview ? (
            <div className="pl-precheck-card" data-testid="pl-backfill-live-preview">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <span className="pl-state-ok" style={{ fontWeight: 600 }}>
                  <IconCheckCircle /> 实时核对完成（仅稀疏读表{' '}
                  {effectiveLivePreview.previewSheetsReadCount} 次 · 未启动音频/翻译服务）
                </span>
                <span style={{ fontSize: 11, color: 'var(--pl-muted)' }}>
                  {formatTimeHm(effectiveLivePreview.previewedAtMs)} 核对
                </span>
              </div>

              <div className="pl-backfill-counts-bar" data-testid="pl-backfill-counts">
                <span>选中 {effectiveLivePreview.selectedCount} 条</span>
                <span>可执行 {effectiveLivePreview.actionablePostCount} 条</span>
                <span>音频处理 {effectiveLivePreview.audioProcessCount} 条</span>
                {(effectiveLivePreview.ocrProcessCount ?? 0) > 0 ? (
                  <span>OCR 处理 {effectiveLivePreview.ocrProcessCount} 条</span>
                ) : null}
                {(effectiveLivePreview.skippedBelowMinLikesCount ?? 0) > 0 ? (
                  <span className="pl-state-warn" data-testid="pl-backfill-skipped-min-likes">
                    低于点赞阈值跳过音频 {effectiveLivePreview.skippedBelowMinLikesCount} 条
                  </span>
                ) : null}
                <span>拟写 {effectiveLivePreview.plannedCellCount} 格</span>
              </div>

              <div
                style={{ fontWeight: 600, color: 'var(--pl-text)' }}
                data-testid="pl-backfill-confirm-text"
              >
                {effectiveLivePreview.confirmationSummaryText}
              </div>

              {effectiveLivePreview.columnDriftReason ? (
                <div className="pl-state-warn">{effectiveLivePreview.columnDriftReason}</div>
              ) : null}

              {effectiveLivePreview.invalidTokens.length > 0 ? (
                <div className="pl-state-warn">
                  已忽略非法片段：{effectiveLivePreview.invalidTokens.join('、')}
                </div>
              ) : null}

              {effectiveLivePreview.rows.length > 0 ? (
                <div className="pl-backfill-row-list" data-testid="pl-backfill-preview-rows">
                  {effectiveLivePreview.rows.map((row, idx) => (
                    <div
                      key={`${row.rowNumber ?? 'x'}_${row.postId}_${idx}`}
                      className={`pl-backfill-row-item is-${row.status}`}
                    >
                      <div className="pl-backfill-row-top">
                        <span className="pl-backfill-row-num">
                          {row.rowNumber !== null ? `#${row.rowNumber}` : '#?'}
                        </span>
                        <span className="pl-backfill-row-id">{row.postId || '无 ID'}</span>
                        <span className="pl-backfill-row-copy">{row.shortCopy || '—'}</span>
                      </div>
                      <div className="pl-backfill-row-meta">
                        {row.plannedFields.length > 0 ? (
                          <div className="pl-backfill-chips">
                            {row.plannedFields.map((fk) => (
                              <span key={fk} className="pl-backfill-chip is-plan">
                                {formatBackfillFieldChip(fk)}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {row.skipReason ? (
                          <span
                            className={
                              row.status === 'actionable'
                                ? 'pl-backfill-note'
                                : row.status === 'skipped_complete' ||
                                    row.status === 'skipped_not_applicable'
                                  ? 'pl-backfill-note'
                                  : 'pl-state-warn'
                            }
                          >
                            {row.skipReason}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Safety guard banner (matches 03 指定行回填.png) */}
          <div className="pl-backfill-guard-banner">
            <IconCheckCircle />
            <span>
              {sandboxWritable
                ? '写入前核对贴文 ID、原文指纹、空白格与公式保护（不覆盖数字 0 与返回空字符串的公式）。冲突行转到待处理。'
                : '当前为阶段 1 只读库，仅提供本地缓存估算。如需在旧版中执行实际回填，请显式点击下方「切回旧版操作」。'}
            </span>
          </div>
        </div>

        <div className="pl-modal-foot">
          {sandboxWritable ? (
            <>
              <button type="button" className="pl-btn" onClick={onClose}>
                取消
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="pl-btn"
                  data-testid="pl-backfill-live-check-btn"
                  disabled={liveChecking || starting}
                  onClick={() => void handleRunLiveCheck()}
                >
                  <IconRefresh spinning={liveChecking} />
                  <span>
                    {liveChecking ? '核对中...' : effectiveLivePreview ? '重新核对' : '核对范围'}
                  </span>
                </button>
                <button
                  type="button"
                  className="pl-btn pl-btn-primary"
                  data-testid="pl-backfill-start-btn"
                  disabled={!canStart}
                  onClick={() => void handleConfirmStart()}
                >
                  {starting
                    ? '启动中...'
                    : effectiveLivePreview && effectiveLivePreview.actionablePostCount > 0
                      ? `确认回填 ${effectiveLivePreview.actionablePostCount} 条`
                      : '确认回填'}
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-precheck-recheck-btn"
                disabled={localLoading}
                onClick={() => setRecheckNonce((n) => n + 1)}
              >
                <IconRefresh spinning={localLoading} />
                <span>重新估算</span>
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="pl-btn" onClick={onSwitchToLegacy}>
                  切回旧版操作
                </button>
                <button type="button" className="pl-btn pl-btn-primary" onClick={onClose}>
                  关闭
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
