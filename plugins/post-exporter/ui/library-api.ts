import type {
  LibraryDatePreset,
  LibraryFollowCoverage,
  LibraryKind,
  LibraryPostSearchHit,
  LibraryPostsSort,
  LibraryReadStateFilter,
  LibraryReadingSessionRecord,
  LibrarySavedFilterRecord,
  LibrarySearchField,
  LibrarySearchFieldCounts,
} from '../shared/library-reading-shared.js';
import type { UnmatchedGroupResultItem } from '../shared/library-quick-import-shared.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import {
  PLUGIN_ID,
  getClient,
  type ExportJobRecord,
  type PlatformId,
  type PostRecord,
} from './types.js';
import type {
  OversizeQuarantineRecord,
  Stage2ASandboxStatus,
  WriteBatchRecord,
} from './library-write-api.js';

export type { LibraryKind, LibraryReadStateFilter };

export interface LibraryColumnMapping {
  readonly targetUrlHeader: string;
  readonly targetNameHeader: string;
  readonly targetNameZhHeader: string;
  readonly platformHeader: string;
  readonly avatarHeader: string;
  readonly followersHeader: string;
  readonly factionHeader: string;
  readonly pageTypeHeader: string;
  readonly subSheetLinkHeader: string;
  readonly ratingHeader: string;
  readonly notesHeader: string;
  readonly collectorHeader: string;
  readonly lastExportDateHeader: string;
  readonly postCountHeader: string;
  readonly reviewNotesHeader: string;
}

export type LibraryPageStatusFilter =
  'all' | 'followed' | 'linked' | 'unindexed' | 'indexed' | 'unlinked' | 'stale_3d' | 'error';

export interface LibraryDirectoryRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly name: string;
  readonly spreadsheetUrl: string;
  readonly spreadsheetId: string;
  readonly sheetGid: number | null;
  readonly sheetName: string;
  readonly columnMapping: LibraryColumnMapping;
  readonly lastSyncedAtMs: number | null;
  readonly lastSyncError: string | null;
  readonly pageCount: number;
  readonly linkedPageCount: number;
  readonly pendingReadPageCount: number;
  readonly unlinkedPageCount: number;
  readonly indexedPageCount: number;
  readonly totalCachedPosts: number;
  readonly unresolvedBookmarkCount: number;
  readonly isActive: boolean;
  readonly libraryKind?: LibraryKind;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface UnresolvedBookmarkRecord {
  readonly postRowId: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly status: string;
  readonly lastKnownRowNumber: number | null;
  readonly snapshotLabel: string;
  readonly note?: string;
  readonly createdAtMs: number;
}

export function isPostBookmarkable(post: LibraryPostRecord): boolean {
  return (
    post.identityKind === 'exact_id' &&
    post.matchStatus === 'unique' &&
    !post.isDuplicateRow &&
    post.postId.trim().length > 0
  );
}

export interface LibraryPageRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly sheetRowNumber: number;
  readonly platform: PlatformId;
  readonly pageName: string;
  readonly pageNameZh: string;
  readonly pageUrl: string;
  readonly canonicalPageKey: string;
  readonly avatarUrl: string;
  readonly hasAvatar: boolean;
  readonly followersRaw: string;
  readonly followersCount: number | null;
  readonly faction: string;
  readonly pageType: string;
  readonly subSheetUrl: string;
  readonly subSheetSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly subSheetTitle: string;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly rating: string;
  readonly notes: string;
  readonly collector: string;
  readonly masterLastExportDate: string;
  readonly masterPostCount: number | null;
  readonly masterPostCountRaw: string;
  readonly reviewNotes: string;
  readonly lastSheetSyncedAtMs: number | null;
  readonly lastCrawlSucceededAtMs: number | null;
  readonly subLastSyncedAtMs: number | null;
  readonly subLastSyncError: string | null;
  readonly subIndexedState: 'unlinked' | 'unindexed' | 'indexed' | 'error';
  readonly cachedPostCount: number;
  readonly cachedUniquePostCount: number;
  readonly duplicateRowCount: number;
  readonly latestPostPublishedAtIso: string | null;
  readonly latestPostPublishedAtMs: number | null;
  readonly missingAudioCount: number;
  readonly missingZhCount: number;
  readonly medianLikes?: number | null;
  readonly medianLikesSampleCount?: number;
  readonly updatedAtMs: number;
}

