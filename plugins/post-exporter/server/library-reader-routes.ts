import { z } from 'zod';
import { PostPlatformSchema, type PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import type { PostLibraryStore } from './library-store.js';
import { ReaderStoreError } from './library-reader-store.js';

const SavedFilterQuerySchema = z
  .object({
    scope: z.enum(['all', 'page', 'bookmarks']).default('all'),
    pageId: z.string().trim().max(200).nullable().optional(),
    platform: z.union([PostPlatformSchema, z.literal('')]).default(''),
    filter: z
      .enum(['all', 'missing_audio', 'missing_zh', 'high_likes_zh', 'bookmarked', 'duplicate'])
      .default('all'),
    sort: z
      .enum([
        'published_desc',
        'likes_desc',
        'comments_desc',
        'row_asc',
        'row_desc',
        'viral_desc',
        'unread_first',
        'random',
      ])
      .default('published_desc'),
    search: z.string().max(400).default(''),
    searchField: z.enum(['all', 'body', 'audio', 'ocr']).default('all'),
    pageIds: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
    followedOnly: z.boolean().default(false),
    datePreset: z.enum(['all', '7d', '30d', 'custom']).default('all'),
    dateFromYmd: z.string().trim().max(20).default(''),
    dateToYmd: z.string().trim().max(20).default(''),
    minLikes: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    minComments: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    hasZh: z.boolean().default(false),
    hasAudioZh: z.boolean().default(false),
    hasOcrZh: z.boolean().default(false),
  })
  .strict();

const ToggleFollowBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    pageId: z.string().trim().min(1).max(200),
    followed: z.boolean(),
  })
  .strict();

const SavePresetBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(80),
    query: SavedFilterQuerySchema,
    overwrite: z.boolean().optional(),
    batchId: z.string().trim().max(120).nullable().optional(),
    backfillBatchId: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

const UpdatePresetBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    id: z.string().trim().min(1).max(120),
    name: z.string().trim().min(1).max(80).optional(),
    query: SavedFilterQuerySchema.optional(),
    batchId: z.string().trim().max(120).nullable().optional(),
    backfillBatchId: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

const DeletePresetBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    id: z.string().trim().min(1).max(120),
  })
  .strict();

const LightboxAnchorSchema = z
  .object({
    postRowId: z.string().trim().min(1).max(260),
    fieldKey: z
      .enum([
        'content_zh',
        'content_orig',
        'audio_zh',
        'ocr_zh',
        'page_name',
        'post_id',
        'sheet_row',
      ])
      .nullable()
      .optional(),
    matchIndex: z.number().int().min(0).max(5000).default(0),
  })
  .strict();

const SaveReadingSessionBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    scope: z.enum(['all', 'page', 'bookmarks']),
    pageId: z.string().trim().max(200).nullable().optional(),
    pageBindingSignature: z.string().max(300).optional(),
    viewMode: z.enum(['list', 'gallery']),
    query: SavedFilterQuerySchema,
    offset: z.number().int().min(0).max(500_000).default(0),
    anchorPostRowId: z.string().trim().max(260).nullable().optional(),
    anchorPostId: z.string().max(200).optional(),
    anchorPageId: z.string().trim().max(200).nullable().optional(),
    anchorSubBindingSignature: z.string().max(300).optional(),
    anchorOffsetTop: z.number().min(0).max(100_000).optional(),
    lightbox: LightboxAnchorSchema.nullable().optional(),
    clientUpdatedAtMs: z.number().int().min(1),
    summaryLabel: z.string().max(160).optional(),
  })
  .strict();

const ClearReadingSessionBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    clearedAtMs: z.number().int().min(1).optional(),
  })
  .strict();

type AuthorizedScopeGuard = () => Promise<
  | { readonly ok: true; readonly accountScope: string }
  | { readonly ok: false; readonly response: { readonly status: number; readonly body: unknown } }
>;

