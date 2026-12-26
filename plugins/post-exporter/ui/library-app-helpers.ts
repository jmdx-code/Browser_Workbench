import type { PlatformId } from './types.js';
import type {
  LibraryBootstrapPayload,
  LibraryPageRecord,
  LibraryPageStatusFilter,
  LibraryPostRecord,
  LibraryPostsPayload,
  LibraryReadStateFilter,
  LibraryTasksPayload,
} from './library-api.js';
import type { WatchGroupRecord } from './library-group-import-api.js';
import type { WatchGroupSubTab } from './use-library-groups-and-import.js';
import { classifyWriteBatchesAndAttention, type WriteBatchRecord } from './library-write-api.js';
import type { PostsFilterKind, PostsSortKind } from './library-posts-view.js';
import type { LibraryCombinedFilterState, LibrarySearchField } from './library-reading-api.js';

export type LibraryRoute = 'directory' | 'page' | 'all' | 'bookmarks';

export const VIEW_PREFS_STORAGE_KEY = 'wb_post_library_view_prefs_v1';

export interface SavedLibraryViewPrefs {
  readonly viewMode?: 'list' | 'gallery' | 'copy';
  readonly postSort?: PostsSortKind;
  readonly readStateFilter?: LibraryReadStateFilter;
  readonly postPlatform?: PlatformId | '';
}

const VALID_POST_SORTS: ReadonlySet<string> = new Set([
  'published_desc',
  'likes_desc',
  'comments_desc',
  'row_desc',
  'unread_first',
  'random',
  'viral_desc',
]);

const VALID_PLATFORMS: ReadonlySet<string> = new Set([
  '',
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
]);

export function readSavedLibraryViewPrefs(): SavedLibraryViewPrefs {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const obj = parsed as Record<string, unknown>;
    const viewMode =
      obj.viewMode === 'list' || obj.viewMode === 'gallery' || obj.viewMode === 'copy'
        ? obj.viewMode
        : undefined;
    const postSort =
      typeof obj.postSort === 'string' && VALID_POST_SORTS.has(obj.postSort)
        ? (obj.postSort as PostsSortKind)
        : undefined;
    const readStateFilter =
      obj.readStateFilter === 'all' ||
      obj.readStateFilter === 'unread' ||
      obj.readStateFilter === 'read'
        ? obj.readStateFilter
        : undefined;
    const postPlatform =
      typeof obj.postPlatform === 'string' && VALID_PLATFORMS.has(obj.postPlatform)
        ? (obj.postPlatform as PlatformId | '')
        : undefined;
    return { viewMode, postSort, readStateFilter, postPlatform };
  } catch {
    return {};
  }
}

export function writeSavedLibraryViewPrefs(patch: Partial<SavedLibraryViewPrefs>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const prev = readSavedLibraryViewPrefs();
    const next: SavedLibraryViewPrefs = { ...prev, ...patch };
    window.localStorage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export interface LoadedPostsState {
  readonly viewKey: string;
  readonly directoryId: string;
  readonly scopeMode: 'page' | 'all' | 'bookmarks';
  readonly pageId: string | null;
  readonly payload: LibraryPostsPayload;
}

export interface PendingLocateState {
  readonly postId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly sheetRowNumber: number;
  readonly offset: number;
  confirmed: boolean;
}

export interface ViewReturnSnapshot {
  readonly route: LibraryRoute;
  readonly activePageId: string | null;
  readonly viewMode: 'list' | 'gallery';
  readonly postFilter: PostsFilterKind;
  readonly postSort: PostsSortKind;
  readonly postPlatform: PlatformId | '';
  readonly postSearch: string;
  readonly searchField: LibrarySearchField;
  readonly combinedFilters: LibraryCombinedFilterState;
  readonly postOffset: number;
  readonly scrollTop: number;
  readonly anchorPostRowId: string | null;
  readonly anchorOffsetTop: number;
  readonly selectedIds: readonly string[];
  readonly newlyAddedBatchId: string | null;
  readonly backfillBatchId: string | null;
  readonly label: string;
}

export interface DirectoryDerivedStats {
  readonly filtered: readonly LibraryPageRecord[];
  readonly followedCount: number;
  readonly stale3dCount: number;
  readonly errorCount: number;
  readonly linkedCount: number;
  readonly unindexedCount: number;
  readonly indexedCount: number;
  readonly unlinkedCount: number;
}

export function captureVisiblePostAnchor(container: HTMLElement | null): {
  readonly anchorPostRowId: string | null;
  readonly anchorOffsetTop: number;
  readonly scrollTop: number;
} {
  if (!container) {
    return { anchorPostRowId: null, anchorOffsetTop: 0, scrollTop: 0 };
  }
  const scrollTop = container.scrollTop;
  const containerRect = container.getBoundingClientRect();
  const nodes = container.querySelectorAll<HTMLElement>('[data-post-id]');
  let bestId: string | null = null;
  let bestOffset = 0;
  for (const el of nodes) {
    const id = el.getAttribute('data-post-id');
    if (!id) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > containerRect.top + 8) {
      bestId = id;
      bestOffset = Math.max(0, Math.round(containerRect.top - rect.top));
      break;
    }
  }
  return { anchorPostRowId: bestId, anchorOffsetTop: bestOffset, scrollTop };
}

