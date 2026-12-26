import { createHash, randomUUID } from 'node:crypto';
import type { PluginHostSdk, UnifiedPostRecord } from '../../../src/shared/plugin-sdk.js';
import { partitionFacebookProfileCandidates } from '../shared/fb-page-attribution.js';
import type { PostExporterJobRunner } from './job-runner.js';
import {
  BatchSheetsMetricsCollector,
  type AccountSheetsQuotaScheduler,
} from './library-sheets-quota.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  buildFilterScope,
  createMeteredReadHostForWrite,
  extractSinglePagePostsLive,
  filterCandidatesByExplicitUpdateScope,
  stageNumberFor,
} from './library-write-helpers.js';
import { buildKnownPostIdsForIncrementalCrawl } from './library-write-enrich-bridge.js';
import type { PostLibraryStore } from './library-store.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  buildPreviewPlanManifest,
  captureMasterRowBaseline,
  deserializeSubSheetSnapshotForPlan,
  isCellFormulaProtected,
  loadStrictSubSheetFullSnapshot,
  planSinglePageSubSheetWrite,
  serializeSubSheetSnapshotForPlan,
  type SerializedSubSheetSnapshotForPlan,
  type StrictSubSheetSnapshot,
} from './library-write-planner.js';
import {
  PREVIEW_EXPIRY_MS,
  SinglePageUpdateOptionsSchema,
  computeUpdateOptionsFingerprint,
  createInitialWriteTelemetry,
  exactPostIdentityKey,
  summarizeWriteIntents,
  type OversizeQuarantineRecord,
  type PlannedOversizeCellItem,
  type PreviewPlanManifest,
  type SinglePageUpdateOptions,
  type SinglePageWritePreviewSummary,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteConflictItem,
  type WriteStageId,
  type WriteStageStatus,
  type WriteTargetDescriptor,
} from './library-write-schema.js';
import type { Stage2ACandidateFetchHook, Stage2AEnrichHook } from './library-write-service.js';
import { runStage3Enrichment } from './library-write-stage-runner.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';

export interface StagedPreviewPlanPayload {
  readonly kind: 'real_write_plan';
  readonly planVersion: 1;
  readonly previewHeaderSignature: string;
  readonly previewSnapshotFingerprint: string;
  readonly candidatePosts: readonly UnifiedPostRecord[];
  readonly resolvedTargetOwnerId?: string | null;
  readonly alreadyEnriched: boolean;
  readonly previewSubSheetState?: SerializedSubSheetSnapshotForPlan;
}

export type PreviewStageUpdaterFn = (
  telemetry: WriteBatchTelemetry,
  stage: WriteStageId,
  status: WriteStageStatus,
  detail: string,
  patch?: Partial<WriteBatchTelemetry>,
) => WriteBatchTelemetry;

/**
 * Computes a deterministic SHA-256 content fingerprint of a sub-sheet snapshot
 * (gid + title + headers + last populated row + every row's rowNumber/postId/postUrl/matched cells).
 * Used to detect ANY sheet edit, insert, delete, sort, or header drift after preview confirmation.
 */
export function resolveValidatedBindingHelper(params: {
  readonly libraryStore: PostLibraryStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly accountScope: string;
  readonly pageId: string;
}): {
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
} {
  const { libraryStore, sandbox, accountScope, pageId } = params;
  const page = libraryStore.getPage(accountScope, pageId);
  if (!page) {
    throw Error('PAGE_NOT_FOUND: 未找到指定专页');
  }
  const directory = libraryStore.getDirectory(accountScope, page.directoryId);
  if (!directory) {
    throw Error('DIRECTORY_NOT_FOUND: 未找到专页所属目录');
  }
  sandbox.assertWriteTargetAllowed({
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid: directory.sheetGid,
    targetKind: 'master',
    targetSpreadsheetId: directory.spreadsheetId,
    targetSheetGid: directory.sheetGid,
    page,
  });
  sandbox.assertWriteTargetAllowed({
    accountScope,
    directoryId: directory.id,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid: directory.sheetGid,
    targetKind: 'subsheet',
    targetSpreadsheetId: page.subSheetSpreadsheetId,
    targetSheetGid: page.subSheetGid,
    page,
  });
  if (directory.sheetGid === null || page.subSheetGid === null) {
    throw new SandboxWriteDeniedError(
      'SANDBOX_GID_INVALID',
      '母表或子表缺少有效数字 gid，拒绝模糊回退',
    );
  }
  const guard: LibrarySyncBindingGuard = {
    accountScope,
    directoryId: directory.id,
    pageId: page.id,
    subSheetSpreadsheetId: page.subSheetSpreadsheetId,
    subSheetGid: page.subSheetGid,
    subBindingSignature: page.subBindingSignature,
    bindingGeneration: page.bindingGeneration,
  };
  return {
    directory,
    page,
    guard,
    masterSheetGid: directory.sheetGid,
    subSheetGid: page.subSheetGid,
  };
}

export function assertBindingStillCurrentHelper(params: {
  readonly libraryStore: PostLibraryStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly accountScope: string;
  readonly guard: LibrarySyncBindingGuard;
}): void {
  const { libraryStore, sandbox, accountScope, guard } = params;
  const livePage = libraryStore.getPage(accountScope, guard.pageId);
  if (!livePage) {
    throw Error('BINDING_STALE_PAGE_DELETED: 专页已从目录移除，已停止写入');
  }
  const liveDir = libraryStore.getDirectory(accountScope, guard.directoryId);
  if (!liveDir) {
    throw Error('BINDING_STALE_DIRECTORY_DELETED: 目录已移除，已停止写入');
  }
  if (
    livePage.directoryId !== guard.directoryId ||
    livePage.subSheetSpreadsheetId !== guard.subSheetSpreadsheetId ||
    livePage.subSheetGid !== guard.subSheetGid ||
    livePage.subBindingSignature !== guard.subBindingSignature ||
    livePage.bindingGeneration !== guard.bindingGeneration
  ) {
    throw Error('BINDING_STALE_REBOUND: 专页子表绑定或代次已变更，已中止旧批次写入');
  }
  sandbox.assertWriteTargetAllowed({
    accountScope,
    masterSpreadsheetId: liveDir.spreadsheetId,
    masterSheetGid: liveDir.sheetGid,
    targetKind: 'subsheet',
    targetSpreadsheetId: livePage.subSheetSpreadsheetId,
    targetSheetGid: livePage.subSheetGid,
  });
}

