import { useEffect, useState, type ReactElement } from 'react';
import {
  type CollectionFolderRecord,
  type CollectionItemSummaryRecord,
} from './library-collections-api.js';
import { IconClose } from './library-icons.js';

export interface LibraryCollectionFolderModalProps {
  readonly mode: 'assign' | 'manage';
  readonly item?: CollectionItemSummaryRecord | null;
  readonly folders: readonly CollectionFolderRecord[];
  readonly onClose: () => void;
  readonly onCreateFolder: (name: string) => Promise<CollectionFolderRecord | null>;
  readonly onRenameFolder: (
    folderId: string,
    name: string,
  ) => Promise<CollectionFolderRecord | null>;
  readonly onDeleteFolder: (folderId: string) => Promise<boolean>;
  readonly onSetMembership: (
    folderId: string,
    itemId: string,
    member: boolean,
  ) => Promise<CollectionItemSummaryRecord | null>;
  readonly onNotify: (msg: string) => void;
}

export function LibraryCollectionFolderModal({
  mode,
  item = null,
  folders,
  onClose,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onSetMembership,
  onNotify,
}: LibraryCollectionFolderModalProps): ReactElement {
  const [newName, setNewName] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const memberSet = new Set(item?.folderIds ?? []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      setErrorMsg('请输入收藏夹名称');
      return;
    }
    setBusyId('__create__');
    setErrorMsg(null);
    try {
      const created = await onCreateFolder(trimmed);
      setNewName('');
      if (created) {
        if (mode === 'assign' && item) {
          await onSetMembership(created.id, item.id, true);
          onNotify(`已新建收藏夹「${created.name}」并归入`);
        } else {
          onNotify(`已新建收藏夹「${created.name}」`);
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleMember = async (folder: CollectionFolderRecord, nextMember: boolean) => {
    if (!item || busyId) return;
    setBusyId(folder.id);
    setErrorMsg(null);
    try {
      await onSetMembership(folder.id, item.id, nextMember);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRenameSave = async (folderId: string) => {
    const trimmed = renameText.trim();
    if (!trimmed) {
      setErrorMsg('收藏夹名称不能为空');
      return;
    }
    setBusyId(folderId);
    setErrorMsg(null);
    try {
      const updated = await onRenameFolder(folderId, trimmed);
      if (updated) {
        setRenamingId(null);
        setRenameText('');
        onNotify(`已重命名为「${updated.name}」`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (folder: CollectionFolderRecord) => {
    setBusyId(folder.id);
    setErrorMsg(null);
    try {
      const ok = await onDeleteFolder(folder.id);
      if (ok) {
        setConfirmDeleteId(null);
        onNotify(`已删除夹「${folder.name}」（收藏内容全部保留）`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="pl-backdrop"
      data-testid="plc-folder-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal"
        style={{ width: 'min(480px, 92vw)' }}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'assign' ? '归入收藏夹' : '管理收藏夹'}
      >
        <div className="pl-modal-head">
          <div>
            <h3 className="pl-modal-title">{mode === 'assign' ? '归入收藏夹' : '管理收藏夹'}</h3>
            <div className="pl-modal-sub">
              {mode === 'assign'
                ? '同一条收藏可同时归入多个夹；不会改变原收藏时间'
                : '删除收藏夹仅移出分类，保留所有收藏内容'}
            </div>
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-icon"
            data-testid="plc-folder-modal-close"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              className="plc-search-input"
              style={{ flex: 1, width: 'auto' }}
              data-testid="plc-folder-new-input"
              placeholder="输入新收藏夹名称（如：开场钩子、金句库）"
              value={newName}
              maxLength={40}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreate();
              }}
            />
            <button
              type="button"
              className="pl-btn pl-btn-primary pl-btn-sm"
              data-testid="plc-folder-new-submit"
              disabled={busyId !== null}
              onClick={() => void handleCreate()}
            >
              {mode === 'assign' ? '新建并归入' : '新建夹'}
            </button>
          </div>

          {errorMsg ? (
            <div className="pl-banner pl-banner-warn" data-testid="plc-folder-modal-error">
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <div className="plc-folder-modal-list" data-testid="plc-folder-modal-list">
            {folders.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--pl-muted)', padding: '12px 4px' }}>
                当前目录还没有收藏夹，可在上方直接新建。
              </div>
            ) : (
              folders.map((folder) => {
                const isMember = memberSet.has(folder.id);
                const isRenaming = renamingId === folder.id;
                const isConfirmDel = confirmDeleteId === folder.id;
                return (
                  <div
                    key={folder.id}
                    className="plc-folder-row"
                    data-testid={`plc-folder-row-${folder.id}`}
                  >
                    {mode === 'assign' && item ? (
                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flex: 1,
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          data-testid={`plc-folder-check-${folder.id}`}
                          checked={isMember}
                          disabled={busyId !== null}
                          onChange={(e) => void handleToggleMember(folder, e.target.checked)}
                        />
                        <span>{folder.name}</span>
                        <span style={{ fontSize: 11, color: 'var(--pl-muted)' }}>
                          ({folder.itemCount})
                        </span>
                      </label>
                    ) : isRenaming ? (
                      <div style={{ display: 'flex', gap: 6, flex: 1 }}>
                        <input
                          type="text"
                          className="plc-search-input"
                          style={{ flex: 1, width: 'auto' }}
                          data-testid={`plc-folder-rename-input-${folder.id}`}
                          value={renameText}
                          maxLength={40}
                          onChange={(e) => setRenameText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleRenameSave(folder.id);
                            if (e.key === 'Escape') {
                              setRenamingId(null);
                              setRenameText('');
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="pl-btn pl-btn-primary pl-btn-sm"
                          data-testid={`plc-folder-rename-save-${folder.id}`}
                          disabled={busyId !== null}
                          onClick={() => void handleRenameSave(folder.id)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn-ghost pl-btn-sm"
                          onClick={() => {
                            setRenamingId(null);
                            setRenameText('');
                          }}
                        >
                          取消
                        </button>
                      </div>
                    ) : isConfirmDel ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
                        <span style={{ fontSize: 12, color: 'var(--pl-danger)', flex: 1 }}>
                          确认删除「{folder.name}」？（收藏内容全部保留）
                        </span>
                        <button
                          type="button"
                          className="pl-btn pl-btn-sm"
                          style={{ borderColor: 'var(--pl-danger)', color: 'var(--pl-danger)' }}
                          data-testid={`plc-folder-delete-confirm-${folder.id}`}
                          disabled={busyId !== null}
                          onClick={() => void handleDelete(folder)}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn-ghost pl-btn-sm"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
                          <span>{folder.name}</span>
                          <span style={{ fontSize: 11, color: 'var(--pl-muted)' }}>
                            当前类型 {folder.itemCount} 条
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="pl-btn pl-btn-ghost pl-btn-sm"
                            data-testid={`plc-folder-rename-btn-${folder.id}`}
                            onClick={() => {
                              setRenamingId(folder.id);
                              setRenameText(folder.name);
                              setConfirmDeleteId(null);
                            }}
                          >
                            改名
                          </button>
                          <button
                            type="button"
                            className="pl-btn pl-btn-ghost pl-btn-sm"
                            data-testid={`plc-folder-delete-btn-${folder.id}`}
                            onClick={() => {
                              setConfirmDeleteId(folder.id);
                              setRenamingId(null);
                            }}
                          >
                            删除夹
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="pl-modal-foot">
          <span style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>仅存本机，不写入表格</span>
          <button type="button" className="pl-btn pl-btn-sm" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
