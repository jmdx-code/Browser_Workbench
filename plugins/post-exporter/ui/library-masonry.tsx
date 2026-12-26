import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import {
  avatarInitials,
  avatarToneForSeed,
  buildLibraryThumbUrl,
  formatCompactNumber,
  formatMonthDay,
  formatViralMultiplierTooltip,
  isPostBookmarkable,
  primaryDisplayCopy,
  type LibraryPostRecord,
} from './library-api.js';
import {
  IconBookmark,
  IconCheckCircle,
  IconCopy,
  IconHeart,
  IconImagePlaceholder,
  IconMessage,
  IconStar,
} from './library-icons.js';
import {
  HighlightedLiteralText,
  buildWidthAwareSnippet,
  getMatchedSearchFieldRawText,
} from './library-reading-api.js';

export interface LibraryMasonryProps {
  readonly posts: readonly LibraryPostRecord[];
  readonly viewMode?: 'gallery' | 'copy';
  readonly selectedIds: ReadonlySet<string>;
  readonly accountScopePrefix: string | null;
  readonly searchQuery?: string;
  readonly showFollowToggle?: boolean;
  readonly showSourceLibraryTag?: boolean;
  readonly followedPageIds?: ReadonlySet<string>;
  readonly onToggleFollowPage?: (pageId: string, nextFollowed: boolean) => void;
  readonly onToggleSelect: (postId: string, shiftKey: boolean) => void;
  readonly onToggleBookmark: (post: LibraryPostRecord) => void;
  readonly onToggleRead?: (post: LibraryPostRecord, nextRead: boolean) => void;
  readonly onCopyPostText?: (post: LibraryPostRecord) => void;
  readonly onOpenPreview: (post: LibraryPostRecord) => void;
}

function CardMedia({
  post,
  accountScopePrefix,
  onToggleBookmark,
}: {
  readonly post: LibraryPostRecord;
  readonly accountScopePrefix: string | null;
  readonly onToggleBookmark: (post: LibraryPostRecord) => void;
}): ReactElement {
  const [failed, setFailed] = useState(false);
  const showImg = post.hasThumb && !failed;
  const isVideo = /video|reel/i.test(post.postType || '');
  return (
    <div className="pl-card-media pl-pin-media">
      {showImg ? (
        <img
          src={buildLibraryThumbUrl('post', post.id, accountScopePrefix)}
          alt={post.postId || `行 ${post.sheetRowNumber}`}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 6,
            padding: '28px 12px',
            fontSize: 11.5,
          }}
        >
          <IconImagePlaceholder />
          <span>{post.hasThumb ? '封面暂不可用' : '无封面图'}</span>
        </div>
      )}
      <button
        type="button"
        className={`pl-pin-save-pill ${post.bookmarked ? 'is-saved' : ''}`}
        title={
          post.bookmarked
            ? '取消收藏'
            : isPostBookmarkable(post)
              ? '一键存入收藏画板'
              : '缺少唯一可靠贴文 ID，暂不支持直接收藏'
        }
        onClick={(e) => {
          e.stopPropagation();
          onToggleBookmark(post);
        }}
      >
        {post.bookmarked ? '已收藏' : '收藏'}
      </button>
      {post.postType ? (
        <span className={isVideo ? 'pl-pin-duration' : 'pl-card-type'}>{post.postType}</span>
      ) : null}
    </div>
  );
}

