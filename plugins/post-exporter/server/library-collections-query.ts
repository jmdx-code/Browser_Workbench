import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  buildCollectionSearchSnippet,
  copyFieldLabel,
  normalizeCopyFieldText,
  type CollectionArchivedDirectorySummary,
  type CollectionCopyFieldKey,
  type CollectionFolderRecord,
  type CollectionItemDetailRecord,
  type CollectionItemSummaryRecord,
  type CollectionItemType,
  type CollectionItemsQueryPayload,
  type CollectionOriginKind,
  type CollectionSortKind,
  type CollectionSourceStatus,
  type CollectionSummaryPayload,
} from '../shared/library-collections-shared.js';
import {
  findLiteralMatchRanges,
  resolveLocalCalendarDateRangeMs,
} from '../shared/library-reading-shared.js';
import type { CollectionAssetStore } from './library-collections-assets.js';
import { computeContentSha256 } from './library-collections-schema.js';
import {
  asInt,
  asNullableInt,
  asNullableStr,
  asStr,
  isReliablyIdentifiablePost,
} from './library-store-schema.js';
import type { LibraryIdentityKind, LibraryMatchStatus } from './library-types.js';

export interface LivePostLookupRow {
  readonly id: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly pageName: string;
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
  readonly identityKind: LibraryIdentityKind;
  readonly matchStatus: LibraryMatchStatus;
  readonly isDuplicateRow: boolean;
}

const SEARCH_BATCH_SIZE = 60;

export function extractFieldTextFromLivePost(
  post: LivePostLookupRow,
  field: CollectionCopyFieldKey,
): string {
  switch (field) {
    case 'content_zh':
      return normalizeCopyFieldText(post.contentTextZh);
    case 'content_orig':
      return normalizeCopyFieldText(post.contentText);
    case 'audio_orig':
      return normalizeCopyFieldText(post.audioText);
    case 'audio_zh':
      return normalizeCopyFieldText(post.audioTextZh);
    case 'ocr_orig':
      return normalizeCopyFieldText(post.ocrText);
    case 'ocr_zh':
      return normalizeCopyFieldText(post.ocrTextZh);
  }
}

export function mapLivePostRow(row: Record<string, unknown>): LivePostLookupRow {
  return {
    id: asStr(row.id),
    directoryId: asStr(row.directory_id),
    pageId: asStr(row.page_id),
    pageName: asStr(row.page_name) || asStr(row.page_name_zh),
    subBindingSignature: asStr(row.sub_binding_signature),
    platform: asStr(row.platform),
    postId: asStr(row.post_id),
    postUrl: asStr(row.post_url),
    publishedAtText: asStr(row.published_at_text),
    publishedAtEpochMs: asNullableInt(row.published_at_epoch_ms),
    sheetRowNumber: asInt(row.sheet_row_number, 2),
    imageUrl: asStr(row.image_url),
    contentText: asStr(row.content_text),
    contentTextZh: asStr(row.content_text_zh),
    audioText: asStr(row.audio_text),
    audioTextZh: asStr(row.audio_text_zh),
    ocrText: asStr(row.ocr_text),
    ocrTextZh: asStr(row.ocr_text_zh),
    identityKind: asStr(row.identity_kind, 'row_only') as LibraryIdentityKind,
    matchStatus: asStr(row.match_status, 'unreliable_no_id') as LibraryMatchStatus,
    isDuplicateRow: asInt(row.is_duplicate_row, 0) === 1,
  };
}

export function loadLivePostBatch(
  db: PluginSqliteDatabase,
  accountScope: string,
  sourceIds: readonly string[],
): Map<string, LivePostLookupRow> {
  const out = new Map<string, LivePostLookupRow>();
  const unique = [...new Set(sourceIds.filter(Boolean))];
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += SEARCH_BATCH_SIZE) {
    const chunk = unique.slice(i, i + SEARCH_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT p.*, pg.page_name AS page_name, pg.page_name_zh AS page_name_zh
         FROM library_posts p
         LEFT JOIN library_pages pg ON pg.id = p.page_id AND pg.account_scope = p.account_scope
         WHERE p.account_scope = ? AND p.id IN (${placeholders})`,
      )
      .all(accountScope, ...chunk);
    for (const r of rows) {
      const mapped = mapLivePostRow(r);
      out.set(mapped.id, mapped);
    }
  }
  return out;
}

function loadPageBindingBatch(
  db: PluginSqliteDatabase,
  accountScope: string,
  pageIds: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(pageIds.filter(Boolean))];
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += SEARCH_BATCH_SIZE) {
    const chunk = unique.slice(i, i + SEARCH_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, sub_binding_signature FROM library_pages
         WHERE account_scope = ? AND id IN (${placeholders})`,
      )
      .all(accountScope, ...chunk);
    for (const r of rows) {
      out.set(asStr(r.id), asStr(r.sub_binding_signature));
    }
  }
  return out;
}