export function applyVisiblePostAnchor(
  container: HTMLElement | null,
  anchorPostRowId: string | null,
  anchorOffsetTop: number,
  fallbackScrollTop: number,
): boolean {
  if (!container) return false;
  if (anchorPostRowId) {
    const nodes = container.querySelectorAll<HTMLElement>('[data-post-id]');
    for (const el of nodes) {
      if (el.getAttribute('data-post-id') === anchorPostRowId) {
        const containerRect = container.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const delta = elRect.top - containerRect.top + anchorOffsetTop;
        container.scrollTop = Math.max(0, Math.round(container.scrollTop + delta));
        return true;
      }
    }
  }
  container.scrollTop = Math.max(0, Math.round(fallbackScrollTop));
  return false;
}

export const EMPTY_PRE_INDEX_STATUS = {
  running: false,
  directoryId: null,
  totalTargetPages: 0,
  processedPages: 0,
  succeededPages: 0,
  failedPages: 0,
  currentPageName: null,
  lastError: null,
  updatedAtMs: 0,
} as const;

export function filterPagesForActiveGroup(params: {
  readonly dirPages: readonly LibraryPageRecord[];
  readonly activeGroup: WatchGroupRecord;
  readonly groupSubTab: WatchGroupSubTab;
  readonly dirSearch: string;
  readonly dirPlatform: PlatformId | '';
}): LibraryPageRecord[] {
  const { dirPages, activeGroup, groupSubTab, dirSearch, dirPlatform } = params;
  const pagesById = new Map(dirPages.map((p) => [p.id, p]));
  const q = dirSearch.trim().toLowerCase();
  const out: LibraryPageRecord[] = [];
  for (const m of activeGroup.members) {
    const page = pagesById.get(m.pageId);
    if (!page) continue;
    if (dirPlatform && page.platform !== dirPlatform) continue;
    if (groupSubTab === 'unchecked_today') {
      if (m.status === 'valid' && m.checkEval?.checkedTodayForScope) continue;
    } else if (groupSubTab === 'pending') {
      const isPending =
        m.status !== 'valid' ||
        Boolean(m.checkEval?.hasPendingTodo) ||
        m.checkEval?.displayStatus === 'truncated';
      if (!isPending) continue;
    }
    if (q) {
      const hit =
        page.pageName.toLowerCase().includes(q) ||
        page.pageNameZh.toLowerCase().includes(q) ||
        page.pageUrl.toLowerCase().includes(q) ||
        page.faction.toLowerCase().includes(q) ||
        String(page.sheetRowNumber) === q;
      if (!hit) continue;
    }
    out.push(page);
  }
  return out;
}

