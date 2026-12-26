import { getClient, PLUGIN_ID } from './types.js';
import type {
  CollectionArchivedDirectorySummary,
  CollectionCopyFieldKey,
  CollectionCountsByType,
  CollectionFolderRecord,
  CollectionItemDetailRecord,
  CollectionItemSummaryRecord,
  CollectionItemType,
  CollectionItemsQueryPayload,
  CollectionSortKind,
  CollectionSummaryPayload,
} from '../shared/library-collections-shared.js';

export type {
  CollectionArchivedDirectorySummary,
  CollectionCopyFieldKey,
  CollectionCountsByType,
  CollectionFolderRecord,
  CollectionItemDetailRecord,
  CollectionItemSummaryRecord,
  CollectionItemType,
  CollectionItemsQueryPayload,
  CollectionSortKind,
  CollectionSummaryPayload,
};

export {
  copyFieldLabel,
  normalizeCopyFieldText,
  normalizeCollectionFolderName,
} from '../shared/library-collections-shared.js';

export interface SaveCopyClipApiInput {
  readonly directoryId: string;
  readonly sourceRecordId: string;
  readonly sourceField: CollectionCopyFieldKey;
  readonly isFullField: boolean;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly selectedText?: string;
  readonly expectedContentHash?: string;
  readonly note?: string;
}

export interface SaveCopyClipApiResult {
  readonly ok: boolean;
  readonly item: CollectionItemSummaryRecord;
  readonly alreadyExisted: boolean;
}

export interface SaveVisualApiInput {
  readonly directoryId: string;
  readonly sourceRecordId: string;
  readonly upgradeItemId?: string;
  readonly expectedVisualUrl?: string;
  readonly expectedVisualIdentity?: string;
  readonly expectedCollectedAtMs?: number;
  readonly saveLocalCopy?: boolean;
  readonly rightsConfirmed?: boolean;
  readonly note?: string;
}

export interface SaveVisualApiResult {
  readonly ok: boolean;
  readonly item: CollectionItemSummaryRecord;
  readonly alreadyExisted: boolean;
  readonly localCopySaved: boolean;
  readonly localCopyError: string | null;
}

export function buildCollectionAssetUrl(
  assetId: string,
  accountScopePrefix: string | null,
): string {
  const qs = new URLSearchParams({ assetId });
  if (accountScopePrefix) qs.set('s', accountScopePrefix);
  return `/api/plugins/${encodeURIComponent(PLUGIN_ID)}/library/collections/asset?${qs.toString()}`;
}

export function buildCollectionVisualThumbUrl(
  itemId: string,
  accountScopePrefix: string | null,
): string {
  const qs = new URLSearchParams({ itemId });
  if (accountScopePrefix) qs.set('s', accountScopePrefix);
  return `/api/plugins/${encodeURIComponent(PLUGIN_ID)}/library/collections/visual-thumb?${qs.toString()}`;
}

export async function fetchCollectionSummary(params: {
  readonly directoryId: string;
  readonly archived?: boolean;
  readonly itemType?: CollectionItemType;
}): Promise<CollectionSummaryPayload> {
  const qs = new URLSearchParams();
  if (params.directoryId) qs.set('directoryId', params.directoryId);
  if (params.archived) qs.set('archived', '1');
  if (params.itemType) qs.set('itemType', params.itemType);
  return getClient().get<CollectionSummaryPayload>(
    PLUGIN_ID,
    `/library/collections/summary?${qs.toString()}`,
  );
}

export async function fetchCollectionFolders(params: {
  readonly directoryId?: string;
  readonly archived?: boolean;
  readonly itemType?: CollectionItemType | 'all';
}): Promise<CollectionSummaryPayload> {
  const qs = new URLSearchParams();
  if (params.directoryId) qs.set('directoryId', params.directoryId);
  if (params.archived) qs.set('archived', '1');
  if (params.itemType) qs.set('itemType', params.itemType);
  return getClient().get<CollectionSummaryPayload>(
    PLUGIN_ID,
    `/library/collections/folders?${qs.toString()}`,
  );
}

