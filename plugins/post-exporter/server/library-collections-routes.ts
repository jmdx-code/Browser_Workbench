import { z } from 'zod';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import type {
  CollectionCopyFieldKey,
  CollectionItemType,
  CollectionSortKind,
} from '../shared/library-collections-shared.js';
import { buildCollectionPostItemId } from './library-collections-schema.js';
import { CollectionStoreError } from './library-collections-store.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryThumbProxy } from './library-thumb-proxy.js';

const CopyFieldEnum = z.enum([
  'content_zh',
  'content_orig',
  'audio_orig',
  'audio_zh',
  'ocr_orig',
  'ocr_zh',
]);

const SaveCopyClipBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    sourceRecordId: z.string().trim().min(1).max(260),
    sourceField: CopyFieldEnum,
    isFullField: z.boolean(),
    startOffset: z.number().int().min(0).optional(),
    endOffset: z.number().int().min(0).optional(),
    selectedText: z.string().max(120_000).optional(),
    expectedContentHash: z.string().trim().max(128).optional(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const SaveVisualBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    sourceRecordId: z.string().trim().min(1).max(260),
    upgradeItemId: z.string().trim().min(1).max(120).optional(),
    expectedVisualUrl: z.string().trim().max(2048).optional(),
    expectedVisualIdentity: z.string().trim().max(128).optional(),
    expectedCollectedAtMs: z.number().int().min(1).optional(),
    saveLocalCopy: z.boolean().optional(),
    rightsConfirmed: z.boolean().optional(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const SavePostBookmarkBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    sourceRecordId: z.string().trim().min(1).max(260),
    bookmarked: z.boolean(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const UpdateNoteBodySchema = z
  .object({
    itemId: z.string().trim().min(1).max(120),
    note: z.string().max(2000),
  })
  .strict();

const DeleteItemBodySchema = z
  .object({
    itemId: z.string().trim().min(1).max(120),
  })
  .strict();

const CreateFolderBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    name: z.string().max(120),
  })
  .strict();

const RenameFolderBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    folderId: z.string().trim().min(1).max(120),
    name: z.string().max(120),
  })
  .strict();

const DeleteFolderBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    folderId: z.string().trim().min(1).max(120),
  })
  .strict();

const SetFolderMembershipBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    folderId: z.string().trim().min(1).max(120),
    itemId: z.string().trim().min(1).max(120),
    member: z.boolean(),
  })
  .strict();

type AuthorizedScopeGuard = () => Promise<
  | { readonly ok: true; readonly accountScope: string }
  | { readonly ok: false; readonly response: { readonly status: number; readonly body: unknown } }
>;

function parseItemTypeOrAll(
  raw: string | undefined,
  fallback: CollectionItemType | 'all',
): CollectionItemType | 'all' {
  if (raw === 'post' || raw === 'copy' || raw === 'visual' || raw === 'all') return raw;
  return fallback;
}

function parseSortKind(raw: string | undefined): CollectionSortKind {
  return raw === 'collected_asc' ? 'collected_asc' : 'collected_desc';
}

function handleCollectionError(err: unknown, fallbackCode: string) {
  if (err instanceof CollectionStoreError) {
    return {
      status: err.status,
      body: {
        code: err.code,
        error: err.message,
        ...(err.extra ?? {}),
      },
    };
  }
  return {
    status: 500,
    body: {
      code: fallbackCode,
      error: err instanceof Error ? err.message : String(err),
    },
  };
}