export function deriveDirectoryPagesStats(params: {
  readonly dirPages: readonly LibraryPageRecord[];
  readonly followedPageIds: ReadonlySet<string>;
  readonly dirSearch: string;
  readonly dirPlatform: PlatformId | '';
  readonly dirStatus: LibraryPageStatusFilter;
}): DirectoryDerivedStats {
  const { dirPages, followedPageIds, dirSearch, dirPlatform, dirStatus } = params;
  const nowCutoff = Date.now() - 3 * 86_400_000;
  let followedCount = 0;
  let stale3dCount = 0;
  let errorCount = 0;
  let linkedCount = 0;
  let unindexedCount = 0;
  let indexedCount = 0;
  let unlinkedCount = 0;
  for (const p of dirPages) {
    if (followedPageIds.has(p.id)) followedCount += 1;
    const isLinked = Boolean(p.subSheetSpreadsheetId);
    if (isLinked) linkedCount += 1;
    else unlinkedCount += 1;
    if (isLinked && p.subIndexedState === 'unindexed') {
      unindexedCount += 1;
    }
    if (p.subIndexedState === 'indexed') {
      indexedCount += 1;
    }
    if (p.subLastSyncError || p.subIndexedState === 'error') errorCount += 1;
    if (
      p.subIndexedState === 'indexed' &&
      p.latestPostPublishedAtMs !== null &&
      p.latestPostPublishedAtMs < nowCutoff
    ) {
      stale3dCount += 1;
    }
  }
  const q = dirSearch.trim().toLowerCase();
  const filtered = dirPages.filter((p) => {
    if (dirPlatform && p.platform !== dirPlatform) return false;
    if (dirStatus === 'followed' && !followedPageIds.has(p.id)) return false;
    if (dirStatus === 'linked' && !p.subSheetSpreadsheetId) return false;
    if (
      dirStatus === 'unindexed' &&
      !(Boolean(p.subSheetSpreadsheetId) && p.subIndexedState === 'unindexed')
    ) {
      return false;
    }
    if (dirStatus === 'indexed' && p.subIndexedState !== 'indexed') return false;
    if (dirStatus === 'unlinked' && Boolean(p.subSheetSpreadsheetId)) return false;
    if (dirStatus === 'error' && !p.subLastSyncError && p.subIndexedState !== 'error') {
      return false;
    }
    if (
      dirStatus === 'stale_3d' &&
      !(
        p.subIndexedState === 'indexed' &&
        p.latestPostPublishedAtMs !== null &&
        p.latestPostPublishedAtMs < nowCutoff
      )
    ) {
      return false;
    }
    if (q) {
      const hay =
        `${p.pageName} ${p.pageNameZh} ${p.pageUrl} ${p.faction} ${p.notes} ${p.sheetRowNumber}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return {
    filtered,
    followedCount,
    stale3dCount,
    errorCount,
    linkedCount,
    unindexedCount,
    indexedCount,
    unlinkedCount,
  };
}

export function buildLocatePostStub(params: {
  readonly directoryId: string;
  readonly pageId: string;
  readonly pageName: string;
  readonly platform: PlatformId;
  readonly sourceRecordId: string;
  readonly postId: string;
  readonly sheetRowNumber: number | null;
}): LibraryPostRecord {
  return {
    id: params.sourceRecordId,
    directoryId: params.directoryId,
    pageId: params.pageId,
    pageName: params.pageName,
    pageNameZh: '',
    pageAvatarUrl: '',
    platform: params.platform,
    sheetRowNumber: params.sheetRowNumber ?? 2,
    postId: params.postId,
    postUrl: '',
    publishedAtText: '',
    publishedAtEpochMs: null,
    hasThumb: false,
    likesCount: null,
    commentsCount: null,
    sharesCount: null,
    viewsCount: null,
    contentText: '',
    contentTextZh: '',
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: '',
    postType: '',
    originType: '',
    editedStatus: '',
    authorId: '',
    topicCategory: '',
    reviewNotes: '',
    audioState: 'unknown',
    hasZhCopy: false,
    isDuplicateRow: false,
    duplicateGroupSize: 1,
    identityKind: 'exact_id',
    matchStatus: 'exact_unique',
    bookmarked: false,
  };
}

/**
 * When a full bootstrap fetch raced with a local personal mutation (follow/preset/save/clear)
 * within the same account scope and directory, keep the previous personal field references so
 * stale bootstrap responses never roll back newer user actions.
 */
export function mergeBootstrapPreservingPersonal(
  prev: LibraryBootstrapPayload | null,
  next: LibraryBootstrapPayload,
  preservePersonal: boolean,
): LibraryBootstrapPayload {
  if (
    !preservePersonal ||
    !prev ||
    prev.accountScopePrefix !== next.accountScopePrefix ||
    prev.activeDirectoryId !== next.activeDirectoryId
  ) {
    return next;
  }
  return {
    ...next,
    ...(prev.followedPageIds !== undefined ? { followedPageIds: prev.followedPageIds } : {}),
    ...(prev.followCoverage !== undefined ? { followCoverage: prev.followCoverage } : {}),
    ...(prev.savedFilters !== undefined ? { savedFilters: prev.savedFilters } : {}),
    ...(prev.lastReadingSession !== undefined
      ? { lastReadingSession: prev.lastReadingSession }
      : {}),
  };
}

export function deriveWriteBatchHudState(params: {
  readonly bootstrap: LibraryBootstrapPayload | null;
  readonly tasksPayload: LibraryTasksPayload | null;
  readonly newlyAddedBatchId: string | null;
  readonly backfillBatchId: string | null;
}) {
  const { bootstrap, tasksPayload, newlyAddedBatchId, backfillBatchId } = params;
  const activeTaskCount = tasksPayload?.activeTasks.length ?? 0;
  const writeBatches = tasksPayload?.writeBatches ?? bootstrap?.writeBatches ?? [];
  const quarantineRecords = tasksPayload?.quarantineRecords ?? bootstrap?.quarantineRecords ?? [];
  const writeAttention = classifyWriteBatchesAndAttention(writeBatches, quarantineRecords);
  const activeWriteBatch = writeAttention.activeBatch;
  const latestNewlyAddedBatch =
    writeBatches.find(
      (b) =>
        !b.summaryDismissed &&
        b.mode !== 'targeted_backfill' &&
        b.newlyAddedPostIds.length > 0 &&
        b.subsheetStatus === 'confirmed',
    ) ?? null;
  const latestBackfillBatch =
    writeBatches.find(
      (b) =>
        !b.summaryDismissed &&
        b.mode === 'targeted_backfill' &&
        (b.backfillSummary?.backfilledPostIds.length ?? 0) > 0,
    ) ?? null;
  const newlyAddedBatch = newlyAddedBatchId
    ? (writeBatches.find((b) => b.id === newlyAddedBatchId) ?? null)
    : null;
  const backfillViewBatch = backfillBatchId
    ? (writeBatches.find((b) => b.id === backfillBatchId) ?? null)
    : null;
  const errorTaskCount =
    (tasksPayload?.recentTasks ?? []).filter((t) => t.status === 'failed' || Boolean(t.lastError))
      .length + writeAttention.pendingAttentionCount;
  const preIndex = bootstrap?.preIndexStatus ?? tasksPayload?.preIndexStatus ?? null;
  const sandboxStatus = bootstrap?.sandbox ?? null;
  const sandboxWritable = Boolean(sandboxStatus?.activeDirectoryWritable);
  return {
    activeTaskCount,
    writeBatches,
    quarantineRecords,
    activeWriteBatch,
    latestNewlyAddedBatch,
    latestBackfillBatch,
    newlyAddedBatch,
    backfillViewBatch,
    errorTaskCount,
    preIndex,
    sandboxStatus,
    sandboxWritable,
  };
}

export type DerivedBatchHudState = ReturnType<typeof deriveWriteBatchHudState>;
export type { WriteBatchRecord };
