import { z } from 'zod';
import { PostPlatformSchema, type PostPlatform } from '../../../src/shared/plugin-sdk.js';
import type {
  LibraryDatePreset,
  LibraryFollowCoverage,
  LibraryKind,
  LibraryPostSearchHit,
  LibraryPostsSort,
  LibraryReadStateFilter,
  LibrarySearchField,
  LibrarySearchFieldCounts,
} from '../shared/library-reading-shared.js';
import type { UnmatchedGroupResultItem } from '../shared/library-quick-import-shared.js';
import { BackfillFieldGroupSchema, type BackfillFieldGroup } from './library-backfill-schema.js';

export const LibraryColumnMappingSchema = z
  .object({
    targetUrlHeader: z.string().trim().max(120).default(''),
    targetNameHeader: z.string().trim().max(120).default(''),
    targetNameZhHeader: z.string().trim().max(120).default(''),
    platformHeader: z.string().trim().max(120).default(''),
    avatarHeader: z.string().trim().max(120).default(''),
    followersHeader: z.string().trim().max(120).default(''),
    factionHeader: z.string().trim().max(120).default(''),
    pageTypeHeader: z.string().trim().max(120).default(''),
    subSheetLinkHeader: z.string().trim().max(120).default(''),
    ratingHeader: z.string().trim().max(120).default(''),
    notesHeader: z.string().trim().max(120).default(''),
    collectorHeader: z.string().trim().max(120).default(''),
    lastExportDateHeader: z.string().trim().max(120).default(''),
    postCountHeader: z.string().trim().max(120).default(''),
    reviewNotesHeader: z.string().trim().max(120).default(''),
  })
  .strict();
export type LibraryColumnMapping = z.infer<typeof LibraryColumnMappingSchema>;

export const LibraryKindSchema = z.enum(['directory', 'post_list']);

export const LibrarySubIndexedStateSchema = z.enum(['unlinked', 'unindexed', 'indexed', 'error']);
export type LibrarySubIndexedState = z.infer<typeof LibrarySubIndexedStateSchema>;

export const LibraryAudioStateSchema = z.enum(['ready', 'missing', 'not_applicable', 'unknown']);
export type LibraryAudioState = z.infer<typeof LibraryAudioStateSchema>;

export const LibraryIdentityKindSchema = z.enum(['exact_id', 'url_candidate', 'row_only']);
export type LibraryIdentityKind = z.infer<typeof LibraryIdentityKindSchema>;

export const LibraryMatchStatusSchema = z.enum([
  'unique',
  'ambiguous_duplicate',
  'unreliable_no_id',
]);
export type LibraryMatchStatus = z.infer<typeof LibraryMatchStatusSchema>;

export type LibraryPageStatusFilter =
  'all' | 'linked' | 'unindexed' | 'indexed' | 'unlinked' | 'stale_3d' | 'error';

export interface LibraryDirectoryRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly name: string;
  readonly libraryKind: LibraryKind;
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
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface LibraryPageRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly sheetRowNumber: number;
  readonly platform: PostPlatform;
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
  readonly subIndexedState: LibrarySubIndexedState;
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
  readonly platform: PostPlatform;
  readonly postId: string;
  readonly canonicalPostKey: string;
  readonly identityKind: LibraryIdentityKind;
  readonly matchStatus: LibraryMatchStatus;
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
  readonly audioState: LibraryAudioState;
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

export type LibraryPostProjection = 'full' | 'compact';

export interface LibrarySyncBindingGuard {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly subSheetSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
}

export interface LibraryDirectoryCandidate {
  readonly spreadsheetUrl: string;
  readonly sheetName: string;
  readonly lastUsedAtMs: number;
  readonly source: 'recent_job';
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

export interface LibraryPostsQueryFilter {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly libraryIds?: readonly string[];
  readonly pageId?: string;
  readonly pageIds?: readonly string[];
  readonly platform?: PostPlatform;
  readonly readState?: LibraryReadStateFilter;
  readonly randomSeed?: string;
  readonly followedOnly?: boolean;
  readonly datePreset?: LibraryDatePreset;
  readonly dateFromYmd?: string;
  readonly dateToYmd?: string;
  readonly minLikes?: number | null;
  readonly minComments?: number | null;
  readonly hasZh?: boolean;
  readonly hasAudioZh?: boolean;
  readonly hasOcrZh?: boolean;
  readonly postIds?: readonly string[];
  readonly groupJobId?: string;
  readonly filter?:
    'all' | 'missing_audio' | 'missing_zh' | 'high_likes_zh' | 'bookmarked' | 'duplicate';
  readonly search?: string;
  readonly searchField?: LibrarySearchField;
  readonly sort?: LibraryPostsSort;
  readonly offset?: number;
  readonly limit?: number;
  readonly projection?: LibraryPostProjection;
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

export interface LibraryPostsQueryResult {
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
  readonly searchFieldCounts?: LibrarySearchFieldCounts;
  readonly followCoverage?: LibraryFollowCoverage;
  readonly unmatchedGroupResults?: readonly UnmatchedGroupResultItem[];
  readonly unreadCount?: number;
}

export interface LibraryPostLocateResult {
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
  readonly platform: PostPlatform;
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

export const CreateDirectoryRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    spreadsheetUrlOrId: z.string().trim().min(1).max(600),
    sheetName: z.string().trim().min(1).max(120).optional(),
    columnMapping: LibraryColumnMappingSchema.partial().optional(),
    syncNow: z.boolean().default(true),
    kind: LibraryKindSchema.optional(),
  })
  .strict();

export const CreatePostLibraryRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    spreadsheetUrl: z.string().trim().max(600).optional(),
    kind: LibraryKindSchema.optional(),
    setActive: z.boolean().optional(),
  })
  .strict();

export const UpdateDirectoryRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(120),
    spreadsheetUrl: z.string().trim().max(600),
  })
  .strict();

export const MarkPostsReadRequestSchema = z
  .object({
    postIds: z.array(z.string().trim().min(1).max(260)).min(1).max(500),
    read: z.boolean(),
  })
  .strict();

export const SyncDirectoryRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
  })
  .strict();

export const SyncPageRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    force: z.boolean().default(false),
  })
  .strict();

export const ToggleBookmarkRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    postRowId: z.string().trim().min(1).max(260),
    bookmarked: z.boolean(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const BatchBookmarkRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    postRowIds: z.array(z.string().trim().min(1).max(260)).min(1).max(500),
    bookmarked: z.boolean(),
  })
  .strict();

export { BackfillFieldGroupSchema, type BackfillFieldGroup };

export const ExpectedRowIdentitySchema = z
  .object({
    rowNumber: z.number().int().min(2),
    postId: z.string(),
    sourceRecordId: z.string(),
    rowFingerprint: z.string().optional(),
  })
  .strict();
export type ExpectedRowIdentity = z.infer<typeof ExpectedRowIdentitySchema>;

export const RowPrecheckRequestSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    mode: z.enum(['selected', 'spec']),
    selectedPostRowIds: z.array(z.string().trim().min(1).max(260)).max(2000).default([]),
    rowSpec: z.string().max(1000).default(''),
    fieldGroup: BackfillFieldGroupSchema.default('both'),
    expectedRowIdentities: z.array(ExpectedRowIdentitySchema).max(2000).optional(),
  })
  .strict();

export const LibraryPlatformFilterSchema = PostPlatformSchema;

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
