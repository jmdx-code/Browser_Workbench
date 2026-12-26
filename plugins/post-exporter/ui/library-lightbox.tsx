import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { getClient, type WorkbenchClientApi } from './types.js';
import {
  avatarInitials,
  avatarToneForSeed,
  buildLibraryThumbUrl,
  fetchLibraryPostDetail,
  formatCompactNumber,
  formatShortDate,
  formatViralMultiplierTooltip,
  isPostBookmarkable,
  platformDisplayName,
  type LibraryPostRecord,
} from './library-api.js';
import {
  HighlightedLiteralText,
  evaluatePostSearchHit,
  findLiteralMatchRanges,
  matchFieldLabel,
  type LibraryMatchFieldKey,
  type LibraryReadingLightboxAnchor,
  type LibrarySearchField,
} from './library-reading-api.js';
import {
  normalizeCopyFieldText,
  type CollectionCopyFieldKey,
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
import type { ActiveCollectionLocateMeta } from './use-collection-navigation.js';
import {
  IconArrowLeft,
  IconBookmark,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconHeart,
  IconImagePlaceholder,
  IconList,
  IconMessage,
  IconWaveform,
} from './library-icons.js';

export interface LibraryLightboxProps {
  readonly post: LibraryPostRecord;
  readonly index: number;
  readonly total: number;
  readonly accountScopePrefix: string | null;
  readonly searchQuery?: string;
  readonly searchField?: LibrarySearchField;
  readonly hasPageScope?: boolean;
  readonly initialAnchor?: LibraryReadingLightboxAnchor | null;
  readonly collectionLocate?: ActiveCollectionLocateMeta | null;
  readonly onReadingAnchorChange?: (anchor: LibraryReadingLightboxAnchor) => void;
  readonly onClose: () => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onToggleBookmark: (post: LibraryPostRecord) => void;
  readonly onMarkRead?: (postIds: readonly string[], read: boolean) => void;
  readonly onSaveCopyClip?: (
    input: Omit<SaveCopyClipApiInput, 'directoryId'>,
  ) => Promise<SaveCopyClipApiResult | null>;
  readonly onSaveVisualItem?: (
    input: Omit<SaveVisualApiInput, 'directoryId'>,
  ) => Promise<SaveVisualApiResult | null>;
  readonly onOpenFolderForItem?: (item: CollectionItemSummaryRecord) => void;
  readonly onLocateInSubSheet: (post: LibraryPostRecord) => void;
  readonly onNotify: (msg: string) => void;
}

interface TextHitEntry {
  readonly globalIdx: number;
  readonly field: LibraryMatchFieldKey;
  readonly localIdx: number;
}

const MAX_POST_DETAIL_CACHE_ENTRIES = 100;
const postDetailCacheByClient = new WeakMap<WorkbenchClientApi, Map<string, LibraryPostRecord>>();

function getPostDetailCache(client: WorkbenchClientApi): Map<string, LibraryPostRecord> {
  let cache = postDetailCacheByClient.get(client);
  if (!cache) {
    cache = new Map<string, LibraryPostRecord>();
    postDetailCacheByClient.set(client, cache);
  }
  return cache;
}

function buildPostDetailCacheKey(post: LibraryPostRecord): string {
  return `${post.accountScope ?? ''}\u0000${post.directoryId}\u0000${post.id}\u0000${post.updatedAtMs ?? 0}`;
}

function writePostDetailCache(
  cache: Map<string, LibraryPostRecord>,
  key: string,
  detail: LibraryPostRecord,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_POST_DETAIL_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, detail);
}

