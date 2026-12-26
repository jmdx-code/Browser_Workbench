import type { ReactElement } from 'react';
import type { LibraryDirectoryRecord } from './library-api.js';
import {
  IconBookmark,
  IconBooks,
  IconEdit,
  IconGrid,
  IconSidebarToggle,
  IconSliders,
  IconSparkle,
} from './library-icons.js';

export type LibrarySidebarRoute =
  'directory' | 'page' | 'all' | 'bookmarks' | 'overview' | 'instant';

export interface LibrarySidebarProps {
  readonly sideCollapsed: boolean;
  readonly route: LibrarySidebarRoute;
  readonly directories?: readonly LibraryDirectoryRecord[];
  readonly activeDirId?: string | null;
  readonly activeDirectory: LibraryDirectoryRecord | null;
  readonly instantCrawlCount?: number;
  readonly bookmarksCount?: number;
  readonly totalOverviewPosts?: number;
  readonly onReturnToDirectory: () => void;
  readonly onSelectLibrary?: (dir: LibraryDirectoryRecord) => void;
  readonly onOpenAddLibrary?: () => void;
  readonly onEditLibrary?: (dir: LibraryDirectoryRecord) => void;
  readonly onOpenAllPosts: () => void;
  readonly onOpenInstantFeed?: () => void;
  readonly onOpenBookmarks: () => void;
  readonly onOpenSettings: () => void;
  readonly onToggleCollapse: () => void;
}

export function LibrarySidebar({
  sideCollapsed,
  route,
  directories = [],
  activeDirId = null,
  activeDirectory,
  instantCrawlCount = 0,
  bookmarksCount = 0,
  totalOverviewPosts,
  onReturnToDirectory,
  onSelectLibrary,
  onOpenAddLibrary,
  onEditLibrary,
  onOpenAllPosts,
  onOpenInstantFeed,
  onOpenBookmarks,
  onOpenSettings,
  onToggleCollapse,
}: LibrarySidebarProps): ReactElement {
  const libList = directories.length > 0 ? directories : activeDirectory ? [activeDirectory] : [];
  const computedOverviewTotal =
    totalOverviewPosts ??
    libList.reduce(
      (sum, d) => sum + (Number.isFinite(d.totalCachedPosts) ? d.totalCachedPosts : 0),
      0,
    );

  return (
    <aside
      className={`pl-side ${sideCollapsed ? 'is-collapsed' : ''}`}
      data-testid="pl-inner-sidebar"
      aria-label="贴文库导航"
    >
      <div className="pl-side-label">总览</div>
      <button
        type="button"
        data-testid="pl-nav-all-posts"
        className={`pl-nav-btn ${route === 'overview' ? 'is-active' : ''}`}
        title="全部库总览（跨库混合瀑布流）"
        onClick={onOpenAllPosts}
      >
        <IconGrid />
        <span className="pl-nav-text">全部库总览</span>
        <span className="pl-nav-count">{computedOverviewTotal}</span>
      </button>

      {onOpenInstantFeed ? (
        <button
          type="button"
          data-testid="pl-nav-instant"
          className={`pl-nav-btn ${route === 'instant' ? 'is-active' : ''}`}
          title="即时采集库（临时链接采集结果，可复制或收进自建库）"
          onClick={onOpenInstantFeed}
        >
          <IconSparkle />
          <span className="pl-nav-text">即时采集</span>
          {instantCrawlCount > 0 ? <span className="pl-nav-count">{instantCrawlCount}</span> : null}
        </button>
      ) : null}

      <button
        type="button"
        data-testid="pl-nav-bookmarks"
        className={`pl-nav-btn ${route === 'bookmarks' ? 'is-active' : ''}`}
        title="我的收藏（跨库全局收藏与 3 拼画板）"
        onClick={onOpenBookmarks}
      >
        <IconBookmark />
        <span className="pl-nav-text">我的收藏</span>
        {bookmarksCount > 0 ? <span className="pl-nav-count">{bookmarksCount}</span> : null}
      </button>

      <hr className="pl-side-hr" />

      <div className="pl-nav-group-head">
        <span className="pl-side-label" style={{ padding: 0, margin: 0 }}>
          我的库
        </span>
        {onOpenAddLibrary ? (
          <button
            type="button"
            className="pl-nav-add-btn"
            data-testid="pl-nav-add-library-btn"
            title="新建自建贴文库或关联专页目录"
            onClick={onOpenAddLibrary}
          >
            <span>+ 添加</span>
          </button>
        ) : null}
      </div>

      {libList.map((dir) => {
        const isDirectoryKind = dir.libraryKind !== 'post_list';
        const isSelectedLib =
          dir.id === (activeDirId ?? activeDirectory?.id ?? null) &&
          (route === 'directory' || route === 'all' || route === 'page');
        const testId =
          isDirectoryKind && dir.id === (activeDirId ?? activeDirectory?.id ?? null)
            ? 'pl-nav-directory'
            : `pl-nav-lib-${dir.id}`;
        const countDisplay = dir.totalCachedPosts > 0 ? dir.totalCachedPosts : dir.pageCount;

        return (
          <div key={dir.id} className="pl-nav-lib-row">
            <button
              type="button"
              data-testid={testId}
              className={`pl-nav-btn ${isSelectedLib ? 'is-active' : ''}`}
              title={`${dir.name}（${isDirectoryKind ? '专页目录库' : '自建贴文库'}）`}
              onClick={() => {
                if (onSelectLibrary) {
                  onSelectLibrary(dir);
                  return;
                }
                onReturnToDirectory();
              }}
            >
              {isDirectoryKind ? <IconBooks /> : <IconGrid />}
              <span className="pl-nav-text">{dir.name}</span>
              {!sideCollapsed ? (
                <span className="pl-nav-lib-type">{isDirectoryKind ? '目录' : '贴文'}</span>
              ) : null}
              <span className="pl-nav-count">{countDisplay}</span>
            </button>
            {onEditLibrary && !sideCollapsed ? (
              <button
                type="button"
                className="pl-nav-lib-edit-btn"
                data-testid={`pl-nav-edit-lib-${dir.id}`}
                title="编辑库名称与表格链接"
                aria-label={`编辑 ${dir.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditLibrary(dir);
                }}
              >
                <IconEdit />
              </button>
            ) : null}
          </div>
        );
      })}

      <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
        <hr className="pl-side-hr" />
        <button
          type="button"
          className="pl-nav-btn"
          data-testid="pl-side-settings-btn"
          title="载体方案与库设置"
          onClick={onOpenSettings}
        >
          <IconSliders />
          <span className="pl-nav-text">载体与设置</span>
        </button>
        <button
          type="button"
          className="pl-nav-btn pl-side-collapse-btn"
          data-testid="pl-side-collapse-btn"
          title={sideCollapsed ? '展开侧栏' : '收起侧栏'}
          onClick={onToggleCollapse}
        >
          <IconSidebarToggle />
          <span className="pl-nav-text">{sideCollapsed ? '展开侧栏' : '收起侧栏'}</span>
        </button>
      </div>
    </aside>
  );
}