export interface LibraryPostRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly subSheetTitle: string;
  readonly subBindingSignature: string;
  readonly sheetRowNumber: number;
  readonly platform: PlatformId;
  readonly postId: string;
  readonly canonicalPostKey: string;
  readonly identityKind: 'exact_id' | 'url_candidate' | 'row_only';
  readonly matchStatus: 'unique' | 'ambiguous_duplicate' | 'unreliable_no_id';
  readonly postUrl: string;
  readonly publishedAtText: string;
  readonly publishedAtEpochMs: number | null;
  readonly imageUrl: string;
  readonly hasThumb: boolean;
  readonly likesCount: number | null;
  readonly commentsCount: number | null;
  readonly sharesCount: number | null;
  readonly viewsCount: number | null;
  readonly contentText: string;
  readonly contentTextZh: string;
  readonly ocrText: string;
  readonly ocrTextZh: string;
  readonly audioText: string;
  readonly audioTextZh: string;
  readonly postType: string;
  readonly originType: string;
  readonly editedStatus: string;
  readonly authorId: string;
  readonly topicCategory: string;
  readonly reviewNotes: string;
  readonly audioState: 'ready' | 'missing' | 'not_applicable' | 'unknown';
  readonly hasZhCopy: boolean;
  readonly isDuplicateRow: boolean;
  readonly duplicateGroupSize: number;
  readonly rowFingerprint: string;
  readonly updatedAtMs: number;
  readonly bookmarked: boolean;
  readonly pageName: string;
  readonly pageNameZh: string;
  readonly pageHasAvatar: boolean;
  readonly pageFollowed?: boolean;
  readonly searchHit?: LibraryPostSearchHit;
  readonly hasAudioText?: boolean;
  readonly hasOcrText?: boolean;
  readonly hasFullTextTruncated?: boolean;
  readonly pageMedianLikes?: number | null;
  readonly pageMedianSampleCount?: number;
  readonly viralMultiplier?: number | null;
  readonly isRead?: boolean;
  readonly readAtMs?: number | null;
  readonly directoryName?: string;
  readonly directoryKind?: LibraryKind;
}

export interface LibraryRequestEvent {
  readonly atMs: number;
  readonly kind:
    'sheets_read' | 'sheets_write' | 'drive' | 'export' | 'thumb_upstream' | 'thumb_cache';
  readonly target: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly note?: string;
}

export interface LibraryRequestMetrics {
  readonly sessionStartedAtMs: number;
  readonly sheetsReadRequests: number;
  readonly sheetsWriteRequests: number;
  readonly driveRequests: number;
  readonly exportRequests: number;
  readonly thumbUpstreamFetches: number;
  readonly thumbCacheHits: number;
  readonly recentEvents: readonly LibraryRequestEvent[];
}

export interface LibraryDirectoryCandidate {
  readonly spreadsheetUrl: string;
  readonly sheetName: string;
  readonly lastUsedAtMs: number;
  readonly source: 'recent_job';
}

export interface LibraryPreIndexStatus {
  readonly running: boolean;
  readonly directoryId: string | null;
  readonly totalTargetPages: number;
  readonly processedPages: number;
  readonly succeededPages: number;
  readonly failedPages: number;
  readonly currentPageName: string | null;
  readonly lastError: string | null;
  readonly updatedAtMs: number;
}

export interface LibraryBootstrapPayload {
  readonly readOnlyPhase: boolean;
  readonly sandbox?: Stage2ASandboxStatus;
  readonly authState: 'authorized' | 'unauthorized' | 'network_degraded';
  readonly authorizedEmailMasked: string | null;
  readonly accountScopePrefix: string | null;
  readonly authError: string | null;
  readonly directories: readonly LibraryDirectoryRecord[];
  readonly activeDirectoryId: string | null;
  readonly candidates: readonly LibraryDirectoryCandidate[];
  readonly recentPages: readonly LibraryPageRecord[];
  readonly unresolvedBookmarks: readonly UnresolvedBookmarkRecord[];
  readonly followedPageIds?: readonly string[];
  readonly followCoverage?: LibraryFollowCoverage;
  readonly savedFilters?: readonly LibrarySavedFilterRecord[];
  readonly lastReadingSession?: LibraryReadingSessionRecord | null;
  readonly preIndexStatus: LibraryPreIndexStatus;
  readonly writeBatches?: readonly WriteBatchRecord[];
  readonly quarantineRecords?: readonly OversizeQuarantineRecord[];
  readonly metrics: LibraryRequestMetrics;
}

export interface LibraryPostsFacets {
  readonly totalAll: number;
  readonly missingAudio: number;
  readonly missingZh: number;
  readonly emptyContent?: number;
  readonly highLikesZh: number;
  readonly bookmarked: number;
  readonly duplicate: number;
}

