import {
  isAbortedBeforeSendError,
  type PluginHostSdk,
  type PostPlatform,
  type UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import {
  chunkSheetRecords,
  coalesceColumnSpans,
  columnIndexToA1,
  computeSafeAppendAnchorRow,
  looksLikeSecondaryHeaderRow,
  quoteSheetTitle,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import { runEnrichmentPipeline } from './enrichment-pipeline.js';
import { evaluateFacebookPagePostAttribution } from '../shared/fb-page-attribution.js';
import {
  prepareWriteWithQuotaRevalidation,
  runWithPreAcquiredWritePermit,
  SheetsQuotaAbortedError,
  type AccountSheetsQuotaScheduler,
  type BatchSheetsMetricsCollector,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { LibraryDirectoryRecord, LibrarySyncBindingGuard } from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
  fingerprintPayload,
  isConfirmedUnauthorizedError,
  isRateLimitOrTransientError,
  parseConfirmedRateLimitError,
  sleepAbortableMs,
  type SubSheetAppendIntentPayload,
  type SubSheetUpdateIntentPayload,
} from './library-write-helpers.js';
import { isCellFormulaProtected, type StrictSubSheetSnapshot } from './library-write-planner.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS,
  DEFAULT_WRITE_CHUNK_MAX_BYTES,
  DEFAULT_WRITE_CHUNK_MAX_CELLS,
  exactPostIdentityKey,
  normalizeHeaderSignature,
  summarizeWriteIntents,
  type PlannedAppendRowItem,
  type PlannedCellDiffItem,
  type SinglePageUpdateOptions,
  type WriteBatchTelemetry,
  type WriteConflictItem,
  type WriteIntentRecord,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import { ExportEnrichOptionsSchema } from './types.js';

export type StageTelemetryUpdater = (
  telemetry: WriteBatchTelemetry,
  stage: WriteStageId,
  status: WriteStageStatus,
  detail: string,
  patch?: Partial<WriteBatchTelemetry>,
) => WriteBatchTelemetry;

export async function runStage3Enrichment(params: {
  readonly rawHost: PluginHostSdk;
  readonly rawPosts: readonly UnifiedPostRecord[];
  readonly options: SinglePageUpdateOptions;
  readonly skipEnrich: boolean;
  readonly signal: AbortSignal;
  readonly initialTelemetry: WriteBatchTelemetry;
  readonly now: () => number;
  readonly updateStage: StageTelemetryUpdater;
  readonly onTelemetry: (telemetry: WriteBatchTelemetry) => void;
  readonly enrichHook?: (ctx: {
    readonly posts: readonly UnifiedPostRecord[];
    readonly options: SinglePageUpdateOptions;
    readonly signal: AbortSignal;
    readonly reportEnrich: (patch: Partial<WriteBatchTelemetry['enrich']>) => void;
  }) => Promise<readonly UnifiedPostRecord[]>;
}): Promise<{
  readonly posts: readonly UnifiedPostRecord[];
  readonly telemetry: WriteBatchTelemetry;
}> {
  const { rawHost, rawPosts, options, skipEnrich, signal, now, updateStage, onTelemetry } = params;
  let telemetry = params.initialTelemetry;
  let enrichedPosts: readonly UnifiedPostRecord[] = rawPosts;

  const shouldRunEnrich =
    !skipEnrich &&
    rawPosts.length > 0 &&
    Boolean(
      options.enrich &&
      (options.enrich.translateText ||
        options.enrich.ocrImages ||
        options.enrich.translateOcr ||
        options.enrich.transcribeAudio ||
        options.enrich.rehostImages),
    );

  if (!shouldRunEnrich) {
    telemetry = updateStage(
      telemetry,
      'enrich',
      'done',
      rawPosts.length === 0 ? '无新增候选贴文，跳过内容补齐' : '未启用额外补齐项，直接进入写表核对',
    );
    return { posts: enrichedPosts, telemetry };
  }

  const enrichOpts = ExportEnrichOptionsSchema.parse(options.enrich ?? {});
  const translateTotal = enrichOpts.translateText
    ? rawPosts.filter((p) => p.contentText.trim() && !p.contentTextTranslated.trim()).length
    : 0;
  const ocrTotal =
    enrichOpts.ocrImages || enrichOpts.translateOcr
      ? rawPosts.filter((p) => p.imageUrls.length > 0 && !p.ocrText.trim()).length
      : 0;
  const audioTotal = enrichOpts.transcribeAudio
    ? rawPosts.filter((p) => p.postType === '视频' || p.postType === '短视频').length
    : 0;

  telemetry = updateStage(
    telemetry,
    'enrich',
    'running',
    `正文翻译 0/${translateTotal} · 图片识别 0/${ocrTotal} · 音频转写 0/${audioTotal}`,
    {
      enrich: {
        translateDone: 0,
        translateTotal,
        ocrDone: 0,
        ocrTotal,
        audioDone: 0,
        audioTotal,
        waitingService:
          translateTotal > 0
            ? '翻译服务'
            : ocrTotal > 0
              ? 'OCR 服务'
              : audioTotal > 0
                ? 'NotebookLM'
                : null,
        waitingSinceMs: now(),
      },
    },
  );
  onTelemetry(telemetry);

  if (params.enrichHook) {
    enrichedPosts = await params.enrichHook({
      posts: rawPosts,
      options,
      signal,
      reportEnrich: (patch) => {
        const nextEnrich = { ...telemetry.enrich, ...patch };
        const waitTxt = nextEnrich.waitingService ? ` · 等待 ${nextEnrich.waitingService}` : '';
        telemetry = updateStage(
          telemetry,
          'enrich',
          'running',
          `正文翻译 ${nextEnrich.translateDone}/${nextEnrich.translateTotal} · 图片识别 ${nextEnrich.ocrDone}/${nextEnrich.ocrTotal} · 音频转写 ${nextEnrich.audioDone}/${nextEnrich.audioTotal}${waitTxt}`,
          { enrich: nextEnrich },
        );
        onTelemetry(telemetry);
      },
    });
  } else {
    const enrichedRes = await runEnrichmentPipeline({
      host: rawHost,
      posts: rawPosts,
      options: enrichOpts,
      signal,
      onStageProgress: (stageLabel, workingPosts) => {
        const tDone = workingPosts.filter((p) => p.contentTextTranslated.trim().length > 0).length;
        const oDone = workingPosts.filter((p) => p.ocrText.trim().length > 0).length;
        const aDone = workingPosts.filter(
          (p) => p.audioTextTranslated.trim().length > 0 || p.audioText.trim().length > 0,
        ).length;
        const waitingSvc = /音频|NotebookLM|Colab/i.test(stageLabel)
          ? 'NotebookLM / Colab'
          : /OCR|图片/i.test(stageLabel)
            ? 'Google Lens / OCR'
            : /翻译/i.test(stageLabel)
              ? '翻译服务'
              : null;
        telemetry = updateStage(telemetry, 'enrich', 'running', stageLabel, {
          enrich: {
            translateDone: Math.min(tDone, translateTotal),
            translateTotal,
            ocrDone: Math.min(oDone, ocrTotal),
            ocrTotal,
            audioDone: Math.min(aDone, audioTotal),
            audioTotal,
            waitingService: waitingSvc,
            waitingSinceMs: waitingSvc ? now() : null,
          },
        });
        onTelemetry(telemetry);
      },
    });
    enrichedPosts = enrichedRes.posts;
  }

  telemetry = updateStage(
    telemetry,
    'enrich',
    'done',
    `补齐完成：正文 ${telemetry.enrich.translateTotal} · 图片 ${telemetry.enrich.ocrTotal} · 音频 ${telemetry.enrich.audioTotal}`,
    {
      enrich: {
        ...telemetry.enrich,
        translateDone: telemetry.enrich.translateTotal,
        ocrDone: telemetry.enrich.ocrTotal,
        audioDone: telemetry.enrich.audioTotal,
        waitingService: null,
        waitingSinceMs: null,
      },
    },
  );
  return { posts: enrichedPosts, telemetry };
}

export type PreChunkVerifyResult =
  | { readonly ok: true; readonly liveAnchorRow?: number }
  | {
      readonly ok: false;
      readonly kind: 'auth_switch' | 'binding_changed' | 'drift';
      readonly reason: string;
      readonly conflicts: readonly WriteConflictItem[];
    };

/**
 * Single shared pre-write guard executed before EVERY real chunk commit (both initial multi-chunk
 * submission and explicit resume). Verifies live OAuth account, binding generation, strict gid tab
 * identity, header signature, and compact sparse live cells/IDs (zero full-table reloads).
 */
export async function verifyChunkTargetBeforeWrite(params: {
  readonly rawHost: PluginHostSdk;
  readonly readHost: PluginHostSdk;
  readonly accountScope: string;
  readonly platform: PostPlatform;
  readonly targetPageUrl?: string;
  readonly resolvedTargetOwnerId?: string | null;
  readonly intent: WriteIntentRecord;
  readonly payload: SubSheetUpdateIntentPayload | SubSheetAppendIntentPayload;
  readonly expectedHeaderSignature: string;
  readonly postIdColIdx: number;
  readonly dataStartRow: number;
  readonly assertBindingStillCurrent: () => void;
  readonly skipRemoteCheck?: boolean;
}): Promise<PreChunkVerifyResult> {
  const {
    rawHost,
    readHost,
    accountScope,
    platform,
    targetPageUrl,
    resolvedTargetOwnerId,
    intent,
    payload,
    expectedHeaderSignature,
    postIdColIdx,
    dataStartRow,
    assertBindingStillCurrent,
    skipRemoteCheck,
  } = params;

  try {
    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
  } catch (authErr) {
    return {
      ok: false,
      kind: 'auth_switch',
      reason: authErr instanceof Error ? authErr.message : String(authErr),
      conflicts: [],
    };
  }

  try {
    assertBindingStillCurrent();
  } catch (bindErr) {
    return {
      ok: false,
      kind: 'binding_changed',
      reason: bindErr instanceof Error ? bindErr.message : String(bindErr),
      conflicts: [],
    };
  }

  if (targetPageUrl && payload.kind === 'subsheet_append' && payload.rows.length > 0) {
    const attrConflicts: WriteConflictItem[] = [];
    for (const row of payload.rows) {
      const authorId =
        row.authorId ?? row.expectedCells.find((c) => c.columnKey === 'authorId')?.expectedValue;
      const evalRes = evaluateFacebookPagePostAttribution({
        platform,
        targetPageUrl,
        ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
        authorId: authorId ?? '',
        postUrl: row.postUrl,
        ...(row.attributionAuthorIds ? { attributionAuthorIds: row.attributionAuthorIds } : {}),
        ...(row.attributionUrls ? { attributionUrls: row.attributionUrls } : {}),
      });
      if (evalRes.status === 'conflict') {
        attrConflicts.push({
          kind: 'PAGE_ATTRIBUTION_CONFLICT',
          postId: row.postId,
          postUrl: row.postUrl,
          sheetRowNumber: null,
          message:
            evalRes.message ??
            `分片 #${intent.chunkIndex + 1} 提交前检测到归属待核对冲突（${row.postId}），已停止写入`,
        });
      }
    }
    if (attrConflicts.length > 0) {
      return {
        ok: false,
        kind: 'drift',
        reason:
          attrConflicts[0]?.message ??
          `分片 #${intent.chunkIndex + 1} 包含专页归属待核对冲突，已停止写入`,
        conflicts: attrConflicts,
      };
    }
  }

  if (skipRemoteCheck) {
    return { ok: true };
  }

  try {
    const liveMeta = await resolveSheetTabMeta({
      host: readHost,
      spreadsheetUrlOrId: intent.spreadsheetId,
      gid: intent.sheetGid,
      priority: 'gid-first',
      strictGid: true,
    });
    if (
      liveMeta.spreadsheetId !== intent.spreadsheetId ||
      liveMeta.sheetId !== intent.sheetGid ||
      liveMeta.sheetTitle !== intent.sheetTitle
    ) {
      return {
        ok: false,
        kind: 'drift',
        reason: `分片 #${intent.chunkIndex + 1} 提交前检测到子表 gid=${intent.sheetGid} 页签变化或被替换，已停止后续分片`,
        conflicts: [],
      };
    }

    const quotedTitle = quoteSheetTitle(liveMeta.sheetTitle);
    const maxDataRow = Math.max(dataStartRow, liveMeta.rowCount || 1000);
    const idColLetter = columnIndexToA1(postIdColIdx);
    const useMergedBatchGet = Boolean(readHost.googleSheets.readRanges);

    const checkLiveHeaderSignature = (
      rawRow1: readonly string[],
      rawRow2: readonly string[],
    ): PreChunkVerifyResult | null => {
      const hasSecondHeader = rawRow2.length > 0 && looksLikeSecondaryHeaderRow(rawRow1, rawRow2);
      const secondaryHeaders = hasSecondHeader ? rawRow2 : [];
      const liveCombined = rawRow1.map(
        (h1, idx) => String(h1 ?? '').trim() || String(secondaryHeaders[idx] ?? '').trim(),
      );
      if (normalizeHeaderSignature(liveCombined) !== expectedHeaderSignature) {
        return {
          ok: false,
          kind: 'drift',
          reason: `分片 #${intent.chunkIndex + 1} 提交前检测到子表表头或列顺序已移动，已停止后续分片，请重新预览`,
          conflicts: [
            {
              kind: 'HEADER_CHANGED',
              postId: '',
              postUrl: '',
              sheetRowNumber: 1,
              message: `分片 #${intent.chunkIndex + 1} 提交前检测到子表表头变化`,
            },
          ],
        };
      }
      return null;
    };

    if (payload.kind === 'subsheet_update' && payload.cells.length > 0) {
      const rowNums = payload.cells.map((c) => c.sheetRowNumber);
      const minRow = Math.min(...rowNums);
      const maxRow = Math.max(...rowNums);
      const colsToCheck = [...new Set([postIdColIdx, ...payload.cells.map((c) => c.colIndex)])];

      const liveRowsByExactId = new Map<string, number[]>();
      const cellFormattedByKey = new Map<string, string>();
      const cellFormulaByKey = new Map<string, string>();

      if (useMergedBatchGet && readHost.googleSheets.readRanges) {
        const spans = coalesceColumnSpans(colsToCheck);
        const targetSpanRanges = spans.map(
          (sp) =>
            `${quotedTitle}!${columnIndexToA1(sp.startCol)}${minRow}:${columnIndexToA1(sp.endCol)}${maxRow}`,
        );
        const formattedRanges = [
          `${quotedTitle}!1:2`,
          `${quotedTitle}!${idColLetter}${dataStartRow}:${idColLetter}${maxDataRow}`,
          ...targetSpanRanges,
        ];
        const [formattedBlocks, formulaBlocks] = await Promise.all([
          readHost.googleSheets.readRanges(liveMeta.spreadsheetId, formattedRanges, {
            renderOption: 'FORMATTED_VALUE',
            majorDimension: 'ROWS',
          }),
          readHost.googleSheets.readRanges(liveMeta.spreadsheetId, targetSpanRanges, {
            renderOption: 'FORMULA',
            majorDimension: 'ROWS',
          }),
        ]);
        const headerRows = formattedBlocks[0] ?? [];
        const headerErr = checkLiveHeaderSignature(headerRows[0] ?? [], headerRows[1] ?? []);
        if (headerErr) return headerErr;

        const idRows = formattedBlocks[1] ?? [];
        for (let i = 0; i < idRows.length; i += 1) {
          const rawId = String(idRows[i]?.[0] ?? '').trim();
          if (!rawId) continue;
          const key = exactPostIdentityKey(platform, rawId);
          if (!key) continue;
          const arr = liveRowsByExactId.get(key) ?? [];
          arr.push(dataStartRow + i);
          liveRowsByExactId.set(key, arr);
        }

        for (let sIdx = 0; sIdx < spans.length; sIdx += 1) {
          const sp = spans[sIdx];
          if (!sp) continue;
          const fBlock = formattedBlocks[2 + sIdx] ?? [];
          const formBlock = formulaBlocks[sIdx] ?? [];
          for (let rOff = 0; rOff <= maxRow - minRow; rOff += 1) {
            const rowNumber = minRow + rOff;
            const fRow = fBlock[rOff] ?? [];
            const formRow = formBlock[rOff] ?? [];
            for (let col = sp.startCol; col <= sp.endCol; col += 1) {
              const cOff = col - sp.startCol;
              const cellKey = `${rowNumber}:${col}`;
              cellFormattedByKey.set(cellKey, String(fRow[cOff] ?? ''));
              cellFormulaByKey.set(cellKey, String(formRow[cOff] ?? ''));
            }
          }
        }
      } else {
        const liveHeaderProbe = await readSheetHeaderRows(
          readHost,
          liveMeta.spreadsheetId,
          liveMeta.sheetTitle,
        );
        const headerErr = checkLiveHeaderSignature(
          liveHeaderProbe.headers,
          liveHeaderProbe.secondaryHeaders ?? [],
        );
        if (headerErr) return headerErr;

        const [liveIdCol, liveRange] = await Promise.all([
          readSparseColumns({
            host: readHost,
            spreadsheetId: liveMeta.spreadsheetId,
            sheetTitle: liveMeta.sheetTitle,
            columns: [postIdColIdx],
            startRow: dataStartRow,
            maxSheetRowCount: liveMeta.rowCount,
            maxSheetColumnCount: liveMeta.columnCount,
          }),
          readSparseColumns({
            host: readHost,
            spreadsheetId: liveMeta.spreadsheetId,
            sheetTitle: liveMeta.sheetTitle,
            columns: colsToCheck,
            formulaColumns: colsToCheck,
            startRow: minRow,
            endRow: maxRow,
            maxSheetRowCount: liveMeta.rowCount,
            maxSheetColumnCount: liveMeta.columnCount,
          }),
        ]);
        for (let r = dataStartRow; r <= liveIdCol.lastRow; r += 1) {
          const rawId = liveIdCol.getFormatted(r, postIdColIdx).trim();
          if (!rawId) continue;
          const key = exactPostIdentityKey(platform, rawId);
          if (!key) continue;
          const arr = liveRowsByExactId.get(key) ?? [];
          arr.push(r);
          liveRowsByExactId.set(key, arr);
        }
        for (let r = minRow; r <= maxRow; r += 1) {
          for (const col of colsToCheck) {
            const cellKey = `${r}:${col}`;
            cellFormattedByKey.set(cellKey, liveRange.getFormatted(r, col));
            cellFormulaByKey.set(cellKey, liveRange.getFormula(r, col));
          }
        }
      }

      const conflicts: WriteConflictItem[] = [];
      for (const cell of payload.cells) {
        const key = exactPostIdentityKey(platform, cell.postId);
        const dupRows = key ? (liveRowsByExactId.get(key) ?? []) : [];
        if (dupRows.length > 1) {
          conflicts.push({
            kind: 'DUPLICATE_SHEET_ID',
            postId: cell.postId,
            postUrl: '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `分片 #${intent.chunkIndex + 1} 提交前检测到精确 ID「${cell.postId}」在全表存在 ${dupRows.length} 行重复（第 ${dupRows.join(', ')} 行），已停止更新并保留所有原值`,
          });
          continue;
        }
        const livePid = (
          cellFormattedByKey.get(`${cell.sheetRowNumber}:${postIdColIdx}`) ?? ''
        ).trim();
        if (livePid !== cell.postId || dupRows.length !== 1 || dupRows[0] !== cell.sheetRowNumber) {
          conflicts.push({
            kind: 'ROW_IDENTITY_CHANGED',
            postId: cell.postId,
            postUrl: '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `分片 #${intent.chunkIndex + 1} 提交前检测到第 ${cell.sheetRowNumber} 行贴文 ID 已变化（预期「${cell.postId}」，实际「${livePid}」）`,
          });
          continue;
        }
        const liveCell = {
          formatted: cellFormattedByKey.get(`${cell.sheetRowNumber}:${cell.colIndex}`) ?? '',
          formula: cellFormulaByKey.get(`${cell.sheetRowNumber}:${cell.colIndex}`) ?? '',
        };
        if (isCellFormulaProtected(liveCell) && payload.valueInputOption !== 'USER_ENTERED') {
          conflicts.push({
            kind: 'FORMULA_CELL_PROTECTED',
            postId: cell.postId,
            postUrl: '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `分片 #${intent.chunkIndex + 1} 提交前检测到第 ${cell.sheetRowNumber} 行「${cell.columnHeader}」为公式格（${liveCell.formula.slice(0, 40)}），保留原公式`,
          });
          continue;
        }
        if (
          liveCell.formatted !== cell.baselineFormatted ||
          liveCell.formula !== cell.baselineFormula
        ) {
          conflicts.push({
            kind: 'CELL_CHANGED_CONFLICT',
            postId: cell.postId,
            postUrl: '',
            sheetRowNumber: cell.sheetRowNumber,
            columnKey: cell.columnKey,
            columnHeader: cell.columnHeader,
            message: `分片 #${intent.chunkIndex + 1} 提交前检测到第 ${cell.sheetRowNumber} 行「${cell.columnHeader}」原值已被修改（原「${cell.baselineFormatted}」→ 现「${liveCell.formatted}」），已保留人工值`,
          });
        }
      }
      if (conflicts.length > 0) {
        return {
          ok: false,
          kind: 'drift',
          reason: conflicts[0]?.message ?? '分片更新前检测到目标单元格冲突，已停止后续分片',
          conflicts,
        };
      }
      return { ok: true };
    }

    if (payload.kind === 'subsheet_append' && payload.rows.length > 0) {
      const liveRowsByExactId = new Map<string, number[]>();
      let lastIdPopulatedRow = dataStartRow - 1;

      if (useMergedBatchGet && readHost.googleSheets.readRanges) {
        const blocks = await readHost.googleSheets.readRanges(
          liveMeta.spreadsheetId,
          [
            `${quotedTitle}!1:2`,
            `${quotedTitle}!${idColLetter}${dataStartRow}:${idColLetter}${maxDataRow}`,
          ],
          {
            renderOption: 'FORMATTED_VALUE',
            majorDimension: 'ROWS',
          },
        );
        const headerRows = blocks[0] ?? [];
        const headerErr = checkLiveHeaderSignature(headerRows[0] ?? [], headerRows[1] ?? []);
        if (headerErr) return headerErr;

        const idRows = blocks[1] ?? [];
        for (let i = 0; i < idRows.length; i += 1) {
          const rawId = String(idRows[i]?.[0] ?? '').trim();
          if (!rawId) continue;
          const rowNum = dataStartRow + i;
          if (rowNum > lastIdPopulatedRow) lastIdPopulatedRow = rowNum;
          const key = exactPostIdentityKey(platform, rawId);
          if (!key) continue;
          const arr = liveRowsByExactId.get(key) ?? [];
          arr.push(rowNum);
          liveRowsByExactId.set(key, arr);
        }
      } else {
        const liveHeaderProbe = await readSheetHeaderRows(
          readHost,
          liveMeta.spreadsheetId,
          liveMeta.sheetTitle,
        );
        const headerErr = checkLiveHeaderSignature(
          liveHeaderProbe.headers,
          liveHeaderProbe.secondaryHeaders ?? [],
        );
        if (headerErr) return headerErr;

        const liveIdCol = await readSparseColumns({
          host: readHost,
          spreadsheetId: liveMeta.spreadsheetId,
          sheetTitle: liveMeta.sheetTitle,
          columns: [postIdColIdx],
          startRow: dataStartRow,
          maxSheetRowCount: liveMeta.rowCount,
          maxSheetColumnCount: liveMeta.columnCount,
        });
        lastIdPopulatedRow = liveIdCol.lastRow;
        for (let r = dataStartRow; r <= liveIdCol.lastRow; r += 1) {
          const rawId = liveIdCol.getFormatted(r, postIdColIdx).trim();
          if (!rawId) continue;
          const key = exactPostIdentityKey(platform, rawId);
          if (!key) continue;
          const arr = liveRowsByExactId.get(key) ?? [];
          arr.push(r);
          liveRowsByExactId.set(key, arr);
        }
      }

      const conflicts: WriteConflictItem[] = [];
      for (const appRow of payload.rows) {
        const key = exactPostIdentityKey(platform, appRow.postId);
        if (!key) {
          conflicts.push({
            kind: 'UNRELIABLE_POST_IDENTITY',
            postId: appRow.postId,
            postUrl: appRow.postUrl,
            sheetRowNumber: null,
            message: `分片 #${intent.chunkIndex + 1} 待追加贴文缺少有效精确 ID，已停止提交`,
          });
          continue;
        }
        const existingRows = liveRowsByExactId.get(key);
        if (existingRows && existingRows.length > 0) {
          conflicts.push({
            kind: 'DUPLICATE_SHEET_ID',
            postId: appRow.postId,
            postUrl: appRow.postUrl,
            sheetRowNumber: existingRows[0] ?? null,
            message: `分片 #${intent.chunkIndex + 1} 追加前检测到精确 ID「${appRow.postId}」已存在于子表第 ${existingRows.join(', ')} 行（来源外部/未确认），已保留原行并隔离冲突，禁止重复追加`,
          });
        }
      }
      if (conflicts.length > 0) {
        return {
          ok: false,
          kind: 'drift',
          reason: conflicts[0]?.message ?? '分片追加前检测到子表已存在相同精确 ID，已停止追加',
          conflicts,
        };
      }
      const liveAnchorRow = computeSafeAppendAnchorRow(
        Math.max(dataStartRow - 1, lastIdPopulatedRow),
        liveMeta.rowCount,
      );
      return { ok: true, liveAnchorRow };
    }

    const fallbackHeaderProbe = await readSheetHeaderRows(
      readHost,
      liveMeta.spreadsheetId,
      liveMeta.sheetTitle,
    );
    const fallbackErr = checkLiveHeaderSignature(
      fallbackHeaderProbe.headers,
      fallbackHeaderProbe.secondaryHeaders ?? [],
    );
    if (fallbackErr) return fallbackErr;

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      kind: 'drift',
      reason: err instanceof Error ? err.message : String(err),
      conflicts: [],
    };
  }
}

export async function createAndSubmitSubSheetIntents(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly collector?: BatchSheetsMetricsCollector;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
  readonly readHost?: PluginHostSdk;
  readonly accountScope: string;
  readonly batchId: string;
  readonly directory: LibraryDirectoryRecord;
  readonly platform: PostPlatform;
  readonly targetPageUrl?: string;
  readonly resolvedTargetOwnerId?: string | null;
  readonly masterSheetGid: number;
  readonly preCommitSnapshot: StrictSubSheetSnapshot;
  readonly approvedUpdates: readonly PlannedCellDiffItem[];
  readonly approvedAppends: readonly PlannedAppendRowItem[];
  readonly conflictCount: number;
  readonly quarantineCount: number;
  readonly guard: LibrarySyncBindingGuard;
  readonly assertBindingStillCurrent: () => void;
  readonly isPauseOrStopRequested: () => boolean;
  readonly signal?: AbortSignal;
  readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
  readonly initialTelemetry: WriteBatchTelemetry;
  readonly now: () => number;
  readonly updateStage: StageTelemetryUpdater;
  readonly pushBatch: (patch: Parameters<PostLibraryWriteStore['updateBatch']>[2]) => unknown;
  readonly onAfterChunkSubmitted?: (chunkIndex: number) => Promise<void> | void;
}): Promise<{
  readonly plannedIntents: readonly WriteIntentRecord[];
  readonly submittedChunks: number;
  readonly hasUncertainSubsheet: boolean;
  readonly abortedByAuthSwitch: boolean;
  readonly stoppedByPreChunkDrift: boolean;
  readonly pausedDuringWrite: boolean;
  readonly revokedPermitReason: string | null;
  readonly driftReason: string | null;
  readonly telemetry: WriteBatchTelemetry;
}> {
  const {
    rawHost,
    writeStore,
    sandbox,
    metrics,
    collector,
    quota,
    onQuotaWait,
    accountScope,
    batchId,
    directory,
    platform,
    targetPageUrl,
    resolvedTargetOwnerId,
    masterSheetGid,
    preCommitSnapshot,
    approvedUpdates,
    approvedAppends,
    conflictCount,
    quarantineCount,
    assertBindingStillCurrent,
    isPauseOrStopRequested,
    now,
    updateStage,
    pushBatch,
  } = params;

  const rawUpdates = approvedUpdates.filter((u) => u.valueInputOption === 'RAW');
  const formulaUpdates = approvedUpdates.filter((u) => u.valueInputOption === 'USER_ENTERED');
  const rawUpdateChunks = chunkSheetRecords(
    rawUpdates,
    DEFAULT_WRITE_CHUNK_MAX_CELLS,
    DEFAULT_WRITE_CHUNK_MAX_BYTES,
  );
  const formulaUpdateChunks = chunkSheetRecords(
    formulaUpdates,
    DEFAULT_WRITE_CHUNK_MAX_CELLS,
    DEFAULT_WRITE_CHUNK_MAX_BYTES,
  );
  const appendChunks = chunkSheetRecords(
    approvedAppends,
    DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS,
    DEFAULT_WRITE_CHUNK_MAX_BYTES,
  );

  const plannedIntents: WriteIntentRecord[] = [];
  let chunkSeq = 0;

  const pushUpdateChunks = (
    chunks: ReadonlyArray<readonly PlannedCellDiffItem[]>,
    valueInputOption: 'RAW' | 'USER_ENTERED',
  ): void => {
    for (const chunk of chunks) {
      const payload: SubSheetUpdateIntentPayload = {
        kind: 'subsheet_update',
        valueInputOption,
        cells: chunk.map((c) => ({
          postId: c.postId,
          sheetRowNumber: c.sheetRowNumber,
          colIndex: c.colIndex,
          columnKey: c.columnKey,
          columnHeader: c.columnHeader,
          baselineFormatted: c.baselineFormatted,
          baselineFormula: c.baselineFormula,
          nextValue: c.nextValue,
        })),
      };
      plannedIntents.push(
        writeStore.createIntent({
          batchId,
          accountScope,
          targetKind: 'subsheet_update',
          chunkIndex: chunkSeq++,
          spreadsheetId: preCommitSnapshot.spreadsheetId,
          sheetGid: preCommitSnapshot.sheetGid,
          sheetTitle: preCommitSnapshot.sheetTitle,
          payloadJson: JSON.stringify(payload),
          expectedFingerprint: fingerprintPayload(payload),
          status: 'planned',
          nowMs: now(),
        }),
      );
    }
  };

  pushUpdateChunks(rawUpdateChunks, 'RAW');
  pushUpdateChunks(formulaUpdateChunks, 'USER_ENTERED');

  let nextAnchorRow = computeSafeAppendAnchorRow(
    preCommitSnapshot.lastPopulatedRow,
    preCommitSnapshot.rowCount,
  );
  for (const chunk of appendChunks) {
    const payload: SubSheetAppendIntentPayload = {
      kind: 'subsheet_append',
      anchorRow: nextAnchorRow,
      rows: chunk,
    };
    nextAnchorRow += chunk.length;
    plannedIntents.push(
      writeStore.createIntent({
        batchId,
        accountScope,
        targetKind: 'subsheet_append',
        chunkIndex: chunkSeq++,
        spreadsheetId: preCommitSnapshot.spreadsheetId,
        sheetGid: preCommitSnapshot.sheetGid,
        sheetTitle: preCommitSnapshot.sheetTitle,
        payloadJson: JSON.stringify(payload),
        expectedFingerprint: fingerprintPayload(payload),
        status: 'planned',
        nowMs: now(),
      }),
    );
  }

  let telemetry = updateStage(
    params.initialTelemetry,
    'write_subsheet',
    plannedIntents.length > 0 ? 'running' : 'done',
    plannedIntents.length > 0
      ? `准备提交 ${plannedIntents.length} 个分片（更新 ${approvedUpdates.length} 格 · 追加 ${approvedAppends.length} 行 · 超长隔离 ${quarantineCount} 格）`
      : `无需改写子表（冲突 ${conflictCount} · 超长隔离 ${quarantineCount}）`,
    {
      plannedUpdateCells: approvedUpdates.length,
      plannedAppendRows: approvedAppends.length,
      totalChunks: plannedIntents.length,
      conflictCount,
      quarantineCount,
    },
  );
  pushBatch({
    subsheetStatus: plannedIntents.length > 0 ? 'submitting' : 'confirmed',
    telemetry,
  });

  const handleQuotaWait = (notice: SheetsQuotaWaitNotice): void => {
    telemetry = updateStage(
      telemetry,
      'write_subsheet',
      'warn',
      `${notice.reason}（预计 ${Math.max(1, Math.ceil(notice.waitMs / 1000))}s 后继续）`,
      {
        waitingReason: notice.reason,
        waitingSinceMs: now(),
        nextRetryAtMs: notice.retryAtMs,
      },
    );
    pushBatch({ telemetry });
    onQuotaWait?.(notice);
  };

  const readHost =
    params.readHost ??
    createMeteredReadHostForWrite(rawHost, metrics, {
      accountScope,
      ...(collector ? { collector } : {}),
      ...(quota ? { quota } : {}),
      priority: 'high',
      ...(params.signal ? { signal: params.signal } : {}),
      onQuotaWait: handleQuotaWait,
    });
  let writeCallsCount = 0;
  const guardedSubSheets = sandbox.createGuardedSheetsFacade({
    rawSheets: rawHost.googleSheets,
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    expectedTargetKind: 'subsheet',
    expectedSpreadsheetId: preCommitSnapshot.spreadsheetId,
    expectedSheetGid: preCommitSnapshot.sheetGid,
    expectedSheetTitle: preCommitSnapshot.sheetTitle,
    resolvedOwnerId: resolvedTargetOwnerId ?? null,
    requiredAction: 'append_subsheet_new_rows',
    metrics,
    ...(collector ? { collector } : {}),
    ...(quota ? { quota } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    onQuotaWait: handleQuotaWait,
    onWriteCall: () => {
      writeCallsCount += 1;
    },
    verifyBeforeWrite: () => assertLiveAuthorizedAccountMatches(rawHost, accountScope),
  });

  let submittedChunks = 0;
  let submittedRows = 0;
  let hasUncertainSubsheet = false;
  let abortedByAuthSwitch = false;
  let stoppedByPreChunkDrift = false;
  let driftReason: string | null = null;
  let pausedDuringWrite = false;
  let revokedPermitReason: string | null = null;
  const postIdColIdx = preCommitSnapshot.columnsByKey.get('postId')?.colIndex ?? 0;

  const markPriorSubmittingUnknown = (reason: string): void => {
    const allIntents = writeStore.listBatchIntents(accountScope, batchId);
    for (const prev of allIntents) {
      if (prev.status === 'submitting') {
        writeStore.updateIntent(accountScope, prev.id, {
          status: 'submitted_unknown',
          lastError: reason,
          nowMs: now(),
        });
      }
    }
  };

  for (const intent of plannedIntents) {
    let rateLimitRetryAttempt = 0;
    let chunkFinished = false;
    let abortLoop = false;

    while (!chunkFinished) {
      if (isPauseOrStopRequested()) {
        pausedDuringWrite = true;
        abortLoop = true;
        break;
      }

      const parsedPayload = JSON.parse(intent.payloadJson) as
        SubSheetUpdateIntentPayload | SubSheetAppendIntentPayload;

      const assertSubSheetAllowAndBinding = (): void => {
        sandbox.assertWriteTargetAllowed({
          accountScope,
          directoryId: directory.id,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid,
          targetKind: 'subsheet',
          targetSpreadsheetId: intent.spreadsheetId,
          targetSheetGid: intent.sheetGid,
          resolvedOwnerId: resolvedTargetOwnerId ?? null,
          requiredAction: 'append_subsheet_new_rows',
        });
        assertBindingStillCurrent();
      };

      // Acquire write-lane permit BEFORE final pre-write guard so any quota/cooldown wait happens
      // prior to inspecting live remote state; if any wait occurs, force full remote verification!
      let prepared: Awaited<
        ReturnType<
          typeof prepareWriteWithQuotaRevalidation<
            Awaited<ReturnType<typeof verifyChunkTargetBeforeWrite>>
          >
        >
      >;
      try {
        prepared = await prepareWriteWithQuotaRevalidation({
          accountScope,
          ...(quota ? { quota } : {}),
          ...(collector ? { collector } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
          onQuotaWait: handleQuotaWait,
          isControlAborted: isPauseOrStopRequested,
          beforeEachVerify: assertSubSheetAllowAndBinding,
          runVerify: ({ waitedForWritePermit, attempt }) =>
            verifyChunkTargetBeforeWrite({
              rawHost,
              readHost,
              accountScope,
              platform,
              ...(targetPageUrl ? { targetPageUrl } : {}),
              ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
              intent,
              payload: parsedPayload,
              expectedHeaderSignature: preCommitSnapshot.headerSignature,
              postIdColIdx,
              dataStartRow: preCommitSnapshot.dataStartRow,
              assertBindingStillCurrent,
              skipRemoteCheck:
                intent.chunkIndex === 0 &&
                rateLimitRetryAttempt === 0 &&
                !waitedForWritePermit &&
                attempt === 0,
            }),
          shouldStopVerify: (res) => !res.ok,
        });
      } catch (prepErr) {
        const msg = prepErr instanceof Error ? prepErr.message : String(prepErr);
        if (prepErr instanceof SheetsQuotaAbortedError) {
          pausedDuringWrite = true;
          abortLoop = true;
          break;
        }
        if (prepErr instanceof SandboxWriteDeniedError) {
          markPriorSubmittingUnknown(`写入许可或白名单已撤销，待核对：${msg}`);
          const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
          telemetry = updateStage(telemetry, 'write_subsheet', 'warn', msg, {
            submittedChunks,
            submittedRows,
            unsubmittedChunks: ledger.subPlanned,
            unsubmittedRows: ledger.subPlannedRows,
            unconfirmedChunks: ledger.subUnconfirmed,
            sheetsWriteCount: writeCallsCount,
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
          });
          if (submittedChunks > 0) {
            // Already-sent chunks continue read-only verification in Stage 5; queued chunk stays `planned`!
            revokedPermitReason = msg;
          } else {
            abortedByAuthSwitch = true;
            pushBatch({
              status: 'pending_review',
              subsheetStatus: 'pending_review',
              masterStatus: 'pending',
              telemetry,
              lastError: msg,
            });
          }
          abortLoop = true;
          break;
        }
        stoppedByPreChunkDrift = true;
        driftReason = msg;
        markPriorSubmittingUnknown(`分片写前校验中止，待核对：${msg}`);
        abortLoop = true;
        break;
      }

      if (prepared.aborted || isPauseOrStopRequested()) {
        pausedDuringWrite = true;
        abortLoop = true;
        break;
      }

      const preCheck = prepared.result;
      if (!preCheck.ok) {
        if (preCheck.kind === 'auth_switch') {
          abortedByAuthSwitch = true;
          markPriorSubmittingUnknown(`授权账号变更，待原账号核对：${preCheck.reason}`);
          const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
          telemetry = updateStage(telemetry, 'write_subsheet', 'warn', preCheck.reason, {
            submittedChunks,
            submittedRows,
            unsubmittedChunks: ledger.subPlanned,
            unsubmittedRows: ledger.subPlannedRows,
            unconfirmedChunks: ledger.subUnconfirmed,
            sheetsWriteCount: writeCallsCount,
            waitingReason: preCheck.reason,
            waitingSinceMs: now(),
            nextRetryAtMs: null,
          });
          pushBatch({
            status: 'pending_review',
            subsheetStatus: 'pending_review',
            masterStatus: 'pending',
            telemetry,
            lastError: preCheck.reason,
          });
          abortLoop = true;
          break;
        }
        stoppedByPreChunkDrift = true;
        driftReason = preCheck.reason;
        markPriorSubmittingUnknown(`后续分片预检拦截，待核对：${preCheck.reason}`);
        if (preCheck.kind === 'drift') {
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'conflict',
            lastError: preCheck.reason,
            nowMs: now(),
          });
        }
        abortLoop = true;
        break;
      }

      // Conditionally claim `planned -> submitting` atomically ONLY right at the actual send point!
      const claimed = writeStore.tryClaimPlannedIntent(accountScope, intent.id, now());
      if (!claimed) {
        stoppedByPreChunkDrift = true;
        driftReason = `分片 #${intent.chunkIndex + 1} 已被其他执行者领取，已停止重复提交`;
        abortLoop = true;
        break;
      }

      try {
        await runWithPreAcquiredWritePermit(prepared.writePermit, async () => {
          if (parsedPayload.kind === 'subsheet_update') {
            await guardedSubSheets.batchUpdateCells(
              intent.spreadsheetId,
              intent.sheetTitle,
              parsedPayload.cells.map((c) => ({
                rowNumber: c.sheetRowNumber,
                colIndex: c.colIndex,
                value: c.nextValue,
              })),
              { valueInputOption: parsedPayload.valueInputOption },
            );
            submittedRows += new Set(parsedPayload.cells.map((c) => c.sheetRowNumber)).size;
          } else {
            await guardedSubSheets.appendRows(
              intent.spreadsheetId,
              intent.sheetTitle,
              parsedPayload.rows.map((r) => [...r.values]),
              {
                startRow: preCheck.liveAnchorRow ?? parsedPayload.anchorRow,
                valueInputOption: 'RAW',
              },
            );
            submittedRows += parsedPayload.rows.length;
          }
        });
        submittedChunks += 1;
        writeStore.updateIntent(accountScope, intent.id, {
          httpRequestsUsed: claimed.httpRequestsUsed + 1,
          nowMs: now(),
        });
        const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
        telemetry = updateStage(
          telemetry,
          'write_subsheet',
          'running',
          `已提交 ${submittedChunks}/${plannedIntents.length} 分片 · 尚未提交 ${ledger.subPlanned} 分片 · 等待回读核对`,
          {
            submittedChunks,
            submittedRows,
            unsubmittedChunks: ledger.subPlanned,
            unsubmittedRows: ledger.subPlannedRows,
            unconfirmedChunks: ledger.subUnconfirmed,
            sheetsWriteCount: writeCallsCount,
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
          },
        );
        pushBatch({ telemetry });
        await params.onAfterChunkSubmitted?.(intent.chunkIndex);
        chunkFinished = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof SheetsQuotaAbortedError || isAbortedBeforeSendError(err)) {
          // Aborted during quota/auth/token wait BEFORE any HTTP write was issued -> revert cleanly!
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'planned',
            lastError: msg,
            nowMs: now(),
          });
          pausedDuringWrite = true;
          abortLoop = true;
          break;
        }
        if (err instanceof SandboxWriteDeniedError) {
          if (err.code === 'SANDBOX_ACCOUNT_MISMATCH') {
            abortedByAuthSwitch = true;
            writeStore.updateIntent(accountScope, intent.id, {
              status: 'planned',
              lastError: msg,
              nowMs: now(),
            });
            markPriorSubmittingUnknown(`授权账号变更，待原账号核对：${msg}`);
            pushBatch({
              status: 'pending_review',
              subsheetStatus: 'pending_review',
              masterStatus: 'pending',
              telemetry,
              lastError: msg,
            });
            abortLoop = true;
            break;
          }
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'failed',
            lastError: msg,
            nowMs: now(),
          });
          throw err;
        }

        // Confirmed NOT executed HTTP 429 rate-limit: revert to `planned`, wait abortably, then RE-RUN full pre-write guard!
        const rateLimit = parseConfirmedRateLimitError(err);
        if (rateLimit) {
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'planned',
            httpRequestsUsed: claimed.httpRequestsUsed + 1,
            lastError: `触发限流 (429)，等待退避后重验账号、表头与基线：${msg}`,
            nowMs: now(),
          });
          const backoffMs = params.rateLimitBackoffMs
            ? params.rateLimitBackoffMs(rateLimitRetryAttempt, rateLimit.retryAfterSec)
            : rateLimit.retryAfterSec !== null
              ? Math.min(15_000, rateLimit.retryAfterSec * 1000)
              : Math.min(8_000, 1000 * 2 ** rateLimitRetryAttempt);
          const nowTs = now();
          quota?.recordRateLimitCooldown(
            accountScope,
            'write',
            backoffMs,
            `触发 Google Sheets 写通道限流 (429) 退避冷却`,
          );
          const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
          telemetry = updateStage(
            telemetry,
            'write_subsheet',
            'warn',
            `分片 #${intent.chunkIndex + 1} 触发限流 (429)，退避 ${Math.max(1, Math.ceil(backoffMs / 1000))}s 后重新核验账号、绑定、表头与基线再决定是否提交`,
            {
              submittedChunks,
              submittedRows,
              unsubmittedChunks: ledger.subPlanned,
              unsubmittedRows: ledger.subPlannedRows,
              unconfirmedChunks: ledger.subUnconfirmed,
              sheetsWriteCount: writeCallsCount,
              backoffRetryCount: telemetry.backoffRetryCount + 1,
              waitingReason: `触发限流 (429) 退避（第 ${rateLimitRetryAttempt + 1} 次）：${msg}`,
              waitingSinceMs: nowTs,
              nextRetryAtMs: nowTs + backoffMs,
            },
          );
          pushBatch({ telemetry });
          if (rateLimitRetryAttempt < 2 && !isPauseOrStopRequested()) {
            rateLimitRetryAttempt += 1;
            try {
              await sleepAbortableMs(backoffMs, params.signal);
            } catch {
              pausedDuringWrite = true;
              abortLoop = true;
              break;
            }
            continue;
          }
          hasUncertainSubsheet = true;
          markPriorSubmittingUnknown(`限流退避达上限，已停止后续分片：${msg}`);
          pushBatch({
            status: 'pending_review',
            subsheetStatus: 'pending_review',
            masterStatus: 'pending',
            telemetry,
            lastError: `触发限流 (429)，已停止后续写入并保留待核对/未提交记录：${msg}`,
          });
          abortLoop = true;
          break;
        }

        // Confirmed NOT executed HTTP 401 unauthorized: do not silently resend!
        if (isConfirmedUnauthorizedError(err)) {
          abortedByAuthSwitch = true;
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'planned',
            httpRequestsUsed: claimed.httpRequestsUsed + 1,
            lastError: msg,
            nowMs: now(),
          });
          markPriorSubmittingUnknown(`Google 授权失效 (401)，待核对：${msg}`);
          const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
          telemetry = updateStage(telemetry, 'write_subsheet', 'warn', msg, {
            submittedChunks,
            submittedRows,
            unsubmittedChunks: ledger.subPlanned,
            unsubmittedRows: ledger.subPlannedRows,
            unconfirmedChunks: ledger.subUnconfirmed,
            sheetsWriteCount: writeCallsCount,
            waitingReason: msg,
            waitingSinceMs: now(),
          });
          pushBatch({
            status: 'pending_review',
            subsheetStatus: 'pending_review',
            masterStatus: 'pending',
            telemetry,
            lastError: msg,
          });
          abortLoop = true;
          break;
        }

        // Network drop / timeout / body read error / 5xx: outcome UNCERTAIN -> submitted_unknown, ZERO auto-resend!
        hasUncertainSubsheet = true;
        const backoffBump = isRateLimitOrTransientError(err) ? 1 : 0;
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'submitted_unknown',
          httpRequestsUsed: claimed.httpRequestsUsed + 1,
          lastError: `提交响应异常，需回读核对：${msg}`,
          nowMs: now(),
        });
        const ledger = summarizeWriteIntents(writeStore.listBatchIntents(accountScope, batchId));
        telemetry = updateStage(
          telemetry,
          'write_subsheet',
          'warn',
          `分片 #${intent.chunkIndex + 1} 响应中断（尚有 ${ledger.subPlanned} 个分片未提交），已转入待核对（不盲目重发）`,
          {
            submittedChunks,
            submittedRows,
            unsubmittedChunks: ledger.subPlanned,
            unsubmittedRows: ledger.subPlannedRows,
            unconfirmedChunks: ledger.subUnconfirmed,
            sheetsWriteCount: writeCallsCount,
            backoffRetryCount: telemetry.backoffRetryCount + backoffBump,
            waitingReason: `响应未读完：${msg}`,
            waitingSinceMs: now(),
          },
        );
        pushBatch({
          status: 'pending_review',
          subsheetStatus: 'pending_review',
          telemetry,
          lastError: `子表写入响应未确认：${msg}`,
        });
        abortLoop = true;
        break;
      }
    }

    if (abortLoop) {
      break;
    }
  }

  return {
    plannedIntents,
    submittedChunks,
    hasUncertainSubsheet,
    abortedByAuthSwitch,
    stoppedByPreChunkDrift,
    pausedDuringWrite,
    revokedPermitReason,
    driftReason,
    telemetry,
  };
}