export function buildInitialTargetDescriptorHelper(
  directory: LibraryDirectoryRecord,
  page: LibraryPageRecord,
  masterSheetGid: number,
  subSheetGid: number,
): WriteTargetDescriptor {
  return {
    directoryId: directory.id,
    directoryName: directory.name,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    masterSheetName: directory.sheetName,
    masterRowNumber: page.sheetRowNumber,
    pageId: page.id,
    pageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
    platform: page.platform,
    subSpreadsheetId: page.subSheetSpreadsheetId,
    subSheetGid,
    subSheetTitle: page.subSheetTitle || '贴文库',
    headerSignature: '',
    matchedColumns: [],
  };
}

export function buildTargetDescriptorHelper(
  directory: LibraryDirectoryRecord,
  page: LibraryPageRecord,
  masterSheetGid: number,
  snapshot: StrictSubSheetSnapshot,
): WriteTargetDescriptor {
  return {
    directoryId: directory.id,
    directoryName: directory.name,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
    masterSheetName: directory.sheetName,
    masterRowNumber: page.sheetRowNumber,
    pageId: page.id,
    pageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
    platform: page.platform,
    subSpreadsheetId: snapshot.spreadsheetId,
    subSheetGid: snapshot.sheetGid,
    subSheetTitle: snapshot.sheetTitle,
    headerSignature: snapshot.headerSignature,
    matchedColumns: snapshot.orderedColumns.map((c) => c.header),
  };
}

export function updateStageInTelemetryHelper(
  telemetry: WriteBatchTelemetry,
  stage: WriteStageId,
  status: WriteStageStatus,
  detail: string,
  nowMs: number,
  patch?: Partial<WriteBatchTelemetry>,
): WriteBatchTelemetry {
  const stages = telemetry.stages.map((s) =>
    s.stage === stage ? { ...s, status, detail, updatedAtMs: nowMs } : s,
  );
  return {
    ...telemetry,
    ...patch,
    stages,
    currentStepNumber: stageNumberFor(stage),
  };
}

export function persistOversizeQuarantineForBatchHelper(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly directoryId: string;
  readonly page: LibraryPageRecord;
  readonly pageName: string;
  readonly preCommitSnapshot: StrictSubSheetSnapshot;
  readonly oversizeCells: readonly PlannedOversizeCellItem[];
  readonly nowMs: number;
}): {
  readonly quarantinedRecords: readonly OversizeQuarantineRecord[];
  readonly conflicts: readonly WriteConflictItem[];
} {
  const {
    writeStore,
    accountScope,
    batchId,
    directoryId,
    page,
    pageName,
    preCommitSnapshot,
    oversizeCells,
    nowMs,
  } = params;
  const quarantinedRecords: OversizeQuarantineRecord[] = [];
  const conflicts: WriteConflictItem[] = [];
  for (const ov of oversizeCells) {
    if (ov.operationKind === 'update' && ov.sheetRowNumber !== null) {
      const liveRow = preCommitSnapshot.rowsByNumber.get(ov.sheetRowNumber);
      const liveCell = liveRow?.cellsByCol.get(ov.colIndex) ?? { formatted: '', formula: '' };
      if (!liveRow || liveRow.postId !== ov.postId) {
        conflicts.push({
          kind: 'ROW_IDENTITY_CHANGED',
          postId: ov.postId,
          postUrl: liveRow?.postUrl ?? '',
          sheetRowNumber: ov.sheetRowNumber,
          columnKey: ov.columnKey,
          columnHeader: ov.columnHeader,
          message: `超长字段目标第 ${ov.sheetRowNumber} 行身份已变更，已跳过隔离并标记冲突`,
        });
        continue;
      }
      if (isCellFormulaProtected(liveCell)) {
        conflicts.push({
          kind: 'FORMULA_CELL_PROTECTED',
          postId: ov.postId,
          postUrl: liveRow.postUrl,
          sheetRowNumber: ov.sheetRowNumber,
          columnKey: ov.columnKey,
          columnHeader: ov.columnHeader,
          message: `超长字段目标第 ${ov.sheetRowNumber} 行「${ov.columnHeader}」含公式，保留原值`,
        });
        continue;
      }
    }
    quarantinedRecords.push(
      writeStore.insertQuarantineAndVerify({
        batchId,
        accountScope,
        directoryId,
        pageId: page.id,
        pageName,
        subSpreadsheetId: preCommitSnapshot.spreadsheetId,
        subSheetGid: preCommitSnapshot.sheetGid,
        subSheetTitle: preCommitSnapshot.sheetTitle,
        sheetRowNumber: ov.sheetRowNumber,
        postId: ov.postId,
        sourceRecordId: ov.sourceRecordId,
        columnKey: ov.columnKey,
        columnHeader: ov.columnHeader,
        colIndex: ov.colIndex,
        operationKind: ov.operationKind,
        fullValue: ov.fullValue,
        baselineFormatted: ov.baselineFormatted,
        baselineFormula: ov.baselineFormula,
        headerSignature: preCommitSnapshot.headerSignature,
        bindingGeneration: page.bindingGeneration,
        nowMs,
      }),
    );
  }
  return { quarantinedRecords, conflicts };
}

