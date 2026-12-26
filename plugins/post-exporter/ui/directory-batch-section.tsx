import React, { useState } from 'react';
import { CrawlFilterBar } from './crawl-filter-bar.js';
import { EnrichEngineBar } from './enrich-engine-bar.js';
import type { DirectoryBatchState } from './exporter-api.js';
import {
  FieldOrderBuilder,
  type ExportPreset,
  type FieldOrderEntry,
  type PresetColumn,
} from './field-order-builder.js';
import type { DirectoryColumnMapping, EnrichConfig } from './types.js';

export interface DirectoryBatchSectionProps {
  readonly busy: boolean;
  readonly inspecting: boolean;
  readonly dir: DirectoryBatchState;
  readonly enrich: EnrichConfig;
  readonly audioPipelineReady: boolean;
  readonly colabReadyCount: number;
  readonly notebookLmReadyCount: number;
  readonly aiStudioReadyCount: number;
  readonly fieldEntries: readonly FieldOrderEntry[];
  readonly presets: readonly ExportPreset[];
  readonly selectedPresetId: string;
  readonly onUpdateDir: (patch: Partial<DirectoryBatchState>) => void;
  readonly onUpdateDirColMap: (patch: Partial<DirectoryColumnMapping>) => void;
  readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
  readonly onInspectSheet: (
    target: 'directory' | 'backfill',
    overrideUrl?: string,
    overrideTab?: string,
    silent?: boolean,
  ) => Promise<void>;
  readonly onChangeFieldEntries: (next: FieldOrderEntry[]) => void;
  readonly onSelectPreset: (presetId: string) => void;
  readonly onSavePreset: (name: string, columns: readonly PresetColumn[]) => Promise<void>;
}

