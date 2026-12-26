import { useState, type ReactElement } from 'react';
import type { LibraryPageRecord } from './library-api.js';
import {
  DEFAULT_QUICK_IMPORT_MAX_COUNT,
  DEFAULT_QUICK_IMPORT_RECENT_DAYS,
  type WatchGroupRecord,
} from './library-group-import-api.js';
import { IconAlert, IconClose, PlatformBadgeIcon } from './library-icons.js';

export interface LibraryGroupEditorModalProps {
  readonly mode: 'create' | 'edit';
  readonly group: WatchGroupRecord | null;
  readonly initialPageIds: readonly string[];
  readonly dirPages: readonly LibraryPageRecord[];
  readonly onSave: (input: {
    readonly name: string;
    readonly pageIds: readonly string[];
    readonly recentDays: number;
    readonly maxCount: number;
  }) => Promise<void>;
  readonly onRebindMember?: (groupId: string, pageId: string) => Promise<void>;
  readonly onDelete?: (groupId: string) => Promise<void>;
  readonly onClose: () => void;
}

export function LibraryGroupEditorModal({
  mode,
  group,
  initialPageIds,
  dirPages,
  onSave,
  onRebindMember,
  onDelete,
  onClose,
}: LibraryGroupEditorModalProps): ReactElement {
  const [name, setName] = useState(group?.name ?? '');
  const [recentDays, setRecentDays] = useState(
    group?.recentDays ?? DEFAULT_QUICK_IMPORT_RECENT_DAYS,
  );
  const [maxCount, setMaxCount] = useState(group?.maxCount ?? DEFAULT_QUICK_IMPORT_MAX_COUNT);
  const [memberIds, setMemberIds] = useState<string[]>(() =>
    group ? group.members.map((m) => m.pageId) : [...initialPageIds],
  );
  const [searchText, setSearchText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const pagesById = new Map(dirPages.map((p) => [p.id, p]));
  const memberMetaById = new Map((group?.members ?? []).map((m) => [m.pageId, m]));
  const selectedSet = new Set(memberIds);

  const q = searchText.trim().toLowerCase();
  const availableToAdd = dirPages.filter((p) => {
    if (selectedSet.has(p.id)) return false;
    if (!q) return true;
    return (
      p.pageName.toLowerCase().includes(q) ||
      p.pageNameZh.toLowerCase().includes(q) ||
      p.pageUrl.toLowerCase().includes(q)
    );
  });

  const moveMember = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= memberIds.length) return;
    setMemberIds((prev) => {
      const copy = [...prev];
      const item = copy[idx];
      const swap = copy[nextIdx];
      if (!item || !swap) return prev;
      copy[idx] = swap;
      copy[nextIdx] = item;
      return copy;
    });
  };

  const removeMember = (pid: string) => {
    setMemberIds((prev) => prev.filter((id) => id !== pid));
  };

  const addMember = (pid: string) => {
    setMemberIds((prev) => (prev.includes(pid) ? prev : [...prev, pid]));
  };

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入常导组名称');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave({
        name: trimmed,
        pageIds: memberIds,
        recentDays: Math.max(1, Math.min(3650, Math.trunc(recentDays) || 7)),
        maxCount: Math.max(1, Math.min(2000, Math.trunc(maxCount) || 30)),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!group || !onDelete) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onDelete(group.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="pl-modal-backdrop"
      data-testid="pl-group-editor-modal"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? '新建常导组' : '编辑常导组'}
    >
      <div className="pl-modal pl-qi-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pl-modal-head">
          <div>
            <h3>
              {mode === 'create' ? '新建常导组（仅存本机）' : `管理常导组 · ${group?.name ?? ''}`}
            </h3>
            <div className="pl-subline" style={{ marginTop: 2 }}>
              按当前账号与目录隔离；删除或改名不影响专页、子表、关注、收藏或已冻结任务。
            </div>
          </div>
          <button type="button" className="pl-btn pl-btn-ghost pl-btn-icon" onClick={onClose}>
            <IconClose />
          </button>
        </div>

        <div
          className="pl-modal-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <div className="pl-qi-form-row">
            <label style={{ flex: 1 }}>
              <span className="pl-field-label">常导组名称</span>
              <input
                type="text"
                className="pl-input"
                data-testid="pl-group-name-input"
                placeholder="例如：每天看 / 重点竞品"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label style={{ width: 112 }}>
              <span className="pl-field-label">默认近 N 天</span>
              <input
                type="number"
                className="pl-input"
                data-testid="pl-group-recent-days-input"
                min={1}
                max={3650}
                value={recentDays}
                onChange={(e) => setRecentDays(Number(e.target.value) || 7)}
              />
            </label>
            <label style={{ width: 122 }}>
              <span className="pl-field-label">每页最多条数</span>
              <input
                type="number"
                className="pl-input"
                data-testid="pl-group-max-count-input"
                min={1}
                max={2000}
                value={maxCount}
                onChange={(e) => setMaxCount(Number(e.target.value) || 30)}
              />
            </label>
          </div>

          <div>
            <div className="pl-field-label" style={{ marginBottom: 6 }}>
              组成员顺序（已选 {memberIds.length} 页）
            </div>
            <div className="pl-qi-member-list" data-testid="pl-group-editor-members">
              {memberIds.length === 0 ? (
                <div className="pl-muted-note">尚未加入专页，可从下方列表添加。</div>
              ) : (
                memberIds.map((pid, idx) => {
                  const live = pagesById.get(pid);
                  const meta = memberMetaById.get(pid);
                  const label =
                    live?.pageName ||
                    live?.pageNameZh ||
                    meta?.snapshotPageName ||
                    `已移除专页 (${pid})`;
                  const needsReview = meta && meta.status !== 'valid';
                  return (
                    <div key={pid} className="pl-qi-member-row">
                      <span className="pl-qi-order-badge">{idx + 1}</span>
                      <PlatformBadgeIcon
                        platform={live?.platform ?? meta?.snapshotPlatform ?? 'facebook'}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="pl-qi-member-title">{label}</div>
                        {needsReview ? (
                          <div className="pl-state-warn" style={{ fontSize: 11.5 }}>
                            <IconAlert /> {meta.statusReason}
                          </div>
                        ) : null}
                      </div>
                      {needsReview &&
                      group &&
                      onRebindMember &&
                      (meta.status === 'rebound' || meta.status === 'source_changed') ? (
                        <button
                          type="button"
                          className="pl-btn pl-btn-sm"
                          data-testid={`pl-group-rebind-${pid}`}
                          onClick={() => void onRebindMember(group.id, pid)}
                        >
                          确认新绑定
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm pl-btn-ghost"
                        disabled={idx === 0}
                        onClick={() => moveMember(idx, -1)}
                      >
                        上移
                      </button>
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm pl-btn-ghost"
                        disabled={idx === memberIds.length - 1}
                        onClick={() => moveMember(idx, 1)}
                      >
                        下移
                      </button>
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm pl-btn-ghost"
                        data-testid={`pl-group-remove-${pid}`}
                        onClick={() => removeMember(pid)}
                      >
                        移除
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div>
            <div className="pl-field-label" style={{ marginBottom: 6 }}>
              添加目录内专页
            </div>
            <input
              type="text"
              className="pl-input"
              placeholder="搜索专页名或链接加入该组…"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
            <div className="pl-qi-member-list" style={{ maxHeight: 150, marginTop: 6 }}>
              {availableToAdd.slice(0, 40).map((p) => (
                <div key={p.id} className="pl-qi-member-row">
                  <PlatformBadgeIcon platform={p.platform} />
                  <span
                    style={{
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {p.pageName || p.pageNameZh || `行 ${p.sheetRowNumber}`}
                  </span>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid={`pl-group-add-${p.id}`}
                    onClick={() => addMember(p.id)}
                  >
                    + 加入
                  </button>
                </div>
              ))}
              {availableToAdd.length === 0 ? (
                <div className="pl-muted-note">无更多可添加的目录专页</div>
              ) : null}
            </div>
          </div>

          {error ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-group-editor-error">
              <IconAlert /> {error}
            </div>
          ) : null}
        </div>

        <div className="pl-modal-foot" style={{ justifyContent: 'space-between' }}>
          <div>
            {mode === 'edit' && group && onDelete ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="pl-group-delete-btn"
                disabled={saving}
                onClick={() => void handleDelete()}
              >
                {confirmDelete ? '再次点击确认删除常导组（不删数据）' : '删除常导组'}
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="pl-btn" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-group-save-btn"
              disabled={saving}
              onClick={() => void handleSubmit()}
            >
              {saving ? '保存中…' : '保存常导组'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