export function computeSubSheetSnapshotFingerprint(snapshot: StrictSubSheetSnapshot): string {
  const hash = createHash('sha256');
  hash.update(
    `${snapshot.spreadsheetId}\u0000${snapshot.sheetGid}\u0000${snapshot.sheetTitle}\u0000${snapshot.headerSignature}\u0000${snapshot.lastPopulatedRow}\n`,
  );
  const rowNumbers = [...snapshot.rowsByNumber.keys()].sort((a, b) => a - b);
  for (const rowNumber of rowNumbers) {
    const row = snapshot.rowsByNumber.get(rowNumber);
    if (!row) continue;
    hash.update(`${rowNumber}\u0001${row.postId}\u0001${row.postUrl}`);
    for (const col of snapshot.orderedColumns) {
      const cell = row.cellsByCol.get(col.colIndex);
      hash.update(`\u0002${col.colIndex}:${cell?.formatted ?? ''}\u0003${cell?.formula ?? ''}`);
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

export async function previewSinglePageUpdateHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly jobRunner?: PostExporterJobRunner;
  readonly hooks?: {
    readonly fetchCandidates?: Stage2ACandidateFetchHook;
    readonly enrichPosts?: Stage2AEnrichHook;
  };
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly rawOptions?: Partial<SinglePageUpdateOptions>;
  readonly candidatePosts?: readonly UnifiedPostRecord[];
  readonly preparePlan?: boolean;
  readonly parentGroupJobId?: string;
  readonly signal?: AbortSignal;
  readonly buildTargetDescriptor: (
    directory: LibraryDirectoryRecord,
    page: LibraryPageRecord,
    masterSheetGid: number,
    snapshot: StrictSubSheetSnapshot,
  ) => WriteTargetDescriptor;
  readonly updateStage: PreviewStageUpdaterFn;
  readonly onEmit?: () => void;
  readonly now: () => number;
  readonly todayYmd: () => string;
}): Promise<{
  readonly batch: WriteBatchRecord;
  readonly preview: SinglePageWritePreviewSummary;
}> {
  const {
    rawHost,
    writeStore,
    metrics,
    quota,
    jobRunner,
    hooks,
    accountScope,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    buildTargetDescriptor,
    updateStage,
    onEmit,
    now,
    todayYmd,
  } = params;

  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId: `preview_${randomUUID().slice(0, 8)}`,
    phase: 'preview',
    initialStage: 'check_sheet',
  });

  return collector.run(async () => {
    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
    const options = SinglePageUpdateOptionsSchema.parse(params.rawOptions ?? {});
    const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
      accountScope,
      collector,
      ...(quota ? { quota } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      priority: 'normal',
    });

    const masterProbe = await captureMasterRowBaseline({
      host: readHost,
      directory,
      page,
      masterSheetGid,
      subSheetGid,
    });

    const subSnapshot = await loadStrictSubSheetFullSnapshot({
      host: readHost,
      spreadsheetId: page.subSheetSpreadsheetId,
      sheetGid: subSheetGid,
      platform: page.platform,
    });

    const target = buildTargetDescriptor(directory, page, masterSheetGid, subSnapshot);
    const filterScope = buildFilterScope(options);
    const nowMs = now();
    const businessDateYmd = todayYmd();

    let incoming: readonly UnifiedPostRecord[] = params.candidatePosts ?? [];
    let resolvedTargetOwnerId: string | null = null;
    let hasCandidatePayload = params.candidatePosts !== undefined;
    let alreadyEnriched = params.candidatePosts !== undefined;
    let liveTelemetry = collector.applyToTelemetry(
      updateStage(
        createInitialWriteTelemetry(filterScope.isPartialScope, nowMs),
        'check_sheet',
        'done',
        `已核对测试副本「${subSnapshot.sheetTitle}」(gid=${subSnapshot.sheetGid})，匹配 ${subSnapshot.orderedColumns.length} 列`,
      ),
    );

    // For preparePlan=true, persist a live preview batch BEFORE crawling/enriching so the Task Center
    // displays real discovered post counts, waiting service, and elapsed wait time (stagedPlanJson stays null until done!).
    let preparingBatchId: string | null = null;
    if (params.preparePlan && params.candidatePosts === undefined) {
      liveTelemetry = updateStage(
        liveTelemetry,
        'read_posts',
        'running',
        `正在读取「${target.pageName}」贴文并生成真实写入计划（不写表）…`,
        {
          waitingReason: '正在采集候选贴文（预览计划）',
          waitingSinceMs: now(),
        },
      );
      const preparingBatch = writeStore.createBatch({
        accountScope,
        directoryId: directory.id,
        pageId: page.id,
        pageName: target.pageName,
        platform: page.platform,
        mode: 'single_page_update',
        status: 'previewed',
        currentStage: 'read_posts',
        target,
        bindingGuardJson: JSON.stringify(guard),
        filterScope,
        preview: null,
        telemetry: liveTelemetry,
        previewOptionsFingerprint: computeUpdateOptionsFingerprint(options),
        previewExpiresAtMs: nowMs + PREVIEW_EXPIRY_MS,
        stagedPlanJson: null,
        masterBaselineJson: JSON.stringify(masterProbe.baseline),
        businessDateYmd,
        parentGroupJobId: params.parentGroupJobId ?? null,
        nowMs,
      });
      preparingBatchId = preparingBatch.id;
      onEmit?.();

      const pushPreparing = (stage: WriteStageId, nextTelemetry: WriteBatchTelemetry) => {
        liveTelemetry = nextTelemetry;
        writeStore.updateBatch(accountScope, preparingBatch.id, {
          currentStage: stage,
          telemetry: nextTelemetry,
          nowMs: now(),
        });
        onEmit?.();
      };

      try {
        const ac = new AbortController();
        const effectiveSignal = params.signal ?? ac.signal;
        if (effectiveSignal.aborted) {
          throw Error('PREVIEW_ABORTED: 预览已手动停止');
        }
        const rawFetched = hooks?.fetchCandidates
          ? await hooks.fetchCandidates({
              page,
              options,
              signal: effectiveSignal,
              reportProgress: (foundCount, newestIso) => {
                pushPreparing(
                  'read_posts',
                  updateStage(
                    liveTelemetry,
                    'read_posts',
                    'running',
                    `预览读取中：已发现 ${foundCount} 条贴文${newestIso ? ` · 最新 ${newestIso.slice(0, 10)}` : ''}`,
                    {
                      foundPostsCount: foundCount,
                      newestFoundPublishedAtIso: newestIso,
                      waitingReason: `正在读取贴文（已发现 ${foundCount} 条）`,
                    },
                  ),
                );
              },
            })
          : await (() => {
              const knownPostIds = buildKnownPostIdsForIncrementalCrawl({
                platform: page.platform,
                duplicatePolicy: options.duplicatePolicy,
                historyBackfillMode: options.historyBackfillMode,
                exactIdCounts: subSnapshot.exactIdCounts,
              });
              return extractSinglePagePostsLive({
                rawHost,
                jobRunner,
                page,
                options,
                signal: effectiveSignal,
                nowMs,
                ...(knownPostIds ? { knownPostIds } : {}),
                onResolvedTargetOwnerId: (ownerId) => {
                  resolvedTargetOwnerId = ownerId;
                },
                onFound: (foundCount, newestIso) => {
                  pushPreparing(
                    'read_posts',
                    updateStage(
                      liveTelemetry,
                      'read_posts',
                      'running',
                      `预览读取中：已发现 ${foundCount} 条贴文${newestIso ? ` · 最新 ${newestIso.slice(0, 10)}` : ''}`,
                      {
                        foundPostsCount: foundCount,
                        newestFoundPublishedAtIso: newestIso,
                        waitingReason: `正在读取贴文（已发现 ${foundCount} 条）`,
                      },
                    ),
                  );
                },
              });
            })();

        const scopedRawFetched = filterCandidatesByExplicitUpdateScope(rawFetched, options);
        const newestIso = scopedRawFetched.reduce<string | null>((best, p) => {
          if (!p.publishedAtIso) return best;
          return !best || p.publishedAtIso > best ? p.publishedAtIso : best;
        }, null);
        pushPreparing(
          'enrich',
          updateStage(
            liveTelemetry,
            'read_posts',
            'done',
            `已在预览完成读取（共 ${scopedRawFetched.length} 条贴文，浏览器资源已释放）`,
            {
              foundPostsCount: scopedRawFetched.length,
              newestFoundPublishedAtIso: newestIso,
              waitingReason: null,
              waitingSinceMs: null,
            },
          ),
        );

        const partitionedForEnrich = partitionFacebookProfileCandidates(
          scopedRawFetched,
          page.pageUrl,
          resolvedTargetOwnerId,
        );
        const alreadyExistingDuplicates: UnifiedPostRecord[] = [];
        const candidatesToEnrich: UnifiedPostRecord[] = [];
        for (const candidate of partitionedForEnrich.accepted) {
          const rawTrimmedId = candidate.postId.trim();
          const bareExactKey = exactPostIdentityKey(page.platform, rawTrimmedId);
          const isBareNumericScrapedId = /^\d{6,}$/.test(rawTrimmedId);
          const hashExactKey = isBareNumericScrapedId
            ? exactPostIdentityKey(page.platform, `#${rawTrimmedId}`)
            : '';
          const existsInSubSheet =
            (bareExactKey && (subSnapshot.exactIdCounts.get(bareExactKey) ?? 0) > 0) ||
            (hashExactKey && (subSnapshot.exactIdCounts.get(hashExactKey) ?? 0) > 0);
          if (options.duplicatePolicy === 'skip' && existsInSubSheet) {
            alreadyExistingDuplicates.push(candidate);
          } else {
            candidatesToEnrich.push(candidate);
          }
        }
        if (effectiveSignal.aborted) {
          throw Error('PREVIEW_ABORTED: 预览已手动停止');
        }
        const enrichRes = await runStage3Enrichment({
          rawHost,
          rawPosts: candidatesToEnrich,
          options,
          skipEnrich: false,
          signal: effectiveSignal,
          initialTelemetry: liveTelemetry,
          now,
          updateStage,
          onTelemetry: (nextT) => {
            pushPreparing('enrich', nextT);
          },
          ...(hooks?.enrichPosts ? { enrichHook: hooks.enrichPosts } : {}),
        });
        if (effectiveSignal.aborted) {
          throw Error('PREVIEW_ABORTED: 预览已手动停止');
        }
        liveTelemetry = updateStage(
          enrichRes.telemetry,
          'enrich',
          'done',
          `已在预览完成补齐（新增 ${candidatesToEnrich.length} 条已补齐，跳过 ${alreadyExistingDuplicates.length} 条既有重复；确认后直接复用）`,
          { waitingReason: null, waitingSinceMs: null },
        );
        incoming = [
          ...enrichRes.posts,
          ...alreadyExistingDuplicates,
          ...partitionedForEnrich.conflictedPosts,
        ];
        hasCandidatePayload = true;
        alreadyEnriched = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        writeStore.updateBatch(accountScope, preparingBatch.id, {
          status: 'failed',
          stagedPlanJson: null,
          telemetry: updateStage(liveTelemetry, 'read_posts', 'error', `生成真实计划失败：${msg}`, {
            waitingReason: null,
            waitingSinceMs: null,
          }),
          lastError: msg,
          finishedAtMs: now(),
          nowMs: now(),
        });
        onEmit?.();
        throw err;
      }
    }

    const scopedIncoming = filterCandidatesByExplicitUpdateScope(incoming, options);
    const plan = planSinglePageSubSheetWrite({
      snapshot: subSnapshot,
      incomingPosts: scopedIncoming,
      duplicatePolicy: options.duplicatePolicy,
      accountScope,
      pageId: page.id,
      subBindingSignature: page.subBindingSignature,
      targetPageUrl: page.pageUrl,
      ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
    });

    const planManifest = buildPreviewPlanManifest(plan);
    const finishedNowMs = now();
    const preview: SinglePageWritePreviewSummary = {
      target,
      filterScope,
      incomingCount: scopedIncoming.length,
      newAppendCount: plan.plannedAppends.length,
      updateRowCount: plan.updatedRowNumbers.length,
      updateCellCount: plan.plannedUpdates.length,
      skippedUnchangedCount: plan.skippedUnchangedCount,
      conflictCount: plan.conflicts.length,
      oversizeCount: plan.oversizeCells.length,
      conflicts: plan.conflicts,
      oversizePreview: plan.oversizeCells.map((c) => ({
        postId: c.postId,
        sheetRowNumber: c.sheetRowNumber,
        columnHeader: c.columnHeader,
        charLength: c.charLength,
        operationKind: c.operationKind,
      })),
      hasCandidatePayload,
      previewedAtMs: finishedNowMs,
      planManifest,
    };

    const telemetry: WriteBatchTelemetry = collector.applyToTelemetry({
      ...liveTelemetry,
      plannedUpdateCells: plan.plannedUpdates.length,
      plannedAppendRows: plan.plannedAppends.length,
      conflictCount: plan.conflicts.length,
      quarantineCount: plan.oversizeCells.length,
      waitingReason: hasCandidatePayload ? '真实写入计划已就绪，等待确认' : null,
      waitingSinceMs: null,
      nextRetryAtMs: null,
    });

    const stagedPlan: StagedPreviewPlanPayload | null = hasCandidatePayload
      ? {
          kind: 'real_write_plan',
          planVersion: 1,
          previewHeaderSignature: subSnapshot.headerSignature,
          previewSnapshotFingerprint: computeSubSheetSnapshotFingerprint(subSnapshot),
          candidatePosts: scopedIncoming,
          ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
          alreadyEnriched,
          previewSubSheetState: serializeSubSheetSnapshotForPlan({
            snapshot: subSnapshot,
            duplicatePolicy: options.duplicatePolicy,
            candidatePosts: scopedIncoming,
            platform: page.platform,
          }),
        }
      : null;

    const batch = preparingBatchId
      ? (writeStore.updateBatch(accountScope, preparingBatchId, {
          status: 'previewed',
          currentStage: 'write_subsheet',
          preview,
          telemetry,
          stagedPlanJson: stagedPlan ? JSON.stringify(stagedPlan) : null,
          nowMs: finishedNowMs,
        }) ?? writeStore.getBatch(accountScope, preparingBatchId))
      : writeStore.createBatch({
          accountScope,
          directoryId: directory.id,
          pageId: page.id,
          pageName: target.pageName,
          platform: page.platform,
          mode: 'single_page_update',
          status: 'previewed',
          currentStage: 'check_sheet',
          target,
          bindingGuardJson: JSON.stringify(guard),
          filterScope,
          preview,
          telemetry,
          previewOptionsFingerprint: computeUpdateOptionsFingerprint(options),
          previewExpiresAtMs: finishedNowMs + PREVIEW_EXPIRY_MS,
          stagedPlanJson: stagedPlan ? JSON.stringify(stagedPlan) : null,
          masterBaselineJson: JSON.stringify(masterProbe.baseline),
          businessDateYmd,
          parentGroupJobId: params.parentGroupJobId ?? null,
          nowMs: finishedNowMs,
        });

    if (!batch) {
      throw Error('PREVIEW_BATCH_PERSIST_FAILED');
    }
    onEmit?.();
    return { batch, preview };
  });
}

