import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { getClient } from './types.js';
import { buildLibraryThumbUrl, platformDisplayName } from './library-api.js';
import {
  buildCollectionAssetUrl,
  buildCollectionVisualThumbUrl,
  formatCollectionDate,
  type CollectionItemDetailRecord,
  type CollectionItemSummaryRecord,
  type SaveCopyClipApiInput,
  type SaveCopyClipApiResult,
  type SaveVisualApiInput,
  type SaveVisualApiResult,
} from './library-collections-api.js';
import {
  captureScopedFieldSelection,
  sha256HexUtf8,
  type FieldSelectionState,
} from './library-selection-utils.js';
import { IconClose, IconCopy, IconExternalLink, IconImagePlaceholder } from './library-icons.js';

export interface LibraryCollectionDetailModalProps {
  readonly item: CollectionItemDetailRecord;
  readonly accountScopePrefix: string | null;
  readonly onClose: () => void;
  readonly onUpdateNote: (itemId: string, note: string) => Promise<CollectionItemSummaryRecord>;
  readonly onDeleteItem: (itemId: string) => Promise<unknown>;
  readonly onOpenFolders: (item: CollectionItemSummaryRecord) => void;
  readonly onLocateSource: (item: CollectionItemDetailRecord) => void;
  readonly onSaveCopyClip: (
    input: Omit<SaveCopyClipApiInput, 'directoryId'>,
  ) => Promise<SaveCopyClipApiResult | null>;
  readonly onSaveVisualItem: (
    input: Omit<SaveVisualApiInput, 'directoryId'>,
  ) => Promise<SaveVisualApiResult | null>;
  readonly onNotify: (msg: string) => void;
}

