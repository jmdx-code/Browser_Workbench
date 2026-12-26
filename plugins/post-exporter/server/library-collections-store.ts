import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  buildCollectionListExcerpt,
  copyFieldLabel,
  extractSafeContextAround,
  normalizeCollectionFolderName,
  normalizeCopyFieldText,
  validateFieldSelectionSlice,
  type CollectionArchivedDirectorySummary,
  type CollectionCopyFieldKey,
  type CollectionFolderRecord,
  type CollectionItemDetailRecord,
  type CollectionItemSummaryRecord,
  type CollectionItemType,
  type CollectionItemsQueryPayload,
  type CollectionSortKind,
  type CollectionSummaryPayload,
  type CollectionVisualStorageKind,
} from '../shared/library-collections-shared.js';
import type { CollectionAssetStore } from './library-collections-assets.js';
import {
  extractFieldTextFromLivePost,
  getCollectionItemDetail,
  getCollectionItemSummaryById,
  getCollectionSummary,
  listArchivedCollectionDirectories,
  mapLivePostRow,
  queryCollectionItems,
  type LivePostLookupRow,
} from './library-collections-query.js';
import {
  buildCollectionCopyItemId,
  buildCollectionPostItemId,
  buildCollectionSnapshotId,
  buildCollectionVisualItemId,
  computeContentSha256,
  ensureCollectionsSchema,
  migrateLegacyBookmarksIdempotent,
} from './library-collections-schema.js';
import { asInt, asNullableStr, asStr, isReliablyIdentifiablePost } from './library-store-schema.js';

export class CollectionStoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CollectionStoreError';
  }
}

export class PostCollectionsStore {
  constructor(
    private readonly db: PluginSqliteDatabase,
    private readonly assetStore?: CollectionAssetStore,
  ) {
    ensureCollectionsSchema(this.db);
    migrateLegacyBookmarksIdempotent(this.db);
  }

  getAssetStore(): CollectionAssetStore | undefined {
    return this.assetStore;
  }

  migrateLegacyBookmarks(filter?: {
    readonly accountScope?: string;
    readonly directoryId?: string;
  }): number {
    return migrateLegacyBookmarksIdempotent(this.db, filter);
  }

  private getDirectoryName(accountScope: string, directoryId: string): string {
    const row = this.db
      .prepare('SELECT name FROM library_directories WHERE account_scope = ? AND id = ?')
      .get(accountScope, directoryId);
    return asStr(row?.name);
  }

  private assertDirectoryOwned(accountScope: string, directoryId: string): string {
    const row = this.db
      .prepare('SELECT id, name FROM library_directories WHERE account_scope = ? AND id = ?')
      .get(accountScope, directoryId);
    if (!row) {
      throw new CollectionStoreError('DIRECTORY_NOT_FOUND', '目录不存在或不属于当前账号', 404);
    }
    return asStr(row.name);
  }

  private getLivePost(accountScope: string, sourceRecordId: string): LivePostLookupRow | null {
    const row = this.db
      .prepare(
        `SELECT p.*, pg.page_name AS page_name, pg.page_name_zh AS page_name_zh
         FROM library_posts p
         LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
         WHERE p.account_scope = ? AND p.id = ?`,
      )
      .get(accountScope, sourceRecordId);
    return row ? mapLivePostRow(row) : null;
  }