export interface LibraryPostsPayload {
  readonly posts: readonly LibraryPostRecord[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly queryMode: 'none' | 'fts5' | 'like' | 'row_exact';
  readonly queryMs: number;
  readonly indexedPageCount: number;
  readonly totalLinkedPageCount: number;
  readonly totalPageCount: number;
  readonly facets: LibraryPostsFacets;
  readonly unreadCount?: number;
  readonly searchFieldCounts?: LibrarySearchFieldCounts;
  readonly followCoverage?: LibraryFollowCoverage;
  readonly unmatchedGroupResults?: readonly UnmatchedGroupResultItem[];
  readonly groupJob?: {
    readonly id: string;
    readonly groupNameSnapshot: string | null;
    readonly confirmedAppendTotal: number;
    readonly status: string;
  } | null;
  readonly page: LibraryPageRecord | null;
}

export interface LibraryPostLocateResult {
  readonly ok?: boolean;
  readonly found: boolean;
  readonly reason?: 'ok' | 'filtered_out' | 'deleted' | 'rebound_stale' | 'page_missing';
  readonly postRowId: string;
  readonly pageId: string;
  readonly sheetRowNumber: number | null;
  readonly index: number;
  readonly offset: number;
  readonly total: number;
  readonly sort: LibraryPostsSort;
}

export interface RowIdentitySnapshot {
  readonly rowNumber: number;
  readonly postId: string;
  readonly sourceRecordId: string;
  readonly rowFingerprint: string;
}

export interface RowIdentityChange {
  readonly rowNumber: number;
  readonly expectedPostId: string;
  readonly currentPostId: string;
  readonly expectedSourceRecordId: string;
  readonly currentSourceRecordId: string;
}

export interface RowSpecPrecheckSummary {
  readonly readOnlyPreviewOnly: true;
  readonly pageId: string;
  readonly pageName: string;
  readonly subSheetTitle: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly requestedCount: number;
  readonly matchedCount: number;
  readonly actionableRowNumbers: readonly number[];
  readonly skippedCompleteRowNumbers: readonly number[];
  readonly skippedNotApplicableRowNumbers: readonly number[];
  readonly duplicateConflictRowNumbers: readonly number[];
  readonly unreliableIdentityRowNumbers: readonly number[];
  readonly missingUrlOrIdRowNumbers: readonly number[];
  readonly missingOrStaleSelectedIds: readonly string[];
  readonly unloadedRowNumbers: readonly number[];
  readonly rejectedHeaderRowNumbers: readonly number[];
  readonly invalidTokens: readonly string[];
  readonly rowIdentitySnapshots: readonly RowIdentitySnapshot[];
  readonly identityChangedRows: readonly RowIdentityChange[];
  readonly requiresReconfirmation: boolean;
  readonly audioActionableCount: number;
  readonly zhActionableCount: number;
}

export interface LibraryObserverTaskItem {
  readonly id: string;
  readonly targetUrl: string;
  readonly status: string;
  readonly assignedProfileId: string | null;
  readonly extractedCount: number;
  readonly errorMessage: string | null;
  readonly updatedAtMs: number;
}

export interface LibraryObserverTaskSummary {
  readonly id: string;
  readonly taskKind: 'directory-batch' | 'post-backfill' | 'quick-export';
  readonly platform: PlatformId;
  readonly status: string;
  readonly totalTargets: number;
  readonly completedTargets: number;
  readonly extractedPosts: number;
  readonly stageSummary: string | null;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly items: readonly LibraryObserverTaskItem[];
}

export interface RecoverableCheckpointSummary {
  readonly itemId: string;
  readonly jobId: string;
  readonly platform: PlatformId;
  readonly targetUrl: string;
  readonly pageId: string | null;
  readonly pageName?: string | null;
  readonly round: number;
  readonly status: 'recoverable' | 'interrupted';
  readonly savedCount: number;
  readonly attributionConflictCount: number;
  readonly stopReason: string | null;
  readonly earliestPublishedAtIso: string | null;
  readonly requestedDateFromIso: string | null;
  readonly pendingGapFromIso: string | null;
  readonly pendingGapToIso: string | null;
  readonly lastError: string | null;
  readonly updatedAtMs: number;
}

export function formatCrawlStopReasonLabel(stopReason: string | null | undefined): string {
  switch (stopReason) {
    case 'date_boundary':
      return '已到目标日期边界';
    case 'exhausted':
      return '已无更多贴文';
    case 'no_new_early_stop':
      return '连续无新增早停（未到日期边界）';
    case 'scroll_cap':
      return '达到滚动上限（未覆盖全段）';
    case 'max_count_cap':
      return '达到条数上限';
    case 'timeout':
      return '无新进展空闲超时';
    case 'total_timeout':
      return '达到单页总时长上限';
    case 'auth_gate':
      return '触发登录或安全验证';
    case 'stopped':
      return '已手动停止';
    default:
      return '采集提前中断';
  }
}

export async function recoverLibraryCheckpointApi(
  itemId: string,
  action: 'settle_to_local' | 'dismiss',
): Promise<{
  readonly ok: boolean;
  readonly insertedCount?: number;
  readonly deduplicatedCount?: number;
  readonly pendingGapFromIso?: string | null;
  readonly pendingGapToIso?: string | null;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/checkpoints/recover', {
    itemId,
    action,
  })) as {
    readonly ok: boolean;
    readonly insertedCount?: number;
    readonly deduplicatedCount?: number;
    readonly pendingGapFromIso?: string | null;
    readonly pendingGapToIso?: string | null;
  };
}

