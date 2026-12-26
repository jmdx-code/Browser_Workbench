import { randomUUID } from 'node:crypto';
import type { PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { normalizeHeaderText } from '../../_shared/sheets-kit.js';
import {
  buildBackfillTargetDescriptor,
  checkColumnMappingForFieldGroup,
  isAudioApplicableForBackfill,
  isCellStrictlyBlank,
  isValidBackfillPostUrl,
  type SparseBackfillRowSnapshot,
  type SparseBackfillSheetSnapshot,
} from './library-backfill-reader.js';
import {
  BACKFILL_WRITABLE_COLUMN_KEYS,
  GENERATED_OCR_SOURCE_SENTINEL,
  GENERATED_TRANSCRIPT_SOURCE_SENTINEL,
  buildBackfillConfirmationSummary,
  computeAudioSourceFingerprint,
  computeBackfillOptionsFingerprint,
  computeSourceTextFingerprint,
  type BackfillFieldGroup,
  type BackfillFieldKey,
  type BackfillPlannedFieldSpec,
  type BackfillPreviewRowItem,
  type BackfillPreviewSummary,
  type BackfillResultRecord,
  type BackfillServiceOptions,
  type BackfillTargetColumnKey,
  type BackfillTargetRecord,
  type StagedBackfillPlanPayload,
} from './library-backfill-schema.js';
import { buildStableUniqueSourceRecordId } from './library-store-schema.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibraryPostRecord,
} from './library-types.js';
import { isCellFormulaProtected } from './library-write-planner.js';
import {
  PREVIEW_EXPIRY_MS,
  exactPostIdentityKey,
  type WriteConflictItem,
} from './library-write-schema.js';
import { parseDiscreteRowSpec } from './row-spec-parser.js';