export const DirectoryBatchSection: React.FC<DirectoryBatchSectionProps> = ({
  busy,
  inspecting,
  dir,
  enrich,
  audioPipelineReady,
  colabReadyCount,
  notebookLmReadyCount,
  aiStudioReadyCount,
  fieldEntries,
  presets,
  selectedPresetId,
  onUpdateDir,
  onUpdateDirColMap,
  onChangeEnrich,
  onInspectSheet,
  onChangeFieldEntries,
  onSelectPreset,
  onSavePreset,
}) => {
  const [showAdvanced, setShowAdvanced] = useState(false);

  const dirColSummaryItems = [
    { key: '链接', val: dir.colMap.targetUrlHeader },
    { key: '名称', val: dir.colMap.targetNameHeader },
    { key: '平台', val: dir.colMap.platformHeader },
    { key: '子表', val: dir.colMap.subSheetLinkHeader },
    { key: '日期', val: dir.colMap.lastExportDateHeader },
    { key: '数量', val: dir.colMap.postCountHeader },
  ].filter((item) => Boolean(item.val));

  const selectedPreset = presets.find((p) => p.id === selectedPresetId);
  const advSummaryText = `行 ${dir.startRow || '2'}–${dir.endRow || '末行'} · ${
    selectedPreset ? `${selectedPreset.name} (${selectedPreset.columns.length}列)` : '默认列模板'
  }${dir.subTemplateUrl.trim() ? ' · 已配模板' : ''}`;

  return (
    <div className="pe-compact-stack">
      {/* 高频区 1：母表链接 */}
      <div className="pe-cfg-row">
        <div className="pe-inline-row">
          <label className="pe-label pe-label-fixed">母表链接</label>
          <input
            type="text"
            data-testid="pe-dir-sheet-url"
            className="wb-input pe-compact-input pe-inline-grow pe-mono"
            placeholder="https://docs.google.com/spreadsheets/d/...#gid=..."
            value={dir.sheetUrl}
            onChange={(e) => onUpdateDir({ sheetUrl: e.target.value })}
          />
          {dir.masterTab ? (
            <span
              className="pe-resolved-tab pe-mono"
              title={`已通过链接定位标签页：${dir.masterTab}`}
            >
              {dir.masterTab}
            </span>
          ) : null}
          <button
            type="button"
            data-testid="pe-dir-inspect-btn"
            className="wb-btn pe-btn-xs"
            disabled={inspecting || busy}
            onClick={() => void onInspectSheet('directory')}
          >
            {inspecting ? '解析中...' : '解析'}
          </button>
        </div>
      </div>

      {/* 高频区 2：主页/小组 + 采集范围 + 富化引擎 */}
      <div className="pe-cfg-row">
        <div className="pe-filter-row-main">
          <div className="pe-seg" role="group" aria-label="目录类型">
            <button
              type="button"
              data-testid="pe-dir-kind-profile"
              className={`pe-seg-btn ${dir.targetKind === 'profile' ? 'is-active' : ''}`}
              onClick={() => onUpdateDir({ targetKind: 'profile' })}
            >
              主页
            </button>
            <button
              type="button"
              data-testid="pe-dir-kind-group"
              className={`pe-seg-btn ${dir.targetKind === 'group' ? 'is-active' : ''}`}
              onClick={() => onUpdateDir({ targetKind: 'group' })}
            >
              小组
            </button>
          </div>

          <CrawlFilterBar
            testIdPrefix="pe-dir"
            limitMode={dir.limitMode}
            recentDays={dir.recentDays}
            maxCount={dir.maxCount}
            onlyReels={dir.onlyReels}
            minLikes={dir.minLikes}
            duplicatePolicy={dir.duplicatePolicy}
            skipExportedToday={dir.skipExportedToday}
            onChangeLimitMode={(limitMode) => onUpdateDir({ limitMode })}
            onChangeRecentDays={(recentDays) => onUpdateDir({ recentDays })}
            onChangeMaxCount={(maxCount) => onUpdateDir({ maxCount })}
            onToggleOnlyReels={(onlyReels) => onUpdateDir({ onlyReels })}
            onChangeMinLikes={(minLikes) => onUpdateDir({ minLikes })}
            onChangeDuplicatePolicy={(duplicatePolicy) => onUpdateDir({ duplicatePolicy })}
            onToggleSkipExportedToday={(skipExportedToday) => onUpdateDir({ skipExportedToday })}
          />
        </div>

        <EnrichEngineBar
          testIdPrefix="pe-dir"
          enrich={enrich}
          audioPipelineReady={audioPipelineReady}
          colabReadyCount={colabReadyCount}
          notebookLmReadyCount={notebookLmReadyCount}
          aiStudioReadyCount={aiStudioReadyCount}
          onChangeEnrich={onChangeEnrich}
        />
      </div>

      {/* 可折叠高级设置：行范围、列映射、子表模板、目标文件夹、17列模板 */}
      <div className="pe-adv-row">
        <div className="pe-adv-toggle-bar">
          <div className="pe-inline-row" style={{ gap: 8 }}>
            <button
              type="button"
              data-testid="pe-dir-toggle-advanced"
              className="wb-btn pe-btn-xs"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? '收起高级设置 ▴' : '高级设置 ▾'}
            </button>
            <span className="pe-hint pe-mono">{advSummaryText}</span>
          </div>
        </div>

        <div className={`pe-adv-panel ${showAdvanced ? '' : 'is-hidden'}`}>
          {/* 母表列映射 */}
          <div className="pe-summary-bar pe-summary-bar-tight">
            <div className="pe-summary-kv-list">
              <span className="pe-summary-head">列映射</span>
              {dirColSummaryItems.map((item) => (
                <span key={item.key} className="pe-summary-kv">
                  {item.key}:<b>{item.val}</b>
                </span>
              ))}
            </div>
            <button
              type="button"
              data-testid="pe-dir-toggle-colmap"
              className="wb-btn pe-btn-xs"
              onClick={() => onUpdateDir({ showColMapper: !dir.showColMapper })}
            >
              {dir.showColMapper ? '收起' : '编辑'}
            </button>
          </div>

          <datalist id="pe-dir-headers">
            {dir.headers.map((h) => (
              <option key={h} value={h} />
            ))}
          </datalist>

          {dir.showColMapper ? (
            <div className="pe-advanced-body pe-drawer-compact">
              <div className="pe-grid-3">
                <div className="pe-field">
                  <label className="pe-label">目标链接</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.targetUrlHeader}
                    onChange={(e) => onUpdateDirColMap({ targetUrlHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">名称</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.targetNameHeader}
                    onChange={(e) => onUpdateDirColMap({ targetNameHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">平台</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.platformHeader}
                    onChange={(e) => onUpdateDirColMap({ platformHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">子表链接</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.subSheetLinkHeader}
                    onChange={(e) => onUpdateDirColMap({ subSheetLinkHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">导出日期</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.lastExportDateHeader}
                    onChange={(e) => onUpdateDirColMap({ lastExportDateHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">贴文数</label>
                  <input
                    type="text"
                    list="pe-dir-headers"
                    className="wb-input pe-compact-input"
                    value={dir.colMap.postCountHeader}
                    onChange={(e) => onUpdateDirColMap({ postCountHeader: e.target.value })}
                  />
                </div>
              </div>
            </div>
          ) : null}

          {/* 子表模板 & 目标文件夹 */}
          <div className="pe-grid-2">
            <div className="pe-field">
              <label className="pe-label">子表模板链接</label>
              <input
                type="text"
                data-testid="pe-dir-template-url"
                className="wb-input pe-compact-input pe-mono"
                placeholder="https://docs.google.com/spreadsheets/d/..."
                value={dir.subTemplateUrl}
                onChange={(e) => onUpdateDir({ subTemplateUrl: e.target.value })}
              />
            </div>
            <div className="pe-field">
              <label className="pe-label">目标文件夹链接</label>
              <input
                type="text"
                data-testid="pe-dir-folder-url"
                className="wb-input pe-compact-input pe-mono"
                placeholder="https://drive.google.com/drive/folders/..."
                value={dir.subFolderUrl}
                onChange={(e) => onUpdateDir({ subFolderUrl: e.target.value })}
              />
            </div>
          </div>

          {/* 行范围 + 子表列预设 */}
          <div className="pe-range-preset-row">
            <div className="pe-inline-row" style={{ gap: 6 }}>
              <label className="pe-label">行范围</label>
              <input
                type="number"
                min={2}
                data-testid="pe-dir-start-row"
                className="wb-input pe-compact-input pe-mono pe-num-sm"
                value={dir.startRow}
                onChange={(e) => onUpdateDir({ startRow: e.target.value })}
              />
              <span className="pe-hint">—</span>
              <input
                type="number"
                min={2}
                placeholder="末行"
                data-testid="pe-dir-end-row"
                className="wb-input pe-compact-input pe-mono pe-num-sm"
                value={dir.endRow}
                onChange={(e) => onUpdateDir({ endRow: e.target.value })}
              />
            </div>

            <div className="pe-preset-inline">
              <label className="pe-label">子表列预设</label>
              <select
                className="wb-select pe-compact-input pe-preset-select"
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
                data-testid="pe-dir-toggle-cols"
                className="wb-btn pe-btn-xs"
                onClick={() => onUpdateDir({ showColEditor: !dir.showColEditor })}
              >
                {dir.showColEditor ? '收起' : '编辑列'}
              </button>
            </div>
          </div>

          {dir.showColEditor ? (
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