export interface LibraryTasksPayload {
  readonly running: boolean;
  readonly activeTasks: readonly LibraryObserverTaskSummary[];
  readonly recentTasks: readonly LibraryObserverTaskSummary[];
  readonly preIndexStatus: LibraryPreIndexStatus;
  readonly writeBatches?: readonly WriteBatchRecord[];
  readonly quarantineRecords?: readonly OversizeQuarantineRecord[];
  readonly unsettledIntentCount?: number;
  readonly recoverableCheckpoints?: readonly RecoverableCheckpointSummary[];
}

function requireClient() {
  const client = getClient();
  if (!client) throw Error('WorkbenchPluginClient 未就绪');
  return client;
}

export async function fetchLibraryBootstrap(refreshAuth = false): Promise<LibraryBootstrapPayload> {
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/bootstrap${refreshAuth ? '?refreshAuth=1' : ''}`,
  )) as LibraryBootstrapPayload;
}

export async function connectLibraryDirectory(body: {
  readonly name?: string;
  readonly spreadsheetUrlOrId: string;
  readonly sheetName?: string;
  readonly syncNow?: boolean;
}): Promise<{
  ok: boolean;
  directory: LibraryDirectoryRecord;
  directories: readonly LibraryDirectoryRecord[];
  metrics: LibraryRequestMetrics;
}> {
  return getClient().post(PLUGIN_ID, '/library/directories/connect', {
    ...body,
    syncNow: body.syncNow ?? true,
  });
}

export async function createPostLibraryApi(body: {
  readonly name: string;
  readonly spreadsheetUrl?: string;
  readonly kind?: LibraryKind;
}): Promise<{
  readonly ok: boolean;
  readonly directory: LibraryDirectoryRecord;
  readonly directories?: readonly LibraryDirectoryRecord[];
}> {
  return (await requireClient().post(
    PLUGIN_ID,
    '/library/directories/create-post-library',
    body,
  )) as {
    readonly ok: boolean;
    readonly directory: LibraryDirectoryRecord;
    readonly directories?: readonly LibraryDirectoryRecord[];
  };
}

export async function updateLibraryDirectoryApi(body: {
  readonly directoryId: string;
  readonly name: string;
  readonly spreadsheetUrl: string;
}): Promise<{
  readonly ok: boolean;
  readonly directory: LibraryDirectoryRecord;
  readonly linkChanged?: boolean;
  readonly directories?: readonly LibraryDirectoryRecord[];
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/directories/update', body)) as {
    readonly ok: boolean;
    readonly directory: LibraryDirectoryRecord;
    readonly linkChanged?: boolean;
    readonly directories?: readonly LibraryDirectoryRecord[];
  };
}

export async function activateLibraryDirectory(directoryId: string): Promise<{
  ok: boolean;
  directory: LibraryDirectoryRecord;
  directories: readonly LibraryDirectoryRecord[];
}> {
  return getClient().post(PLUGIN_ID, '/library/directories/activate', { directoryId });
}

export async function deleteLibraryDirectory(directoryId: string): Promise<{
  ok: boolean;
  deleted: boolean;
  directories: readonly LibraryDirectoryRecord[];
}> {
  return getClient().post(PLUGIN_ID, '/library/directories/delete', { directoryId });
}

export async function syncLibraryDirectory(directoryId: string): Promise<{
  ok: boolean;
  directory: LibraryDirectoryRecord;
  directories: readonly LibraryDirectoryRecord[];
  metrics: LibraryRequestMetrics;
}> {
  return getClient().post(PLUGIN_ID, '/library/directories/sync', { directoryId });
}

export async function startBatchIndexPagesApi(
  directoryId: string,
  maxPages = 30,
): Promise<{ ok: boolean; preIndexStatus: LibraryPreIndexStatus }> {
  return getClient().post(PLUGIN_ID, '/library/directories/index-pages', { directoryId, maxPages });
}

export async function stopBatchIndexPagesApi(): Promise<{
  ok: boolean;
  preIndexStatus: LibraryPreIndexStatus;
}> {
  return getClient().post(PLUGIN_ID, '/library/directories/index-stop', {});
}

export async function fetchLibraryPages(params: {
  readonly directoryId: string;
  readonly platform?: PlatformId | '';
  readonly search?: string;
  readonly status?: LibraryPageStatusFilter;
}): Promise<{
  directory: LibraryDirectoryRecord | null;
  pages: readonly LibraryPageRecord[];
  total: number;
  preIndexStatus: LibraryPreIndexStatus;
}> {
  const qs = new URLSearchParams({ directoryId: params.directoryId });
  if (params.platform) qs.set('platform', params.platform);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  return (await requireClient().get(PLUGIN_ID, `/library/pages?${qs.toString()}`)) as {
    directory: LibraryDirectoryRecord | null;
    pages: readonly LibraryPageRecord[];
    total: number;
    followedPageIds?: readonly string[];
    followCoverage?: LibraryFollowCoverage;
    preIndexStatus: LibraryPreIndexStatus;
  };
}

export async function syncLibraryPageSubSheet(pageId: string): Promise<{
  ok: boolean;
  staleDiscarded?: boolean;
  page: LibraryPageRecord | null;
  metrics: LibraryRequestMetrics;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/pages/sync', {
    pageId,
    force: true,
  })) as {
    ok: boolean;
    staleDiscarded?: boolean;
    page: LibraryPageRecord | null;
    metrics: LibraryRequestMetrics;
  };
}

export async function recordLibraryPageVisit(
  directoryId: string,
  pageId: string,
): Promise<{ ok: boolean; recentPages: readonly LibraryPageRecord[] }> {
  return getClient().post(PLUGIN_ID, '/library/pages/visit', { directoryId, pageId });
}

export async function fetchLibraryPosts(params: {
  readonly directoryId: string;
  readonly libraryIds?: readonly string[];
  readonly pageId?: string;
  readonly pageIds?: readonly string[];
  readonly platform?: PlatformId | '';
  readonly followedOnly?: boolean;
  readonly datePreset?: LibraryDatePreset;
  readonly dateFromYmd?: string;
  readonly dateToYmd?: string;
  readonly minLikes?: number | null;
  readonly minComments?: number | null;
  readonly hasZh?: boolean;
  readonly hasAudioZh?: boolean;
  readonly hasOcrZh?: boolean;
  readonly batchId?: string;
  readonly backfillBatchId?: string;
  readonly groupJobId?: string;
  readonly filter?:
    'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate';
  readonly readState?: LibraryReadStateFilter;
  readonly search?: string;
  readonly searchField?: LibrarySearchField;
  readonly sort?: LibraryPostsSort;
  readonly randomSeed?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly projection?: 'compact' | 'full';
}): Promise<LibraryPostsPayload> {
  const qs = new URLSearchParams({
    directoryId: params.directoryId,
    projection: params.projection ?? 'compact',
  });
  if (params.libraryIds && params.libraryIds.length > 0) {
    qs.set('libraryIds', params.libraryIds.join(','));
  }
  if (params.pageId) qs.set('pageId', params.pageId);
  if (params.groupJobId) qs.set('groupJobId', params.groupJobId);
  if (!params.pageId && params.pageIds && params.pageIds.length > 0) {
    qs.set('pageIds', params.pageIds.join(','));
  }
  if (params.platform) qs.set('platform', params.platform);
  if (!params.pageId && params.followedOnly) qs.set('followedOnly', '1');
  if (params.datePreset && params.datePreset !== 'all') qs.set('datePreset', params.datePreset);
  if (params.datePreset === 'custom' && params.dateFromYmd?.trim()) {
    qs.set('dateFromYmd', params.dateFromYmd.trim());
  }
  if (params.datePreset === 'custom' && params.dateToYmd?.trim()) {
    qs.set('dateToYmd', params.dateToYmd.trim());
  }
  if (params.minLikes !== undefined && params.minLikes !== null) {
    qs.set('minLikes', String(params.minLikes));
  }
  if (params.minComments !== undefined && params.minComments !== null) {
    qs.set('minComments', String(params.minComments));
  }
  if (params.hasZh) qs.set('hasZh', '1');
  if (params.hasAudioZh) qs.set('hasAudioZh', '1');
  if (params.hasOcrZh) qs.set('hasOcrZh', '1');
  if (params.batchId) qs.set('batchId', params.batchId);
  if (params.backfillBatchId) qs.set('backfillBatchId', params.backfillBatchId);
  if (params.groupJobId) qs.set('groupJobId', params.groupJobId);
  if (params.filter && params.filter !== 'all') qs.set('filter', params.filter);
  if (params.readState && params.readState !== 'all') qs.set('readState', params.readState);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.searchField && params.searchField !== 'all') {
    qs.set('searchField', params.searchField);
  }
  if (params.sort) qs.set('sort', params.sort);
  if (params.randomSeed !== undefined && Number.isFinite(params.randomSeed)) {
    qs.set('randomSeed', String(Math.trunc(params.randomSeed)));
  }
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/posts?${qs.toString()}`,
  )) as LibraryPostsPayload;
}