export function buildTargetedBackfillPlan(params: {
  readonly batchId: string;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly pagePosts: readonly LibraryPostRecord[];
  readonly snapshot: SparseBackfillSheetSnapshot;
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
  readonly serviceOptions: BackfillServiceOptions;
  readonly previewSheetsReadCount: number;
  readonly metricsSource: 'http_actual' | 'estimated' | 'unavailable';
  readonly nowMs: number;
}): {
  readonly preview: BackfillPreviewSummary;
  readonly stagedPlan: StagedBackfillPlanPayload;
} {
  const {
    batchId,
    accountScope,
    directory,
    page,
    masterSheetGid,
    pagePosts,
    snapshot,
    mode,
    selectedPostRowIds,
    rowSpec,
    fieldGroup,
    serviceOptions,
    previewSheetsReadCount,
    metricsSource,
    nowMs,
  } = params;

  const target = buildBackfillTargetDescriptor({ directory, page, masterSheetGid, snapshot });
  const optionsFingerprint = computeBackfillOptionsFingerprint({
    pageId: page.id,
    mode,
    selectedPostRowIds,
    rowSpec,
    fieldGroup,
    serviceOptions,
  });

  const colCheck = checkColumnMappingForFieldGroup(snapshot, fieldGroup);
  const contentCol = snapshot.columnsByKey.get('contentText');
  const contentZhCol = snapshot.columnsByKey.get('contentTextTranslated');
  const ocrCol = snapshot.columnsByKey.get('ocrText');
  const ocrZhCol = snapshot.columnsByKey.get('ocrTextTranslated');
  const audioCol = snapshot.columnsByKey.get('audioText');
  const audioZhCol = snapshot.columnsByKey.get('audioTextTranslated');
  const minLikesForAudio = Math.max(0, Math.trunc(serviceOptions.minLikesForAudio ?? 0));
  const localByExactId = new Map<string, LibraryPostRecord>();
  for (const post of pagePosts) {
    const key = exactPostIdentityKey(page.platform, post.postId);
    if (key && !localByExactId.has(key)) {
      localByExactId.set(key, post);
    }
  }

  const rows: BackfillPreviewRowItem[] = [];
  const targets: BackfillPlannedFieldSpec[] = [];
  const actionableRowNumbers: number[] = [];
  const unloadedRowNumbers: number[] = [];
  const missingOrStaleSelectedIds: string[] = [];
  let rejectedHeaderRowNumbers: readonly number[] = [];
  let invalidTokens: readonly string[] = [];
  let selectedCount = 0;
  let matchedCount = 0;
  let actionablePostCount = 0;
  let audioProcessCount = 0;
  let audioTranscribeCount = 0;
  let audioTranslateCount = 0;
  let zhTranslateCount = 0;
  let ocrProcessCount = 0;
  let ocrExtractCount = 0;
  let ocrTranslateCount = 0;
  let skippedBelowMinLikesCount = 0;
  let plannedCellCount = 0;
  let skippedCompleteCount = 0;
  let skippedNotApplicableCount = 0;
  let rejectedCount = 0;

  interface CandidateEntry {
    readonly rowNumber: number | null;
    readonly sourceRecordId: string;
    readonly localPost: LibraryPostRecord | null;
    readonly liveRow: SparseBackfillRowSnapshot | null;
    readonly preRejectStatus?: BackfillPreviewRowItem['status'];
    readonly preRejectReason?: string;
  }

  const candidates: CandidateEntry[] = [];

  if (mode === 'spec') {
    const parsed = parseDiscreteRowSpec(rowSpec, snapshot.dataStartRow);
    rejectedHeaderRowNumbers = parsed.rejectedHeaderRowNumbers;
    invalidTokens = parsed.invalidTokens;
    selectedCount = parsed.rowNumbers.length + parsed.rejectedHeaderRowNumbers.length;

    for (const hdrRow of parsed.rejectedHeaderRowNumbers) {
      candidates.push({
        rowNumber: hdrRow,
        sourceRecordId: '',
        localPost: null,
        liveRow: null,
        preRejectStatus: 'rejected_header',
        preRejectReason: `第 ${hdrRow} 行为表头行，禁止回填`,
      });
    }
    for (const rowNum of parsed.rowNumbers) {
      const liveRow = snapshot.rowsByNumber.get(rowNum) ?? null;
      if (!liveRow || !liveRow.anyNonEmpty) {
        unloadedRowNumbers.push(rowNum);
        candidates.push({
          rowNumber: rowNum,
          sourceRecordId: '',
          localPost: null,
          liveRow: null,
          preRejectStatus: 'unloaded',
          preRejectReason: `第 ${rowNum} 行不存在或为空行，未入队`,
        });
      } else {
        const stableId =
          liveRow.exactIdKey && snapshot.exactIdCounts.get(liveRow.exactIdKey) === 1
            ? buildStableUniqueSourceRecordId({
                accountScope,
                pageId: page.id,
                subBindingSignature: page.subBindingSignature,
                platform: page.platform,
                exactPostId: liveRow.postId,
              })
            : '';
        const matchedLocal = liveRow.exactIdKey
          ? (localByExactId.get(liveRow.exactIdKey) ?? null)
          : null;
        candidates.push({
          rowNumber: rowNum,
          sourceRecordId: stableId,
          localPost: matchedLocal,
          liveRow,
        });
      }
    }
  } else {
    const uniqueIds = [...new Set(selectedPostRowIds)];
    selectedCount = uniqueIds.length;
    const localById = new Map(pagePosts.map((p) => [p.id, p]));
    const resolvedEntries: CandidateEntry[] = [];

    for (const id of uniqueIds) {
      const local = localById.get(id);
      if (!local) {
        missingOrStaleSelectedIds.push(id);
        resolvedEntries.push({
          rowNumber: null,
          sourceRecordId: id,
          localPost: null,
          liveRow: null,
          preRejectStatus: 'unloaded',
          preRejectReason: '该选中项不在当前专页索引中或已失效',
        });
        continue;
      }
      if (
        local.matchStatus === 'ambiguous_duplicate' ||
        local.isDuplicateRow ||
        local.duplicateGroupSize > 1
      ) {
        resolvedEntries.push({
          rowNumber: local.sheetRowNumber,
          sourceRecordId: local.id,
          localPost: local,
          liveRow: null,
          preRejectStatus: 'conflict_duplicate',
          preRejectReason: '该贴文 ID 存在重复行冲突，禁止回填',
        });
        continue;
      }
      if (local.identityKind !== 'exact_id' || !local.postId.trim()) {
        resolvedEntries.push({
          rowNumber: local.sheetRowNumber,
          sourceRecordId: local.id,
          localPost: local,
          liveRow: null,
          preRejectStatus: 'conflict_unreliable_id',
          preRejectReason: '缺失可靠贴文 ID，禁止回填',
        });
        continue;
      }
      const exactKey = exactPostIdentityKey(page.platform, local.postId);
      const dupCount = exactKey ? (snapshot.exactIdCounts.get(exactKey) ?? 0) : 0;
      if (dupCount > 1) {
        resolvedEntries.push({
          rowNumber: local.sheetRowNumber,
          sourceRecordId: local.id,
          localPost: local,
          liveRow: null,
          preRejectStatus: 'conflict_duplicate',
          preRejectReason: `子表中贴文 ID「${local.postId}」存在 ${dupCount} 条重复行，禁止回填`,
        });
        continue;
      }
      const liveRowNum = exactKey ? snapshot.uniqueRowNumByExactId.get(exactKey) : undefined;
      const liveRow =
        liveRowNum !== undefined ? (snapshot.rowsByNumber.get(liveRowNum) ?? null) : null;
      if (!liveRow || !liveRow.anyNonEmpty) {
        if (local.sheetRowNumber > 0) unloadedRowNumbers.push(local.sheetRowNumber);
        resolvedEntries.push({
          rowNumber: local.sheetRowNumber,
          sourceRecordId: local.id,
          localPost: local,
          liveRow: null,
          preRejectStatus: 'unloaded',
          preRejectReason: `实时子表中未找到贴文 ID「${local.postId}」（可能已删除或修改）`,
        });
        continue;
      }
      resolvedEntries.push({
        rowNumber: liveRow.rowNumber,
        sourceRecordId: local.id,
        localPost: local,
        liveRow,
      });
    }

    resolvedEntries.sort((a, b) => (a.rowNumber ?? 999_999) - (b.rowNumber ?? 999_999));
    candidates.push(...resolvedEntries);
  }

  const pushRejected = (
    rowNumber: number | null,
    postId: string,
    sourceRecordId: string,
    postUrl: string,
    postType: string,
    shortCopy: string,
    status: BackfillPreviewRowItem['status'],
    skipReason: string,
  ) => {
    rejectedCount += 1;
    rows.push({
      rowNumber,
      postId,
      sourceRecordId,
      postUrl,
      postType,
      shortCopy,
      status,
      plannedFields: [],
      skipReason,
      needsAudioTranscribe: false,
      needsAudioTranslate: false,
      needsZhTranslate: false,
      plannedCellCount: 0,
    });
  };

  for (const cand of candidates) {
    if (cand.preRejectStatus) {
      pushRejected(
        cand.rowNumber,
        cand.localPost?.postId ?? '',
        cand.sourceRecordId,
        cand.localPost?.postUrl ?? '',
        cand.localPost?.postType ?? '',
        (cand.localPost?.contentTextZh || cand.localPost?.contentText || '').slice(0, 60),
        cand.preRejectStatus,
        cand.preRejectReason ?? '校验未通过',
      );
      continue;
    }

    const liveRow = cand.liveRow;
    if (!liveRow) continue;
    matchedCount += 1;

    const contentCell = contentCol ? liveRow.cellsByCol.get(contentCol.colIndex) : undefined;
    const contentZhCell = contentZhCol ? liveRow.cellsByCol.get(contentZhCol.colIndex) : undefined;
    const ocrCell = ocrCol ? liveRow.cellsByCol.get(ocrCol.colIndex) : undefined;
    const ocrZhCell = ocrZhCol ? liveRow.cellsByCol.get(ocrZhCol.colIndex) : undefined;
    const audioCell = audioCol ? liveRow.cellsByCol.get(audioCol.colIndex) : undefined;
    const audioZhCell = audioZhCol ? liveRow.cellsByCol.get(audioZhCol.colIndex) : undefined;

    const rawContent = contentCell?.formatted ?? '';
    const rawContentZh = contentZhCell?.formatted ?? '';
    const shortCopy = (rawContentZh || rawContent || liveRow.postId).trim().slice(0, 64);

    const effectiveLikesCount: number | null =
      liveRow.likesCount !== undefined && liveRow.likesCount !== null
        ? liveRow.likesCount
        : cand.localPost && Number.isFinite(cand.localPost.likesCount)
          ? cand.localPost.likesCount
          : null;
    const effectiveImageUrl = (liveRow.imageUrl ?? cand.localPost?.imageUrl ?? '').trim();

    const allGroupsBlocked =
      colCheck.globalDriftReason &&
      (fieldGroup === 'zh' ||
        fieldGroup === 'audio' ||
        fieldGroup === 'ocr' ||
        (fieldGroup === 'both' && Boolean(colCheck.zhColumnError && colCheck.audioColumnError)) ||
        (fieldGroup === 'all' &&
          Boolean(colCheck.zhColumnError && colCheck.audioColumnError && colCheck.ocrColumnError)));
    if (allGroupsBlocked && colCheck.globalDriftReason) {
      pushRejected(
        liveRow.rowNumber,
        liveRow.postId,
        cand.sourceRecordId,
        liveRow.postUrl,
        liveRow.postType,
        shortCopy,
        'conflict_column',
        colCheck.globalDriftReason,
      );
      continue;
    }

    if (!liveRow.postId || !liveRow.exactIdKey) {
      pushRejected(
        liveRow.rowNumber,
        '',
        cand.sourceRecordId,
        liveRow.postUrl,
        liveRow.postType,
        shortCopy,
        'conflict_unreliable_id',
        '缺失贴文 ID，拒绝入队',
      );
      continue;
    }

    const dupCount = snapshot.exactIdCounts.get(liveRow.exactIdKey) ?? 0;
    if (dupCount !== 1) {
      pushRejected(
        liveRow.rowNumber,
        liveRow.postId,
        cand.sourceRecordId,
        liveRow.postUrl,
        liveRow.postType,
        shortCopy,
        'conflict_duplicate',
        `子表存在 ${dupCount} 行重复贴文 ID「${liveRow.postId}」，禁止回填`,
      );
      continue;
    }

    if (!isValidBackfillPostUrl(liveRow.postUrl)) {
      pushRejected(
        liveRow.rowNumber,
        liveRow.postId,
        cand.sourceRecordId,
        liveRow.postUrl,
        liveRow.postType,
        shortCopy,
        'conflict_missing_url',
        '贴文链接缺失或格式无效，拒绝入队',
      );
      continue;
    }

    function isTranslatableSourceText(value: string): boolean {
      const trimmed = value.trim();
      return trimmed.length > 0 && trimmed !== '/';
    }

    const rowPlannedSpecs: BackfillPlannedFieldSpec[] = [];
    const rowPlannedFields: BackfillFieldKey[] = [];
    const notes: string[] = [];
    let hasFormulaConflict = false;
    let hasColumnConflict = false;
    let zhNotApplicable = false;
    let ocrNotApplicable = false;
    let audioNotApplicable = false;
    let zhAlreadyComplete = false;
    let ocrAlreadyComplete = false;
    let needsZhTranslate = false;
    let needsOcrExtract = false;
    let needsOcrTranslate = false;
    let needsAudioTranscribe = false;
    let needsAudioTranslate = false;

    const wantZh = fieldGroup === 'zh' || fieldGroup === 'both' || fieldGroup === 'all';
    const wantOcr = fieldGroup === 'ocr' || fieldGroup === 'all';
    const wantAudio = fieldGroup === 'audio' || fieldGroup === 'both' || fieldGroup === 'all';

    if (wantZh) {
      if (colCheck.zhColumnError || !contentZhCol) {
        hasColumnConflict = true;
        notes.push(colCheck.zhColumnError ?? '缺少中文文案目标列');
      } else if (isCellFormulaProtected(contentZhCell)) {
        hasFormulaConflict = true;
        notes.push('中文文案格含公式（含返回空字符串的公式），受保护不覆盖');
      } else if (!isCellStrictlyBlank(contentZhCell)) {
        zhAlreadyComplete = true;
        notes.push('中文文案已有内容，保留不动');
      } else if (!isTranslatableSourceText(rawContent)) {
        zhNotApplicable = true;
        notes.push('正文原文为空，无需翻译');
      } else {
        needsZhTranslate = true;
        rowPlannedFields.push('zh');
        rowPlannedSpecs.push({
          targetId: `bft_${randomUUID().slice(0, 12)}`,
          sheetRowNumber: liveRow.rowNumber,
          postId: liveRow.postId,
          sourceRecordId: cand.sourceRecordId,
          postUrl: liveRow.postUrl,
          postType: liveRow.postType,
          shortCopy,
          fieldKey: 'zh',
          columnKey: 'contentTextTranslated',
          columnHeader: contentZhCol.header,
          colIndex: contentZhCol.colIndex,
          sourceFingerprint: computeSourceTextFingerprint(rawContent),
          sourceTextSnapshot: rawContent,
          baselineFormatted: '',
          baselineFormula: '',
        });
      }
    }

    if (wantOcr) {
      if (colCheck.ocrColumnError || !ocrCol || !ocrZhCol) {
        hasColumnConflict = true;
        notes.push(colCheck.ocrColumnError ?? '缺少 OCR 目标列');
      } else if (isCellFormulaProtected(ocrZhCell)) {
        hasFormulaConflict = true;
        notes.push('OCR 译文格含公式（含返回空字符串的公式），受保护不覆盖');
      } else if (!isCellStrictlyBlank(ocrZhCell)) {
        ocrAlreadyComplete = true;
        notes.push('OCR 译文已有内容，保留不动');
      } else {
        const existingOcrText = ocrCell?.formatted ?? '';
        if (isTranslatableSourceText(existingOcrText)) {
          needsOcrTranslate = true;
          rowPlannedFields.push('ocr_zh');
          rowPlannedSpecs.push({
            targetId: `bft_${randomUUID().slice(0, 12)}`,
            sheetRowNumber: liveRow.rowNumber,
            postId: liveRow.postId,
            sourceRecordId: cand.sourceRecordId,
            postUrl: liveRow.postUrl,
            postType: liveRow.postType,
            shortCopy,
            fieldKey: 'ocr_zh',
            columnKey: 'ocrTextTranslated',
            columnHeader: ocrZhCol.header,
            colIndex: ocrZhCol.colIndex,
            sourceFingerprint: computeSourceTextFingerprint(existingOcrText),
            sourceTextSnapshot: existingOcrText,
            baselineFormatted: '',
            baselineFormula: '',
          });
          notes.push('复用已有图片 OCR，仅补 OCR 译文');
        } else if (existingOcrText.trim() === '/') {
          ocrNotApplicable = true;
          notes.push('OCR 原文为占位符 /，跳过 OCR 译文');
        } else if (isCellFormulaProtected(ocrCell)) {
          hasFormulaConflict = true;
          notes.push('OCR 原文格含公式（含返回空字符串的公式），受保护不覆盖');
        } else {
          const canOcrFallbackVideo = isAudioApplicableForBackfill({
            postType: liveRow.postType,
            postUrl: liveRow.postUrl,
          });
          const ocrSourceVal = effectiveImageUrl || (canOcrFallbackVideo ? liveRow.postUrl : '');
          if (!ocrSourceVal) {
            ocrNotApplicable = true;
            notes.push('无图片或视频封面，跳过 OCR');
          } else {
            needsOcrExtract = true;
            needsOcrTranslate = true;
            rowPlannedFields.push('ocr', 'ocr_zh');
            const ocrTargetId = `bft_${randomUUID().slice(0, 12)}`;
            const ocrSourceFp = computeSourceTextFingerprint(ocrSourceVal);
            rowPlannedSpecs.push(
              {
                targetId: ocrTargetId,
                sheetRowNumber: liveRow.rowNumber,
                postId: liveRow.postId,
                sourceRecordId: cand.sourceRecordId,
                postUrl: liveRow.postUrl,
                postType: liveRow.postType,
                shortCopy,
                fieldKey: 'ocr',
                columnKey: 'ocrText',
                columnHeader: ocrCol.header,
                colIndex: ocrCol.colIndex,
                sourceFingerprint: ocrSourceFp,
                sourceTextSnapshot: ocrSourceVal,
                dependsOnTargetId: null,
                baselineFormatted: '',
                baselineFormula: '',
              },
              {
                targetId: `bft_${randomUUID().slice(0, 12)}`,
                sheetRowNumber: liveRow.rowNumber,
                postId: liveRow.postId,
                sourceRecordId: cand.sourceRecordId,
                postUrl: liveRow.postUrl,
                postType: liveRow.postType,
                shortCopy,
                fieldKey: 'ocr_zh',
                columnKey: 'ocrTextTranslated',
                columnHeader: ocrZhCol.header,
                colIndex: ocrZhCol.colIndex,
                sourceFingerprint: ocrSourceFp,
                sourceTextSnapshot: '',
                dependsOnTargetId: ocrTargetId,
                baselineFormatted: '',
                baselineFormula: '',
              },
            );
          }
        }
      }
    }

    if (wantAudio) {
      const belowMinLikes =
        minLikesForAudio > 0 &&
        (effectiveLikesCount === null || effectiveLikesCount < minLikesForAudio);
      if (colCheck.audioColumnError || !audioCol || !audioZhCol) {
        hasColumnConflict = true;
        notes.push(colCheck.audioColumnError ?? '缺少音频目标列');
      } else if (belowMinLikes) {
        skippedBelowMinLikesCount += 1;
        audioNotApplicable = true;
        notes.push(`点赞 ${effectiveLikesCount ?? 0} 低于音频阈值 ${minLikesForAudio}`);
      } else if (isCellFormulaProtected(audioZhCell)) {
        hasFormulaConflict = true;
        notes.push('音频译文格含公式（含返回空字符串的公式），受保护不覆盖');
      } else if (!isCellStrictlyBlank(audioZhCell)) {
        notes.push('音频译文已有内容，保留不动');
      } else {
        const existingAudioText = audioCell?.formatted ?? '';
        if (isTranslatableSourceText(existingAudioText)) {
          needsAudioTranslate = true;
          rowPlannedFields.push('audio_zh');
          rowPlannedSpecs.push({
            targetId: `bft_${randomUUID().slice(0, 12)}`,
            sheetRowNumber: liveRow.rowNumber,
            postId: liveRow.postId,
            sourceRecordId: cand.sourceRecordId,
            postUrl: liveRow.postUrl,
            postType: liveRow.postType,
            shortCopy,
            fieldKey: 'audio_zh',
            columnKey: 'audioTextTranslated',
            columnHeader: audioZhCol.header,
            colIndex: audioZhCol.colIndex,
            sourceFingerprint: computeSourceTextFingerprint(existingAudioText),
            sourceTextSnapshot: existingAudioText,
            baselineFormatted: '',
            baselineFormula: '',
          });
          notes.push('复用已有音频转写，仅补音频译文');
        } else if (existingAudioText.trim() === '/') {
          audioNotApplicable = true;
          notes.push('音频转写为占位符 /，跳过音频译文');
        } else if (isCellFormulaProtected(audioCell)) {
          hasFormulaConflict = true;
          notes.push('音频转写格含公式（含返回空字符串的公式），受保护不覆盖');
        } else if (
          !isAudioApplicableForBackfill({ postType: liveRow.postType, postUrl: liveRow.postUrl })
        ) {
          audioNotApplicable = true;
          notes.push('无音轨 / 非视频贴文，跳过音频');
        } else {
          needsAudioTranscribe = true;
          needsAudioTranslate = true;
          rowPlannedFields.push('audio_transcript', 'audio_zh');
          const transcriptTargetId = `bft_${randomUUID().slice(0, 12)}`;
          const audioSourceFp = computeAudioSourceFingerprint(liveRow.postUrl, liveRow.postType);
          rowPlannedSpecs.push(
            {
              targetId: transcriptTargetId,
              sheetRowNumber: liveRow.rowNumber,
              postId: liveRow.postId,
              sourceRecordId: cand.sourceRecordId,
              postUrl: liveRow.postUrl,
              postType: liveRow.postType,
              shortCopy,
              fieldKey: 'audio_transcript',
              columnKey: 'audioText',
              columnHeader: audioCol.header,
              colIndex: audioCol.colIndex,
              sourceFingerprint: audioSourceFp,
              sourceTextSnapshot: liveRow.postUrl,
              dependsOnTargetId: null,
              baselineFormatted: '',
              baselineFormula: '',
            },
            {
              targetId: `bft_${randomUUID().slice(0, 12)}`,
              sheetRowNumber: liveRow.rowNumber,
              postId: liveRow.postId,
              sourceRecordId: cand.sourceRecordId,
              postUrl: liveRow.postUrl,
              postType: liveRow.postType,
              shortCopy,
              fieldKey: 'audio_zh',
              columnKey: 'audioTextTranslated',
              columnHeader: audioZhCol.header,
              colIndex: audioZhCol.colIndex,
              sourceFingerprint: audioSourceFp,
              sourceTextSnapshot: '',
              dependsOnTargetId: transcriptTargetId,
              baselineFormatted: '',
              baselineFormula: '',
            },
          );
        }
      }
    }

    if (rowPlannedSpecs.length > 0) {
      actionablePostCount += 1;
      actionableRowNumbers.push(liveRow.rowNumber);
      if (needsZhTranslate) zhTranslateCount += 1;
      if (needsOcrExtract) ocrExtractCount += 1;
      if (needsOcrTranslate) ocrTranslateCount += 1;
      if (needsOcrExtract || needsOcrTranslate) ocrProcessCount += 1;
      if (needsAudioTranscribe) audioTranscribeCount += 1;
      if (needsAudioTranslate) audioTranslateCount += 1;
      if (needsAudioTranscribe || needsAudioTranslate) audioProcessCount += 1;
      plannedCellCount += rowPlannedSpecs.length;
      targets.push(...rowPlannedSpecs);

      rows.push({
        rowNumber: liveRow.rowNumber,
        postId: liveRow.postId,
        sourceRecordId: cand.sourceRecordId,
        postUrl: liveRow.postUrl,
        postType: liveRow.postType,
        shortCopy,
        status: 'actionable',
        plannedFields: rowPlannedFields,
        skipReason: notes.length > 0 ? notes.join('；') : null,
        needsAudioTranscribe,
        needsAudioTranslate,
        needsZhTranslate,
        needsOcrExtract,
        needsOcrTranslate,
        likesCount: effectiveLikesCount,
        plannedCellCount: rowPlannedSpecs.length,
      });
    } else {
      let rowStatus: BackfillPreviewRowItem['status'];
      if (hasColumnConflict) {
        rowStatus = 'conflict_column';
        rejectedCount += 1;
      } else if (hasFormulaConflict) {
        rowStatus = 'conflict_formula';
        rejectedCount += 1;
      } else if (
        (wantAudio &&
          audioNotApplicable &&
          (!wantZh || zhNotApplicable || zhAlreadyComplete) &&
          (!wantOcr || ocrNotApplicable || ocrAlreadyComplete)) ||
        (wantZh && zhNotApplicable && !wantAudio && !wantOcr) ||
        (wantOcr && ocrNotApplicable && !wantAudio && !wantZh)
      ) {
        rowStatus = 'skipped_not_applicable';
        skippedNotApplicableCount += 1;
      } else {
        rowStatus = 'skipped_complete';
        skippedCompleteCount += 1;
      }
      rows.push({
        rowNumber: liveRow.rowNumber,
        postId: liveRow.postId,
        sourceRecordId: cand.sourceRecordId,
        postUrl: liveRow.postUrl,
        postType: liveRow.postType,
        shortCopy,
        status: rowStatus,
        plannedFields: [],
        skipReason: notes.join('；') || '已完整，无需补齐',
        needsAudioTranscribe: false,
        needsAudioTranslate: false,
        needsZhTranslate: false,
        needsOcrExtract: false,
        needsOcrTranslate: false,
        likesCount: effectiveLikesCount,
        plannedCellCount: 0,
      });
    }
  }

  const confirmationSummaryText = buildBackfillConfirmationSummary({
    actionablePostCount,
    audioTranscribeCount,
    audioTranslateCount,
    zhTranslateCount,
    ocrExtractCount,
    ocrTranslateCount,
    skippedBelowMinLikesCount,
    plannedCellCount,
  });

  const preview: BackfillPreviewSummary = {
    batchId,
    pageId: page.id,
    pageName: target.pageName,
    mode,
    fieldGroup,
    serviceOptions,
    optionsFingerprint,
    target,
    selectedCount,
    matchedCount,
    actionablePostCount,
    audioProcessCount,
    audioTranscribeCount,
    audioTranslateCount,
    zhTranslateCount,
    ocrProcessCount,
    ocrExtractCount,
    ocrTranslateCount,
    skippedBelowMinLikesCount,
    plannedCellCount,
    skippedCompleteCount,
    skippedNotApplicableCount,
    rejectedCount,
    actionableRowNumbers,
    rejectedHeaderRowNumbers,
    invalidTokens,
    unloadedRowNumbers,
    missingOrStaleSelectedIds,
    columnDriftReason: colCheck.globalDriftReason,
    confirmationSummaryText,
    rows,
    previewSheetsReadCount,
    metricsSource,
    previewedAtMs: nowMs,
    previewExpiresAtMs: nowMs + PREVIEW_EXPIRY_MS,
  };

  const stagedPlan: StagedBackfillPlanPayload = {
    kind: 'targeted_backfill_plan',
    planVersion: 1,
    mode,
    fieldGroup,
    serviceOptions,
    optionsFingerprint,
    headerSignature: snapshot.headerSignature,
    dataStartRow: snapshot.dataStartRow,
    selectedCount,
    matchedCount,
    actionablePostCount,
    audioProcessCount,
    audioTranscribeCount,
    audioTranslateCount,
    zhTranslateCount,
    ocrProcessCount,
    ocrExtractCount,
    ocrTranslateCount,
    skippedBelowMinLikesCount,
    plannedCellCount,
    confirmationSummaryText,
    previewRows: rows,
    targets,
    previewSheetsReadCount,
  };

  return { preview, stagedPlan };
}

