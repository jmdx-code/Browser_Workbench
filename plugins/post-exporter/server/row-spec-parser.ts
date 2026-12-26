import type { BackfillFieldGroup } from './library-backfill-schema.js';
import type {
  ExpectedRowIdentity,
  LibraryPageRecord,
  LibraryPostRecord,
  RowIdentityChange,
  RowIdentitySnapshot,
  RowSpecPrecheckSummary,
} from './library-types.js';

export interface ParsedRowSpec {
  readonly rowNumbers: readonly number[];
  readonly rejectedHeaderRowNumbers: readonly number[];
  readonly invalidTokens: readonly string[];
}

const MAX_RANGE_SPAN = 2000;
const MAX_TOTAL_ROWS = 2000;

export function parseDiscreteRowSpec(rawSpec: string, minDataRow = 2): ParsedRowSpec {
  const tokens = rawSpec
    .split(/[\s,，;；、\n\r]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const accepted = new Set<number>();
  const rejectedHeader = new Set<number>();
  const invalidTokens: string[] = [];

  for (const token of tokens) {
    const rangeMatch = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token);
    if (rangeMatch?.[1] && rangeMatch[2]) {
      const a = Number.parseInt(rangeMatch[1], 10);
      const b = Number.parseInt(rangeMatch[2], 10);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0) {
        invalidTokens.push(token);
        continue;
      }
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      if (end - start + 1 > MAX_RANGE_SPAN) {
        invalidTokens.push(`${token}(单段超过${MAX_RANGE_SPAN}行)`);
        continue;
      }
      for (let r = start; r <= end; r += 1) {
        if (r < minDataRow) {
          rejectedHeader.add(r);
        } else if (accepted.size < MAX_TOTAL_ROWS) {
          accepted.add(r);
        }
      }
      continue;
    }

    if (/^\d+$/.test(token)) {
      const n = Number.parseInt(token, 10);
      if (!Number.isSafeInteger(n) || n <= 0) {
        invalidTokens.push(token);
        continue;
      }
      if (n < minDataRow) {
        rejectedHeader.add(n);
      } else if (accepted.size < MAX_TOTAL_ROWS) {
        accepted.add(n);
      }
      continue;
    }

    invalidTokens.push(token);
  }

  return {
    rowNumbers: [...accepted].sort((a, b) => a - b),
    rejectedHeaderRowNumbers: [...rejectedHeader].sort((a, b) => a - b),
    invalidTokens,
  };
}