export function LibraryLightbox({
  post,
  index,
  total,
  accountScopePrefix,
  searchQuery = '',
  searchField = 'all',
  hasPageScope = false,
  initialAnchor = null,
  collectionLocate = null,
  onReadingAnchorChange,
  onClose,
  onPrev,
  onNext,
  onToggleBookmark,
  onMarkRead,
  onSaveCopyClip,
  onSaveVisualItem,
  onOpenFolderForItem,
  onLocateInSubSheet,
  onNotify,
}: LibraryLightboxProps): ReactElement {
  const [imgFailed, setImgFailed] = useState(false);
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const [recalcNotice, setRecalcNotice] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<{
    readonly postId: string;
    readonly detail: LibraryPostRecord;
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selectionState, setSelectionState] = useState<FieldSelectionState>({ kind: 'none' });
  const [clippingField, setClippingField] = useState<CollectionCopyFieldKey | null>(null);
  const [savingVisual, setSavingVisual] = useState(false);
  const [localCopyConfirmOpen, setLocalCopyConfirmOpen] = useState(false);
  const [rightsChecked, setRightsChecked] = useState(false);
  const [lastSavedItem, setLastSavedItem] = useState<{
    readonly item: CollectionItemSummaryRecord;
    readonly summary: string;
  } | null>(null);
  const copyPaneRef = useRef<HTMLDivElement | null>(null);
  const collectionMarkRef = useRef<HTMLElement | null>(null);
  const markRefs = useRef<Map<string, HTMLElement>>(new Map());
  const prevPostIdRef = useRef<string>(post.id);
  const prevContentSigRef = useRef<string>('');
  const prevHitCountRef = useRef<number>(0);
  const autoReadMarkedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!onMarkRead || post.isRead || autoReadMarkedRef.current.has(post.id)) {
      return;
    }
    const postId = post.id;
    const timer = window.setTimeout(() => {
      autoReadMarkedRef.current.add(postId);
      onMarkRead([postId], true);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [post.id, post.isRead, onMarkRead]);

  useEffect(() => {
    const client = getClient();
    if (!client || !post.id || !post.directoryId || post.hasFullTextTruncated === false) {
      setDetailState(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    const cache = getPostDetailCache(client);
    const cacheKey = buildPostDetailCacheKey(post);
    const cached = cache.get(cacheKey);
    if (cached) {
      setDetailState({ postId: post.id, detail: cached });
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    const controller = new AbortController();
    let disposed = false;
    setDetailState(null);
    setDetailLoading(true);
    setDetailError(null);

    void fetchLibraryPostDetail(
      { directoryId: post.directoryId, postRowId: post.id },
      controller.signal,
    )
      .then((fullPost) => {
        if (disposed || controller.signal.aborted) return;
        writePostDetailCache(cache, cacheKey, fullPost);
        setDetailState({ postId: post.id, detail: fullPost });
        setDetailLoading(false);
      })
      .catch((err: unknown) => {
        if (disposed || controller.signal.aborted) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setDetailLoading(false);
        if (post.hasFullTextTruncated) {
          setDetailError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [post.id, post.directoryId, post.accountScope, post.updatedAtMs, post.hasFullTextTruncated]);

  const activePost: LibraryPostRecord =
    detailState && detailState.postId === post.id
      ? {
          ...detailState.detail,
          bookmarked: post.bookmarked,
          ...(post.searchHit ? { searchHit: post.searchHit } : {}),
          ...(post.pageFollowed !== undefined ? { pageFollowed: post.pageFollowed } : {}),
        }
      : post;

  const trimmedQuery = searchQuery.trim();
  const zhText = normalizeCopyFieldText(activePost.contentTextZh);
  const origText = normalizeCopyFieldText(activePost.contentText);
  const ocrZh = normalizeCopyFieldText(activePost.ocrTextZh);
  const ocrOrig = normalizeCopyFieldText(activePost.ocrText);
  const audioZh = normalizeCopyFieldText(activePost.audioTextZh);
  const audioOrig = normalizeCopyFieldText(activePost.audioText);

  const fieldTexts = useMemo<Record<CollectionCopyFieldKey, string>>(
    () => ({
      content_zh: zhText,
      content_orig: origText,
      ocr_zh: ocrZh,
      ocr_orig: ocrOrig,
      audio_zh: audioZh,
      audio_orig: audioOrig,
    }),
    [zhText, origText, ocrZh, ocrOrig, audioZh, audioOrig],
  );

  const refreshSelection = useCallback(() => {
    const next = captureScopedFieldSelection(copyPaneRef.current, fieldTexts);
    setSelectionState(next);
  }, [fieldTexts]);

  useEffect(() => {
    document.addEventListener('selectionchange', refreshSelection);
    return () => document.removeEventListener('selectionchange', refreshSelection);
  }, [refreshSelection]);

  // Clear selection & transient visual confirm when switching posts or when live cover URL changes
  useEffect(() => {
    setSelectionState({ kind: 'none' });
    setLocalCopyConfirmOpen(false);
    setRightsChecked(false);
    setImgFailed(false);
    setLastSavedItem(null);
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && copyPaneRef.current) {
      const range = sel.getRangeAt(0);
      if (copyPaneRef.current.contains(range.commonAncestorContainer)) {
        sel.removeAllRanges();
      }
    }
  }, [activePost.id, activePost.imageUrl]);

  // Scroll right copy pane to exact highlight mark (or field body fallback) when arriving from "查看库内原贴"
  useEffect(() => {
    if (
      !collectionLocate ||
      collectionLocate.postRowId !== activePost.id ||
      !collectionLocate.field
    ) {
      return;
    }
    const scrollTarget = () => {
      const pane = copyPaneRef.current;
      if (!pane) return;
      const markEl = collectionMarkRef.current;
      const targetEl =
        markEl ??
        (pane.querySelector(
          `[data-copy-field-body="${collectionLocate.field}"]`,
        ) as HTMLElement | null);
      if (!targetEl) return;
      const paneRect = pane.getBoundingClientRect();
      const elRect = targetEl.getBoundingClientRect();
      const offsetPx = markEl ? Math.max(36, Math.round(paneRect.height * 0.34)) : 48;
      pane.scrollTop = Math.max(
        0,
        Math.round(pane.scrollTop + (elRect.top - paneRect.top) - offsetPx),
      );
    };
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollTarget) : null;
    if (raf === null) scrollTarget();
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [collectionLocate, activePost.id, detailState?.postId]);

  const textHits = useMemo<readonly TextHitEntry[]>(() => {
    if (!trimmedQuery) return [];
    const list: TextHitEntry[] = [];
    const collect = (field: LibraryMatchFieldKey, text: string, enabled: boolean) => {
      if (!enabled || !text) return;
      const ranges = findLiteralMatchRanges(text, trimmedQuery);
      for (let i = 0; i < ranges.length; i += 1) {
        list.push({ globalIdx: list.length, field, localIdx: i });
      }
    };
    const allowBody = searchField === 'all' || searchField === 'body';
    const allowOcr = searchField === 'all' || searchField === 'ocr';
    const allowAudio = searchField === 'all' || searchField === 'audio';
    collect('content_zh', zhText, allowBody);
    collect('content_orig', origText, allowBody);
    collect('ocr_zh', ocrZh, allowOcr);
    collect('audio_zh', audioZh, allowAudio);
    return list;
  }, [trimmedQuery, searchField, zhText, origText, ocrZh, audioZh]);

  const liveSearchHit = useMemo(
    () =>
      trimmedQuery
        ? evaluatePostSearchHit(activePost, trimmedQuery, searchField, hasPageScope)
        : null,
    [activePost, trimmedQuery, searchField, hasPageScope],
  );

  const contentSignature = `${zhText}\0${origText}\0${ocrZh}\0${audioZh}`;

  useEffect(() => {
    setImgFailed(false);
    setRecalcNotice(null);
    prevPostIdRef.current = post.id;
    prevContentSigRef.current = contentSignature;
    prevHitCountRef.current = textHits.length;

    if (initialAnchor && initialAnchor.postRowId === post.id && textHits.length > 0) {
      if (initialAnchor.fieldKey) {
        const matchByField = textHits.findIndex(
          (h) => h.field === initialAnchor.fieldKey && h.globalIdx === initialAnchor.matchIndex,
        );
        if (matchByField >= 0) {
          setActiveHitIdx(matchByField);
          return;
        }
      }
      setActiveHitIdx(Math.min(Math.max(0, initialAnchor.matchIndex), textHits.length - 1));
      return;
    }
    setActiveHitIdx(0);
    // Reset only when post or search query/field changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [post.id, trimmedQuery, searchField]);

  // Detect live content updates on the same post while Lightbox is open
  useEffect(() => {
    if (prevPostIdRef.current !== post.id) return;
    if (prevContentSigRef.current === contentSignature) return;
    prevContentSigRef.current = contentSignature;
    if (!trimmedQuery) return;
    if (prevHitCountRef.current > 0 && textHits.length === 0) {
      setRecalcNotice('当前贴文内容已更新，原命中高亮已失效并重算');
      setActiveHitIdx(0);
    } else if (textHits.length > 0 && activeHitIdx >= textHits.length) {
      setRecalcNotice('当前贴文内容已更新，命中位置已按最新文本重算');
      setActiveHitIdx(textHits.length - 1);
    }
    prevHitCountRef.current = textHits.length;
  }, [post.id, contentSignature, trimmedQuery, textHits.length, activeHitIdx]);

  const clampedHitIdx = textHits.length > 0 ? Math.min(activeHitIdx, textHits.length - 1) : -1;
  const activeHit = clampedHitIdx >= 0 ? (textHits[clampedHitIdx] ?? null) : null;

  // Scroll ONLY the right-side .pl-detail-copy pane to the active highlight (never moves background!)
  useEffect(() => {
    if (!activeHit || !copyPaneRef.current) return;
    const key = `${activeHit.field}:${activeHit.localIdx}`;
    const scrollTarget = () => {
      const pane = copyPaneRef.current;
      const el = markRefs.current.get(key);
      if (!pane || !el) return;
      const paneRect = pane.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const targetTop =
        pane.scrollTop +
        (elRect.top - paneRect.top) -
        Math.max(36, Math.round(paneRect.height * 0.34));
      pane.scrollTop = Math.max(0, Math.round(targetTop));
    };
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollTarget) : null;
    if (raf === null) scrollTarget();
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [activeHit, post.id]);

  useEffect(() => {
    if (!onReadingAnchorChange) return;
    onReadingAnchorChange({
      postRowId: post.id,
      fieldKey: activeHit?.field ?? liveSearchHit?.primaryField ?? null,
      matchIndex: Math.max(0, clampedHitIdx),
    });
  }, [
    post.id,
    activeHit?.field,
    liveSearchHit?.primaryField,
    clampedHitIdx,
    onReadingAnchorChange,
  ]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        onPrev();
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onPrev, onNext]);

  const handleCopy = async (label: string, text: string) => {
    if (!text.trim()) return;
    await getClient()?.copyText(text);
    if (onMarkRead && !activePost.isRead) {
      autoReadMarkedRef.current.add(activePost.id);
      onMarkRead([activePost.id], true);
    }
    onNotify(`已复制${label}`);
  };

  const handleClipField = async (field: CollectionCopyFieldKey) => {
    if (!onSaveCopyClip || clippingField) return;
    if (!isPostBookmarkable(activePost)) {
      onNotify('该行缺少唯一可靠贴文 ID（无 ID 或重复 ID），无法收藏文案');
      return;
    }
    const latestSel = captureScopedFieldSelection(copyPaneRef.current, fieldTexts);
    if (
      latestSel.kind === 'cross_field' ||
      latestSel.kind === 'whitespace_only' ||
      latestSel.kind === 'invalid'
    ) {
      setSelectionState(latestSel);
      onNotify(latestSel.message);
      return;
    }
    const fullText = fieldTexts[field];
    if (!fullText) return;
    const isSelectionClip = latestSel.kind === 'valid' && latestSel.field === field;
    const expectedContentHash = sha256HexUtf8(fullText);

    setClippingField(field);
    try {
      const res = await onSaveCopyClip({
        sourceRecordId: activePost.id,
        sourceField: field,
        isFullField: !isSelectionClip,
        ...(isSelectionClip
          ? {
              startOffset: latestSel.startOffset,
              endOffset: latestSel.endOffset,
              selectedText: latestSel.selectedText,
            }
          : {}),
        expectedContentHash,
      });
      if (res) {
        const msg = res.alreadyExisted
          ? '该段文案已在「我的收藏」中'
          : isSelectionClip
            ? `已收藏选段（${latestSel.charCount} 字）`
            : '已收藏该字段全文';
        setLastSavedItem({ item: res.item, summary: msg });
        onNotify(msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(msg);
    } finally {
      setClippingField(null);
    }
  };

  const handleSaveVisual = async (saveLocalCopy: boolean) => {
    if (!onSaveVisualItem || savingVisual) return;
    if (!isPostBookmarkable(activePost)) {
      onNotify('该行缺少唯一可靠贴文 ID（无 ID 或重复 ID），无法收藏画面');
      return;
    }
    if (saveLocalCopy && !rightsChecked) {
      onNotify('请先勾选确认有权在本机留存该图片副本');
      return;
    }
    setSavingVisual(true);
    try {
      const res = await onSaveVisualItem({
        sourceRecordId: activePost.id,
        saveLocalCopy,
        rightsConfirmed: saveLocalCopy ? rightsChecked : false,
        expectedVisualUrl: activePost.imageUrl,
      });
      if (res) {
        let msg = res.alreadyExisted ? '该画面已在「我的收藏」中' : '已收藏画面（来源引用）';
        if (saveLocalCopy) {
          msg = res.localCopySaved
            ? '已收藏画面并另存本机副本'
            : `已收藏画面（来源引用）；${res.localCopyError ?? '本机副本未生成'}`;
        }
        setLastSavedItem({ item: res.item, summary: msg });
        setLocalCopyConfirmOpen(false);
        setRightsChecked(false);
        onNotify(msg);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingVisual(false);
    }
  };

  const renderFieldClipButton = (field: CollectionCopyFieldKey, hasText: boolean) => {
    if (!onSaveCopyClip || !hasText) return null;
    const isSelForField = selectionState.kind === 'valid' && selectionState.field === field;
    const isInvalidSel =
      selectionState.kind === 'cross_field' ||
      selectionState.kind === 'whitespace_only' ||
      selectionState.kind === 'invalid';
    const disabled = !isPostBookmarkable(activePost) || isInvalidSel || clippingField !== null;
    return (
      <button
        type="button"
        className={`pl-btn pl-btn-sm ${isSelForField ? 'pl-btn-clip-active' : 'pl-btn-ghost'}`}
        data-testid={`pl-clip-btn-${field}`}
        disabled={disabled}
        title={
          isInvalidSel
            ? selectionState.message
            : !isPostBookmarkable(activePost)
              ? '缺少唯一可靠贴文 ID，暂不支持收藏'
              : isSelForField
                ? `收藏当前划选的 ${selectionState.charCount} 字`
                : '收藏本字段全文（或先划选文字再点此收藏选段）'
        }
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleClipField(field)}
      >
        {clippingField === field
          ? '保存中…'
          : isSelForField
            ? `收藏选段 (${selectionState.charCount}字)`
            : '收藏全文'}
      </button>
    );
  };

  const renderHighlightableFieldText = (
    field: CollectionCopyFieldKey,
    text: string,
    allowSearchHl: boolean,
    matchFieldKey?: LibraryMatchFieldKey,
  ) => {
    if (allowSearchHl && matchFieldKey) {
      return (
        <HighlightedLiteralText
          text={text}
          query={trimmedQuery}
          activeLocalIndex={activeLocalFor(matchFieldKey)}
          onMarkRef={registerMarkRef(matchFieldKey)}
        />
      );
    }
    const isActiveCollectionLocate =
      !trimmedQuery &&
      collectionLocate !== null &&
      collectionLocate.postRowId === post.id &&
      collectionLocate.field === field;
    if (isActiveCollectionLocate) {
      const start = collectionLocate.startOffset;
      const end = collectionLocate.endOffset;
      if (start !== null && end !== null && start >= 0 && end > start && end <= text.length) {
        return (
          <>
            {start > 0 ? text.slice(0, start) : null}
            <mark
              ref={collectionMarkRef}
              className="pl-hl is-active"
              data-testid="pl-collection-locate-mark"
            >
              {text.slice(start, end)}
            </mark>
            {end < text.length ? text.slice(end) : null}
          </>
        );
      }
      if (collectionLocate.exactText) {
        return (
          <HighlightedLiteralText
            text={text}
            query={collectionLocate.exactText}
            activeLocalIndex={0}
            onMarkRef={(localIdx, el) => {
              if (localIdx === 0) collectionMarkRef.current = el;
            }}
          />
        );
      }
    }
    return text;
  };

  const registerMarkRef =
    (field: LibraryMatchFieldKey) => (localIdx: number, el: HTMLElement | null) => {
      const k = `${field}:${localIdx}`;
      if (el) markRefs.current.set(k, el);
      else markRefs.current.delete(k);
    };

  const activeLocalFor = (field: LibraryMatchFieldKey): number =>
    activeHit && activeHit.field === field ? activeHit.localIdx : -1;

  const allowBodyHl = Boolean(trimmedQuery) && (searchField === 'all' || searchField === 'body');
  const allowOcrHl = Boolean(trimmedQuery) && (searchField === 'all' || searchField === 'ocr');
  const allowAudioHl = Boolean(trimmedQuery) && (searchField === 'all' || searchField === 'audio');
  const authorName = activePost.pageName || activePost.pageNameZh || '未知专页';

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-lightbox-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pl-modal pl-modal-preview"
        role="dialog"
        aria-modal="true"
        aria-label="贴文预览"
      >
        <div className="pl-modal-head">
          <div>
            <h2 className="pl-modal-title">贴文预览</h2>
            <div className="pl-modal-sub">
              {platformDisplayName(activePost.platform)} / {authorName} /{' '}
              {activePost.subSheetTitle || '子表'} · 原表第 {activePost.sheetRowNumber} 行{' '}
              {activePost.postId ? `· ${activePost.postId}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {onMarkRead ? (
              <button
                type="button"
                className={`pl-btn pl-btn-sm ${activePost.isRead ? '' : 'pl-btn-primary'}`}
                data-testid="pl-lightbox-read-toggle"
                onClick={() => {
                  const nextRead = !activePost.isRead;
                  if (nextRead) autoReadMarkedRef.current.add(activePost.id);
                  onMarkRead([activePost.id], nextRead);
                }}
              >
                {activePost.isRead ? '✓ 已读' : '标为已读'}
              </button>
            ) : null}
            <button
              type="button"
              className="pl-btn pl-btn-icon"
              data-testid="pl-lightbox-close"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <IconClose />
            </button>
          </div>
        </div>

        <div className="pl-detail-grid">
          <div className="pl-detail-media">
            {activePost.hasThumb && !imgFailed ? (
              <img
                src={buildLibraryThumbUrl('post', activePost.id, accountScopePrefix)}
                alt={activePost.postId || `行 ${activePost.sheetRowNumber}`}
                onError={() => setImgFailed(true)}
              />
            ) : (
              <div style={{ textAlign: 'center', color: 'var(--pl-muted)', padding: 24 }}>
                <IconImagePlaceholder />
                <div style={{ marginTop: 8, fontSize: 12 }}>
                  {activePost.hasThumb ? '封面暂不可用（不影响查看文案）' : '该贴文无封面图链接'}
                </div>
              </div>
            )}
            {activePost.hasThumb && onSaveVisualItem ? (
              <div className="pl-media-actions" data-testid="pl-lightbox-media-actions">
                <div className="pl-media-actions-row">
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-lightbox-save-visual"
                    disabled={savingVisual || !isPostBookmarkable(activePost)}
                    onClick={() => void handleSaveVisual(false)}
                  >
                    {savingVisual ? '收藏中…' : '收藏画面'}
                  </button>
                  <button
                    type="button"
                    className="pl-btn pl-btn-ghost pl-btn-sm"
                    data-testid="pl-lightbox-save-visual-local-toggle"
                    disabled={savingVisual || !isPostBookmarkable(activePost)}
                    onClick={() => {
                      setLocalCopyConfirmOpen((v) => !v);
                      setRightsChecked(false);
                    }}
                  >
                    另存本机副本
                  </button>
                </div>
                {localCopyConfirmOpen ? (
                  <div
                    className="pl-local-copy-confirm"
                    data-testid="pl-lightbox-local-copy-confirm"
                  >
                    <label className="pl-rights-check">
                      <input
                        type="checkbox"
                        data-testid="pl-lightbox-rights-checkbox"
                        checked={rightsChecked}
                        onChange={(e) => setRightsChecked(e.target.checked)}
                      />
                      <span>
                        我确认有权在本机留存该图片副本（仅复用已缓存图像，不发起额外网络下载）
                      </span>
                    </label>
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="pl-btn pl-btn-ghost pl-btn-sm"
                        onClick={() => {
                          setLocalCopyConfirmOpen(false);
                          setRightsChecked(false);
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="pl-btn pl-btn-primary pl-btn-sm"
                        data-testid="pl-lightbox-save-visual-local-confirm"
                        disabled={!rightsChecked || savingVisual}
                        onClick={() => void handleSaveVisual(true)}
                      >
                        确认留存副本
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div
            ref={copyPaneRef}
            className="pl-detail-copy"
            data-testid="pl-lightbox-copy-pane"
            onMouseUp={refreshSelection}
            onKeyUp={refreshSelection}
          >
            {detailLoading && post.hasFullTextTruncated ? (
              <div className="pl-banner pl-banner-info" data-testid="pl-lightbox-detail-loading">
                <span>正在加载完整文案 / 转写内容…</span>
              </div>
            ) : null}

            {detailError && post.hasFullTextTruncated ? (
              <div className="pl-banner pl-banner-warn" data-testid="pl-lightbox-detail-error">
                <span>完整详情加载失败（当前显示预览摘要）：{detailError}</span>
              </div>
            ) : null}

            {trimmedQuery ? (
              textHits.length > 0 ? (
                <div className="pl-hit-nav-bar" data-testid="pl-lightbox-hit-bar">
                  <span className="pl-hit-nav-info" data-testid="pl-lightbox-hit-counter">
                    <span className="pl-hit-source-pill">
                      {activeHit
                        ? matchFieldLabel(activeHit.field, activePost.sheetRowNumber)
                        : '命中'}
                    </span>
                    <span>
                      第 {clampedHitIdx + 1} 处 / 共 {textHits.length} 处
                    </span>
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid="pl-lightbox-hit-prev"
                      disabled={textHits.length <= 1}
                      onClick={() =>
                        setActiveHitIdx((i) => (i - 1 + textHits.length) % textHits.length)
                      }
                    >
                      <IconChevronUp /> 上一处
                    </button>
                    <button
                      type="button"
                      className="pl-btn pl-btn-sm"
                      data-testid="pl-lightbox-hit-next"
                      disabled={textHits.length <= 1}
                      onClick={() => setActiveHitIdx((i) => (i + 1) % textHits.length)}
                    >
                      <IconChevronDown /> 下一处
                    </button>
                  </div>
                </div>
              ) : liveSearchHit?.isMetadataOnly ? (
                <div className="pl-hit-nav-bar pl-hit-nav-meta" data-testid="pl-lightbox-meta-hit">
                  <span>
                    元数据命中：{liveSearchHit.metaMatchLabels.join(' · ')}
                    （正文与译文无该词，未跳转段落）
                  </span>
                </div>
              ) : null
            ) : null}

            {recalcNotice ? (
              <div className="pl-banner pl-banner-warn" data-testid="pl-lightbox-recalc-notice">
                <span>{recalcNotice}</span>
              </div>
            ) : null}

            {collectionLocate?.postRowId === post.id && collectionLocate.notice ? (
              <div className="pl-banner pl-banner-info" data-testid="pl-lightbox-collection-notice">
                <span>{collectionLocate.notice}</span>
              </div>
            ) : null}

            {selectionState.kind === 'cross_field' ||
            selectionState.kind === 'whitespace_only' ||
            selectionState.kind === 'invalid' ? (
              <div className="pl-banner pl-banner-warn" data-testid="pl-lightbox-cross-field-warn">
                <span>{selectionState.message}</span>
              </div>
            ) : null}

            {lastSavedItem ? (
              <div className="pl-saved-toast-bar" data-testid="pl-lightbox-saved-bar">
                <span>{lastSavedItem.summary}</span>
                {onOpenFolderForItem ? (
                  <button
                    type="button"
                    className="pl-btn pl-btn-sm"
                    data-testid="pl-lightbox-last-saved-folder-btn"
                    onClick={() => onOpenFolderForItem(lastSavedItem.item)}
                  >
                    归夹
                  </button>
                ) : null}
              </div>
            ) : null}

            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                className="pl-avatar"
                style={{
                  width: 34,
                  height: 34,
                  fontSize: 13,
                  background: avatarToneForSeed(authorName),
                }}
              >
                {avatarInitials(authorName)}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>{authorName}</div>
                <div style={{ fontSize: 11.5, color: 'var(--pl-muted)' }}>
                  {formatShortDate(activePost.publishedAtText, activePost.publishedAtEpochMs)}
                  {activePost.postType ? ` · ${activePost.postType}` : ''}
                  {activePost.isDuplicateRow ? ` · 重复行 (${activePost.duplicateGroupSize})` : ''}
                </div>
              </div>
              <button
                type="button"
                className={`pl-bm-btn ${activePost.bookmarked ? 'is-on' : ''}`}
                style={
                  !activePost.bookmarked && !isPostBookmarkable(activePost)
                    ? { opacity: 0.45 }
                    : undefined
                }
                data-testid="pl-lightbox-bookmark"
                title={
                  activePost.bookmarked
                    ? '取消收藏'
                    : isPostBookmarkable(activePost)
                      ? '本地收藏'
                      : '缺少唯一可靠贴文 ID（无 ID 或重复 ID），暂不支持直接收藏'
                }
                onClick={() => {
                  if (onMarkRead && !activePost.isRead) {
                    autoReadMarkedRef.current.add(activePost.id);
                    onMarkRead([activePost.id], true);
                  }
                  onToggleBookmark(activePost);
                }}
              >
                <IconBookmark filled={activePost.bookmarked} />
              </button>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                fontSize: 12,
                color: 'var(--pl-text-2)',
              }}
            >
              <span
                className={`pl-likes-hero ${(activePost.likesCount ?? 0) >= 1000 ? 'is-hot' : ''}`}
              >
                <IconHeart />
                <span className="pl-num-tab">{formatCompactNumber(activePost.likesCount)}</span> 赞
              </span>
              {activePost.viralMultiplier !== undefined &&
              activePost.viralMultiplier !== null &&
              activePost.viralMultiplier >= 2 ? (
                <span
                  className={`pl-viral-chip ${activePost.viralMultiplier >= 5 ? 'is-hot' : ''}`}
                  data-testid="pl-lightbox-viral-badge"
                  title={formatViralMultiplierTooltip(activePost)}
                >
                  {activePost.viralMultiplier.toFixed(1)}×
                </span>
              ) : null}
              <span className="pl-card-metric">
                <IconMessage /> {formatCompactNumber(activePost.commentsCount)} 留言
              </span>
              {activePost.sharesCount !== null ? (
                <span>{formatCompactNumber(activePost.sharesCount)} 分享</span>
              ) : null}
              {activePost.viewsCount !== null ? (
                <span>{formatCompactNumber(activePost.viewsCount)} 播放</span>
              ) : null}
            </div>

            <div className="pl-copy-section" data-testid="pl-lightbox-sec-content-zh">
              <div className="pl-copy-head">
                <span>中文正文</span>
                <div className="pl-copy-head-actions">
                  {renderFieldClipButton('content_zh', Boolean(zhText))}
                  {zhText ? (
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => void handleCopy('中文文案', zhText)}
                    >
                      <IconCopy /> 复制
                    </button>
                  ) : null}
                </div>
              </div>
              <div
                className={`pl-copy-text ${zhText ? '' : 'pl-copy-text-dim'}`}
                data-copy-field-body={zhText ? 'content_zh' : undefined}
              >
                {zhText
                  ? renderHighlightableFieldText('content_zh', zhText, allowBodyHl, 'content_zh')
                  : '暂无中文文案翻译'}
              </div>
            </div>

            {origText ? (
              <div className="pl-copy-section" data-testid="pl-lightbox-sec-content-orig">
                <div className="pl-copy-head">
                  <span>正文原文</span>
                  <div className="pl-copy-head-actions">
                    {renderFieldClipButton('content_orig', true)}
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => void handleCopy('原文', origText)}
                    >
                      <IconCopy /> 复制
                    </button>
                  </div>
                </div>
                <div className="pl-copy-text pl-copy-text-dim" data-copy-field-body="content_orig">
                  {renderHighlightableFieldText(
                    'content_orig',
                    origText,
                    allowBodyHl,
                    'content_orig',
                  )}
                </div>
              </div>
            ) : null}

            {ocrZh || ocrOrig ? (
              <div className="pl-copy-section" data-testid="pl-lightbox-sec-ocr">
                <div className="pl-copy-head">
                  <span>画面文字（OCR）</span>
                  <div className="pl-copy-head-actions">
                    {renderFieldClipButton('ocr_zh', Boolean(ocrZh))}
                    {!ocrZh && ocrOrig ? renderFieldClipButton('ocr_orig', true) : null}
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => void handleCopy('图片文字', ocrZh || ocrOrig)}
                    >
                      <IconCopy /> 复制
                    </button>
                  </div>
                </div>
                {ocrZh ? (
                  <div className="pl-copy-text" data-copy-field-body="ocr_zh">
                    {renderHighlightableFieldText('ocr_zh', ocrZh, allowOcrHl, 'ocr_zh')}
                  </div>
                ) : null}
                {ocrOrig && ocrOrig !== ocrZh ? (
                  <div style={{ marginTop: 6 }}>
                    <div className="pl-copy-subhead">
                      <span>画面原文</span>
                      {renderFieldClipButton('ocr_orig', true)}
                    </div>
                    <div className="pl-copy-text pl-copy-text-dim" data-copy-field-body="ocr_orig">
                      {renderHighlightableFieldText('ocr_orig', ocrOrig, false)}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="pl-copy-section" data-testid="pl-lightbox-sec-audio">
              <div className="pl-copy-head">
                <span>音频译文</span>
                <div className="pl-copy-head-actions">
                  {renderFieldClipButton('audio_zh', Boolean(audioZh))}
                  {!audioZh && audioOrig ? renderFieldClipButton('audio_orig', true) : null}
                  {audioZh || audioOrig ? (
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => void handleCopy('音频译文', audioZh || audioOrig)}
                    >
                      <IconCopy /> 复制
                    </button>
                  ) : null}
                </div>
              </div>
              {audioZh || audioOrig ? (
                <>
                  {audioZh ? (
                    <div className="pl-copy-text" data-copy-field-body="audio_zh">
                      {renderHighlightableFieldText('audio_zh', audioZh, allowAudioHl, 'audio_zh')}
                    </div>
                  ) : null}
                  {audioOrig && audioOrig !== audioZh ? (
                    <div style={{ marginTop: 6 }}>
                      <div className="pl-copy-subhead">
                        <span>音频转写原文</span>
                        {renderFieldClipButton('audio_orig', true)}
                      </div>
                      <div
                        className="pl-copy-text pl-copy-text-dim"
                        data-copy-field-body="audio_orig"
                      >
                        {renderHighlightableFieldText('audio_orig', audioOrig, false)}
                      </div>
                    </div>
                  ) : null}
                </>
              ) : activePost.audioState === 'missing' ? (
                <div
                  className="pl-state-warn"
                  style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}
                >
                  <IconWaveform /> 待补齐（支持精准回填）
                </div>
              ) : (
                <div className="pl-copy-text-dim">
                  {activePost.audioState === 'not_applicable'
                    ? '非视频贴（无音轨）'
                    : '未知音轨状态'}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="pl-modal-foot">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="pl-btn"
              data-testid="pl-lightbox-locate-btn"
              onClick={() => onLocateInSubSheet(activePost)}
            >
              <IconList /> 在子表中定位（第 {activePost.sheetRowNumber} 行）
            </button>
            {activePost.postUrl ? (
              <a
                href={activePost.postUrl}
                target="_blank"
                rel="noreferrer"
                className="pl-btn"
                style={{ textDecoration: 'none' }}
              >
                <IconExternalLink /> 打开原帖
              </a>
            ) : null}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="pl-btn pl-btn-icon"
              data-testid="pl-lightbox-prev"
              disabled={index <= 0}
              title="上一条 (←)"
              onClick={onPrev}
            >
              <IconArrowLeft />
            </button>
            <span style={{ fontSize: 12, color: 'var(--pl-muted)' }}>
              {index + 1} / {total}
            </span>
            <button
              type="button"
              className="pl-btn pl-btn-icon"
              data-testid="pl-lightbox-next"
              disabled={index >= total - 1}
              title="下一条 (→)"
              onClick={onNext}
            >
              <IconChevronRight />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