export interface BackfillPreCommitCellInput {
  readonly target: BackfillTargetRecord;
  readonly nextValue: string;
  readonly sourceValueFingerprint?: string | null;
}

export interface BackfillPreCommitCellRejection {
  readonly targetId: string;
  readonly conflict: WriteConflictItem;
}

export interface BackfillPreCommitVerificationResult {
  readonly headerChanged: boolean;
  readonly approved: readonly BackfillPreCommitCellInput[];
  readonly rejected: readonly BackfillPreCommitCellRejection[];
}

export interface BackfillTargetDependencyCheckContext {
  readonly target: BackfillTargetRecord;
  readonly result: BackfillResultRecord | null;
  readonly inSameChunk?: boolean;
  readonly inSameChunkApprovedValue?: string | null;
  readonly depSentSuccessfully?: boolean;
  readonly depUnlandedBlankInSameChunk?: boolean;
}

function verifyDependentTranslatedField(params: {
  readonly target: BackfillTargetRecord;
  readonly liveSnapshot: SparseBackfillSheetSnapshot;
  readonly liveRow: SparseBackfillRowSnapshot;
  readonly liveTargetColIndex: number;
  readonly sourceColKey: 'ocrText' | 'audioText';
  readonly sourceColLabel: string;
  readonly targetLabel: string;
  readonly requireAudioPostMatch: boolean;
  readonly sentinel: string;
  readonly mode: 'pre_gen' | 'pre_commit' | 'readback';
  readonly sourceValueFingerprint?: string | null;
  readonly dependency?: BackfillTargetDependencyCheckContext | null;
  readonly fail: (
    kind: WriteConflictItem['kind'],
    message: string,
  ) => { readonly ok: false; readonly conflict: WriteConflictItem };
}): { readonly ok: true } | { readonly ok: false; readonly conflict: WriteConflictItem } {
  const {
    target: t,
    liveSnapshot,
    liveRow,
    liveTargetColIndex,
    sourceColKey,
    sourceColLabel,
    targetLabel,
    requireAudioPostMatch,
    sentinel,
    mode,
    sourceValueFingerprint,
    dependency,
    fail,
  } = params;
  const sourceCol = liveSnapshot.columnsByKey.get(sourceColKey);
  const dependsOnGenerated = Boolean(t.dependsOnTargetId) || t.sourceFingerprint === sentinel;
  if (!dependsOnGenerated) {
    if (liveSnapshot.ambiguousColumnKeys.has(sourceColKey) || !sourceCol) {
      return fail(
        'COLUMN_DRIFT_CONFLICT',
        `${sourceColLabel}来源列缺失或存在歧义，已阻断${targetLabel}回填`,
      );
    }
    const liveSrcCell = liveRow.cellsByCol.get(sourceCol.colIndex);
    const liveSrc = liveSrcCell?.formatted ?? '';
    if (
      isCellFormulaProtected(liveSrcCell) ||
      !liveSrc.trim() ||
      computeSourceTextFingerprint(liveSrc) !== t.sourceFingerprint
    ) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行${sourceColLabel}原文已变更或变为公式，已放弃旧${targetLabel}`,
      );
    }
    return { ok: true };
  }

  if (requireAudioPostMatch) {
    if (
      liveSnapshot.ambiguousColumnKeys.has('postUrl') ||
      liveSnapshot.ambiguousColumnKeys.has('postType') ||
      liveSnapshot.ambiguousColumnKeys.has(sourceColKey) ||
      !sourceCol
    ) {
      return fail(
        'COLUMN_DRIFT_CONFLICT',
        `${sourceColLabel}来源列缺失/歧义，已阻断${targetLabel}回填`,
      );
    }
    if (
      liveRow.postUrl !== t.postUrl ||
      liveRow.postType !== t.postType ||
      !isValidBackfillPostUrl(liveRow.postUrl) ||
      !isAudioApplicableForBackfill({ postType: liveRow.postType, postUrl: liveRow.postUrl })
    ) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行音频来源链接或贴文类型已变更，已放弃旧${targetLabel}，请重新核对预览`,
      );
    }
  } else if (liveSnapshot.ambiguousColumnKeys.has(sourceColKey) || !sourceCol) {
    return fail(
      'COLUMN_DRIFT_CONFLICT',
      `${sourceColLabel}来源列缺失/歧义，已阻断${targetLabel}回填`,
    );
  }

  if (!dependency) {
    return fail(
      'CELL_CHANGED_CONFLICT',
      `第 ${liveRow.rowNumber} 行缺少关联${sourceColLabel}目标元数据，禁止孤立写入${targetLabel}`,
    );
  }
  if (
    sourceCol.colIndex !== dependency.target.colIndex ||
    normalizeHeaderText(liveSnapshot.headers[dependency.target.colIndex]) !==
      normalizeHeaderText(dependency.target.columnHeader)
  ) {
    return fail(
      'COLUMN_DRIFT_CONFLICT',
      `关联${sourceColLabel}列位置或表头已漂移，已阻断${targetLabel}回填`,
    );
  }
  const liveSrcCell = liveRow.cellsByCol.get(sourceCol.colIndex);
  const depStatus = dependency.result?.status ?? 'planned';
  const expectedSource = dependency.result?.generatedValue ?? null;

  if (mode === 'pre_gen') {
    if (depStatus === 'confirmed') {
      if (
        !expectedSource ||
        isCellFormulaProtected(liveSrcCell) ||
        (liveSrcCell?.formatted ?? '') !== expectedSource
      ) {
        return fail(
          'CELL_CHANGED_CONFLICT',
          `第 ${liveRow.rowNumber} 行依赖的${sourceColLabel}格已被修改或含公式，旧结果不再有效，禁止续跑旧译文，请重新核对预览`,
        );
      }
    } else if (
      depStatus === 'planned' ||
      depStatus === 'generated' ||
      depStatus === 'service_failed'
    ) {
      if (isCellFormulaProtected(liveSrcCell) || !isCellStrictlyBlank(liveSrcCell)) {
        return fail(
          'CELL_CHANGED_CONFLICT',
          `第 ${liveRow.rowNumber} 行依赖的${sourceColLabel}格已被人工内容或公式占用，已阻断${targetLabel}`,
        );
      }
    } else {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行依赖的${sourceColLabel}状态为「${depStatus}」（未通过或已隔离/冲突），禁止孤立补译`,
      );
    }
    return { ok: true };
  }

  if (mode === 'pre_commit') {
    if (!expectedSource) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行依赖的${sourceColLabel}内容为空，禁止写入${targetLabel}`,
      );
    }
    const expectedFp = computeSourceTextFingerprint(expectedSource);
    if (!sourceValueFingerprint || sourceValueFingerprint !== expectedFp) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行${targetLabel}与关联${sourceColLabel}指纹不一致，已阻断写入`,
      );
    }
    if (dependency.inSameChunk) {
      if (
        dependency.inSameChunkApprovedValue === null ||
        dependency.inSameChunkApprovedValue === undefined ||
        dependency.inSameChunkApprovedValue !== expectedSource
      ) {
        return fail(
          'CELL_CHANGED_CONFLICT',
          `第 ${liveRow.rowNumber} 行同片${sourceColLabel}格未通过安全校验，已阻断孤立写入${targetLabel}`,
        );
      }
    } else {
      const depReady =
        depStatus === 'confirmed' ||
        (depStatus === 'submitting' && Boolean(dependency.depSentSuccessfully));
      if (!depReady) {
        return fail(
          'CELL_CHANGED_CONFLICT',
          `第 ${liveRow.rowNumber} 行依赖的${sourceColLabel}尚未确认落表（当前状态：${depStatus}），禁止孤立写入${targetLabel}`,
        );
      }
      if (
        isCellFormulaProtected(liveSrcCell) ||
        (liveSrcCell?.formatted ?? '') !== expectedSource ||
        computeSourceTextFingerprint(liveSrcCell?.formatted ?? '') !== sourceValueFingerprint
      ) {
        return fail(
          'CELL_CHANGED_CONFLICT',
          `第 ${liveRow.rowNumber} 行${sourceColLabel}格实际值与译文来源不符（可能已被人工修改），已拒绝写入旧${targetLabel}`,
        );
      }
    }
    return { ok: true };
  }

  if (!expectedSource) {
    return fail(
      'READBACK_FIELD_MISMATCH',
      `第 ${liveRow.rowNumber} 行缺少预期${sourceColLabel}基线，无法确认${targetLabel}`,
    );
  }
  if (
    sourceValueFingerprint &&
    sourceValueFingerprint !== computeSourceTextFingerprint(expectedSource)
  ) {
    return fail(
      'READBACK_FIELD_MISMATCH',
      `第 ${liveRow.rowNumber} 行${targetLabel}来源指纹与关联${sourceColLabel}不符，无法确认`,
    );
  }
  if (isCellFormulaProtected(liveSrcCell) || (liveSrcCell?.formatted ?? '') !== expectedSource) {
    const liveTargetCell = liveRow.cellsByCol.get(liveTargetColIndex) ?? {
      formatted: '',
      formula: '',
    };
    const bothUnlandedBlankInSameChunk =
      Boolean(dependency.inSameChunk && dependency.depUnlandedBlankInSameChunk) &&
      !isCellFormulaProtected(liveSrcCell) &&
      isCellStrictlyBlank(liveSrcCell) &&
      !isCellFormulaProtected(liveTargetCell) &&
      isCellStrictlyBlank(liveTargetCell);
    if (!bothUnlandedBlankInSameChunk) {
      return fail(
        'READBACK_FIELD_MISMATCH',
        `第 ${liveRow.rowNumber} 行写后回读检测到${sourceColLabel}格与预期不一致，拒绝确认${targetLabel}`,
      );
    }
  }
  return { ok: true };
}

export function verifyBackfillTargetAgainstLiveRow(params: {
  readonly target: BackfillTargetRecord;
  readonly liveSnapshot: SparseBackfillSheetSnapshot;
  readonly platform: PostPlatform;
  readonly mode: 'pre_gen' | 'pre_commit' | 'readback';
  readonly sourceValueFingerprint?: string | null;
  readonly dependency?: BackfillTargetDependencyCheckContext | null;
}): { readonly ok: true } | { readonly ok: false; readonly conflict: WriteConflictItem } {
  const { target: t, liveSnapshot, platform, mode, sourceValueFingerprint, dependency } = params;
  const fail = (kind: WriteConflictItem['kind'], message: string) => ({
    ok: false as const,
    conflict: {
      kind,
      postId: t.postId,
      postUrl: t.postUrl,
      sheetRowNumber: t.sheetRowNumber,
      columnKey: t.columnKey,
      columnHeader: t.columnHeader,
      message,
    },
  });

  if (!BACKFILL_WRITABLE_COLUMN_KEYS.has(t.columnKey)) {
    return fail('COLUMN_DRIFT_CONFLICT', `禁止写入非回填白名单列「${t.columnKey}」`);
  }

  if (
    liveSnapshot.ambiguousColumnKeys.has(t.columnKey) ||
    liveSnapshot.ambiguousColumnKeys.has('postId')
  ) {
    return fail(
      'COLUMN_DRIFT_CONFLICT',
      `子表目标列「${t.columnHeader}」或贴文 ID 列存在歧义，已中止操作`,
    );
  }

  const liveCol = liveSnapshot.columnsByKey.get(t.columnKey);
  if (
    !liveCol ||
    liveCol.colIndex !== t.colIndex ||
    normalizeHeaderText(liveSnapshot.headers[t.colIndex]) !== normalizeHeaderText(t.columnHeader)
  ) {
    return fail(
      'COLUMN_DRIFT_CONFLICT',
      `目标列位置或表头已漂移（原第 ${t.colIndex + 1} 列「${t.columnHeader}」），禁止写入或确认`,
    );
  }

  const liveRow = liveSnapshot.rowsByNumber.get(t.sheetRowNumber);
  if (!liveRow || !liveRow.anyNonEmpty || liveRow.postId !== t.postId) {
    return fail(
      'ROW_IDENTITY_CHANGED',
      `第 ${t.sheetRowNumber} 行贴文身份已变化（预期「${t.postId}」，当前「${liveRow?.postId ?? '空行'}」），可能发生了插行或排序，要求重新核对预览，禁止静默换行`,
    );
  }

  const exactKey = exactPostIdentityKey(platform, liveRow.postId);
  if (!exactKey || (liveSnapshot.exactIdCounts.get(exactKey) ?? 0) !== 1) {
    return fail(
      'DUPLICATE_SHEET_ID',
      `子表中检测到重复贴文 ID「${liveRow.postId}」，未通过全表唯一性核对，已拒绝操作并保留人工内容`,
    );
  }

  const contentCol = liveSnapshot.columnsByKey.get('contentText');
  const imageCol = liveSnapshot.columnsByKey.get('imageUrl');

  if (t.fieldKey === 'zh') {
    if (liveSnapshot.ambiguousColumnKeys.has('contentText') || !contentCol) {
      return fail('COLUMN_DRIFT_CONFLICT', '正文来源列缺失或存在歧义，已阻断中文文案回填');
    }
    const liveSource = liveRow.cellsByCol.get(contentCol.colIndex)?.formatted ?? '';
    if (!liveSource.trim() || computeSourceTextFingerprint(liveSource) !== t.sourceFingerprint) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行正文原文已变更，已放弃旧译文，请重新核对预览`,
      );
    }
  } else if (t.fieldKey === 'ocr') {
    if (liveSnapshot.ambiguousColumnKeys.has('imageUrl')) {
      return fail('COLUMN_DRIFT_CONFLICT', '图片链接列存在歧义，已阻断 OCR 回填');
    }
    if (!isValidBackfillPostUrl(liveRow.postUrl) || liveRow.postUrl !== t.postUrl) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行贴文链接已变更，已放弃旧 OCR 结果，请重新核对预览`,
      );
    }
    if (
      imageCol &&
      liveRow.imageUrl &&
      t.sourceTextSnapshot.startsWith('http') &&
      liveRow.imageUrl !== t.sourceTextSnapshot &&
      computeSourceTextFingerprint(liveRow.imageUrl) !== t.sourceFingerprint
    ) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行图片链接已变更，已放弃旧 OCR 结果，请重新核对预览`,
      );
    }
  } else if (t.fieldKey === 'ocr_zh') {
    const depCheck = verifyDependentTranslatedField({
      target: t,
      liveSnapshot,
      liveRow,
      liveTargetColIndex: liveCol.colIndex,
      sourceColKey: 'ocrText',
      sourceColLabel: '图片 OCR ',
      targetLabel: 'OCR 译文',
      requireAudioPostMatch: false,
      sentinel: GENERATED_OCR_SOURCE_SENTINEL,
      mode,
      sourceValueFingerprint,
      dependency,
      fail,
    });
    if (!depCheck.ok) return depCheck;
  } else if (t.fieldKey === 'audio_transcript') {
    if (
      liveSnapshot.ambiguousColumnKeys.has('postUrl') ||
      liveSnapshot.ambiguousColumnKeys.has('postType')
    ) {
      return fail('COLUMN_DRIFT_CONFLICT', '贴文链接或类型列存在歧义，已阻断音频转写回填');
    }
    const liveAudioFp = computeAudioSourceFingerprint(liveRow.postUrl, liveRow.postType);
    if (
      liveRow.postUrl !== t.postUrl ||
      liveRow.postType !== t.postType ||
      liveAudioFp !== t.sourceFingerprint ||
      !isValidBackfillPostUrl(liveRow.postUrl) ||
      !isAudioApplicableForBackfill({ postType: liveRow.postType, postUrl: liveRow.postUrl })
    ) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行音频来源链接或贴文类型已变更（不再适用原转写计划），已放弃旧音频结果，请重新核对预览`,
      );
    }
  } else if (t.fieldKey === 'audio_zh') {
    const depCheck = verifyDependentTranslatedField({
      target: t,
      liveSnapshot,
      liveRow,
      liveTargetColIndex: liveCol.colIndex,
      sourceColKey: 'audioText',
      sourceColLabel: '音频转写',
      targetLabel: '音频译文',
      requireAudioPostMatch: true,
      sentinel: GENERATED_TRANSCRIPT_SOURCE_SENTINEL,
      mode,
      sourceValueFingerprint,
      dependency,
      fail,
    });
    if (!depCheck.ok) return depCheck;
  }

  if (mode === 'pre_gen' || mode === 'pre_commit') {
    const liveCell = liveRow.cellsByCol.get(liveCol.colIndex) ?? { formatted: '', formula: '' };
    if (isCellFormulaProtected(liveCell)) {
      return fail(
        'FORMULA_CELL_PROTECTED',
        `第 ${liveRow.rowNumber} 行「${t.columnHeader}」包含公式（含返回空字符串的公式），已保留原公式`,
      );
    }
    if (!isCellStrictlyBlank(liveCell)) {
      return fail(
        'CELL_CHANGED_CONFLICT',
        `第 ${liveRow.rowNumber} 行「${t.columnHeader}」已存在人工或外部内容，首版仅补空白，已保留原值`,
      );
    }
  }

  return { ok: true };
}

function fieldDependencySortRank(fieldKey: BackfillFieldKey): number {
  if (fieldKey === 'zh') return 0;
  if (fieldKey === 'ocr' || fieldKey === 'audio_transcript') return 1;
  return 2;
}

export function verifyBackfillChunkPreCommit(params: {
  readonly previewHeaderSignature: string;
  readonly liveSnapshot: SparseBackfillSheetSnapshot;
  readonly platform: PostPlatform;
  readonly cells: readonly BackfillPreCommitCellInput[];
  readonly allTargetsById?: ReadonlyMap<string, BackfillTargetRecord>;
  readonly allResultsByTargetId?: ReadonlyMap<string, BackfillResultRecord>;
  readonly sentIntentIds?: ReadonlySet<string>;
}): BackfillPreCommitVerificationResult {
  const {
    previewHeaderSignature,
    liveSnapshot,
    platform,
    cells,
    allTargetsById,
    allResultsByTargetId,
    sentIntentIds,
  } = params;
  const approved: BackfillPreCommitCellInput[] = [];
  const rejected: BackfillPreCommitCellRejection[] = [];

  if (liveSnapshot.headerSignature !== previewHeaderSignature) {
    for (const item of cells) {
      rejected.push({
        targetId: item.target.id,
        conflict: {
          kind: 'HEADER_CHANGED',
          postId: item.target.postId,
          postUrl: item.target.postUrl,
          sheetRowNumber: item.target.sheetRowNumber,
          columnKey: item.target.columnKey,
          columnHeader: item.target.columnHeader,
          message: '提交前检测到子表表头或列结构已变化，已阻止写入，请重新核对预览',
        },
      });
    }
    return { headerChanged: true, approved: [], rejected };
  }

  const ordered = [...cells].sort((a, b) => {
    if (a.target.sheetRowNumber !== b.target.sheetRowNumber) {
      return a.target.sheetRowNumber - b.target.sheetRowNumber;
    }
    return fieldDependencySortRank(a.target.fieldKey) - fieldDependencySortRank(b.target.fieldKey);
  });
  const chunkTargetIds = new Set(ordered.map((c) => c.target.id));
  const approvedValueByTargetId = new Map<string, string>();

  for (const item of ordered) {
    const t = item.target;
    let depCtx: BackfillTargetDependencyCheckContext | null = null;
    if ((t.fieldKey === 'audio_zh' || t.fieldKey === 'ocr_zh') && t.dependsOnTargetId) {
      const depTarget = allTargetsById?.get(t.dependsOnTargetId);
      const depResult = allResultsByTargetId?.get(t.dependsOnTargetId) ?? null;
      if (depTarget) {
        const inSameChunk = chunkTargetIds.has(depTarget.id);
        depCtx = {
          target: depTarget,
          result: depResult,
          inSameChunk,
          inSameChunkApprovedValue: inSameChunk
            ? (approvedValueByTargetId.get(depTarget.id) ?? null)
            : null,
          depSentSuccessfully: Boolean(
            depResult?.writeIntentId && sentIntentIds?.has(depResult.writeIntentId),
          ),
        };
      }
    }

    const res = verifyBackfillTargetAgainstLiveRow({
      target: t,
      liveSnapshot,
      platform,
      mode: 'pre_commit',
      sourceValueFingerprint: item.sourceValueFingerprint ?? null,
      dependency: depCtx,
    });
    if (!res.ok) {
      rejected.push({ targetId: t.id, conflict: res.conflict });
      continue;
    }
    approved.push(item);
    approvedValueByTargetId.set(t.id, item.nextValue);
  }

  return { headerChanged: false, approved, rejected };
}

export interface BackfillQuarantineGuardInput {
  readonly targetId: string;
  readonly sheetRowNumber: number;
  readonly postId: string;
  readonly postUrl: string;
  readonly postType: string;
  readonly fieldKey: BackfillFieldKey;
  readonly columnKey: BackfillTargetColumnKey;
  readonly columnHeader: string;
  readonly colIndex: number;
  readonly sourceFingerprint: string;
  readonly dependsOnTargetId: string | null;
  readonly sourceValueFingerprint: string | null;
  readonly dependency: {
    readonly targetId: string;
    readonly colIndex: number;
    readonly columnHeader: string;
    readonly status: string;
    readonly generatedValue: string | null;
  } | null;
}

export function verifyBackfillQuarantineCellSnapshot(params: {
  readonly mode: 'pre_commit' | 'readback';
  readonly expectedHeaderSignature: string;
  readonly liveSnapshot: SparseBackfillSheetSnapshot;
  readonly platform: PostPlatform;
  readonly guardInfo: BackfillQuarantineGuardInput;
  readonly expectedWrittenValue?: string;
}): { readonly rowNumber: number; readonly colIndex: number } {
  const { mode, expectedHeaderSignature, liveSnapshot, platform, guardInfo, expectedWrittenValue } =
    params;

  if (expectedHeaderSignature && liveSnapshot.headerSignature !== expectedHeaderSignature) {
    throw Error(
      `COLUMN_DRIFT_CONFLICT: 子表表头或列结构已变更（原第 ${guardInfo.colIndex + 1} 列「${guardInfo.columnHeader}」），禁止回写或确认过期截断内容；完整原文仍保留在本地`,
    );
  }

  const targetStub: BackfillTargetRecord = {
    id: guardInfo.targetId,
    batchId: '',
    accountScope: '',
    pageId: '',
    sheetRowNumber: guardInfo.sheetRowNumber,
    postId: guardInfo.postId,
    sourceRecordId: '',
    postUrl: guardInfo.postUrl,
    postType: guardInfo.postType,
    shortCopy: '',
    fieldKey: guardInfo.fieldKey,
    columnKey: guardInfo.columnKey,
    columnHeader: guardInfo.columnHeader,
    colIndex: guardInfo.colIndex,
    sourceFingerprint: guardInfo.sourceFingerprint,
    sourceTextSnapshot: '',
    dependsOnTargetId: guardInfo.dependsOnTargetId,
    baselineFormatted: '',
    baselineFormula: '',
    createdAtMs: 0,
  };

  let depCtx: BackfillTargetDependencyCheckContext | null = null;
  if (
    (guardInfo.fieldKey === 'audio_zh' || guardInfo.fieldKey === 'ocr_zh') &&
    guardInfo.dependsOnTargetId
  ) {
    if (!guardInfo.dependency) {
      throw Error(
        `CELL_CHANGED_CONFLICT: 缺少关联来源目标元数据，拒绝截断回写孤立译文；完整原文仍保留在本地`,
      );
    }
    const depStatus = guardInfo.dependency.status as BackfillResultRecord['status'];
    depCtx = {
      target: {
        ...targetStub,
        id: guardInfo.dependency.targetId,
        fieldKey: guardInfo.fieldKey === 'ocr_zh' ? 'ocr' : 'audio_transcript',
        columnKey: guardInfo.fieldKey === 'ocr_zh' ? 'ocrText' : 'audioText',
        columnHeader: guardInfo.dependency.columnHeader,
        colIndex: guardInfo.dependency.colIndex,
        dependsOnTargetId: null,
      },
      result: {
        targetId: guardInfo.dependency.targetId,
        batchId: '',
        accountScope: '',
        status: depStatus,
        generatedValue: guardInfo.dependency.generatedValue,
        sourceValueFingerprint: null,
        serviceProvider: '',
        serviceError: null,
        conflictKind: null,
        conflictMessage: null,
        writeIntentId: null,
        quarantineId: null,
        generatedAtMs: null,
        confirmedAtMs: null,
        updatedAtMs: 0,
      },
      inSameChunk: false,
      depSentSuccessfully: false,
    };
  }

  const check = verifyBackfillTargetAgainstLiveRow({
    target: targetStub,
    liveSnapshot,
    platform,
    mode,
    sourceValueFingerprint: guardInfo.sourceValueFingerprint,
    dependency: depCtx,
  });
  if (!check.ok) {
    throw Error(`${check.conflict.kind}: ${check.conflict.message}（完整原文仍保留在本地）`);
  }

  if (mode === 'readback' && expectedWrittenValue !== undefined) {
    const liveRow = liveSnapshot.rowsByNumber.get(guardInfo.sheetRowNumber);
    const liveCell = liveRow?.cellsByCol.get(guardInfo.colIndex);
    if (
      !liveCell ||
      isCellFormulaProtected(liveCell) ||
      liveCell.formatted !== expectedWrittenValue
    ) {
      throw Error(
        'QUARANTINE_TRUNCATE_READBACK_MISMATCH: 截断回写后回读值不匹配或被公式占用，未确认写入',
      );
    }
  }

  return { rowNumber: guardInfo.sheetRowNumber, colIndex: guardInfo.colIndex };
}