export function registerLibraryReaderRoutes(deps: {
  readonly host: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly requireAuthorizedScope: AuthorizedScopeGuard;
}): void {
  const { host, libraryStore, requireAuthorizedScope } = deps;
  const readerStore = libraryStore.getReaderStore();

  host.http.registerRoute('POST', '/library/reader/follow', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = ToggleFollowBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_FOLLOW_REQUEST', error: '关注参数无效' } };
    }
    try {
      const result = readerStore.setPageFollow({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        pageId: parsed.data.pageId,
        followed: parsed.data.followed,
      });
      return { ok: true, ...result };
    } catch (err) {
      if (err instanceof ReaderStoreError) {
        return { status: err.httpStatus, body: { code: err.code, error: err.message } };
      }
      return {
        status: 500,
        body: { code: 'FOLLOW_FAILED', error: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  host.http.registerRoute('GET', '/library/reader/presets', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    return {
      ok: true,
      presets: readerStore.listSavedFilters(guard.accountScope, directoryId),
    };
  });

  host.http.registerRoute('POST', '/library/reader/presets', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SavePresetBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_PRESET_REQUEST',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const saved = readerStore.saveFilterPreset({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        name: parsed.data.name,
        query: {
          ...parsed.data.query,
          pageId: parsed.data.query.pageId ?? null,
          minLikes: parsed.data.query.minLikes ?? null,
          minComments: parsed.data.query.minComments ?? null,
        },
        ...(parsed.data.overwrite !== undefined ? { overwrite: parsed.data.overwrite } : {}),
        ...(parsed.data.batchId !== undefined ? { batchId: parsed.data.batchId } : {}),
        ...(parsed.data.backfillBatchId !== undefined
          ? { backfillBatchId: parsed.data.backfillBatchId }
          : {}),
      });
      return {
        ok: true,
        preset: saved.preset,
        overwritten: saved.overwritten,
        presets: readerStore.listSavedFilters(guard.accountScope, parsed.data.directoryId),
      };
    } catch (err) {
      if (err instanceof ReaderStoreError) {
        return { status: err.httpStatus, body: { code: err.code, error: err.message } };
      }
      return {
        status: 500,
        body: {
          code: 'SAVE_PRESET_FAILED',
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/reader/presets/update', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = UpdatePresetBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_PRESET_UPDATE', error: '更新筛选参数无效' } };
    }
    try {
      const preset = readerStore.updateSavedFilterPreset({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        id: parsed.data.id,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.query !== undefined
          ? {
              query: {
                ...parsed.data.query,
                pageId: parsed.data.query.pageId ?? null,
                minLikes: parsed.data.query.minLikes ?? null,
                minComments: parsed.data.query.minComments ?? null,
              },
            }
          : {}),
        ...(parsed.data.batchId !== undefined ? { batchId: parsed.data.batchId } : {}),
        ...(parsed.data.backfillBatchId !== undefined
          ? { backfillBatchId: parsed.data.backfillBatchId }
          : {}),
      });
      return {
        ok: true,
        preset,
        presets: readerStore.listSavedFilters(guard.accountScope, parsed.data.directoryId),
      };
    } catch (err) {
      if (err instanceof ReaderStoreError) {
        return { status: err.httpStatus, body: { code: err.code, error: err.message } };
      }
      return {
        status: 500,
        body: {
          code: 'UPDATE_PRESET_FAILED',
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  });

  host.http.registerRoute('POST', '/library/reader/presets/delete', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DeletePresetBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_PRESET_DELETE', error: '删除筛选参数无效' } };
    }
    const deleted = readerStore.deleteSavedFilterPreset(
      guard.accountScope,
      parsed.data.directoryId,
      parsed.data.id,
    );
    return {
      ok: true,
      deleted,
      presets: readerStore.listSavedFilters(guard.accountScope, parsed.data.directoryId),
    };
  });

  host.http.registerRoute('GET', '/library/reader/session', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    return {
      ok: true,
      session: readerStore.getReadingSession(guard.accountScope, directoryId),
    };
  });

  // Intentionally does NOT emit SSE library-updated so reading scroll saves NEVER trigger re-query storms
  host.http.registerRoute('POST', '/library/reader/session', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = SaveReadingSessionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_READING_SESSION',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    const result = readerStore.saveReadingSession({
      accountScope: guard.accountScope,
      directoryId: parsed.data.directoryId,
      scope: parsed.data.scope,
      pageId: parsed.data.pageId ?? null,
      ...(parsed.data.pageBindingSignature !== undefined
        ? { pageBindingSignature: parsed.data.pageBindingSignature }
        : {}),
      viewMode: parsed.data.viewMode,
      query: {
        ...parsed.data.query,
        pageId: parsed.data.query.pageId ?? null,
        minLikes: parsed.data.query.minLikes ?? null,
        minComments: parsed.data.query.minComments ?? null,
      },
      offset: parsed.data.offset,
      anchorPostRowId: parsed.data.anchorPostRowId ?? null,
      ...(parsed.data.anchorPostId !== undefined ? { anchorPostId: parsed.data.anchorPostId } : {}),
      ...(parsed.data.anchorPageId !== undefined ? { anchorPageId: parsed.data.anchorPageId } : {}),
      ...(parsed.data.anchorSubBindingSignature !== undefined
        ? { anchorSubBindingSignature: parsed.data.anchorSubBindingSignature }
        : {}),
      ...(parsed.data.anchorOffsetTop !== undefined
        ? { anchorOffsetTop: parsed.data.anchorOffsetTop }
        : {}),
      ...(parsed.data.lightbox !== undefined
        ? {
            lightbox: parsed.data.lightbox
              ? {
                  postRowId: parsed.data.lightbox.postRowId,
                  fieldKey: parsed.data.lightbox.fieldKey ?? null,
                  matchIndex: parsed.data.lightbox.matchIndex,
                }
              : null,
          }
        : {}),
      clientUpdatedAtMs: parsed.data.clientUpdatedAtMs,
      ...(parsed.data.summaryLabel !== undefined ? { summaryLabel: parsed.data.summaryLabel } : {}),
    });
    return { ok: true, ...result };
  });

  host.http.registerRoute('POST', '/library/reader/session/clear', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = ClearReadingSessionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_CLEAR_SESSION', error: '缺少 directoryId' } };
    }
    const cleared = readerStore.clearReadingSession(
      guard.accountScope,
      parsed.data.directoryId,
      parsed.data.clearedAtMs ?? Date.now(),
    );
    const currentSession = readerStore.getReadingSession(
      guard.accountScope,
      parsed.data.directoryId,
    );
    return {
      ok: true,
      cleared,
      ignoredStale: !cleared && currentSession !== null,
      session: currentSession,
    };
  });
}