export async function markLibraryPostsReadApi(body: {
  readonly postIds: readonly string[];
  readonly read: boolean;
}): Promise<{ readonly ok: boolean; readonly updatedCount: number }> {
  return (await requireClient().post(PLUGIN_ID, '/library/posts/mark-read', body)) as {
    readonly ok: boolean;
    readonly updatedCount: number;
  };
}

export interface InstantCrawlPostsPayload {
  readonly ok: boolean;
  readonly jobs: readonly ExportJobRecord[];
  readonly posts: readonly PostRecord[];
  readonly totalCount: number;
}

export async function fetchInstantCrawlPostsApi(params?: {
  readonly jobId?: string;
  readonly limit?: number;
}): Promise<InstantCrawlPostsPayload> {
  const qs = new URLSearchParams();
  if (params?.jobId) qs.set('jobId', params.jobId);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  const suffix = qs.toString();
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/instant-crawl/posts${suffix ? `?${suffix}` : ''}`,
  )) as InstantCrawlPostsPayload;
}

export async function saveInstantCrawlToLibraryApi(body: {
  readonly targetDirectoryId: string;
  readonly jobId?: string;
  readonly postKeys?: readonly string[];
  readonly posts?: readonly PostRecord[];
}): Promise<{
  readonly ok: boolean;
  readonly savedCount: number;
  readonly directoryId: string;
}> {
  return (await requireClient().post(
    PLUGIN_ID,
    '/library/instant-crawl/save-to-library',
    body,
  )) as {
    readonly ok: boolean;
    readonly savedCount: number;
    readonly directoryId: string;
  };
}

export async function fetchLibraryPostDetail(
  params: {
    readonly directoryId: string;
    readonly postRowId: string;
  },
  signal?: AbortSignal,
): Promise<LibraryPostRecord> {
  if (signal?.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const qs = new URLSearchParams({
    directoryId: params.directoryId,
    postRowId: params.postRowId,
  });
  const reqPromise = requireClient().get(
    PLUGIN_ID,
    `/library/post-detail?${qs.toString()}`,
  ) as Promise<{ readonly ok?: boolean; readonly post?: LibraryPostRecord }>;
  reqPromise.catch(() => {});

  let res: { readonly ok?: boolean; readonly post?: LibraryPostRecord };
  if (signal) {
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      res = await Promise.race([reqPromise, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  } else {
    res = await reqPromise;
  }
  if (!res?.post) {
    throw Error('未找到贴文详情');
  }
  return res.post;
}

export async function locateLibraryPost(params: {
  readonly directoryId: string;
  readonly pageId?: string;
  readonly pageIds?: readonly string[];
  readonly platform?: PlatformId | '';
  readonly followedOnly?: boolean;
  readonly datePreset?: LibraryDatePreset;
  readonly dateFromYmd?: string;
  readonly dateToYmd?: string;
  readonly minLikes?: number | null;
  readonly minComments?: number | null;
  readonly hasZh?: boolean;
  readonly hasAudioZh?: boolean;
  readonly hasOcrZh?: boolean;
  readonly filter?:
    'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate';
  readonly search?: string;
  readonly searchField?: LibrarySearchField;
  readonly postRowId: string;
  readonly groupJobId?: string;
  readonly expectedSubBindingSignature?: string;
  readonly sort?: LibraryPostsSort;
  readonly limit?: number;
}): Promise<LibraryPostLocateResult> {
  const qs = new URLSearchParams({
    directoryId: params.directoryId,
    postRowId: params.postRowId,
  });
  if (params.pageId) qs.set('pageId', params.pageId);
  if (params.groupJobId) qs.set('groupJobId', params.groupJobId);
  if (!params.pageId && params.pageIds && params.pageIds.length > 0) {
    qs.set('pageIds', params.pageIds.join(','));
  }
  if (params.platform) qs.set('platform', params.platform);
  if (!params.pageId && params.followedOnly) qs.set('followedOnly', '1');
  if (params.datePreset && params.datePreset !== 'all') qs.set('datePreset', params.datePreset);
  if (params.datePreset === 'custom' && params.dateFromYmd?.trim()) {
    qs.set('dateFromYmd', params.dateFromYmd.trim());
  }
  if (params.datePreset === 'custom' && params.dateToYmd?.trim()) {
    qs.set('dateToYmd', params.dateToYmd.trim());
  }
  if (params.minLikes !== undefined && params.minLikes !== null) {
    qs.set('minLikes', String(params.minLikes));
  }
  if (params.minComments !== undefined && params.minComments !== null) {
    qs.set('minComments', String(params.minComments));
  }
  if (params.hasZh) qs.set('hasZh', '1');
  if (params.hasAudioZh) qs.set('hasAudioZh', '1');
  if (params.hasOcrZh) qs.set('hasOcrZh', '1');
  if (params.filter && params.filter !== 'all') qs.set('filter', params.filter);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.searchField && params.searchField !== 'all') {
    qs.set('searchField', params.searchField);
  }
  if (params.expectedSubBindingSignature) {
    qs.set('expectedSubBindingSignature', params.expectedSubBindingSignature);
  }
  if (params.sort) qs.set('sort', params.sort);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  return (await requireClient().get(
    PLUGIN_ID,
    `/library/posts/locate?${qs.toString()}`,
  )) as LibraryPostLocateResult;
}

export async function toggleLibraryBookmark(
  directoryId: string,
  postRowId: string,
  bookmarked: boolean,
): Promise<{ ok: boolean; postRowId: string; bookmarked: boolean }> {
  return (await requireClient().post(PLUGIN_ID, '/library/bookmarks/toggle', {
    directoryId,
    postRowId,
    bookmarked,
  })) as { ok: boolean; postRowId: string; bookmarked: boolean };
}

export async function batchToggleLibraryBookmark(
  directoryId: string,
  postRowIds: readonly string[],
  bookmarked: boolean,
): Promise<{
  ok: boolean;
  affected: number;
  skippedUnreliableCount?: number;
  skippedDuplicateCount?: number;
  skippedMissingCount?: number;
}> {
  return (await requireClient().post(PLUGIN_ID, '/library/bookmarks/batch', {
    directoryId,
    postRowIds,
    bookmarked,
  })) as {
    ok: boolean;
    affected: number;
    skippedUnreliableCount?: number;
    skippedDuplicateCount?: number;
    skippedMissingCount?: number;
  };
}

export async function runLibraryRowPrecheck(body: {
  readonly pageId: string;
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly expectedRowIdentities?: readonly RowIdentitySnapshot[];
}): Promise<{ ok: boolean; summary: RowSpecPrecheckSummary }> {
  return (await requireClient().post(PLUGIN_ID, '/library/precheck', body)) as {
    ok: boolean;
    summary: RowSpecPrecheckSummary;
  };
}

export interface LibraryDockSummary {
  readonly ok: boolean;
  readonly running: boolean;
  readonly activeKind:
    'group_import' | 'backfill' | 'write_batch' | 'legacy_export' | 'pre_index' | 'idle';
  readonly activeStages: readonly string[];
  readonly activeTaskLabel: string | null;
  readonly activeGroupJobId: string | null;
  readonly activeWriteBatchId: string | null;
  readonly activeBackfillBatchId: string | null;
  readonly activeLegacyJobId: string | null;
  readonly crawl: {
    readonly pagesDone: number;
    readonly pagesTotal: number;
    readonly postsCaptured: number;
  };
  readonly ocr: { readonly done: number; readonly total: number };
  readonly audio: { readonly done: number; readonly total: number };
  readonly translation: { readonly done: number; readonly total: number };
  readonly write: {
    readonly done: number;
    readonly total: number;
    readonly chunksDone: number;
    readonly chunksTotal: number;
  };
  readonly waitingReason: string | null;
  readonly waitingService: string | null;
  readonly waitingSinceMs: number | null;
  readonly nextRetryAtMs: number | null;
  readonly cooldownRemainingSec: number | null;
  readonly carriers: {
    readonly googleLens: number;
    readonly colab: number;
    readonly notebooklm: number;
    readonly aiStudio: number;
  };
  readonly updatedAtMs: number;
}

export async function fetchLibraryDockSummary(
  directoryId?: string | null,
): Promise<LibraryDockSummary> {
  const qs = directoryId ? `?directoryId=${encodeURIComponent(directoryId)}` : '';
  return (await requireClient().get(PLUGIN_ID, `/library/dock-summary${qs}`)) as LibraryDockSummary;
}

export function formatViralMultiplierTooltip(post: {
  readonly pageMedianLikes?: number | null;
  readonly likesCount: number | null;
}): string {
  const median = post.pageMedianLikes ?? 0;
  const likes = post.likesCount ?? 0;
  return `专页中位数 ${median} 赞，本帖 ${likes} 赞`;
}

export async function fetchLibraryTasks(): Promise<LibraryTasksPayload> {
  return getClient().get(PLUGIN_ID, '/library/tasks');
}

export async function fetchLibraryMetrics(): Promise<{
  ok: boolean;
  metrics: LibraryRequestMetrics;
}> {
  return getClient().get(PLUGIN_ID, '/library/metrics');
}

export function buildLibraryThumbUrl(
  kind: 'page' | 'post',
  id: string,
  accountScopePrefix: string | null,
): string {
  const qs = new URLSearchParams({ kind, id });
  if (accountScopePrefix) qs.set('s', accountScopePrefix);
  return `/api/plugins/${encodeURIComponent(PLUGIN_ID)}/library/thumb?${qs.toString()}`;
}

export function formatCompactNumber(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '未知';
  if (val >= 100_000) return `${(val / 10_000).toFixed(1)}万`;
  if (val >= 10_000) return `${(val / 10_000).toFixed(2).replace(/\.?0+$/, '')}万`;
  return val.toLocaleString('en-US');
}

export function formatTimeHm(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '未同步';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatShortDate(
  isoOrText: string | null | undefined,
  epochMs?: number | null,
): string {
  if (epochMs && Number.isFinite(epochMs)) {
    const d = new Date(epochMs);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  }
  const clean = (isoOrText ?? '').trim();
  if (!clean) return '—';
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(clean);
  if (m?.[1] && m[2] && m[3]) {
    return `${m[1]}/${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}`;
  }
  return clean.slice(0, 16);
}

export function formatMonthDay(
  isoOrText: string | null | undefined,
  epochMs?: number | null,
): string {
  const full = formatShortDate(isoOrText, epochMs);
  const m = /^\d{4}\/(\d{2})\/(\d{2})/.exec(full);
  return m ? `${m[1]}/${m[2]}` : full;
}

export function formatRelativeDaysHint(epochMs: number | null | undefined): string {
  if (!epochMs || !Number.isFinite(epochMs)) return '';
  const diffDays = Math.floor((Date.now() - epochMs) / 86_400_000);
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays < 30) return `${diffDays} 天前`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} 个月前`;
  return `${Math.floor(diffDays / 365)} 年前`;
}

