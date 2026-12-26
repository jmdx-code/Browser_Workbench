import React, { useState } from 'react';
import { CrawlFilterBar } from './crawl-filter-bar.js';
import { EnrichEngineBar } from './enrich-engine-bar.js';
import {
  FieldOrderBuilder,
  type ExportPreset,
  type FieldOrderEntry,
  type PresetColumn,
} from './field-order-builder.js';
import {
  PLATFORMS,
  QUICK_MODES,
  resolveTargetPlaceholder,
  type CrawlLimitMode,
  type DuplicateRowPolicy,
  type EnrichConfig,
  type ExportMode,
  type PlatformId,
} from './types.js';

export interface ManualExportPanelProps {
  readonly quickPlatform: PlatformId;
  readonly quickMode: ExportMode;
  readonly quickUrlsText: string;
  readonly quickAutoDetected: boolean;
  readonly quickLimitMode: CrawlLimitMode;
  readonly quickRecentDays: number;
  readonly quickMaxCount: number;
  readonly quickOnlyReels: boolean;
  readonly quickMinLikes: number;
  readonly quickDuplicatePolicy: DuplicateRowPolicy;
  readonly enrich: EnrichConfig;
  readonly audioPipelineReady: boolean;
  readonly colabReadyCount: number;
  readonly notebookLmReadyCount: number;
  readonly aiStudioReadyCount: number;
  readonly sheetsUrl: string;
  readonly fieldEntries: readonly FieldOrderEntry[];
  readonly presets: readonly ExportPreset[];
  readonly selectedPresetId: string;
  readonly onChangePlatform: (platform: PlatformId) => void;
  readonly onChangeMode: (mode: ExportMode) => void;
  readonly onChangeUrlsText: (text: string) => void;
  readonly onClearAutoDetected: () => void;
  readonly onChangeLimitMode: (val: CrawlLimitMode) => void;
  readonly onChangeRecentDays: (val: number) => void;
  readonly onChangeMaxCount: (val: number) => void;
  readonly onToggleOnlyReels: (val: boolean) => void;
  readonly onChangeMinLikes: (val: number) => void;
  readonly onChangeDuplicatePolicy: (val: DuplicateRowPolicy) => void;
  readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
  readonly onChangeSheetsUrl: (val: string) => void;
  readonly onChangeFieldEntries: (next: FieldOrderEntry[]) => void;
  readonly onSelectPreset: (presetId: string) => void;
  readonly onSavePreset: (name: string, columns: readonly PresetColumn[]) => Promise<void>;
}