function isValidPreviewSubSheetState(raw: unknown): raw is SerializedSubSheetSnapshotForPlan {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    r.version === 1 &&
    typeof r.spreadsheetId === 'string' &&
    typeof r.sheetGid === 'number' &&
    typeof r.sheetTitle === 'string' &&
    typeof r.headerSignature === 'string' &&
    Array.isArray(r.orderedColumns) &&
    Array.isArray(r.rows)
  );
}

function isValidPlanManifest(raw: unknown): raw is PreviewPlanManifest {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    r.version === 1 &&
    Array.isArray(r.operationKinds) &&
    Array.isArray(r.appendPostIds) &&
    Array.isArray(r.updateKeys) &&
    Array.isArray(r.conflictKeys)
  );
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function arePreviewPlanManifestsEqual(
  a: PreviewPlanManifest,
  b: PreviewPlanManifest,
): boolean {
  return (
    sameStringArray(a.operationKinds, b.operationKinds) &&
    sameStringArray(a.appendPostIds, b.appendPostIds) &&
    sameStringArray(a.updateKeys, b.updateKeys) &&
    sameStringArray(a.conflictKeys, b.conflictKeys)
  );
}

export function parseAndValidateRealStagedPlan(rawJson: string | null): StagedPreviewPlanPayload {
  if (!rawJson || !rawJson.trim()) {
    throw Error(
      'PREVIEW_PLAN_REQUIRED: 该预览批号仅完成目标检查，尚未生成真实写入计划，服务端拒绝启动写入',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw Error('PREVIEW_PLAN_CORRUPTED: 预览写入计划 JSON 损坏，已拒绝启动，请重新生成计划');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw Error('PREVIEW_PLAN_CORRUPTED: 预览写入计划格式无效，已拒绝启动，请重新生成计划');
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.kind !== 'real_write_plan' ||
    rec.planVersion !== 1 ||
    typeof rec.previewHeaderSignature !== 'string' ||
    rec.previewHeaderSignature.trim().length === 0 ||
    typeof rec.previewSnapshotFingerprint !== 'string' ||
    rec.previewSnapshotFingerprint.trim().length < 32 ||
    !Array.isArray(rec.candidatePosts) ||
    !rec.candidatePosts.every((item) => item !== null && typeof item === 'object') ||
    typeof rec.alreadyEnriched !== 'boolean'
  ) {
    throw Error('PREVIEW_PLAN_CORRUPTED: 预览写入计划缺少类别、快照指纹或候选列表，已拒绝启动');
  }
  const resolvedTargetOwnerId =
    typeof rec.resolvedTargetOwnerId === 'string' && rec.resolvedTargetOwnerId.trim().length > 0
      ? rec.resolvedTargetOwnerId.trim()
      : undefined;
  return {
    kind: 'real_write_plan',
    planVersion: 1,
    previewHeaderSignature: rec.previewHeaderSignature,
    previewSnapshotFingerprint: rec.previewSnapshotFingerprint,
    candidatePosts: rec.candidatePosts as readonly UnifiedPostRecord[],
    ...(resolvedTargetOwnerId ? { resolvedTargetOwnerId } : {}),
    alreadyEnriched: rec.alreadyEnriched,
    ...(isValidPreviewSubSheetState(rec.previewSubSheetState)
      ? { previewSubSheetState: rec.previewSubSheetState }
      : {}),
  };
}

/**
 * Re-evaluates a frozen preview plan offline (0 remote Sheets requests) against the current
 * attribution & planning rules and compares effective IDs, conflicts, and operation kinds against
 * what was displayed to the user. Rejects legacy plans lacking manifest/baseline or any drift
 * (including same-count ID swaps) without silently shrinking user scope.
 */
export function verifyStagedPreviewPlanConsistency(params: {
  readonly previewBatch: WriteBatchRecord;
  readonly stagedPlan: StagedPreviewPlanPayload;
  readonly page: LibraryPageRecord;
  readonly options: SinglePageUpdateOptions;
  readonly accountScope: string;
  readonly expectedMemberAppendCount?: number;
  readonly expectedMemberConflictCount?: number;
}):
  | { readonly ok: true; readonly recomputedManifest: PreviewPlanManifest }
  | { readonly ok: false; readonly message: string } {
  const { previewBatch, stagedPlan, page, options, accountScope } = params;
  const pageLabel = previewBatch.pageName || page.pageName || page.id;
  const displayed = previewBatch.preview?.planManifest;
  if (!isValidPlanManifest(displayed) || !stagedPlan.previewSubSheetState) {
    return {
      ok: false,
      message: `PREVIEW_PLAN_CHANGED: 专页「${pageLabel}」的待确认计划缺少新版核对清单（可能由旧版本生成），本次未写入表格，请重新生成计划并确认`,
    };
  }
  if (stagedPlan.previewSubSheetState.headerSignature !== stagedPlan.previewHeaderSignature) {
    return {
      ok: false,
      message: `PREVIEW_PLAN_CHANGED: 专页「${pageLabel}」的待确认计划快照签名不一致，本次未写入表格，请重新生成计划并确认`,
    };
  }

  const previewSummary = previewBatch.preview;
  if (
    !previewSummary ||
    previewSummary.newAppendCount !== displayed.appendPostIds.length ||
    previewSummary.updateCellCount !== displayed.updateKeys.length ||
    previewSummary.conflictCount !== displayed.conflictKeys.length ||
    (params.expectedMemberAppendCount !== undefined &&
      params.expectedMemberAppendCount !== displayed.appendPostIds.length) ||
    (params.expectedMemberConflictCount !== undefined &&
      params.expectedMemberConflictCount !== displayed.conflictKeys.length)
  ) {
    return {
      ok: false,
      message: `PREVIEW_PLAN_CHANGED: 专页「${pageLabel}」展示的预览计数与冻结清单不一致，本次未写入表格，请重新生成计划并确认`,
    };
  }

  const snapshot = deserializeSubSheetSnapshotForPlan(
    stagedPlan.previewSubSheetState,
    page.platform,
  );
  const recomputedPlan = planSinglePageSubSheetWrite({
    snapshot,
    incomingPosts: stagedPlan.candidatePosts,
    duplicatePolicy: options.duplicatePolicy,
    accountScope,
    pageId: page.id,
    subBindingSignature: page.subBindingSignature,
    targetPageUrl: page.pageUrl,
    ...(stagedPlan.resolvedTargetOwnerId
      ? { resolvedTargetOwnerId: stagedPlan.resolvedTargetOwnerId }
      : {}),
  });
  const recomputedManifest = buildPreviewPlanManifest(recomputedPlan);

  if (!arePreviewPlanManifestsEqual(displayed, recomputedManifest)) {
    const sameCounts =
      displayed.appendPostIds.length === recomputedManifest.appendPostIds.length &&
      displayed.updateKeys.length === recomputedManifest.updateKeys.length &&
      displayed.conflictKeys.length === recomputedManifest.conflictKeys.length;
    const reasonDetail = sameCounts
      ? '待写入贴文 ID、操作类型或冲突项与原展示清单不一致'
      : `原展示可新增 ${displayed.appendPostIds.length} 条 / 更新 ${displayed.updateKeys.length} 格 / 冲突 ${displayed.conflictKeys.length} 项，按当前规则重新核对为可新增 ${recomputedManifest.appendPostIds.length} 条 / 更新 ${recomputedManifest.updateKeys.length} 格 / 冲突 ${recomputedManifest.conflictKeys.length} 项`;
    return {
      ok: false,
      message: `PREVIEW_PLAN_CHANGED: 专页「${pageLabel}」按当前规则重新核对后计划已变化（${reasonDetail}）。本次未写入表格，不会自动缩减范围，请重新生成计划后再确认`,
    };
  }

  return { ok: true, recomputedManifest };
}

export async function validateAndConsumePreviewForStartHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly previewBatchId?: string;
  readonly expectedParentGroupJobId?: string | null;
  readonly confirmSandboxTarget: boolean;
  readonly options: SinglePageUpdateOptions;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly nowMs: number;
  readonly fallbackBusinessDateYmd: string;
}): Promise<{
  readonly previewBatch: WriteBatchRecord;
  readonly stagedPlan: StagedPreviewPlanPayload;
  readonly expectedPlanManifest: PreviewPlanManifest;
  readonly masterBaselineJson: string | null;
  readonly businessDateYmd: string;
}> {
  if (!params.confirmSandboxTarget) {
    throw Error('CONFIRMATION_REQUIRED: 请先在预览窗口确认写入测试副本');
  }
  const previewBatchId = params.previewBatchId?.trim() ?? '';
  if (!previewBatchId) {
    throw Error('PREVIEW_REQUIRED: 缺少有效预览批号，必须先完成预览确认后再启动写入');
  }

  await assertLiveAuthorizedAccountMatches(params.rawHost, params.accountScope);

  const previewBatch = params.writeStore.getBatch(params.accountScope, previewBatchId);
  const previewMeta = params.writeStore.getBatchInternalMeta(params.accountScope, previewBatchId);
  if (!previewBatch || !previewMeta) {
    throw Error(
      `PREVIEW_NOT_FOUND: 预览批号「${previewBatchId}」不存在或不属于当前账号，已拒绝启动`,
    );
  }
  if (previewBatch.status !== 'previewed' || previewMeta.previewConsumedAtMs !== null) {
    throw Error('PREVIEW_ALREADY_CONSUMED: 该预览批号已被使用，禁止重放启动，请重新预览');
  }
  const expectedGroupJobId = params.expectedParentGroupJobId ?? null;
  if (previewMeta.parentGroupJobId !== expectedGroupJobId) {
    throw Error(
      previewMeta.parentGroupJobId
        ? 'PREVIEW_GROUP_OWNED: 该预览属于常导组任务，禁止通过单页入口绕过组确认直接启动'
        : 'PREVIEW_GROUP_MISMATCH: 该预览批号不属于当前常导组任务，禁止跨组替换',
    );
  }
  if (previewMeta.previewExpiresAtMs !== null && params.nowMs > previewMeta.previewExpiresAtMs) {
    throw Error('PREVIEW_EXPIRED: 预览结果已过期，请重新预览确认后再启动');
  }
  if (
    previewBatch.directoryId !== params.directory.id ||
    previewBatch.pageId !== params.page.id ||
    previewBatch.target.masterSpreadsheetId !== params.directory.spreadsheetId ||
    previewBatch.target.masterSheetGid !== params.masterSheetGid ||
    previewBatch.target.subSpreadsheetId !== params.page.subSheetSpreadsheetId ||
    previewBatch.target.subSheetGid !== params.subSheetGid
  ) {
    throw Error('PREVIEW_TARGET_MISMATCH: 预览目标目录、专页或工作表 gid 与当前不符，请重新预览');
  }
  if (previewMeta.bindingGuardJson) {
    const savedGuard = JSON.parse(previewMeta.bindingGuardJson) as LibrarySyncBindingGuard;
    params.assertBindingStillCurrent(savedGuard);
  }
  const currentOptFp = computeUpdateOptionsFingerprint(params.options);
  if (
    !previewMeta.previewOptionsFingerprint ||
    previewMeta.previewOptionsFingerprint !== currentOptFp
  ) {
    throw Error('PREVIEW_OPTIONS_CHANGED: 更新参数在预览后已修改，原预览已失效，请重新预览确认');
  }

  // Strictly require a real, complete, parseable staged write plan BEFORE consuming the preview!
  // Target-only checks (hasCandidatePayload=false) and corrupted plans are unconditionally rejected with 0 writes.
  if (!previewBatch.preview?.hasCandidatePayload) {
    throw Error(
      'PREVIEW_PLAN_REQUIRED: 该预览仅完成目标检查（hasCandidatePayload=false），必须先生成真实写入计划再启动',
    );
  }
  if (
    previewBatch.preview.newAppendCount === 0 &&
    previewBatch.preview.updateCellCount === 0 &&
    previewBatch.preview.conflictCount > 0 &&
    previewBatch.preview.conflicts.some((c) => c.kind === 'PAGE_ATTRIBUTION_CONFLICT')
  ) {
    throw Error(
      'PAGE_ATTRIBUTION_CONFLICT_BLOCKED: 全部候选贴文均存在专页归属待核对冲突，禁止确认写入（母子表均 0 写，不计为正常查空）',
    );
  }
  const stagedPlan = parseAndValidateRealStagedPlan(previewMeta.stagedPlanJson);
  const consistency = verifyStagedPreviewPlanConsistency({
    previewBatch,
    stagedPlan,
    page: params.page,
    options: params.options,
    accountScope: params.accountScope,
  });
  if (!consistency.ok) {
    throw Error(consistency.message);
  }

  if (
    !params.writeStore.tryConsumePreviewBatch(params.accountScope, previewBatchId, params.nowMs)
  ) {
    throw Error('PREVIEW_ALREADY_CONSUMED: 该预览批号已被其他请求消费，禁止重放');
  }

  return {
    previewBatch,
    stagedPlan,
    expectedPlanManifest: consistency.recomputedManifest,
    masterBaselineJson: previewMeta.masterBaselineJson,
    businessDateYmd: previewMeta.businessDateYmd ?? params.fallbackBusinessDateYmd,
  };
}