function loadAmbiguousPostKeysBatch(
  db: PluginSqliteDatabase,
  accountScope: string,
  pageIds: readonly string[],
): Set<string> {
  const out = new Set<string>();
  const unique = [...new Set(pageIds.filter(Boolean))];
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += SEARCH_BATCH_SIZE) {
    const chunk = unique.slice(i, i + SEARCH_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT DISTINCT page_id, post_id FROM library_posts
         WHERE account_scope = ? AND page_id IN (${placeholders})
           AND match_status = 'ambiguous_duplicate' AND length(post_id) > 0`,
      )
      .all(accountScope, ...chunk);
    for (const r of rows) {
      out.add(`${asStr(r.page_id)}::${asStr(r.post_id)}`);
    }
  }
  return out;
}

function loadFolderMapForItems(
  db: PluginSqliteDatabase,
  accountScope: string,
  itemIds: readonly string[],
): Map<string, { readonly ids: string[]; readonly names: string[] }> {
  const out = new Map<string, { readonly ids: string[]; readonly names: string[] }>();
  const unique = [...new Set(itemIds.filter(Boolean))];
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += SEARCH_BATCH_SIZE) {
    const chunk = unique.slice(i, i + SEARCH_BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT m.item_id, f.id AS folder_id, f.name AS folder_name
         FROM library_collection_folder_items m
         JOIN library_collection_folders f
           ON f.id = m.folder_id AND f.account_scope = m.account_scope
         WHERE m.account_scope = ? AND m.item_id IN (${placeholders})
         ORDER BY f.created_at_ms ASC, f.id ASC`,
      )
      .all(accountScope, ...chunk);
    for (const r of rows) {
      const iid = asStr(r.item_id);
      let entry = out.get(iid);
      if (!entry) {
        entry = { ids: [], names: [] };
        out.set(iid, entry);
      }
      entry.ids.push(asStr(r.folder_id));
      entry.names.push(asStr(r.folder_name));
    }
  }
  return out;
}

function resolveSourceState(
  row: Record<string, unknown>,
  live: LivePostLookupRow | undefined,
  pageBindings: Map<string, string>,
  ambiguousKeys: Set<string>,
): {
  readonly sourceStatus: CollectionSourceStatus;
  readonly sourceChanged: boolean;
  readonly visualSourceChanged?: boolean;
  readonly currentFieldText: string | null;
  readonly currentFieldHash: string | null;
  readonly sourceStatusMessage: string;
  readonly canLocateInLibrary: boolean;
} {
  const archived = asInt(row.directory_archived, 0) === 1;
  const itemType = asStr(row.item_type) as CollectionItemType;
  const legacyStatus = asStr(row.legacy_status, 'active');
  const savedBinding = asStr(row.sub_binding_signature);
  const savedExactId = asStr(row.exact_post_id);
  const pageId = asStr(row.page_id);
  const sourceField = asStr(row.source_field) as CollectionCopyFieldKey | '';

  if (archived) {
    return {
      sourceStatus: 'unavailable',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage: '原目录镜像已移除，该条作为本机个人归档保留，仅可阅读、复制与删除',
      canLocateInLibrary: false,
    };
  }

  if (itemType === 'post' && legacyStatus !== 'active') {
    return {
      sourceStatus: 'needs_check',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage:
        legacyStatus === 'detached_rebind'
          ? '原专页已改绑子表，来源待核对，已禁用按旧行号跳转'
          : '原贴文已移出、改绑或出现重复 ID，来源待核对',
      canLocateInLibrary: false,
    };
  }

  if (!live) {
    const currentBinding = pageId ? pageBindings.get(pageId) : undefined;
    if (savedBinding && currentBinding !== undefined && currentBinding !== savedBinding) {
      return {
        sourceStatus: 'needs_check',
        sourceChanged: false,
        currentFieldText: null,
        currentFieldHash: null,
        sourceStatusMessage: '原专页子表已改绑，来源待核对，已禁用按旧行号跳转',
        canLocateInLibrary: false,
      };
    }
    if (pageId && savedExactId && ambiguousKeys.has(`${pageId}::${savedExactId}`)) {
      return {
        sourceStatus: 'needs_check',
        sourceChanged: false,
        currentFieldText: null,
        currentFieldHash: null,
        sourceStatusMessage: '原贴文所在子表出现重复精确 ID，来源待核对，已禁用定位防串贴',
        canLocateInLibrary: false,
      };
    }
    return {
      sourceStatus: 'unavailable',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage: '原贴文已不可用（已从本地索引移除或尚未索引），保留本机收藏快照',
      canLocateInLibrary: false,
    };
  }

  if (!isReliablyIdentifiablePost(live)) {
    return {
      sourceStatus: 'needs_check',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage: '当前库内该行缺少唯一可靠 ID（存在重复 ID 或无 ID），已禁用定位防串贴',
      canLocateInLibrary: false,
    };
  }

  if (savedBinding && live.subBindingSignature && savedBinding !== live.subBindingSignature) {
    return {
      sourceStatus: 'needs_check',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage: '原专页子表已改绑，来源待核对，已禁用错误定位',
      canLocateInLibrary: false,
    };
  }

  if (savedExactId && live.postId !== savedExactId) {
    return {
      sourceStatus: 'needs_check',
      sourceChanged: false,
      currentFieldText: null,
      currentFieldHash: null,
      sourceStatusMessage: '当前记录精确 ID 与收藏时不一致，来源待核对',
      canLocateInLibrary: false,
    };
  }

  let currentFieldText: string | null = null;
  let currentFieldHash: string | null = null;
  let sourceChanged = false;
  let visualSourceChanged = false;
  if (itemType === 'copy' && sourceField) {
    currentFieldText = extractFieldTextFromLivePost(live, sourceField);
    currentFieldHash = currentFieldText ? computeContentSha256(currentFieldText) : '';
    const savedHash = asStr(row.content_hash);
    sourceChanged = Boolean(savedHash && currentFieldHash !== savedHash);
  } else if (itemType === 'visual') {
    const savedUrl = asStr(row.visual_source_url).trim();
    const liveUrl = live.imageUrl.trim();
    visualSourceChanged = Boolean(savedUrl && liveUrl && savedUrl !== liveUrl);
    sourceChanged = visualSourceChanged;
  } else if (itemType === 'post') {
    const liveBody =
      normalizeCopyFieldText(live.contentTextZh) || normalizeCopyFieldText(live.contentText);
    currentFieldText = liveBody;
    const rawSnap = asStr(row.post_snapshot_json);
    if (rawSnap) {
      try {
        const parsed = JSON.parse(rawSnap) as Record<string, unknown>;
        const snapBody =
          normalizeCopyFieldText(asStr(parsed.contentTextZh)) ||
          normalizeCopyFieldText(asStr(parsed.contentText));
        if (snapBody && liveBody !== snapBody) {
          sourceChanged = true;
        }
      } catch {
        // ignore malformed json
      }
    }
  }

  return {
    sourceStatus: 'available',
    sourceChanged,
    visualSourceChanged,
    currentFieldText,
    currentFieldHash,
    sourceStatusMessage: visualSourceChanged
      ? '原贴当前封面已换图，已锁定展示收藏时的原图/副本'
      : sourceChanged
        ? '原贴当前文本与收藏时不同'
        : '库内原贴可定位',
    canLocateInLibrary: true,
  };
}

