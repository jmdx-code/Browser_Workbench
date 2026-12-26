import React, { useEffect, useState } from 'react';
import type { NotebookLmSettings } from '../server/types.js';

interface SheetsStatusView {
  authorized: boolean;
  authorizedEmail: string | null;
  lastError?: string | null;
}

interface InspectColumnOption {
  colLetter: string;
  colIndex: number;
  header: string;
  secondaryHeader: string;
  displayLabel: string;
}

interface InspectResponse {
  ok: boolean;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTitle: string;
  tabs: Array<{ sheetId: number; title: string }>;
  headers: string[];
  secondaryHeaders?: string[];
  columnOptions?: InspectColumnOption[];
}

function parseLetterPreview(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const m =
    t.match(/^([A-Za-z]{1,3})\s*·/) ??
    t.match(/^(?:col:|列\s*)([A-Za-z]{1,3})$/i) ??
    t.match(/^第?([A-Za-z]{1,3})列$/) ??
    t.match(/^([A-Za-z])$/);
  return m?.[1] ? m[1].toUpperCase() : null;
}

function resolveColumnPreview(draft: string, options: readonly InspectColumnOption[]): string {
  if (options.length === 0) return '';
  const trimmed = draft.trim();
  if (!trimmed) return '';
  const letter = parseLetterPreview(trimmed);
  if (letter) {
    const byLetter = options.find((o) => o.colLetter === letter);
    if (byLetter) {
      const name = byLetter.header || byLetter.secondaryHeader;
      return name ? `→ ${byLetter.colLetter} (${name})` : `→ ${byLetter.colLetter} 列`;
    }
    return `→ ${letter} 列`;
  }
  const lower = trimmed.toLowerCase();
  const byHeader = options.find(
    (o) =>
      o.header.trim().toLowerCase() === lower || o.secondaryHeader.trim().toLowerCase() === lower,
  );
  if (byHeader) {
    return `→ ${byHeader.colLetter} 列`;
  }
  return '未匹配列';
}

export interface SheetMappingBarProps {
  sheetUrlDraft: string;
  sheetUrlSaved: string;
  sheetsStatus: SheetsStatusView;
  sheetTab: string;
  idHeader: string;
  transcriptHeader: string;
  translationHeader: string;
  onChangeSheetUrlDraft: (next: string) => void;
  onCommitSheetUrl: (next: string) => void;
  onPatchSettings: (patch: Record<string, unknown>) => Promise<void>;
  onInspectSheet: (databaseUrl: string, sheetTab?: string) => Promise<InspectResponse>;
  onToast: (message: string, tone?: 'info' | 'success' | 'warn' | 'error') => void;
}