/**
 * Automatically archives a `partial` batch into `completed` once ALL of its open quarantine records
 * have been resolved (`written_truncated` or `resolved_local_only`), provided no unsettled intents,
 * conflicts, unsubmitted chunks, or master writeback issues remain.
 * Full quarantine records (full text, handling mode, result) remain permanently preserved.
 */
export function resolveBatchAfterQuarantineHandledHelper(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly nowMs: number;
}): WriteBatchRecord | null {
  const { writeStore, accountScope, batchId, nowMs } = params;
  const batch = writeStore.getBatch(accountScope, batchId);
  if (!batch || batch.status !== 'partial') {
    return batch;
  }
  const quarantine = writeStore.listQuarantine(accountScope, { batchId });
  const remainingOpen = quarantine.filter(
    (q) => q.status === 'quarantined' || q.status === 'submitting' || q.status === 'pending_review',
  ).length;
  if (remainingOpen > 0) {
    return batch;
  }
  const intents = writeStore.listBatchIntents(accountScope, batchId);
  const ledger = summarizeWriteIntents(intents);
  const hasUnsettledIntents =
    ledger.subPlanned > 0 ||
    ledger.subUnconfirmed > 0 ||
    ledger.subConflict > 0 ||
    ledger.subFailed > 0 ||
    ledger.masterUnconfirmed > 0 ||
    ledger.masterConflict > 0 ||
    ledger.masterFailed > 0;
  if (
    hasUnsettledIntents ||
    batch.subsheetStatus !== 'confirmed' ||
    (batch.masterStatus !== 'confirmed' && batch.masterStatus !== 'skipped') ||
    batch.telemetry.conflictCount > 0 ||
    batch.telemetry.conflictChunks > 0 ||
    batch.telemetry.unsubmittedChunks > 0 ||
    batch.telemetry.unconfirmedChunks > 0
  ) {
    return batch;
  }
  return (
    writeStore.updateBatch(accountScope, batchId, {
      status: 'completed',
      lastError: null,
      finishedAtMs: batch.finishedAtMs ?? nowMs,
      nowMs,
    }) ?? batch
  );
}

