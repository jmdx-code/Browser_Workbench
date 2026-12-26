import { useEffect, useState, type ReactElement } from 'react';
import { formatTimeHm } from './library-api.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import {
  classifyQuickImportFailureDisplay,
  formatQuickImportJobStatusLabel,
  formatQuickImportMemberStatusLabel,
  formatSubsheetPlanKindLabel,
  getConfirmableQuickImportMembers,
  getEarliestConfirmablePreviewExpiryMs,
  isQuickImportMemberPreviewExpired,
  resolveQuickImportEffectiveNowMs,
  type LibraryImportPresetRecord,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportServerClockAnchor,
} from './library-group-import-api.js';
import { ImportScenePresetBar } from './library-update-modal.js';
import {
  isQuickImportJobCompatibleWithModal,
  type QuickImportSupersededConflict,
} from './use-library-groups-and-import.js';
import {
  IconAlert,
  IconCheckCircle,
  IconClose,
  IconRefresh,
  PlatformBadgeIcon,
} from './library-icons.js';
import type { AiStudioThinkingLevel } from './types.js';
import { useAiStudioModels } from './use-ai-studio-models.js';

function formatYmdInTz(epochMs: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(epochMs));
  } catch {
    const d = new Date(epochMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
}

function computePresetHistoryDateRange(
  recentDays: number,
  timeZone: string,
): { readonly dateFrom: string; readonly dateTo: string } {
  const now = Date.now();
  const daysBack = Math.max(1, Math.trunc(recentDays) || 180);
  return {
    dateFrom: formatYmdInTz(now - daysBack * 86_400_000, timeZone),
    dateTo: formatYmdInTz(now, timeZone),
  };
}

function QuickImportAiStudioControls(props: {
  readonly disabled: boolean;
  readonly modelId: string;
  readonly thinkingLevel: AiStudioThinkingLevel;
  readonly onChangeModelId: (value: string) => void;
  readonly onChangeThinkingLevel: (value: AiStudioThinkingLevel) => void;
}): ReactElement {
  const { models, defaultModelId, discovering, discoverModels } = useAiStudioModels();
  return (
    <div className="pl-ai-model-row">
      <select
        className="pl-select"
        data-testid="pl-qi-ai-model"
        disabled={props.disabled}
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
        data-testid="pl-qi-ai-model-refresh"
        disabled={props.disabled || discovering}
        title="从当前在线 AI Studio 页面刷新可用模型列表"
        onClick={() => void discoverModels()}
      >
        <IconRefresh spinning={discovering} />
        <span>{discovering ? '刷新中' : '刷新模型'}</span>
      </button>
      <select
        className="pl-select"
        data-testid="pl-qi-ai-thinking"
        disabled={props.disabled}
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

export interface LibraryQuickImportModalProps {
  readonly sandboxWritable: boolean;
  readonly directoryId?: string | null;
  readonly mode: QuickImportJobMode;
  readonly title: string;
  readonly groupId?: string;
  readonly groupMemberPageIds?: readonly string[];
  readonly targetPageIds?: readonly string[];
  readonly targetCountHint: number;
  readonly hiddenSelectedCount: number;
  readonly gapWarningSummary: string | null;
  readonly recentDays: number;
  readonly maxCount: number;
  readonly rangeMode?: 'recent_days' | 'history_range';
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly timeZone?: string;
  readonly minLikes?: number;
  readonly autoCreateUnlinked?: boolean;
  readonly translateWithAiOnly?: boolean;
  readonly enrichOcr?: boolean;
  readonly enrichAudio?: boolean;
  readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
  readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
  readonly autoTriggerBackfill?: boolean;
  readonly backfillFieldGroup?: BackfillFieldGroup;
  readonly minLikesForAudio?: number;
  readonly job: QuickImportJobRecord | null;
  readonly serverClockAnchor?: QuickImportServerClockAnchor | null;
  readonly nowMs?: number;
  readonly previewing: boolean;
  readonly confirming: boolean;
  readonly cancelling?: boolean;
  readonly supersededConflict?: QuickImportSupersededConflict | null;
  readonly error: string | null;
  readonly onChangeScope: (next: {
    readonly recentDays: number;
    readonly maxCount: number;
  }) => void;
  readonly onChangeHistoryOptions?: (patch: {
    readonly rangeMode?: 'recent_days' | 'history_range';
    readonly dateFrom?: string;
    readonly dateTo?: string;
    readonly minLikes?: number;
    readonly recentDays?: number;
    readonly maxCount?: number;
    readonly autoCreateUnlinked?: boolean;
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: AiStudioThinkingLevel;
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: BackfillFieldGroup;
    readonly minLikesForAudio?: number;
  }) => void;
  readonly onChangeAutoCreateUnlinked?: (enabled: boolean) => void;
  readonly onChangeTranslateWithAiOnly?: (enabled: boolean) => void;
  readonly onGeneratePlan: () => Promise<void>;
  readonly onRepreviewRemaining?: () => Promise<void>;
  readonly onExplicitRecheck?: () => Promise<void>;
  readonly onStopPreview: () => Promise<void>;
  readonly onConfirmImport: () => Promise<void>;
  readonly onOpenGroupResults: (job: QuickImportJobRecord) => void;
  readonly onOpenTasks: () => void;
  readonly onClose: () => void;
}

export function LibraryQuickImportModal({
  sandboxWritable,
  directoryId,
  mode,
  title,
  groupId,
  groupMemberPageIds,
  targetPageIds,
  targetCountHint,
  hiddenSelectedCount,
  gapWarningSummary,
  recentDays,
  maxCount,
  rangeMode = 'recent_days',
  dateFrom = '2026-06-25',
  dateTo = '2026-12-22',
  timeZone = 'Asia/Shanghai',
  minLikes = 0,
  autoCreateUnlinked = true,
  translateWithAiOnly = false,
  enrichOcr = false,
  enrichAudio = false,
  audioTranslationEngine = 'ai-studio',
  aiStudioModelId = '',
  aiStudioThinkingLevel = 'Low',
  skipVideoCoverOcrWhenAudioEnabled = true,
  autoTriggerBackfill = false,
  backfillFieldGroup = 'both',
  minLikesForAudio = 0,
  job,
  serverClockAnchor = null,
  nowMs,
  previewing,
  confirming,
  cancelling = false,
  supersededConflict = null,
  error,
  onChangeScope,
  onChangeHistoryOptions,
  onChangeAutoCreateUnlinked,
  onChangeTranslateWithAiOnly,
  onGeneratePlan,
  onRepreviewRemaining,
  onExplicitRecheck,
  onStopPreview,
  onConfirmImport,
  onOpenGroupResults,
  onOpenTasks,
  onClose,
}: LibraryQuickImportModalProps): ReactElement {
  const [daysInput, setDaysInput] = useState(recentDays);
  const [countInput, setCountInput] = useState(maxCount);
  const [autoCreateChecked, setAutoCreateChecked] = useState(autoCreateUnlinked);
  const [aiOnlyChecked, setAiOnlyChecked] = useState(translateWithAiOnly);
  const [audioEngineState, setAudioEngineState] = useState<'ai-studio' | 'notebooklm' | 'google'>(
    audioTranslationEngine,
  );
  const [modelIdState, setModelIdState] = useState(aiStudioModelId);
  const [thinkingState, setThinkingState] = useState<AiStudioThinkingLevel>(aiStudioThinkingLevel);
  const [skipVideoCoverOcrState, setSkipVideoCoverOcrState] = useState(
    skipVideoCoverOcrWhenAudioEnabled,
  );
  const [autoBackfillState, setAutoBackfillState] = useState(autoTriggerBackfill);
  const [backfillFieldGroupState, setBackfillFieldGroupState] =
    useState<BackfillFieldGroup>(backfillFieldGroup);
  const [minLikesForAudioState, setMinLikesForAudioState] = useState(minLikesForAudio);
  const [expiryTick, setExpiryTick] = useState(0);
  const [expandedConflictIds, setExpandedConflictIds] = useState<Readonly<Record<string, boolean>>>(
    {},
  );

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

  useEffect(() => {
    setDaysInput(recentDays);
    setCountInput(maxCount);
    setAutoCreateChecked(autoCreateUnlinked);
    setAiOnlyChecked(translateWithAiOnly);
    setAudioEngineState(audioTranslationEngine);
    setModelIdState(aiStudioModelId);
    setThinkingState(aiStudioThinkingLevel);
    setSkipVideoCoverOcrState(skipVideoCoverOcrWhenAudioEnabled);
    setAutoBackfillState(autoTriggerBackfill);
    setBackfillFieldGroupState(backfillFieldGroup);
    setMinLikesForAudioState(minLikesForAudio);
  }, [
    recentDays,
    maxCount,
    autoCreateUnlinked,
    translateWithAiOnly,
    audioTranslationEngine,
    aiStudioModelId,
    aiStudioThinkingLevel,
    skipVideoCoverOcrWhenAudioEnabled,
    autoTriggerBackfill,
    backfillFieldGroup,
    minLikesForAudio,
    title,
    mode,
    groupId,
  ]);

  const toggleConflictDetails = (memberId: string) => {
    setExpandedConflictIds((prev) => ({ ...prev, [memberId]: !prev[memberId] }));
  };

  const jobMatchesModal = isQuickImportJobCompatibleWithModal(
    {
      ...(directoryId !== undefined ? { directoryId } : {}),
      mode,
      ...(groupId ? { groupId } : {}),
      ...(groupMemberPageIds ? { groupMemberPageIds } : {}),
      ...(targetPageIds ? { pageIds: targetPageIds } : {}),
      recentDays,
      maxCount,
      rangeMode,
      dateFrom,
      dateTo,
      minLikes,
      translateWithAiOnly: aiOnlyChecked,
      enrichOcr,
      enrichAudio,
      audioTranslationEngine: audioEngineState,
      aiStudioModelId: modelIdState,
      aiStudioThinkingLevel: thinkingState,
      skipVideoCoverOcrWhenAudioEnabled: skipVideoCoverOcrState,
      autoTriggerBackfill: autoBackfillState,
      backfillFieldGroup: backfillFieldGroupState,
      minLikesForAudio: minLikesForAudioState,
    },
    job,
  );
  // `expiryTick` triggers synchronous recomputation when the one-shot expiry timer fires.
  const effectiveNowMs = resolveQuickImportEffectiveNowMs(
    serverClockAnchor,
    typeof nowMs === 'number' ? nowMs : expiryTick >= 0 ? undefined : undefined,
  );
  const confirmableMembers =
    job && jobMatchesModal ? getConfirmableQuickImportMembers(job, effectiveNowMs) : [];
  const earliestConfirmableExpiryMs =
    job && jobMatchesModal ? getEarliestConfirmablePreviewExpiryMs(job, effectiveNowMs) : null;
  const confirmablePlannedAppendTotal = confirmableMembers.reduce(
    (sum, m) => sum + m.plannedAppendCount,
    0,
  );
  const failedMembers = job ? job.members.filter((m) => m.status === 'failed') : [];
  const blockedMembers = job ? job.members.filter((m) => m.status === 'blocked') : [];
  const expiredMembers = job
    ? job.members.filter(
        (m) =>
          m.status === 'expired' ||
          (m.status === 'previewed' && isQuickImportMemberPreviewExpired(job, m, effectiveNowMs)),
      )
    : [];
  const stoppedMembers = job ? job.members.filter((m) => m.status === 'stopped') : [];
  const conflictMembers = job ? job.members.filter((m) => m.status === 'conflict') : [];
  const hasActiveSupersededConflict =
    supersededConflict !== null && job !== null && supersededConflict.staleJobId === job.id;
  const isRunningOrDone =
    job !== null &&
    (job.status === 'running' ||
      job.status === 'completed' ||
      job.status === 'partial' ||
      job.status === 'paused' ||
      job.status === 'pending_review');

  // Single one-shot timer armed at the earliest upcoming expiry timestamp (zero polling; cleared on close/unmount).
  useEffect(() => {
    if (
      typeof nowMs === 'number' ||
      previewing ||
      isRunningOrDone ||
      earliestConfirmableExpiryMs === null
    ) {
      return;
    }
    const remainingMs =
      earliestConfirmableExpiryMs - resolveQuickImportEffectiveNowMs(serverClockAnchor);
    const delayMs = Math.max(1, Math.min(2_147_483_000, remainingMs + 5));
    const timer = window.setTimeout(() => {
      setExpiryTick((n) => n + 1);
    }, delayMs);
    if (
      typeof timer === 'object' &&
      timer !== null &&
      'unref' in timer &&
      typeof (timer as { unref?: unknown }).unref === 'function'
    ) {
      (timer as { unref: () => void }).unref();
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    nowMs,
    previewing,
    isRunningOrDone,
    earliestConfirmableExpiryMs,
    serverClockAnchor,
    expiryTick,
  ]);

  const isPlanChangedError = Boolean(
    error &&
    (error.includes('PREVIEW_PLAN_CHANGED') ||
      error.includes('重新生成计划') ||
      error.includes('计划已变化')),
  );

  const canConfirm =
    sandboxWritable &&
    job !== null &&
    jobMatchesModal &&
    !hasActiveSupersededConflict &&
    !isPlanChangedError &&
    job.status === 'previewed' &&
    job.confirmedAtMs === null &&
    confirmableMembers.length > 0 &&
    !previewing &&
    !confirming &&
    !cancelling;

  const isPreviewFailedOnly =
    !previewing &&
    !isRunningOrDone &&
    job !== null &&
    job.confirmedAtMs === null &&
    confirmableMembers.length === 0;
  const singleFailedMember =
    isPreviewFailedOnly && job.members.length === 1 && failedMembers.length === 1
      ? failedMembers[0]
      : null;
  const singleFailureDisplay = singleFailedMember
    ? classifyQuickImportFailureDisplay(singleFailedMember)
    : null;
  const hasAttributionConflictMembers =
    job !== null &&
    job.members.some((m) =>
      (m.previewConflicts ?? []).some((c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT'),
    );
  const allMembersAttributionConflicted =
    isPreviewFailedOnly && conflictMembers.length > 0 && hasAttributionConflictMembers;
  const isSingleTargetScope = mode === 'single_page' || targetCountHint === 1;

  const modeHint =
    mode === 'group_unchecked'
      ? '常导组 · 仅查今日未查'
      : mode === 'group_all'
        ? '常导组 · 全部重新检查'
        : mode === 'single_page'
          ? '单页导入新贴'
          : '手动多选导新';

  return (
    <div
      className="pl-modal-backdrop"
      data-testid="pl-quick-import-modal"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="pl-modal pl-qi-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pl-modal-head">
          <div>
            <h3>{title}</h3>
            <div className="pl-subline" style={{ marginTop: 2 }}>
              <span>{modeHint}</span>
              <span>·</span>
              <span>
                {aiOnlyChecked
                  ? '仅追加新贴（跳过重复 · 仅 AI Studio 译中文，严禁回退 Google 翻译）'
                  : '仅追加新贴（跳过重复 · 关闭自动翻译/OCR/音频）'}
              </span>
            </div>
          </div>
          <button type="button" className="pl-btn pl-btn-ghost pl-btn-icon" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <div
          className="pl-modal-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {!sandboxWritable ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-qi-readonly-banner">
              <IconAlert />
              <span>
                <strong>仅浏览，尚未开放导入</strong> —
                当前为日用只读环境，服务端已拦截全部查新、真实计划与写表请求，不会采集或写入表格。
              </span>
            </div>
          ) : previewing ? (
            <div className="pl-banner" data-testid="pl-qi-policy-banner">
              <IconRefresh />
              <span>
                {isSingleTargetScope ? '正在检查该专页，尚未写入' : '正在检查所选专页，尚未写入'}
              </span>
            </div>
          ) : isPreviewFailedOnly ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-qi-policy-banner">
              <IconAlert />
              <span>
                {singleFailureDisplay
                  ? `${singleFailureDisplay.headline} · ${singleFailureDisplay.subtext}`
                  : allMembersAttributionConflicted
                    ? '全部候选均存在专页归属待核对冲突，禁止确认导入，未写入表格，不计为正常查空。'
                    : expiredMembers.length > 0 && confirmableMembers.length === 0
                      ? '当前计划已过期，没有写入表格，请重新生成计划后再确认。'
                      : '本次未能生成可确认计划，没有写入表格，可重新生成或关闭。'}
              </span>
            </div>
          ) : (
            <div className="pl-banner" data-testid="pl-qi-policy-banner">
              <IconCheckCircle />
              <span>
                {job?.confirmedAtMs
                  ? `已确认执行 · 状态：${formatQuickImportJobStatusLabel(job.status)}`
                  : `尚未写入 · 第一步仅生成各页真实写入计划（拟检查 ${job ? job.members.length : targetCountHint} 页${hiddenSelectedCount > 0 ? `，含 ${hiddenSelectedCount} 页当前筛选隐藏项` : ''}），确认前远端写入为 0`}
              </span>
            </div>
          )}

          {gapWarningSummary ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-qi-gap-warning">
              <IconAlert />
              <span>{gapWarningSummary}</span>
            </div>
          ) : null}

          {!isRunningOrDone ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <ImportScenePresetBar
                directoryId={directoryId}
                disabled={!sandboxWritable || previewing}
                testIdPrefix="pl-qi"
                currentConfig={{
                  recentDays: daysInput,
                  maxCount: countInput,
                  minLikes,
                  historyBackfillMode: rangeMode === 'history_range',
                  translateWithAiOnly: aiOnlyChecked,
                  autoTriggerBackfill: autoBackfillState,
                  minLikesForAudio: minLikesForAudioState,
                  fieldGroup: backfillFieldGroupState,
                  aiStudioModelId: modelIdState.trim(),
                  aiStudioThinkingLevel: thinkingState,
                  skipVideoCoverOcrWhenAudioEnabled: skipVideoCoverOcrState,
                  autoCreateUnlinked: autoCreateChecked,
                }}
                onApplyPreset={(preset: LibraryImportPresetRecord) => {
                  const c = preset.config;
                  const nextModelId = c.aiStudioModelId.trim() || modelIdState;
                  setDaysInput(c.recentDays);
                  setCountInput(c.maxCount);
                  setAutoCreateChecked(c.autoCreateUnlinked);
                  setAiOnlyChecked(c.translateWithAiOnly);
                  setSkipVideoCoverOcrState(c.skipVideoCoverOcrWhenAudioEnabled);
                  setAutoBackfillState(c.autoTriggerBackfill);
                  setBackfillFieldGroupState(c.fieldGroup);
                  setMinLikesForAudioState(c.minLikesForAudio);
                  if (c.aiStudioModelId.trim()) {
                    setModelIdState(c.aiStudioModelId.trim());
                  }
                  setThinkingState(c.aiStudioThinkingLevel);
                  const historyWindow = c.historyBackfillMode
                    ? computePresetHistoryDateRange(c.recentDays, timeZone)
                    : null;
                  onChangeHistoryOptions?.({
                    rangeMode: c.historyBackfillMode ? 'history_range' : 'recent_days',
                    ...(historyWindow
                      ? { dateFrom: historyWindow.dateFrom, dateTo: historyWindow.dateTo }
                      : {}),
                    recentDays: c.recentDays,
                    maxCount: c.maxCount,
                    minLikes: c.minLikes,
                    autoCreateUnlinked: c.autoCreateUnlinked,
                    translateWithAiOnly: c.translateWithAiOnly,
                    enrichOcr: false,
                    enrichAudio: false,
                    autoTriggerBackfill: c.autoTriggerBackfill,
                    backfillFieldGroup: c.fieldGroup,
                    minLikesForAudio: c.minLikesForAudio,
                    ...(nextModelId ? { aiStudioModelId: nextModelId } : {}),
                    aiStudioThinkingLevel: c.aiStudioThinkingLevel,
                    skipVideoCoverOcrWhenAudioEnabled: c.skipVideoCoverOcrWhenAudioEnabled,
                  });
                  if (!onChangeHistoryOptions) {
                    onChangeScope({ recentDays: c.recentDays, maxCount: c.maxCount });
                    onChangeAutoCreateUnlinked?.(c.autoCreateUnlinked);
                    onChangeTranslateWithAiOnly?.(c.translateWithAiOnly);
                  }
                }}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`pl-btn pl-btn-sm${rangeMode === 'recent_days' ? ' pl-btn-primary' : ''}`}
                  data-testid="pl-qi-range-mode-recent"
                  disabled={!sandboxWritable || previewing}
                  onClick={() => onChangeHistoryOptions?.({ rangeMode: 'recent_days' })}
                >
                  近 N 天查新
                </button>
                <button
                  type="button"
                  className={`pl-btn pl-btn-sm${rangeMode === 'history_range' ? ' pl-btn-primary' : ''}`}
                  data-testid="pl-qi-range-mode-history"
                  disabled={!sandboxWritable || previewing}
                  onClick={() =>
                    onChangeHistoryOptions?.({
                      rangeMode: 'history_range',
                      dateFrom: dateFrom || '2026-06-25',
                      dateTo: dateTo || '2026-12-22',
                      minLikes: minLikes > 0 ? minLikes : 2,
                    })
                  }
                >
                  本次补历史（固定日期窗）
                </button>
                {rangeMode === 'history_range' ? (
                  <span className="pl-muted-inline" data-testid="pl-qi-history-policy-meta">
                    时区 {timeZone}（含首尾业务日）· 仅追加新贴跳重 · 不计今日已查 ·
                    不改母表导出日期
                  </span>
                ) : null}
              </div>
              <div className="pl-qi-form-row">
                {rangeMode === 'history_range' ? (
                  <>
                    <label style={{ width: 140 }}>
                      <span className="pl-field-label">起始日期（含）</span>
                      <input
                        type="date"
                        className="pl-input"
                        data-testid="pl-qi-date-from"
                        disabled={!sandboxWritable || previewing}
                        value={dateFrom}
                        onChange={(e) => onChangeHistoryOptions?.({ dateFrom: e.target.value })}
                      />
                    </label>
                    <label style={{ width: 140 }}>
                      <span className="pl-field-label">截止日期（含）</span>
                      <input
                        type="date"
                        className="pl-input"
                        data-testid="pl-qi-date-to"
                        disabled={!sandboxWritable || previewing}
                        value={dateTo}
                        onChange={(e) => onChangeHistoryOptions?.({ dateTo: e.target.value })}
                      />
                    </label>
                    <label style={{ width: 110 }}>
                      <span className="pl-field-label">最低点赞</span>
                      <input
                        type="number"
                        className="pl-input"
                        data-testid="pl-qi-min-likes"
                        min={0}
                        max={100000000}
                        disabled={!sandboxWritable || previewing}
                        value={minLikes}
                        onChange={(e) =>
                          onChangeHistoryOptions?.({
                            minLikes: Math.max(0, Math.trunc(Number(e.target.value) || 0)),
                          })
                        }
                      />
                    </label>
                  </>
                ) : (
                  <label style={{ width: 120 }}>
                    <span className="pl-field-label">查新窗口（近 N 天）</span>
                    <input
                      type="number"
                      className="pl-input"
                      data-testid="pl-qi-days-input"
                      min={1}
                      max={3650}
                      disabled={!sandboxWritable || previewing || job?.status === 'previewed'}
                      value={daysInput}
                      onChange={(e) => {
                        const v = Math.max(1, Math.min(3650, Number(e.target.value) || 7));
                        setDaysInput(v);
                        onChangeScope({ recentDays: v, maxCount: countInput });
                      }}
                    />
                  </label>
                )}
                <label style={{ width: 130 }}>
                  <span className="pl-field-label">每页上限（条）</span>
                  <input
                    type="number"
                    className="pl-input"
                    data-testid="pl-qi-max-input"
                    min={1}
                    max={2000}
                    disabled={!sandboxWritable || previewing || job?.status === 'previewed'}
                    value={countInput}
                    onChange={(e) => {
                      const v = Math.max(1, Math.min(2000, Number(e.target.value) || 30));
                      setCountInput(v);
                      onChangeScope({ recentDays: daysInput, maxCount: v });
                    }}
                  />
                </label>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: 'var(--pl-text-soft)',
                    alignSelf: 'flex-end',
                    paddingBottom: 6,
                    cursor: sandboxWritable ? 'pointer' : 'not-allowed',
                  }}
                  data-testid="pl-qi-autocreate-toggle"
                >
                  <input
                    type="checkbox"
                    checked={autoCreateChecked}
                    disabled={!sandboxWritable || previewing || job?.status === 'previewed'}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoCreateChecked(next);
                      onChangeAutoCreateUnlinked?.(next);
                    }}
                  />
                  <span>未关联且有新贴时自动建表</span>
                </label>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: 'var(--pl-text-soft)',
                    alignSelf: 'flex-end',
                    paddingBottom: 6,
                    cursor: sandboxWritable ? 'pointer' : 'not-allowed',
                  }}
                  data-testid="pl-qi-aionly-toggle"
                >
                  <input
                    type="checkbox"
                    checked={aiOnlyChecked}
                    disabled={!sandboxWritable || previewing || job?.status === 'previewed'}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAiOnlyChecked(next);
                      onChangeTranslateWithAiOnly?.(next);
                    }}
                  />
                  <span>仅 AI 正文译中文（禁谷歌）</span>
                </label>
                {rangeMode === 'history_range' ? (
                  <>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: 'var(--pl-text-soft)',
                        alignSelf: 'flex-end',
                        paddingBottom: 6,
                      }}
                      data-testid="pl-qi-enrich-ocr-toggle"
                    >
                      <input
                        type="checkbox"
                        checked={enrichOcr}
                        disabled={!sandboxWritable || previewing}
                        onChange={(e) => onChangeHistoryOptions?.({ enrichOcr: e.target.checked })}
                      />
                      <span>图 OCR + AI 译</span>
                    </label>
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: 'var(--pl-text-soft)',
                        alignSelf: 'flex-end',
                        paddingBottom: 6,
                      }}
                      data-testid="pl-qi-enrich-audio-toggle"
                    >
                      <input
                        type="checkbox"
                        checked={enrichAudio}
                        disabled={!sandboxWritable || previewing}
                        onChange={(e) =>
                          onChangeHistoryOptions?.({ enrichAudio: e.target.checked })
                        }
                      />
                      <span>音频转写 + AI 译</span>
                    </label>
                    {enrichAudio ? (
                      <select
                        className="pl-select"
                        data-testid="pl-qi-audio-engine"
                        disabled={!sandboxWritable || previewing}
                        value={audioEngineState}
                        onChange={(e) => {
                          const next = e.target.value as 'ai-studio' | 'notebooklm' | 'google';
                          setAudioEngineState(next);
                          onChangeHistoryOptions?.({ audioTranslationEngine: next });
                        }}
                      >
                        <option value="ai-studio">音频译文：AI Studio</option>
                        <option value="notebooklm">音频译文：NotebookLM</option>
                        <option value="google">音频译文：Google 翻译</option>
                      </select>
                    ) : null}
                    {enrichOcr && enrichAudio ? (
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          color: 'var(--pl-text-soft)',
                          alignSelf: 'flex-end',
                          paddingBottom: 6,
                        }}
                        data-testid="pl-qi-skip-video-cover-ocr"
                      >
                        <input
                          type="checkbox"
                          checked={skipVideoCoverOcrState}
                          disabled={!sandboxWritable || previewing}
                          onChange={(e) => {
                            const next = e.target.checked;
                            setSkipVideoCoverOcrState(next);
                            onChangeHistoryOptions?.({ skipVideoCoverOcrWhenAudioEnabled: next });
                          }}
                        />
                        <span>音频转写时跳过视频封面 OCR</span>
                      </label>
                    ) : null}
                  </>
                ) : null}
                {aiOnlyChecked ||
                enrichOcr ||
                (enrichAudio && audioEngineState === 'ai-studio') ||
                autoBackfillState ? (
                  <QuickImportAiStudioControls
                    disabled={!sandboxWritable || previewing}
                    modelId={modelIdState}
                    thinkingLevel={thinkingState}
                    onChangeModelId={(next) => {
                      setModelIdState(next);
                      onChangeHistoryOptions?.({ aiStudioModelId: next || undefined });
                    }}
                    onChangeThinkingLevel={(next) => {
                      setThinkingState(next);
                      onChangeHistoryOptions?.({ aiStudioThinkingLevel: next });
                    }}
                  />
                ) : null}
                <div
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'flex-end',
                    justifyContent: 'flex-end',
                    gap: 8,
                  }}
                >
                  {previewing ? (
                    <button
                      type="button"
                      className="pl-btn"
                      data-testid="pl-qi-stop-preview-btn"
                      onClick={() => void onStopPreview()}
                    >
                      停止预览
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="pl-btn pl-btn-primary"
                      data-testid="pl-qi-generate-plan-btn"
                      disabled={!sandboxWritable || confirming}
                      onClick={() => void onGeneratePlan()}
                    >
                      <IconRefresh />
                      <span>{job ? '重新生成计划' : `生成真实计划（尚未写入）`}</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="pl-stage-ab-box" data-testid="pl-qi-stage-ab-box">
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    cursor: sandboxWritable ? 'pointer' : 'not-allowed',
                  }}
                >
                  <input
                    type="checkbox"
                    data-testid="pl-qi-auto-backfill-toggle"
                    checked={autoBackfillState}
                    disabled={!sandboxWritable || previewing}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoBackfillState(next);
                      onChangeHistoryOptions?.({ autoTriggerBackfill: next });
                    }}
                  />
                  <span>阶段 A 极速入库后自动后台补齐（阶段 B）</span>
                </label>
                {autoBackfillState ? (
                  <>
                    <select
                      className="pl-select"
                      data-testid="pl-qi-backfill-field-group"
                      disabled={!sandboxWritable || previewing}
                      value={backfillFieldGroupState}
                      onChange={(e) => {
                        const next = e.target.value as BackfillFieldGroup;
                        setBackfillFieldGroupState(next);
                        onChangeHistoryOptions?.({ backfillFieldGroup: next });
                      }}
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
                        data-testid="pl-qi-min-likes-audio"
                        min={0}
                        max={100000000}
                        disabled={!sandboxWritable || previewing}
                        value={minLikesForAudioState}
                        onChange={(e) => {
                          const next = Math.max(0, Math.trunc(Number(e.target.value) || 0));
                          setMinLikesForAudioState(next);
                          onChangeHistoryOptions?.({ minLikesForAudio: next });
                        }}
                      />
                    </label>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}

          {previewing ? (
            <div className="pl-qi-plan-box" data-testid="pl-qi-previewing-banner">
              <div className="pl-qi-plan-stats">
                <span>
                  {isSingleTargetScope ? '正在检查该专页，尚未写入' : '正在检查所选专页，尚未写入'}
                </span>
              </div>
              <div className="pl-muted-note">
                正在等待页面检查返回，尚未写入表格；可随时点击「停止预览」中止。
              </div>
            </div>
          ) : null}

          {!previewing && job ? (
            <div className="pl-qi-plan-box" data-testid="pl-qi-plan-summary">
              {singleFailureDisplay ? (
                <div className="pl-qi-plan-stats" data-testid="pl-qi-failure-summary">
                  <span className="pl-state-warn">
                    <strong>{singleFailureDisplay.headline}</strong>
                  </span>
                  <span className="pl-state-warn">失败 1 页</span>
                  <span className="pl-muted-inline">{singleFailureDisplay.subtext}</span>
                </div>
              ) : isRunningOrDone || job.confirmedAtMs ? (
                <div className="pl-qi-plan-stats">
                  <span>可执行 {job.summary.executableCount} 页</span>
                  {blockedMembers.length > 0 ? (
                    <span className="pl-state-warn">已阻断 {blockedMembers.length} 页</span>
                  ) : null}
                  <span>
                    预计新增 <strong>{job.summary.plannedAppendTotal}</strong> 条
                  </span>
                  {job.confirmedAtMs ? (
                    <span>
                      已回读确认新增 <strong>{job.summary.confirmedAppendTotal}</strong> 条
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="pl-qi-plan-stats">
                  {confirmableMembers.length > 0 ? (
                    <span>可确认 {confirmableMembers.length} 页</span>
                  ) : (
                    <span className="pl-state-warn">暂无可确认专页</span>
                  )}
                  {failedMembers.length > 0 ? (
                    <span className="pl-state-warn">失败 {failedMembers.length} 页</span>
                  ) : null}
                  {blockedMembers.length > 0 ? (
                    <span className="pl-state-warn">已阻断 {blockedMembers.length} 页</span>
                  ) : null}
                  {expiredMembers.length > 0 ? (
                    <span className="pl-state-warn">已过期 {expiredMembers.length} 页</span>
                  ) : null}
                  {stoppedMembers.length > 0 ? (
                    <span className="pl-state-warn">已停止 {stoppedMembers.length} 页</span>
                  ) : null}
                  {conflictMembers.length > 0 ? (
                    <span className="pl-state-warn">冲突 {conflictMembers.length} 页</span>
                  ) : null}
                  {confirmableMembers.length > 0 ? (
                    <span>
                      预计新增 <strong>{confirmablePlannedAppendTotal}</strong> 条
                    </span>
                  ) : null}
                  {confirmableMembers.length > 0 && earliestConfirmableExpiryMs ? (
                    <span className="pl-muted-inline">
                      最早到期 {formatTimeHm(earliestConfirmableExpiryMs)}
                    </span>
                  ) : null}
                </div>
              )}

              {job.waitingReason ? (
                <div className="pl-muted-note" data-testid="pl-qi-waiting-reason">
                  {job.waitingReason}
                </div>
              ) : null}

              <div className="pl-qi-member-list" data-testid="pl-qi-plan-members">
                {job.members.map((m) => {
                  const isLocallyExpired =
                    !isRunningOrDone &&
                    job.confirmedAtMs === null &&
                    m.status === 'previewed' &&
                    isQuickImportMemberPreviewExpired(job, m, effectiveNowMs);
                  const displayStatus = isLocallyExpired ? 'expired' : m.status;
                  const memberConflicts = m.previewConflicts ?? [];
                  const attributionConflicts = memberConflicts.filter(
                    (c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT',
                  );
                  const otherConflictCount = Math.max(
                    0,
                    m.conflictCount - attributionConflicts.length,
                  );
                  const isConflictExpanded = Boolean(expandedConflictIds[m.id]);
                  return (
                    <div
                      key={m.id}
                      className="pl-qi-member-row"
                      data-testid={`pl-qi-member-${m.pageId}`}
                    >
                      <PlatformBadgeIcon platform={m.platform} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="pl-qi-member-title">
                          <span>{m.pageName}</span>
                          {m.subsheetPlanKind ? (
                            <span
                              className={`pl-pill-mini${
                                m.subsheetPlanKind === 'blocked' ||
                                m.subsheetPlanKind === 'same_name_disambiguated'
                                  ? ' is-warn'
                                  : ''
                              }`}
                              data-testid={`pl-qi-plan-kind-${m.pageId}`}
                            >
                              {formatSubsheetPlanKindLabel(m.subsheetPlanKind)}
                            </span>
                          ) : null}
                          <span className="pl-pill-mini">
                            {formatQuickImportMemberStatusLabel(displayStatus)}
                          </span>
                          {m.truncated ? (
                            <span className="pl-pill-mini is-warn">达到上限 {job.maxCount} 条</span>
                          ) : null}
                          {attributionConflicts.length > 0 ? (
                            <span
                              className="pl-pill-mini is-warn"
                              data-testid={`pl-qi-attribution-badge-${m.pageId}`}
                            >
                              归属待核对 {attributionConflicts.length} 条
                            </span>
                          ) : null}
                        </div>
                        {displayStatus === 'blocked' ? (
                          <div className="pl-page-sub">
                            <span className="pl-state-warn">{m.blockReason}</span>
                          </div>
                        ) : displayStatus === 'expired' ? (
                          <div className="pl-page-sub">
                            <span className="pl-state-warn">
                              该页预览已过期，确认时将跳过，需重新预览
                            </span>
                          </div>
                        ) : displayStatus === 'failed' || displayStatus === 'stopped' ? null : (
                          <div className="pl-page-sub">
                            {attributionConflicts.length > 0 ? (
                              <span data-testid={`pl-qi-member-counts-${m.pageId}`}>
                                发现 {m.candidateCount} 条 · 可新增{' '}
                                <strong>{m.plannedAppendCount}</strong> 条 · 归属待核对{' '}
                                <strong>{attributionConflicts.length}</strong> 条
                                {m.duplicateCount > 0 ? ` · 重复 ${m.duplicateCount} 条` : ''}
                                {otherConflictCount > 0
                                  ? ` · 其他冲突 ${otherConflictCount} 条`
                                  : ''}
                                {job.confirmedAtMs
                                  ? ` · 确认新增 ${m.confirmedAppendCount} 条`
                                  : ''}
                              </span>
                            ) : (
                              <span data-testid={`pl-qi-member-counts-${m.pageId}`}>
                                候选 {m.candidateCount} · 重复 {m.duplicateCount} · 预计新增{' '}
                                <strong>{m.plannedAppendCount}</strong>
                                {m.conflictCount > 0 ? ` · 冲突 ${m.conflictCount}` : ''}
                                {job.confirmedAtMs ? ` · 确认新增 ${m.confirmedAppendCount}` : ''}
                                {m.plannedMasterAction ? ` · ${m.plannedMasterAction}` : ''}
                              </span>
                            )}
                          </div>
                        )}
                        {attributionConflicts.length > 0 && m.plannedAppendCount > 0 ? (
                          <div
                            className="pl-muted-note"
                            data-testid={`pl-qi-verified-only-note-${m.pageId}`}
                            style={{ marginTop: 2 }}
                          >
                            仅导入通过核对的项目（{m.plannedAppendCount}{' '}
                            条）；归属待核对项不会写入、补齐或计入母表。
                          </div>
                        ) : null}
                        {memberConflicts.length > 0 ? (
                          <div style={{ marginTop: 4 }}>
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              data-testid={`pl-qi-toggle-conflicts-${m.pageId}`}
                              onClick={() => toggleConflictDetails(m.id)}
                            >
                              {isConflictExpanded
                                ? `收起原因（${memberConflicts.length}）`
                                : `展开原因（${memberConflicts.length}）`}
                            </button>
                            {isConflictExpanded ? (
                              <div
                                data-testid={`pl-qi-conflict-details-${m.pageId}`}
                                style={{
                                  marginTop: 4,
                                  padding: '6px 8px',
                                  borderRadius: 6,
                                  border: '1px solid var(--pl-line)',
                                  background: 'var(--pl-surface-2, rgba(255,255,255,0.03))',
                                  fontSize: 11.5,
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                }}
                              >
                                {memberConflicts.map((c, idx) => (
                                  <div key={`${c.postId}-${idx}`} className="pl-state-warn">
                                    · {c.postId ? `贴文 ${c.postId}` : '未识别 ID'}：{c.message}
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {m.plannedSubSheetTitle &&
                        (m.subsheetPlanKind === 'create_new' ||
                          m.subsheetPlanKind === 'same_name_disambiguated') ? (
                          <div
                            className="pl-muted-note"
                            data-testid={`pl-qi-autocreate-plan-${m.pageId}`}
                            style={{ marginTop: 2 }}
                          >
                            计划新建「{m.plannedSubSheetTitle}」（页签 贴文库）
                            {m.plannedMasterBindCell
                              ? ` → 回填母表 ${m.plannedMasterBindCell}`
                              : ''}
                          </div>
                        ) : null}
                        {m.lastError ? (
                          <div className="pl-state-warn" style={{ fontSize: 11.5 }}>
                            {m.lastError}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {hasActiveSupersededConflict && supersededConflict ? (
            <div
              className="pl-banner pl-banner-warn"
              data-testid="pl-qi-superseded-conflict"
              style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <IconAlert />
                <span>
                  {supersededConflict.allCovered
                    ? `今天已全部查完（${supersededConflict.supersededPageNames.join('、') || '原计划各页'} 已在另一窗口查完）。本次尚未写入。`
                    : `${supersededConflict.supersededPageNames.join('、') || '部分专页'} 已在另一窗口查完。本次尚未写入。`}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!supersededConflict.allCovered && onRepreviewRemaining ? (
                  <button
                    type="button"
                    className="pl-btn pl-btn-primary pl-btn-sm"
                    data-testid="pl-qi-repreview-remaining-btn"
                    disabled={!sandboxWritable || previewing || confirming || cancelling}
                    onClick={() => void onRepreviewRemaining()}
                  >
                    重新预览剩余{' '}
                    {supersededConflict.remainingPageIds.length > 0
                      ? supersededConflict.remainingPageIds.length
                      : Math.max(
                          1,
                          confirmableMembers.length - supersededConflict.supersededPageIds.length,
                        )}{' '}
                    页
                  </button>
                ) : null}
                {supersededConflict.allCovered && onExplicitRecheck ? (
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-qi-explicit-recheck-btn"
                    disabled={!sandboxWritable || previewing || confirming || cancelling}
                    onClick={() => void onExplicitRecheck()}
                  >
                    {groupId && mode === 'group_unchecked' ? '主动全部重新检查' : '主动重新检查'}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-qi-error">
              <IconAlert /> {error}
            </div>
          ) : null}
        </div>

        <div className="pl-modal-foot" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="pl-btn"
              data-testid="pl-qi-cancel-btn"
              disabled={cancelling}
              onClick={onClose}
            >
              {cancelling ? '正在取消…' : isRunningOrDone ? '后台运行 / 关闭' : '取消'}
            </button>
            {error && !isRunningOrDone ? (
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-qi-error-open-tasks-btn"
                onClick={() => {
                  onOpenTasks();
                }}
              >
                打开任务中心
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {isRunningOrDone ? (
              <>
                <button
                  type="button"
                  className="pl-btn"
                  data-testid="pl-qi-open-tasks-btn"
                  onClick={() => {
                    onClose();
                    onOpenTasks();
                  }}
                >
                  打开任务中心
                </button>
                {job && (job.status === 'completed' || job.status === 'partial') ? (
                  <button
                    type="button"
                    className="pl-btn pl-btn-primary"
                    data-testid="pl-qi-open-results-btn"
                    onClick={() => {
                      onClose();
                      onOpenGroupResults(job);
                    }}
                  >
                    查看本次新增 {job.summary.confirmedAppendTotal} 条
                  </button>
                ) : null}
              </>
            ) : (
              <button
                type="button"
                className="pl-btn pl-btn-primary"
                data-testid="pl-qi-confirm-btn"
                disabled={!canConfirm}
                onClick={() => void onConfirmImport()}
              >
                {confirming
                  ? '正在提交确认…'
                  : previewing
                    ? '等待检查结果…'
                    : isPreviewFailedOnly
                      ? '暂无可确认专页'
                      : `一次确认并开始导入（预计新增 ${confirmablePlannedAppendTotal} 条）`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