export const ManualExportPanel: React.FC<ManualExportPanelProps> = ({
  quickPlatform,
  quickMode,
  quickUrlsText,
  quickAutoDetected,
  quickLimitMode,
  quickRecentDays,
  quickMaxCount,
  quickOnlyReels,
  quickMinLikes,
  quickDuplicatePolicy,
  enrich,
  audioPipelineReady,
  colabReadyCount,
  notebookLmReadyCount,
  aiStudioReadyCount,
  sheetsUrl,
  fieldEntries,
  presets,
  selectedPresetId,
  onChangePlatform,
  onChangeMode,
  onChangeUrlsText,
  onClearAutoDetected,
  onChangeLimitMode,
  onChangeRecentDays,
  onChangeMaxCount,
  onToggleOnlyReels,
  onChangeMinLikes,
  onChangeDuplicatePolicy,
  onChangeEnrich,
  onChangeSheetsUrl,
  onChangeFieldEntries,
  onSelectPreset,
  onSavePreset,
}) => {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showColEditor, setShowColEditor] = useState(false);
  const selectedPreset = presets.find((p) => p.id === selectedPresetId);

  return (
    <div className="pe-compact-stack">
      <div className="pe-cfg-row">
        <div className="pe-section-head">
          <span className="pe-label">目标链接{quickAutoDetected ? ' · 已自动识别' : ''}</span>
          <div className="pe-inline-row" style={{ gap: 6 }}>
            <select
              className="wb-select pe-compact-input"
              style={{ width: 112 }}
              value={quickPlatform}
              onChange={(e) => {
                const nextPlat = e.target.value as PlatformId;
                onChangePlatform(nextPlat);
                onClearAutoDetected();
                if (nextPlat !== 'facebook' && quickMode === 'group') {
                  onChangeMode('profile');
                }
              }}
            >
              {PLATFORMS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <div className="pe-seg">
              {QUICK_MODES.map((m) => {
                const disabled = m.id === 'group' && quickPlatform !== 'facebook';
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={disabled}
                    className={`pe-seg-btn ${quickMode === m.id ? 'is-active' : ''}`}
                    onClick={() => {
                      onChangeMode(m.id);
                      onClearAutoDetected();
                    }}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <textarea
          rows={3}
          className="wb-textarea pe-mono"
          placeholder={resolveTargetPlaceholder(quickPlatform, quickMode)}
          value={quickUrlsText}
          onChange={(e) => onChangeUrlsText(e.target.value)}
        />
      </div>

      <div className="pe-cfg-row">
        <div className="pe-filter-row-main">
          <CrawlFilterBar
            testIdPrefix="pe-quick"
            limitMode={quickLimitMode}
            recentDays={quickRecentDays}
            maxCount={quickMaxCount}
            onlyReels={quickOnlyReels}
            minLikes={quickMinLikes}
            duplicatePolicy={quickDuplicatePolicy}
            onChangeLimitMode={onChangeLimitMode}
            onChangeRecentDays={onChangeRecentDays}
            onChangeMaxCount={onChangeMaxCount}
            onToggleOnlyReels={onToggleOnlyReels}
            onChangeMinLikes={onChangeMinLikes}
            onChangeDuplicatePolicy={onChangeDuplicatePolicy}
          />
        </div>

        <EnrichEngineBar
          testIdPrefix="pe-quick"
          enrich={enrich}
          audioPipelineReady={audioPipelineReady}
          colabReadyCount={colabReadyCount}
          notebookLmReadyCount={notebookLmReadyCount}
          aiStudioReadyCount={aiStudioReadyCount}
          onChangeEnrich={onChangeEnrich}
        />
      </div>

      {/* 可折叠高级设置：列预设与同步目标表格 */}
      <div className="pe-adv-row">
        <div className="pe-adv-toggle-bar">
          <div className="pe-inline-row" style={{ gap: 8 }}>
            <button
              type="button"
              data-testid="pe-quick-toggle-advanced"
              className="wb-btn pe-btn-xs"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? '收起高级设置 ▴' : '高级设置 ▾'}
            </button>
            <span className="pe-hint pe-mono">
              {selectedPreset
                ? `${selectedPreset.name} (${selectedPreset.columns.length}列)`
                : '默认列模板'}
              {sheetsUrl.trim() ? ' · 已配同步表' : ''}
            </span>
          </div>
        </div>

        <div className={`pe-adv-panel ${showAdvanced ? '' : 'is-hidden'}`}>
          <div className="pe-grid-2">
            <div className="pe-field">
              <label className="pe-label">子表列预设</label>
              <div className="pe-inline-row" style={{ gap: 6 }}>
                <select
                  className="wb-select pe-compact-input pe-inline-grow"
                  data-testid="pe-col-preset-select"
                  value={selectedPresetId}
                  onChange={(e) => onSelectPreset(e.target.value)}
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.columns.length}列)
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="wb-btn pe-btn-xs"
                  onClick={() => setShowColEditor((v) => !v)}
                >
                  {showColEditor ? '收起' : '编辑列'}
                </button>
              </div>
            </div>
            <div className="pe-field">
              <label className="pe-label">同步目标表格</label>
              <input
                type="text"
                className="wb-input pe-compact-input pe-mono"
                placeholder="https://docs.google.com/spreadsheets/d/...#gid=..."
                value={sheetsUrl}
                onChange={(e) => onChangeSheetsUrl(e.target.value)}
              />
            </div>
          </div>

          {showColEditor ? (
            <FieldOrderBuilder
              entries={fieldEntries}
              onChange={onChangeFieldEntries}
              presets={presets}
              selectedPresetId={selectedPresetId}
              onSelectPreset={onSelectPreset}
              onSavePreset={onSavePreset}
              hidePresetSelect
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};
