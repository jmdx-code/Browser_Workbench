import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  assertNoColumnOverlap,
  evaluateRowFilter,
  isFormulaProtectedCell,
  isValidYmdFilter,
  parseStrictColumnLetter,
  preserveExactPostId,
  resolveEffectiveTimeZone,
} from '../../_shared/sheet-batch-filter.js';
import {
  columnIndexToA1,
  parseSpreadsheetGid,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import type { FrameClassifierStore } from './store.js';
import type {
  CatalogInspectResult,
  ClassifyPreflightReport,
  ClassifySkipDetail,
  FrameClassifierConfig,
  PlannedClassifyRow,
  PostSheetInspectResult,
  RowVisualKind,
  StudioModelOption,
} from './types.js';
import { isAllowedFreeVisionModel, loadCatalogFromSheet } from './vision-prompt.js';
import { resolveVisualSourceForRow } from './visual-source.js';

export async function inspectPostSheetForClassifier(
  host: PluginHostSdk,
  postSheetUrl: string,
): Promise<PostSheetInspectResult> {
  const cleanUrl = postSheetUrl.trim();
  if (!cleanUrl) throw Error('请先填写待分类贴文表格链接');
  const gid = parseSpreadsheetGid(cleanUrl);
  const meta = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: cleanUrl,
    ...(gid !== null ? { gid, strictGid: true } : {}),
    priority: 'gid-first',
  });
  const headerRows = await readSheetHeaderRows(host, meta.spreadsheetId, meta.sheetTitle);
  const maxLen = Math.max(headerRows.headers.length, headerRows.secondaryHeaders.length);
  const headers: Array<{
    colIndex: number;
    letter: string;
    primary: string;
    secondary: string;
  }> = [];
  for (let i = 0; i < maxLen; i += 1) {
    const primary = headerRows.headers[i] ?? '';
    const secondary = headerRows.secondaryHeaders[i] ?? '';
    if (!primary && !secondary) continue;
    headers.push({ colIndex: i, letter: columnIndexToA1(i), primary, secondary });
  }
  return {
    spreadsheetId: meta.spreadsheetId,
    spreadsheetTitle: meta.spreadsheetTitle,
    sheetId: meta.sheetId,
    sheetTitle: meta.sheetTitle,
    timeZone: resolveEffectiveTimeZone(meta.timeZone),
    rowCount: meta.rowCount,
    columnCount: meta.columnCount,
    headers,
  };
}

export interface ClassifierPlanOutput {
  readonly report: ClassifyPreflightReport;
  readonly catalog: CatalogInspectResult | null;
  readonly planned: readonly PlannedClassifyRow[];
  readonly skipped: readonly ClassifySkipDetail[];
  readonly sheet: {
    readonly spreadsheetId: string;
    readonly sheetId: number;
    readonly sheetTitle: string;
    readonly timeZone: string;
    readonly postIdColIndex: number;
    readonly framesColIndex: number;
    readonly thumbnailColIndex: number;
    readonly resultTargetColIndex: number;
    readonly targetColumnLetter: string;
    readonly rowCount: number;
    readonly columnCount: number;
  } | null;
  readonly sheetsEmail: string | null;
}

