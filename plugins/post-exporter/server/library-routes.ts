import { z } from 'zod';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { PostPlatformSchema } from '../../../src/shared/plugin-sdk.js';
import {
  BatchBookmarkRequestSchema,
  CreateDirectoryRequestSchema,
  CreatePostLibraryRequestSchema,
  UpdateDirectoryRequestSchema,
  MarkPostsReadRequestSchema,
  RowPrecheckRequestSchema,
  SyncDirectoryRequestSchema,
  SyncPageRequestSchema,
  ToggleBookmarkRequestSchema,
  type LibraryObserverTaskSummary,
} from './library-types.js';
import {
  listInstantCrawlPosts,
  parseLibrarySpreadsheetTarget,
  SaveInstantCrawlToLibraryBodySchema,
} from './library-read-state-ops.js';
import {
  ResetImportPresetsRequestSchema,
  SaveImportPresetRequestSchema,
} from './library-import-presets-store.js';
import { computeAccountScopeHash, type PostLibraryStore } from './library-store.js';
import { registerLibraryReaderRoutes } from './library-reader-routes.js';
import { registerLibraryCollectionsRoutes } from './library-collections-routes.js';
import {
  EMPTY_FOLLOW_COVERAGE,
  type LibraryDatePreset,
  type LibraryPostsQuickFilter,
  type LibraryPostsSort,
  type LibraryReadStateFilter,
  type LibrarySearchField,
} from '../shared/library-reading-shared.js';
import type { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import type { LibraryThumbProxy } from './library-thumb-proxy.js';
import { registerLibraryWriteRoutes } from './library-write-routes.js';
import { registerLibraryGroupImportRoutes } from './library-group-import-routes.js';
import type { PostLibraryGroupImportService } from './library-group-import-service.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { PostLibraryGroupsStore } from './library-groups-store.js';
import type { PostLibraryBackfillService } from './library-backfill-service.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import type { PostLibraryWriteService } from './library-write-service.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { buildReadOnlyBackfillPrecheck } from './row-spec-parser.js';
import type { PostExporterStore } from './store.js';

const DirectoryIdBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
  })
  .strict();

const IndexPagesBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    maxPages: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const VisitPageBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    pageId: z.string().trim().min(1).max(200),
  })
  .strict();

function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 1) return trimmed ? '***' : null;
  return `${trimmed.slice(0, 2)}***${trimmed.slice(at)}`;
}

interface ResolvedAuthContext {
  readonly state: 'authorized' | 'unauthorized' | 'network_degraded';
  readonly accountScope: string | null;
  readonly authorizedEmailMasked: string | null;
  readonly lastError: string | null;
}