/**
 * Explicitly acknowledges and removes from the active attention queue a `failed` batch that NEVER
 * issued any remote write and has ZERO unsettled/conflict/planned intents or open quarantine items.
 * Strictly rejects hiding any unsettled write, conflict, or unresolved quarantine!
 */
export function acknowledgeZeroWriteFailedBatchHelper(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly nowMs: number;
}): WriteBatchRecord {
  const { writeStore, accountScope, batchId, nowMs } = params;
  const batch = writeStore.getBatch(accountScope, batchId);
  if (!batch) {
    throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
  }
  if (batch.status !== 'failed') {
    throw Error('ACKNOWLEDGE_FAILED_BLOCKED: 仅零写入的失败批次允许「确认知悉」移出待处理');
  }
  const intents = writeStore.listBatchIntents(accountScope, batchId);
  const hasBlockedIntent = intents.some(
    (i) =>
      i.httpRequestsUsed > 0 ||
      i.status === 'planned' ||
      i.status === 'submitting' ||
      i.status === 'submitted_unknown' ||
      i.status === 'pending_review' ||
      i.status === 'conflict',
  );
  const openQuarantine = writeStore
    .listQuarantine(accountScope, { batchId })
    .filter((q) => q.status === 'quarantined');
  if (
    batch.telemetry.sheetsWriteCount > 0 ||
    batch.subsheetStatus === 'pending_review' ||
    batch.masterStatus === 'pending_review' ||
    hasBlockedIntent ||
    openQuarantine.length > 0
  ) {
    throw Error(
      'ACKNOWLEDGE_FAILED_BLOCKED: 该批次包含远程写入记录、待核对意图、冲突或未处理超长字段，禁止直接隐藏',
    );
  }
  return (
    writeStore.updateBatch(accountScope, batchId, {
      summaryDismissed: true,
      finishedAtMs: batch.finishedAtMs ?? nowMs,
      nowMs,
    }) ?? batch
  );
}

