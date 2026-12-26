import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import {
  looksLikeSecondaryHeaderRow,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import { extractColumnCellValue } from './export-formatter.js';
import {
  evaluateFacebookPagePostAttribution,
  evaluateFacebookProfileAttributionByExactId,
  reconcileFacebookTargetOwner,
  resolveTrustedBoundFacebookOwnerId,
} from '../shared/fb-page-attribution.js';
import { buildStableUniqueSourceRecordId } from './library-store-schema.js';
import { POST_FIELD_KEYWORDS, matchHeaderColumnIndex } from './sheet-matcher.js';
import {
  DYNAMIC_ENGAGEMENT_COLUMN_KEYS,
  type DuplicateRowPolicy,
  type ExportColumnKey,
} from './types.js';
import {
  MAX_SAFE_CELL_CHARS,
  exactPostIdentityKey,
  normalizeHeaderSignature,
  type ExpectedAppendCellCheck,
  type PlannedAppendRowItem,
  type PlannedCellDiffItem,
  type PlannedOversizeCellItem,
  type PreviewPlanManifest,
  type PreviewPlanOperationKind,
  type WriteConflictItem,
} from './library-write-schema.js';
export {
  captureMasterRowBaseline,
  verifyLiveMasterRowForWrite,
  type MasterLiveVerifyDecision,
} from './library-write-master-planner.js';

export interface SubSheetColumnEntry {
  readonly key: ExportColumnKey;
  readonly colIndex: number;
  readonly header: string;
}

export interface SubSheetCellSnapshot {
  readonly formatted: string;
  readonly formula: string;
}

export interface SubSheetRowSnapshot {
  readonly rowNumber: number;
  readonly postId: string;
  readonly exactIdKey: string;
  readonly postUrl: string;
  readonly normUrl: string;
  readonly cellsByCol: ReadonlyMap<number, SubSheetCellSnapshot>;
}

export interface StrictSubSheetSnapshot {
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly sheetTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly dataStartRow: number;
  readonly lastPopulatedRow: number;
  readonly headers: readonly string[];
  readonly headerSignature: string;
  readonly columnsByKey: ReadonlyMap<ExportColumnKey, SubSheetColumnEntry>;
  readonly ambiguousColumnKeys: ReadonlySet<ExportColumnKey>;
  readonly orderedColumns: readonly SubSheetColumnEntry[];
  readonly extraMirrorCols: {
    readonly topicCategory: number;
    readonly reviewNotes: number;
  };
  readonly maxColIndex: number;
  readonly rowsByNumber: ReadonlyMap<number, SubSheetRowSnapshot>;
  readonly exactIdCounts: ReadonlyMap<string, number>;
  readonly uniqueRowByExactId: ReadonlyMap<string, SubSheetRowSnapshot>;
  readonly rowsByNormUrl: ReadonlyMap<string, readonly SubSheetRowSnapshot[]>;
  readonly uniqueExactPostCount: number;
}

const ORDERED_WRITE_KEYS: readonly ExportColumnKey[] = [
  'postId',
  'postUrl',
  'publishedAt',
  'imageUrl',
  'likesCount',
  'commentsCount',
  'sharesCount',
  'viewsCount',
  'contentText',
  'contentTextTranslated',
  'ocrText',
  'ocrTextTranslated',
  'audioText',
  'audioTextTranslated',
  'postType',
  'originType',
  'editedStatus',
  'authorId',
];

const EXCLUDE_TRANSLATED_KEYS = new Set<ExportColumnKey>(['contentText', 'ocrText', 'audioText']);

const EXTRA_MIRROR_KEYWORDS = {
  topicCategory: ['话题', '分类', '派别', '主题', 'category', 'topic'],
  reviewNotes: ['备注', '审阅', '复核', 'notes', 'remark', 'review'],
} as const;

function normalizeUrlForCandidateCheck(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${cleanPath}${u.search}${u.hash}`;
  } catch {
    return trimmed;
  }
}

export function isCellFormulaProtected(cell: SubSheetCellSnapshot | undefined): boolean {
  if (!cell) return false;
  return cell.formula.trim().startsWith('=');
}

/**
 * Loads a strictly gid-verified sub-sheet snapshot containing FULL formatted values AND formulas
 * for every matched column (never truncated fingerprints, never silent tab fallbacks).
 */
export async function loadStrictSubSheetFullSnapshot(params: {
  readonly host: PluginHostSdk;
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly platform: PostPlatform;
}): Promise<StrictSubSheetSnapshot> {
  if (!Number.isInteger(params.sheetGid) || params.sheetGid < 0) {
    throw Error(`SUBSHEET_GID_INVALID: 子表 gid 无效 (${String(params.sheetGid)})`);
  }

  const resolved = await resolveSheetTabMeta({
    host: params.host,
    spreadsheetUrlOrId: params.spreadsheetId,
    gid: params.sheetGid,
    priority: 'gid-first',
    strictGid: true,
  });

  if (resolved.spreadsheetId !== params.spreadsheetId) {
    throw Error(
      `SUBSHEET_SPREADSHEET_MISMATCH: 文件 ID 不一致（预期 ${params.spreadsheetId}，实际 ${resolved.spreadsheetId}）`,
    );
  }
  if (resolved.sheetId !== params.sheetGid || resolved.sheetId < 0) {
    throw Error(
      `SUBSHEET_GID_MISSING: 子表 gid=${params.sheetGid} 不存在或已重建，拒绝回退到首表或同名表`,
    );
  }

  const headerProbe = await readSheetHeaderRows(
    params.host,
    resolved.spreadsheetId,
    resolved.sheetTitle,
  );
  const rawRow1 = headerProbe.headers;
  const rawRow2 = headerProbe.secondaryHeaders ?? [];
  const combinedHeaders = rawRow1.map((h1, i) => h1.trim() || (rawRow2[i] ?? '').trim());
  if (combinedHeaders.every((h) => h.length === 0)) {
    throw Error(`SUBSHEET_HEADERS_EMPTY: 子表「${resolved.sheetTitle}」第 1 行表头为空`);
  }

  const matchCol = (key: ExportColumnKey): number => {
    const excludeTranslated = EXCLUDE_TRANSLATED_KEYS.has(key);
    const filterRow = (row: readonly string[]) =>
      excludeTranslated ? row.map((h) => (/翻译|translated|_zh/i.test(h) ? '' : h)) : row;
    const keywords = POST_FIELD_KEYWORDS[key];
    const idx1 = matchHeaderColumnIndex(filterRow(rawRow1), undefined, keywords);
    if (idx1 >= 0) return idx1;
    if (rawRow2.length > 0) {
      const idx2 = matchHeaderColumnIndex(filterRow(rawRow2), undefined, keywords);
      if (idx2 >= 0) return idx2;
    }
    return -1;
  };

  const countMatchesForKey = (key: ExportColumnKey): number => {
    const excludeTranslated = EXCLUDE_TRANSLATED_KEYS.has(key);
    const keywords = POST_FIELD_KEYWORDS[key].map((k) => k.replace(/\s+/g, '').toLowerCase());
    let hits = 0;
    for (let i = 0; i < combinedHeaders.length; i += 1) {
      const h = combinedHeaders[i] ?? '';
      if (!h.trim()) continue;
      if (excludeTranslated && /翻译|translated|_zh/i.test(h)) continue;
      const norm = h
        .replace(/^\uFEFF/, '')
        .replace(/\s+/g, '')
        .toLowerCase();
      if (keywords.some((kw) => norm === kw)) {
        hits += 1;
      }
    }
    return hits;
  };

  const columnsByKey = new Map<ExportColumnKey, SubSheetColumnEntry>();
  const ambiguousColumnKeys = new Set<ExportColumnKey>();
  const orderedColumns: SubSheetColumnEntry[] = [];
  let maxColIndex = -1;

  for (const key of ORDERED_WRITE_KEYS) {
    if (countMatchesForKey(key) > 1) {
      ambiguousColumnKeys.add(key);
    }
    const colIndex = matchCol(key);
    if (colIndex < 0) continue;
    const entry: SubSheetColumnEntry = {
      key,
      colIndex,
      header: combinedHeaders[colIndex] || key,
    };
    columnsByKey.set(key, entry);
    orderedColumns.push(entry);
    if (colIndex > maxColIndex) maxColIndex = colIndex;
  }

  const postIdCol = columnsByKey.get('postId');
  if (!postIdCol) {
    throw Error(`SUBSHEET_POST_ID_COLUMN_MISSING: 子表「${resolved.sheetTitle}」缺少贴文 ID 列`);
  }

  const topicCategoryCol =
    matchHeaderColumnIndex(rawRow1, undefined, EXTRA_MIRROR_KEYWORDS.topicCategory) >= 0
      ? matchHeaderColumnIndex(rawRow1, undefined, EXTRA_MIRROR_KEYWORDS.topicCategory)
      : rawRow2.length > 0
        ? matchHeaderColumnIndex(rawRow2, undefined, EXTRA_MIRROR_KEYWORDS.topicCategory)
        : -1;
  const reviewNotesCol =
    matchHeaderColumnIndex(rawRow1, undefined, EXTRA_MIRROR_KEYWORDS.reviewNotes) >= 0
      ? matchHeaderColumnIndex(rawRow1, undefined, EXTRA_MIRROR_KEYWORDS.reviewNotes)
      : rawRow2.length > 0
        ? matchHeaderColumnIndex(rawRow2, undefined, EXTRA_MIRROR_KEYWORDS.reviewNotes)
        : -1;

  const hasSecondary = rawRow2.length > 0 && looksLikeSecondaryHeaderRow(rawRow1, rawRow2);
  const dataStartRow = hasSecondary ? 3 : 2;
  const neededCols = [
    ...new Set([
      ...orderedColumns.map((c) => c.colIndex),
      ...(topicCategoryCol >= 0 ? [topicCategoryCol] : []),
      ...(reviewNotesCol >= 0 ? [reviewNotesCol] : []),
    ]),
  ];

  // Fetch BOTH FORMATTED_VALUE and FORMULA for every matched column so formula cells returning ""
  // and full cell contents (beyond 120 chars) are always verified before writing!
  const sparse = await readSparseColumns({
    host: params.host,
    spreadsheetId: resolved.spreadsheetId,
    sheetTitle: resolved.sheetTitle,
    columns: neededCols,
    formulaColumns: neededCols,
    startRow: dataStartRow,
    maxSheetRowCount: resolved.rowCount,
    maxSheetColumnCount: resolved.columnCount,
  });

  const rowsByNumber = new Map<number, SubSheetRowSnapshot>();
  const exactIdCounts = new Map<string, number>();
  const rowsByNormUrl = new Map<string, SubSheetRowSnapshot[]>();
  const postUrlCol = columnsByKey.get('postUrl');

  for (let rowNum = dataStartRow; rowNum <= sparse.lastRow; rowNum += 1) {
    const cellsByCol = new Map<number, SubSheetCellSnapshot>();
    let anyNonEmpty = false;
    for (const colIdx of neededCols) {
      const formatted = sparse.getFormatted(rowNum, colIdx);
      const formula = sparse.getFormula(rowNum, colIdx);
      if (formatted.length > 0 || formula.length > 0) {
        anyNonEmpty = true;
      }
      cellsByCol.set(colIdx, { formatted, formula });
    }
    if (!anyNonEmpty) continue;

    const rawIdFormatted = cellsByCol.get(postIdCol.colIndex)?.formatted ?? '';
    const postId = rawIdFormatted.trim();
    const exactIdKey = exactPostIdentityKey(params.platform, postId);
    const postUrl = postUrlCol ? sparse.getUrl(rowNum, postUrlCol.colIndex).trim() : '';
    const normUrl = normalizeUrlForCandidateCheck(postUrl);

    const rowSnap: SubSheetRowSnapshot = {
      rowNumber: rowNum,
      postId,
      exactIdKey,
      postUrl,
      normUrl,
      cellsByCol,
    };
    rowsByNumber.set(rowNum, rowSnap);

    if (exactIdKey) {
      exactIdCounts.set(exactIdKey, (exactIdCounts.get(exactIdKey) ?? 0) + 1);
    }
    if (normUrl) {
      const list = rowsByNormUrl.get(normUrl) ?? [];
      list.push(rowSnap);
      rowsByNormUrl.set(normUrl, list);
    }
  }

  const uniqueRowByExactId = new Map<string, SubSheetRowSnapshot>();
  for (const row of rowsByNumber.values()) {
    if (row.exactIdKey && exactIdCounts.get(row.exactIdKey) === 1) {
      uniqueRowByExactId.set(row.exactIdKey, row);
    }
  }

  return {
    spreadsheetId: resolved.spreadsheetId,
    sheetGid: resolved.sheetId,
    sheetTitle: resolved.sheetTitle,
    rowCount: resolved.rowCount,
    columnCount: resolved.columnCount,
    dataStartRow,
    lastPopulatedRow: Math.max(dataStartRow - 1, sparse.lastRow),
    headers: combinedHeaders,
    headerSignature: normalizeHeaderSignature(combinedHeaders),
    columnsByKey,
    ambiguousColumnKeys,
    orderedColumns,
    extraMirrorCols: {
      topicCategory: topicCategoryCol,
      reviewNotes: reviewNotesCol,
    },
    maxColIndex,
    rowsByNumber,
    exactIdCounts,
    uniqueRowByExactId,
    rowsByNormUrl,
    uniqueExactPostCount: exactIdCounts.size,
  };
}

export interface SubSheetWritePlan {
  readonly plannedUpdates: readonly PlannedCellDiffItem[];
  readonly plannedAppends: readonly PlannedAppendRowItem[];
  readonly oversizeCells: readonly PlannedOversizeCellItem[];
  readonly conflicts: readonly WriteConflictItem[];
  readonly skippedUnchangedCount: number;
  readonly updatedRowNumbers: readonly number[];
}

function isMeaningfulOverwriteCell(
  key: ExportColumnKey,
  post: UnifiedPostRecord,
  formattedValue: string,
): boolean {
  if (key === 'postId' || key === 'postUrl') return false;
  if (!formattedValue.trim()) return false;
  if (key === 'ocrText' && !post.ocrText.trim()) return false;
  if ((key === 'originType' || key === 'editedStatus') && formattedValue === '无法识别') {
    return false;
  }
  if (key === 'postType' && formattedValue === '其他') return false;
  return true;
}

/**
 * Plans exact-identity sub-sheet writes:
 * - Preserves case, leading zeros, and `#` prefix in `postId` (NEVER strips `#` or lowercases).
 * - Duplicate sheet IDs, missing postId, URL-only candidate collisions, and formula cells (even when
 *   evaluating to "") are strictly flagged as conflicts and NEVER silently overwritten or appended.
 * - Cells exceeding 49,500 UTF-16 chars are quarantined per cell; updates skip the cell and appends
 *   reserve an empty slot so adjacent columns never shift.
 */
export function planSinglePageSubSheetWrite(params: {
  readonly snapshot: StrictSubSheetSnapshot;
  readonly incomingPosts: readonly UnifiedPostRecord[];
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly accountScope: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly targetPageUrl?: string;
  readonly resolvedTargetOwnerId?: string | null;
  readonly allowFormulaColumnKeys?: ReadonlySet<ExportColumnKey>;
}): SubSheetWritePlan {
  const {
    snapshot,
    incomingPosts,
    duplicatePolicy,
    accountScope,
    pageId,
    subBindingSignature,
    targetPageUrl,
    resolvedTargetOwnerId,
    allowFormulaColumnKeys,
  } = params;

  const plannedUpdates: PlannedCellDiffItem[] = [];
  const plannedAppends: PlannedAppendRowItem[] = [];
  const oversizeCells: PlannedOversizeCellItem[] = [];
  const conflicts: WriteConflictItem[] = [];
  const updatedRowNumbers = new Set<number>();
  const batchSeenExactIds = new Set<string>();
  const batchConflictedExactIds = new Set<string>();
  const batchSeenNormUrls = new Set<string>();
  let skippedUnchangedCount = 0;

  const authorIdColIndex = snapshot.columnsByKey.get('authorId')?.colIndex;
  const trustedBoundOwner =
    targetPageUrl && authorIdColIndex !== undefined
      ? resolveTrustedBoundFacebookOwnerId(
          [...snapshot.rowsByNumber.values()].map((r) => ({
            authorId: r.cellsByCol.get(authorIdColIndex)?.formatted ?? null,
          })),
        )
      : null;
  const reconciledTargetOwner = targetPageUrl
    ? reconcileFacebookTargetOwner({
        targetPageUrl,
        resolvedTargetOwnerId,
        trustedBoundOwnerId: trustedBoundOwner?.ownerId ?? null,
      })
    : null;
  const effectiveTargetOwnerId = reconciledTargetOwner?.ownerId ?? resolvedTargetOwnerId ?? null;

  // Aggregate Facebook outer attribution evidence by exact postId BEFORE any deduplication or planning
  // so contradictory candidates for the same exact ID are ALWAYS quarantined as ONE conflict regardless of order.
  const attributionByExactId = targetPageUrl
    ? evaluateFacebookProfileAttributionByExactId(
        incomingPosts,
        targetPageUrl,
        effectiveTargetOwnerId,
      )
    : null;

  // Determine whether this existing sub-sheet strictly follows the standard 17-col `#`-prefixed
  // ID convention (all populated postIds start with `#`). When true, pure-numeric bare scraped
  // IDs (`/^\d{6,}$/`, e.g. live Facebook/IG/TT crawls) align with `#${id}` so reruns NEVER
  // duplicate existing `#`-prefixed rows, while non-numeric IDs (e.g. `#001Ab` vs `001Ab`) and
  // mixed/bare sheets strictly retain exact un-normalized identity matching.
  let populatedPostIdCount = 0;
  let hashPrefixedPostIdCount = 0;
  for (const row of snapshot.rowsByNumber.values()) {
    if (!row.postId) continue;
    populatedPostIdCount += 1;
    if (row.postId.startsWith('#')) {
      hashPrefixedPostIdCount += 1;
    }
  }
  const sheetUsesHashConvention =
    populatedPostIdCount > 0 && populatedPostIdCount === hashPrefixedPostIdCount;

  for (const post of incomingPosts) {
    const rawTrimmedId = post.postId.trim();
    const isBareNumericScrapedId = /^\d{6,}$/.test(rawTrimmedId);
    const bareExactKey = exactPostIdentityKey(post.platform, rawTrimmedId);
    const hashExactId = isBareNumericScrapedId ? `#${rawTrimmedId}` : rawTrimmedId;
    const hashExactKey = isBareNumericScrapedId
      ? exactPostIdentityKey(post.platform, hashExactId)
      : '';
    const alignBareNumericToHash =
      isBareNumericScrapedId &&
      !snapshot.exactIdCounts.has(bareExactKey) &&
      (snapshot.exactIdCounts.has(hashExactKey) || sheetUsesHashConvention);
    const exactId = alignBareNumericToHash ? hashExactId : rawTrimmedId;
    const exactIdKey = exactPostIdentityKey(post.platform, exactId);
    const normUrl = normalizeUrlForCandidateCheck(post.postUrl);

    if (!exactIdKey) {
      conflicts.push({
        kind: 'UNRELIABLE_POST_IDENTITY',
        postId: exactId,
        postUrl: post.postUrl,
        sheetRowNumber: null,
        message: '采集贴文缺少唯一贴文 ID，已转入待核对（不自动覆盖或追加）',
      });
      continue;
    }

    if (batchSeenExactIds.has(exactIdKey)) {
      if (!batchConflictedExactIds.has(exactIdKey)) {
        skippedUnchangedCount += 1;
      }
      continue;
    }

    if (targetPageUrl) {
      if (post.platform === 'facebook' && reconciledTargetOwner?.status === 'conflict') {
        conflicts.push({
          kind: 'PAGE_ATTRIBUTION_CONFLICT',
          postId: exactId,
          postUrl: post.postUrl,
          sheetRowNumber: null,
          message:
            reconciledTargetOwner.reason ??
            '归属待核对：目标专页页主实体与既有绑定存在冲突，禁止补齐或写表',
        });
        batchSeenExactIds.add(exactIdKey);
        batchConflictedExactIds.add(exactIdKey);
        continue;
      }
      const groupedAttr =
        post.platform === 'facebook'
          ? (attributionByExactId?.get(rawTrimmedId) ?? attributionByExactId?.get(exactId))
          : null;
      const attribution =
        groupedAttr?.evaluation ??
        evaluateFacebookPagePostAttribution({
          platform: post.platform,
          targetPageUrl,
          ...(effectiveTargetOwnerId ? { resolvedTargetOwnerId: effectiveTargetOwnerId } : {}),
          authorId: post.authorId,
          postUrl: post.postUrl,
          originType: post.originType,
          ...(post.attributionAuthorIds ? { attributionAuthorIds: post.attributionAuthorIds } : {}),
          ...(post.attributionUrls ? { attributionUrls: post.attributionUrls } : {}),
        });
      if (attribution.status === 'conflict') {
        conflicts.push({
          kind: 'PAGE_ATTRIBUTION_CONFLICT',
          postId: exactId,
          postUrl: groupedAttr?.representativePost.postUrl ?? post.postUrl,
          sheetRowNumber: null,
          message:
            attribution.message ??
            '归属待核对：贴文发布者或外层永久链接所有者与目标专页不一致，已拦截不计入该专页新增',
        });
        batchSeenExactIds.add(exactIdKey);
        batchConflictedExactIds.add(exactIdKey);
        continue;
      }
    }

    const sheetIdFreq = snapshot.exactIdCounts.get(exactIdKey) ?? 0;
    if (sheetIdFreq > 1) {
      conflicts.push({
        kind: 'DUPLICATE_SHEET_ID',
        postId: exactId,
        postUrl: post.postUrl,
        sheetRowNumber: null,
        message: `子表中存在 ${sheetIdFreq} 行相同精确 ID「${exactId}」，已转入待核对（拒绝自动覆盖）`,
      });
      batchSeenExactIds.add(exactIdKey);
      continue;
    }

    const existingRow = snapshot.uniqueRowByExactId.get(exactIdKey);
    if (existingRow) {
      batchSeenExactIds.add(exactIdKey);
      if (duplicatePolicy === 'skip') {
        skippedUnchangedCount += 1;
        continue;
      }

      const sourceRecordId = buildStableUniqueSourceRecordId({
        accountScope,
        pageId,
        subBindingSignature,
        platform: post.platform,
        exactPostId: exactId,
      });

      let rowHasChange = false;
      for (const col of snapshot.orderedColumns) {
        const nextVal = extractColumnCellValue(post, col.key);
        if (duplicatePolicy === 'update_metrics') {
          if (!DYNAMIC_ENGAGEMENT_COLUMN_KEYS.has(col.key) || !nextVal.trim()) continue;
        } else if (!isMeaningfulOverwriteCell(col.key, post, nextVal)) {
          continue;
        }

        const currentCell = existingRow.cellsByCol.get(col.colIndex) ?? {
          formatted: '',
          formula: '',
        };

        if (isCellFormulaProtected(currentCell) && !allowFormulaColumnKeys?.has(col.key)) {
          conflicts.push({
            kind: 'FORMULA_CELL_PROTECTED',
            postId: exactId,
            postUrl: post.postUrl,
            sheetRowNumber: existingRow.rowNumber,
            columnKey: col.key,
            columnHeader: col.header,
            message: `第 ${existingRow.rowNumber} 行「${col.header}」包含公式（${currentCell.formula.slice(0, 48)}），默认保留原公式并标记冲突`,
          });
          continue;
        }

        if (nextVal.length > MAX_SAFE_CELL_CHARS) {
          oversizeCells.push({
            postId: exactId,
            sourceRecordId,
            sheetRowNumber: existingRow.rowNumber,
            columnKey: col.key,
            columnHeader: col.header,
            colIndex: col.colIndex,
            operationKind: 'update',
            fullValue: nextVal,
            charLength: nextVal.length,
            baselineFormatted: currentCell.formatted,
            baselineFormula: currentCell.formula,
          });
          continue;
        }

        if (nextVal === currentCell.formatted && !isCellFormulaProtected(currentCell)) {
          continue;
        }

        const isExplicitFormula =
          Boolean(allowFormulaColumnKeys?.has(col.key)) && nextVal.trim().startsWith('=');
        plannedUpdates.push({
          postId: exactId,
          sourceRecordId,
          sheetRowNumber: existingRow.rowNumber,
          columnKey: col.key,
          columnHeader: col.header,
          colIndex: col.colIndex,
          baselineFormatted: currentCell.formatted,
          baselineFormula: currentCell.formula,
          nextValue: nextVal,
          valueInputOption: isExplicitFormula ? 'USER_ENTERED' : 'RAW',
        });
        rowHasChange = true;
      }

      if (rowHasChange) {
        updatedRowNumbers.add(existingRow.rowNumber);
      } else {
        skippedUnchangedCount += 1;
      }
      continue;
    }

    // No exact ID match: check whether URL matches any existing row -> MUST mark URL candidate conflict!
    if (normUrl) {
      const urlMatchedRows = snapshot.rowsByNormUrl.get(normUrl);
      if (urlMatchedRows && urlMatchedRows.length > 0) {
        const firstRow = urlMatchedRows[0];
        conflicts.push({
          kind: 'URL_CANDIDATE_REVIEW',
          postId: exactId,
          postUrl: post.postUrl,
          sheetRowNumber: firstRow ? firstRow.rowNumber : null,
          message: `未匹配精确 ID「${exactId}」，但链接与子表第 ${firstRow?.rowNumber ?? '?'} 行重复；URL 候选不得自动覆盖或追加，已转入待核对`,
        });
        batchSeenExactIds.add(exactIdKey);
        continue;
      }
      if (batchSeenNormUrls.has(normUrl)) {
        skippedUnchangedCount += 1;
        continue;
      }
    }

    batchSeenExactIds.add(exactIdKey);
    if (normUrl) batchSeenNormUrls.add(normUrl);

    const sourceRecordId = buildStableUniqueSourceRecordId({
      accountScope,
      pageId,
      subBindingSignature,
      platform: post.platform,
      exactPostId: exactId,
    });

    const rowValues = new Array<string>(snapshot.maxColIndex + 1).fill('');
    const expectedCells: ExpectedAppendCellCheck[] = [];
    const formulaCells: Array<{ readonly colIndex: number; readonly value: string }> = [];
    const oversizeColumnKeys: string[] = [];

    for (const col of snapshot.orderedColumns) {
      const val =
        col.key === 'postId'
          ? exactId
          : col.key === 'ocrText' && !(post.ocrText ?? '').trim()
            ? ''
            : extractColumnCellValue(post, col.key);
      if (val.length > MAX_SAFE_CELL_CHARS) {
        // Reserve empty slot so adjacent columns NEVER shift; full value goes to quarantine!
        rowValues[col.colIndex] = '';
        oversizeColumnKeys.push(col.key);
        oversizeCells.push({
          postId: exactId,
          sourceRecordId,
          sheetRowNumber: null,
          columnKey: col.key,
          columnHeader: col.header,
          colIndex: col.colIndex,
          operationKind: 'append',
          fullValue: val,
          charLength: val.length,
          baselineFormatted: '',
          baselineFormula: '',
        });
      } else if (Boolean(allowFormulaColumnKeys?.has(col.key)) && val.trim().startsWith('=')) {
        rowValues[col.colIndex] = '';
        formulaCells.push({ colIndex: col.colIndex, value: val });
        expectedCells.push({
          colIndex: col.colIndex,
          columnKey: col.key,
          columnHeader: col.header,
          expectedValue: val,
          isFormula: true,
        });
      } else {
        rowValues[col.colIndex] = val;
        expectedCells.push({
          colIndex: col.colIndex,
          columnKey: col.key,
          columnHeader: col.header,
          expectedValue: val,
          isFormula: false,
        });
      }
    }

    plannedAppends.push({
      postId: exactId,
      postUrl: post.postUrl,
      ...(post.authorId ? { authorId: post.authorId } : {}),
      ...(post.attributionAuthorIds && post.attributionAuthorIds.length > 0
        ? { attributionAuthorIds: [...post.attributionAuthorIds] }
        : {}),
      ...(post.attributionUrls && post.attributionUrls.length > 0
        ? { attributionUrls: [...post.attributionUrls] }
        : {}),
      publishedAtIso: post.publishedAtIso,
      values: rowValues,
      expectedCells,
      formulaCells,
      oversizeColumnKeys,
    });
  }

  return {
    plannedUpdates,
    plannedAppends,
    oversizeCells,
    conflicts,
    skippedUnchangedCount,
    updatedRowNumbers: [...updatedRowNumbers].sort((a, b) => a - b),
  };
}

export interface SerializedSubSheetSnapshotForPlan {
  readonly version: 1;
  readonly spreadsheetId: string;
  readonly sheetGid: number;
  readonly sheetTitle: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly dataStartRow: number;
  readonly lastPopulatedRow: number;
  readonly headers: readonly string[];
  readonly headerSignature: string;
  readonly orderedColumns: readonly SubSheetColumnEntry[];
  readonly maxColIndex: number;
  readonly rows: ReadonlyArray<{
    readonly rowNumber: number;
    readonly postId: string;
    readonly postUrl: string;
    readonly cells?: ReadonlyArray<readonly [number, string, string]>;
  }>;
}

export function buildPreviewPlanManifest(plan: SubSheetWritePlan): PreviewPlanManifest {
  const appendPostIds = plan.plannedAppends.map((r) => r.postId).sort();
  const updateKeys = plan.plannedUpdates
    .map((u) => `${u.postId}\u0001${u.sheetRowNumber}\u0001${u.columnKey}`)
    .sort();
  const conflictKeys = plan.conflicts
    .map(
      (c) => `${c.kind}\u0001${c.postId}\u0001${c.sheetRowNumber ?? ''}\u0001${c.columnKey ?? ''}`,
    )
    .sort();
  const operationKinds: PreviewPlanOperationKind[] = [];
  if (appendPostIds.length > 0) operationKinds.push('append');
  if (updateKeys.length > 0) operationKinds.push('update');
  if (operationKinds.length === 0) operationKinds.push('noop');
  return {
    version: 1,
    operationKinds,
    appendPostIds,
    updateKeys,
    conflictKeys,
    skippedUnchangedCount: plan.skippedUnchangedCount,
  };
}

export function serializeSubSheetSnapshotForPlan(params: {
  readonly snapshot: StrictSubSheetSnapshot;
  readonly duplicatePolicy: DuplicateRowPolicy;
  readonly candidatePosts: readonly UnifiedPostRecord[];
  readonly platform: PostPlatform;
}): SerializedSubSheetSnapshotForPlan {
  const { snapshot, duplicatePolicy, candidatePosts, platform } = params;
  const candidateExactKeys = new Set(
    candidatePosts.map((p) => exactPostIdentityKey(platform, p.postId)).filter((k) => k.length > 0),
  );
  const includeAllCells = duplicatePolicy !== 'skip' && snapshot.rowsByNumber.size <= 250;
  const rows: Array<{
    readonly rowNumber: number;
    readonly postId: string;
    readonly postUrl: string;
    readonly cells?: ReadonlyArray<readonly [number, string, string]>;
  }> = [];
  const rowNumbers = [...snapshot.rowsByNumber.keys()].sort((a, b) => a - b);
  for (const rowNumber of rowNumbers) {
    const row = snapshot.rowsByNumber.get(rowNumber);
    if (!row) continue;
    const needCells =
      duplicatePolicy !== 'skip' &&
      (includeAllCells || (row.exactIdKey.length > 0 && candidateExactKeys.has(row.exactIdKey)));
    let cells: Array<readonly [number, string, string]> | undefined;
    if (needCells) {
      cells = [];
      for (const col of snapshot.orderedColumns) {
        const c = row.cellsByCol.get(col.colIndex);
        if (c && (c.formatted.length > 0 || c.formula.length > 0)) {
          cells.push([col.colIndex, c.formatted, c.formula]);
        }
      }
    }
    rows.push({
      rowNumber: row.rowNumber,
      postId: row.postId,
      postUrl: row.postUrl,
      ...(cells ? { cells } : {}),
    });
  }
  return {
    version: 1,
    spreadsheetId: snapshot.spreadsheetId,
    sheetGid: snapshot.sheetGid,
    sheetTitle: snapshot.sheetTitle,
    rowCount: snapshot.rowCount,
    columnCount: snapshot.columnCount,
    dataStartRow: snapshot.dataStartRow,
    lastPopulatedRow: snapshot.lastPopulatedRow,
    headers: [...snapshot.headers],
    headerSignature: snapshot.headerSignature,
    orderedColumns: snapshot.orderedColumns.map((c) => ({ ...c })),
    maxColIndex: snapshot.maxColIndex,
    rows,
  };
}

export function deserializeSubSheetSnapshotForPlan(
  raw: SerializedSubSheetSnapshotForPlan,
  platform: PostPlatform,
): StrictSubSheetSnapshot {
  const columnsByKey = new Map<ExportColumnKey, SubSheetColumnEntry>();
  for (const col of raw.orderedColumns) {
    columnsByKey.set(col.key, col);
  }
  const rowsByNumber = new Map<number, SubSheetRowSnapshot>();
  const exactIdCounts = new Map<string, number>();
  const rowsByNormUrl = new Map<string, SubSheetRowSnapshot[]>();
  for (const r of raw.rows) {
    const cellsByCol = new Map<number, SubSheetCellSnapshot>();
    if (r.cells) {
      for (const [colIndex, formatted, formula] of r.cells) {
        cellsByCol.set(colIndex, { formatted, formula });
      }
    }
    const postId = r.postId.trim();
    const exactIdKey = exactPostIdentityKey(platform, postId);
    const postUrl = r.postUrl.trim();
    const normUrl = normalizeUrlForCandidateCheck(postUrl);
    const snap: SubSheetRowSnapshot = {
      rowNumber: r.rowNumber,
      postId,
      exactIdKey,
      postUrl,
      normUrl,
      cellsByCol,
    };
    rowsByNumber.set(r.rowNumber, snap);
    if (exactIdKey) {
      exactIdCounts.set(exactIdKey, (exactIdCounts.get(exactIdKey) ?? 0) + 1);
    }
    if (normUrl) {
      const list = rowsByNormUrl.get(normUrl) ?? [];
      list.push(snap);
      rowsByNormUrl.set(normUrl, list);
    }
  }
  const uniqueRowByExactId = new Map<string, SubSheetRowSnapshot>();
  for (const row of rowsByNumber.values()) {
    if (row.exactIdKey && exactIdCounts.get(row.exactIdKey) === 1) {
      uniqueRowByExactId.set(row.exactIdKey, row);
    }
  }
  return {
    spreadsheetId: raw.spreadsheetId,
    sheetGid: raw.sheetGid,
    sheetTitle: raw.sheetTitle,
    rowCount: raw.rowCount,
    columnCount: raw.columnCount,
    dataStartRow: raw.dataStartRow,
    lastPopulatedRow: raw.lastPopulatedRow,
    headers: raw.headers,
    headerSignature: raw.headerSignature,
    columnsByKey,
    ambiguousColumnKeys: new Set<ExportColumnKey>(),
    orderedColumns: raw.orderedColumns,
    extraMirrorCols: { topicCategory: -1, reviewNotes: -1 },
    maxColIndex: raw.maxColIndex,
    rowsByNumber,
    exactIdCounts,
    uniqueRowByExactId,
    rowsByNormUrl,
    uniqueExactPostCount: exactIdCounts.size,
  };
}

export interface TargetedCellWriteRequestItem {
  readonly sheetRowNumber: number;
  readonly expectedPostId: string;
  readonly columnKey: ExportColumnKey;
  readonly nextValue: string;
  readonly allowFormula?: boolean;
}

export interface TargetedCellWritePlanResult {
  readonly requiresRePreview: boolean;
  readonly plannedUpdates: readonly PlannedCellDiffItem[];
  readonly oversizeCells: readonly PlannedOversizeCellItem[];
  readonly conflicts: readonly WriteConflictItem[];
}

/**
 * Plans surgical updates to explicitly targeted rows & columns (used for Stage 2A Acceptance Test #1:
 * verifies exact row identities so inserting/sorting rows after preview forces re-preview).
 */
export function planTargetedCellsWrite(params: {
  readonly snapshot: StrictSubSheetSnapshot;
  readonly targets: readonly TargetedCellWriteRequestItem[];
  readonly accountScope: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly platform: PostPlatform;
}): TargetedCellWritePlanResult {
  const { snapshot, targets, accountScope, pageId, subBindingSignature, platform } = params;
  const plannedUpdates: PlannedCellDiffItem[] = [];
  const oversizeCells: PlannedOversizeCellItem[] = [];
  const conflicts: WriteConflictItem[] = [];
  let requiresRePreview = false;

  for (const t of targets) {
    const col = snapshot.columnsByKey.get(t.columnKey);
    if (!col) {
      requiresRePreview = true;
      conflicts.push({
        kind: 'HEADER_CHANGED',
        postId: t.expectedPostId,
        postUrl: '',
        sheetRowNumber: t.sheetRowNumber,
        columnKey: t.columnKey,
        message: `目标列「${t.columnKey}」不存在或表头已变化，请重新预览`,
      });
      continue;
    }

    const row = snapshot.rowsByNumber.get(t.sheetRowNumber);
    if (!row || row.postId !== t.expectedPostId.trim()) {
      requiresRePreview = true;
      conflicts.push({
        kind: 'ROW_IDENTITY_CHANGED',
        postId: t.expectedPostId,
        postUrl: row?.postUrl ?? '',
        sheetRowNumber: t.sheetRowNumber,
        columnKey: t.columnKey,
        columnHeader: col.header,
        message: `第 ${t.sheetRowNumber} 行身份已变化（预期「${t.expectedPostId}」，当前「${row?.postId ?? '空行'}」），可能发生了插行或排序，要求重新预览`,
      });
      continue;
    }

    const exactKey = exactPostIdentityKey(platform, row.postId);
    if (!exactKey || (snapshot.exactIdCounts.get(exactKey) ?? 0) !== 1) {
      conflicts.push({
        kind: 'DUPLICATE_SHEET_ID',
        postId: row.postId,
        postUrl: row.postUrl,
        sheetRowNumber: row.rowNumber,
        columnKey: t.columnKey,
        columnHeader: col.header,
        message: `第 ${row.rowNumber} 行贴文 ID「${row.postId}」不唯一，拒绝写入`,
      });
      continue;
    }

    const currentCell = row.cellsByCol.get(col.colIndex) ?? { formatted: '', formula: '' };
    if (isCellFormulaProtected(currentCell) && !t.allowFormula) {
      conflicts.push({
        kind: 'FORMULA_CELL_PROTECTED',
        postId: row.postId,
        postUrl: row.postUrl,
        sheetRowNumber: row.rowNumber,
        columnKey: col.key,
        columnHeader: col.header,
        message: `第 ${row.rowNumber} 行「${col.header}」包含公式，默认保留原值并标记冲突`,
      });
      continue;
    }

    const sourceRecordId = buildStableUniqueSourceRecordId({
      accountScope,
      pageId,
      subBindingSignature,
      platform,
      exactPostId: row.postId,
    });

    if (t.nextValue.length > MAX_SAFE_CELL_CHARS) {
      oversizeCells.push({
        postId: row.postId,
        sourceRecordId,
        sheetRowNumber: row.rowNumber,
        columnKey: col.key,
        columnHeader: col.header,
        colIndex: col.colIndex,
        operationKind: 'update',
        fullValue: t.nextValue,
        charLength: t.nextValue.length,
        baselineFormatted: currentCell.formatted,
        baselineFormula: currentCell.formula,
      });
      continue;
    }

    const isExplicitFormula = Boolean(t.allowFormula) && t.nextValue.trim().startsWith('=');
    plannedUpdates.push({
      postId: row.postId,
      sourceRecordId,
      sheetRowNumber: row.rowNumber,
      columnKey: col.key,
      columnHeader: col.header,
      colIndex: col.colIndex,
      baselineFormatted: currentCell.formatted,
      baselineFormula: currentCell.formula,
      nextValue: t.nextValue,
      valueInputOption: isExplicitFormula ? 'USER_ENTERED' : 'RAW',
    });
  }

  return {
    requiresRePreview,
    plannedUpdates,
    oversizeCells,
    conflicts,
  };
}

export interface PreCommitVerificationResult {
  readonly headerChanged: boolean;
  readonly rowIdentityChanged: boolean;
  readonly approvedUpdates: readonly PlannedCellDiffItem[];
  readonly approvedAppends: readonly PlannedAppendRowItem[];
  readonly conflicts: readonly WriteConflictItem[];
}

/**
 * Re-verifies full live snapshot right before committing writes:
 * catches header edits, inserted/sorted rows, human cell edits, formula cells (even formatted=""),
 * and newly introduced duplicate IDs or URL collisions.
 */
export function verifyPreCommitSnapshot(params: {
  readonly previewHeaderSignature: string;
  readonly liveSnapshot: StrictSubSheetSnapshot;
  readonly platform: PostPlatform;
  readonly plannedUpdates: readonly PlannedCellDiffItem[];
  readonly plannedAppends: readonly PlannedAppendRowItem[];
}): PreCommitVerificationResult {
  const { previewHeaderSignature, liveSnapshot, platform, plannedUpdates, plannedAppends } = params;
  const conflicts: WriteConflictItem[] = [];

  if (liveSnapshot.headerSignature !== previewHeaderSignature) {
    conflicts.push({
      kind: 'HEADER_CHANGED',
      postId: '',
      postUrl: '',
      sheetRowNumber: 1,
      message: '提交前检测到子表表头已变化，已停止本次写入，请重新预览',
    });
    return {
      headerChanged: true,
      rowIdentityChanged: false,
      approvedUpdates: [],
      approvedAppends: [],
      conflicts,
    };
  }

  let rowIdentityChanged = false;
  const approvedUpdates: PlannedCellDiffItem[] = [];

  for (const upd of plannedUpdates) {
    const liveRow = liveSnapshot.rowsByNumber.get(upd.sheetRowNumber);
    if (!liveRow || liveRow.postId !== upd.postId) {
      rowIdentityChanged = true;
      conflicts.push({
        kind: 'ROW_IDENTITY_CHANGED',
        postId: upd.postId,
        postUrl: liveRow?.postUrl ?? '',
        sheetRowNumber: upd.sheetRowNumber,
        columnKey: upd.columnKey,
        columnHeader: upd.columnHeader,
        message: `提交前核对发现第 ${upd.sheetRowNumber} 行贴文 ID 已变化（预期「${upd.postId}」，当前「${liveRow?.postId ?? '空行'}」），已停止该行更新并要求重新预览`,
      });
      continue;
    }

    const exactKey = exactPostIdentityKey(platform, upd.postId);
    if (!exactKey || (liveSnapshot.exactIdCounts.get(exactKey) ?? 0) !== 1) {
      conflicts.push({
        kind: 'DUPLICATE_SHEET_ID',
        postId: upd.postId,
        postUrl: liveRow.postUrl,
        sheetRowNumber: upd.sheetRowNumber,
        columnKey: upd.columnKey,
        columnHeader: upd.columnHeader,
        message: `提交前发现精确 ID「${upd.postId}」在子表中不再唯一，已跳过写入`,
      });
      continue;
    }

    const liveCell = liveRow.cellsByCol.get(upd.colIndex) ?? { formatted: '', formula: '' };
    if (isCellFormulaProtected(liveCell) && upd.valueInputOption !== 'USER_ENTERED') {
      conflicts.push({
        kind: 'FORMULA_CELL_PROTECTED',
        postId: upd.postId,
        postUrl: liveRow.postUrl,
        sheetRowNumber: upd.sheetRowNumber,
        columnKey: upd.columnKey,
        columnHeader: upd.columnHeader,
        message: `提交前发现第 ${upd.sheetRowNumber} 行「${upd.columnHeader}」含公式，默认保留原值并标记冲突`,
      });
      continue;
    }

    if (liveCell.formatted !== upd.baselineFormatted || liveCell.formula !== upd.baselineFormula) {
      conflicts.push({
        kind: 'CELL_CHANGED_CONFLICT',
        postId: upd.postId,
        postUrl: liveRow.postUrl,
        sheetRowNumber: upd.sheetRowNumber,
        columnKey: upd.columnKey,
        columnHeader: upd.columnHeader,
        message: `提交前发现第 ${upd.sheetRowNumber} 行「${upd.columnHeader}」完整原值已被修改，默认保留当前表格原值并标记冲突`,
      });
      continue;
    }

    approvedUpdates.push(upd);
  }

  const approvedAppends: PlannedAppendRowItem[] = [];
  for (const app of plannedAppends) {
    const exactKey = exactPostIdentityKey(platform, app.postId);
    if (!exactKey) continue;
    if ((liveSnapshot.exactIdCounts.get(exactKey) ?? 0) > 0) {
      // Already present in sheet (e.g. from another run); skip duplicate append cleanly
      continue;
    }
    const normUrl = normalizeUrlForCandidateCheck(app.postUrl);
    if (normUrl && (liveSnapshot.rowsByNormUrl.get(normUrl)?.length ?? 0) > 0) {
      conflicts.push({
        kind: 'URL_CANDIDATE_REVIEW',
        postId: app.postId,
        postUrl: app.postUrl,
        sheetRowNumber: liveSnapshot.rowsByNormUrl.get(normUrl)?.[0]?.rowNumber ?? null,
        message: `提交前发现待追加贴文「${app.postId}」与现有行链接冲突，已转入待核对`,
      });
      continue;
    }
    approvedAppends.push(app);
  }

  return {
    headerChanged: false,
    rowIdentityChanged,
    approvedUpdates,
    approvedAppends,
    conflicts,
  };
}