export function LibraryCollectionDetailModal({
  item,
  accountScopePrefix,
  onClose,
  onUpdateNote,
  onDeleteItem,
  onOpenFolders,
  onLocateSource,
  onSaveCopyClip,
  onSaveVisualItem,
  onNotify,
}: LibraryCollectionDetailModalProps): ReactElement {
  const [noteText, setNoteText] = useState(item.note);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteSavedHint, setNoteSavedHint] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [localCopyOpen, setLocalCopyOpen] = useState(false);
  const [rightsChecked, setRightsChecked] = useState(false);
  const [upgradingVisual, setUpgradingVisual] = useState(false);
  const [liveSel, setLiveSel] = useState<FieldSelectionState>({ kind: 'none' });
  const [savingLiveClip, setSavingLiveClip] = useState(false);
  const liveFieldWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setNoteText(item.note);
    setImgFailed(false);
    setConfirmDeleteOpen(false);
    setLocalCopyOpen(false);
    setRightsChecked(false);
    setLiveSel({ kind: 'none' });
  }, [
    item.id,
    item.note,
    item.visualSourceChanged,
    item.visualStorageKind,
    item.updatedAtMs,
    item.currentFieldText,
  ]);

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

  const savedCopyText =
    item.itemType === 'copy'
      ? item.snapshotFullText !== null
        ? item.isFullField
          ? item.snapshotFullText
          : item.snapshotFullText.slice(item.startOffset, item.endOffset)
        : item.excerptText
      : item.excerptText;

  const refreshLiveSelection = useCallback(() => {
    if (!item.sourceField || !item.currentFieldText) {
      setLiveSel({ kind: 'none' });
      return;
    }
    const next = captureScopedFieldSelection(liveFieldWrapRef.current, {
      [item.sourceField]: item.currentFieldText,
    });
    setLiveSel((prev) => {
      if (next.kind === 'none') {
        if (prev.kind === 'valid') {
          return {
            kind: 'invalid',
            message: '原选区已失效，请重新划选后再收藏选段（如需收藏整段请点击「另存当前全文」）',
          };
        }
        if (prev.kind === 'invalid') {
          return prev;
        }
      }
      return next;
    });
  }, [item.sourceField, item.currentFieldText]);

  useEffect(() => {
    document.addEventListener('selectionchange', refreshLiveSelection);
    return () => document.removeEventListener('selectionchange', refreshLiveSelection);
  }, [refreshLiveSelection]);

  const handleSaveNote = async () => {
    if (noteText === item.note || noteSaving) return;
    setNoteSaving(true);
    try {
      await onUpdateNote(item.id, noteText);
      setNoteSavedHint('备注已保存');
      setTimeout(() => setNoteSavedHint(null), 1800);
    } catch (err) {
      onNotify(`保存备注失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setNoteSaving(false);
    }
  };

  const needsDeleteConfirm =
    item.note.trim().length > 0 ||
    item.visualStorageKind === 'local_copy' ||
    item.folderIds.length > 1;

  const handleRequestDelete = async () => {
    if (needsDeleteConfirm && !confirmDeleteOpen) {
      setConfirmDeleteOpen(true);
      return;
    }
    setDeleting(true);
    try {
      await onDeleteItem(item.id);
      onNotify('已取消该条收藏');
      onClose();
    } catch (err) {
      onNotify(`取消收藏失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleCopy = async (label: string, text: string) => {
    if (!text) return;
    await getClient().copyText(text);
    onNotify(`已复制${label}`);
  };

  const handleUpgradeLocalCopy = async () => {
    if (!rightsChecked || upgradingVisual) return;
    setUpgradingVisual(true);
    try {
      const res = await onSaveVisualItem({
        sourceRecordId: item.sourceRecordId,
        upgradeItemId: item.id,
        ...(item.visualIdentity ? { expectedVisualIdentity: item.visualIdentity } : {}),
        ...(item.collectedAtMs > 0 ? { expectedCollectedAtMs: item.collectedAtMs } : {}),
        saveLocalCopy: true,
        rightsConfirmed: true,
      });
      if (res) {
        onNotify(
          res.localCopySaved
            ? '已另存为本机独立副本'
            : res.localCopyError || '本机副本保存未完成（仍保留来源引用）',
        );
        setLocalCopyOpen(false);
        setRightsChecked(false);
      }
    } catch (err) {
      // Clear stale confirmation immediately on conflict/deleted/changed so user must re-confirm after refresh!
      setLocalCopyOpen(false);
      setRightsChecked(false);
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setUpgradingVisual(false);
    }
  };

  const handleClipCurrentVersion = async (intent: 'selection_or_full' | 'explicit_full') => {
    if (!item.sourceField || !item.currentFieldText || savingLiveClip) return;
    const latest = captureScopedFieldSelection(liveFieldWrapRef.current, {
      [item.sourceField]: item.currentFieldText,
    });

    if (intent === 'selection_or_full') {
      // Strict guard: whitespace-only, cross-field, or lost/invalid selection NEVER silently degrades to full-field!
      if (
        latest.kind === 'whitespace_only' ||
        latest.kind === 'cross_field' ||
        latest.kind === 'invalid'
      ) {
        setLiveSel(latest);
        onNotify(latest.message);
        return;
      }
      if (
        liveSel.kind === 'whitespace_only' ||
        liveSel.kind === 'cross_field' ||
        liveSel.kind === 'invalid'
      ) {
        onNotify(liveSel.message);
        return;
      }
      if (liveSel.kind === 'valid' && latest.kind !== 'valid') {
        const lostState: FieldSelectionState = {
          kind: 'invalid',
          message: '原选区已失效，已拦截提交以防误存全文，请重新划选（或点「另存当前全文」）',
        };
        setLiveSel(lostState);
        onNotify(lostState.message);
        return;
      }
    }

    const useSel =
      intent === 'selection_or_full' &&
      latest.kind === 'valid' &&
      latest.field === item.sourceField;
    setSavingLiveClip(true);
    try {
      const res = await onSaveCopyClip({
        sourceRecordId: item.sourceRecordId,
        sourceField: item.sourceField,
        isFullField: !useSel,
        ...(useSel
          ? {
              startOffset: latest.startOffset,
              endOffset: latest.endOffset,
              selectedText: latest.selectedText,
            }
          : {}),
        expectedContentHash: sha256HexUtf8(item.currentFieldText),
      });
      if (res) {
        setLiveSel({ kind: 'none' });
        onNotify(
          res.alreadyExisted
            ? '当前版本内容已在「我的收藏」中'
            : useSel
              ? `已按当前版收藏选段（${latest.charCount} 字，旧版原句保持不变）`
              : '已按当前版本另存为一条新收藏（旧版原句保持不变）',
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLiveClip(false);
    }
  };

  // Resolve image URL:
  // - local_copy ALWAYS loads from local collection-assets endpoint (0 upstream fetches)
  // - visual source_ref ALWAYS loads from item-bound visual-thumb (cached bytes for saved cover A ONLY; NEVER impersonates new cover B!)
  // - copy/post items show live post cover preview if available
  const visualImgUrl =
    item.itemType === 'visual'
      ? item.visualStorageKind === 'local_copy' && item.assetId && item.assetAvailable
        ? buildCollectionAssetUrl(item.assetId, accountScopePrefix)
        : item.hasVisualSource && !item.directoryArchived
          ? buildCollectionVisualThumbUrl(item.id, accountScopePrefix)
          : null
      : item.currentLivePostExists && item.currentLiveHasThumb && !item.directoryArchived
        ? buildLibraryThumbUrl('post', item.sourceRecordId, accountScopePrefix)
        : null;

  const isLegacyNoSnapshot = item.originKind === 'legacy_no_snapshot';

  return (
    <div
      className="pl-backdrop"
      data-testid="plc-detail-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal plc-detail-modal"
        role="dialog"
        aria-modal="true"
        aria-label="收藏详情"
      >
        <div className="pl-modal-head">
          <div>
            <h2 className="pl-modal-title">
              {item.itemType === 'copy'
                ? `文案收藏 · ${item.sourceFieldLabel || '文案'}`
                : item.itemType === 'visual'
                  ? '画面收藏'
                  : '整贴收藏'}
            </h2>
            <div className="pl-modal-sub">
              {platformDisplayName(item.platform)} · {item.pageName || '未知专页'}
              {item.historicalRowNumber ? ` · 收藏时第 ${item.historicalRowNumber} 行` : ''}
              {item.exactPostId ? ` · ${item.exactPostId}` : ''}
            </div>
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-icon"
            data-testid="plc-detail-close"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="plc-detail-body">
          {/* Left column: visual + source meta + folders + actions */}
          <div className="plc-detail-left">
            <div className="plc-visual-frame" data-testid="plc-detail-visual">
              {visualImgUrl && !imgFailed ? (
                <img
                  src={visualImgUrl}
                  alt={item.exactPostId || item.id}
                  onError={() => setImgFailed(true)}
                />
              ) : (
                <div className="plc-visual-fallback">
                  <IconImagePlaceholder />
                  <div style={{ marginTop: 6 }}>
                    {item.visualStorageKind === 'local_copy'
                      ? '本机图片副本已缺失'
                      : item.visualSourceChanged
                        ? '原贴封面已换图，原收藏画面缓存不可用（不会冒充新封面）'
                        : '来源缩略图不可用（不发起远端下载）'}
                  </div>
                </div>
              )}
            </div>

            <div className="plc-badge-row">
              {item.itemType === 'visual' ? (
                <span
                  className={`plc-pill ${item.visualStorageKind === 'local_copy' ? 'plc-pill-teal' : 'plc-pill-muted'}`}
                  data-testid="plc-detail-storage-badge"
                >
                  {item.visualStorageKind === 'local_copy'
                    ? '本机独立副本'
                    : '来源引用 · 缓存可能失效'}
                </span>
              ) : null}
              {item.visualSourceChanged ? (
                <span
                  className="plc-pill plc-pill-amber"
                  data-testid="plc-detail-visual-changed-badge"
                >
                  原贴已换图
                </span>
              ) : null}
              {isLegacyNoSnapshot ? (
                <span className="plc-pill plc-pill-amber" data-testid="plc-detail-legacy-badge">
                  旧收藏 · 无当时快照
                </span>
              ) : null}
              {item.directoryArchived ? (
                <span className="plc-pill plc-pill-amber">已归档目录</span>
              ) : null}
              {item.sourceStatus !== 'available' ? (
                <span className="plc-pill plc-pill-amber" data-testid="plc-detail-source-status">
                  {item.sourceStatus === 'needs_check' ? '来源待核对' : '原贴已不可用'}
                </span>
              ) : null}
            </div>

            <div className="plc-meta-kv">
              <span className="plc-meta-k">收藏时间</span>
              <span className="plc-meta-v">{formatCollectionDate(item.collectedAtMs)}</span>
              <span className="plc-meta-k">原贴发布</span>
              <span className="plc-meta-v">{item.publishedAtText || '—'}</span>
              <span className="plc-meta-k">精确 ID</span>
              <span className="plc-meta-v">{item.exactPostId || '—'}</span>
              <span className="plc-meta-k">来源状态</span>
              <span className="plc-meta-v">{item.sourceStatusMessage}</span>
            </div>

            {/* Folders */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 12, color: 'var(--pl-muted)' }}>所属收藏夹</span>
                {!item.directoryArchived ? (
                  <button
                    type="button"
                    className="pl-btn pl-btn-ghost pl-btn-sm"
                    data-testid="plc-detail-folders-btn"
                    onClick={() => onOpenFolders(item)}
                  >
                    归夹
                  </button>
                ) : null}
              </div>
              <div className="plc-card-folders">
                {item.folderNames.length > 0 ? (
                  item.folderNames.map((fn) => (
                    <span key={fn} className="plc-pill plc-pill-teal">
                      {fn}
                    </span>
                  ))
                ) : (
                  <span style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>未归夹</span>
                )}
              </div>
            </div>

            {/* Upgrade source_ref -> local_copy (blocked when live post cover changed A -> B) */}
            {item.itemType === 'visual' &&
            item.visualStorageKind !== 'local_copy' &&
            !item.directoryArchived &&
            item.currentLivePostExists &&
            !item.visualSourceChanged ? (
              <div>
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  style={{ width: '100%' }}
                  data-testid="plc-detail-upgrade-local-btn"
                  onClick={() => {
                    setLocalCopyOpen((v) => !v);
                    setRightsChecked(false);
                  }}
                >
                  另存为本机副本
                </button>
                {localCopyOpen ? (
                  <div className="pl-local-copy-confirm" style={{ marginTop: 8 }}>
                    <label className="pl-rights-check">
                      <input
                        type="checkbox"
                        data-testid="plc-detail-rights-checkbox"
                        checked={rightsChecked}
                        onChange={(e) => setRightsChecked(e.target.checked)}
                      />
                      <span>
                        我确认有权在本机留存该图片副本（
                        {item.currentLiveThumbAvailableInCache
                          ? '本机缓存已有此图，可直接留存'
                          : '仅复用本机缓存，不发起额外网络下载'}
                        ）
                      </span>
                    </label>
                    <button
                      type="button"
                      className="pl-btn pl-btn-primary pl-btn-sm"
                      data-testid="plc-detail-upgrade-local-confirm"
                      disabled={!rightsChecked || upgradingVisual}
                      onClick={() => void handleUpgradeLocalCopy()}
                    >
                      {upgradingVisual ? '保存中…' : '确认另存副本'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Primary navigation & danger actions */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 'auto' }}>
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                data-testid="plc-detail-locate-btn"
                disabled={!item.canLocateInLibrary}
                title={
                  item.canLocateInLibrary ? '在本地贴文库中定位原贴' : item.sourceStatusMessage
                }
                onClick={() => onLocateSource(item)}
              >
                {item.canLocateInLibrary
                  ? '查看库内原贴'
                  : item.sourceStatus === 'needs_check'
                    ? '来源待核对（已禁用跳转）'
                    : '原贴已不可用'}
              </button>
              {item.postUrl ? (
                <a
                  href={item.postUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="pl-btn pl-btn-ghost pl-btn-sm"
                  style={{ textDecoration: 'none', justifyContent: 'center' }}
                >
                  <IconExternalLink /> 打开外部原帖
                </a>
              ) : null}

              {confirmDeleteOpen ? (
                <div className="plc-delete-confirm" data-testid="plc-detail-delete-confirm">
                  <div>
                    取消这条收藏将同时清除：
                    {item.note.trim() ? ' 个人备注' : ''}
                    {item.visualStorageKind === 'local_copy' ? ' 本机副本引用' : ''}
                    {item.folderIds.length > 1 ? ` ${item.folderIds.length} 个夹的关联` : ''}
                    。确认取消吗？
                  </div>
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => setConfirmDeleteOpen(false)}
                    >
                      保留
                    </button>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      style={{ borderColor: 'var(--pl-danger)', color: 'var(--pl-danger)' }}
                      data-testid="plc-detail-delete-confirm-btn"
                      disabled={deleting}
                      onClick={() => void handleRequestDelete()}
                    >
                      {deleting ? '移除中…' : '确认取消收藏'}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="pl-btn pl-btn-ghost pl-btn-sm"
                  style={{ color: 'var(--pl-danger)' }}
                  data-testid="plc-detail-delete-btn"
                  disabled={deleting}
                  onClick={() => void handleRequestDelete()}
                >
                  取消这条收藏
                </button>
              )}
            </div>
          </div>

          {/* Right column: saved snapshot + context + current live diff + note */}
          <div className="plc-detail-right">
            {item.itemType === 'copy' ? (
              <>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div className="plc-badge-row">
                    <span className="plc-pill plc-pill-teal">收藏时</span>
                    <span className="plc-pill">{item.sourceFieldLabel}</span>
                    <span className="plc-pill">{item.isFullField ? '整字段' : '选段'}</span>
                  </div>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="plc-detail-copy-saved-btn"
                    onClick={() => void handleCopy('收藏时原文', savedCopyText)}
                  >
                    <IconCopy /> 复制收藏原文
                  </button>
                </div>

                <div className="plc-bigquote" data-testid="plc-detail-saved-text">
                  {savedCopyText}
                </div>

                {!item.isFullField && (item.contextBefore || item.contextAfter) ? (
                  <details className="plc-context-box" data-testid="plc-detail-context-details">
                    <summary>查看当时的上下文</summary>
                    <div className="plc-context-text">
                      <span>{item.contextBefore}</span>
                      <mark className="plc-context-hl">{savedCopyText}</mark>
                      <span>{item.contextAfter}</span>
                    </div>
                  </details>
                ) : null}

                {/* Current live field comparison */}
                {item.currentFieldText !== null ? (
                  <div
                    ref={liveFieldWrapRef}
                    className={`plc-live-compare ${item.sourceChanged ? 'is-changed' : ''}`}
                    data-testid="plc-detail-live-compare"
                    onMouseUp={refreshLiveSelection}
                    onKeyUp={refreshLiveSelection}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div className="plc-badge-row">
                        <span style={{ fontSize: 12, fontWeight: 600 }}>
                          当前{item.sourceFieldLabel}
                        </span>
                        {item.sourceChanged ? (
                          <span
                            className="plc-pill plc-pill-amber"
                            data-testid="plc-detail-diff-badge"
                          >
                            与收藏时不同
                          </span>
                        ) : (
                          <span className="plc-pill">与收藏时一致</span>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {item.sourceChanged && item.canLocateInLibrary ? (
                          <>
                            <button
                              type="button"
                              className={`pl-btn pl-btn-sm ${liveSel.kind === 'valid' ? 'pl-btn-clip-active' : ''}`}
                              data-testid="plc-detail-save-live-btn"
                              disabled={
                                savingLiveClip ||
                                liveSel.kind === 'whitespace_only' ||
                                liveSel.kind === 'cross_field' ||
                                liveSel.kind === 'invalid'
                              }
                              title={
                                liveSel.kind === 'whitespace_only' ||
                                liveSel.kind === 'cross_field' ||
                                liveSel.kind === 'invalid'
                                  ? liveSel.message
                                  : liveSel.kind === 'valid'
                                    ? `按当前版收藏划选的 ${liveSel.charCount} 字`
                                    : '无选区时另存当前版本全文'
                              }
                              onPointerDown={(e) => e.preventDefault()}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handleClipCurrentVersion('selection_or_full')}
                            >
                              {liveSel.kind === 'valid'
                                ? `按当前版收藏选段 (${liveSel.charCount}字)`
                                : liveSel.kind === 'whitespace_only' ||
                                    liveSel.kind === 'cross_field' ||
                                    liveSel.kind === 'invalid'
                                  ? '选区无效'
                                  : '另存当前版本'}
                            </button>
                            {liveSel.kind === 'whitespace_only' ||
                            liveSel.kind === 'cross_field' ||
                            liveSel.kind === 'invalid' ? (
                              <button
                                type="button"
                                className="pl-btn pl-btn-ghost pl-btn-sm"
                                data-testid="plc-detail-save-live-full-btn"
                                disabled={savingLiveClip}
                                onClick={() => void handleClipCurrentVersion('explicit_full')}
                              >
                                另存当前全文
                              </button>
                            ) : null}
                          </>
                        ) : null}
                        <button
                          type="button"
                          className="pl-btn pl-btn-ghost pl-btn-sm"
                          data-testid="plc-detail-copy-live-btn"
                          onClick={() =>
                            void handleCopy(
                              `当前${item.sourceFieldLabel}`,
                              item.currentFieldText ?? '',
                            )
                          }
                        >
                          <IconCopy /> 复制当前版本
                        </button>
                      </div>
                    </div>
                    {liveSel.kind === 'whitespace_only' ||
                    liveSel.kind === 'cross_field' ||
                    liveSel.kind === 'invalid' ? (
                      <div
                        className="pl-banner pl-banner-warn"
                        style={{ marginTop: 6, marginBottom: 6 }}
                        data-testid="plc-detail-live-sel-warn"
                      >
                        <span>{liveSel.message}</span>
                      </div>
                    ) : null}
                    <div
                      className="pl-copy-text"
                      style={{ maxHeight: 180, overflowY: 'auto' }}
                      data-copy-field-body={item.sourceField || undefined}
                    >
                      {item.currentFieldText || '（当前该字段已为空）'}
                    </div>
                  </div>
                ) : null}
              </>
            ) : item.itemType === 'visual' ? (
              <div className="plc-bigquote" data-testid="plc-detail-saved-text">
                {item.excerptText || '（该画面原贴无中文摘要）'}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div className="plc-badge-row">
                    <span className="plc-pill plc-pill-teal">收藏时</span>
                    <span className="plc-pill">
                      {isLegacyNoSnapshot ? '旧整贴收藏' : '整贴快照'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="plc-detail-copy-saved-btn"
                    onClick={() =>
                      void handleCopy(
                        '收藏时正文',
                        isLegacyNoSnapshot
                          ? item.legacyLabel || ''
                          : item.postSnapshot?.contentTextZh ||
                              item.postSnapshot?.contentText ||
                              item.excerptText ||
                              '',
                      )
                    }
                  >
                    <IconCopy /> 复制收藏正文
                  </button>
                </div>
                <div className="plc-bigquote" data-testid="plc-detail-saved-text">
                  {isLegacyNoSnapshot
                    ? item.legacyLabel || '旧收藏记录（无历史全文快照）'
                    : item.postSnapshot?.contentTextZh ||
                      item.postSnapshot?.contentText ||
                      item.excerptText ||
                      '（无正文摘要）'}
                </div>
                {item.postSnapshot?.audioTextZh ? (
                  <div className="plc-context-box">
                    <div style={{ fontSize: 11.5, marginBottom: 4, color: 'var(--pl-muted)' }}>
                      收藏时音频译文快照
                    </div>
                    <div>{item.postSnapshot.audioTextZh}</div>
                  </div>
                ) : null}
                {!isLegacyNoSnapshot && item.currentFieldText !== null ? (
                  <div
                    className={`plc-live-compare ${item.sourceChanged ? 'is-changed' : ''}`}
                    data-testid="plc-detail-live-compare"
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div className="plc-badge-row">
                        <span style={{ fontSize: 12, fontWeight: 600 }}>当前正文</span>
                        {item.sourceChanged ? (
                          <span
                            className="plc-pill plc-pill-amber"
                            data-testid="plc-detail-diff-badge"
                          >
                            与收藏时不同
                          </span>
                        ) : (
                          <span className="plc-pill">与收藏时一致</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pl-btn pl-btn-ghost pl-btn-sm"
                        data-testid="plc-detail-copy-live-btn"
                        onClick={() => void handleCopy('当前正文', item.currentFieldText ?? '')}
                      >
                        <IconCopy /> 复制当前正文
                      </button>
                    </div>
                    <div className="pl-copy-text" style={{ maxHeight: 160, overflowY: 'auto' }}>
                      {item.currentFieldText || '（当前正文为空）'}
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            {/* Personal note */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 'auto' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 600 }}>个人备注（仅存本机）</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {noteSavedHint ? (
                    <span style={{ fontSize: 11.5, color: 'var(--pl-success)' }}>
                      {noteSavedHint}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="plc-detail-note-save"
                    disabled={noteSaving || noteText === item.note}
                    onClick={() => void handleSaveNote()}
                  >
                    {noteSaving ? '保存中…' : '保存备注'}
                  </button>
                </div>
              </div>
              <textarea
                className="plc-note-textarea"
                data-testid="plc-detail-note-input"
                placeholder="记录灵感、适用脚本角度或复用想法…"
                value={noteText}
                maxLength={2000}
                onChange={(e) => setNoteText(e.target.value)}
                onBlur={() => void handleSaveNote()}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
