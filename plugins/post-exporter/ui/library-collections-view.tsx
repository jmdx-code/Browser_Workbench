import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { getClient } from './types.js';
import { platformDisplayName, type UnresolvedBookmarkRecord } from './library-api.js';
import { HighlightedLiteralText } from './library-reading-api.js';
import {
  buildCollectionAssetUrl,
  buildCollectionVisualThumbUrl,
  formatCollectionDate,
  type CollectionArchivedDirectorySummary,
  type CollectionCountsByType,
  type CollectionFolderRecord,
  type CollectionItemSummaryRecord,
  type CollectionItemType,
  type CollectionSortKind,
} from './library-collections-api.js';
import type { CollectionViewQueryState } from './use-library-collections.js';
import { IconCopy, IconImagePlaceholder } from './library-icons.js';

export interface LibraryCollectionsViewProps {
  readonly query: CollectionViewQueryState;
  readonly counts: CollectionCountsByType;
  readonly folders: readonly CollectionFolderRecord[];
  readonly unfiledCount: number;
  readonly archivedDirectories: readonly CollectionArchivedDirectorySummary[];
  readonly items: readonly CollectionItemSummaryRecord[];
  readonly total: number;
  readonly pageLimit: number;
  readonly loading: boolean;
  readonly errorMsg: string | null;
  readonly accountScopePrefix: string | null;
  readonly unresolvedBookmarks: readonly UnresolvedBookmarkRecord[];
  readonly scrollBodyRef: React.RefObject<HTMLDivElement | null>;
  readonly onUpdateQuery: (patch: Partial<CollectionViewQueryState>) => void;
  readonly onOpenDetail: (itemId: string) => void;
  readonly onOpenFolderAssign: (item: CollectionItemSummaryRecord) => void;
  readonly onOpenFolderManager: () => void;
  readonly onRemoveUnresolvedBookmark?: (postRowId: string) => void;
  readonly onNotify: (msg: string) => void;
  readonly hasActiveDirectory?: boolean;
  readonly activeBoardId?: string | null;
  readonly onSelectBoard?: (boardId: string | null) => void;
  readonly globalBoardCovers?: readonly string[];
  readonly wholePostChildren: ReactNode;
}

function renderCollageTiles(covers: readonly string[]): ReactElement {
  const c0 = covers[0] || '';
  const c1 = covers[1] || '';
  const c2 = covers[2] || '';
  return (
    <div className="pl-board-collage">
      {c0 ? (
        <img className="pl-board-tile-main" src={c0} alt="" loading="lazy" />
      ) : (
        <div className="pl-board-tile-main pl-board-tile-placeholder">
          <IconImagePlaceholder />
        </div>
      )}
      {c1 ? (
        <img className="pl-board-tile-top" src={c1} alt="" loading="lazy" />
      ) : (
        <div className="pl-board-tile-top pl-board-tile-placeholder" />
      )}
      {c2 ? (
        <img className="pl-board-tile-bot" src={c2} alt="" loading="lazy" />
      ) : (
        <div className="pl-board-tile-bot pl-board-tile-placeholder" />
      )}
    </div>
  );
}

