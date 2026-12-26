import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react';
import type { PlatformId } from './types.js';
import {
  avatarInitials,
  avatarToneForSeed,
  buildLibraryThumbUrl,
  cleanHostUrlLabel,
  formatCompactNumber,
  formatShortDate,
  formatTimeHm,
  platformDisplayName,
  type LibraryDirectoryCandidate,
  type LibraryDirectoryRecord,
  type LibraryObserverTaskSummary,
  type LibraryPageRecord,
  type LibraryPageStatusFilter,
  type LibraryPreIndexStatus,
} from './library-api.js';
import { formatWriteStageLabel, type WriteBatchRecord } from './library-write-api.js';
import {
  formatCheckStatusLabel,
  type PageCheckEvaluation,
  type QuickImportJobMode,
  type WatchGroupRecord,
} from './library-group-import-api.js';
import type { WatchGroupSubTab } from './use-library-groups-and-import.js';
import {
  IconAlert,
  IconCheckCircle,
  IconChevronRight,
  IconClock,
  IconExternalLink,
  IconRefresh,
  IconSearch,
  IconSheet,
  IconStar,
  PlatformBadgeIcon,
} from './library-icons.js';

export interface LibraryDirectoryViewProps {
  readonly directory: LibraryDirectoryRecord | null;
  readonly pages: readonly LibraryPageRecord[];
  readonly allPagesCount: number;
  readonly followedCount: number;
  readonly followedPageIds: ReadonlySet<string>;
  readonly stale3dCount: number;
  readonly errorCount: number;
  readonly linkedCount: number;
  readonly unindexedCount: number;
  readonly indexedCount: number;
  readonly unlinkedCount: number;
  readonly accountScopePrefix: string | null;
  readonly candidates: readonly LibraryDirectoryCandidate[];
  readonly search: string;
  readonly platformFilter: PlatformId | '';
  readonly statusFilter: LibraryPageStatusFilter;
  readonly syncingDirectory: boolean;
  readonly syncingPageId: string | null;
  readonly preIndexStatus: LibraryPreIndexStatus;
  readonly activeTasks: readonly LibraryObserverTaskSummary[];
  readonly writeBatches?: readonly WriteBatchRecord[];
  readonly sandboxWritable?: boolean;
  readonly watchGroups?: readonly WatchGroupRecord[];
  readonly activeGroup?: WatchGroupRecord | null;
  readonly groupSubTab?: WatchGroupSubTab;
  readonly checkByPageId?: Readonly<Record<string, PageCheckEvaluation>>;
  readonly selectedPageIds?: ReadonlySet<string>;
  readonly lastVisitedPageId: string | null;
  readonly restoreAnchorNonce: number;
  readonly restoreScrollTop?: number | null;
  readonly dirScrollRef?: RefObject<HTMLDivElement | null>;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSearchChange: (v: string) => void;
  readonly onPlatformChange: (v: PlatformId | '') => void;
  readonly onStatusChange: (v: LibraryPageStatusFilter) => void;
  readonly onSelectWatchGroup?: (groupId: string | null) => void;
  readonly onOpenPostsSubTab?: () => void;
  readonly onChangeGroupSubTab?: (tab: WatchGroupSubTab) => void;
  readonly onToggleSelectPage?: (pageId: string) => void;
  readonly onToggleSelectVisiblePages?: (visiblePageIds: readonly string[]) => void;
  readonly onSelectFollowedPages?: () => void;
  readonly onClearSelectedPages?: () => void;
  readonly onOpenCreateGroup?: (initialPageIds?: readonly string[]) => void;
  readonly onOpenEditGroup?: (group: WatchGroupRecord) => void;
  readonly onOpenQuickImport?: (opts: {
    readonly mode: QuickImportJobMode;
    readonly title: string;
    readonly groupId?: string;
    readonly pageIds?: readonly string[];
    readonly targetCountHint: number;
    readonly hiddenSelectedCount?: number;
    readonly recentDays?: number;
    readonly maxCount?: number;
  }) => void;
  readonly onSyncDirectory: () => void;
  readonly onOpenPage: (page: LibraryPageRecord) => void;
  readonly onConnectDirectory: (url: string, sheetName?: string) => Promise<void>;
  readonly onStartBatchIndex: () => void;
  readonly onStopBatchIndex: () => void;
  readonly onShowReadOnlyUpdateTip: (pageName?: string) => void;
  readonly onToggleFollowPage: (pageId: string, nextFollowed: boolean) => void;
  readonly onRequestSinglePageUpdate?: (page: LibraryPageRecord) => void;
}