export async function buildClassifierPlan(
  host: PluginHostSdk,
  cfg: FrameClassifierConfig,
  store: FrameClassifierStore,
  cachedModels?: readonly StudioModelOption[],
): Promise<ClassifierPlanOutput> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const skipBreakdown: Record<string, number> = {};
  const visualBreakdown: Record<RowVisualKind, number> = {
    video_frames_with_thumb: 0,
    video_frames_only: 0,
    image_only: 0,
    missing_frame: 0,
    no_visual: 0,
  };
  const incSkip = (code: string) => {
    skipBreakdown[code] = (skipBreakdown[code] ?? 0) + 1;
  };

  const [sheetsStatus, readyAiStudioIds] = await Promise.all([
    host.googleSheets.status().catch(() => ({
      authorized: false,
      authorizedEmail: null,
      lastError: 'Google Sheets 状态读取失败',
    })),
    host.services?.getReadyProfileIds('ai-studio').catch(() => [] as string[]) ??
      Promise.resolve([] as string[]),
  ]);

  if (!sheetsStatus.authorized) {
    errors.push('Google Sheets 尚未授权，请先在主工作台完成 Google 登录授权');
  }
  if (readyAiStudioIds.length === 0) {
    warnings.push(
      '当前没有已就绪的 AI Studio 节点；预检可继续，正式分类前请先在上方勾选并启动 AI Studio',
    );
  }

  // Strictly validate free vision model
  const modelRec = cachedModels?.find(
    (m) => m.id.trim().toLowerCase() === cfg.studioModelId.trim().toLowerCase(),
  ) ?? { id: cfg.studioModelId, paid: false };
  if (!isAllowedFreeVisionModel(modelRec)) {
    errors.push(
      `所选模型「${cfg.studioModelId}」不是可用的免费视觉聊天模型（已禁止付费或非视觉模型）`,
    );
  }

  if (!cfg.postSheetUrl.trim()) errors.push('请填写待分类贴文 Google 表格链接');
  if (!cfg.catalogSheetUrl.trim()) errors.push('请填写分类项目 Google 表格链接');
  if (cfg.endRow > 0 && cfg.endRow < cfg.startRow)
    errors.push('结束行不能小于开始行（填 0 表示不限）');
  if (!isValidYmdFilter(cfg.dateFrom) || !isValidYmdFilter(cfg.dateTo)) {
    errors.push('发布日期范围格式无效，请使用 YYYY-MM-DD');
  }
  if (cfg.dateFrom && cfg.dateTo && cfg.dateFrom > cfg.dateTo) {
    errors.push('起始日期不能晚于结束日期');
  }
  if (cfg.minLikes !== null && cfg.maxLikes !== null && cfg.minLikes > cfg.maxLikes) {
    errors.push('最低点赞数不能高于最高点赞数');
  }

  const postIdRef = parseStrictColumnLetter(cfg.postIdCol);
  const dateRef = parseStrictColumnLetter(cfg.publishedAtCol);
  const likesRef = parseStrictColumnLetter(cfg.likesCol);
  const thumbRef = parseStrictColumnLetter(cfg.thumbnailCol);
  const framesRef = parseStrictColumnLetter(cfg.framesCol);
  const targetRef = parseStrictColumnLetter(cfg.resultTargetCol);
  const videoLinkRef = cfg.videoLinkCol.trim() ? parseStrictColumnLetter(cfg.videoLinkCol) : null;
  const postTypeRef = cfg.postTypeCol.trim() ? parseStrictColumnLetter(cfg.postTypeCol) : null;

  if (!postIdRef) errors.push('贴文 ID 列字母无效（例如 A）');
  if (!dateRef) errors.push('发布日期列字母无效（例如 C）');
  if (!likesRef) errors.push('点赞数量列字母无效（例如 E）');
  if (!thumbRef) errors.push('缩略图列字母无效（例如 D）');
  if (!framesRef) errors.push('请指定视频抽帧列字母（例如 AN）');
  if (!targetRef) errors.push('请明确指定分类结果回填列字母（例如 AM）');
  if (cfg.videoLinkCol.trim() && !videoLinkRef) errors.push('视频链接识别列字母无效');
  if (cfg.postTypeCol.trim() && !postTypeRef) errors.push('贴文类型列字母无效');

  if (targetRef) {
    try {
      assertNoColumnOverlap(targetRef.colIndex, '分类结果回填列', [
        { label: '贴文 ID 列', colIndex: postIdRef?.colIndex ?? null },
        { label: '发布日期列', colIndex: dateRef?.colIndex ?? null },
        { label: '点赞数量列', colIndex: likesRef?.colIndex ?? null },
        { label: '缩略图列', colIndex: thumbRef?.colIndex ?? null },
        { label: '视频抽帧列', colIndex: framesRef?.colIndex ?? null },
        { label: '视频链接识别列', colIndex: videoLinkRef?.colIndex ?? null },
        { label: '贴文类型列', colIndex: postTypeRef?.colIndex ?? null },
      ]);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let catalog: CatalogInspectResult | null = null;
  if (sheetsStatus.authorized && cfg.catalogSheetUrl.trim()) {
    try {
      catalog = await loadCatalogFromSheet(
        host,
        cfg.catalogSheetUrl,
        cfg.catalogRange,
        cfg.catalogRuleRange,
      );
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const emptyReport = (): ClassifyPreflightReport => ({
    ok: false,
    checkedAtMs: Date.now(),
    spreadsheetId: '',
    sheetId: -1,
    sheetTitle: '',
    timeZone: 'UTC',
    targetColumnLetter: targetRef?.letter ?? '',
    catalogCount: catalog?.categories.length ?? 0,
    catalogRange: catalog?.range ?? cfg.catalogRange,
    catalogSheetTitle: catalog?.sheetTitle ?? '',
    scannedRows: 0,
    matchedCount: 0,
    skippedCount: 0,
    visualBreakdown,
    skipBreakdown,
    sampleTargets: [],
    warnings,
    errors,
    readyAiStudioCount: readyAiStudioIds.length,
    sheetsAuthorized: sheetsStatus.authorized,
    sheetsEmail: sheetsStatus.authorizedEmail,
    blockedSample: [],
  });

  if (
    !sheetsStatus.authorized ||
    !catalog ||
    !cfg.postSheetUrl.trim() ||
    !postIdRef ||
    !dateRef ||
    !likesRef ||
    !thumbRef ||
    !framesRef ||
    !targetRef ||
    errors.some((e) => e.includes('COLUMN_OVERLAP') || e.includes('不能') || e.includes('格式无效'))
  ) {
    return {
      report: emptyReport(),
      catalog,
      planned: [],
      skipped: [],
      sheet: null,
      sheetsEmail: sheetsStatus.authorizedEmail,
    };
  }

  const gid = parseSpreadsheetGid(cfg.postSheetUrl);
  if (gid === null) {
    warnings.push(
      '贴文表格链接未包含 #gid=，已默认定位到首个工作表（建议带完整 #gid=，gid=0 有效）',
    );
  }
  const meta = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: cfg.postSheetUrl,
    ...(gid !== null ? { gid, strictGid: true } : {}),
    priority: 'gid-first',
  });
  const timeZone = resolveEffectiveTimeZone(meta.timeZone);
  if (!meta.timeZone) warnings.push('未能读取表格时区，暂按 UTC 解释自然日');

  if (targetRef.colIndex >= meta.columnCount && meta.columnCount > 0) {
    errors.push(
      `分类结果回填列 ${targetRef.letter} 超出工作表当前列数（共 ${meta.columnCount} 列），插件不会自动建列`,
    );
    return {
      report: {
        ...emptyReport(),
        spreadsheetId: meta.spreadsheetId,
        sheetId: meta.sheetId,
        sheetTitle: meta.sheetTitle,
        timeZone,
      },
      catalog,
      planned: [],
      skipped: [],
      sheet: null,
      sheetsEmail: sheetsStatus.authorizedEmail,
    };
  }

  const columns = [
    postIdRef.colIndex,
    dateRef.colIndex,
    likesRef.colIndex,
    thumbRef.colIndex,
    framesRef.colIndex,
    targetRef.colIndex,
    ...(videoLinkRef ? [videoLinkRef.colIndex] : []),
    ...(postTypeRef ? [postTypeRef.colIndex] : []),
  ];
  const formulaCols = [
    thumbRef.colIndex,
    framesRef.colIndex,
    targetRef.colIndex,
    ...(videoLinkRef ? [videoLinkRef.colIndex] : []),
  ];

  // Read ONLY postId column from row 2 to tail for global duplicate ID protection,
  // and bound remaining columns when cfg.endRow > 0.
  const idScanStartRow = Math.min(2, cfg.startRow);
  const [idSparse, sparse] = await Promise.all([
    readSparseColumns({
      host,
      spreadsheetId: meta.spreadsheetId,
      sheetTitle: meta.sheetTitle,
      columns: [postIdRef.colIndex],
      startRow: idScanStartRow,
      maxSheetRowCount: meta.rowCount,
      maxSheetColumnCount: meta.columnCount,
    }),
    readSparseColumns({
      host,
      spreadsheetId: meta.spreadsheetId,
      sheetTitle: meta.sheetTitle,
      columns,
      formulaColumns: formulaCols,
      unformattedColumns: [dateRef.colIndex, likesRef.colIndex],
      startRow: cfg.startRow,
      ...(cfg.endRow > 0 ? { endRow: cfg.endRow } : {}),
      maxSheetRowCount: meta.rowCount,
      maxSheetColumnCount: meta.columnCount,
    }),
  ]);

  const idCounts = new Map<string, number>();
  for (let r = idScanStartRow; r <= idSparse.lastRow; r += 1) {
    const id = preserveExactPostId(idSparse.getFormatted(r, postIdRef.colIndex));
    if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }

  const scanEndRow =
    cfg.endRow > 0
      ? Math.min(cfg.endRow, sparse.lastRow, meta.rowCount || sparse.lastRow)
      : sparse.lastRow;
  const scannedRows = Math.max(0, scanEndRow - cfg.startRow + 1);
  const catalogSet = new Set(catalog.categories);

  const planned: PlannedClassifyRow[] = [];
  const skipped: ClassifySkipDetail[] = [];

  for (let r = cfg.startRow; r <= scanEndRow; r += 1) {
    const postId = preserveExactPostId(sparse.getFormatted(r, postIdRef.colIndex));
    const thumbFmt = sparse.getFormatted(r, thumbRef.colIndex);
    const thumbFormula = sparse.getFormula(r, thumbRef.colIndex);
    const framesFmt = sparse.getFormatted(r, framesRef.colIndex);
    const framesFormula = sparse.getFormula(r, framesRef.colIndex);
    const targetFmt = sparse.getFormatted(r, targetRef.colIndex);
    const targetFormula = sparse.getFormula(r, targetRef.colIndex);
    const videoLinkUrl = videoLinkRef ? sparse.getUrl(r, videoLinkRef.colIndex) : '';
    const postTypeFmt = postTypeRef ? sparse.getFormatted(r, postTypeRef.colIndex) : '';

    if (!postId && !thumbFmt.trim() && !framesFmt.trim() && !targetFmt.trim()) {
      incSkip('空行');
      continue;
    }

    const filterRes = evaluateRowFilter(
      {
        publishedAtFormatted: sparse.getFormatted(r, dateRef.colIndex),
        publishedAtUnformatted: sparse.getUnformatted?.(r, dateRef.colIndex) ?? '',
        likesFormatted: sparse.getFormatted(r, likesRef.colIndex),
        likesUnformatted: sparse.getUnformatted?.(r, likesRef.colIndex) ?? '',
      },
      {
        dateFrom: cfg.dateFrom,
        dateTo: cfg.dateTo,
        minLikes: cfg.minLikes,
        maxLikes: cfg.maxLikes,
        timeZone,
      },
    );
    if (!filterRes.matched) {
      incSkip(filterRes.reasonCode);
      if (
        filterRes.reasonCode === 'DATE_PARSE_FAILED' ||
        filterRes.reasonCode === 'LIKES_PARSE_FAILED'
      ) {
        skipped.push({
          rowNumber: r,
          postId,
          reasonCode: filterRes.reasonCode,
          reason: filterRes.reason,
        });
      }
      continue;
    }

    if (!postId) {
      incSkip('MISSING_POST_ID');
      skipped.push({
        rowNumber: r,
        postId: '',
        reasonCode: 'MISSING_POST_ID',
        reason: '缺少贴文 ID，已跳过',
      });
      continue;
    }
    if ((idCounts.get(postId) ?? 0) > 1) {
      incSkip('DUPLICATE_POST_ID');
      skipped.push({
        rowNumber: r,
        postId,
        reasonCode: 'DUPLICATE_POST_ID',
        reason: `贴文 ID「${postId}」重复，已保护跳过`,
      });
      continue;
    }
    if (isFormulaProtectedCell(targetFormula)) {
      incSkip('FORMULA_PROTECTED');
      skipped.push({
        rowNumber: r,
        postId,
        reasonCode: 'FORMULA_PROTECTED',
        reason: `目标格 ${targetRef.letter}${r} 含公式（含空值公式），已保护跳过`,
      });
      continue;
    }
    if (targetFmt.trim()) {
      if (cfg.skipExisting) {
        incSkip('EXISTING_RESULT');
        continue;
      }
      const machineVal = store.getMachineReceiptValue(
        meta.spreadsheetId,
        meta.sheetId,
        postId,
        targetRef.colIndex,
      );
      const isKnownMachine = targetFmt.trim() === machineVal;
      const isAllowedCatalogVal =
        cfg.allowOverwriteExternalCatalogValues && catalogSet.has(targetFmt.trim());
      if (!isKnownMachine && !isAllowedCatalogVal) {
        incSkip('MANUAL_VALUE_PROTECTED');
        skipped.push({
          rowNumber: r,
          postId,
          reasonCode: 'MANUAL_VALUE_PROTECTED',
          reason: `目标格 ${targetRef.letter}${r} 已有非机器值（保护人工内容），已跳过覆盖`,
        });
        continue;
      }
    }

    const visual = resolveVisualSourceForRow({
      framesFormatted: framesFmt,
      framesFormula,
      thumbnailFormatted: thumbFmt,
      thumbnailFormula: thumbFormula,
      postTypeFormatted: postTypeFmt,
      videoLinkUrl,
    });
    visualBreakdown[visual.kind] += 1;

    if (!visual.ok) {
      incSkip(visual.kind === 'missing_frame' ? 'MISSING_FRAME_VIDEO' : 'NO_VISUAL');
      skipped.push({
        rowNumber: r,
        postId,
        reasonCode: visual.kind === 'missing_frame' ? 'MISSING_FRAME_VIDEO' : 'NO_VISUAL',
        reason: visual.reason,
      });
      continue;
    }

    planned.push({
      rowNumber: r,
      postId,
      targetCellA1: `${targetRef.letter}${r}`,
      targetColIndex: targetRef.colIndex,
      visualKind: visual.kind,
      primaryImageUrl: visual.primaryImageUrl,
      secondaryImageUrl: visual.secondaryImageUrl,
      frameCols: visual.frameCols,
      frameMs: visual.frameMs,
      publishedYmd: filterRes.publishedYmd,
      likes: filterRes.likes,
      baselineTargetFormatted: targetFmt,
      baselineTargetFormula: targetFormula,
      baselineFramesFormatted: framesFmt,
      baselineThumbFormatted: thumbFmt,
      baselineThumbFormula: thumbFormula,
    });
  }

  const skippedCount = Object.values(skipBreakdown).reduce((a, b) => a + b, 0);
  const report: ClassifyPreflightReport = {
    ok: errors.length === 0,
    checkedAtMs: Date.now(),
    spreadsheetId: meta.spreadsheetId,
    sheetId: meta.sheetId,
    sheetTitle: meta.sheetTitle,
    timeZone,
    targetColumnLetter: targetRef.letter,
    catalogCount: catalog.categories.length,
    catalogRange: catalog.range,
    catalogSheetTitle: catalog.sheetTitle,
    scannedRows,
    matchedCount: planned.length,
    skippedCount,
    visualBreakdown,
    skipBreakdown,
    sampleTargets: planned.slice(0, 12).map((p) => ({
      rowNumber: p.rowNumber,
      postId: p.postId,
      targetCell: p.targetCellA1,
      visualKind: p.visualKind,
    })),
    warnings,
    errors,
    readyAiStudioCount: readyAiStudioIds.length,
    sheetsAuthorized: sheetsStatus.authorized,
    sheetsEmail: sheetsStatus.authorizedEmail,
    blockedSample: skipped.slice(0, 20),
  };

  return {
    report,
    catalog,
    planned,
    skipped,
    sheet: {
      spreadsheetId: meta.spreadsheetId,
      sheetId: meta.sheetId,
      sheetTitle: meta.sheetTitle,
      timeZone,
      postIdColIndex: postIdRef.colIndex,
      framesColIndex: framesRef.colIndex,
      thumbnailColIndex: thumbRef.colIndex,
      resultTargetColIndex: targetRef.colIndex,
      targetColumnLetter: targetRef.letter,
      rowCount: meta.rowCount,
      columnCount: meta.columnCount,
    },
    sheetsEmail: sheetsStatus.authorizedEmail,
  };
}