export function registerLibraryCollectionsRoutes(deps: {
  readonly host: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly thumbProxy: LibraryThumbProxy;
  readonly requireAuthorizedScope: AuthorizedScopeGuard;
}): void {
  const { host, libraryStore, thumbProxy, requireAuthorizedScope } = deps;
  const collections = libraryStore.getCollectionsStore();

  host.http.registerRoute('GET', '/library/collections/summary', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    const directoryArchived = req.query.archived === '1';
    const activeItemType = parseItemTypeOrAll(req.query.itemType, 'copy');
    return collections.getSummary({
      accountScope: guard.accountScope,
      directoryId,
      directoryArchived,
      activeItemType,
    });
  });

  host.http.registerRoute('GET', '/library/collections/folders', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() || 'all';
    const directoryArchived = req.query.archived === '1';
    const activeItemType = parseItemTypeOrAll(req.query.itemType, 'all');
    return collections.getSummary({
      accountScope: guard.accountScope,
      directoryId,
      directoryArchived,
      activeItemType,
    });
  });

  host.http.registerRoute('GET', '/library/collections/items', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    const directoryArchived = req.query.archived === '1';
    const itemType = parseItemTypeOrAll(req.query.itemType, 'copy');
    const folderId = req.query.folderId?.trim() ?? '';
    const search = req.query.search ?? '';
    const dateFromYmd = req.query.dateFrom?.trim() ?? '';
    const dateToYmd = req.query.dateTo?.trim() ?? '';
    const sort = parseSortKind(req.query.sort);
    const offset = Math.max(0, Number.parseInt(req.query.offset ?? '0', 10) || 0);
    const limit = Math.max(1, Math.min(200, Number.parseInt(req.query.limit ?? '60', 10) || 60));

    return collections.queryItems({
      accountScope: guard.accountScope,
      directoryId,
      directoryArchived,
      itemType,
      ...(folderId ? { folderId } : {}),
      ...(search ? { search } : {}),
      ...(dateFromYmd ? { dateFromYmd } : {}),
      ...(dateToYmd ? { dateToYmd } : {}),
      sort,
      offset,
      limit,
    });
  });

  host.http.registerRoute('GET', '/library/collections/item', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const itemId = req.query.id?.trim() ?? '';
    if (!itemId) {
      return { status: 400, body: { code: 'MISSING_ITEM_ID', error: '缺少收藏项 id' } };
    }
    // Check local thumbnail disk cache ONLY (0 remote fetches)
    const visualUrl = collections.resolveVisualUrlForItem(guard.accountScope, itemId);
    const cachedThumb = visualUrl
      ? await thumbProxy.readCachedOnly(guard.accountScope, visualUrl)
      : null;
    const detail = collections.getItemDetail(guard.accountScope, itemId, Boolean(cachedThumb));
    if (!detail) {
      return { status: 404, body: { code: 'ITEM_NOT_FOUND', error: '收藏项不存在或无权访问' } };
    }
    return { ok: true, item: detail };
  });

  host.http.registerRoute('GET', '/library/collections/asset', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const assetId = req.query.assetId?.trim() ?? '';
    if (!assetId) {
      return { status: 400, body: { code: 'MISSING_ASSET_ID', error: '缺少本机副本 assetId' } };
    }
    const scopeHint = req.query.s?.trim();
    if (scopeHint && scopeHint !== guard.accountScope.slice(0, 8)) {
      return { status: 403, body: { code: 'ACCOUNT_SCOPE_MISMATCH', error: '授权账号已切换' } };
    }
    const assetStore = collections.getAssetStore();
    if (!assetStore) {
      return { status: 404, body: { code: 'ASSET_STORE_DISABLED', error: '本机副本存储未启用' } };
    }
    const loaded = await assetStore.readAssetBytes(guard.accountScope, assetId);
    if (!loaded) {
      return { status: 404, body: { code: 'ASSET_NOT_FOUND', error: '本机图片副本不存在' } };
    }
    return {
      status: 200,
      headers: {
        'content-type': loaded.mimeType,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        etag: loaded.etag,
      },
      body: null,
      rawBytes: loaded.bytes,
    };
  });

  // Case 06: strictly local-cache-only preview bound to the saved visual_source_url (NEVER fetches live post B!)
  host.http.registerRoute('GET', '/library/collections/visual-thumb', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const itemId = req.query.itemId?.trim() ?? '';
    if (!itemId) {
      return { status: 400, body: { code: 'MISSING_ITEM_ID', error: '缺少收藏项 itemId' } };
    }
    const scopeHint = req.query.s?.trim();
    if (scopeHint && scopeHint !== guard.accountScope.slice(0, 8)) {
      return { status: 403, body: { code: 'ACCOUNT_SCOPE_MISMATCH', error: '授权账号已切换' } };
    }
    const savedVisualUrl = collections.resolveVisualUrlForItem(guard.accountScope, itemId);
    if (!savedVisualUrl) {
      return { status: 404, body: { code: 'VISUAL_SOURCE_MISSING', error: '无收藏时的原图引用' } };
    }
    const cached = await thumbProxy.readCachedOnly(guard.accountScope, savedVisualUrl);
    if (!cached) {
      return {
        status: 404,
        body: { code: 'VISUAL_CACHE_MISS', error: '本机缓存中无该收藏原图（不发起远端下载）' },
      };
    }
    return {
      status: 200,
      headers: {
        'content-type': cached.contentType,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        etag: cached.etag,
      },
      body: null,
      rawBytes: cached.bytes,
    };
  });

  host.http.registerRoute('POST', '/library/collections/clip', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SaveCopyClipBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_CLIP_REQUEST',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const result = collections.saveCopyClip({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        sourceRecordId: parsed.data.sourceRecordId,
        sourceField: parsed.data.sourceField as CollectionCopyFieldKey,
        isFullField: parsed.data.isFullField,
        ...(parsed.data.startOffset !== undefined ? { startOffset: parsed.data.startOffset } : {}),
        ...(parsed.data.endOffset !== undefined ? { endOffset: parsed.data.endOffset } : {}),
        ...(parsed.data.selectedText !== undefined
          ? { selectedText: parsed.data.selectedText }
          : {}),
        ...(parsed.data.expectedContentHash !== undefined
          ? { expectedContentHash: parsed.data.expectedContentHash }
          : {}),
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      });
      return { ok: true, ...result };
    } catch (err) {
      return handleCollectionError(err, 'SAVE_CLIP_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/visual', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SaveVisualBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_VISUAL_REQUEST',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      let targetUrl: string | undefined;
      let resolvedVisualIdentity: string | undefined = parsed.data.expectedVisualIdentity;
      let resolvedCollectedAtMs: number | undefined = parsed.data.expectedCollectedAtMs;

      if (parsed.data.upgradeItemId) {
        // Upgrade existing reference: verify target ownership, existence, binding & cover match BEFORE reading cache!
        const target = collections.resolveUpgradeVisualTarget({
          accountScope: guard.accountScope,
          directoryId: parsed.data.directoryId,
          upgradeItemId: parsed.data.upgradeItemId,
          sourceRecordId: parsed.data.sourceRecordId,
          ...(parsed.data.expectedVisualIdentity !== undefined
            ? { expectedVisualIdentity: parsed.data.expectedVisualIdentity }
            : {}),
          ...(parsed.data.expectedCollectedAtMs !== undefined
            ? { expectedCollectedAtMs: parsed.data.expectedCollectedAtMs }
            : {}),
        });
        targetUrl = target.targetUrl;
        resolvedVisualIdentity = target.visualIdentity;
        resolvedCollectedAtMs = target.collectedAtMs;
      } else {
        // New visual collection: resolve server-owned cover URL BEFORE awaiting local cache read!
        const capturedVisualUrl = libraryStore.resolveThumbSourceUrl(
          guard.accountScope,
          'post',
          parsed.data.sourceRecordId,
        );
        if (
          parsed.data.expectedVisualUrl?.trim() &&
          capturedVisualUrl &&
          parsed.data.expectedVisualUrl.trim() !== capturedVisualUrl
        ) {
          throw new CollectionStoreError(
            'VISUAL_VERSION_CHANGED',
            '原贴封面已更换，旧画面确认已失效，请刷新核对后再试',
            409,
          );
        }
        targetUrl = capturedVisualUrl || undefined;
      }

      let localCachedBytes: Uint8Array | null = null;
      if (parsed.data.saveLocalCopy && parsed.data.rightsConfirmed) {
        // Strictly read from local thumb cache ONLY for server-verified URL — ZERO remote image requests!
        if (targetUrl) {
          const cached = await thumbProxy.readCachedOnly(guard.accountScope, targetUrl);
          if (cached) {
            localCachedBytes = cached.bytes;
          }
        }
      }
      const result = await collections.saveVisualItem({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        sourceRecordId: parsed.data.sourceRecordId,
        ...(parsed.data.upgradeItemId ? { upgradeItemId: parsed.data.upgradeItemId } : {}),
        ...(targetUrl ? { expectedVisualUrl: targetUrl } : {}),
        ...(resolvedVisualIdentity ? { expectedVisualIdentity: resolvedVisualIdentity } : {}),
        ...(resolvedCollectedAtMs !== undefined
          ? { expectedCollectedAtMs: resolvedCollectedAtMs }
          : {}),
        ...(parsed.data.saveLocalCopy !== undefined
          ? { saveLocalCopy: parsed.data.saveLocalCopy }
          : {}),
        ...(parsed.data.rightsConfirmed !== undefined
          ? { rightsConfirmed: parsed.data.rightsConfirmed }
          : {}),
        localCachedBytes,
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      });
      return { ok: true, ...result };
    } catch (err) {
      return handleCollectionError(err, 'SAVE_VISUAL_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/post', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SavePostBookmarkBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_POST_COLLECTION', error: '整贴收藏参数无效' } };
    }
    let targetDirId = parsed.data.directoryId;
    if (targetDirId === 'all') {
      const post = libraryStore.getPostById(guard.accountScope, parsed.data.sourceRecordId);
      targetDirId =
        post?.directoryId ??
        collections.resolveDirectoryIdForSourcePost(
          guard.accountScope,
          parsed.data.sourceRecordId,
        ) ??
        '';
      if (!targetDirId) {
        return {
          status: 404,
          body: { code: 'POST_NOT_FOUND', error: '本地索引中未找到该贴文' },
        };
      }
    }
    const dir = libraryStore.getDirectory(guard.accountScope, targetDirId);
    if (!dir) {
      return {
        status: 404,
        body: { code: 'DIRECTORY_NOT_FOUND', error: '目录不存在或不属于当前账号' },
      };
    }
    const res = libraryStore.setBookmarkDetailed({
      accountScope: guard.accountScope,
      directoryId: targetDirId,
      postRowId: parsed.data.sourceRecordId,
      bookmarked: parsed.data.bookmarked,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
    });
    if (!res.ok) {
      const status =
        res.reason === 'POST_NOT_FOUND' || res.reason === 'DIRECTORY_NOT_FOUND'
          ? 404
          : res.reason === 'DIRECTORY_MISMATCH'
            ? 403
            : 409;
      return {
        status,
        body: { code: res.reason ?? 'BOOKMARK_REJECTED', error: res.message ?? '收藏失败' },
      };
    }
    const itemId = buildCollectionPostItemId(
      guard.accountScope,
      targetDirId,
      parsed.data.sourceRecordId,
    );
    const item = res.bookmarked ? collections.getItemSummaryById(guard.accountScope, itemId) : null;
    return { ok: true, bookmarked: res.bookmarked, item };
  });

  host.http.registerRoute('POST', '/library/collections/item/note', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = UpdateNoteBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_NOTE_REQUEST', error: '备注参数无效' } };
    }
    try {
      const item = collections.updateItemNote(
        guard.accountScope,
        parsed.data.itemId,
        parsed.data.note,
      );
      return { ok: true, item };
    } catch (err) {
      return handleCollectionError(err, 'UPDATE_NOTE_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/item/delete', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DeleteItemBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_DELETE_REQUEST', error: '删除参数无效' } };
    }
    try {
      const res = await collections.deleteItem(guard.accountScope, parsed.data.itemId);
      return { ok: true, ...res };
    } catch (err) {
      return handleCollectionError(err, 'DELETE_ITEM_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/folders/create', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = CreateFolderBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_FOLDER_REQUEST', error: '夹名称参数无效' } };
    }
    try {
      const folder = collections.createFolder(
        guard.accountScope,
        parsed.data.directoryId,
        parsed.data.name,
      );
      return { ok: true, folder };
    } catch (err) {
      return handleCollectionError(err, 'CREATE_FOLDER_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/folders/rename', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = RenameFolderBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_FOLDER_REQUEST', error: '夹改名参数无效' } };
    }
    try {
      const folder = collections.renameFolder(
        guard.accountScope,
        parsed.data.directoryId,
        parsed.data.folderId,
        parsed.data.name,
      );
      return { ok: true, folder };
    } catch (err) {
      return handleCollectionError(err, 'RENAME_FOLDER_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/folders/delete', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DeleteFolderBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_FOLDER_REQUEST', error: '删除夹参数无效' } };
    }
    try {
      const deleted = collections.deleteFolder(
        guard.accountScope,
        parsed.data.directoryId,
        parsed.data.folderId,
      );
      return { ok: true, deleted };
    } catch (err) {
      return handleCollectionError(err, 'DELETE_FOLDER_FAILED');
    }
  });

  host.http.registerRoute('POST', '/library/collections/folders/membership', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SetFolderMembershipBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { code: 'INVALID_MEMBERSHIP_REQUEST', error: '归夹参数无效' },
      };
    }
    try {
      const result = collections.setFolderMembership({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        folderId: parsed.data.folderId,
        itemId: parsed.data.itemId,
        member: parsed.data.member,
      });
      return { ok: true, ...result };
    } catch (err) {
      return handleCollectionError(err, 'SET_MEMBERSHIP_FAILED');
    }
  });
}