function PageAvatar({
  page,
  accountScopePrefix,
}: {
  readonly page: LibraryPageRecord;
  readonly accountScopePrefix: string | null;
}): ReactElement {
  const [imgFailed, setImgFailed] = useState(false);
  const label = page.pageName || page.pageNameZh || 'P';
  const showImg = page.hasAvatar && !imgFailed;
  return (
    <div className="pl-avatar-wrap">
      {showImg ? (
        <img
          className="pl-avatar"
          src={buildLibraryThumbUrl('page', page.id, accountScopePrefix)}
          alt={label}
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <div
          className="pl-avatar"
          style={{ background: avatarToneForSeed(page.canonicalPageKey || label) }}
          aria-hidden="true"
        >
          {avatarInitials(label)}
        </div>
      )}
      <span className="pl-avatar-mini-plat">
        <PlatformBadgeIcon platform={page.platform} />
      </span>
    </div>
  );
}

export function LibraryDirectoryView({
  directory,
  pages,
  allPagesCount,
  followedCount,
  followedPageIds,
  stale3dCount,
  errorCount,
  linkedCount,
  unindexedCount,
  indexedCount,
  unlinkedCount,
  accountScopePrefix,
  candidates,
  search,
  platformFilter,
  statusFilter,
  syncingDirectory,
  syncingPageId,
  preIndexStatus,
  activeTasks,
  writeBatches = [],
  sandboxWritable = false,
  watchGroups = [],
  activeGroup = null,
  groupSubTab = 'all',
  checkByPageId = {},
  selectedPageIds,
  lastVisitedPageId,
  restoreAnchorNonce,
  restoreScrollTop = null,
  dirScrollRef,
  searchInputRef,
  onSearchChange,
  onPlatformChange,
  onStatusChange,
  onSelectWatchGroup,
  onOpenPostsSubTab,
  onChangeGroupSubTab,
  onToggleSelectPage,
  onToggleSelectVisiblePages,
  onSelectFollowedPages,
  onClearSelectedPages,
  onOpenCreateGroup,
  onOpenEditGroup,
  onOpenQuickImport,
  onSyncDirectory,
  onOpenPage,
  onConnectDirectory,
  onStartBatchIndex,
  onStopBatchIndex,
  onShowReadOnlyUpdateTip,
  onToggleFollowPage,
  onRequestSinglePageUpdate,
}: LibraryDirectoryViewProps): ReactElement {
  const [connectUrl, setConnectUrl] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(120);
  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = dirScrollRef ?? internalScrollRef;
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const completedRestoreNonceRef = useRef(0);
  const pendingRestoreNonceRef = useRef(0);
  const restoreRafRef = useRef<number | null>(null);
  const effectiveSelected = selectedPageIds ?? new Set<string>();

  useEffect(() => {
    setVisibleLimit(120);
  }, [search, platformFilter, statusFilter, directory?.id, activeGroup?.id, groupSubTab]);

  useEffect(() => {
    if (restoreScrollTop === null || restoreScrollTop <= 0) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const id = requestAnimationFrame(() => {
      el.scrollTop = restoreScrollTop;
    });
    return () => cancelAnimationFrame(id);
  }, [restoreScrollTop, restoreAnchorNonce, scrollContainerRef]);

  // Cancel any pending one-shot scroll restore the instant the user scrolls manually
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const cancelRestore = () => {
      completedRestoreNonceRef.current = Math.max(
        completedRestoreNonceRef.current,
        pendingRestoreNonceRef.current,
        restoreAnchorNonce,
      );
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
    };
    el.addEventListener('wheel', cancelRestore, { passive: true });
    el.addEventListener('touchstart', cancelRestore, { passive: true });
    el.addEventListener('pointerdown', cancelRestore, { passive: true });
    return () => {
      el.removeEventListener('wheel', cancelRestore);
      el.removeEventListener('touchstart', cancelRestore);
      el.removeEventListener('pointerdown', cancelRestore);
    };
  }, [restoreAnchorNonce, directory?.id]);

  // Restore scroll anchor AT MOST ONCE when explicitly returning from a sub-sheet
  useEffect(() => {
    if (restoreAnchorNonce <= 0) return;
    if (completedRestoreNonceRef.current >= restoreAnchorNonce) return;
    pendingRestoreNonceRef.current = restoreAnchorNonce;
    if (!lastVisitedPageId || pages.length === 0) {
      return;
    }
    const idx = pages.findIndex((p) => p.id === lastVisitedPageId);
    if (idx < 0) {
      completedRestoreNonceRef.current = restoreAnchorNonce;
      return;
    }
    if (idx >= visibleLimit) {
      setVisibleLimit(idx + 30);
      return;
    }
    completedRestoreNonceRef.current = restoreAnchorNonce;
    if (restoreRafRef.current !== null) {
      cancelAnimationFrame(restoreRafRef.current);
    }
    restoreRafRef.current = requestAnimationFrame(() => {
      restoreRafRef.current = null;
      const node = rowRefs.current.get(lastVisitedPageId);
      if (node) {
        node.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      }
    });
    return () => {
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
    };
  }, [restoreAnchorNonce, lastVisitedPageId, pages, visibleLimit]);

  const handleConnectSubmit = async (urlOverride?: string, sheetNameOverride?: string) => {
    const target = (urlOverride ?? connectUrl).trim();
    if (!target) {
      setConnectError('请粘贴 Google 表格目录表链接');
      return;
    }
    setConnecting(true);
    setConnectError(null);
    try {
      await onConnectDirectory(target, sheetNameOverride);
      setConnectUrl('');
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  if (!directory) {
    return (
      <div className="pl-main">
        <div className="pl-scroll">
          <div className="pl-empty" data-testid="pl-empty-connect">
            <h2>连接你的专页目录表</h2>
            <p>
              粘贴 Google
              表格目录链接即可按需映射专页列表（仅只读同步，不会触发平台采集或修改表格）。
            </p>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                className="pl-input"
                data-testid="pl-connect-dir-input"
                placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
                value={connectUrl}
                onChange={(e) => setConnectUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleConnectSubmit();
                }}
              />
              <button
                type="button"
                className="pl-btn pl-btn-primary"
                data-testid="pl-connect-dir-submit"
                disabled={connecting}
                onClick={() => void handleConnectSubmit()}
              >
                {connecting ? '同步中...' : '连接并同步'}
              </button>
            </div>
            {connectError ? (
              <div className="pl-banner pl-banner-err" style={{ marginTop: 12, textAlign: 'left' }}>
                <span>{connectError}</span>
              </div>
            ) : null}
            {candidates.length > 0 ? (
              <div style={{ marginTop: 16, textAlign: 'left' }}>
                <div style={{ fontSize: 11.5, color: 'var(--pl-muted)', marginBottom: 6 }}>
                  本机最近使用过的目录表候选（点击一键连接，绝不自动写入）：
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {candidates.map((cand) => (
                    <button
                      key={cand.spreadsheetUrl}
                      type="button"
                      className="pl-btn"
                      data-testid="pl-candidate-dir-btn"
                      style={{ justifyContent: 'space-between', width: '100%' }}
                      disabled={connecting}
                      onClick={() =>
                        void handleConnectSubmit(cand.spreadsheetUrl, cand.sheetName || undefined)
                      }
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        <IconSheet /> {cand.sheetName || '默认工作表'} ·{' '}
                        {cand.spreadsheetUrl.slice(0, 48)}...
                      </span>
                      <span style={{ color: 'var(--pl-green)' }}>导入</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const runningByUrl = new Map<string, string>();
  for (const task of activeTasks) {
    for (const item of task.items) {
      if (item.status === 'running') {
        runningByUrl.set(
          item.targetUrl.trim().toLowerCase().replace(/\/+$/, ''),
          item.assignedProfileId ? `运行中 (${item.assignedProfileId})` : '运行中',
        );
      }
    }
  }

  const visibleSlice = pages.slice(0, visibleLimit);
  const visibleSliceIds = visibleSlice.map((p) => p.id);
  const visibleSelectedCount = visibleSliceIds.filter((id) => effectiveSelected.has(id)).length;
  const hiddenSelectedCount = Math.max(0, effectiveSelected.size - visibleSelectedCount);
  const allVisibleSelected =
    visibleSliceIds.length > 0 && visibleSelectedCount === visibleSliceIds.length;
  const groupMemberByPageId = activeGroup
    ? new Map(activeGroup.members.map((m) => [m.pageId, m]))
    : null;

  return (
    <div className="pl-main" data-testid="pl-directory-view">
      <div className="pl-mast">
        <div className="pl-heading-row">
          <div>
            <h1 className="pl-h1">
              <span>{activeGroup ? activeGroup.name : directory.name || '专页目录'}</span>
              <span className="pl-h1-count" data-testid="pl-dir-total-count">
                {activeGroup ? activeGroup.memberCount : allPagesCount}
              </span>
              {onOpenPostsSubTab ? (
                <div
                  className="pl-seg"
                  role="tablist"
                  aria-label="库内视图"
                  style={{ marginLeft: 8 }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={false}
                    className="pl-seg-btn"
                    data-testid="pl-lib-subtab-posts"
                    onClick={onOpenPostsSubTab}
                  >
                    贴文
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected
                    className="pl-seg-btn is-active"
                    data-testid="pl-lib-subtab-pages"
                  >
                    专页列表
                  </button>
                </div>
              ) : null}
              {activeGroup ? (
                <span className="pl-pill-mini" data-testid="pl-active-group-scope-pill">
                  近 {activeGroup.recentDays} 天 · 最多 {activeGroup.maxCount} 条/页
                </span>
              ) : null}
              {!sandboxWritable ? (
                <span className="pl-pill-readonly" data-testid="pl-dir-readonly-pill">
                  仅浏览，尚未开放导入
                </span>
              ) : null}
            </h1>
            <div className="pl-subline">
              <span>母表 · {directory.sheetName}</span>
              <span>/</span>
              <span>
                已索引 {indexedCount} · 待读取 {unindexedCount} · 未关联 {unlinkedCount} ·{' '}
                {directory.totalCachedPosts.toLocaleString('en-US')} 条贴文
              </span>
              <span>/</span>
              <span>
                {directory.lastSyncedAtMs
                  ? `${formatTimeHm(directory.lastSyncedAtMs)} 读表到本机`
                  : '尚未读表到本机'}
              </span>
            </div>
          </div>

          <div className="pl-heading-actions">
            {activeGroup && onOpenEditGroup ? (
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-group-edit-btn"
                onClick={() => onOpenEditGroup(activeGroup)}
              >
                编辑组
              </button>
            ) : null}

            {preIndexStatus.running ? (
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-stop-preindex-btn"
                onClick={onStopBatchIndex}
              >
                <IconRefresh spinning />
                <span>
                  停止索引 ({preIndexStatus.processedPages}/{preIndexStatus.totalTargetPages})
                </span>
              </button>
            ) : !activeGroup && directory.linkedPageCount > directory.indexedPageCount ? (
              <button
                type="button"
                className="pl-btn"
                data-testid="pl-start-preindex-btn"
                title="按需低速读取已绑定子表建立全库本地索引（可随时停止）"
                onClick={onStartBatchIndex}
              >
                <IconSheet />
                <span>索引子表 ({directory.linkedPageCount - directory.indexedPageCount})</span>
              </button>
            ) : null}

            <button
              type="button"
              className="pl-btn"
              data-testid="pl-sync-directory-btn"
              disabled={syncingDirectory}
              title="读表到本机：仅从 Google 母表只读刷新专页信息，不会采集、回填或写表"
              onClick={onSyncDirectory}
            >
              <IconRefresh spinning={syncingDirectory} />
              <span>{syncingDirectory ? '读表中...' : '读表到本机'}</span>
            </button>

            {activeGroup && onOpenQuickImport ? (
              <>
                <button
                  type="button"
                  className="pl-btn"
                  data-testid="pl-group-quick-import-all-btn"
                  title="忽略今日已查标记，对组内全部成员重新生成计划"
                  onClick={() =>
                    onOpenQuickImport({
                      mode: 'group_all',
                      title: `全部重新检查 · ${activeGroup.name}`,
                      groupId: activeGroup.id,
                      pageIds: activeGroup.members.map((m) => m.pageId),
                      targetCountHint: activeGroup.memberCount,
                      recentDays: activeGroup.recentDays,
                      maxCount: activeGroup.maxCount,
                    })
                  }
                >
                  全部重新检查
                </button>
                <button
                  type="button"
                  className="pl-btn pl-btn-primary"
                  data-testid="pl-group-quick-import-unchecked-btn"
                  title="从平台查新：对常导组中今日未查成员生成真实写入计划（确认前 0 写）"
                  onClick={() =>
                    onOpenQuickImport({
                      mode: 'group_unchecked',
                      title: `查新 · ${activeGroup.name}（今日未查）`,
                      groupId: activeGroup.id,
                      pageIds: activeGroup.members
                        .filter((m) => m.status !== 'valid' || !m.checkEval?.checkedTodayForScope)
                        .map((m) => m.pageId),
                      targetCountHint: activeGroup.uncheckedTodayCount,
                      recentDays: activeGroup.recentDays,
                      maxCount: activeGroup.maxCount,
                    })
                  }
                >
                  <IconRefresh />
                  <span>查新 · 今日未查 {activeGroup.uncheckedTodayCount} 页</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className={
                  effectiveSelected.size > 0
                    ? 'pl-btn pl-btn-primary'
                    : 'pl-btn pl-btn-readonly-quiet'
                }
                data-testid="pl-batch-update-readonly-btn"
                title={
                  sandboxWritable
                    ? '对所选专页发起查新与仅追加导入（确认前 0 写）'
                    : '仅浏览，尚未开放导入；勾选专页可建常导组'
                }
                onClick={() => {
                  if (effectiveSelected.size > 0 && onOpenQuickImport) {
                    onOpenQuickImport({
                      mode: 'manual_selection',
                      title: `手动多选查新（共 ${effectiveSelected.size} 页）`,
                      pageIds: [...effectiveSelected],
                      targetCountHint: effectiveSelected.size,
                      hiddenSelectedCount,
                    });
                  } else {
                    onShowReadOnlyUpdateTip();
                  }
                }}
              >
                <IconRefresh />
                <span>
                  {effectiveSelected.size > 0
                    ? `查新 · 所选 ${effectiveSelected.size} 页`
                    : sandboxWritable
                      ? '请先勾选专页'
                      : '仅浏览，尚未开放导入'}
                </span>
              </button>
            )}
          </div>
        </div>

        {activeGroup && activeGroup.needsReviewCount > 0 ? (
          <div className="pl-banner pl-banner-warn" data-testid="pl-group-needs-review-banner">
            <IconAlert />
            <span>
              该常导组有 {activeGroup.needsReviewCount}{' '}
              个成员发生改绑、移除或来源变化，查新时将自动阻断，请先核对处理。
            </span>
            {onOpenEditGroup ? (
              <button
                type="button"
                className="pl-btn pl-btn-sm"
                onClick={() => onOpenEditGroup(activeGroup)}
              >
                去核对成员
              </button>
            ) : null}
          </div>
        ) : null}

        {directory.lastSyncError ? (
          <div className="pl-banner pl-banner-warn" data-testid="pl-dir-sync-error-banner">
            <span>
              <IconAlert /> 最近一次同步失败：{directory.lastSyncError}
              {directory.lastSyncedAtMs
                ? `（已保留 ${formatTimeHm(directory.lastSyncedAtMs)} 的上次成功快照，库存未清零）`
                : ''}
            </span>
          </div>
        ) : null}

        <div className="pl-tools">
          <label className="pl-search-box">
            <IconSearch />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="pl-dir-search-input"
              placeholder="搜索专页名、链接、派别、原表行号"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            <span className="pl-kbd">/</span>
          </label>

          <select
            className="pl-select"
            data-testid="pl-dir-platform-select"
            aria-label="按平台筛选"
            value={platformFilter}
            onChange={(e) => onPlatformChange(e.target.value as PlatformId | '')}
          >
            <option value="">全部平台</option>
            <option value="facebook">Facebook</option>
            <option value="instagram">Instagram</option>
            <option value="youtube">YouTube</option>
            <option value="tiktok">TikTok</option>
          </select>

          {!activeGroup && followedCount > 0 && onSelectFollowedPages ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-dir-select-followed-btn"
              title="快速勾选当前目录内全部已关注专页，可存为常导组"
              onClick={onSelectFollowedPages}
            >
              <IconStar filled /> 选中已关注 ({followedCount})
            </button>
          ) : null}
        </div>

        {(watchGroups.length > 0 || onOpenCreateGroup) && onSelectWatchGroup ? (
          <div className="pl-filter-pills-row" data-testid="pl-dir-watch-groups-bar">
            <span className="pl-pill-label" style={{ fontSize: 11, color: 'var(--pl-muted)' }}>
              常导组
            </span>
            <button
              type="button"
              className={`pl-pill-chip ${!activeGroup ? 'is-active' : ''}`}
              data-testid="pl-nav-group-all"
              onClick={() => onSelectWatchGroup(null)}
            >
              <span>全部专页</span>
              <span style={{ opacity: 0.7 }}>{allPagesCount}</span>
            </button>
            {watchGroups.map((grp) => (
              <button
                key={grp.id}
                type="button"
                data-testid={`pl-nav-group-${grp.id}`}
                className={`pl-pill-chip ${activeGroup?.id === grp.id ? 'is-active' : ''}`}
                title={`${grp.name}（${grp.memberCount} 页 · 今日未查 ${grp.uncheckedTodayCount}）`}
                onClick={() => onSelectWatchGroup(grp.id)}
              >
                <span className="pl-group-dot" aria-hidden="true" />
                <span>{grp.name}</span>
                <span style={{ opacity: 0.75 }}>
                  {grp.uncheckedTodayCount > 0
                    ? `${grp.uncheckedTodayCount}/${grp.memberCount}`
                    : grp.memberCount}
                </span>
              </button>
            ))}
            {onOpenCreateGroup ? (
              <button
                type="button"
                className="pl-pill-chip"
                data-testid="pl-nav-create-group"
                title="新建本机常导组（不修改云端表格）"
                onClick={() =>
                  onOpenCreateGroup(effectiveSelected.size > 0 ? [...effectiveSelected] : undefined)
                }
              >
                <span>+ 新建常导组</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {activeGroup && onChangeGroupSubTab ? (
          <div className="pl-tabs" role="tablist" aria-label="常导组内筛选">
            {(
              [
                { id: 'all', label: '全部成员', count: activeGroup.memberCount },
                {
                  id: 'unchecked_today',
                  label: '今日未查',
                  count: activeGroup.uncheckedTodayCount,
                },
                { id: 'pending', label: '待处理', count: activeGroup.pendingTodoCount },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={groupSubTab === t.id}
                data-testid={`pl-group-tab-${t.id}`}
                className={`pl-tab ${groupSubTab === t.id ? 'is-active' : ''}`}
                onClick={() => onChangeGroupSubTab(t.id)}
              >
                <span>{t.label}</span>
                <span className="pl-tab-count">{t.count}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="pl-tabs" role="tablist" aria-label="专页目录筛选">
            {(
              [
                { id: 'all', label: '全部', count: allPagesCount, title: '全部专页' },
                {
                  id: 'followed',
                  label: '已关注',
                  count: followedCount,
                  title: '个人关注专页（仅影响本地筛选，不触发同步或采集）',
                },
                {
                  id: 'linked',
                  label: '已关联',
                  count: linkedCount,
                  title: '已绑定有效子表的专页',
                },
                {
                  id: 'unindexed',
                  label: '待读取',
                  count: unindexedCount,
                  title: '已绑定子表但尚未读取到本地索引的专页（不含未关联）',
                },
                {
                  id: 'indexed',
                  label: '已索引',
                  count: indexedCount,
                  title: '已读取子表并建立本地索引的专页',
                },
                {
                  id: 'unlinked',
                  label: '未关联',
                  count: unlinkedCount,
                  title: '母表中尚未绑定子表链接的专页',
                },
                {
                  id: 'stale_3d',
                  label: '最新贴超 3 天',
                  count: stale3dCount,
                  title:
                    '仅统计已索引专页中「库存最新贴文发布时间」超过 3 天者；未读取或日期未知者不计入',
                },
                { id: 'error', label: '异常', count: errorCount, title: '子表读取异常的专页' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === t.id}
                title={t.title}
                data-testid={`pl-dir-tab-${t.id}`}
                className={`pl-tab ${statusFilter === t.id ? 'is-active' : ''}`}
                onClick={() => onStatusChange(t.id)}
              >
                <span>{t.label}</span>
                <span className="pl-tab-count">{t.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {effectiveSelected.size > 0 ? (
        <div className="pl-selection-bar" data-testid="pl-dir-selection-bar">
          <span>
            已选 <strong>{effectiveSelected.size}</strong> 页
            {hiddenSelectedCount > 0 ? (
              <span data-testid="pl-dir-hidden-selected-hint">
                （含当前筛选/折叠外 {hiddenSelectedCount} 页，预览将列出全部实际目标）
              </span>
            ) : null}
          </span>
          {onOpenQuickImport ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm pl-btn-primary"
              data-testid="pl-dir-selected-quick-import-btn"
              onClick={() =>
                onOpenQuickImport({
                  mode: 'manual_selection',
                  title: `手动多选查新（共 ${effectiveSelected.size} 页）`,
                  pageIds: [...effectiveSelected],
                  targetCountHint: effectiveSelected.size,
                  hiddenSelectedCount,
                })
              }
            >
              查新 · 所选 {effectiveSelected.size} 页
            </button>
          ) : null}
          {onOpenCreateGroup ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm"
              data-testid="pl-dir-save-as-group-btn"
              onClick={() => onOpenCreateGroup([...effectiveSelected])}
            >
              存为常导组
            </button>
          ) : null}
          {onClearSelectedPages ? (
            <button
              type="button"
              className="pl-btn pl-btn-sm pl-btn-ghost"
              data-testid="pl-dir-clear-selection-btn"
              onClick={onClearSelectedPages}
            >
              清空选择
            </button>
          ) : null}
        </div>
      ) : null}

      <div ref={scrollContainerRef} className="pl-scroll" data-testid="pl-dir-scroll">
        <div className="pl-dir-head">
          <div className="pl-dir-check-cell">
            {onToggleSelectVisiblePages ? (
              <input
                type="checkbox"
                data-testid="pl-dir-select-all-visible"
                aria-label={`全选当前可见 ${visibleSliceIds.length} 页`}
                title={
                  pages.length > visibleLimit
                    ? `仅全选当前可见前 ${visibleSliceIds.length} 页（共匹配 ${pages.length} 页）`
                    : `全选当前可见 ${visibleSliceIds.length} 页`
                }
                checked={allVisibleSelected}
                onChange={() => onToggleSelectVisiblePages(visibleSliceIds)}
              />
            ) : null}
          </div>
          <span>专页名称 / 链接</span>
          <span className="pl-dir-col-plat">平台</span>
          <span style={{ textAlign: 'right' }}>库存贴文</span>
          <span>最新发布 / 上次查新</span>
          <span>状态</span>
          <span style={{ textAlign: 'right' }}>操作</span>
        </div>

        {pages.length === 0 ? (
          <div style={{ padding: '42px 12px', textAlign: 'center', color: 'var(--pl-muted)' }}>
            {activeGroup
              ? groupSubTab === 'unchecked_today'
                ? '该常导组内今日未查专页为 0（全部已查或待核对）。'
                : groupSubTab === 'pending'
                  ? '该常导组内暂无待处理项。'
                  : '该常导组暂无匹配成员。'
              : '当前筛选条件下无匹配专页。'}
          </div>
        ) : (
          <>
            {visibleSlice.map((page) => {
              const normUrl = page.pageUrl.trim().toLowerCase().replace(/\/+$/, '');
              const activeWorkerStatus = normUrl ? runningByUrl.get(normUrl) : undefined;
              const isSyncingThis = syncingPageId === page.id;
              const isIndexed = page.subIndexedState === 'indexed';
              const displayName =
                page.pageName || page.pageNameZh || `第 ${page.sheetRowNumber} 行`;
              const isHighlighted = lastVisitedPageId === page.id;
              const isChecked = effectiveSelected.has(page.id);
              const checkEval =
                groupMemberByPageId?.get(page.id)?.checkEval ?? checkByPageId[page.id] ?? null;
              const checkBadge = formatCheckStatusLabel(checkEval);
              const groupMemberInfo = groupMemberByPageId?.get(page.id) ?? null;

              let inventoryDisplay = '—';
              let inventorySub = '未绑子表';
              if (isIndexed) {
                inventoryDisplay = page.cachedUniquePostCount.toLocaleString('en-US');
                inventorySub =
                  page.duplicateRowCount > 0 ? `含 ${page.duplicateRowCount} 重复行` : '已索引';
              } else if (page.subSheetSpreadsheetId) {
                inventoryDisplay =
                  page.masterPostCount !== null
                    ? page.masterPostCount.toLocaleString('en-US')
                    : '未读取';
                inventorySub = page.masterPostCount !== null ? '母表估计' : '未读取子表';
              }

              let dateDisplay = '未读取';
              if (isIndexed) {
                dateDisplay = page.latestPostPublishedAtIso
                  ? formatShortDate(page.latestPostPublishedAtIso, page.latestPostPublishedAtMs)
                  : '发布日期未知';
              } else if (!page.subSheetSpreadsheetId) {
                dateDisplay = '—';
              }
              const checkTimeSub = checkEval?.history
                ? `查新 ${formatTimeHm(checkEval.history.lastCheckedAtMs)} · ${checkBadge.label}`
                : `查新：${checkBadge.label}`;
              const dateTooltip = [
                `库存最新发布：${isIndexed ? (page.latestPostPublishedAtIso ?? '未知') : '未读取'}`,
                `上次成功查新（本机）：${checkEval?.history ? `${checkEval.history.lastCheckedLocalYmd} ${formatTimeHm(checkEval.history.lastCheckedAtMs)} (${checkBadge.label})` : checkBadge.label}`,
                `上次读表到本机：${page.subLastSyncedAtMs ? formatTimeHm(page.subLastSyncedAtMs) : '未读取'}`,
                ...(checkEval?.gapWarningText ? [`提示：${checkEval.gapWarningText}`] : []),
                ...(checkEval?.pendingTodoReason ? [`待办：${checkEval.pendingTodoReason}`] : []),
              ].join('\n');

              return (
                <div
                  key={page.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(page.id, el);
                    else rowRefs.current.delete(page.id);
                  }}
                  data-testid={`pl-dir-row-${page.sheetRowNumber}`}
                  className={`pl-dir-row ${isHighlighted ? 'is-highlighted' : ''} ${isChecked ? 'is-selected' : ''}`}
                  onClick={() => onOpenPage(page)}
                >
                  <div className="pl-dir-check-cell" onClick={(e) => e.stopPropagation()}>
                    {onToggleSelectPage ? (
                      <input
                        type="checkbox"
                        data-testid={`pl-dir-check-${page.sheetRowNumber}`}
                        aria-label={`选择专页 ${displayName}`}
                        checked={isChecked}
                        onChange={() => onToggleSelectPage(page.id)}
                      />
                    ) : null}
                  </div>
                  <div className="pl-face-cell">
                    <PageAvatar page={page} accountScopePrefix={accountScopePrefix} />
                    <div className="pl-page-meta">
                      <div className="pl-page-name-row">
                        <span className="pl-page-name" title={displayName}>
                          {displayName}
                        </span>
                        {page.pageNameZh && page.pageNameZh !== displayName ? (
                          <span
                            style={{
                              fontSize: 11.5,
                              color: 'var(--pl-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {page.pageNameZh}
                          </span>
                        ) : null}
                        {page.pageUrl ? (
                          <a
                            href={page.pageUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="pl-ext-link"
                            title={`打开原专页：${page.pageUrl}`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <IconExternalLink />
                          </a>
                        ) : null}
                      </div>
                      <div className="pl-page-sub">
                        <span>行 {page.sheetRowNumber}</span>
                        <span>·</span>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {cleanHostUrlLabel(page.pageUrl)}
                        </span>
                        {page.followersCount !== null ? (
                          <>
                            <span>·</span>
                            <span>粉 {formatCompactNumber(page.followersCount)}</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="pl-plat-cell pl-dir-col-plat">
                    <PlatformBadgeIcon platform={page.platform} />
                    <span>{platformDisplayName(page.platform)}</span>
                  </div>

                  <div className="pl-num-cell">
                    <span>{inventoryDisplay}</span>
                    <span className="pl-num-sub">{inventorySub}</span>
                  </div>

                  <div className="pl-date-cell" title={dateTooltip}>
                    <span>{dateDisplay}</span>
                    <span
                      className={`pl-date-sub ${checkBadge.tone === 'ok' ? 'pl-state-ok' : checkBadge.tone === 'warn' ? 'pl-state-warn' : ''}`}
                    >
                      {checkTimeSub}
                    </span>
                  </div>

                  <div className="pl-state-cell">
                    {groupMemberInfo && groupMemberInfo.status !== 'valid' ? (
                      <span
                        className="pl-state-warn"
                        title={groupMemberInfo.statusReason ?? '成员需核对'}
                      >
                        <IconAlert /> 待核对
                      </span>
                    ) : null}
                    {groupMemberInfo && groupMemberInfo.status !== 'valid'
                      ? null
                      : ((() => {
                          const pageBatch = writeBatches.find(
                            (b) =>
                              b.pageId === page.id &&
                              (b.status === 'running' ||
                                b.status === 'paused' ||
                                b.status === 'pending_review'),
                          );
                          if (pageBatch) {
                            if (pageBatch.status === 'running') {
                              return (
                                <span
                                  className="pl-state-ok"
                                  data-testid={`pl-row-stage-${page.sheetRowNumber}`}
                                >
                                  <IconRefresh spinning />{' '}
                                  {formatWriteStageLabel(pageBatch.currentStage)}
                                </span>
                              );
                            }
                            return (
                              <span
                                className="pl-state-warn"
                                data-testid={`pl-row-stage-${page.sheetRowNumber}`}
                              >
                                <IconAlert /> {pageBatch.status === 'paused' ? '已暂停' : '待核对'}
                              </span>
                            );
                          }
                          return null;
                        })() ??
                        (activeWorkerStatus ? (
                          <span className="pl-state-ok">
                            <IconRefresh spinning /> {activeWorkerStatus}
                          </span>
                        ) : isSyncingThis ? (
                          <span className="pl-state-ok">
                            <IconRefresh spinning /> 读取子表中
                          </span>
                        ) : page.subLastSyncError ? (
                          <span className="pl-state-warn" title={page.subLastSyncError}>
                            <IconAlert /> 子表读取异常
                          </span>
                        ) : isIndexed ? (
                          <span className="pl-state-ok">
                            <IconCheckCircle /> 已同步
                          </span>
                        ) : page.subSheetSpreadsheetId ? (
                          <span className="pl-state-muted">
                            <IconClock /> 待读取
                          </span>
                        ) : (
                          <span className="pl-state-muted">未关联</span>
                        )))}
                  </div>

                  <div className="pl-action-cell" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className={`pl-star-btn ${followedPageIds.has(page.id) ? 'is-on' : ''}`}
                      data-testid={`pl-dir-follow-btn-${page.sheetRowNumber}`}
                      aria-pressed={followedPageIds.has(page.id)}
                      title={
                        followedPageIds.has(page.id)
                          ? '取消关注此专页'
                          : '关注此专页（仅影响个人筛选，不触发同步或采集）'
                      }
                      onClick={() => onToggleFollowPage(page.id, !followedPageIds.has(page.id))}
                    >
                      <IconStar filled={followedPageIds.has(page.id)} />
                    </button>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid={`pl-dir-update-btn-${page.sheetRowNumber}`}
                      title={
                        sandboxWritable && page.subSheetSpreadsheetId
                          ? '从平台查新并仅追加新贴至子表（确认前 0 写）'
                          : '仅浏览，尚未开放导入；点击查看说明'
                      }
                      onClick={() => {
                        if (onOpenQuickImport) {
                          onOpenQuickImport({
                            mode: 'single_page',
                            title: `导入新贴 · ${displayName}`,
                            pageIds: [page.id],
                            targetCountHint: 1,
                            ...(activeGroup
                              ? {
                                  recentDays: activeGroup.recentDays,
                                  maxCount: activeGroup.maxCount,
                                }
                              : {}),
                          });
                        } else if (
                          sandboxWritable &&
                          page.subSheetSpreadsheetId &&
                          onRequestSinglePageUpdate
                        ) {
                          onRequestSinglePageUpdate(page);
                        } else {
                          onShowReadOnlyUpdateTip(displayName);
                        }
                      }}
                    >
                      <IconRefresh />
                      <span>导入新贴</span>
                    </button>
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-icon"
                      title="进入该专页贴文库"
                      onClick={() => onOpenPage(page)}
                    >
                      <IconChevronRight />
                    </button>
                  </div>
                </div>
              );
            })}
            {pages.length > visibleLimit ? (
              <div className="pl-pager">
                <span>
                  已显示 {visibleLimit} / {pages.length} 个专页
                </span>
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  onClick={() => setVisibleLimit((n) => n + 150)}
                >
                  再加载 150 个专页
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