export function finalizePausedOrStoppedHelper(params: {
  readonly writeStore: PostLibraryWriteStore;
  readonly accountScope: string;
  readonly batchId: string;
  readonly stopRequested: boolean;
  readonly telemetry: WriteBatchTelemetry;
  readonly updateStage: PreviewStageUpdaterFn;
  readonly nowMs: number;
}): WriteBatchRecord {
  const { writeStore, accountScope, batchId, stopRequested, telemetry, updateStage, nowMs } =
    params;
  const status = stopRequested ? 'stopped' : 'paused';
  const nextTelemetry = updateStage(
    telemetry,
    'write_subsheet',
    'warn',
    status === 'paused' ? '已软暂停，未提交任何远程写入' : '已手动停止，未提交远程写入',
    { pauseRequested: status === 'paused', nextRetryAtMs: null },
  );
  const updated = writeStore.updateBatch(accountScope, batchId, {
    status,
    telemetry: nextTelemetry,
    ...(status === 'stopped' ? { finishedAtMs: nowMs } : {}),
    nowMs,
  });
  if (updated) return updated;
  const existing = writeStore.getBatch(accountScope, batchId);
  if (!existing) throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
  return existing;
}

export function buildZeroAppendConflictBlockedPatch(params: {
  readonly telemetry: WriteBatchTelemetry;
  readonly totalConflicts: number;
  readonly firstConflictMessage: string | null;
  readonly updateStage: PreviewStageUpdaterFn;
  readonly nowMs: number;
}): {
  readonly status: 'failed';
  readonly currentStage: 'verify';
  readonly subsheetStatus: 'skipped';
  readonly masterStatus: 'skipped';
  readonly telemetry: WriteBatchTelemetry;
  readonly newlyAddedPostIds: readonly string[];
  readonly lastError: string;
  readonly finishedAtMs: number;
} {
  const nextTelemetry = params.updateStage(
    params.telemetry,
    'verify',
    'warn',
    `零新增且存在 ${params.totalConflicts} 项冲突，已阻断远端写表（母子表均 0 写）`,
    { waitingReason: null, waitingSinceMs: null, nextRetryAtMs: null },
  );
  return {
    status: 'failed',
    currentStage: 'verify',
    subsheetStatus: 'skipped',
    masterStatus: 'skipped',
    telemetry: nextTelemetry,
    newlyAddedPostIds: [],
    lastError: params.firstConflictMessage ?? '存在冲突且无有效新增，已跳过母表更新',
    finishedAtMs: params.nowMs,
  };
}