function mapSummaryRow(
  accountScope: string,
  row: Record<string, unknown>,
  liveMap: Map<string, LivePostLookupRow>,
  folderMap: Map<string, { readonly ids: string[]; readonly names: string[] }>,
  pageBindings: Map<string, string>,
  ambiguousKeys: Set<string>,
  assetStore?: CollectionAssetStore,
  searchMeta?: {
    readonly snippet?: string;
    readonly matchedIn?: 'excerpt' | 'note' | 'source' | 'full_snapshot' | null;
  },
): CollectionItemSummaryRecord {
  const id = asStr(row.id);
  const sourceRecordId = asStr(row.source_record_id);
  const live = liveMap.get(sourceRecordId);
  const resolved = resolveSourceState(row, live, pageBindings, ambiguousKeys);
  const folders = folderMap.get(id) ?? { ids: [], names: [] };
  const assetId = asNullableStr(row.asset_id);
  let assetAvailable = false;
  if (assetId && assetStore) {
    const rec = assetStore.getAssetRecord(accountScope, assetId);
    assetAvailable = Boolean(rec && assetStore.isAssetFilePresent(rec.relPath));
  }
  const sourceField = asStr(row.source_field) as CollectionCopyFieldKey | '';
  const isFullField = asInt(row.is_full_field, 0) === 1;
  const itemType = asStr(row.item_type) as CollectionItemType;
  const startOffset = asInt(row.start_offset, 0);
  const endOffset = asInt(row.end_offset, 0);
  const ctxBefore = asStr(row.context_before);
  const ctxAfter = asStr(row.context_after);

  return {
    id,
    directoryId: asStr(row.directory_id),
    directoryNameSnapshot: asStr(row.directory_name_snapshot),
    directoryArchived: asInt(row.directory_archived, 0) === 1,
    itemType,
    originKind: asStr(row.origin_kind, 'current') as CollectionOriginKind,
    sourceRecordId,
    pageId: asStr(row.page_id),
    pageName: asStr(row.page_name) || live?.pageName || '',
    subBindingSignature: asStr(row.sub_binding_signature),
    platform: asStr(row.platform) || live?.platform || '',
    exactPostId: asStr(row.exact_post_id) || live?.postId || '',
    postUrl: asStr(row.post_url) || live?.postUrl || '',
    publishedAtText: asStr(row.published_at_text),
    publishedAtEpochMs: asNullableInt(row.published_at_epoch_ms),
    historicalRowNumber: asNullableInt(row.historical_row_number),
    sourceField,
    sourceFieldLabel: sourceField ? copyFieldLabel(sourceField) : '',
    isFullField,
    contentHash: asStr(row.content_hash),
    startOffset,
    endOffset,
    excerptText: asStr(row.excerpt_text),
    hasContext:
      itemType === 'copy' && !isFullField && Boolean(ctxBefore || ctxAfter || startOffset > 0),
    visualStorageKind:
      asStr(row.visual_storage_kind) === 'local_copy' ? 'local_copy' : 'source_ref',
    visualIdentity: asStr(row.visual_identity),
    hasVisualSource: Boolean(asStr(row.visual_source_url)),
    visualSourceChanged: Boolean(resolved.visualSourceChanged),
    assetId,
    assetAvailable,
    legacyStatus: asStr(row.legacy_status, 'active'),
    legacyLabel: asStr(row.legacy_label),
    note: asStr(row.note),
    folderIds: folders.ids,
    folderNames: folders.names,
    collectedAtMs: asInt(row.collected_at_ms, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
    sourceStatus: resolved.sourceStatus,
    sourceChanged: resolved.sourceChanged,
    ...(searchMeta?.snippet !== undefined ? { searchSnippet: searchMeta.snippet } : {}),
    ...(searchMeta?.matchedIn !== undefined ? { searchMatchedIn: searchMeta.matchedIn } : {}),
  };
}

export function getCollectionItemSummaryById(
  db: PluginSqliteDatabase,
  accountScope: string,
  itemId: string,
  assetStore?: CollectionAssetStore,
): CollectionItemSummaryRecord | null {
  const row = db
    .prepare('SELECT * FROM library_collection_items WHERE account_scope = ? AND id = ?')
    .get(accountScope, itemId);
  if (!row) return null;
  const sourceId = asStr(row.source_record_id);
  const pageId = asStr(row.page_id);
  const liveMap = loadLivePostBatch(db, accountScope, [sourceId]);
  const folderMap = loadFolderMapForItems(db, accountScope, [itemId]);
  const pageBindings = loadPageBindingBatch(db, accountScope, [pageId]);
  const ambiguousKeys = loadAmbiguousPostKeysBatch(db, accountScope, [pageId]);
  return mapSummaryRow(
    accountScope,
    row,
    liveMap,
    folderMap,
    pageBindings,
    ambiguousKeys,
    assetStore,
  );
}

export function getCollectionItemDetail(
  db: PluginSqliteDatabase,
  accountScope: string,
  itemId: string,
  assetStore?: CollectionAssetStore,
  currentLiveThumbAvailableInCache = false,
): CollectionItemDetailRecord | null {
  const row = db
    .prepare('SELECT * FROM library_collection_items WHERE account_scope = ? AND id = ?')
    .get(accountScope, itemId);
  if (!row) return null;

  const sourceRecordId = asStr(row.source_record_id);
  const pageId = asStr(row.page_id);
  const liveMap = loadLivePostBatch(db, accountScope, [sourceRecordId]);
  const folderMap = loadFolderMapForItems(db, accountScope, [itemId]);
  const pageBindings = loadPageBindingBatch(db, accountScope, [pageId]);
  const ambiguousKeys = loadAmbiguousPostKeysBatch(db, accountScope, [pageId]);
  const summary = mapSummaryRow(
    accountScope,
    row,
    liveMap,
    folderMap,
    pageBindings,
    ambiguousKeys,
    assetStore,
  );
  const live = liveMap.get(sourceRecordId);
  const resolved = resolveSourceState(row, live, pageBindings, ambiguousKeys);

  const snapshotId = asNullableStr(row.snapshot_id);
  let snapshotFullText: string | null = null;
  if (snapshotId) {
    const snapRow = db
      .prepare(
        'SELECT full_text FROM library_collection_snapshots WHERE id = ? AND account_scope = ?',
      )
      .get(snapshotId, accountScope);
    snapshotFullText = snapRow ? asStr(snapRow.full_text) : null;
  }

  let postSnapshot: CollectionItemDetailRecord['postSnapshot'] = null;
  const rawPostSnap = asStr(row.post_snapshot_json);
  if (rawPostSnap) {
    try {
      const p = JSON.parse(rawPostSnap) as Record<string, unknown>;
      postSnapshot = {
        contentTextZh: asStr(p.contentTextZh),
        contentText: asStr(p.contentText),
        audioTextZh: asStr(p.audioTextZh),
        audioText: asStr(p.audioText),
        ocrTextZh: asStr(p.ocrTextZh),
        ocrText: asStr(p.ocrText),
      };
    } catch {
      postSnapshot = null;
    }
  }

  let canLocateExactTextInCurrent = false;
  if (
    resolved.canLocateInLibrary &&
    summary.itemType === 'copy' &&
    resolved.currentFieldText &&
    snapshotFullText
  ) {
    if (!resolved.sourceChanged) {
      canLocateExactTextInCurrent = true;
    } else {
      const targetSlice = summary.isFullField
        ? snapshotFullText
        : snapshotFullText.slice(summary.startOffset, summary.endOffset);
      const matches = findLiteralMatchRanges(resolved.currentFieldText, targetSlice, true);
      canLocateExactTextInCurrent = matches.length === 1;
    }
  }

  return {
    ...summary,
    snapshotFullText,
    contextBefore: asStr(row.context_before),
    contextAfter: asStr(row.context_after),
    postSnapshot,
    currentFieldText: resolved.currentFieldText,
    currentFieldHash: resolved.currentFieldHash,
    currentLivePostExists: Boolean(live),
    currentLiveRowNumber: live ? live.sheetRowNumber : null,
    currentLivePageName: live ? live.pageName : '',
    currentLiveHasThumb: Boolean(live?.imageUrl),
    currentLiveThumbAvailableInCache,
    sourceStatusMessage: resolved.sourceStatusMessage,
    canLocateInLibrary: resolved.canLocateInLibrary,
    canLocateExactTextInCurrent,
  };
}

export function listArchivedCollectionDirectories(
  db: PluginSqliteDatabase,
  accountScope: string,
): CollectionArchivedDirectorySummary[] {
  const rows = db
    .prepare(
      `SELECT directory_id,
              MAX(directory_name_snapshot) AS dir_name,
              SUM(CASE WHEN item_type = 'post' THEN 1 ELSE 0 END) AS post_cnt,
              SUM(CASE WHEN item_type = 'copy' THEN 1 ELSE 0 END) AS copy_cnt,
              SUM(CASE WHEN item_type = 'visual' THEN 1 ELSE 0 END) AS visual_cnt,
              COUNT(*) AS total_cnt,
              MAX(collected_at_ms) AS latest_ms
       FROM library_collection_items
       WHERE account_scope = ? AND directory_archived = 1
       GROUP BY directory_id
       ORDER BY latest_ms DESC`,
    )
    .all(accountScope);
  return rows.map((r) => ({
    directoryId: asStr(r.directory_id),
    directoryName: asStr(r.dir_name) || '已移除目录',
    postCount: asInt(r.post_cnt, 0),
    copyCount: asInt(r.copy_cnt, 0),
    visualCount: asInt(r.visual_cnt, 0),
    totalCount: asInt(r.total_cnt, 0),
    latestCollectedAtMs: asInt(r.latest_ms, 0),
  }));
}

function buildFolderCoverImageUrl(
  accountScope: string,
  row: Record<string, unknown>,
): { readonly url: string; readonly dedupKey: string } | null {
  const scopePrefix = accountScope.slice(0, 8);
  const assetId = asNullableStr(row.asset_id);
  if (assetId) {
    return {
      url: `/api/plugins/post-exporter/library/collections/asset?assetId=${encodeURIComponent(assetId)}&s=${encodeURIComponent(scopePrefix)}`,
      dedupKey: `asset:${assetId}`,
    };
  }
  const visualUrl = asStr(row.visual_source_url).trim();
  if (!/^https?:\/\//i.test(visualUrl)) return null;
  const itemType = asStr(row.item_type);
  const itemId = asStr(row.item_id);
  const sourceRecordId = asStr(row.source_record_id);
  if (itemType === 'visual' && itemId) {
    return {
      url: `/api/plugins/post-exporter/library/collections/visual-thumb?itemId=${encodeURIComponent(itemId)}&s=${encodeURIComponent(scopePrefix)}`,
      dedupKey: `url:${visualUrl}`,
    };
  }
  if (sourceRecordId) {
    return {
      url: `/api/plugins/post-exporter/library/thumb?kind=post&id=${encodeURIComponent(sourceRecordId)}&s=${encodeURIComponent(scopePrefix)}`,
      dedupKey: `url:${visualUrl}`,
    };
  }
  return { url: visualUrl, dedupKey: `url:${visualUrl}` };
}

function loadCoverImagesByFolder(
  db: PluginSqliteDatabase,
  accountScope: string,
  folderIds: readonly string[],
  archivedFlag: number,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const uniq = [...new Set(folderIds.filter(Boolean))];
  if (uniq.length === 0) return out;

  const seenByFolder = new Map<string, Set<string>>();
  for (let i = 0; i < uniq.length; i += SEARCH_BATCH_SIZE) {
    const chunk = uniq.slice(i, i + SEARCH_BATCH_SIZE);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT m.folder_id, ci.id AS item_id, ci.item_type, ci.source_record_id,
                ci.asset_id, ci.visual_source_url
         FROM library_collection_folder_items m
         JOIN library_collection_items ci
           ON ci.id = m.item_id AND ci.account_scope = m.account_scope
         WHERE m.account_scope = ?
           AND m.folder_id IN (${ph})
           AND ci.directory_archived = ?
           AND (ci.asset_id IS NOT NULL OR length(trim(ci.visual_source_url)) > 0)
         ORDER BY ci.collected_at_ms DESC, ci.id DESC`,
      )
      .all(accountScope, ...chunk, archivedFlag);

    for (const r of rows) {
      const fid = asStr(r.folder_id);
      if (!fid) continue;
      let list = out.get(fid);
      if (!list) {
        list = [];
        out.set(fid, list);
      }
      if (list.length >= 3) continue;
      const resolved = buildFolderCoverImageUrl(accountScope, r);
      if (!resolved) continue;
      let seen = seenByFolder.get(fid);
      if (!seen) {
        seen = new Set<string>();
        seenByFolder.set(fid, seen);
      }
      if (seen.has(resolved.dedupKey)) continue;
      seen.add(resolved.dedupKey);
      list.push(resolved.url);
    }
  }
  return out;
}

export function getCollectionSummary(
  db: PluginSqliteDatabase,
  params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly directoryArchived?: boolean;
    readonly activeItemType?: CollectionItemType | 'all';
  },
): CollectionSummaryPayload {
  const archivedFlag = params.directoryArchived ? 1 : 0;
  const itemType: CollectionItemType | 'all' = params.activeItemType ?? 'copy';
  const archivedDirs = listArchivedCollectionDirectories(db, params.accountScope);
  const archivedTotal = archivedDirs.reduce((sum, d) => sum + d.totalCount, 0);
  const trimmedDirId = params.directoryId.trim();

  // Case 11 / C07: when no active directory exists, still return this account's archived directories cleanly!
  if (!trimmedDirId) {
    return {
      ok: true,
      directoryId: '',
      counts: { post: 0, copy: 0, visual: 0, unresolvedPost: 0, archivedTotal },
      folders: [],
      unfiledCount: 0,
      archivedDirectories: archivedDirs,
    };
  }

  const isAllDirs = trimmedDirId === 'all' && !params.directoryArchived;

  const countRows = isAllDirs
    ? db
        .prepare(
          `SELECT item_type,
                  COUNT(*) AS cnt,
                  SUM(CASE WHEN item_type = 'post' AND legacy_status != 'active' THEN 1 ELSE 0 END) AS unresolved_cnt
           FROM library_collection_items
           WHERE account_scope = ? AND directory_archived = 0
           GROUP BY item_type`,
        )
        .all(params.accountScope)
    : db
        .prepare(
          `SELECT item_type,
                  COUNT(*) AS cnt,
                  SUM(CASE WHEN item_type = 'post' AND legacy_status != 'active' THEN 1 ELSE 0 END) AS unresolved_cnt
           FROM library_collection_items
           WHERE account_scope = ? AND directory_id = ? AND directory_archived = ?
           GROUP BY item_type`,
        )
        .all(params.accountScope, trimmedDirId, archivedFlag);

  let post = 0;
  let copy = 0;
  let visual = 0;
  let unresolvedPost = 0;
  for (const r of countRows) {
    const t = asStr(r.item_type);
    if (t === 'post') {
      post = asInt(r.cnt, 0);
      unresolvedPost = asInt(r.unresolved_cnt, 0);
    } else if (t === 'copy') {
      copy = asInt(r.cnt, 0);
    } else if (t === 'visual') {
      visual = asInt(r.cnt, 0);
    }
  }

  const folderRows = isAllDirs
    ? db
        .prepare(
          `SELECT f.*,
                  d.name AS dir_name,
                  COUNT(ci.id) AS type_cnt
           FROM library_collection_folders f
           LEFT JOIN library_directories d
             ON d.id = f.directory_id AND d.account_scope = f.account_scope
           LEFT JOIN library_collection_folder_items m
             ON m.folder_id = f.id AND m.account_scope = f.account_scope
           LEFT JOIN library_collection_items ci
             ON ci.id = m.item_id
            AND ci.account_scope = m.account_scope
            AND ci.directory_archived = 0
            ${itemType === 'all' ? '' : 'AND ci.item_type = ?'}
           WHERE f.account_scope = ? AND f.directory_archived = 0
           GROUP BY f.id
           ORDER BY f.created_at_ms ASC, f.id ASC`,
        )
        .all(...(itemType === 'all' ? [params.accountScope] : [itemType, params.accountScope]))
    : db
        .prepare(
          `SELECT f.*,
                  d.name AS dir_name,
                  COUNT(ci.id) AS type_cnt
           FROM library_collection_folders f
           LEFT JOIN library_directories d
             ON d.id = f.directory_id AND d.account_scope = f.account_scope
           LEFT JOIN library_collection_folder_items m
             ON m.folder_id = f.id AND m.account_scope = f.account_scope
           LEFT JOIN library_collection_items ci
             ON ci.id = m.item_id
            AND ci.account_scope = m.account_scope
            AND ci.directory_id = f.directory_id
            AND ci.directory_archived = f.directory_archived
            ${itemType === 'all' ? '' : 'AND ci.item_type = ?'}
           WHERE f.account_scope = ? AND f.directory_id = ? AND f.directory_archived = ?
           GROUP BY f.id
           ORDER BY f.created_at_ms ASC, f.id ASC`,
        )
        .all(
          ...(itemType === 'all'
            ? [params.accountScope, trimmedDirId, archivedFlag]
            : [itemType, params.accountScope, trimmedDirId, archivedFlag]),
        );

  const folderIds = folderRows.map((r) => asStr(r.id)).filter(Boolean);
  const coverMap = loadCoverImagesByFolder(db, params.accountScope, folderIds, archivedFlag);

  const folders: CollectionFolderRecord[] = folderRows.map((r) => {
    const fid = asStr(r.id);
    const fDirId = asStr(r.directory_id);
    const dirName = asStr(r.dir_name) || (fDirId === 'all' ? '跨库画板' : '');
    return {
      id: fid,
      directoryId: fDirId,
      directoryArchived: asInt(r.directory_archived, 0) === 1,
      name: asStr(r.name),
      itemCount: asInt(r.type_cnt, 0),
      createdAtMs: asInt(r.created_at_ms, 0),
      updatedAtMs: asInt(r.updated_at_ms, 0),
      coverImages: coverMap.get(fid) ?? [],
      ...(dirName ? { directoryName: dirName } : {}),
    };
  });

  const unfiledRow = isAllDirs
    ? db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM library_collection_items ci
           WHERE ci.account_scope = ?
             AND ci.directory_archived = 0
             ${itemType === 'all' ? '' : 'AND ci.item_type = ?'}
             AND NOT EXISTS (
               SELECT 1 FROM library_collection_folder_items m
               WHERE m.account_scope = ci.account_scope AND m.item_id = ci.id
             )`,
        )
        .get(...(itemType === 'all' ? [params.accountScope] : [params.accountScope, itemType]))
    : db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM library_collection_items ci
           WHERE ci.account_scope = ?
             AND ci.directory_id = ?
             AND ci.directory_archived = ?
             ${itemType === 'all' ? '' : 'AND ci.item_type = ?'}
             AND NOT EXISTS (
               SELECT 1 FROM library_collection_folder_items m
               WHERE m.account_scope = ci.account_scope AND m.item_id = ci.id
             )`,
        )
        .get(
          ...(itemType === 'all'
            ? [params.accountScope, trimmedDirId, archivedFlag]
            : [params.accountScope, trimmedDirId, archivedFlag, itemType]),
        );

  return {
    ok: true,
    directoryId: trimmedDirId,
    counts: { post, copy, visual, unresolvedPost, archivedTotal },
    folders,
    unfiledCount: asInt(unfiledRow?.cnt, 0),
    archivedDirectories: archivedDirs,
  };
}

function evaluateCollectionLiteralSearch(
  row: Record<string, unknown>,
  query: string,
): {
  readonly matchedIn: 'excerpt' | 'note' | 'source' | 'full_snapshot';
  readonly snippet?: string;
} | null {
  const itemType = asStr(row.item_type) as CollectionItemType;
  const isFullField = asInt(row.is_full_field, 0) === 1;
  const snapFull = asNullableStr(row.snap_full_text);

  if (itemType === 'copy') {
    const start = asInt(row.start_offset, 0);
    const end = asInt(row.end_offset, 0);
    const searchableCopy =
      snapFull !== null
        ? isFullField
          ? snapFull
          : snapFull.slice(start, end)
        : asStr(row.excerpt_text);
    if (findLiteralMatchRanges(searchableCopy, query).length > 0) {
      return {
        matchedIn: isFullField ? 'full_snapshot' : 'excerpt',
        snippet: buildCollectionSearchSnippet(searchableCopy, query, 68),
      };
    }
  } else if (itemType === 'post') {
    const excerpt = asStr(row.excerpt_text);
    const rawSnap = asStr(row.post_snapshot_json);
    if (findLiteralMatchRanges(excerpt, query).length > 0) {
      return { matchedIn: 'excerpt', snippet: buildCollectionSearchSnippet(excerpt, query, 68) };
    }
    if (rawSnap) {
      try {
        const parsed = JSON.parse(rawSnap) as Record<string, unknown>;
        for (const k of ['contentTextZh', 'contentText', 'audioTextZh', 'ocrTextZh']) {
          const val = asStr(parsed[k]);
          if (val && findLiteralMatchRanges(val, query).length > 0) {
            return {
              matchedIn: 'full_snapshot',
              snippet: buildCollectionSearchSnippet(val, query, 68),
            };
          }
        }
      } catch {
        // ignore malformed snapshot
      }
    }
  } else if (itemType === 'visual') {
    const excerpt = asStr(row.excerpt_text);
    if (findLiteralMatchRanges(excerpt, query).length > 0) {
      return { matchedIn: 'excerpt', snippet: buildCollectionSearchSnippet(excerpt, query, 54) };
    }
  }

  const note = asStr(row.note);
  if (note && findLiteralMatchRanges(note, query).length > 0) {
    return { matchedIn: 'note', snippet: buildCollectionSearchSnippet(note, query, 54) };
  }

  const sourceHaystacks = [asStr(row.page_name), asStr(row.exact_post_id), asStr(row.legacy_label)];
  for (const h of sourceHaystacks) {
    if (h && findLiteralMatchRanges(h, query).length > 0) {
      return { matchedIn: 'source' };
    }
  }
  return null;
}

export function queryCollectionItems(
  db: PluginSqliteDatabase,
  params: {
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
  },
  assetStore?: CollectionAssetStore,
): CollectionItemsQueryPayload {
  const started = Date.now();
  const archivedFlag = params.directoryArchived ? 1 : 0;
  const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 60)));
  const offset = Math.max(0, Math.trunc(params.offset ?? 0));
  const sort: CollectionSortKind =
    params.sort === 'collected_asc' ? 'collected_asc' : 'collected_desc';
  const orderBy =
    sort === 'collected_asc'
      ? 'ci.collected_at_ms ASC, ci.id ASC'
      : 'ci.collected_at_ms DESC, ci.id ASC';

  const summary = getCollectionSummary(db, {
    accountScope: params.accountScope,
    directoryId: params.directoryId,
    ...(params.directoryArchived !== undefined
      ? { directoryArchived: params.directoryArchived }
      : {}),
    activeItemType: params.itemType,
  });

  const isAllDirs = params.directoryId.trim() === 'all' && !params.directoryArchived;
  const clauses: string[] = ['ci.account_scope = ?'];
  const sqlParams: (string | number)[] = [params.accountScope];
  if (!isAllDirs) {
    clauses.push('ci.directory_id = ?');
    sqlParams.push(params.directoryId);
  }
  clauses.push('ci.directory_archived = ?');
  sqlParams.push(archivedFlag);
  if (params.itemType !== 'all') {
    clauses.push('ci.item_type = ?');
    sqlParams.push(params.itemType);
  }

  const folderFilter = (params.folderId ?? '').trim();
  if (folderFilter === 'unfiled') {
    clauses.push(
      `NOT EXISTS (
        SELECT 1 FROM library_collection_folder_items m
        WHERE m.account_scope = ci.account_scope AND m.item_id = ci.id
      )`,
    );
  } else if (folderFilter) {
    clauses.push(
      `EXISTS (
        SELECT 1 FROM library_collection_folder_items m
        WHERE m.account_scope = ci.account_scope AND m.item_id = ci.id AND m.folder_id = ?
      )`,
    );
    sqlParams.push(folderFilter);
  }

  const fromYmd = (params.dateFromYmd ?? '').trim();
  const toYmd = (params.dateToYmd ?? '').trim();
  if (fromYmd || toYmd) {
    const range = resolveLocalCalendarDateRangeMs(
      'custom',
      fromYmd,
      toYmd,
      params.nowMs ?? Date.now(),
    );
    if (range.startMs !== null && range.endMs !== null && range.startMs > range.endMs) {
      return {
        ok: true,
        items: [],
        total: 0,
        offset,
        limit,
        queryMs: Date.now() - started,
        counts: summary.counts,
        folders: summary.folders,
        unfiledCount: summary.unfiledCount,
        archivedDirectories: summary.archivedDirectories,
      };
    }
    if (range.startMs !== null) {
      clauses.push('ci.collected_at_ms >= ?');
      sqlParams.push(range.startMs);
    }
    if (range.endMs !== null) {
      clauses.push('ci.collected_at_ms <= ?');
      sqlParams.push(range.endMs);
    }
  }

  const whereSql = clauses.join(' AND ');
  const query = (params.search ?? '').trim();

  if (!query) {
    const cntRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM library_collection_items ci WHERE ${whereSql}`)
      .get(...sqlParams);
    const total = asInt(cntRow?.cnt, 0);
    const rows = db
      .prepare(
        `SELECT ci.* FROM library_collection_items ci
         WHERE ${whereSql}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, limit, offset);
    const sourceIds = rows.map((r) => asStr(r.source_record_id));
    const pageIds = rows.map((r) => asStr(r.page_id));
    const itemIds = rows.map((r) => asStr(r.id));
    const liveMap = loadLivePostBatch(db, params.accountScope, sourceIds);
    const folderMap = loadFolderMapForItems(db, params.accountScope, itemIds);
    const pageBindings = loadPageBindingBatch(db, params.accountScope, pageIds);
    const ambiguousKeys = loadAmbiguousPostKeysBatch(db, params.accountScope, pageIds);
    return {
      ok: true,
      items: rows.map((r) =>
        mapSummaryRow(
          params.accountScope,
          r,
          liveMap,
          folderMap,
          pageBindings,
          ambiguousKeys,
          assetStore,
        ),
      ),
      total,
      offset,
      limit,
      queryMs: Date.now() - started,
      counts: summary.counts,
      folders: summary.folders,
      unfiledCount: summary.unfiledCount,
      archivedDirectories: summary.archivedDirectories,
    };
  }

  // Bounded chunked search: at most SEARCH_BATCH_SIZE (60) rows with snapshot full_text per .all() call.
  const orderedIds = db
    .prepare(`SELECT ci.id FROM library_collection_items ci WHERE ${whereSql} ORDER BY ${orderBy}`)
    .all(...sqlParams)
    .map((r) => asStr(r.id))
    .filter(Boolean);

  let totalMatched = 0;
  const pageMatches: Array<{
    readonly row: Record<string, unknown>;
    readonly snippet?: string;
    readonly matchedIn: 'excerpt' | 'note' | 'source' | 'full_snapshot';
  }> = [];

  for (let i = 0; i < orderedIds.length; i += SEARCH_BATCH_SIZE) {
    const sliceIds = orderedIds.slice(i, i + SEARCH_BATCH_SIZE);
    const ph = sliceIds.map(() => '?').join(', ');
    const batchRows = db
      .prepare(
        `SELECT ci.*,
                CASE WHEN ci.item_type = 'copy' AND ci.snapshot_id IS NOT NULL THEN s.full_text ELSE NULL END AS snap_full_text
         FROM library_collection_items ci
         LEFT JOIN library_collection_snapshots s
           ON s.id = ci.snapshot_id AND s.account_scope = ci.account_scope
         WHERE ci.account_scope = ? AND ci.id IN (${ph})`,
      )
      .all(params.accountScope, ...sliceIds);
    const byId = new Map<string, Record<string, unknown>>();
    for (const r of batchRows) byId.set(asStr(r.id), r);

    for (const id of sliceIds) {
      const r = byId.get(id);
      if (!r) continue;
      const matched = evaluateCollectionLiteralSearch(r, query);
      if (!matched) continue;
      if (totalMatched >= offset && pageMatches.length < limit) {
        pageMatches.push({
          row: r,
          ...(matched.snippet !== undefined ? { snippet: matched.snippet } : {}),
          matchedIn: matched.matchedIn,
        });
      }
      totalMatched += 1;
    }
  }

  const sourceIds = pageMatches.map((m) => asStr(m.row.source_record_id));
  const pageIds = pageMatches.map((m) => asStr(m.row.page_id));
  const itemIds = pageMatches.map((m) => asStr(m.row.id));
  const liveMap = loadLivePostBatch(db, params.accountScope, sourceIds);
  const folderMap = loadFolderMapForItems(db, params.accountScope, itemIds);
  const pageBindings = loadPageBindingBatch(db, params.accountScope, pageIds);
  const ambiguousKeys = loadAmbiguousPostKeysBatch(db, params.accountScope, pageIds);

  return {
    ok: true,
    items: pageMatches.map((m) =>
      mapSummaryRow(
        params.accountScope,
        m.row,
        liveMap,
        folderMap,
        pageBindings,
        ambiguousKeys,
        assetStore,
        {
          ...(m.snippet !== undefined ? { snippet: m.snippet } : {}),
          matchedIn: m.matchedIn,
        },
      ),
    ),
    total: totalMatched,
    offset,
    limit,
    queryMs: Date.now() - started,
    counts: summary.counts,
    folders: summary.folders,
    unfiledCount: summary.unfiledCount,
    archivedDirectories: summary.archivedDirectories,
  };
}