export function primaryDisplayCopy(post: LibraryPostRecord): {
  readonly text: string;
  readonly isTranslated: boolean;
  readonly sourceTag: string;
} {
  const clean = (s: string) => {
    const t = s.trim();
    return t && t !== '/' ? t : '';
  };
  const cz = clean(post.contentTextZh);
  if (cz) return { text: cz, isTranslated: true, sourceTag: '中文文案' };
  const az = clean(post.audioTextZh);
  if (az) return { text: az, isTranslated: true, sourceTag: '音频译文' };
  const oz = clean(post.ocrTextZh);
  if (oz) return { text: oz, isTranslated: true, sourceTag: '图内译文' };
  const orig = clean(post.contentText) || clean(post.audioText) || clean(post.ocrText);
  if (orig) return { text: orig, isTranslated: false, sourceTag: '原文' };
  return { text: '（无文案内容）', isTranslated: false, sourceTag: '空' };
}

export function cleanHostUrlLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '未填写链接';
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = u.hostname.replace(/^www\./i, '');
    let pathPart = u.pathname.replace(/\/+$/, '');
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // keep raw path if malformed escape sequence
    }
    return `${host}${pathPart}${u.search ? u.search.slice(0, 18) : ''}`;
  } catch {
    return trimmed;
  }
}

export function platformDisplayName(platform: PlatformId): string {
  switch (platform) {
    case 'facebook':
      return 'Facebook';
    case 'instagram':
      return 'Instagram';
    case 'youtube':
      return 'YouTube';
    case 'tiktok':
      return 'TikTok';
  }
}

const AVATAR_TONES = ['#284b40', '#2b3e55', '#4b384e', '#4f3f2c', '#2b4a4e', '#3e3d54'] as const;

export function avatarToneForSeed(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length] ?? '#284b40';
}

export function avatarInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return 'P';
  const chars = [...clean];
  return (chars[0] ?? 'P').toUpperCase();
}