export function buildMasterOutcomeBatchPatch(params: {
  readonly masterOutcome: {
    readonly ok: boolean;
    readonly outcome: string;
    readonly error?: string | null;
  };
  readonly confirmedAddedPostIds: readonly string[];
  readonly uniqueExactPostCount: number;
  readonly totalConflicts: number;
  readonly quarantinedCount: number;
  readonly stopRequested: boolean;
  readonly pauseRequested: boolean;
  readonly telemetry: WriteBatchTelemetry;
  readonly updateStage: PreviewStageUpdaterFn;
  readonly nowMs: number;
}): {
  readonly status: 'completed' | 'partial' | 'pending_review' | 'stopped' | 'paused';
  readonly currentStage: 'verify';
  readonly subsheetStatus: 'confirmed';
  readonly masterStatus: 'confirmed' | 'pending_review' | 'pending' | 'failed';
  readonly telemetry: WriteBatchTelemetry;
  readonly newlyAddedPostIds: readonly string[];
  readonly lastError: string | null;
  readonly finishedAtMs: number | null;
} {
  const {
    masterOutcome,
    confirmedAddedPostIds,
    uniqueExactPostCount,
    totalConflicts,
    quarantinedCount,
    stopRequested,
    pauseRequested,
    telemetry,
    updateStage,
    nowMs,
  } = params;
  const abortedBeforeMasterWrite =
    masterOutcome.outcome === 'pending_write' && (stopRequested || pauseRequested);
  const nextMasterStatus =
    masterOutcome.outcome === 'confirmed'
      ? 'confirmed'
      : masterOutcome.outcome === 'unknown' || masterOutcome.outcome === 'conflict'
        ? 'pending_review'
        : abortedBeforeMasterWrite
          ? 'pending'
          : 'failed';
  const finalHasIssues = totalConflicts > 0 || quarantinedCount > 0 || !masterOutcome.ok;
  const finalBatchStatus =
    masterOutcome.outcome === 'unknown'
      ? 'pending_review'
      : abortedBeforeMasterWrite
        ? stopRequested
          ? 'stopped'
          : 'paused'
        : !masterOutcome.ok || totalConflicts > 0 || quarantinedCount > 0
          ? 'partial'
          : 'completed';
  const nextTelemetry = updateStage(
    telemetry,
    'verify',
    finalHasIssues ? 'warn' : 'done',
    masterOutcome.ok
      ? `子表已确认（新增 ${confirmedAddedPostIds.length} 条，去重总数 ${uniqueExactPostCount}）· 母表已核对${quarantinedCount > 0 ? ` · 超长隔离 ${quarantinedCount} 格` : ''}${totalConflicts > 0 ? ` · 冲突 ${totalConflicts} 项` : ''}`
      : `子表已确认（去重总数 ${uniqueExactPostCount}）· 母表${masterOutcome.outcome === 'unknown' ? '响应未读回，请先核对' : '未写回'}：${masterOutcome.error ?? ''}`,
    { waitingReason: null, waitingSinceMs: null, nextRetryAtMs: null },
  );
  return {
    status: finalBatchStatus,
    currentStage: 'verify',
    subsheetStatus: 'confirmed',
    masterStatus: nextMasterStatus,
    telemetry: nextTelemetry,
    newlyAddedPostIds: confirmedAddedPostIds,
    lastError: masterOutcome.ok ? null : (masterOutcome.error ?? null),
    finishedAtMs: finalBatchStatus === 'completed' || finalBatchStatus === 'stopped' ? nowMs : null,
  };
}