export function registerLibraryRoutes(deps: {
  readonly host: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly syncService: PostLibrarySyncService;
  readonly thumbProxy: LibraryThumbProxy;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly legacyStore: PostExporterStore;
  readonly isLegacyRunning: () => boolean;
  readonly writeStore?: PostLibraryWriteStore;
  readonly sandbox?: Stage2ASandboxGuard;
  readonly writeService?: PostLibraryWriteService;
  readonly backfillService?: PostLibraryBackfillService;
  readonly groupsStore?: PostLibraryGroupsStore;
  readonly groupImportStore?: PostLibraryGroupImportStore;
  readonly groupImportService?: PostLibraryGroupImportService;
  readonly nowProvider?: () => number;
  readonly timeZoneProvider?: () => string | undefined;
}): void {
  const {
    host,
    libraryStore,
    syncService,
    thumbProxy,
    metrics,
    legacyStore,
    isLegacyRunning,
    writeStore,
    sandbox,
    groupsStore,
    groupImportStore,
    groupImportService,
    nowProvider,
    timeZoneProvider,
    writeService,
    backfillService,
  } = deps;

  let cachedAuth: { atMs: number; value: ResolvedAuthContext } | null = null;
  let lastAuthorizedContext: ResolvedAuthContext | null = null;

  const resolveAuth = async (forceRefresh = false): Promise<ResolvedAuthContext> => {
    const now = Date.now();
    if (!forceRefresh && cachedAuth && now - cachedAuth.atMs < 4000) {
      return cachedAuth.value;
    }
    try {
      const st = await host.googleSheets.status();
      if (st.authorized && st.authorizedEmail) {
        const ctx: ResolvedAuthContext = {
          state: 'authorized',
          accountScope: computeAccountScopeHash(st.authorizedEmail),
          authorizedEmailMasked: maskEmail(st.authorizedEmail),
          lastError: st.lastError,
        };
        cachedAuth = { atMs: now, value: ctx };
        lastAuthorizedContext = ctx;
        return ctx;
      }
      // Explicit revocation / sign-out: isolate and never expose prior account cache
      const ctx: ResolvedAuthContext = {
        state: 'unauthorized',
        accountScope: null,
        authorizedEmailMasked: null,
        lastError: st.lastError || 'Google 表格未授权或授权已撤销',
      };
      cachedAuth = { atMs: now, value: ctx };
      lastAuthorizedContext = null;
      return ctx;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (lastAuthorizedContext) {
        const degraded: ResolvedAuthContext = {
          ...lastAuthorizedContext,
          state: 'network_degraded',
          lastError: `授权状态检查暂时异常（保留当前账号只读快照）：${msg}`,
        };
        cachedAuth = { atMs: now, value: degraded };
        return degraded;
      }
      return {
        state: 'unauthorized',
        accountScope: null,
        authorizedEmailMasked: null,
        lastError: msg,
      };
    }
  };

  const requireAuthorizedScope = async (forceRefresh = false) => {
    const auth = await resolveAuth(forceRefresh);
    if (!auth.accountScope) {
      return {
        ok: false as const,
        response: {
          status: 401,
          body: {
            code: 'GOOGLE_SHEETS_UNAUTHORIZED',
            error: auth.lastError || '请先在工作台完成 Google 表格授权',
            authState: auth.state,
          },
        },
      };
    }
    return { ok: true as const, auth, accountScope: auth.accountScope };
  };

  host.http.registerRoute('GET', '/library/bootstrap', async (req) => {
    const forceAuth = req.query.refreshAuth === '1';
    const auth = await resolveAuth(forceAuth);
    const readerStore = libraryStore.getReaderStore();
    if (!auth.accountScope) {
      return {
        readOnlyPhase: true,
        authState: auth.state,
        authorizedEmailMasked: null,
        accountScopePrefix: null,
        authError: auth.lastError,
        directories: [],
        activeDirectoryId: null,
        candidates: [],
        recentPages: [],
        unresolvedBookmarks: [],
        followedPageIds: [],
        followCoverage: EMPTY_FOLLOW_COVERAGE,
        savedFilters: [],
        lastReadingSession: null,
        preIndexStatus: syncService.getPreIndexStatus(),
        metrics: metrics.snapshot(),
      };
    }

    const directories = libraryStore.listDirectories(auth.accountScope);
    const active = directories.find((d) => d.isActive) ?? directories[0] ?? null;
    const recentPages = active ? libraryStore.listRecentPages(auth.accountScope, active.id, 5) : [];
    const unresolvedBookmarks = active
      ? libraryStore.listUnresolvedBookmarks(auth.accountScope, active.id)
      : [];
    const followedPageIds = active
      ? readerStore.listFollowedPageIds(auth.accountScope, active.id)
      : [];
    const followCoverage = active
      ? readerStore.getFollowCoverage(auth.accountScope, active.id)
      : EMPTY_FOLLOW_COVERAGE;
    const savedFilters = active ? readerStore.listSavedFilters(auth.accountScope, active.id) : [];
    const lastReadingSession = active
      ? readerStore.getReadingSession(auth.accountScope, active.id)
      : null;
    const candidates = libraryStore.listDirectoryCandidatesFromHistory(5);
    const sandboxStatus = sandbox
      ? sandbox.inspectDirectory(auth.accountScope, active)
      : {
          enabled: false,
          activeDirectoryWritable: false,
          badgeLabel: '阶段 1 · 只读库',
          reason: null,
          allowedSubSheetsCount: 0,
          masterSpreadsheetIdMasked: null,
          masterSheetGid: null,
        };
    const writeBatches = writeStore
      ? writeStore.listBatches(auth.accountScope, active?.id, { limit: 20 })
      : [];
    const quarantineRecords = writeStore
      ? writeStore.listQuarantine(auth.accountScope, {
          ...(active ? { directoryId: active.id } : {}),
        })
      : [];

    return {
      readOnlyPhase: !sandboxStatus.activeDirectoryWritable,
      sandbox: sandboxStatus,
      authState: auth.state,
      authorizedEmailMasked: auth.authorizedEmailMasked,
      accountScopePrefix: auth.accountScope.slice(0, 8),
      authError: auth.lastError,
      directories,
      activeDirectoryId: active?.id ?? null,
      candidates,
      recentPages,
      unresolvedBookmarks,
      followedPageIds,
      followCoverage,
      savedFilters,
      lastReadingSession,
      preIndexStatus: syncService.getPreIndexStatus(),
      writeBatches,
      quarantineRecords,
      metrics: metrics.snapshot(),
    };
  });

  host.http.registerRoute('POST', '/library/directories/connect', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = CreateDirectoryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_DIRECTORY_REQUEST',
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      };
    }
    try {
      let directory = await syncService.connectAndOptionallySyncDirectory({
        accountScope: guard.accountScope,
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
        spreadsheetUrlOrId: parsed.data.spreadsheetUrlOrId,
        ...(parsed.data.sheetName ? { sheetName: parsed.data.sheetName } : {}),
        ...(parsed.data.columnMapping ? { columnMapping: parsed.data.columnMapping } : {}),
        syncNow: parsed.data.syncNow,
      });
      if (parsed.data.kind === 'post_list') {
        directory =
          libraryStore.setDirectoryKind(guard.accountScope, directory.id, 'post_list') ?? directory;
      }
      return {
        ok: true,
        directory,
        directories: libraryStore.listDirectories(guard.accountScope),
        metrics: metrics.snapshot(),
      };
    } catch (err) {
      return {
        status: 400,
        body: {
          code: 'DIRECTORY_CONNECT_FAILED',
          error: err instanceof Error ? err.message : String(err),
          metrics: metrics.snapshot(),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/directories/create-post-library', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = CreatePostLibraryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_POST_LIBRARY_REQUEST',
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      };
    }
    const rawUrl = (parsed.data.spreadsheetUrl ?? '').trim();
    const { spreadsheetId, sheetGid } = parseLibrarySpreadsheetTarget(rawUrl, (u) =>
      host.googleSheets.parseSpreadsheetId(u),
    );
    const directory = libraryStore.createPostLibrary({
      accountScope: guard.accountScope,
      name: parsed.data.name,
      ...(rawUrl ? { spreadsheetUrl: rawUrl } : {}),
      ...(spreadsheetId ? { spreadsheetId } : {}),
      ...(sheetGid !== null ? { sheetGid } : {}),
      kind: parsed.data.kind ?? 'post_list',
      ...(parsed.data.setActive !== undefined ? { setActive: parsed.data.setActive } : {}),
    });
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      directory,
      directories: libraryStore.listDirectories(guard.accountScope),
    };
  });

  host.http.registerRoute('POST', '/library/directories/update', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = UpdateDirectoryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_DIRECTORY_UPDATE_REQUEST',
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      };
    }
    const existing = libraryStore.getDirectory(guard.accountScope, parsed.data.directoryId);
    if (!existing) {
      return { status: 404, body: { code: 'DIRECTORY_NOT_FOUND', error: '未找到指定贴文库' } };
    }
    const rawUrl = parsed.data.spreadsheetUrl.trim();
    if (existing.libraryKind !== 'post_list' && !rawUrl) {
      return {
        status: 400,
        body: { code: 'SPREADSHEET_URL_REQUIRED', error: '专页目录库必须填写 Google 表格链接' },
      };
    }
    const { spreadsheetId, sheetGid } = parseLibrarySpreadsheetTarget(rawUrl, (u) =>
      host.googleSheets.parseSpreadsheetId(u),
    );
    if (rawUrl && !spreadsheetId) {
      return {
        status: 400,
        body: {
          code: 'INVALID_SPREADSHEET_URL',
          error: '请输入有效的 Google 表格链接（含 /spreadsheets/d/...）',
        },
      };
    }
    const res = libraryStore.updateDirectoryMetadata({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      name: parsed.data.name,
      spreadsheetUrl: rawUrl,
      spreadsheetId,
      sheetGid,
    });
    if (!res.ok) {
      if (res.code === 'DIRECTORY_LINK_CONFLICT') {
        return {
          status: 409,
          body: {
            code: res.code,
            error: `该表格链接已被另一个库「${res.conflictName}」绑定`,
          },
        };
      }
      return { status: 404, body: { code: 'DIRECTORY_NOT_FOUND', error: '未找到指定贴文库' } };
    }
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      directory: res.directory,
      linkChanged: res.linkChanged,
      directories: libraryStore.listDirectories(guard.accountScope),
    };
  });

  host.http.registerRoute('POST', '/library/directories/activate', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DirectoryIdBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '缺少 directoryId' } };
    }
    const dir = libraryStore.setActiveDirectory(guard.accountScope, parsed.data.directoryId);
    if (!dir) {
      return { status: 404, body: { code: 'DIRECTORY_NOT_FOUND', error: '未找到指定目录' } };
    }
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      directory: dir,
      directories: libraryStore.listDirectories(guard.accountScope),
    };
  });

  host.http.registerRoute('POST', '/library/directories/delete', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DirectoryIdBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '缺少 directoryId' } };
    }
    const deleted = libraryStore.deleteDirectory(guard.accountScope, parsed.data.directoryId);
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      deleted,
      directories: libraryStore.listDirectories(guard.accountScope),
    };
  });

  host.http.registerRoute('POST', '/library/directories/sync', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = SyncDirectoryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '缺少 directoryId' } };
    }
    try {
      const directory = await syncService.syncDirectory(
        guard.accountScope,
        parsed.data.directoryId,
      );
      return {
        ok: true,
        directory,
        directories: libraryStore.listDirectories(guard.accountScope),
        metrics: metrics.snapshot(),
      };
    } catch (err) {
      return {
        status: 502,
        body: {
          code: 'DIRECTORY_SYNC_FAILED',
          error: err instanceof Error ? err.message : String(err),
          directory: libraryStore.getDirectory(guard.accountScope, parsed.data.directoryId),
          metrics: metrics.snapshot(),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/directories/index-pages', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = IndexPagesBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '参数无效' } };
    }
    const status = syncService.startBatchIndexPages({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      ...(parsed.data.maxPages !== undefined ? { maxPages: parsed.data.maxPages } : {}),
    });
    return { ok: true, preIndexStatus: status };
  });

  host.http.registerRoute('POST', '/library/directories/index-stop', async () => {
    const status = syncService.stopBatchIndexPages();
    return { ok: true, preIndexStatus: status };
  });

  host.http.registerRoute('GET', '/library/pages', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    const platformParsed = PostPlatformSchema.safeParse(req.query.platform);
    const statusRaw = req.query.status?.trim();
    const statusFilter =
      statusRaw === 'stale_3d' ||
      statusRaw === 'unindexed' ||
      statusRaw === 'indexed' ||
      statusRaw === 'unlinked' ||
      statusRaw === 'error' ||
      statusRaw === 'linked'
        ? statusRaw
        : 'all';
    const pages = libraryStore.listPages({
      accountScope: guard.accountScope,
      directoryId,
      ...(platformParsed.success ? { platform: platformParsed.data } : {}),
      ...(req.query.search?.trim() ? { search: req.query.search.trim() } : {}),
      statusFilter,
    });
    const directory = libraryStore.getDirectory(guard.accountScope, directoryId);
    const readerStore = libraryStore.getReaderStore();
    return {
      directory,
      pages,
      total: pages.length,
      followedPageIds: readerStore.listFollowedPageIds(guard.accountScope, directoryId),
      followCoverage: readerStore.getFollowCoverage(guard.accountScope, directoryId),
      preIndexStatus: syncService.getPreIndexStatus(),
    };
  });

  host.http.registerRoute('POST', '/library/pages/sync', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = SyncPageRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '缺少 pageId' } };
    }
    try {
      const page = await syncService.syncPageSubSheet(guard.accountScope, parsed.data.pageId);
      libraryStore.recordRecentPageVisit(guard.accountScope, page.directoryId, page.id);
      return {
        ok: true,
        staleDiscarded: false,
        page,
        metrics: metrics.snapshot(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'STALE_SUBSHEET_SYNC_DISCARDED') {
        return {
          ok: false,
          staleDiscarded: true,
          page: libraryStore.getPage(guard.accountScope, parsed.data.pageId),
          metrics: metrics.snapshot(),
        };
      }
      return {
        status: 502,
        body: {
          code: 'PAGE_SUBSHEET_SYNC_FAILED',
          error: msg,
          page: libraryStore.getPage(guard.accountScope, parsed.data.pageId),
          metrics: metrics.snapshot(),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/pages/visit', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = VisitPageBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '参数无效' } };
    }
    libraryStore.recordRecentPageVisit(
      guard.accountScope,
      parsed.data.directoryId,
      parsed.data.pageId,
    );
    return {
      ok: true,
      recentPages: libraryStore.listRecentPages(guard.accountScope, parsed.data.directoryId, 5),
    };
  });

  const parseQueryReadingParams = (q: Record<string, string | undefined>) => {
    const platformParsed = PostPlatformSchema.safeParse(q.platform);
    const filterRaw = q.filter?.trim();
    const filter: LibraryPostsQuickFilter =
      filterRaw === 'missing_audio' ||
      filterRaw === 'missing_zh' ||
      filterRaw === 'high_likes_zh' ||
      filterRaw === 'bookmarked' ||
      filterRaw === 'duplicate'
        ? filterRaw
        : 'all';
    const sortRaw = q.sort?.trim();
    const sort: LibraryPostsSort =
      sortRaw === 'likes_desc' ||
      sortRaw === 'comments_desc' ||
      sortRaw === 'row_asc' ||
      sortRaw === 'row_desc' ||
      sortRaw === 'viral_desc' ||
      sortRaw === 'unread_first' ||
      sortRaw === 'random'
        ? sortRaw
        : 'published_desc';
    const readStateRaw = q.readState?.trim();
    const readState: LibraryReadStateFilter =
      readStateRaw === 'unread' || readStateRaw === 'read' ? readStateRaw : 'all';
    const hasRawLibraryIds = typeof q.libraryIds === 'string' && q.libraryIds.length > 0;
    const libraryIds = hasRawLibraryIds
      ? [
          ...new Set(
            (q.libraryIds ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ]
      : [];
    const searchFieldRaw = q.searchField?.trim();
    const searchField: LibrarySearchField =
      searchFieldRaw === 'body' || searchFieldRaw === 'audio' || searchFieldRaw === 'ocr'
        ? searchFieldRaw
        : 'all';
    const datePresetRaw = q.datePreset?.trim();
    const datePreset: LibraryDatePreset =
      datePresetRaw === '7d' || datePresetRaw === '30d' || datePresetRaw === 'custom'
        ? datePresetRaw
        : 'all';
    const pageIds = q.pageIds
      ? q.pageIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const parseNonNegInt = (v?: string): number | null => {
      if (v === undefined || v.trim() === '') return null;
      const n = Number.parseInt(v.trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    return {
      ...(platformParsed.success ? { platform: platformParsed.data } : {}),
      filter,
      readState,
      sort,
      ...(q.randomSeed?.trim() ? { randomSeed: q.randomSeed.trim() } : {}),
      ...(hasRawLibraryIds ? { libraryIds } : {}),
      searchField,
      ...(pageIds.length > 0 ? { pageIds } : {}),
      ...(q.followedOnly === '1' || q.followedOnly === 'true' ? { followedOnly: true } : {}),
      datePreset,
      ...(q.dateFromYmd?.trim() ? { dateFromYmd: q.dateFromYmd.trim() } : {}),
      ...(q.dateToYmd?.trim() ? { dateToYmd: q.dateToYmd.trim() } : {}),
      ...(parseNonNegInt(q.minLikes) !== null ? { minLikes: parseNonNegInt(q.minLikes) } : {}),
      ...(parseNonNegInt(q.minComments) !== null
        ? { minComments: parseNonNegInt(q.minComments) }
        : {}),
      ...(q.hasZh === '1' || q.hasZh === 'true' ? { hasZh: true } : {}),
      ...(q.hasAudioZh === '1' || q.hasAudioZh === 'true' ? { hasAudioZh: true } : {}),
      ...(q.hasOcrZh === '1' || q.hasOcrZh === 'true' ? { hasOcrZh: true } : {}),
      ...(q.search?.trim() ? { search: q.search.trim() } : {}),
    };
  };

  host.http.registerRoute('GET', '/library/posts', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    const pageId = req.query.pageId?.trim() || undefined;
    const parsedOffset = Number.parseInt(req.query.offset ?? '0', 10);
    const parsedLimit = Number.parseInt(req.query.limit ?? '60', 10);
    const batchId = req.query.batchId?.trim() || undefined;
    const backfillBatchId = req.query.backfillBatchId?.trim() || undefined;
    const groupJobId = req.query.groupJobId?.trim() || undefined;
    let batchPostIds: readonly string[] | undefined;
    let scopedPageId = pageId;
    let groupJobMeta: {
      readonly id: string;
      readonly groupNameSnapshot: string | null;
      readonly confirmedAppendTotal: number;
      readonly status: string;
    } | null = null;
    if (groupJobId && groupImportStore) {
      const gj = groupImportStore.getJob(guard.accountScope, groupJobId);
      if (gj && gj.directoryId === directoryId) {
        groupJobMeta = {
          id: gj.id,
          groupNameSnapshot: gj.groupNameSnapshot,
          confirmedAppendTotal: gj.summary.confirmedAppendTotal,
          status: gj.status,
        };
      }
    } else if (backfillBatchId && writeStore) {
      const batch = writeStore.getBatch(guard.accountScope, backfillBatchId);
      if (batch && batch.mode === 'targeted_backfill') {
        batchPostIds = batch.backfillSummary?.backfilledPostIds ?? [];
        scopedPageId = scopedPageId ?? batch.pageId;
      } else {
        batchPostIds = [];
      }
    } else if (batchId && writeStore) {
      const batch = writeStore.getBatch(guard.accountScope, batchId);
      batchPostIds = batch ? batch.newlyAddedPostIds : [];
    }

    const qParams = parseQueryReadingParams(req.query);
    if (qParams.libraryIds && qParams.libraryIds.length > 200) {
      return {
        status: 400,
        body: { code: 'INVALID_LIBRARY_IDS', error: 'libraryIds 最多支持 200 个' },
      };
    }
    const projectionRaw = req.query.projection?.trim();
    const projection = projectionRaw === 'compact' ? 'compact' : 'full';
    const result = libraryStore.queryPosts({
      accountScope: guard.accountScope,
      directoryId,
      ...(scopedPageId ? { pageId: scopedPageId } : {}),
      ...(groupJobId ? { groupJobId } : {}),
      ...(batchPostIds !== undefined ? { postIds: batchPostIds } : {}),
      ...qParams,
      projection,
      offset: Number.isFinite(parsedOffset) ? parsedOffset : 0,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 60,
    });

    const page = scopedPageId ? libraryStore.getPage(guard.accountScope, scopedPageId) : null;
    return { ...result, page, ...(groupJobMeta ? { groupJob: groupJobMeta } : {}) };
  });

  host.http.registerRoute('GET', '/library/post-detail', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    const postRowId = req.query.postRowId?.trim() ?? '';
    if (!postRowId) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_POST_DETAIL_REQUEST', error: '缺少 postRowId' },
      };
    }
    const post = libraryStore.getPostById(guard.accountScope, postRowId);
    if (!post || (directoryId && post.directoryId !== directoryId)) {
      return {
        status: 404,
        body: { ok: false, code: 'POST_NOT_FOUND', error: '未找到指定贴文详情' },
      };
    }
    return { ok: true, post };
  });

  host.http.registerRoute('GET', '/library/posts/locate', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    const pageId = req.query.pageId?.trim() || undefined;
    const postRowId = req.query.postRowId?.trim() ?? '';
    if (!directoryId || !postRowId) {
      return {
        status: 400,
        body: { code: 'INVALID_LOCATE_REQUEST', error: '缺少 directoryId 或 postRowId' },
      };
    }
    const qParams = parseQueryReadingParams(req.query);
    if (qParams.libraryIds && qParams.libraryIds.length > 200) {
      return {
        status: 400,
        body: { code: 'INVALID_LIBRARY_IDS', error: 'libraryIds 最多支持 200 个' },
      };
    }
    const sortRaw = req.query.sort?.trim();
    const sort: LibraryPostsSort =
      sortRaw === 'published_desc' ||
      sortRaw === 'likes_desc' ||
      sortRaw === 'comments_desc' ||
      sortRaw === 'row_asc' ||
      sortRaw === 'row_desc' ||
      sortRaw === 'viral_desc' ||
      sortRaw === 'unread_first' ||
      sortRaw === 'random'
        ? sortRaw
        : 'row_desc';
    const parsedLimit = Number.parseInt(req.query.limit ?? '60', 10);
    const expectedSig = req.query.expectedSubBindingSignature?.trim() || undefined;
    const groupJobId = req.query.groupJobId?.trim() || undefined;
    const located = libraryStore.locatePostInQuery({
      accountScope: guard.accountScope,
      directoryId,
      ...(pageId ? { pageId } : {}),
      ...(groupJobId ? { groupJobId } : {}),
      postRowId,
      ...qParams,
      sort,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 60,
      ...(expectedSig ? { expectedSubBindingSignature: expectedSig } : {}),
    });
    return { ok: true, ...located };
  });

  host.http.registerRoute('POST', '/library/posts/mark-read', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = MarkPostsReadRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_MARK_READ_REQUEST', error: '参数无效' } };
    }
    const res = libraryStore.markPostsRead({
      accountScope: guard.accountScope,
      postIds: parsed.data.postIds,
      read: parsed.data.read,
    });
    host.events.emit('post-exporter-updated');
    return res;
  });

  host.http.registerRoute('GET', '/library/instant-crawl/posts', async (req) => {
    const jobId = req.query.jobId?.trim() || undefined;
    const parsedLimit = Number.parseInt(req.query.limit ?? '120', 10);
    return listInstantCrawlPosts(legacyStore, {
      ...(jobId ? { jobId } : {}),
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 120,
    });
  });

  host.http.registerRoute('POST', '/library/instant-crawl/save-to-library', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SaveInstantCrawlToLibraryBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_SAVE_TO_LIBRARY_REQUEST',
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        },
      };
    }
    const res = libraryStore.saveInstantCrawlToLibrary(legacyStore, {
      accountScope: guard.accountScope,
      targetDirectoryId: parsed.data.targetDirectoryId,
      ...(parsed.data.jobId ? { jobId: parsed.data.jobId } : {}),
      ...(parsed.data.postKeys ? { postKeys: parsed.data.postKeys } : {}),
      ...(parsed.data.posts ? { posts: parsed.data.posts } : {}),
    });
    if (!res.ok) {
      return { status: res.status, body: { ok: false, code: res.code, error: res.error } };
    }
    host.events.emit('post-exporter-library-updated');
    host.events.emit('post-exporter-updated');
    return res;
  });

  host.http.registerRoute('POST', '/library/bookmarks/toggle', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = ToggleBookmarkRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '参数无效' } };
    }
    const result = libraryStore.setBookmarkDetailed({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      postRowId: parsed.data.postRowId,
      bookmarked: parsed.data.bookmarked,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
    });
    if (!result.ok) {
      const status =
        result.reason === 'POST_NOT_FOUND' || result.reason === 'DIRECTORY_NOT_FOUND'
          ? 404
          : result.reason === 'DIRECTORY_MISMATCH'
            ? 403
            : 409;
      return {
        status,
        body: {
          ok: false,
          code: result.reason ?? 'BOOKMARK_REJECTED',
          error: result.message ?? '该贴文缺少唯一可靠 ID，暂不支持直接收藏',
          postRowId: parsed.data.postRowId,
          bookmarked: false,
        },
      };
    }
    return { ok: true, postRowId: parsed.data.postRowId, bookmarked: result.bookmarked };
  });

  host.http.registerRoute('POST', '/library/bookmarks/batch', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = BatchBookmarkRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '参数无效' } };
    }
    const result = libraryStore.batchSetBookmarkDetailed({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      postRowIds: parsed.data.postRowIds,
      bookmarked: parsed.data.bookmarked,
    });
    if (parsed.data.bookmarked && result.affected === 0) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'NO_RELIABLE_POSTS_TO_BOOKMARK',
          error: '所选贴文均缺少唯一可靠贴文 ID（无 ID 或存在重复 ID），未执行收藏以避免错位',
          affected: 0,
          skippedUnreliableCount: result.skippedUnreliableCount,
          skippedDuplicateCount: result.skippedDuplicateCount,
          skippedMissingCount: result.skippedMissingCount,
        },
      };
    }
    return {
      ok: true,
      affected: result.affected,
      skippedUnreliableCount: result.skippedUnreliableCount,
      skippedDuplicateCount: result.skippedDuplicateCount,
      skippedMissingCount: result.skippedMissingCount,
    };
  });

  host.http.registerRoute('POST', '/library/precheck', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = RowPrecheckRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REQUEST', error: '预检参数无效' } };
    }
    const page = libraryStore.getPage(guard.accountScope, parsed.data.pageId);
    if (!page) {
      return { status: 404, body: { code: 'PAGE_NOT_FOUND', error: '未找到指定专页' } };
    }
    const pagePosts = libraryStore.getAllPostsForPage(guard.accountScope, page.id);
    const summary = buildReadOnlyBackfillPrecheck({
      page,
      pagePosts,
      mode: parsed.data.mode,
      selectedPostRowIds: parsed.data.selectedPostRowIds,
      rowSpec: parsed.data.rowSpec,
      fieldGroup: parsed.data.fieldGroup,
      ...(parsed.data.expectedRowIdentities
        ? { expectedRowIdentities: parsed.data.expectedRowIdentities }
        : {}),
    });
    return { ok: true, summary };
  });

  host.http.registerRoute('GET', '/library/tasks', async () => {
    const jobs = legacyStore.listJobsWithRetryState(15);
    const running = isLegacyRunning();
    const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    const recentSummaryJobs = jobs.slice(0, 8);
    const mapJob = (j: (typeof jobs)[number]): LibraryObserverTaskSummary => ({
      id: j.id,
      taskKind: j.taskKind ?? 'quick-export',
      platform: j.platform,
      status: j.status,
      totalTargets: j.totalTargets,
      completedTargets: j.completedTargets,
      extractedPosts: j.extractedPosts,
      stageSummary: j.stageSummary ?? null,
      lastError: j.lastError,
      createdAtMs: j.createdAtMs,
      updatedAtMs: j.updatedAtMs,
      finishedAtMs: j.finishedAtMs,
      items:
        j.status === 'running' || j.status === 'queued' || j.lastError
          ? legacyStore.listJobItems(j.id).slice(0, 60)
          : [],
    });
    const auth = await resolveAuth(false);
    const activeDirId = auth.accountScope
      ? (libraryStore.listDirectories(auth.accountScope).find((d) => d.isActive)?.id ?? undefined)
      : undefined;
    const writeBatches =
      auth.accountScope && writeStore
        ? writeStore.listBatches(auth.accountScope, activeDirId, { limit: 30 })
        : [];
    const quarantineRecords =
      auth.accountScope && writeStore
        ? writeStore.listQuarantine(auth.accountScope, {
            ...(activeDirId ? { directoryId: activeDirId } : {}),
          })
        : [];
    const unsettledIntentCount =
      auth.accountScope && writeStore
        ? writeStore.listUnsettledIntents(auth.accountScope, activeDirId).length
        : 0;
    const recoverableCheckpoints = legacyStore
      .listRecoverableCheckpoints({
        ...(auth.accountScope ? { accountScope: auth.accountScope } : {}),
        ...(activeDirId ? { directoryId: activeDirId } : {}),
        limit: 20,
      })
      .map((cp) => ({
        itemId: cp.itemId,
        jobId: cp.jobId,
        platform: cp.platform,
        targetUrl: cp.targetUrl,
        pageId: cp.pageId,
        pageName:
          cp.pageId && auth.accountScope
            ? (libraryStore.getPage(auth.accountScope, cp.pageId)?.pageName ?? null)
            : null,
        round: cp.round,
        status: cp.status,
        savedCount: cp.posts.length,
        attributionConflictCount: cp.attributionConflicts.length,
        stopReason: cp.stopReason,
        earliestPublishedAtIso: cp.earliestPublishedAtIso,
        requestedDateFromIso: cp.requestedDateFromIso,
        pendingGapFromIso: cp.pendingGapFromIso,
        pendingGapToIso: cp.pendingGapToIso,
        lastError: cp.lastError,
        updatedAtMs: cp.updatedAtMs,
      }));

    return {
      running:
        running ||
        Boolean(writeService?.hasActiveExecution()) ||
        Boolean(backfillService?.hasActiveExecution()),
      activeTasks: activeJobs.map(mapJob),
      recentTasks: recentSummaryJobs.map(mapJob),
      preIndexStatus: syncService.getPreIndexStatus(),
      writeBatches,
      quarantineRecords,
      unsettledIntentCount,
      recoverableCheckpoints,
    };
  });

  host.http.registerRoute('GET', '/library/checkpoints', async (req) => {
    const auth = await resolveAuth(false);
    const directoryId = req.query.directoryId?.trim() || undefined;
    const pageId = req.query.pageId?.trim() || undefined;
    const checkpoints = legacyStore.listRecoverableCheckpoints({
      ...(auth.accountScope ? { accountScope: auth.accountScope } : {}),
      ...(directoryId ? { directoryId } : {}),
      ...(pageId ? { pageId } : {}),
      limit: 30,
    });
    return {
      ok: true,
      checkpoints: checkpoints.map((cp) => ({
        itemId: cp.itemId,
        jobId: cp.jobId,
        platform: cp.platform,
        targetUrl: cp.targetUrl,
        pageId: cp.pageId,
        pageName:
          cp.pageId && auth.accountScope
            ? (libraryStore.getPage(auth.accountScope, cp.pageId)?.pageName ?? null)
            : null,
        round: cp.round,
        status: cp.status,
        savedCount: cp.posts.length,
        attributionConflictCount: cp.attributionConflicts.length,
        stopReason: cp.stopReason,
        earliestPublishedAtIso: cp.earliestPublishedAtIso,
        requestedDateFromIso: cp.requestedDateFromIso,
        pendingGapFromIso: cp.pendingGapFromIso,
        pendingGapToIso: cp.pendingGapToIso,
        lastError: cp.lastError,
        updatedAtMs: cp.updatedAtMs,
      })),
    };
  });

  host.http.registerRoute('POST', '/library/checkpoints/recover', async (req) => {
    const body = (req.body ?? {}) as { readonly itemId?: string; readonly action?: string };
    const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
    const action = body.action === 'dismiss' ? 'dismiss' : 'settle_to_local';
    if (!itemId) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 itemId' } };
    }
    if (action === 'dismiss') {
      legacyStore.markItemCheckpointStatus(itemId, 'dismissed', '用户手动忽略该采集断点');
      host.events.emit('post-exporter-library-updated');
      return { ok: true, itemId, action: 'dismiss' };
    }
    const res = legacyStore.recoverCheckpointToLocalExportedPosts(itemId);
    if (!res.ok) {
      const status = res.reason === 'JOB_STOPPED_IRREVERSIBLE' ? 409 : 404;
      return {
        status,
        body: {
          ok: false,
          code: res.reason ?? 'CHECKPOINT_RECOVER_FAILED',
          error:
            res.reason === 'JOB_STOPPED_IRREVERSIBLE'
              ? '该任务已手动停止，禁止复活或恢复其断点'
              : '未找到可恢复断点或断点已结算',
        },
      };
    }
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      itemId,
      action: 'settle_to_local',
      insertedCount: res.insertedCount,
      deduplicatedCount: res.deduplicatedCount,
      pendingGapFromIso: res.checkpoint?.pendingGapFromIso ?? null,
      pendingGapToIso: res.checkpoint?.pendingGapToIso ?? null,
    };
  });

  registerLibraryReaderRoutes({
    host,
    libraryStore,
    requireAuthorizedScope,
  });

  registerLibraryCollectionsRoutes({
    host,
    libraryStore,
    thumbProxy,
    requireAuthorizedScope,
  });

  if (writeStore && sandbox && writeService) {
    registerLibraryWriteRoutes({
      host,
      libraryStore,
      writeStore,
      sandbox,
      writeService,
      ...(backfillService ? { backfillService } : {}),
      metrics,
      requireAuthorizedScope,
    });
  }

  if (groupsStore && groupImportStore && groupImportService) {
    registerLibraryGroupImportRoutes({
      host,
      libraryStore,
      groupsStore,
      groupImportStore,
      groupImportService,
      requireAuthorizedScope,
      ...(nowProvider ? { nowProvider } : {}),
      ...(timeZoneProvider ? { timeZoneProvider } : {}),
    });
  }

  host.http.registerRoute('GET', '/library/import-presets', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    const presets = libraryStore
      .getImportPresetsStore()
      .listPresets(guard.accountScope, directoryId);
    return { ok: true, presets };
  });

  host.http.registerRoute('POST', '/library/import-presets/save', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SaveImportPresetRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_IMPORT_PRESET',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const store = libraryStore.getImportPresetsStore();
      const preset = store.savePreset({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        ...(parsed.data.id !== undefined ? { id: parsed.data.id } : {}),
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.presetKind !== undefined ? { presetKind: parsed.data.presetKind } : {}),
        ...(parsed.data.config !== undefined ? { config: parsed.data.config } : {}),
      });
      host.events.emit('post-exporter-library-updated');
      return {
        ok: true,
        preset,
        presets: store.listPresets(guard.accountScope, parsed.data.directoryId),
      };
    } catch (err) {
      return {
        status: 400,
        body: {
          code: 'SAVE_IMPORT_PRESET_FAILED',
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/import-presets/reset', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = ResetImportPresetsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_IMPORT_PRESET_RESET',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    const store = libraryStore.getImportPresetsStore();
    const presets = store.resetPresets({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      ...(parsed.data.id !== undefined ? { id: parsed.data.id } : {}),
    });
    host.events.emit('post-exporter-library-updated');
    return { ok: true, presets };
  });

  host.http.registerRoute('GET', '/library/dock-summary', async (req) => {
    const nowMs = nowProvider ? nowProvider() : Date.now();
    const auth = await resolveAuth(false);
    const requestedDirId = req.query.directoryId?.trim() || undefined;
    const activeDirId =
      requestedDirId ??
      (auth.accountScope
        ? libraryStore.listDirectories(auth.accountScope).find((d) => d.isActive)?.id
        : undefined);

    const safeReady = (serviceId: string): Promise<string[]> =>
      host.services?.getReadyProfileIds
        ? host.services.getReadyProfileIds(serviceId).catch((): string[] => [])
        : Promise.resolve([]);

    const [lensIds, colabIds, nlmIds, aiStudioIds] = await Promise.all([
      safeReady('google-lens'),
      safeReady('colab'),
      safeReady('notebooklm'),
      safeReady('ai-studio'),
    ]);

    const groupJobs =
      auth.accountScope && groupImportStore
        ? groupImportStore.listJobs(auth.accountScope, activeDirId, { limit: 15 })
        : [];
    const activeGroupJob =
      groupJobs.find((j) => j.status === 'running' || j.status === 'previewing') ?? null;

    const batches =
      auth.accountScope && writeStore
        ? writeStore.listBatches(auth.accountScope, activeDirId, { limit: 25 })
        : [];
    const activeWriteBatches = batches.filter((b) => b.status === 'running');
    const activeBackfillBatch =
      activeWriteBatches.find((b) => b.mode === 'targeted_backfill') ?? null;
    const activeSingleWriteBatch =
      activeWriteBatches.find((b) => b.mode !== 'targeted_backfill') ?? null;

    const legacyJobs = legacyStore.listJobsWithRetryState(15);
    const activeLegacyJob =
      legacyJobs.find((j) => j.status === 'running' || j.status === 'queued') ?? null;
    const preIndex = syncService.getPreIndexStatus();

    const running = Boolean(
      isLegacyRunning() ||
      writeService?.hasActiveExecution() ||
      backfillService?.hasActiveExecution() ||
      groupImportService?.hasActiveExecution() ||
      preIndex.running ||
      activeGroupJob ||
      activeWriteBatches.length > 0 ||
      activeLegacyJob,
    );

    let pagesDone = 0;
    let pagesTotal = 0;
    let postsCaptured = 0;
    if (activeGroupJob) {
      pagesDone =
        activeGroupJob.summary.completedCount +
        activeGroupJob.summary.failedCount +
        activeGroupJob.summary.conflictCount;
      pagesTotal = activeGroupJob.summary.executableCount || activeGroupJob.summary.totalMembers;
      postsCaptured = activeGroupJob.summary.confirmedAppendTotal;
    } else if (activeLegacyJob) {
      pagesDone = activeLegacyJob.completedTargets;
      pagesTotal = activeLegacyJob.totalTargets;
      postsCaptured = activeLegacyJob.extractedPosts;
    } else if (preIndex.running) {
      pagesDone = preIndex.processedPages;
      pagesTotal = preIndex.totalTargetPages;
    } else if (activeSingleWriteBatch) {
      pagesDone = activeSingleWriteBatch.telemetry.crawlCompleted ? 1 : 0;
      pagesTotal = 1;
      postsCaptured = activeSingleWriteBatch.telemetry.foundPostsCount ?? 0;
    }

    let ocrDone = 0;
    let ocrTotal = 0;
    let audioDone = 0;
    let audioTotal = 0;
    let translationDone = 0;
    let translationTotal = 0;
    let writeDone = 0;
    let writeTotal = 0;
    let writeChunksDone = 0;
    let writeChunksTotal = 0;
    const stageSet = new Set<string>();

    for (const b of activeWriteBatches) {
      ocrDone += b.telemetry.enrich.ocrDone;
      ocrTotal += b.telemetry.enrich.ocrTotal;
      audioDone += b.telemetry.enrich.audioDone;
      audioTotal += b.telemetry.enrich.audioTotal;
      translationDone += b.telemetry.enrich.translateDone;
      translationTotal += b.telemetry.enrich.translateTotal;
      writeDone += b.telemetry.confirmedRows;
      writeTotal += b.telemetry.plannedAppendRows + b.telemetry.plannedUpdateCells;
      writeChunksDone += b.telemetry.confirmedChunks;
      writeChunksTotal += b.telemetry.totalChunks;

      for (const s of b.telemetry.stages) {
        if (s.status !== 'running') continue;
        if (s.stage === 'check_sheet' || s.stage === 'read_posts') {
          stageSet.add('crawl');
        } else if (s.stage === 'enrich') {
          if (b.telemetry.enrich.ocrTotal > b.telemetry.enrich.ocrDone) stageSet.add('ocr');
          if (b.telemetry.enrich.audioTotal > b.telemetry.enrich.audioDone) stageSet.add('audio');
          if (b.telemetry.enrich.translateTotal > b.telemetry.enrich.translateDone) {
            stageSet.add('translate');
          }
          if (!stageSet.has('ocr') && !stageSet.has('audio') && !stageSet.has('translate')) {
            const ws = b.telemetry.enrich.waitingService;
            if (ws === 'google-lens') stageSet.add('ocr');
            else if (ws === 'colab' || ws === 'notebooklm') stageSet.add('audio');
            else stageSet.add('translate');
          }
        } else if (s.stage === 'write_subsheet' || s.stage === 'verify') {
          stageSet.add('write');
        }
      }
    }

    if (activeGroupJob && writeTotal === 0 && activeGroupJob.summary.plannedAppendTotal > 0) {
      writeDone = activeGroupJob.summary.confirmedAppendTotal;
      writeTotal = activeGroupJob.summary.plannedAppendTotal;
    }

    if ((activeGroupJob || activeLegacyJob || preIndex.running) && !stageSet.has('crawl')) {
      stageSet.add('crawl');
    }

    const primaryBatch = activeBackfillBatch ?? activeSingleWriteBatch ?? null;
    const waitingService = primaryBatch?.telemetry.enrich.waitingService ?? null;
    const waitingReason =
      primaryBatch?.telemetry.waitingReason ?? activeGroupJob?.waitingReason ?? null;
    const waitingSinceMs =
      primaryBatch?.telemetry.waitingSinceMs ??
      primaryBatch?.telemetry.enrich.waitingSinceMs ??
      null;
    const nextRetryAtMs = primaryBatch?.telemetry.nextRetryAtMs ?? null;
    const cooldownRemainingSec =
      nextRetryAtMs !== null && nextRetryAtMs > nowMs
        ? Math.max(1, Math.ceil((nextRetryAtMs - nowMs) / 1000))
        : null;

    const activeKind = activeGroupJob
      ? 'group_import'
      : activeBackfillBatch
        ? 'backfill'
        : activeSingleWriteBatch
          ? 'write_batch'
          : activeLegacyJob
            ? 'legacy_export'
            : preIndex.running
              ? 'pre_index'
              : 'idle';

    const activeTaskLabel = activeGroupJob
      ? activeGroupJob.groupNameSnapshot || activeGroupJob.directoryName || '批量导新'
      : activeBackfillBatch
        ? `${activeBackfillBatch.pageName || '贴文'} 补齐`
        : activeSingleWriteBatch
          ? `${activeSingleWriteBatch.pageName || '专页'} 更新`
          : activeLegacyJob
            ? activeLegacyJob.stageSummary || '采集导出'
            : preIndex.running
              ? preIndex.currentPageName || '目录预索引'
              : null;

    return {
      ok: true,
      running,
      activeKind,
      activeStages: [...stageSet],
      activeTaskLabel,
      activeGroupJobId: activeGroupJob?.id ?? null,
      activeWriteBatchId: activeSingleWriteBatch?.id ?? null,
      activeBackfillBatchId: activeBackfillBatch?.id ?? null,
      activeLegacyJobId: activeLegacyJob?.id ?? null,
      crawl: { pagesDone, pagesTotal, postsCaptured },
      ocr: { done: ocrDone, total: ocrTotal },
      audio: { done: audioDone, total: audioTotal },
      translation: { done: translationDone, total: translationTotal },
      write: {
        done: writeDone,
        total: writeTotal,
        chunksDone: writeChunksDone,
        chunksTotal: writeChunksTotal,
      },
      waitingReason,
      waitingService,
      waitingSinceMs,
      nextRetryAtMs,
      cooldownRemainingSec,
      carriers: {
        googleLens: lensIds.length,
        colab: colabIds.length,
        notebooklm: nlmIds.length,
        aiStudio: aiStudioIds.length,
      },
      updatedAtMs: nowMs,
    };
  });

  host.http.registerRoute('GET', '/library/metrics', async () => {
    return {
      ok: true,
      metrics: metrics.snapshot(),
    };
  });

  host.http.registerRoute('GET', '/library/thumb', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const kind = req.query.kind === 'page' ? 'page' : req.query.kind === 'post' ? 'post' : null;
    const id = req.query.id?.trim() ?? '';
    if (!kind || !id) {
      return { status: 400, body: { code: 'INVALID_THUMB_REQUEST', error: '缺少内部资源标识' } };
    }
    const scopeHint = req.query.s?.trim();
    if (scopeHint && scopeHint !== guard.accountScope.slice(0, 8)) {
      return { status: 403, body: { code: 'ACCOUNT_SCOPE_MISMATCH', error: '授权账号已切换' } };
    }
    const sourceUrl = libraryStore.resolveThumbSourceUrl(guard.accountScope, kind, id);
    if (!sourceUrl) {
      return { status: 404, body: { code: 'THUMB_NOT_FOUND', error: '无可用封面资源' } };
    }
    const result = await thumbProxy.fetchByTrustedUrl(guard.accountScope, sourceUrl);
    if (!result.ok) {
      return {
        status: result.status,
        body: { code: result.reason, error: '封面加载失败' },
      };
    }
    return {
      status: 200,
      headers: {
        'content-type': result.contentType,
        'cache-control': 'private, max-age=86400',
        etag: result.etag,
      },
      body: null,
      rawBytes: result.bytes,
    };
  });
}