export function LibraryCollectionsView({
  query,
  counts,
  folders,
  unfiledCount,
  archivedDirectories,
  items,
  total,
  pageLimit,
  loading,
  errorMsg,
  accountScopePrefix,
  unresolvedBookmarks,
  scrollBodyRef,
  onUpdateQuery,
  onOpenDetail,
  onOpenFolderAssign,
  onOpenFolderManager,
  onRemoveUnresolvedBookmark,
  onNotify,
  hasActiveDirectory,
  activeBoardId = null,
  onSelectBoard,
  globalBoardCovers = [],
  wholePostChildren,
}: LibraryCollectionsViewProps): ReactElement {
  const [searchDraft, setSearchDraft] = useState(query.search);
  const composingRef = useRef(false);
  const [showUnresolvedList, setShowUnresolvedList] = useState(false);
  const [failedThumbIds, setFailedThumbIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    setSearchDraft(query.search);
  }, [query.search]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!composingRef.current && searchDraft !== query.search) {
        onUpdateQuery({ search: searchDraft });
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [searchDraft, query.search, onUpdateQuery]);

  const isArchivedMode = Boolean(query.archivedDirectoryId);
  const effectiveHasActiveDir = hasActiveDirectory ?? wholePostChildren !== null;
  const postViewMode = query.postViewMode ?? 'posts';
  const showStudioWorkspace =
    isArchivedMode ||
    query.itemType !== 'post' ||
    (effectiveHasActiveDir && postViewMode === 'studio');
  const currentArchivedDir = archivedDirectories.find(
    (d) => d.directoryId === query.archivedDirectoryId,
  );

  const handleSelectType = (nextType: CollectionItemType) => {
    if (nextType === query.itemType) return;
    onUpdateQuery({ itemType: nextType, offset: 0 });
  };

  const handleToggleArchived = () => {
    if (isArchivedMode) {
      onUpdateQuery({ archivedDirectoryId: null, folderId: '', offset: 0 });
    } else if (archivedDirectories[0]) {
      onUpdateQuery({
        archivedDirectoryId: archivedDirectories[0].directoryId,
        folderId: '',
        offset: 0,
      });
    }
  };

  const handleCopyExcerpt = async (e: React.MouseEvent, item: CollectionItemSummaryRecord) => {
    e.stopPropagation();
    const text = item.excerptText.trim();
    if (!text) return;
    await getClient()?.copyText(text);
    onNotify('已复制收藏摘录（点开详情可复制完整选段）');
  };

  const totalPages = Math.max(1, Math.ceil(total / pageLimit));
  const currentPage = Math.floor(query.offset / pageLimit) + 1;

  return (
    <div className="plc-shell" data-testid="plc-workspace">
      {/* Row 1: Compact studio header */}
      <div className="plc-header" data-testid="plc-header">
        <div className="plc-header-left">
          <h2 className="plc-title">我的收藏</h2>
          <span className="plc-local-pill">仅本机</span>
          <div className="plc-type-tabs" role="tablist" aria-label="收藏类型">
            <button
              type="button"
              role="tab"
              aria-selected={query.itemType === 'post'}
              className={`plc-type-tab ${query.itemType === 'post' ? 'is-active' : ''}`}
              data-testid="plc-tab-post"
              onClick={() => handleSelectType('post')}
            >
              <span>整贴</span>
              <span className="plc-tab-count" data-testid="plc-count-post">
                {counts.post}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={query.itemType === 'copy'}
              className={`plc-type-tab ${query.itemType === 'copy' ? 'is-active' : ''}`}
              data-testid="plc-tab-copy"
              onClick={() => handleSelectType('copy')}
            >
              <span>文案</span>
              <span className="plc-tab-count" data-testid="plc-count-copy">
                {counts.copy}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={query.itemType === 'visual'}
              className={`plc-type-tab ${query.itemType === 'visual' ? 'is-active' : ''}`}
              data-testid="plc-tab-visual"
              onClick={() => handleSelectType('visual')}
            >
              <span>画面</span>
              <span className="plc-tab-count" data-testid="plc-count-visual">
                {counts.visual}
              </span>
            </button>
          </div>

          {query.itemType === 'post' && !isArchivedMode && effectiveHasActiveDir ? (
            <div
              className="pl-seg"
              role="group"
              aria-label="整贴视图切换"
              data-testid="plc-post-mode-toggle"
            >
              <button
                type="button"
                className={`pl-seg-btn ${postViewMode === 'posts' ? 'is-active' : ''}`}
                data-testid="plc-post-mode-posts"
                onClick={() => onUpdateQuery({ postViewMode: 'posts', offset: 0 })}
              >
                按原贴浏览
              </button>
              <button
                type="button"
                className={`pl-seg-btn ${postViewMode === 'studio' ? 'is-active' : ''}`}
                data-testid="plc-post-mode-studio"
                onClick={() => onUpdateQuery({ postViewMode: 'studio', offset: 0 })}
              >
                按收藏管理
              </button>
            </div>
          ) : null}

          {archivedDirectories.length > 0 ? (
            <button
              type="button"
              className={`pl-btn pl-btn-sm ${isArchivedMode ? 'pl-btn-primary' : 'pl-btn-ghost'}`}
              data-testid="plc-archived-toggle"
              onClick={handleToggleArchived}
            >
              {isArchivedMode ? '返回当前目录收藏' : `已归档目录 (${counts.archivedTotal})`}
            </button>
          ) : null}
        </div>

        {showStudioWorkspace ? (
          <div className="plc-header-right">
            <div className="plc-search-wrap">
              <input
                type="text"
                className="plc-search-input"
                data-testid="plc-search-input"
                placeholder="搜收藏原文、备注或来源…"
                value={searchDraft}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false;
                  const val = e.currentTarget.value;
                  setSearchDraft(val);
                  onUpdateQuery({ search: val });
                }}
                onChange={(e) => setSearchDraft(e.target.value)}
              />
              {searchDraft ? (
                <button
                  type="button"
                  className="plc-search-clear"
                  data-testid="plc-search-clear"
                  title="清空搜索"
                  onClick={() => {
                    setSearchDraft('');
                    onUpdateQuery({ search: '' });
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>

            <input
              type="date"
              className="plc-date-input"
              data-testid="plc-date-from"
              title="收藏起始日期（含当天）"
              aria-label="收藏起始日期"
              value={query.dateFromYmd}
              onChange={(e) => onUpdateQuery({ dateFromYmd: e.target.value })}
            />
            <span style={{ fontSize: 11, color: 'var(--pl-muted)' }}>至</span>
            <input
              type="date"
              className="plc-date-input"
              data-testid="plc-date-to"
              title="收藏截止日期（含当天）"
              aria-label="收藏截止日期"
              value={query.dateToYmd}
              onChange={(e) => onUpdateQuery({ dateToYmd: e.target.value })}
            />
            {query.dateFromYmd || query.dateToYmd ? (
              <button
                type="button"
                className="pl-btn pl-btn-ghost pl-btn-sm"
                data-testid="plc-date-clear"
                onClick={() => onUpdateQuery({ dateFromYmd: '', dateToYmd: '' })}
              >
                清空日期
              </button>
            ) : null}

            <select
              className="plc-select"
              data-testid="plc-sort-select"
              aria-label="收藏排序"
              value={query.sort}
              onChange={(e) => onUpdateQuery({ sort: e.target.value as CollectionSortKind })}
            >
              <option value="collected_desc">最新收藏 ↓</option>
              <option value="collected_asc">最早收藏 ↑</option>
            </select>
          </div>
        ) : null}
      </div>

      {/* Archived directory strip */}
      {isArchivedMode ? (
        <div className="plc-archived-banner" data-testid="plc-archived-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span>
              已归档目录（原目录镜像已移除，本机个人收藏仍完整保留，仅可阅读、复制与删除）：
            </span>
            <select
              className="plc-select"
              data-testid="plc-archived-dir-select"
              value={query.archivedDirectoryId ?? ''}
              onChange={(e) =>
                onUpdateQuery({
                  archivedDirectoryId: e.target.value || null,
                  folderId: '',
                  offset: 0,
                })
              }
            >
              {archivedDirectories.map((d) => (
                <option key={d.directoryId} value={d.directoryId}>
                  {d.directoryName}（共 {d.totalCount} 条：整贴 {d.postCount} · 文案 {d.copyCount} ·
                  画面 {d.visualCount}）
                </option>
              ))}
            </select>
          </div>
          {currentArchivedDir ? (
            <span style={{ fontSize: 11.5 }}>不会自动挂载到后续同名新目录</span>
          ) : null}
        </div>
      ) : null}

      {/* Row 2: Folder shelf (shown on 文案 / 画面, or archived view) */}
      {showStudioWorkspace ? (
        <div className="plc-shelf" data-testid="plc-folder-shelf">
          <button
            type="button"
            className={`plc-folder-chip ${query.folderId === '' ? 'is-active' : ''}`}
            data-testid="plc-folder-chip-all"
            onClick={() => onUpdateQuery({ folderId: '' })}
          >
            全部
          </button>
          {folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              className={`plc-folder-chip ${query.folderId === folder.id ? 'is-active' : ''}`}
              data-testid={`plc-folder-chip-${folder.id}`}
              onClick={() => onUpdateQuery({ folderId: folder.id })}
            >
              <span>{folder.name}</span>
              <span className="plc-tab-count">{folder.itemCount}</span>
            </button>
          ))}
          <button
            type="button"
            className={`plc-folder-chip ${query.folderId === 'unfiled' ? 'is-active' : ''}`}
            data-testid="plc-folder-chip-unfiled"
            onClick={() => onUpdateQuery({ folderId: 'unfiled' })}
          >
            <span>未归夹</span>
            <span className="plc-tab-count">{unfiledCount}</span>
          </button>

          {!isArchivedMode ? (
            <div className="plc-shelf-spacer">
              <button
                type="button"
                className="pl-btn pl-btn-ghost pl-btn-sm"
                data-testid="plc-manage-folders-btn"
                onClick={onOpenFolderManager}
              >
                + 新建 / 管理夹
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Whole-post active directory view: reuse Phase 1 LibraryPostsView + unresolved strip */}
      {!showStudioWorkspace ? (
        !effectiveHasActiveDir ? (
          <div
            className="plc-body"
            data-testid="plc-no-active-dir"
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <div className="pl-empty">
              <h2>当前没有已连接的活动目录</h2>
              {archivedDirectories.length > 0 ? (
                <>
                  <p>
                    本机仍完整保留 {archivedDirectories.length} 个已归档目录的{' '}
                    {counts.archivedTotal} 条个人收藏，可随时查看、复制或清理。
                  </p>
                  <button
                    type="button"
                    className="pl-btn pl-btn-primary"
                    data-testid="plc-open-archived-empty-btn"
                    onClick={handleToggleArchived}
                  >
                    查看已归档目录 ({counts.archivedTotal})
                  </button>
                </>
              ) : (
                <p>请先在「表格与服务」连接目录表格，或切换账号查看已保存的收藏。</p>
              )}
            </div>
          </div>
        ) : (
          <>
            {unresolvedBookmarks.length > 0 ? (
              <div className="plc-unresolved-strip" data-testid="plc-unresolved-strip">
                <span>
                  另有 {unresolvedBookmarks.length} 条历史整贴收藏因原行移出、重复 ID
                  或子表改绑处于「来源待核对」状态（未丢弃）
                </span>
                <button
                  type="button"
                  className="pl-btn pl-btn-ghost pl-btn-sm"
                  data-testid="plc-unresolved-toggle"
                  onClick={() => setShowUnresolvedList((v) => !v)}
                >
                  {showUnresolvedList ? '收起清单' : '查看待核对'}
                </button>
              </div>
            ) : null}
            {showUnresolvedList && unresolvedBookmarks.length > 0 ? (
              <div
                style={{
                  padding: '8px 16px',
                  borderBottom: '1px solid var(--pl-border)',
                  background: 'var(--pl-surface-2)',
                  maxHeight: 170,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  flex: 'none',
                }}
                data-testid="plc-unresolved-list"
              >
                {unresolvedBookmarks.map((bm) => (
                  <div
                    key={bm.postRowId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 12,
                    }}
                  >
                    <span style={{ color: 'var(--pl-text)' }}>
                      <span className="plc-pill plc-pill-amber" style={{ marginRight: 6 }}>
                        {bm.status === 'detached_rebind' ? '子表改绑' : '待核对'}
                      </span>
                      {bm.snapshotLabel || bm.postRowId}
                      {bm.lastKnownRowNumber ? ` · 原第 ${bm.lastKnownRowNumber} 行` : ''}
                      {bm.note ? ` · 备注：${bm.note}` : ''}
                    </span>
                    {onRemoveUnresolvedBookmark ? (
                      <button
                        type="button"
                        className="pl-btn pl-btn-ghost pl-btn-sm"
                        onClick={() => onRemoveUnresolvedBookmark(bm.postRowId)}
                      >
                        移除
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {onSelectBoard && activeBoardId === null ? (
              <div className="plc-body" data-testid="pl-boards-overview">
                <div className="pl-board-grid" data-testid="pl-boards-grid">
                  <button
                    type="button"
                    className="pl-board-card"
                    data-testid="pl-board-card-all"
                    onClick={() => onSelectBoard('all')}
                  >
                    {renderCollageTiles(
                      globalBoardCovers.length > 0
                        ? globalBoardCovers.slice(0, 3)
                        : folders.flatMap((f) => f.coverImages ?? []).slice(0, 3),
                    )}
                    <div className="pl-board-info">
                      <div className="pl-board-name">全部收藏</div>
                      <div className="pl-board-meta">
                        <span>{counts.post} 条整贴</span>
                        <span>跨库汇总</span>
                      </div>
                    </div>
                  </button>

                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      type="button"
                      className="pl-board-card"
                      data-testid={`pl-board-card-${folder.id}`}
                      onClick={() => onSelectBoard(folder.id)}
                    >
                      {renderCollageTiles(folder.coverImages ?? [])}
                      <div className="pl-board-info">
                        <div className="pl-board-name">{folder.name}</div>
                        <div className="pl-board-meta">
                          <span>{folder.itemCount} 条</span>
                          {folder.directoryName ? <span>{folder.directoryName}</span> : null}
                        </div>
                      </div>
                    </button>
                  ))}

                  <button
                    type="button"
                    className="pl-board-card"
                    data-testid="pl-board-card-new"
                    onClick={onOpenFolderManager}
                  >
                    <div className="pl-board-collage">
                      <div
                        className="pl-board-tile-main pl-board-tile-placeholder"
                        style={{ gridRow: '1 / 3', gridColumn: '1 / 3', fontSize: 22 }}
                      >
                        +
                      </div>
                    </div>
                    <div className="pl-board-info">
                      <div className="pl-board-name">新建分组 / 画板</div>
                      <div className="pl-board-meta">
                        <span>按主题整理</span>
                      </div>
                    </div>
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                {onSelectBoard ? (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 20px',
                      borderBottom: '1px solid var(--pl-border)',
                      background: 'var(--pl-surface)',
                    }}
                  >
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid="pl-board-back-btn"
                      onClick={() => onSelectBoard(null)}
                    >
                      ← 返回画板
                    </button>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>
                      {activeBoardId === 'all'
                        ? '全部收藏'
                        : folders.find((f) => f.id === activeBoardId)?.name || '收藏分组'}
                    </span>
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      style={{ marginLeft: 'auto' }}
                      onClick={onOpenFolderManager}
                    >
                      管理分组
                    </button>
                  </div>
                ) : null}
                {wholePostChildren}
              </div>
            )}
          </>
        )
      ) : (
        /* Studio grid for 文案 / 画面 / archived directories */
        <div ref={scrollBodyRef} className="plc-body" data-testid="plc-cards-scroll">
          {errorMsg ? (
            <div className="pl-banner pl-banner-warn" style={{ marginBottom: 12 }}>
              <span>加载收藏失败：{errorMsg}</span>
            </div>
          ) : null}

          {loading && items.length === 0 ? (
            <div
              style={{ padding: 36, textAlign: 'center', color: 'var(--pl-muted)', fontSize: 13 }}
            >
              正在读取本机收藏…
            </div>
          ) : items.length === 0 ? (
            <div
              style={{
                padding: '48px 20px',
                textAlign: 'center',
                color: 'var(--pl-muted)',
                fontSize: 13,
              }}
              data-testid="plc-empty-state"
            >
              {query.search || query.folderId || query.dateFromYmd || query.dateToYmd ? (
                <>
                  <div>当前筛选条件下没有匹配的收藏</div>
                  <div style={{ marginTop: 10 }}>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      onClick={() =>
                        onUpdateQuery({
                          folderId: '',
                          search: '',
                          dateFromYmd: '',
                          dateToYmd: '',
                        })
                      }
                    >
                      重置筛选
                    </button>
                  </div>
                </>
              ) : query.itemType === 'copy' ? (
                <div>
                  还没有文案收藏。在任意贴文详情（灯箱）中划选一句话点「收藏选段」，或直接点「收藏全文」即可留存在本机。
                </div>
              ) : query.itemType === 'visual' ? (
                <div>还没有画面收藏。在贴文详情（灯箱）左侧点击「收藏画面」即可留存。</div>
              ) : !isArchivedMode && query.itemType === 'post' ? (
                <div>
                  还没有整贴收藏。在专页列表、全部贴文或灯箱中点击星标即可收藏整贴，并在此按收藏夹、备注或收藏时间管理。
                </div>
              ) : (
                <div>该归档目录下没有此类型收藏。</div>
              )}
            </div>
          ) : (
            <>
              <div className="plc-grid" data-testid="plc-card-grid">
                {items.map((item) => {
                  const thumbBroken = failedThumbIds.has(item.id);
                  const visualSrc =
                    item.itemType === 'visual'
                      ? item.visualStorageKind === 'local_copy' &&
                        item.assetId &&
                        item.assetAvailable
                        ? buildCollectionAssetUrl(item.assetId, accountScopePrefix)
                        : item.hasVisualSource && !item.directoryArchived
                          ? buildCollectionVisualThumbUrl(item.id, accountScopePrefix)
                          : null
                      : null;

                  const displayQuote = item.searchSnippet || item.excerptText;
                  const hlQuery = query.search.trim();

                  return (
                    <article
                      key={item.id}
                      className="plc-card"
                      data-testid={`plc-card-${item.id}`}
                      onClick={() => onOpenDetail(item.id)}
                    >
                      <div className="plc-card-top">
                        <div className="plc-badge-row">
                          {item.itemType === 'copy' ? (
                            <>
                              <span className="plc-pill plc-pill-teal">
                                {item.sourceFieldLabel || '文案'}
                              </span>
                              <span className="plc-pill">{item.isFullField ? '全文' : '选段'}</span>
                            </>
                          ) : item.itemType === 'visual' ? (
                            <span
                              className={`plc-pill ${item.visualStorageKind === 'local_copy' ? 'plc-pill-teal' : 'plc-pill-muted'}`}
                            >
                              {item.visualStorageKind === 'local_copy' ? '本机副本' : '来源引用'}
                            </span>
                          ) : (
                            <span className="plc-pill">
                              {item.originKind === 'legacy_no_snapshot' ? '旧收藏' : '整贴'}
                            </span>
                          )}
                          {item.visualSourceChanged ? (
                            <span className="plc-pill plc-pill-amber">原贴已换图</span>
                          ) : null}
                          {item.sourceChanged ? (
                            <span className="plc-pill plc-pill-amber">原贴已变更</span>
                          ) : null}
                          {item.sourceStatus !== 'available' ? (
                            <span className="plc-pill plc-pill-amber">
                              {item.sourceStatus === 'needs_check' ? '待核对' : '原贴不可用'}
                            </span>
                          ) : null}
                        </div>
                        <span>{formatCollectionDate(item.collectedAtMs)}</span>
                      </div>

                      {item.itemType === 'visual' ? (
                        <div className="plc-visual-frame">
                          {visualSrc && !thumbBroken ? (
                            <img
                              src={visualSrc}
                              alt={item.exactPostId || item.id}
                              loading="lazy"
                              onError={() =>
                                setFailedThumbIds((prev) => {
                                  const next = new Set(prev);
                                  next.add(item.id);
                                  return next;
                                })
                              }
                            />
                          ) : (
                            <div className="plc-visual-fallback">
                              <IconImagePlaceholder />
                              <div style={{ marginTop: 4 }}>
                                {item.visualStorageKind === 'local_copy'
                                  ? '本机副本缺失'
                                  : item.visualSourceChanged
                                    ? '原贴已换图 · 旧图缓存不可用'
                                    : '来源图暂不可用'}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : null}

                      {displayQuote ? (
                        <div className="plc-quote" data-testid={`plc-card-quote-${item.id}`}>
                          {hlQuery &&
                          (item.searchMatchedIn === 'excerpt' ||
                            item.searchMatchedIn === 'full_snapshot') ? (
                            <HighlightedLiteralText text={displayQuote} query={hlQuery} />
                          ) : (
                            displayQuote
                          )}
                        </div>
                      ) : null}

                      {item.note ? (
                        <div className="plc-card-note" title={item.note}>
                          备注：
                          {hlQuery && item.searchMatchedIn === 'note' ? (
                            <HighlightedLiteralText text={item.note} query={hlQuery} />
                          ) : (
                            item.note
                          )}
                        </div>
                      ) : null}

                      {item.folderNames.length > 0 ? (
                        <div className="plc-card-folders">
                          {item.folderNames.map((fn) => (
                            <span key={fn} className="plc-pill">
                              {fn}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      <div className="plc-card-meta">
                        <span className="plc-card-source" title={item.pageName}>
                          {item.platform === 'facebook' ||
                          item.platform === 'instagram' ||
                          item.platform === 'youtube' ||
                          item.platform === 'tiktok'
                            ? platformDisplayName(item.platform)
                            : item.platform}{' '}
                          · {item.pageName || '未知专页'}
                          {item.historicalRowNumber ? ` · #${item.historicalRowNumber}` : ''}
                        </span>
                        <div className="plc-card-actions">
                          {item.itemType === 'copy' ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              title="复制摘录"
                              onClick={(e) => void handleCopyExcerpt(e, item)}
                            >
                              <IconCopy />
                            </button>
                          ) : null}
                          {!item.directoryArchived ? (
                            <button
                              type="button"
                              className="pl-btn pl-btn-ghost pl-btn-sm"
                              data-testid={`plc-card-folder-btn-${item.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenFolderAssign(item);
                              }}
                            >
                              归夹
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              {total > pageLimit ? (
                <div className="plc-pagination" data-testid="plc-pagination">
                  <span>
                    共 {total} 条 · 第 {currentPage} / {totalPages} 页
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid="plc-page-prev"
                      disabled={query.offset <= 0}
                      onClick={() =>
                        onUpdateQuery({ offset: Math.max(0, query.offset - pageLimit) })
                      }
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid="plc-page-next"
                      disabled={query.offset + pageLimit >= total}
                      onClick={() => onUpdateQuery({ offset: query.offset + pageLimit })}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}