export async function fetchCollectionItems(params: {
  readonly directoryId: string;
  readonly archived?: boolean;
  readonly itemType: CollectionItemType;
  readonly folderId?: string;
  readonly search?: string;
  readonly dateFromYmd?: string;
  readonly dateToYmd?: string;
  readonly sort?: CollectionSortKind;
  readonly offset?: number;
  readonly limit?: number;
}): Promise<CollectionItemsQueryPayload> {
  const qs = new URLSearchParams({
    directoryId: params.directoryId,
    itemType: params.itemType,
  });
  if (params.archived) qs.set('archived', '1');
  if (params.folderId) qs.set('folderId', params.folderId);
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.dateFromYmd?.trim()) qs.set('dateFrom', params.dateFromYmd.trim());
  if (params.dateToYmd?.trim()) qs.set('dateTo', params.dateToYmd.trim());
  if (params.sort) qs.set('sort', params.sort);
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  return getClient().get<CollectionItemsQueryPayload>(
    PLUGIN_ID,
    `/library/collections/items?${qs.toString()}`,
  );
}

export async function fetchCollectionItemDetail(
  itemId: string,
): Promise<{ readonly ok: boolean; readonly item: CollectionItemDetailRecord }> {
  const qs = new URLSearchParams({ id: itemId });
  return getClient().get<{ readonly ok: boolean; readonly item: CollectionItemDetailRecord }>(
    PLUGIN_ID,
    `/library/collections/item?${qs.toString()}`,
  );
}

export async function apiSaveCopyClip(input: SaveCopyClipApiInput): Promise<SaveCopyClipApiResult> {
  return getClient().post<SaveCopyClipApiResult>(PLUGIN_ID, '/library/collections/clip', input);
}

export async function apiSaveVisualItem(input: SaveVisualApiInput): Promise<SaveVisualApiResult> {
  return getClient().post<SaveVisualApiResult>(PLUGIN_ID, '/library/collections/visual', input);
}

export async function apiSetPostCollection(input: {
  readonly directoryId: string;
  readonly sourceRecordId: string;
  readonly bookmarked: boolean;
  readonly note?: string;
}): Promise<{
  readonly ok: boolean;
  readonly bookmarked: boolean;
  readonly item: CollectionItemSummaryRecord | null;
}> {
  return getClient().post(PLUGIN_ID, '/library/collections/post', input);
}

export async function apiUpdateCollectionNote(
  itemId: string,
  note: string,
): Promise<{ readonly ok: boolean; readonly item: CollectionItemSummaryRecord }> {
  return getClient().post(PLUGIN_ID, '/library/collections/item/note', { itemId, note });
}

export async function apiDeleteCollectionItem(itemId: string): Promise<{
  readonly ok: boolean;
  readonly deleted: boolean;
  readonly itemType: CollectionItemType | null;
  readonly sourceRecordId: string | null;
  readonly assetGcRemoved: boolean;
}> {
  return getClient().post(PLUGIN_ID, '/library/collections/item/delete', { itemId });
}

export async function apiCreateCollectionFolder(
  directoryId: string,
  name: string,
): Promise<{ readonly ok: boolean; readonly folder: CollectionFolderRecord }> {
  return getClient().post(PLUGIN_ID, '/library/collections/folders/create', { directoryId, name });
}

export async function apiRenameCollectionFolder(
  directoryId: string,
  folderId: string,
  name: string,
): Promise<{ readonly ok: boolean; readonly folder: CollectionFolderRecord }> {
  return getClient().post(PLUGIN_ID, '/library/collections/folders/rename', {
    directoryId,
    folderId,
    name,
  });
}

export async function apiDeleteCollectionFolder(
  directoryId: string,
  folderId: string,
): Promise<{ readonly ok: boolean; readonly deleted: boolean }> {
  return getClient().post(PLUGIN_ID, '/library/collections/folders/delete', {
    directoryId,
    folderId,
  });
}

export async function apiSetCollectionFolderMembership(input: {
  readonly directoryId: string;
  readonly folderId: string;
  readonly itemId: string;
  readonly member: boolean;
}): Promise<{
  readonly ok: boolean;
  readonly item: CollectionItemSummaryRecord;
  readonly member: boolean;
}> {
  return getClient().post(PLUGIN_ID, '/library/collections/folders/membership', input);
}

export function formatCollectionDate(epochMs: number): string {
  if (!epochMs || !Number.isFinite(epochMs)) return '—';
  const d = new Date(epochMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
