import { useEffect, useState, type ReactElement } from 'react';
import type { LibraryDirectoryRecord, LibraryKind } from './library-api.js';
import { IconClose } from './library-icons.js';

export interface LibraryAddLibraryModalProps {
  readonly open: boolean;
  readonly editingLibrary?: LibraryDirectoryRecord | null;
  readonly onClose: () => void;
  readonly onCreateLibrary: (input: {
    readonly kind: LibraryKind;
    readonly name: string;
    readonly spreadsheetUrl: string;
  }) => Promise<void>;
  readonly onUpdateLibrary?: (input: {
    readonly directoryId: string;
    readonly name: string;
    readonly spreadsheetUrl: string;
  }) => Promise<void>;
}

export function LibraryAddLibraryModal({
  open,
  editingLibrary = null,
  onClose,
  onCreateLibrary,
  onUpdateLibrary,
}: LibraryAddLibraryModalProps): ReactElement | null {
  const isEditMode = editingLibrary !== null;
  const [kind, setKind] = useState<LibraryKind>('post_list');
  const [name, setName] = useState('');
  const [spreadsheetUrl, setSpreadsheetUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editingLibrary) {
      setKind(editingLibrary.libraryKind === 'post_list' ? 'post_list' : 'directory');
      setName(editingLibrary.name);
      setSpreadsheetUrl(editingLibrary.spreadsheetUrl || '');
    } else {
      setKind('post_list');
      setName('');
      setSpreadsheetUrl('');
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, editingLibrary, onClose]);

  if (!open) return null;

  const urlLower = spreadsheetUrl.toLowerCase();
  const urlChangedInEdit =
    isEditMode && spreadsheetUrl.trim() !== (editingLibrary.spreadsheetUrl || '').trim();
  const autoHint = isEditMode
    ? urlChangedInEdit
      ? '将仅更新本地绑定，不改写云端表格；如需拉取新表请点「读表到本机」'
      : '可直接修改表格链接或 #gid= 参数'
    : urlLower.includes('post') || urlLower.includes('sub')
      ? '已识别为纯贴文表结构（建议选「纯贴文库」）'
      : urlLower.trim()
        ? '已识别为专页汇总母表结构（建议选「专页目录库」）'
        : '粘贴 Google Sheet URL 后将自动识别表结构';

  const handleUrlChange = (nextUrl: string) => {
    setSpreadsheetUrl(nextUrl);
    if (isEditMode) return;
    const lower = nextUrl.toLowerCase();
    if (lower.includes('post') || lower.includes('sub')) {
      setKind('post_list');
    } else if (lower.includes('docs.google.com/spreadsheets')) {
      setKind('directory');
    }
  };

  const handleSubmit = async () => {
    const cleanName = name.trim();
    const cleanUrl = spreadsheetUrl.trim();
    if (isEditMode) {
      if (!cleanName) {
        setError('请输入库名称');
        return;
      }
      if (kind === 'directory' && !cleanUrl) {
        setError('专页目录库必须保留 Google 表格链接');
        return;
      }
      if (!onUpdateLibrary) return;
      setSubmitting(true);
      setError(null);
      try {
        await onUpdateLibrary({
          directoryId: editingLibrary.id,
          name: cleanName,
          spreadsheetUrl: cleanUrl,
        });
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!cleanName && kind === 'post_list') {
      setError('请输入纯贴文库名称');
      return;
    }
    if (kind === 'directory' && !cleanUrl) {
      setError('专页目录库请粘贴 Google 表格母表链接');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreateLibrary({
        kind,
        name: cleanName || '新建专页目录库',
        spreadsheetUrl: cleanUrl,
      });
      setName('');
      setSpreadsheetUrl('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-add-library-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="pl-modal pl-add-lib-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEditMode ? '编辑贴文库' : '添加或新建贴文库'}
      >
        <div className="pl-modal-head">
          <div>
            <h2 className="pl-modal-title">{isEditMode ? '编辑贴文库' : '添加 / 新建贴文库'}</h2>
            <div className="pl-modal-sub">
              {isEditMode
                ? '修改库显示名称或绑定的 Google 表格链接（保留本机已有缓存、收藏与阅读记录）'
                : '统一支持「专页目录库（含专页列表与导新）」与「纯贴文库（直达贴文浏览与采集）」'}
            </div>
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-icon"
            data-testid="pl-add-lib-close-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body">
          {isEditMode ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                color: 'var(--pl-text-2)',
              }}
            >
              <span style={{ fontWeight: 600 }}>库形态</span>
              <span className="pl-nav-lib-type" style={{ fontSize: 11.5, padding: '2px 8px' }}>
                {kind === 'post_list' ? '纯贴文库' : '专页目录库'}
              </span>
              {editingLibrary.sheetName ? (
                <span style={{ color: 'var(--pl-muted)' }}>工作表：{editingLibrary.sheetName}</span>
              ) : null}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--pl-text-2)' }}>
                1. 选择库形态
              </label>
              <div className="pl-lib-type-grid">
                <button
                  type="button"
                  className={`pl-lib-type-opt ${kind === 'directory' ? 'is-active' : ''}`}
                  data-testid="pl-add-lib-type-directory"
                  onClick={() => setKind('directory')}
                >
                  <strong style={{ fontSize: 13 }}>专页目录库</strong>
                  <span style={{ fontSize: 11.5, color: 'var(--pl-text-2)' }}>
                    绑定母表，含「贴文 + 专页列表 + 常导组」
                  </span>
                </button>
                <button
                  type="button"
                  className={`pl-lib-type-opt ${kind === 'post_list' ? 'is-active' : ''}`}
                  data-testid="pl-add-lib-type-postlist"
                  onClick={() => setKind('post_list')}
                >
                  <strong style={{ fontSize: 13 }}>纯贴文库</strong>
                  <span style={{ fontSize: 11.5, color: 'var(--pl-text-2)' }}>
                    如「自己收集高赞贴」，直进贴文流无专页列表
                  </span>
                </button>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label
              htmlFor="pl-add-lib-name-input"
              style={{ fontSize: 12, fontWeight: 600, color: 'var(--pl-text-2)' }}
            >
              {isEditMode ? '1. 库名称' : '2. 库名称'}
            </label>
            <input
              id="pl-add-lib-name-input"
              type="text"
              className="pl-input"
              data-testid="pl-add-lib-name-input"
              placeholder={kind === 'post_list' ? '例如：自己收集高赞贴' : '例如：海外爆款专页库'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 12,
                flexWrap: 'wrap',
              }}
            >
              <label
                htmlFor="pl-add-lib-url-input"
                style={{ fontWeight: 600, color: 'var(--pl-text-2)' }}
              >
                {isEditMode ? '2. ' : '3. '}绑定 Google 表格链接（
                {kind === 'post_list' ? '可选，纯本地自建可留空' : '必填'}）
              </label>
              <span style={{ color: 'var(--pl-green)', fontSize: 11.5 }}>{autoHint}</span>
            </div>
            <input
              id="pl-add-lib-url-input"
              type="text"
              className="pl-input"
              data-testid="pl-add-lib-url-input"
              placeholder="https://docs.google.com/spreadsheets/d/...#gid=..."
              value={spreadsheetUrl}
              onChange={(e) => handleUrlChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>

          {error ? <div className="pl-banner pl-banner-err">{error}</div> : null}
        </div>

        <div className="pl-modal-foot">
          <button type="button" className="pl-btn" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="pl-btn pl-btn-primary"
            data-testid="pl-add-lib-submit-btn"
            disabled={submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? isEditMode
                ? '保存中…'
                : '创建中…'
              : isEditMode
                ? '保存修改'
                : '创建并打开库'}
          </button>
        </div>
      </div>
    </div>
  );
}
