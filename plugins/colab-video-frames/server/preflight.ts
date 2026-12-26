import { createHash } from 'node:crypto';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  assertNoColumnOverlap,
  evaluateRowFilter,
  isFormulaProtectedCell,
  isValidYmdFilter,
  parseFrameCellPayload,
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
import type { ColabFramesStore } from './store.js';
import type {
  ColabFramesConfig,
  FramePreflightReport,
  FrameSkipDetail,
  PlannedFrameRow,
  SheetInspectResult,
} from './types.js';

export function computeFrameSourceHash(
  postId: string,
  videoUrl: string,
  maxFrames: number,
  minFrames = 1,
): string {
  const hash = createHash('sha256')
    .update(postId)
    .update('\0')
    .update(videoUrl.trim())
    .update('\0')
    .update(String(maxFrames));
  if (minFrames > 1) {
    hash.update('\0').update(`min:${minFrames}`);
  }
  return hash.digest('hex').slice(0, 24);
}

/**
 * Positive match for the optional `postTypeCol` filter:
 * When the user configures a post type column, ONLY rows whose cell contains "视频"
 * (or English `video` / `reel`) are processed; all other rows (图文/图片/文字/空值等) are skipped.
 */
export function isPositiveVideoPostType(raw: string): boolean {
  const t = raw.trim();
  if (!t) return false;
  return /视频/i.test(t) || /\b(?:video|reel|reels)\b/i.test(t);
}

/**
 * Layer 2 URL pre-filter (0 Colab cost):
 * Detects unmistakably photo-only / image-only URLs while NEVER filtering generic
 * post URLs (e.g. `/posts/`, `/permalink.php`, `/story.php`, `instagram.com/p/`) that may contain videos.
 */
export function isObviousNonVideoUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (/\.(?:jpe?g|png|gif|webp|bmp|avif|svg|ico)$/.test(pathname)) {
    return true;
  }
  if (host === 'facebook.com' || host.endsWith('.facebook.com')) {
    if (
      /^\/photo(?:\.php)?(?:\/|$)/.test(pathname) ||
      pathname.includes('/photos/') ||
      pathname.startsWith('/media/set')
    ) {
      return true;
    }
  }
  return false;
}

export async function inspectSheetForFrames(
  host: PluginHostSdk,
  spreadsheetUrl: string,
): Promise<SheetInspectResult> {
  const cleanUrl = spreadsheetUrl.trim();
  if (!cleanUrl) throw Error('请先填写贴文 Google 表格链接');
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
    headers.push({
      colIndex: i,
      letter: columnIndexToA1(i),
      primary,
      secondary,
    });
  }
  return {
    spreadsheetId: meta.spreadsheetId,
    spreadsheetTitle: meta.spreadsheetTitle,
    sheetId: meta.sheetId,
    sheetTitle: meta.sheetTitle,
    timeZone: resolveEffectiveTimeZone(meta.timeZone),
    rowCount: meta.rowCount,
    columnCount: meta.columnCount,
    matchedBy: meta.matchedBy,
    headers,
  };
}

export interface FramesPlanOutput {
  readonly report: FramePreflightReport;
  readonly planned: readonly PlannedFrameRow[];
  readonly skipped: readonly FrameSkipDetail[];
  readonly sheet: {
    readonly spreadsheetId: string;
    readonly sheetId: number;
    readonly sheetTitle: string;
    readonly timeZone: string;
    readonly postIdColIndex: number;
    readonly videoUrlColIndex: number;
    readonly frameTargetColIndex: number;
    readonly targetColumnLetter: string;
    readonly rowCount: number;
    readonly columnCount: number;
  } | null;
  readonly sheetsEmail: string | null;
}

