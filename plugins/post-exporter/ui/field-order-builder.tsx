import { useState } from 'react';

export interface PresetColumn {
  key: string;
  header: string;
  customKeywords?: string[];
}

export interface ExportPreset {
  id: string;
  name: string;
  isBuiltin: boolean;
  columns: PresetColumn[];
}

export interface FieldOrderEntry {
  key: string;
  header: string;
  enabled: boolean;
}

export const ALL_COLUMN_OPTIONS: readonly PresetColumn[] = [
  { key: 'postId', header: '贴文ID' },
  { key: 'postUrl', header: '贴文链接' },
  { key: 'publishedAt', header: '贴文时间' },
  { key: 'imageUrl', header: '图片链接' },
  { key: 'likesCount', header: '贴文点赞量' },
  { key: 'commentsCount', header: '贴文评论量' },
  { key: 'sharesCount', header: '贴文分享量' },
  { key: 'contentText', header: '贴文信息' },
  { key: 'contentTextTranslated', header: '贴文信息翻译' },
  { key: 'ocrText', header: '贴文OCR' },
  { key: 'ocrTextTranslated', header: '贴文OCR文本翻译' },
  { key: 'audioText', header: '贴文音频文本' },
  { key: 'audioTextTranslated', header: '贴文音频文本翻译' },
  { key: 'postType', header: '贴文类型' },
  { key: 'originType', header: '转贴/原创' },
  { key: 'editedStatus', header: '是否为改贴' },
  { key: 'authorId', header: '作者ID' },
  { key: 'authorName', header: '作者名称' },
  { key: 'viewsCount', header: '播放量' },
  { key: 'platform', header: '平台' },
  { key: 'sourceUrl', header: '来源链接' },
];

export function buildFieldEntriesFromPreset(columns: readonly PresetColumn[]): FieldOrderEntry[] {
  const seen = new Set<string>();
  const entries: FieldOrderEntry[] = [];
  for (const col of columns) {
    if (seen.has(col.key)) continue;
    seen.add(col.key);
    entries.push({ key: col.key, header: col.header, enabled: true });
  }
  for (const opt of ALL_COLUMN_OPTIONS) {
    if (seen.has(opt.key)) continue;
    seen.add(opt.key);
    entries.push({ key: opt.key, header: opt.header, enabled: false });
  }
  return entries;
}

interface FieldOrderBuilderProps {
  readonly entries: readonly FieldOrderEntry[];
  readonly onChange: (nextEntries: FieldOrderEntry[]) => void;
  readonly presets: readonly ExportPreset[];
  readonly selectedPresetId: string;
  readonly onSelectPreset: (presetId: string) => void;
  readonly onSavePreset: (name: string, columns: readonly PresetColumn[]) => Promise<void>;
  readonly hidePresetSelect?: boolean;
}

export function FieldOrderBuilder({
  entries,
  onChange,
  presets,
  selectedPresetId,
  onSelectPreset,
  onSavePreset,
  hidePresetSelect = false,
}: FieldOrderBuilderProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [showSaveRow, setShowSaveRow] = useState<boolean>(false);
  const [presetName, setPresetName] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);

  const enabledColumns = entries.filter((entry) => entry.enabled);

  const moveItem = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= entries.length ||
      toIndex >= entries.length
    ) {
      return;
    }
    const next = [...entries];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    onChange(next);
  };

  const toggleEntry = (key: string) => {
    const target = entries.find((entry) => entry.key === key);
    if (!target) return;
    if (target.enabled && enabledColumns.length <= 1) return;
    onChange(
      entries.map((entry) => (entry.key === key ? { ...entry, enabled: !entry.enabled } : entry)),
    );
  };

  const handleSave = async () => {
    const cleanName = presetName.trim();
    if (!cleanName || enabledColumns.length === 0) return;
    setSaving(true);
    try {
      await onSavePreset(
        cleanName,
        enabledColumns.map((entry) => ({
          key: entry.key,
          header: entry.header.trim() || entry.key,
        })),
      );
      setPresetName('');
      setShowSaveRow(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pe-fob" data-testid="pe-field-order-builder">
      <div className="pe-fob-head">
        <div className="pe-fob-title-wrap">
          <span className="pe-subhead">导出字段（勾选启用 · 拖拽排序）</span>
          <span className="pe-mono pe-count-tag">
            {enabledColumns.length}/{entries.length}
          </span>
        </div>

        <div className="pe-fob-actions">
          {!hidePresetSelect ? (
            <select
              className="wb-select pe-compact-input"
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
          ) : null}

          <button
            type="button"
            className="wb-btn pe-btn-xs"
            onClick={() => onChange(buildFieldEntriesFromPreset(ALL_COLUMN_OPTIONS.slice(0, 17)))}
          >
            标准 17 列
          </button>

          <button
            type="button"
            className="wb-btn pe-btn-xs"
            onClick={() => onChange(entries.map((entry) => ({ ...entry, enabled: true })))}
          >
            全选
          </button>

          <button
            type="button"
            className="wb-btn pe-btn-xs"
            onClick={() => setShowSaveRow((prev) => !prev)}
          >
            {showSaveRow ? '收起' : '+ 存为列预设'}
          </button>
        </div>
      </div>

      {showSaveRow ? (
        <div className="pe-fob-preset-row">
          <input
            type="text"
            className="wb-input pe-compact-input"
            placeholder="输入新列模板名称保存顺序..."
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
          />
          <button
            type="button"
            className="wb-btn wb-btn-primary pe-btn-xs"
            disabled={saving || !presetName.trim() || enabledColumns.length === 0}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中' : '保存'}
          </button>
        </div>
      ) : null}

      <div className="pe-fob-strip" data-testid="pe-fob-single-row">
        {entries.map((entry, idx) => (
          <div
            key={entry.key}
            draggable
            data-testid={`pe-drag-item-${entry.key}`}
            onDragStart={(e) => {
              setDragIndex(idx);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', entry.key);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (dragOverIndex !== idx) setDragOverIndex(idx);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragIndex !== null && dragIndex !== idx) {
                moveItem(dragIndex, idx);
              }
              setDragIndex(null);
              setDragOverIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setDragOverIndex(null);
            }}
            className={`pe-fob-card ${entry.enabled ? '' : 'is-disabled'} ${
              dragIndex === idx ? 'is-dragging' : ''
            } ${dragOverIndex === idx ? 'is-drag-over' : ''}`}
          >
            <input
              type="checkbox"
              checked={entry.enabled}
              aria-label={`启用 ${entry.header}`}
              onMouseDown={(e) => e.stopPropagation()}
              onChange={() => toggleEntry(entry.key)}
            />
            <span className="pe-fob-card-label">{entry.header}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