export function LibraryMasonry({
  posts,
  viewMode = 'gallery',
  selectedIds,
  accountScopePrefix,
  searchQuery = '',
  showFollowToggle = false,
  showSourceLibraryTag = false,
  followedPageIds,
  onToggleFollowPage,
  onToggleSelect,
  onToggleBookmark,
  onToggleRead,
  onCopyPostText,
  onOpenPreview,
}: LibraryMasonryProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [colCount, setColCount] = useState(viewMode === 'copy' ? 3 : 4);
  const [cardTextWidthPx, setCardTextWidthPx] = useState(viewMode === 'copy' ? 260 : 200);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    const defaultCols = viewMode === 'copy' ? 3 : 4;
    if (!el || typeof ResizeObserver !== 'function') {
      setColCount(defaultCols);
      return;
    }
    const stepPx = viewMode === 'copy' ? 294 : 240;
    const maxCols = viewMode === 'copy' ? 6 : 8;
    const computeLayout = (width: number) => {
      if (width <= 0) {
        setColCount(defaultCols);
        return;
      }
      const cols = Math.max(2, Math.min(maxCols, Math.floor((width + 14) / stepPx)));
      const colW = Math.max(160, Math.floor((width - (cols - 1) * 14) / cols) - 24);
      setColCount(cols);
      setCardTextWidthPx((prev) => (Math.abs(prev - colW) >= 8 ? colW : prev));
    };
    computeLayout(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      computeLayout(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewMode]);

  const gallerySnippetUnits = Math.max(
    viewMode === 'copy' ? 72 : 26,
    Math.floor((cardTextWidthPx * (viewMode === 'copy' ? 5.5 : 2.1)) / 7),
  );
  const galleryPrefixUnits = Math.min(
    14,
    Math.max(4, Math.floor(Math.max(60, cardTextWidthPx - 78) / 14)),
  );

  const handleCopyText = (e: MouseEvent, post: LibraryPostRecord, textToCopy: string) => {
    e.stopPropagation();
    if (onCopyPostText) {
      onCopyPostText(post);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(textToCopy);
    }
    setCopiedId(post.id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === post.id ? null : cur));
    }, 1400);
  };

  return (
    <div
      ref={containerRef}
      className="pl-masonry pl-uniform-grid"
      data-testid="pl-masonry-gallery"
      data-view-mode={viewMode}
      style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
    >
      {posts.map((post) => {
        const isSelected = selectedIds.has(post.id);
        const display = primaryDisplayCopy(post);
        const authorLabel = post.pageName || post.pageNameZh || `行 ${post.sheetRowNumber}`;
        const isFollowed = followedPageIds
          ? followedPageIds.has(post.pageId)
          : Boolean(post.pageFollowed);
        const trimmedQuery = searchQuery.trim();
        const hit = trimmedQuery ? post.searchHit : undefined;
        const isHotLikes = (post.likesCount ?? 0) >= 1000;
        const audioSnippet = (post.audioTextZh || post.audioText || '').trim();
        const dateLabel = formatMonthDay(post.publishedAtText, post.publishedAtEpochMs);

        if (viewMode === 'copy') {
          return (
            <article
              key={post.id}
              data-testid={`pl-copy-card-${post.sheetRowNumber}`}
              data-post-id={post.id}
              className={`pl-copy-card ${isSelected ? 'is-selected' : ''} ${post.isRead ? 'is-read' : ''}`}
              onClick={() => onOpenPreview(post)}
            >
              <div className="pl-copy-card-head">
                <div className="pl-copy-head-top">
                  <span className={`pl-likes-hero ${isHotLikes ? 'is-hot' : ''}`} title="点赞量">
                    <IconHeart />
                    <span className="pl-num-tab">{formatCompactNumber(post.likesCount)}</span>
                  </span>
                  {post.viralMultiplier !== undefined &&
                  post.viralMultiplier !== null &&
                  post.viralMultiplier >= 2 ? (
                    <span
                      className={`pl-viral-chip ${post.viralMultiplier >= 5 ? 'is-hot' : ''}`}
                      data-testid={`pl-gallery-viral-${post.sheetRowNumber}`}
                      title={formatViralMultiplierTooltip(post)}
                    >
                      {post.viralMultiplier.toFixed(1)}×
                    </span>
                  ) : null}
                  {!post.isRead ? (
                    <span className="pl-unread-dot-mini" title="未读" />
                  ) : (
                    <span className="pl-read-tag-quiet">已读</span>
                  )}
                  {showSourceLibraryTag && post.directoryName ? (
                    <span className="pl-src-lib-tag" title={post.directoryName}>
                      {post.directoryName}
                    </span>
                  ) : null}
                  <span style={{ flex: 1 }} />
                  <button
                    type="button"
                    className={`pl-check ${isSelected ? 'is-on' : ''}`}
                    aria-label={`选择第 ${post.sheetRowNumber} 行`}
                    aria-pressed={isSelected}
                    onClick={(e: MouseEvent) => {
                      e.stopPropagation();
                      onToggleSelect(post.id, e.shiftKey);
                    }}
                  >
                    {isSelected ? (
                      <svg
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                        className="pl-check-svg"
                      >
                        <path
                          d="M3.5 8.2L6.6 11.3L12.6 4.8"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : null}
                  </button>
                </div>

                <div className="pl-copy-head-meta">
                  <span
                    className="pl-recent-av"
                    style={{ background: avatarToneForSeed(authorLabel) }}
                  >
                    {avatarInitials(authorLabel)}
                  </span>
                  <span className="pl-pin-author" title={authorLabel}>
                    {authorLabel}
                  </span>
                  {dateLabel ? <span>· {dateLabel}</span> : null}
                  <span>#{post.sheetRowNumber}</span>
                </div>
              </div>

              <div className="pl-copy-card-body">
                <div className="pl-copy-body">
                  {hit ? (
                    hit.isMetadataOnly ? (
                      <>
                        <span
                          className="pl-hit-source-pill pl-hit-source-meta"
                          style={{ marginRight: 5 }}
                          data-testid={`pl-gallery-hit-source-${post.sheetRowNumber}`}
                        >
                          {hit.metaMatchLabels.join(' · ')}
                        </span>
                        {display.text}
                      </>
                    ) : (
                      <>
                        <span
                          className="pl-hit-source-pill"
                          style={{ marginRight: 5 }}
                          data-testid={`pl-gallery-hit-source-${post.sheetRowNumber}`}
                        >
                          {hit.primaryFieldLabel}
                        </span>
                        <HighlightedLiteralText
                          text={buildWidthAwareSnippet(
                            getMatchedSearchFieldRawText(post, trimmedQuery),
                            trimmedQuery,
                            gallerySnippetUnits,
                            {
                              prefixRatio: 0.18,
                              maxPrefixUnits: galleryPrefixUnits,
                            },
                          )}
                          query={trimmedQuery}
                        />
                      </>
                    )
                  ) : (
                    <>
                      {!display.isTranslated && display.sourceTag === '原文' ? (
                        <span className="pl-tag-amber" style={{ marginRight: 5, fontSize: 11 }}>
                          [待译]
                        </span>
                      ) : null}
                      {display.text || '（暂无文案）'}
                    </>
                  )}
                </div>

                {audioSnippet ? (
                  <div className="pl-copy-audio-snippet" title={audioSnippet}>
                    <strong>口播：</strong>
                    {audioSnippet}
                  </div>
                ) : null}
              </div>

              <div className="pl-copy-card-foot">
                {post.hasThumb ? (
                  <div className="pl-copy-mini-thumb" title="点击打开大图/视频">
                    <img
                      src={buildLibraryThumbUrl('post', post.id, accountScopePrefix)}
                      alt={post.postId || `行 ${post.sheetRowNumber}`}
                      loading="lazy"
                    />
                    {/video|reel/i.test(post.postType || '') ? (
                      <span className="pl-copy-mini-play">▶</span>
                    ) : null}
                  </div>
                ) : null}

                <div className="pl-copy-actions">
                  <button
                    type="button"
                    className="pl-copy-act-btn"
                    data-testid={`pl-copy-card-copy-btn-${post.sheetRowNumber}`}
                    onClick={(e) => handleCopyText(e, post, display.text)}
                  >
                    <IconCopy />
                    <span>{copiedId === post.id ? '已复制' : '复制文案'}</span>
                  </button>
                  <button
                    type="button"
                    className={`pl-copy-act-btn ${post.bookmarked ? 'is-active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleBookmark(post);
                    }}
                  >
                    <IconBookmark filled={post.bookmarked} />
                    <span>{post.bookmarked ? '已藏' : '收藏'}</span>
                  </button>
                  {onToggleRead ? (
                    <button
                      type="button"
                      className={`pl-copy-act-btn ${post.isRead ? 'is-active' : ''}`}
                      title={post.isRead ? '点击恢复为未读' : '标记为已读'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleRead(post, !post.isRead);
                      }}
                    >
                      <IconCheckCircle />
                      <span>{post.isRead ? '已读' : '标已读'}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </article>
          );
        }

        return (
          <article
            key={post.id}
            data-testid={`pl-gallery-card-${post.sheetRowNumber}`}
            data-post-id={post.id}
            className={`pl-card pl-masonry-card ${isSelected ? 'is-selected' : ''} ${post.isRead ? 'is-read' : ''}`}
            onClick={() => onOpenPreview(post)}
          >
            <div style={{ position: 'relative' }}>
              <div className={`pl-card-check pl-pin-check ${isSelected ? 'is-on' : ''}`}>
                <button
                  type="button"
                  className={`pl-check ${isSelected ? 'is-on' : ''}`}
                  aria-label={`选择第 ${post.sheetRowNumber} 行`}
                  aria-pressed={isSelected}
                  onClick={(e: MouseEvent) => {
                    e.stopPropagation();
                    onToggleSelect(post.id, e.shiftKey);
                  }}
                >
                  {isSelected ? (
                    <svg
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                      className="pl-check-svg"
                    >
                      <path
                        d="M3.5 8.2L6.6 11.3L12.6 4.8"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : null}
                </button>
              </div>
              <CardMedia
                post={post}
                accountScopePrefix={accountScopePrefix}
                onToggleBookmark={onToggleBookmark}
              />
            </div>

            <div className="pl-card-body pl-pin-footer">
              <div className="pl-card-copy pl-pin-caption">
                {hit ? (
                  hit.isMetadataOnly ? (
                    <>
                      <span
                        className="pl-hit-source-pill pl-hit-source-meta"
                        style={{ marginRight: 5 }}
                        data-testid={`pl-gallery-hit-source-${post.sheetRowNumber}`}
                      >
                        {hit.metaMatchLabels.join(' · ')}
                      </span>
                      {display.text}
                    </>
                  ) : (
                    <>
                      <span
                        className="pl-hit-source-pill"
                        style={{ marginRight: 5 }}
                        data-testid={`pl-gallery-hit-source-${post.sheetRowNumber}`}
                      >
                        {hit.primaryFieldLabel}
                      </span>
                      <HighlightedLiteralText
                        text={buildWidthAwareSnippet(
                          getMatchedSearchFieldRawText(post, trimmedQuery),
                          trimmedQuery,
                          gallerySnippetUnits,
                          {
                            prefixRatio: 0.18,
                            maxPrefixUnits: galleryPrefixUnits,
                          },
                        )}
                        query={trimmedQuery}
                      />
                    </>
                  )
                ) : (
                  <>
                    {!display.isTranslated && display.sourceTag === '原文' ? (
                      <span className="pl-tag-amber" style={{ marginRight: 5, fontSize: 11 }}>
                        [待译]
                      </span>
                    ) : null}
                    {display.text}
                  </>
                )}
              </div>

              {/* Author row separated cleanly from likes/source-lib row */}
              <div className="pl-pin-author-row">
                <span
                  className="pl-recent-av pl-pin-avatar"
                  style={{ background: avatarToneForSeed(authorLabel) }}
                >
                  {avatarInitials(authorLabel)}
                </span>
                <span className="pl-pin-author" title={authorLabel}>
                  {authorLabel}
                </span>
                {onToggleRead ? (
                  <button
                    type="button"
                    className={`pl-read-btn ${post.isRead ? 'is-read' : ''}`}
                    data-testid={`pl-gallery-read-btn-${post.sheetRowNumber}`}
                    title={post.isRead ? '已读（点击恢复为未读）' : '标记为已读'}
                    aria-label={post.isRead ? '恢复为未读' : '标记为已读'}
                    aria-pressed={Boolean(post.isRead)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleRead(post, !post.isRead);
                    }}
                  >
                    <IconCheckCircle />
                  </button>
                ) : !post.isRead ? (
                  <span className="pl-unread-dot-mini" title="未读" />
                ) : (
                  <span className="pl-read-tag-quiet">已读</span>
                )}
                {showFollowToggle && onToggleFollowPage ? (
                  <button
                    type="button"
                    className={`pl-star-btn ${isFollowed ? 'is-on' : ''}`}
                    data-testid={`pl-gallery-follow-btn-${post.sheetRowNumber}`}
                    title={isFollowed ? '取消关注此专页' : '关注此专页（仅影响个人筛选）'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleFollowPage(post.pageId, !isFollowed);
                    }}
                  >
                    <IconStar filled={isFollowed} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`pl-bm-btn ${post.bookmarked ? 'is-on' : ''}`}
                  style={
                    !post.bookmarked && !isPostBookmarkable(post) ? { opacity: 0.45 } : undefined
                  }
                  title={
                    post.bookmarked
                      ? '取消收藏'
                      : isPostBookmarkable(post)
                        ? '本地收藏'
                        : '缺少唯一可靠贴文 ID（无 ID 或重复 ID），暂不支持直接收藏'
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleBookmark(post);
                  }}
                >
                  <IconBookmark filled={post.bookmarked} />
                </button>
              </div>

              {/* Unobstructed prominent Likes + Viral + Comments + Date row */}
              <div className="pl-pin-stats-row">
                <span
                  className={`pl-likes-hero ${isHotLikes ? 'is-hot' : ''}`}
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  title="点赞量"
                >
                  <IconHeart />
                  <span className="pl-num-tab" style={{ whiteSpace: 'nowrap' }}>
                    {formatCompactNumber(post.likesCount)}
                  </span>
                </span>
                {post.viralMultiplier !== undefined &&
                post.viralMultiplier !== null &&
                post.viralMultiplier >= 2 ? (
                  <span
                    className={`pl-viral-chip ${post.viralMultiplier >= 5 ? 'is-hot' : ''}`}
                    data-testid={`pl-gallery-viral-${post.sheetRowNumber}`}
                    title={formatViralMultiplierTooltip(post)}
                  >
                    {post.viralMultiplier.toFixed(1)}×
                  </span>
                ) : null}
                <span
                  className="pl-card-metric"
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  title="留言量"
                >
                  <IconMessage />
                  {formatCompactNumber(post.commentsCount)}
                </span>
                <span style={{ flex: 1 }} />
                {dateLabel ? (
                  <span className="pl-card-date" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                    {dateLabel}
                  </span>
                ) : null}
              </div>

              {post.audioState === 'missing' || (showSourceLibraryTag && post.directoryName) ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  {post.audioState === 'missing' ? (
                    <span
                      className="pl-tag-amber"
                      style={{ fontSize: 10, whiteSpace: 'nowrap', flexShrink: 0 }}
                    >
                      缺音频
                    </span>
                  ) : (
                    <span />
                  )}
                  {showSourceLibraryTag && post.directoryName ? (
                    <span
                      className="pl-src-lib-tag"
                      style={{
                        maxWidth: 120,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={`来源库：${post.directoryName}`}
                    >
                      {post.directoryName}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}