  private upsertSnapshotText(
    accountScope: string,
    fullText: string,
  ): {
    readonly snapshotId: string;
    readonly contentHash: string;
  } {
    const contentHash = computeContentSha256(fullText);
    const snapshotId = buildCollectionSnapshotId(accountScope, contentHash);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO library_collection_snapshots (
           id, account_scope, content_hash, full_text, text_length, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(snapshotId, accountScope, contentHash, fullText, fullText.length, Date.now());
    return { snapshotId, contentHash };
  }

  /**
   * Called inside PostLibraryStore.setBookmarkDetailed transaction so whole-post bookmarks
   * and library_collection_items ('post') ALWAYS share one atomic source of truth.
   */
  syncPostBookmarkUpsertInTx(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly post: {
      readonly id: string;
      readonly pageId: string;
      readonly pageName: string;
      readonly pageNameZh: string;
      readonly subBindingSignature: string;
      readonly platform: string;
      readonly postId: string;
      readonly postUrl: string;
      readonly publishedAtText: string;
      readonly publishedAtEpochMs: number | null;
      readonly sheetRowNumber: number;
      readonly imageUrl: string;
      readonly contentText: string;
      readonly contentTextZh: string;
      readonly audioText: string;
      readonly audioTextZh: string;
      readonly ocrText: string;
      readonly ocrTextZh: string;
    };
    readonly note?: string;
    readonly collectedAtMs: number;
  }): string {
    const { accountScope, directoryId, post, collectedAtMs } = params;
    const dedupKey = `post:${post.id}`;
    const itemId = buildCollectionPostItemId(accountScope, directoryId, post.id);
    const dirName = this.getDirectoryName(accountScope, directoryId);
    const pageName = post.pageName || post.pageNameZh;
    const summaryRaw =
      normalizeCopyFieldText(post.contentTextZh) || normalizeCopyFieldText(post.contentText);
    const excerptText = buildCollectionListExcerpt(summaryRaw, 0, summaryRaw.length, true, 240);
    const postSnapshotJson = JSON.stringify({
      contentTextZh: normalizeCopyFieldText(post.contentTextZh),
      contentText: normalizeCopyFieldText(post.contentText),
      audioTextZh: normalizeCopyFieldText(post.audioTextZh),
      audioText: normalizeCopyFieldText(post.audioText),
      ocrTextZh: normalizeCopyFieldText(post.ocrTextZh),
      ocrText: normalizeCopyFieldText(post.ocrText),
    });
    const label = `${post.postId} ${summaryRaw.slice(0, 40)}`.trim();

    this.db
      .prepare(
        `INSERT INTO library_collection_items (
           id, account_scope, directory_id, directory_name_snapshot, directory_archived,
           item_type, origin_kind, source_record_id, page_id, page_name, sub_binding_signature,
           platform, exact_post_id, post_url, published_at_text, published_at_epoch_ms,
           historical_row_number, source_field, is_full_field, snapshot_id, content_hash,
           start_offset, end_offset, excerpt_text, context_before, context_after,
           post_snapshot_json, visual_identity, visual_storage_kind, visual_source_url,
           asset_id, legacy_status, legacy_label, note, dedup_key, collected_at_ms, updated_at_ms
         ) VALUES (
           ?, ?, ?, ?, 0,
           'post', 'current', ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, '', 0, NULL, '',
           0, 0, ?, '', '',
           ?, '', 'source_ref', ?,
           NULL, 'active', ?, ?, ?, ?, ?
         )
         ON CONFLICT(account_scope, directory_id, directory_archived, dedup_key) DO UPDATE SET
           page_id = excluded.page_id,
           page_name = CASE WHEN length(excluded.page_name) > 0 THEN excluded.page_name ELSE library_collection_items.page_name END,
           sub_binding_signature = excluded.sub_binding_signature,
           historical_row_number = excluded.historical_row_number,
           legacy_status = 'active',
           legacy_label = excluded.legacy_label,
           note = CASE WHEN length(excluded.note) > 0 THEN excluded.note ELSE library_collection_items.note END,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        itemId,
        accountScope,
        directoryId,
        dirName,
        post.id,
        post.pageId,
        pageName,
        post.subBindingSignature,
        post.platform,
        post.postId,
        post.postUrl,
        post.publishedAtText,
        post.publishedAtEpochMs,
        post.sheetRowNumber,
        excerptText,
        postSnapshotJson,
        post.imageUrl,
        label,
        params.note ?? '',
        dedupKey,
        collectedAtMs,
        Date.now(),
      );
    return itemId;
  }

  /**
   * Removes ONLY the whole-post bookmark collection item belonging to (accountScope, directoryId, postRowId).
   * NEVER touches copy clips, visuals, or items in any other directory!
   */
  syncPostBookmarkDeleteInTx(accountScope: string, directoryId: string, postRowId: string): void {
    const rows = this.db
      .prepare(
        `SELECT id FROM library_collection_items
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0
           AND item_type = 'post' AND source_record_id = ?`,
      )
      .all(accountScope, directoryId, postRowId);
    for (const r of rows) {
      const id = asStr(r.id);
      if (!id) continue;
      this.db
        .prepare(
          'DELETE FROM library_collection_folder_items WHERE account_scope = ? AND item_id = ?',
        )
        .run(accountScope, id);
      this.db
        .prepare(
          'DELETE FROM library_collection_items WHERE account_scope = ? AND directory_id = ? AND id = ?',
        )
        .run(accountScope, directoryId, id);
    }
  }

  /**
   * Synchronizes post collection item statuses whenever replacePagePosts or replaceDirectoryPages
   * marks legacy bookmarks as unresolved / detached_rebind.
   */
  syncLegacyBookmarkStatusInTx(
    accountScope: string,
    postRowId: string,
    status: string,
    rowNum?: number | null,
    label?: string,
  ): void {
    this.db
      .prepare(
        `UPDATE library_collection_items
         SET legacy_status = ?,
             historical_row_number = COALESCE(?, historical_row_number),
             legacy_label = CASE WHEN length(?) > 0 THEN ? ELSE legacy_label END
         WHERE account_scope = ? AND directory_archived = 0 AND item_type = 'post' AND source_record_id = ?`,
      )
      .run(status, rowNum ?? null, label ?? '', label ?? '', accountScope, postRowId);
  }

  syncPageDetachedBookmarksInTx(accountScope: string, pageId: string): void {
    this.db
      .prepare(
        `UPDATE library_collection_items
         SET legacy_status = 'detached_rebind'
         WHERE account_scope = ? AND directory_archived = 0 AND item_type = 'post'
           AND page_id = ? AND legacy_status = 'active'`,
      )
      .run(accountScope, pageId);
  }

  syncUnresolvedBookmarksForPageInTx(accountScope: string, pageId: string): void {
    this.db
      .prepare(
        `UPDATE library_collection_items
         SET legacy_status = 'unresolved'
         WHERE account_scope = ? AND directory_archived = 0 AND item_type = 'post'
           AND page_id = ? AND legacy_status = 'active'
           AND source_record_id IN (
             SELECT post_row_id FROM library_bookmarks
             WHERE account_scope = ? AND page_id = ? AND status = 'unresolved'
           )`,
      )
      .run(accountScope, pageId, accountScope, pageId);
  }

  /**
   * Preserves ALL personal collections & folders for a directory right before deleteDirectory()
   * removes the sheet mirror tables. Archived items NEVER auto-attach to a new directory of the same name.
   */
  archiveDirectoryCollectionsInTx(
    accountScope: string,
    directoryId: string,
    directoryName: string,
  ): number {
    migrateLegacyBookmarksIdempotent(this.db, { accountScope, directoryId });
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE library_collection_items
         SET directory_archived = 1,
             directory_name_snapshot = CASE WHEN length(?) > 0 THEN ? ELSE directory_name_snapshot END,
             legacy_status = CASE WHEN item_type = 'post' THEN 'archived_directory' ELSE legacy_status END,
             updated_at_ms = ?
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0`,
      )
      .run(directoryName, directoryName, now, accountScope, directoryId);
    this.db
      .prepare(
        `UPDATE library_collection_folders
         SET directory_archived = 1, updated_at_ms = ?
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0`,
      )
      .run(now, accountScope, directoryId);
    return Number(res.changes ?? 0);
  }

