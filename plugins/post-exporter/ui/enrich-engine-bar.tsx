import React from 'react';
import {
  DEFAULT_AI_STUDIO_MODEL_ID,
  DEFAULT_AI_STUDIO_THINKING_LEVEL,
  DEFAULT_AUDIO_TRANSLATION_ENGINE,
  DEFAULT_TEXT_TRANSLATION_ENGINE,
  type AiStudioThinkingLevel,
  type AudioTranslationEngine,
  type EnrichConfig,
  type TextTranslationEngine,
} from './types.js';
import { useAiStudioModels } from './use-ai-studio-models.js';

export interface EnrichEngineBarProps {
  readonly testIdPrefix: 'pe-dir' | 'pe-quick' | 'pe-bkf';
  readonly enrich: EnrichConfig;
  readonly audioPipelineReady: boolean;
  readonly colabReadyCount: number;
  readonly notebookLmReadyCount: number;
  readonly aiStudioReadyCount: number;
  readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
}

const THINKING_LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: AiStudioThinkingLevel;
  readonly label: string;
}> = [
  { value: 'Low', label: 'Low (默认)' },
  { value: 'Minimal', label: 'Minimal' },
  { value: 'Medium', label: 'Medium' },
  { value: 'High', label: 'High' },
];

export const EnrichEngineBar: React.FC<EnrichEngineBarProps> = ({
  testIdPrefix,
  enrich,
  audioPipelineReady,
  colabReadyCount,
  notebookLmReadyCount,
  aiStudioReadyCount,
  onChangeEnrich,
}) => {
  const {
    models,
    defaultModelId,
    discovering,
    error: modelError,
    discoverModels,
  } = useAiStudioModels();

  const textEngine: TextTranslationEngine =
    enrich.textTranslationEngine === 'google' ? 'google' : DEFAULT_TEXT_TRANSLATION_ENGINE;
  const audioEngine: AudioTranslationEngine =
    enrich.audioTranslationEngine === 'google' || enrich.audioTranslationEngine === 'ai-studio'
      ? enrich.audioTranslationEngine
      : DEFAULT_AUDIO_TRANSLATION_ENGINE;
  const usesAiStudio = textEngine === 'ai-studio' || audioEngine === 'ai-studio';
  const selectedModelId =
    enrich.aiStudioModelId?.trim() || defaultModelId || DEFAULT_AI_STUDIO_MODEL_ID;
  const selectedThinkingLevel: AiStudioThinkingLevel =
    enrich.aiStudioThinkingLevel ?? DEFAULT_AI_STUDIO_THINKING_LEVEL;
  const skipVideoCoverOcr = enrich.skipVideoCoverOcrWhenAudioEnabled !== false;

  const modelOptions = models.some((m) => m.id === selectedModelId)
    ? models
    : [{ id: selectedModelId, label: selectedModelId, paid: false }, ...models];

  const handleDiscoverModels = async (): Promise<void> => {
    const res = await discoverModels();
    if (res.ok && res.models.length > 0 && !res.models.some((m) => m.id === selectedModelId)) {
      const nextId = res.currentModelId || res.models[0]?.id;
      if (nextId) {
        onChangeEnrich({ aiStudioModelId: nextId });
      }
    }
  };

  return (
    <div className="pe-engine-bar" data-testid={`${testIdPrefix}-engine-bar`}>
      <div className="pe-likes-inline" style={{ flexShrink: 0 }}>
        <span className="pe-label">正文翻译</span>
        <select
          data-testid={`${testIdPrefix}-text-engine`}
          className="wb-select pe-compact-input pe-engine-select"
          style={{ width: 'auto', minWidth: 132, flexShrink: 0 }}
          title="选择正文与 Lens OCR 的翻译引擎；默认 AI Studio 且严格禁用 Google 翻译回退"
          value={textEngine}
          onChange={(e) => {
            const nextEngine = e.target.value as TextTranslationEngine;
            onChangeEnrich({
              textTranslationEngine: nextEngine,
              disallowGoogleFallback: nextEngine === 'ai-studio',
            });
          }}
        >
          <option value="ai-studio">AI Studio（默认）</option>
          <option value="google">Google 翻译</option>
        </select>
      </div>

      <div className="pe-likes-inline" style={{ flexShrink: 0 }}>
        <span className="pe-label">音频翻译</span>
        <select
          data-testid={`${testIdPrefix}-audio-engine`}
          className="wb-select pe-compact-input pe-engine-select"
          style={{ width: 'auto', minWidth: 132, flexShrink: 0 }}
          title="选择视频音频转录后的翻译引擎；需在上方载体矩阵同时就绪 Colab + NotebookLM"
          value={audioEngine}
          onChange={(e) => {
            const nextAudio = e.target.value as AudioTranslationEngine;
            onChangeEnrich({
              audioTranslationEngine: nextAudio,
              disallowGoogleFallbackForAudio: nextAudio === 'ai-studio',
            });
          }}
        >
          <option value="notebooklm">NotebookLM</option>
          <option value="google">Google 翻译</option>
          <option value="ai-studio">AI Studio</option>
        </select>
      </div>

      <div className="pe-likes-inline" style={{ maxWidth: '100%', minWidth: 0, flexWrap: 'wrap' }}>
        <span className="pe-label">AI模型</span>
        <select
          data-testid={`${testIdPrefix}-aistudio-model`}
          className="wb-select pe-compact-input"
          style={{ width: 'auto', minWidth: 240, maxWidth: 320, flexShrink: 0 }}
          title="选择 AI Studio 翻译默认模型（默认 gemini-3.8-flash）"
          value={selectedModelId}
          onChange={(e) => onChangeEnrich({ aiStudioModelId: e.target.value })}
        >
          {modelOptions.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-testid={`${testIdPrefix}-aistudio-refresh-models`}
          className="wb-btn pe-btn-xs"
          disabled={discovering}
          onClick={() => void handleDiscoverModels()}
          title="从在线 AI Studio 页面同步最新可用免费模型列表"
        >
          {discovering ? '刷新中...' : '刷新模型列表'}
        </button>
      </div>

      <div className="pe-likes-inline" style={{ flexShrink: 0 }}>
        <span className="pe-label">思考</span>
        <select
          data-testid={`${testIdPrefix}-aistudio-thinking`}
          className="wb-select pe-compact-input"
          style={{ width: 'auto', minWidth: 114, flexShrink: 0 }}
          title="选择 AI Studio Thinking Level（默认 Low；若当前模型不支持所选档位将自动自适应降级）"
          value={selectedThinkingLevel}
          onChange={(e) =>
            onChangeEnrich({ aiStudioThinkingLevel: e.target.value as AiStudioThinkingLevel })
          }
        >
          {THINKING_LEVEL_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      <label
        className="pe-check"
        title="开启视频音频转录时跳过视频封面图 Lens OCR，仅保留图片贴文 Lens OCR，大幅减少无字封面耗时"
      >
        <input
          type="checkbox"
          data-testid={`${testIdPrefix}-skip-video-cover-ocr`}
          checked={skipVideoCoverOcr}
          onChange={(e) => onChangeEnrich({ skipVideoCoverOcrWhenAudioEnabled: e.target.checked })}
        />
        <span>跳过视频封面 Lens OCR</span>
      </label>

      {!audioPipelineReady ? (
        <span
          className="pe-audio-cue is-muted"
          data-testid={`${testIdPrefix}-audio-cue`}
          title={`当前 Colab 就绪 ${colabReadyCount} · NotebookLM 就绪 ${notebookLmReadyCount}。未同时开启并就绪 Colab + NotebookLM 时，音频转录与翻译默认留空（不触发本地 yt-dlp）。`}
        >
          未开 Colab+NLM 时音频默认留空
        </span>
      ) : (
        <span
          className="pe-audio-cue is-ready pe-mono"
          data-testid={`${testIdPrefix}-audio-cue`}
          title={`Colab (${colabReadyCount}) + NotebookLM (${notebookLmReadyCount}) 已同时就绪，视频音频将自动转录并翻译`}
        >
          Colab+NLM 就绪 ({colabReadyCount}+{notebookLmReadyCount})
        </span>
      )}

      {usesAiStudio && aiStudioReadyCount === 0 ? (
        <span
          className="pe-audio-cue is-warn"
          data-testid={`${testIdPrefix}-aistudio-cue`}
          title="当前未就绪 AI Studio 载体，且已禁用 Google 翻译回退；未译项将留空待补"
        >
          AI Studio 未就绪（禁用谷歌回退）
        </span>
      ) : null}

      {modelError ? (
        <span
          className="pe-audio-cue is-warn"
          data-testid={`${testIdPrefix}-aistudio-model-error`}
          title={modelError}
        >
          {modelError}
        </span>
      ) : null}
    </div>
  );
};