export function buildReadOnlyBackfillPrecheck(params: {
  readonly page: LibraryPageRecord;
  readonly pagePosts: readonly LibraryPostRecord[];
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly expectedRowIdentities?: readonly ExpectedRowIdentity[];
}): RowSpecPrecheckSummary {
  const { page, pagePosts, mode, selectedPostRowIds, rowSpec, fieldGroup, expectedRowIdentities } =
    params;
  const byRow = new Map<number, LibraryPostRecord>();
  const byId = new Map<string, LibraryPostRecord>();
  for (const post of pagePosts) {
    byRow.set(post.sheetRowNumber, post);
    byId.set(post.id, post);
  }

  const actionableRowNumbers: number[] = [];
  const skippedCompleteRowNumbers: number[] = [];
  const skippedNotApplicableRowNumbers: number[] = [];
  const duplicateConflictRowNumbers: number[] = [];
  const unreliableIdentityRowNumbers: number[] = [];
  const missingUrlOrIdRowNumbers: number[] = [];
  const missingOrStaleSelectedIds: string[] = [];
  const unloadedRowNumbers: number[] = [];
  const rowIdentitySnapshots: RowIdentitySnapshot[] = [];
  const identityChangedRows: RowIdentityChange[] = [];
  let rejectedHeaderRowNumbers: readonly number[] = [];
  let invalidTokens: readonly string[] = [];

  let targetPosts: LibraryPostRecord[] = [];
  let requestedCount = 0;

  if (mode === 'spec') {
    const parsed = parseDiscreteRowSpec(rowSpec, 2);
    rejectedHeaderRowNumbers = parsed.rejectedHeaderRowNumbers;
    invalidTokens = parsed.invalidTokens;
    requestedCount = parsed.rowNumbers.length + parsed.rejectedHeaderRowNumbers.length;

    const expectedByRow = new Map<number, ExpectedRowIdentity>();
    if (expectedRowIdentities) {
      for (const exp of expectedRowIdentities) {
        expectedByRow.set(exp.rowNumber, exp);
      }
    }

    for (const rowNum of parsed.rowNumbers) {
      const hit = byRow.get(rowNum);
      if (!hit) {
        unloadedRowNumbers.push(rowNum);
        const exp = expectedByRow.get(rowNum);
        if (exp) {
          identityChangedRows.push({
            rowNumber: rowNum,
            expectedPostId: exp.postId,
            currentPostId: '',
            expectedSourceRecordId: exp.sourceRecordId,
            currentSourceRecordId: '',
          });
        }
      } else {
        targetPosts.push(hit);
        rowIdentitySnapshots.push({
          rowNumber: hit.sheetRowNumber,
          postId: hit.postId,
          sourceRecordId: hit.id,
          rowFingerprint: hit.rowFingerprint,
        });
        const exp = expectedByRow.get(rowNum);
        if (exp && (exp.sourceRecordId !== hit.id || exp.postId !== hit.postId)) {
          identityChangedRows.push({
            rowNumber: rowNum,
            expectedPostId: exp.postId,
            currentPostId: hit.postId,
            expectedSourceRecordId: exp.sourceRecordId,
            currentSourceRecordId: hit.id,
          });
        }
      }
    }
  } else {
    const uniqueIds = [...new Set(selectedPostRowIds)];
    requestedCount = uniqueIds.length;
    for (const id of uniqueIds) {
      const hit = byId.get(id);
      if (hit) {
        targetPosts.push(hit);
        rowIdentitySnapshots.push({
          rowNumber: hit.sheetRowNumber,
          postId: hit.postId,
          sourceRecordId: hit.id,
          rowFingerprint: hit.rowFingerprint,
        });
      } else {
        missingOrStaleSelectedIds.push(id);
      }
    }
    targetPosts = targetPosts.sort((a, b) => a.sheetRowNumber - b.sheetRowNumber);
  }

  let audioActionableCount = 0;
  let zhActionableCount = 0;

  for (const post of targetPosts) {
    if (!post.postUrl.trim() && !post.postId.trim()) {
      missingUrlOrIdRowNumbers.push(post.sheetRowNumber);
      continue;
    }
    if (
      post.matchStatus === 'ambiguous_duplicate' ||
      post.isDuplicateRow ||
      post.duplicateGroupSize > 1
    ) {
      duplicateConflictRowNumbers.push(post.sheetRowNumber);
      continue;
    }
    if (post.matchStatus === 'unreliable_no_id' || post.identityKind !== 'exact_id') {
      unreliableIdentityRowNumbers.push(post.sheetRowNumber);
      continue;
    }

    const needsAudio = post.audioState === 'missing';
    const audioNotApplicable = post.audioState === 'not_applicable';
    const needsZh =
      !post.hasZhCopy && (post.contentText.trim().length > 0 || post.ocrText.trim().length > 0);
    const needsOcr =
      (post.ocrText.trim().length === 0 || post.ocrTextZh.trim().length === 0) &&
      (post.imageUrl.trim().length > 0 || post.ocrText.trim().length > 0);

    if (fieldGroup === 'audio') {
      if (needsAudio) {
        actionableRowNumbers.push(post.sheetRowNumber);
        audioActionableCount += 1;
      } else if (audioNotApplicable) {
        skippedNotApplicableRowNumbers.push(post.sheetRowNumber);
      } else {
        skippedCompleteRowNumbers.push(post.sheetRowNumber);
      }
      continue;
    }

    if (fieldGroup === 'zh') {
      if (needsZh) {
        actionableRowNumbers.push(post.sheetRowNumber);
        zhActionableCount += 1;
      } else {
        skippedCompleteRowNumbers.push(post.sheetRowNumber);
      }
      continue;
    }

    if (fieldGroup === 'ocr') {
      if (needsOcr) {
        actionableRowNumbers.push(post.sheetRowNumber);
        zhActionableCount += 1;
      } else {
        skippedCompleteRowNumbers.push(post.sheetRowNumber);
      }
      continue;
    }

    if (needsAudio || needsZh || (fieldGroup === 'all' && needsOcr)) {
      actionableRowNumbers.push(post.sheetRowNumber);
      if (needsAudio) audioActionableCount += 1;
      if (needsZh || (fieldGroup === 'all' && needsOcr)) zhActionableCount += 1;
    } else {
      skippedCompleteRowNumbers.push(post.sheetRowNumber);
    }
  }

  const summaryFieldGroup: RowSpecPrecheckSummary['fieldGroup'] =
    fieldGroup === 'audio' || fieldGroup === 'zh' || fieldGroup === 'both' ? fieldGroup : 'both';

  return {
    readOnlyPreviewOnly: true,
    pageId: page.id,
    pageName: page.pageName || page.pageNameZh || `第 ${page.sheetRowNumber} 行`,
    subSheetTitle: page.subSheetTitle || '未读取子表',
    fieldGroup: summaryFieldGroup,
    requestedCount,
    matchedCount: targetPosts.length,
    actionableRowNumbers,
    skippedCompleteRowNumbers,
    skippedNotApplicableRowNumbers,
    duplicateConflictRowNumbers,
    unreliableIdentityRowNumbers,
    missingUrlOrIdRowNumbers,
    missingOrStaleSelectedIds,
    unloadedRowNumbers,
    rejectedHeaderRowNumbers,
    invalidTokens,
    rowIdentitySnapshots,
    identityChangedRows,
    requiresReconfirmation: identityChangedRows.length > 0,
    audioActionableCount,
    zhActionableCount,
  };
}