  saveCopyClip(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly sourceRecordId: string;
    readonly sourceField: CollectionCopyFieldKey;
    readonly isFullField: boolean;
    readonly startOffset?: number;
    readonly endOffset?: number;
    readonly selectedText?: string;
    readonly expectedContentHash?: string;
    readonly note?: string;
    readonly collectedAtMs?: number;
  }): { readonly item: CollectionItemSummaryRecord; readonly alreadyExisted: boolean } {
    const live = this.getLivePost(params.accountScope, params.sourceRecordId);
    const targetDirId =
      params.directoryId === 'all' && live ? live.directoryId : params.directoryId;
    const dirName = this.assertDirectoryOwned(params.accountScope, targetDirId);
    if (!live || live.directoryId !== targetDirId) {
      throw new CollectionStoreError(
        'SOURCE_POST_NOT_FOUND',
        '原贴已不存在或不属于当前目录，请重新核对',
        404,
      );
    }
    if (!isReliablyIdentifiablePost(live)) {
      throw new CollectionStoreError(
        'SOURCE_UNRELIABLE_IDENTITY',
        '该行缺少唯一可靠的贴文 ID（无 ID 或重复 ID），无法可靠锚定出处',
        409,
      );
    }

    const fullText = extractFieldTextFromLivePost(live, params.sourceField);
    if (!fullText) {
      throw new CollectionStoreError(
        'EMPTY_SOURCE_FIELD',
        `${copyFieldLabel(params.sourceField)}为空，无法收藏`,
        400,
      );
    }

    const currentHash = computeContentSha256(fullText);
    if (params.expectedContentHash && params.expectedContentHash !== currentHash) {
      throw new CollectionStoreError(
        'SOURCE_VERSION_CHANGED',
        '该字段内容刚刚发生更新，已保留你的选区，请核对最新文本后再收藏',
        409,
        { currentContentHash: currentHash },
      );
    }

    let startOffset = 0;
    let endOffset = fullText.length;
    if (!params.isFullField) {
      const s = params.startOffset ?? -1;
      const e = params.endOffset ?? -1;
      const sel = params.selectedText ?? '';
      const check = validateFieldSelectionSlice({
        fullText,
        startOffset: s,
        endOffset: e,
        selectedText: sel,
      });
      if (!check.ok) {
        throw new CollectionStoreError('INVALID_SELECTION', check.reason, 400);
      }
      startOffset = s;
      endOffset = e;
    }

    const contentHash = computeContentSha256(fullText);
    const dedupKey = `copy:${live.id}:${params.sourceField}:${contentHash}:${startOffset}:${endOffset}`;
    const existing = this.db
      .prepare(
        `SELECT id FROM library_collection_items
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0 AND dedup_key = ?`,
      )
      .get(params.accountScope, targetDirId, dedupKey);

    if (existing) {
      const item = this.getItemSummaryById(params.accountScope, asStr(existing.id));
      if (!item) throw new CollectionStoreError('ITEM_NOT_FOUND', '未找到收藏记录', 404);
      return { item, alreadyExisted: true };
    }

    const itemId = buildCollectionCopyItemId(params.accountScope, targetDirId, dedupKey);
    const excerptText = buildCollectionListExcerpt(
      fullText,
      startOffset,
      endOffset,
      params.isFullField,
      360,
    );
    const ctx = params.isFullField
      ? { before: '', after: '' }
      : extractSafeContextAround(fullText, startOffset, endOffset, 120);
    const now = Date.now();
    const collectedAtMs = Math.max(1, Math.trunc(params.collectedAtMs ?? now));

    // Atomic savepoint (works both standalone and nested inside an outer transaction).
    const sp = 'sp_save_copy_clip';
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const { snapshotId } = this.upsertSnapshotText(params.accountScope, fullText);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO library_collection_items (
             id, account_scope, directory_id, directory_name_snapshot, directory_archived,
             item_type, origin_kind, source_record_id, page_id, page_name, sub_binding_signature,
             platform, exact_post_id, post_url, published_at_text, published_at_epoch_ms,
             historical_row_number, source_field, is_full_field, snapshot_id, content_hash,
             start_offset, end_offset, excerpt_text, context_before, context_after,
             post_snapshot_json, visual_identity, visual_storage_kind, visual_source_url,
             asset_id, legacy_status, legacy_label, note, dedup_key, collected_at_ms, updated_at_ms
           ) VALUES (
             ?, ?, ?, ?, 0,
             'copy', 'current', ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             '', '', 'source_ref', ?,
             NULL, 'active', '', ?, ?, ?, ?
           )`,
        )
        .run(
          itemId,
          params.accountScope,
          targetDirId,
          dirName,
          live.id,
          live.pageId,
          live.pageName,
          live.subBindingSignature,
          live.platform,
          live.postId,
          live.postUrl,
          live.publishedAtText,
          live.publishedAtEpochMs,
          live.sheetRowNumber,
          params.sourceField,
          params.isFullField ? 1 : 0,
          snapshotId,
          contentHash,
          startOffset,
          endOffset,
          excerptText,
          ctx.before,
          ctx.after,
          live.imageUrl,
          params.note ?? '',
          dedupKey,
          collectedAtMs,
          now,
        );
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore
      }
      throw err;
    }

    const saved = this.getItemSummaryById(params.accountScope, itemId);
    if (!saved) throw new CollectionStoreError('SAVE_FAILED', '保存文案收藏失败', 500);
    return { item: saved, alreadyExisted: false };
  }

  resolveUpgradeVisualTarget(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly upgradeItemId: string;
    readonly sourceRecordId: string;
    readonly expectedVisualIdentity?: string;
    readonly expectedCollectedAtMs?: number;
  }): {
    readonly directoryId: string;
    readonly targetUrl: string;
    readonly visualIdentity: string;
    readonly subBindingSignature: string;
    readonly collectedAtMs: number;
  } {
    const isAllDir = params.directoryId.trim() === 'all';
    if (!isAllDir) {
      this.assertDirectoryOwned(params.accountScope, params.directoryId);
    }
    const row = this.db
      .prepare(
        `SELECT id, directory_id, directory_archived, item_type, source_record_id,
                sub_binding_signature, visual_identity, visual_source_url, collected_at_ms
         FROM library_collection_items
         WHERE account_scope = ? AND id = ?`,
      )
      .get(params.accountScope, params.upgradeItemId);
    if (!row) {
      throw new CollectionStoreError(
        'COLLECTION_ITEM_DELETED',
        '该条画面收藏已被取消或不存在，已停止另存副本并请刷新列表',
        404,
      );
    }
    const targetDirId = isAllDir ? asStr(row.directory_id) : params.directoryId;
    if (isAllDir) {
      this.assertDirectoryOwned(params.accountScope, targetDirId);
    }
    if (asInt(row.directory_archived, 0) !== 0 || asStr(row.directory_id) !== targetDirId) {
      throw new CollectionStoreError(
        'COLLECTION_ITEM_ARCHIVED',
        '该条画面收藏所在目录已归档或不属于当前目录，已停止另存副本',
        409,
      );
    }
    if (
      asStr(row.item_type) !== 'visual' ||
      asStr(row.source_record_id) !== params.sourceRecordId
    ) {
      throw new CollectionStoreError(
        'VISUAL_TARGET_MISMATCH',
        '目标收藏项与原贴记录不匹配，已停止另存副本',
        409,
      );
    }
    const savedVisualIdentity = asStr(row.visual_identity);
    if (params.expectedVisualIdentity && savedVisualIdentity !== params.expectedVisualIdentity) {
      throw new CollectionStoreError(
        'VISUAL_VERSION_CHANGED',
        '目标收藏的画面身份已变更，旧确认已失效，请刷新详情后重新勾选确认',
        409,
      );
    }
    const savedCollectedAtMs = asInt(row.collected_at_ms, 0);
    if (
      params.expectedCollectedAtMs !== undefined &&
      savedCollectedAtMs !== params.expectedCollectedAtMs
    ) {
      throw new CollectionStoreError(
        'COLLECTION_ITEM_REPLACED',
        '原收藏记录已被取消或重建，旧确认已失效，请刷新详情后重新确认',
        409,
      );
    }
    const savedUrl = asStr(row.visual_source_url).trim();
    if (!savedUrl) {
      throw new CollectionStoreError('NO_VISUAL_COVER', '原收藏未记录有效封面地址', 400);
    }
    const savedBinding = asStr(row.sub_binding_signature);
    const live = this.getLivePost(params.accountScope, params.sourceRecordId);
    if (
      !live ||
      live.directoryId !== targetDirId ||
      !isReliablyIdentifiablePost(live) ||
      (savedBinding && live.subBindingSignature !== savedBinding)
    ) {
      throw new CollectionStoreError(
        'VISUAL_VERSION_CHANGED',
        '原贴已不存在、身份不再唯一或子表已改绑，已停止另存副本',
        409,
      );
    }
    if (live.imageUrl.trim() !== savedUrl) {
      throw new CollectionStoreError(
        'VISUAL_VERSION_CHANGED',
        '原贴封面已更换为新图，不能沿用对旧图的授权确认，请刷新核对后再决定是否收藏新图',
        409,
      );
    }
    return {
      directoryId: targetDirId,
      targetUrl: savedUrl,
      visualIdentity: savedVisualIdentity,
      subBindingSignature: live.subBindingSignature,
      collectedAtMs: savedCollectedAtMs,
    };
  }

  async saveVisualItem(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly sourceRecordId: string;
    readonly upgradeItemId?: string;
    readonly expectedVisualUrl?: string;
    readonly expectedVisualIdentity?: string;
    readonly expectedCollectedAtMs?: number;
    readonly saveLocalCopy?: boolean;
    readonly rightsConfirmed?: boolean;
    readonly localCachedBytes?: Uint8Array | null;
    readonly note?: string;
    readonly collectedAtMs?: number;
  }): Promise<{
    readonly item: CollectionItemSummaryRecord;
    readonly alreadyExisted: boolean;
    readonly localCopySaved: boolean;
    readonly localCopyError: string | null;
  }> {
    const isAllDir = params.directoryId.trim() === 'all';
    const isUpgrade = Boolean(params.upgradeItemId);
    let upgradeTarget: {
      readonly directoryId: string;
      readonly targetUrl: string;
      readonly visualIdentity: string;
      readonly subBindingSignature: string;
      readonly collectedAtMs: number;
    } | null = null;
    if (params.upgradeItemId) {
      upgradeTarget = this.resolveUpgradeVisualTarget({
        accountScope: params.accountScope,
        directoryId: params.directoryId,
        upgradeItemId: params.upgradeItemId,
        sourceRecordId: params.sourceRecordId,
        ...(params.expectedVisualIdentity !== undefined
          ? { expectedVisualIdentity: params.expectedVisualIdentity }
          : {}),
        ...(params.expectedCollectedAtMs !== undefined
          ? { expectedCollectedAtMs: params.expectedCollectedAtMs }
          : {}),
      });
    }
    const live = this.getLivePost(params.accountScope, params.sourceRecordId);
    const targetDirId = isAllDir
      ? (upgradeTarget?.directoryId ?? live?.directoryId ?? params.directoryId)
      : params.directoryId;
    const dirName = this.assertDirectoryOwned(params.accountScope, targetDirId);
    if (!live || live.directoryId !== targetDirId) {
      throw new CollectionStoreError(
        'SOURCE_POST_NOT_FOUND',
        '原贴已不存在或不属于当前目录，请重新核对',
        404,
      );
    }
    if (!isReliablyIdentifiablePost(live)) {
      throw new CollectionStoreError(
        'SOURCE_UNRELIABLE_IDENTITY',
        '该行缺少唯一可靠的贴文 ID（无 ID 或重复 ID），无法可靠锚定画面出处',
        409,
      );
    }
    const visualUrl = upgradeTarget ? upgradeTarget.targetUrl : live.imageUrl.trim();
    if (!visualUrl) {
      throw new CollectionStoreError('NO_VISUAL_COVER', '该贴文无可用封面图，无法收藏画面', 400);
    }
    if (live.imageUrl.trim() !== visualUrl) {
      throw new CollectionStoreError(
        'VISUAL_VERSION_CHANGED',
        '原贴封面刚刚发生变更，已停止保存以防图文错配，请核对最新画面后重新操作',
        409,
      );
    }
    if (params.expectedVisualUrl && params.expectedVisualUrl.trim() !== visualUrl) {
      throw new CollectionStoreError(
        'VISUAL_VERSION_CHANGED',
        '原贴封面刚刚发生变更，已停止保存以防图文错配，请核对最新画面后重新操作',
        409,
      );
    }
    if (params.saveLocalCopy && !params.rightsConfirmed) {
      throw new CollectionStoreError(
        'RIGHTS_CONFIRMATION_REQUIRED',
        '保存本机独立副本前需先明确确认有权留存该图片',
        400,
      );
    }

    const visualIdentity =
      upgradeTarget?.visualIdentity || `cover:${computeContentSha256(visualUrl).slice(0, 20)}`;
    const dedupKey = `visual:${live.id}:${visualIdentity}`;
    const itemId =
      params.upgradeItemId ??
      buildCollectionVisualItemId(params.accountScope, targetDirId, dedupKey);

    const runSaveWithOptionalAssetLock = async (): Promise<{
      readonly committedItemId: string;
      readonly alreadyExisted: boolean;
      readonly localCopyError: string | null;
    }> => {
      let newAssetId: string | null = null;
      let localCopyError: string | null = null;

      // Perform file I/O strictly OUTSIDE any SQLite write transaction.
      if (params.saveLocalCopy && params.rightsConfirmed) {
        if (!this.assetStore) {
          localCopyError = '本机副本存储未就绪（已保留来源引用）';
        } else if (!params.localCachedBytes || params.localCachedBytes.byteLength === 0) {
          localCopyError = '本机缩略图缓存中暂无该图片，未发起远端下载（已保留来源引用）';
        } else {
          const stored = await this.assetStore.storeVerifiedBytes(
            params.accountScope,
            params.localCachedBytes,
          );
          if (stored.ok) {
            newAssetId = stored.asset.id;
          } else if (stored.code === 'ASSET_INVALID_IMAGE' || stored.code === 'ASSET_TOO_LARGE') {
            throw new CollectionStoreError(stored.code, stored.error, 400);
          } else {
            // Disk atomic write failure: preserve source_ref cleanly with zero partial files
            localCopyError = stored.error;
          }
        }
      }

      const now = Date.now();
      const collectedAtMs = Math.max(1, Math.trunc(params.collectedAtMs ?? now));
      let committedItemId = itemId;
      let alreadyExisted = false;

      // Short final commit savepoint: re-verify directory existence, live post binding, cover URL & upgrade target!
      const sp = 'sp_save_visual_item';
      this.db.exec(`SAVEPOINT ${sp}`);
      let txCommitted = false;
      try {
        const dirStillOwned = this.db
          .prepare('SELECT id FROM library_directories WHERE account_scope = ? AND id = ?')
          .get(params.accountScope, targetDirId);
        if (!dirStillOwned) {
          throw new CollectionStoreError(
            'DIRECTORY_REMOVED_DURING_SAVE',
            '保存期间目录已移除，已取消写入并清理临时副本',
            409,
          );
        }
        const liveNow = this.getLivePost(params.accountScope, params.sourceRecordId);
        if (
          !liveNow ||
          liveNow.directoryId !== targetDirId ||
          liveNow.subBindingSignature !== live.subBindingSignature ||
          liveNow.imageUrl.trim() !== visualUrl
        ) {
          throw new CollectionStoreError(
            'VISUAL_VERSION_CHANGED',
            '保存期间原贴或其封面已发生变化，已停止写入以防图文错配',
            409,
          );
        }

        if (isUpgrade && params.upgradeItemId && upgradeTarget) {
          const existingTarget = this.db
            .prepare(
              `SELECT id, directory_id, directory_archived, item_type, source_record_id,
                      visual_identity, visual_source_url, collected_at_ms
               FROM library_collection_items
               WHERE account_scope = ? AND id = ?`,
            )
            .get(params.accountScope, params.upgradeItemId);
          if (!existingTarget) {
            throw new CollectionStoreError(
              'COLLECTION_ITEM_DELETED',
              '保存期间该条画面收藏已被取消，已停止另存副本并清理临时文件',
              404,
            );
          }
          if (
            asInt(existingTarget.directory_archived, 0) !== 0 ||
            asStr(existingTarget.directory_id) !== targetDirId
          ) {
            throw new CollectionStoreError(
              'COLLECTION_ITEM_ARCHIVED',
              '保存期间该条收藏所在目录已归档，已停止另存副本',
              409,
            );
          }
          if (
            asStr(existingTarget.item_type) !== 'visual' ||
            asStr(existingTarget.source_record_id) !== params.sourceRecordId ||
            asStr(existingTarget.visual_source_url).trim() !== visualUrl ||
            asStr(existingTarget.visual_identity) !== visualIdentity
          ) {
            throw new CollectionStoreError(
              'VISUAL_VERSION_CHANGED',
              '保存期间目标画面收藏已变更，已停止写入以防图文错配',
              409,
            );
          }
          if (asInt(existingTarget.collected_at_ms, 0) !== upgradeTarget.collectedAtMs) {
            throw new CollectionStoreError(
              'COLLECTION_ITEM_REPLACED',
              '保存期间原收藏已被取消并重建，已停止覆盖写入',
              409,
            );
          }
          alreadyExisted = true;
          committedItemId = params.upgradeItemId;
          if (newAssetId) {
            const upd = this.db
              .prepare(
                `UPDATE library_collection_items
                 SET visual_storage_kind = 'local_copy', asset_id = ?, updated_at_ms = ?
                 WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0
                   AND id = ? AND item_type = 'visual' AND source_record_id = ?
                   AND visual_source_url = ? AND collected_at_ms = ?`,
              )
              .run(
                newAssetId,
                now,
                params.accountScope,
                targetDirId,
                committedItemId,
                params.sourceRecordId,
                visualUrl,
                upgradeTarget.collectedAtMs,
              );
            if ((upd.changes ?? 0) !== 1) {
              throw new CollectionStoreError(
                'COLLECTION_ITEM_CONFLICT',
                '目标收藏状态刚刚变化，未能升级本机副本，请刷新后重试',
                409,
              );
            }
          }
        } else {
          const existing = this.db
            .prepare(
              `SELECT id, visual_storage_kind, asset_id FROM library_collection_items
               WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0 AND dedup_key = ?`,
            )
            .get(params.accountScope, targetDirId, dedupKey);

          if (existing) {
            alreadyExisted = true;
            committedItemId = asStr(existing.id);
            if (newAssetId) {
              this.db
                .prepare(
                  `UPDATE library_collection_items
                   SET visual_storage_kind = 'local_copy', asset_id = ?, updated_at_ms = ?
                   WHERE account_scope = ? AND directory_id = ? AND id = ?`,
                )
                .run(newAssetId, now, params.accountScope, targetDirId, committedItemId);
            }
          } else {
            const storageKind: CollectionVisualStorageKind = newAssetId
              ? 'local_copy'
              : 'source_ref';
            const summaryRaw =
              normalizeCopyFieldText(liveNow.contentTextZh) ||
              normalizeCopyFieldText(liveNow.contentText);
            const excerptText = buildCollectionListExcerpt(
              summaryRaw,
              0,
              summaryRaw.length,
              true,
              120,
            );

            this.db
              .prepare(
                `INSERT OR IGNORE INTO library_collection_items (
                   id, account_scope, directory_id, directory_name_snapshot, directory_archived,
                   item_type, origin_kind, source_record_id, page_id, page_name, sub_binding_signature,
                   platform, exact_post_id, post_url, published_at_text, published_at_epoch_ms,
                   historical_row_number, source_field, is_full_field, snapshot_id, content_hash,
                   start_offset, end_offset, excerpt_text, context_before, context_after,
                   post_snapshot_json, visual_identity, visual_storage_kind, visual_source_url,
                   asset_id, legacy_status, legacy_label, note, dedup_key, collected_at_ms, updated_at_ms
                 ) VALUES (
                   ?, ?, ?, ?, 0,
                   'visual', 'current', ?, ?, ?, ?,
                   ?, ?, ?, ?, ?,
                   ?, '', 0, NULL, '',
                   0, 0, ?, '', '',
                   '', ?, ?, ?,
                   ?, 'active', '', ?, ?, ?, ?
                 )`,
              )
              .run(
                itemId,
                params.accountScope,
                targetDirId,
                dirName,
                liveNow.id,
                liveNow.pageId,
                liveNow.pageName,
                liveNow.subBindingSignature,
                liveNow.platform,
                liveNow.postId,
                liveNow.postUrl,
                liveNow.publishedAtText,
                liveNow.publishedAtEpochMs,
                liveNow.sheetRowNumber,
                excerptText,
                visualIdentity,
                storageKind,
                visualUrl,
                newAssetId,
                params.note ?? '',
                dedupKey,
                collectedAtMs,
                now,
              );
          }
        }

        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        txCommitted = true;
      } catch (err) {
        if (!txCommitted) {
          try {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
          } catch {
            // ignore
          }
        }
        if (this.assetStore && newAssetId) {
          await this.assetStore.gcAssetIfUnused(params.accountScope, newAssetId).catch(() => {});
        }
        throw err;
      }

      return { committedItemId, alreadyExisted, localCopyError };
    };

    const lockAssetId =
      params.saveLocalCopy &&
      params.rightsConfirmed &&
      this.assetStore &&
      params.localCachedBytes &&
      params.localCachedBytes.byteLength > 0
        ? this.assetStore.computeAssetIdForBytes(params.accountScope, params.localCachedBytes)
        : null;

    const outcome =
      this.assetStore && lockAssetId
        ? await this.assetStore.withAssetLock(
            params.accountScope,
            lockAssetId,
            runSaveWithOptionalAssetLock,
          )
        : await runSaveWithOptionalAssetLock();

    const saved = this.getItemSummaryById(params.accountScope, outcome.committedItemId);
    if (!saved) throw new CollectionStoreError('SAVE_FAILED', '保存画面收藏失败', 500);
    // Derive localCopySaved strictly from the actual persisted DB row!
    const actualLocalCopySaved = saved.visualStorageKind === 'local_copy' && Boolean(saved.assetId);
    return {
      item: saved,
      alreadyExisted: outcome.alreadyExisted,
      localCopySaved: actualLocalCopySaved,
      localCopyError: outcome.localCopyError,
    };
  }

  updateItemNote(accountScope: string, itemId: string, note: string): CollectionItemSummaryRecord {
    const existing = this.db
      .prepare(
        `SELECT id, item_type, source_record_id, directory_archived
         FROM library_collection_items WHERE account_scope = ? AND id = ?`,
      )
      .get(accountScope, itemId);
    if (!existing) {
      throw new CollectionStoreError('ITEM_NOT_FOUND', '收藏项不存在或无权访问', 404);
    }
    const trimmedNote = note.slice(0, 2000);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE library_collection_items SET note = ?, updated_at_ms = ?
           WHERE account_scope = ? AND id = ?`,
        )
        .run(trimmedNote, now, accountScope, itemId);
      if (asStr(existing.item_type) === 'post' && asInt(existing.directory_archived, 0) === 0) {
        this.db
          .prepare(
            `UPDATE library_bookmarks SET note = ?
             WHERE account_scope = ? AND post_row_id = ?`,
          )
          .run(trimmedNote, accountScope, asStr(existing.source_record_id));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const updated = this.getItemSummaryById(accountScope, itemId);
    if (!updated) throw new CollectionStoreError('ITEM_NOT_FOUND', '未找到收藏项', 404);
    return updated;
  }

  async deleteItem(
    accountScope: string,
    itemId: string,
  ): Promise<{
    readonly deleted: boolean;
    readonly itemType: CollectionItemType | null;
    readonly sourceRecordId: string | null;
    readonly assetGcRemoved: boolean;
  }> {
    const readRow = () =>
      this.db
        .prepare(
          `SELECT id, directory_id, item_type, source_record_id, directory_archived, asset_id, snapshot_id
           FROM library_collection_items WHERE account_scope = ? AND id = ?`,
        )
        .get(accountScope, itemId);

    const runDeleteLocked = async (
      lockedAssetId: string | null,
    ): Promise<{
      readonly deleted: boolean;
      readonly itemType: CollectionItemType | null;
      readonly sourceRecordId: string | null;
      readonly assetGcRemoved: boolean;
      readonly retryWithAssetId?: string;
    }> => {
      const existing = readRow();
      if (!existing) {
        return { deleted: false, itemType: null, sourceRecordId: null, assetGcRemoved: false };
      }
      const liveAssetId = asNullableStr(existing.asset_id);
      if (this.assetStore && liveAssetId && liveAssetId !== lockedAssetId) {
        return {
          deleted: false,
          itemType: null,
          sourceRecordId: null,
          assetGcRemoved: false,
          retryWithAssetId: liveAssetId,
        };
      }

      const itemDirId = asStr(existing.directory_id);
      const itemType = asStr(existing.item_type) as CollectionItemType;
      const sourceRecordId = asStr(existing.source_record_id);
      const snapshotId = asNullableStr(existing.snapshot_id);

      const sp = 'sp_delete_collection_item';
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        this.db
          .prepare(
            'DELETE FROM library_collection_folder_items WHERE account_scope = ? AND item_id = ?',
          )
          .run(accountScope, itemId);
        this.db
          .prepare('DELETE FROM library_collection_items WHERE account_scope = ? AND id = ?')
          .run(accountScope, itemId);
        if (itemType === 'post' && asInt(existing.directory_archived, 0) === 0) {
          this.db
            .prepare(
              `DELETE FROM library_bookmarks
               WHERE account_scope = ? AND directory_id = ? AND post_row_id = ?`,
            )
            .run(accountScope, itemDirId, sourceRecordId);
        }
        // Case 04 / C12: garbage-collect snapshot ONLY when zero collection items (active or archived, any dir) reference it.
        if (snapshotId) {
          this.db
            .prepare(
              `DELETE FROM library_collection_snapshots
               WHERE account_scope = ? AND id = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM library_collection_items
                   WHERE account_scope = ? AND snapshot_id = ?
                 )`,
            )
            .run(accountScope, snapshotId, accountScope, snapshotId);
        }
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore
        }
        throw err;
      }

      const assetGcRemoved =
        this.assetStore && liveAssetId
          ? await this.assetStore.gcAssetIfUnused(accountScope, liveAssetId)
          : false;

      return { deleted: true, itemType, sourceRecordId, assetGcRemoved };
    };

    const initial = readRow();
    if (!initial) {
      return { deleted: false, itemType: null, sourceRecordId: null, assetGcRemoved: false };
    }
    let targetAssetId = asNullableStr(initial.asset_id);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res =
        this.assetStore && targetAssetId
          ? await this.assetStore.withAssetLock(accountScope, targetAssetId, () =>
              runDeleteLocked(targetAssetId),
            )
          : await runDeleteLocked(null);
      if (res.retryWithAssetId) {
        targetAssetId = res.retryWithAssetId;
        continue;
      }
      return {
        deleted: res.deleted,
        itemType: res.itemType,
        sourceRecordId: res.sourceRecordId,
        assetGcRemoved: res.assetGcRemoved,
      };
    }
    return { deleted: false, itemType: null, sourceRecordId: null, assetGcRemoved: false };
  }

  createFolder(accountScope: string, directoryId: string, rawName: string): CollectionFolderRecord {
    const isAllDir = directoryId.trim() === 'all';
    const targetDirId = isAllDir ? 'all' : directoryId;
    const dirName = isAllDir ? '跨库画板' : this.assertDirectoryOwned(accountScope, targetDirId);
    const norm = normalizeCollectionFolderName(rawName);
    if (norm.error) {
      throw new CollectionStoreError('INVALID_FOLDER_NAME', norm.error, 400);
    }
    const dup = this.db
      .prepare(
        `SELECT id FROM library_collection_folders
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0 AND normalized_name = ?`,
      )
      .get(accountScope, targetDirId, norm.normalized);
    if (dup) {
      throw new CollectionStoreError(
        'FOLDER_NAME_EXISTS',
        `已存在同名收藏夹「${norm.display}」`,
        409,
      );
    }
    const id = `cfolder_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library_collection_folders (
           id, account_scope, directory_id, directory_archived, name, normalized_name, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(id, accountScope, targetDirId, norm.display, norm.normalized, now, now);
    return {
      id,
      directoryId: targetDirId,
      directoryArchived: false,
      name: norm.display,
      itemCount: 0,
      createdAtMs: now,
      updatedAtMs: now,
      coverImages: [],
      ...(dirName ? { directoryName: dirName } : {}),
    };
  }

  renameFolder(
    accountScope: string,
    directoryId: string,
    folderId: string,
    rawName: string,
  ): CollectionFolderRecord {
    const isAllDir = directoryId.trim() === 'all';
    const existing = isAllDir
      ? this.db
          .prepare(
            `SELECT * FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_archived = 0`,
          )
          .get(folderId, accountScope)
      : this.db
          .prepare(
            `SELECT * FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_id = ? AND directory_archived = 0`,
          )
          .get(folderId, accountScope, directoryId);
    if (!existing) {
      throw new CollectionStoreError('FOLDER_NOT_FOUND', '收藏夹不存在或无权修改', 404);
    }
    const effectiveDirId = asStr(existing.directory_id);
    const norm = normalizeCollectionFolderName(rawName);
    if (norm.error) {
      throw new CollectionStoreError('INVALID_FOLDER_NAME', norm.error, 400);
    }
    const conflict = this.db
      .prepare(
        `SELECT id FROM library_collection_folders
         WHERE account_scope = ? AND directory_id = ? AND directory_archived = 0
           AND normalized_name = ? AND id != ?`,
      )
      .get(accountScope, effectiveDirId, norm.normalized, folderId);
    if (conflict) {
      throw new CollectionStoreError(
        'FOLDER_NAME_EXISTS',
        `已存在同名收藏夹「${norm.display}」`,
        409,
      );
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE library_collection_folders SET name = ?, normalized_name = ?, updated_at_ms = ?
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .run(norm.display, norm.normalized, now, folderId, accountScope, effectiveDirId);
    return {
      id: folderId,
      directoryId: effectiveDirId,
      directoryArchived: false,
      name: norm.display,
      itemCount: 0,
      createdAtMs: asInt(existing.created_at_ms, now),
      updatedAtMs: now,
    };
  }

  /**
   * Deleting a folder ONLY removes folder metadata & membership links — ALL collection items stay intact!
   */
  deleteFolder(accountScope: string, directoryId: string, folderId: string): boolean {
    const isAllDir = directoryId.trim() === 'all';
    const existing = isAllDir
      ? this.db
          .prepare(
            `SELECT id, directory_id FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_archived = 0`,
          )
          .get(folderId, accountScope)
      : this.db
          .prepare(
            `SELECT id, directory_id FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_id = ?`,
          )
          .get(folderId, accountScope, directoryId);
    if (!existing) return false;
    const effectiveDirId = asStr(existing.directory_id);
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'DELETE FROM library_collection_folder_items WHERE account_scope = ? AND folder_id = ?',
        )
        .run(accountScope, folderId);
      const res = this.db
        .prepare(
          `DELETE FROM library_collection_folders WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .run(folderId, accountScope, effectiveDirId);
      this.db.exec('COMMIT');
      return Number(res.changes ?? 0) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Explicit target-state folder membership (idempotent against double-clicks & dual windows).
   * Never mutates item's original `collected_at_ms`.
   */
  setFolderMembership(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly folderId: string;
    readonly itemId: string;
    readonly member: boolean;
    readonly addedAtMs?: number;
  }): { readonly item: CollectionItemSummaryRecord; readonly member: boolean } {
    const isAllDir = params.directoryId.trim() === 'all';
    const folder = isAllDir
      ? this.db
          .prepare(
            `SELECT id, directory_id, directory_archived FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_archived = 0`,
          )
          .get(params.folderId, params.accountScope)
      : this.db
          .prepare(
            `SELECT id, directory_id, directory_archived FROM library_collection_folders
             WHERE id = ? AND account_scope = ? AND directory_id = ? AND directory_archived = 0`,
          )
          .get(params.folderId, params.accountScope, params.directoryId);
    if (!folder) {
      throw new CollectionStoreError('FOLDER_NOT_FOUND', '目标收藏夹不存在或不属于当前目录', 404);
    }
    const itemRow = isAllDir
      ? this.db
          .prepare(
            `SELECT id, directory_id, directory_archived FROM library_collection_items
             WHERE id = ? AND account_scope = ? AND directory_archived = 0`,
          )
          .get(params.itemId, params.accountScope)
      : this.db
          .prepare(
            `SELECT id, directory_id, directory_archived FROM library_collection_items
             WHERE id = ? AND account_scope = ? AND directory_id = ? AND directory_archived = 0`,
          )
          .get(params.itemId, params.accountScope, params.directoryId);
    if (!itemRow) {
      throw new CollectionStoreError('ITEM_NOT_FOUND', '收藏项不存在或不属于当前目录', 404);
    }

    if (params.member) {
      const addedAtMs = Math.max(1, Math.trunc(params.addedAtMs ?? Date.now()));
      this.db
        .prepare(
          `INSERT OR IGNORE INTO library_collection_folder_items (
             account_scope, folder_id, item_id, added_at_ms
           ) VALUES (?, ?, ?, ?)`,
        )
        .run(params.accountScope, params.folderId, params.itemId, addedAtMs);
    } else {
      this.db
        .prepare(
          `DELETE FROM library_collection_folder_items
           WHERE account_scope = ? AND folder_id = ? AND item_id = ?`,
        )
        .run(params.accountScope, params.folderId, params.itemId);
    }
    const item = this.getItemSummaryById(params.accountScope, params.itemId);
    if (!item) throw new CollectionStoreError('ITEM_NOT_FOUND', '未找到收藏项', 404);
    return { item, member: params.member };
  }

  getItemSummaryById(accountScope: string, itemId: string): CollectionItemSummaryRecord | null {
    return getCollectionItemSummaryById(this.db, accountScope, itemId, this.assetStore);
  }

  getItemDetail(
    accountScope: string,
    itemId: string,
    currentLiveThumbAvailableInCache = false,
  ): CollectionItemDetailRecord | null {
    return getCollectionItemDetail(
      this.db,
      accountScope,
      itemId,
      this.assetStore,
      currentLiveThumbAvailableInCache,
    );
  }

  listArchivedDirectories(accountScope: string): CollectionArchivedDirectorySummary[] {
    return listArchivedCollectionDirectories(this.db, accountScope);
  }

  getSummary(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly directoryArchived?: boolean;
    readonly activeItemType?: CollectionItemType | 'all';
  }): CollectionSummaryPayload {
    return getCollectionSummary(this.db, params);
  }

  queryItems(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly directoryArchived?: boolean;
    readonly itemType: CollectionItemType | 'all';
    readonly folderId?: string;
    readonly search?: string;
    readonly dateFromYmd?: string;
    readonly dateToYmd?: string;
    readonly sort?: CollectionSortKind;
    readonly offset?: number;
    readonly limit?: number;
    readonly nowMs?: number;
  }): CollectionItemsQueryPayload {
    return queryCollectionItems(this.db, params, this.assetStore);
  }

  resolveDirectoryIdForSourcePost(accountScope: string, sourceRecordId: string): string | null {
    const bm = this.db
      .prepare(
        `SELECT directory_id FROM library_bookmarks
         WHERE account_scope = ? AND post_row_id = ? LIMIT 1`,
      )
      .get(accountScope, sourceRecordId);
    if (bm && asStr(bm.directory_id)) return asStr(bm.directory_id);
    const ci = this.db
      .prepare(
        `SELECT directory_id FROM library_collection_items
         WHERE account_scope = ? AND source_record_id = ? AND directory_archived = 0 LIMIT 1`,
      )
      .get(accountScope, sourceRecordId);
    return ci && asStr(ci.directory_id) ? asStr(ci.directory_id) : null;
  }

  /**
   * Returns ONLY the exact visual URL recorded when this collection item was saved.
   * NEVER substitutes a newer live post cover URL (prevents A->B silent image drift!).
   */
  resolveVisualUrlForItem(accountScope: string, itemId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT visual_source_url FROM library_collection_items
         WHERE account_scope = ? AND id = ?`,
      )
      .get(accountScope, itemId);
    if (!row) return null;
    const saved = asStr(row.visual_source_url).trim();
    return /^https?:\/\//i.test(saved) ? saved : null;
  }
}