export const SheetMappingBar: React.FC<SheetMappingBarProps> = ({
  sheetUrlDraft,
  sheetUrlSaved,
  sheetsStatus,
  sheetTab,
  idHeader,
  transcriptHeader,
  translationHeader,
  onChangeSheetUrlDraft,
  onCommitSheetUrl,
  onPatchSettings,
  onInspectSheet,
  onToast,
}) => {
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState('');
  const [inspectedTabs, setInspectedTabs] = useState<Array<{ sheetId: number; title: string }>>([]);
  const [inspectedHeaders, setInspectedHeaders] = useState<string[]>([]);
  const [inspectedColumnOptions, setInspectedColumnOptions] = useState<InspectColumnOption[]>([]);
  const [tabDraft, setTabDraft] = useState(sheetTab);
  const [idDraft, setIdDraft] = useState(idHeader);
  const [transcriptDraft, setTranscriptDraft] = useState(transcriptHeader);
  const [translationDraft, setTranslationDraft] = useState(translationHeader);

  useEffect(() => {
    setTabDraft(sheetTab);
  }, [sheetTab]);

  useEffect(() => {
    setIdDraft(idHeader);
  }, [idHeader]);

  useEffect(() => {
    setTranscriptDraft(transcriptHeader);
  }, [transcriptHeader]);

  useEffect(() => {
    setTranslationDraft(translationHeader);
  }, [translationHeader]);

  const runInspect = async (overrideTab?: string): Promise<void> => {
    const cleanUrl = (sheetUrlDraft || sheetUrlSaved).trim();
    if (!cleanUrl) {
      onToast('请先填写 Google Sheets 表格链接', 'warn');
      return;
    }
    setInspecting(true);
    setInspectError('');
    try {
      const res = await onInspectSheet(cleanUrl, overrideTab ?? tabDraft.trim());
      setInspectedTabs(res.tabs);
      setInspectedHeaders(res.headers.filter((h) => h.length > 0));
      setInspectedColumnOptions(res.columnOptions ?? []);
      if (!tabDraft.trim() && res.sheetTitle) {
        setTabDraft(res.sheetTitle);
        await onPatchSettings({ sheetUrl: cleanUrl, sheetTab: res.sheetTitle });
      } else if (cleanUrl !== sheetUrlSaved) {
        await onPatchSettings({ sheetUrl: cleanUrl });
      }
      onToast(`已读取「${res.sheetTitle}」共 ${res.headers.filter(Boolean).length} 列`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '读取工作表表头失败';
      setInspectError(msg);
      onToast(msg, 'error');
    } finally {
      setInspecting(false);
    }
  };

  const idPreview = resolveColumnPreview(idDraft, inspectedColumnOptions);
  const transcriptPreview = resolveColumnPreview(transcriptDraft, inspectedColumnOptions);
  const translationPreview = resolveColumnPreview(translationDraft, inspectedColumnOptions);

  return (
    <div className="nlm-sheet-bar" data-testid="nlm-sheet-bar">
      <div className="nlm-sheet-row">
        <div className="nlm-sheet-head-left">
          <span className="nlm-drawer-title">Google 表格链接与列映射</span>
          <span className="nlm-sub">支持粘贴完整链接或表格 ID，读取表头后自动下拉补全列名</span>
        </div>
        <span className={`nlm-status-tag ${sheetsStatus.authorized ? 'is-ok' : 'is-warn'}`}>
          <span className={`nlm-dot ${sheetsStatus.authorized ? 'is-online' : 'is-warn'}`} />
          {sheetsStatus.authorized
            ? `已授权 ${sheetsStatus.authorizedEmail ?? ''}`
            : 'Google Sheets 未授权'}
        </span>
      </div>

      <div className="nlm-sheet-url-row">
        <input
          className="nlm-input nlm-mono"
          placeholder="粘贴 Google Sheets 表格链接 (https://docs.google.com/spreadsheets/d/...)"
          value={sheetUrlDraft}
          onChange={(e) => onChangeSheetUrlDraft(e.target.value)}
          onBlur={() => onCommitSheetUrl(sheetUrlDraft.trim())}
        />
        <button
          type="button"
          className="nlm-btn"
          data-testid="nlm-inspect-sheet-btn"
          disabled={inspecting || !(sheetUrlDraft || sheetUrlSaved).trim()}
          onClick={() => void runInspect()}
        >
          {inspecting ? '读取中...' : '读取表头'}
        </button>
      </div>

      <div className="nlm-sheet-map-grid" data-testid="nlm-sheet-map-grid">
        <label className="nlm-map-field">
          <span className="nlm-map-label">工作表</span>
          {inspectedTabs.length > 0 ? (
            <select
              className="nlm-input nlm-map-input"
              value={tabDraft}
              onChange={(e) => {
                const nextTab = e.target.value;
                setTabDraft(nextTab);
                void onPatchSettings({ sheetTab: nextTab });
                void runInspect(nextTab);
              }}
            >
              {inspectedTabs.map((t) => (
                <option key={t.sheetId} value={t.title}>
                  {t.title}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="nlm-input nlm-map-input"
              placeholder="默认首个工作表"
              value={tabDraft}
              onChange={(e) => setTabDraft(e.target.value)}
              onBlur={() => {
                if (tabDraft.trim() !== sheetTab) {
                  void onPatchSettings({ sheetTab: tabDraft.trim() });
                }
              }}
            />
          )}
        </label>

        <label className="nlm-map-field">
          <span className="nlm-map-label">
            <span>ID 索引列</span>
            {idPreview ? <span className="nlm-map-hint nlm-mono">{idPreview}</span> : null}
          </span>
          <input
            className="nlm-input nlm-map-input"
            list="nlm-sheet-headers-datalist"
            placeholder="列名或列字母，如 贴文ID / A"
            value={idDraft}
            onChange={(e) => setIdDraft(e.target.value)}
            onBlur={() => {
              const clean = idDraft.trim() || '贴文ID';
              setIdDraft(clean);
              if (clean !== idHeader) {
                void onPatchSettings({ idHeader: clean });
              }
            }}
          />
        </label>

        <label className="nlm-map-field">
          <span className="nlm-map-label">
            <span>原文回填列</span>
            {transcriptPreview ? (
              <span className="nlm-map-hint nlm-mono">{transcriptPreview}</span>
            ) : null}
          </span>
          <input
            className="nlm-input nlm-map-input"
            list="nlm-sheet-headers-datalist"
            placeholder="列名或列字母，如 贴文音频文本 / C"
            value={transcriptDraft}
            onChange={(e) => setTranscriptDraft(e.target.value)}
            onBlur={() => {
              const clean = transcriptDraft.trim() || '贴文音频文本';
              setTranscriptDraft(clean);
              if (clean !== transcriptHeader) {
                void onPatchSettings({ transcriptHeader: clean });
              }
            }}
          />
        </label>

        <label className="nlm-map-field">
          <span className="nlm-map-label">
            <span>中文翻译回填列</span>
            {translationPreview ? (
              <span className="nlm-map-hint nlm-mono">{translationPreview}</span>
            ) : null}
          </span>
          <input
            className="nlm-input nlm-map-input"
            list="nlm-sheet-headers-datalist"
            placeholder="列名或列字母，如 贴文音频文本翻译 / D"
            value={translationDraft}
            onChange={(e) => setTranslationDraft(e.target.value)}
            onBlur={() => {
              const clean = translationDraft.trim() || '贴文音频文本翻译';
              setTranslationDraft(clean);
              if (clean !== translationHeader) {
                void onPatchSettings({ translationHeader: clean });
              }
            }}
          />
        </label>
      </div>

      <datalist id="nlm-sheet-headers-datalist">
        {inspectedColumnOptions.length > 0
          ? inspectedColumnOptions.map((opt) => (
              <option key={opt.colLetter} value={opt.displayLabel} />
            ))
          : inspectedHeaders.map((h) => <option key={h} value={h} />)}
      </datalist>

      {inspectError ? <div className="nlm-sheet-error">{inspectError}</div> : null}
    </div>
  );
};

function summarizeSheetTarget(url: string, tab: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '未配置表格';
  const match = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/.exec(trimmed);
  const idPart = match?.[1] ? `${match[1].slice(0, 8)}…` : '已填链接';
  return tab.trim() ? `${idPart} · ${tab.trim()}` : idPart;
}

const ChevronIcon: React.FC<{ rotated?: boolean }> = ({ rotated }) => (
  <svg
    className={`nlm-chevron ${rotated ? 'is-open' : ''}`}
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const ToggleCheck: React.FC<{
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}> = ({ label, checked, onChange }) => (
  <label className="nlm-inline-check">
    <input
      type="checkbox"
      className="nlm-checkbox"
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
    />
    <span>{label}</span>
  </label>
);

export type TranslateProviderMode = 'notebooklm' | 'google';
type NotebookLmSettingsView = NotebookLmSettings & {
  translateProvider?: TranslateProviderMode;
};

export interface ControlSummaryStripProps {
  settings: NotebookLmSettings;
  sheetsStatus: SheetsStatusView;
  sheetUrlDraft: string;
  readyColabCount: number;
  readyGoogleTranslateCount?: number;
  busyAction: string;
  sheetDrawerOpen: boolean;
  toolsDrawerOpen: boolean;
  onToggleSheetDrawer: () => void;
  onToggleToolsDrawer: () => void;
  onChangeSheetUrlDraft: (next: string) => void;
  onCommitSheetUrl: (next: string) => void;
  onPatchSettings: (patch: Record<string, unknown>) => Promise<void>;
  onInspectSheet: (databaseUrl: string, sheetTab?: string) => Promise<InspectResponse>;
  onExtractExisting: () => void;
  onDeleteNotebookSources: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'warn' | 'error') => void;
}

export const ControlSummaryStrip: React.FC<ControlSummaryStripProps> = ({
  settings,
  sheetsStatus,
  sheetUrlDraft,
  readyColabCount,
  readyGoogleTranslateCount = 0,
  busyAction,
  sheetDrawerOpen,
  toolsDrawerOpen,
  onToggleSheetDrawer,
  onToggleToolsDrawer,
  onChangeSheetUrlDraft,
  onCommitSheetUrl,
  onPatchSettings,
  onInspectSheet,
  onExtractExisting,
  onDeleteNotebookSources,
  onToast,
}) => {
  const effectiveSheetUrl = (sheetUrlDraft || settings.sheetUrl).trim();
  const sheetSummaryText = summarizeSheetTarget(effectiveSheetUrl, settings.sheetTab);
  const settingsView = settings as NotebookLmSettingsView;
  const translateProvider: TranslateProviderMode =
    settingsView.translateProvider === 'google' ? 'google' : 'notebooklm';

  return (
    <section className="nlm-control-strip">
      <div className="nlm-control-row">
        <div className="nlm-control-toggles">
          <ToggleCheck
            label="启用翻译"
            checked={settings.enableTranslation}
            onChange={(checked) => void onPatchSettings({ enableTranslation: checked })}
          />
          <label className="nlm-inline-select">
            <span>翻译模式</span>
            <select
              className="nlm-mini-select"
              aria-label="翻译模式"
              data-testid="nlm-translate-provider-select"
              value={translateProvider}
              disabled={!settings.enableTranslation}
              onChange={(e) => {
                const next: TranslateProviderMode =
                  e.target.value === 'google' ? 'google' : 'notebooklm';
                void onPatchSettings({ translateProvider: next });
              }}
            >
              <option value="notebooklm">NotebookLM AI 翻译</option>
              <option value="google">Google 翻译</option>
            </select>
          </label>
          <select
            className="nlm-mini-select"
            aria-label="目标语言"
            value={settings.targetLang}
            onChange={(e) => void onPatchSettings({ targetLang: e.target.value })}
          >
            <option value="简体中文">简体中文</option>
            <option value="繁体中文">繁体中文</option>
            <option value="English">English</option>
          </select>
          <ToggleCheck
            label="自动删源"
            checked={settings.autoDeleteSource}
            onChange={(checked) => void onPatchSettings({ autoDeleteSource: checked })}
          />
          <ToggleCheck
            label="自动登表"
            checked={settings.autoRegisterSheet}
            onChange={(checked) => void onPatchSettings({ autoRegisterSheet: checked })}
          />
        </div>

        <div className="nlm-control-drawers">
          <div
            className="nlm-sheet-summary"
            title={
              effectiveSheetUrl
                ? `${effectiveSheetUrl}\n映射: ${settings.idHeader} / ${settings.transcriptHeader} / ${settings.translationHeader}`
                : '点击展开配置 Google Sheets 表格链接与列映射'
            }
          >
            <span className={`nlm-dot ${sheetsStatus.authorized ? 'is-online' : 'is-warn'}`} />
            <span className="nlm-sheet-summary-auth">
              {sheetsStatus.authorized ? '已授权' : '未授权'}
            </span>
            <span className="nlm-sheet-summary-sep">·</span>
            <span className="nlm-sheet-summary-target nlm-mono">{sheetSummaryText}</span>
            {effectiveSheetUrl ? (
              <span className="nlm-sheet-summary-cols">
                ({settings.idHeader} / {settings.transcriptHeader} / {settings.translationHeader})
              </span>
            ) : null}
          </div>

          <button
            type="button"
            className={`nlm-btn nlm-btn-xs ${sheetDrawerOpen ? 'is-active' : ''}`}
            aria-expanded={sheetDrawerOpen}
            onClick={onToggleSheetDrawer}
          >
            <span>表格与列映射</span>
            <ChevronIcon rotated={sheetDrawerOpen} />
          </button>
          <button
            type="button"
            className={`nlm-btn nlm-btn-xs ${toolsDrawerOpen ? 'is-active' : ''}`}
            aria-expanded={toolsDrawerOpen}
            onClick={onToggleToolsDrawer}
          >
            <span>参数与来源工具</span>
            <span className="nlm-mono nlm-btn-meta">
              {translateProvider === 'google' ? 'Google' : `NLM·${settings.translationBatchSize}`}
            </span>
            <ChevronIcon rotated={toolsDrawerOpen} />
          </button>
        </div>
      </div>

      {sheetDrawerOpen ? (
        <div className="nlm-drawer-panel">
          <SheetMappingBar
            sheetUrlDraft={sheetUrlDraft}
            sheetUrlSaved={settings.sheetUrl}
            sheetsStatus={sheetsStatus}
            sheetTab={settings.sheetTab}
            idHeader={settings.idHeader}
            transcriptHeader={settings.transcriptHeader}
            translationHeader={settings.translationHeader}
            onChangeSheetUrlDraft={onChangeSheetUrlDraft}
            onCommitSheetUrl={onCommitSheetUrl}
            onPatchSettings={onPatchSettings}
            onInspectSheet={onInspectSheet}
            onToast={onToast}
          />
        </div>
      ) : null}

      {toolsDrawerOpen ? (
        <div className="nlm-drawer-panel nlm-tools-drawer">
          <div className="nlm-tools-params">
            <label className="nlm-inline-check">
              <span>NLM 翻译每批</span>
              <input
                type="number"
                min={1}
                max={20}
                className="nlm-mini-num"
                value={settings.translationBatchSize}
                onChange={(e) => {
                  const val = Math.max(1, Math.min(20, Number.parseInt(e.target.value, 10) || 5));
                  void onPatchSettings({ translationBatchSize: val });
                }}
              />
            </label>
            <span className="nlm-sub nlm-mono">
              Colab {readyColabCount} 节点 · Google翻译 {readyGoogleTranslateCount} 节点 · 单本上限{' '}
              {settings.maxSourcesPerNotebook}
            </span>
          </div>

          <div className="nlm-tools-ops">
            <button
              type="button"
              className="nlm-btn nlm-btn-xs"
              disabled={busyAction === 'extract'}
              onClick={onExtractExisting}
            >
              {busyAction === 'extract' ? '提取中...' : '提取现有来源'}
            </button>
            <button
              type="button"
              className="nlm-btn nlm-btn-xs nlm-btn-danger"
              disabled={busyAction === 'delete-sources'}
              onClick={onDeleteNotebookSources}
            >
              {busyAction === 'delete-sources' ? '清理中...' : '删除已添加来源'}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
};