export async function buildFramesPlan(
  host: PluginHostSdk,
  cfg: ColabFramesConfig,
  store: ColabFramesStore,
): Promise<FramesPlanOutput> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const skipBreakdown: Record<string, number> = {};
  const incSkip = (code: string) => {
    skipBreakdown[code] = (skipBreakdown[code] ?? 0) + 1;
  };

  const [sheetsStatus, imageHostStatus, readyColabIds] = await Promise.all([
    host.googleSheets.status().catch(() => ({
      authorized: false,
      authorizedEmail: null,
      lastError: 'Google Sheets 状态读取失败',
    })),
    host.imageHost.getStatus?.().catch(() => null) ?? Promise.resolve(null),
    host.services?.getReadyProfileIds('colab').catch(() => [] as string[]) ??
      Promise.resolve([] as string[]),
  ]);

  const gyazoReady = imageHostStatus ? imageHostStatus.hasGyazoToken : true;
  const gyazoTokenCount = imageHostStatus?.gyazoTokenCount ?? 0;

  if (!sheetsStatus.authorized) {
    errors.push('Google Sheets 尚未授权，请先在主工作台完成 Google 登录授权');
  }
  if (imageHostStatus && !imageHostStatus.hasGyazoToken) {
    errors.push('未配置 Gyazo Access Token（视频抽帧已严格锁定 Gyazo，禁止自动回退 Google 网盘）');
  }
  if (readyColabIds.length === 0) {
    warnings.push('当前没有已就绪的 Colab 节点；预检可继续，正式抽帧前请先在上方勾选并启动 Colab');
  }

  if (!cfg.spreadsheetUrl.trim()) errors.push('请填写贴文 Google 表格链接（含工作表 gid）');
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
  if (cfg.minFrames > cfg.maxFrames) {
    errors.push('最低画面帧数量不能大于最大抽帧数量');
  }

  const postIdRef = parseStrictColumnLetter(cfg.postIdCol);
  const videoUrlRef = parseStrictColumnLetter(cfg.videoUrlCol);
  const dateRef = parseStrictColumnLetter(cfg.publishedAtCol);
  const likesRef = parseStrictColumnLetter(cfg.likesCol);
  const postTypeRef = cfg.postTypeCol.trim() ? parseStrictColumnLetter(cfg.postTypeCol) : null;
  const targetRef = parseStrictColumnLetter(cfg.frameTargetCol);

  if (!postIdRef) errors.push('贴文 ID 列字母无效（例如 A）');
  if (!videoUrlRef) errors.push('视频链接列字母无效（例如 B）');
  if (!dateRef) errors.push('发布日期列字母无效（例如 C）');
  if (!likesRef) errors.push('点赞数量列字母无效（例如 E）');
  if (cfg.postTypeCol.trim() && !postTypeRef) errors.push('贴文类型列字母无效');
  if (!targetRef) {
    errors.push('请明确指定镜头帧回填列字母（例如 AN，系统不会自动推测空列）');
  }

  if (targetRef) {
    try {
      assertNoColumnOverlap(targetRef.colIndex, '镜头帧回填列', [
        { label: '贴文 ID 列', colIndex: postIdRef?.colIndex ?? null },
        { label: '视频链接列', colIndex: videoUrlRef?.colIndex ?? null },
        { label: '发布日期列', colIndex: dateRef?.colIndex ?? null },
        { label: '点赞数量列', colIndex: likesRef?.colIndex ?? null },
        { label: '贴文类型列', colIndex: postTypeRef?.colIndex ?? null },
      ]);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const emptyReport = (): FramePreflightReport => ({
    ok: false,
    checkedAtMs: Date.now(),
    spreadsheetId: '',
    sheetId: -1,
    sheetTitle: '',
    timeZone: 'UTC',
    targetColumnLetter: targetRef?.letter ?? '',
    scannedRows: 0,
    matchedCount: 0,
    skippedCount: 0,
    skipBreakdown,
    sampleTargets: [],
    warnings,
    errors,
    readyColabCount: readyColabIds.length,
    gyazoReady,
    gyazoTokenCount,
    sheetsAuthorized: sheetsStatus.authorized,
    sheetsEmail: sheetsStatus.authorizedEmail,
    blockedSample: [],
  });

  if (
    !sheetsStatus.authorized ||
    !cfg.spreadsheetUrl.trim() ||
    !postIdRef ||
    !videoUrlRef ||
    !dateRef ||
    !likesRef ||
    !targetRef ||
    errors.some((e) => e.includes('COLUMN_OVERLAP') || e.includes('格式无效') || e.includes('不能'))
  ) {
    return {
      report: emptyReport(),
      planned: [],
      skipped: [],
      sheet: null,
      sheetsEmail: sheetsStatus.authorizedEmail,
    };
  }

  const gid = parseSpreadsheetGid(cfg.spreadsheetUrl);
  if (gid === null) {
    warnings.push(
      '表格链接未包含 #gid=，已默认定位到首个工作表；建议粘贴完整含 gid 的链接（gid=0 有效）',
    );
  }
  const meta = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: cfg.spreadsheetUrl,
    ...(gid !== null ? { gid, strictGid: true } : {}),
    priority: 'gid-first',
  });
  const timeZone = resolveEffectiveTimeZone(meta.timeZone);
  if (!meta.timeZone) {
    warnings.push('未能读取表格时区，暂按 UTC 解释自然日');
  }

  if (targetRef.colIndex >= meta.columnCount && meta.columnCount > 0) {
    errors.push(
      `镜头帧回填列 ${targetRef.letter} 超出工作表当前列数（共 ${meta.columnCount} 列），插件不会自动建列`,
    );
    return {
      report: {
        ...emptyReport(),
        spreadsheetId: meta.spreadsheetId,
        sheetId: meta.sheetId,
        sheetTitle: meta.sheetTitle,
        timeZone,
      },
      planned: [],
      skipped: [],
      sheet: null,
      sheetsEmail: sheetsStatus.authorizedEmail,
    };
  }

  const columns = [
    postIdRef.colIndex,
    videoUrlRef.colIndex,
    dateRef.colIndex,
    likesRef.colIndex,
    targetRef.colIndex,
    ...(postTypeRef ? [postTypeRef.colIndex] : []),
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
      formulaColumns: [videoUrlRef.colIndex, targetRef.colIndex],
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

  const planned: PlannedFrameRow[] = [];
  const skipped: FrameSkipDetail[] = [];

  for (let r = cfg.startRow; r <= scanEndRow; r += 1) {
    const postId = preserveExactPostId(sparse.getFormatted(r, postIdRef.colIndex));
    const urlFmt = sparse.getFormatted(r, videoUrlRef.colIndex);
    const urlFormula = sparse.getFormula(r, videoUrlRef.colIndex);
    const videoUrl = sparse.getUrl(r, videoUrlRef.colIndex).trim();
    const targetFmt = sparse.getFormatted(r, targetRef.colIndex);
    const targetFormula = sparse.getFormula(r, targetRef.colIndex);
    const postTypeRaw = postTypeRef ? sparse.getFormatted(r, postTypeRef.colIndex) : '';

    if (!postId && !videoUrl && !targetFmt.trim()) {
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
      const parsedFrame = parseFrameCellPayload(targetFmt);
      const machineVal = store.getMachineReceiptValue(
        meta.spreadsheetId,
        meta.sheetId,
        postId,
        targetRef.colIndex,
      );
      if (!parsedFrame.ok && targetFmt.trim() !== machineVal) {
        incSkip('MANUAL_VALUE_PROTECTED');
        skipped.push({
          rowNumber: r,
          postId,
          reasonCode: 'MANUAL_VALUE_PROTECTED',
          reason: `目标格 ${targetRef.letter}${r} 为非镜头帧链接或机器数据（疑为人工备注），已保护跳过`,
        });
        continue;
      }
    }
    if (postTypeRef && !isPositiveVideoPostType(postTypeRaw)) {
      incSkip('NON_VIDEO_TYPE_SKIPPED');
      continue;
    }
    if (!videoUrl) {
      incSkip('MISSING_VIDEO_URL');
      skipped.push({
        rowNumber: r,
        postId,
        reasonCode: 'MISSING_VIDEO_URL',
        reason: '缺少视频链接，已跳过',
      });
      continue;
    }
    if (isObviousNonVideoUrl(videoUrl)) {
      incSkip('NON_VIDEO_URL_SKIPPED');
      continue;
    }
    const sourceHash = computeFrameSourceHash(postId, videoUrl, cfg.maxFrames, cfg.minFrames);
    if (
      cfg.skipExisting &&
      store.hasNonVideoReceipt(meta.spreadsheetId, meta.sheetId, postId, sourceHash)
    ) {
      incSkip('NON_VIDEO_CACHED');
      continue;
    }

    planned.push({
      rowNumber: r,
      postId,
      videoUrl,
      sourceHash,
      targetCellA1: `${targetRef.letter}${r}`,
      targetColIndex: targetRef.colIndex,
      publishedYmd: filterRes.publishedYmd,
      likes: filterRes.likes,
      baselineTargetFormatted: targetFmt,
      baselineTargetFormula: targetFormula,
      baselineUrlFormatted: urlFmt,
      baselineUrlFormula: urlFormula,
      ...(postTypeRef ? { baselineTypeFormatted: postTypeRaw } : {}),
    });
  }

  const skippedCount = Object.values(skipBreakdown).reduce((a, b) => a + b, 0);
  const report: FramePreflightReport = {
    ok: errors.length === 0,
    checkedAtMs: Date.now(),
    spreadsheetId: meta.spreadsheetId,
    sheetId: meta.sheetId,
    sheetTitle: meta.sheetTitle,
    timeZone,
    targetColumnLetter: targetRef.letter,
    scannedRows,
    matchedCount: planned.length,
    skippedCount,
    skipBreakdown,
    sampleTargets: planned.slice(0, 12).map((p) => ({
      rowNumber: p.rowNumber,
      postId: p.postId,
      targetCell: p.targetCellA1,
      publishedYmd: p.publishedYmd,
      likes: p.likes,
    })),
    warnings,
    errors,
    readyColabCount: readyColabIds.length,
    gyazoReady,
    gyazoTokenCount,
    sheetsAuthorized: sheetsStatus.authorized,
    sheetsEmail: sheetsStatus.authorizedEmail,
    blockedSample: skipped.slice(0, 20),
  };

  return {
    report,
    planned,
    skipped,
    sheet: {
      spreadsheetId: meta.spreadsheetId,
      sheetId: meta.sheetId,
      sheetTitle: meta.sheetTitle,
      timeZone,
      postIdColIndex: postIdRef.colIndex,
      videoUrlColIndex: videoUrlRef.colIndex,
      frameTargetColIndex: targetRef.colIndex,
      targetColumnLetter: targetRef.letter,
      rowCount: meta.rowCount,
      columnCount: meta.columnCount,
    },
    sheetsEmail: sheetsStatus.authorizedEmail,
  };
}
