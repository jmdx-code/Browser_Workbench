import React, { useState } from 'react';
import { EnrichEngineBar } from './enrich-engine-bar.js';
import type { PostBackfillState } from './exporter-api.js';
import { ALL_COLUMN_OPTIONS } from './field-order-builder.js';
import { PLATFORMS, type EnrichConfig, type PlatformId } from './types.js';

export interface PostBackfillSectionProps {
  readonly busy: boolean;
  readonly inspecting: boolean;
  readonly bkf: PostBackfillState;
  readonly enrich: EnrichConfig;
  readonly audioPipelineReady: boolean;
  readonly colabReadyCount: number;
  readonly notebookLmReadyCount: number;
  readonly aiStudioReadyCount: number;
  readonly onUpdateBkf: (patch: Partial<PostBackfillState>) => void;
  readonly onInspectSheet: (
    target: 'directory' | 'backfill',
    overrideUrl?: string,
    overrideTab?: string,
    silent?: boolean,
  ) => Promise<void>;
  readonly onApplyBackfillScenario: (scenario: 'likes' | 'audio' | 'translate') => void;
  readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
}

export const PostBackfillSection: React.FC<PostBackfillSectionProps> = ({
  busy,
  inspecting,
  bkf,
  enrich,
  audioPipelineReady,
  colabReadyCount,
  notebookLmReadyCount,
  aiStudioReadyCount,
  onUpdateBkf,
  onInspectSheet,
  onApplyBackfillScenario,
  onChangeEnrich,
}) => {
  const [showAdvanced, setShowAdvanced] = useState(false);

  const bkfLookupItems = [
    { key: '链接', val: bkf.postUrlHeader },
    { key: 'ID', val: bkf.postIdHeader },
    { key: '平台', val: bkf.platformHeader },
  ].filter((item) => Boolean(item.val));

  return (
    <div className="pe-compact-stack">
      <div className="pe-cfg-row">
        <div className="pe-inline-row">
          <label className="pe-label pe-label-fixed">贴文表</label>
          <input
            type="text"
            className="wb-input pe-compact-input pe-inline-grow pe-mono"
            placeholder="https://docs.google.com/spreadsheets/d/...#gid=..."
            value={bkf.sheetUrl}
            onChange={(e) => onUpdateBkf({ sheetUrl: e.target.value })}
          />
          {bkf.sheetTab ? (
            <span
              className="pe-resolved-tab pe-mono"
              title={`已通过链接定位标签页：${bkf.sheetTab}`}
            >
              {bkf.sheetTab}
            </span>
          ) : null}
          <button
            type="button"
            className="wb-btn pe-btn-xs"
            disabled={inspecting || busy}
            onClick={() => void onInspectSheet('backfill')}
          >
            {inspecting ? '解析中...' : '解析'}
          </button>
        </div>
      </div>

      <div className="pe-cfg-row">
        <div className="pe-section-head">
          <div className="pe-scenario-row">
            <span className="pe-label">回填映射</span>
            <button
              type="button"
              data-testid="pe-scenario-likes"
              className="wb-btn pe-btn-xs"
              onClick={() => onApplyBackfillScenario('likes')}
            >
              刷点赞
            </button>
            <button
              type="button"
              data-testid="pe-scenario-audio"
              className="wb-btn pe-btn-xs"
              onClick={() => onApplyBackfillScenario('audio')}
            >
              音频文案
            </button>
            <button
              type="button"
              data-testid="pe-scenario-translate"
              className="wb-btn pe-btn-xs"
              onClick={() => onApplyBackfillScenario('translate')}
            >
              正文/OCR翻译
            </button>
          </div>
          <div className="pe-inline-row" style={{ gap: 6 }}>
            <input
              type="text"
              className="wb-input pe-compact-input pe-mono"
              style={{ width: 68 }}
              title="目标语言"
              value={enrich.targetLang}
              onChange={(e) => onChangeEnrich({ targetLang: e.target.value })}
            />
            <button
              type="button"
              className={`pe-toggle-pill pe-btn-xs ${bkf.overwrite ? 'is-on' : ''}`}
              onClick={() => onUpdateBkf({ overwrite: !bkf.overwrite })}
            >
              覆盖已有
            </button>
            <button
              type="button"
              className="wb-btn pe-btn-xs"
              onClick={() =>
                onUpdateBkf({
                  bindings: [
                    ...bkf.bindings,
                    { fieldKey: 'commentsCount', targetHeader: '贴文评论量' },
                  ],
                })
              }
            >
              + 字段
            </button>
          </div>
        </div>

        <EnrichEngineBar
          testIdPrefix="pe-bkf"
          enrich={enrich}
          audioPipelineReady={audioPipelineReady}
          colabReadyCount={colabReadyCount}
          notebookLmReadyCount={notebookLmReadyCount}
          aiStudioReadyCount={aiStudioReadyCount}
          onChangeEnrich={onChangeEnrich}
        />

        <div className="pe-binding-list">
          {bkf.bindings.map((binding, idx) => (
            <div key={`${binding.fieldKey}-${idx}`} className="pe-binding-row">
              <select
                className="wb-select pe-compact-input"
                value={binding.fieldKey}
                onChange={(e) => {
                  const key = e.target.value;
                  const matchedOption = ALL_COLUMN_OPTIONS.find((o) => o.key === key);
                  onUpdateBkf({
                    bindings: bkf.bindings.map((item, i) =>
                      i === idx
                        ? {
                            fieldKey: key,
                            targetHeader: matchedOption?.header ?? item.targetHeader,
                          }
                        : item,
                    ),
                  });
                }}
              >
                {ALL_COLUMN_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.header} ({opt.key})
                  </option>
                ))}
              </select>
              <input
                type="text"
                list="pe-bkf-headers"
                className="wb-input pe-compact-input"
                placeholder="表格列标题"
                value={binding.targetHeader}
                onChange={(e) =>
                  onUpdateBkf({
                    bindings: bkf.bindings.map((item, i) =>
                      i === idx ? { ...item, targetHeader: e.target.value } : item,
                    ),
                  })
                }
              />
              <button
                type="button"
                className="wb-btn pe-btn-xs"
                disabled={bkf.bindings.length <= 1}
                onClick={() =>
                  onUpdateBkf({
                    bindings: bkf.bindings.filter((_, i) => i !== idx),
                  })
                }
              >
                移除
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* 可折叠高级设置：定位列映射与行范围 */}
      <div className="pe-adv-row">
        <div className="pe-adv-toggle-bar">
          <div className="pe-inline-row" style={{ gap: 8 }}>
            <button
              type="button"
              data-testid="pe-bkf-toggle-advanced"
              className="wb-btn pe-btn-xs"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? '收起高级设置 ▴' : '高级设置 ▾'}
            </button>
            <span className="pe-hint pe-mono">
              行 {bkf.startRow || '2'}–{bkf.endRow || '末行'} · 默认平台 {bkf.defaultPlatform}
            </span>
          </div>
        </div>

        <div className={`pe-adv-panel ${showAdvanced ? '' : 'is-hidden'}`}>
          <div className="pe-summary-bar pe-summary-bar-tight">
            <div className="pe-summary-kv-list">
              <span className="pe-summary-head">定位列</span>
              {bkfLookupItems.map((item) => (
                <span key={item.key} className="pe-summary-kv">
                  {item.key}:<b>{item.val}</b>
                </span>
              ))}
            </div>
            <div className="pe-inline-row" style={{ gap: 6 }}>
              <span className="pe-label">行范围</span>
              <input
                type="number"
                min={2}
                className="wb-input pe-compact-input pe-mono pe-num-xs"
                value={bkf.startRow}
                onChange={(e) => onUpdateBkf({ startRow: e.target.value })}
              />
              <span className="pe-hint">—</span>
              <input
                type="number"
                min={2}
                placeholder="末行"
                className="wb-input pe-compact-input pe-mono pe-num-xs"
                value={bkf.endRow}
                onChange={(e) => onUpdateBkf({ endRow: e.target.value })}
              />
              <button
                type="button"
                className="wb-btn pe-btn-xs"
                onClick={() => onUpdateBkf({ showColMapper: !bkf.showColMapper })}
              >
                {bkf.showColMapper ? '收起' : '编辑'}
              </button>
            </div>
          </div>

          <datalist id="pe-bkf-headers">
            {bkf.headers.map((h) => (
              <option key={h} value={h} />
            ))}
          </datalist>

          {bkf.showColMapper ? (
            <div className="pe-advanced-body pe-drawer-compact">
              <div className="pe-grid-4">
                <div className="pe-field">
                  <label className="pe-label">贴文链接</label>
                  <input
                    type="text"
                    list="pe-bkf-headers"
                    className="wb-input pe-compact-input"
                    value={bkf.postUrlHeader}
                    onChange={(e) => onUpdateBkf({ postUrlHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">贴文 ID</label>
                  <input
                    type="text"
                    list="pe-bkf-headers"
                    className="wb-input pe-compact-input"
                    value={bkf.postIdHeader}
                    onChange={(e) => onUpdateBkf({ postIdHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">平台</label>
                  <input
                    type="text"
                    list="pe-bkf-headers"
                    className="wb-input pe-compact-input"
                    value={bkf.platformHeader}
                    onChange={(e) => onUpdateBkf({ platformHeader: e.target.value })}
                  />
                </div>
                <div className="pe-field">
                  <label className="pe-label">默认平台</label>
                  <select
                    className="wb-select pe-compact-input"
                    value={bkf.defaultPlatform}
                    onChange={(e) => onUpdateBkf({ defaultPlatform: e.target.value as PlatformId })}
                  >
                    {PLATFORMS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};
