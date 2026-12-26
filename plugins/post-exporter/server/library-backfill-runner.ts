import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { chunkSheetRecords } from '../../_shared/sheets-kit.js';
import {
  verifyBackfillChunkPreCommit,
  verifyBackfillTargetAgainstLiveRow,
  type BackfillPreCommitCellInput,
  type BackfillTargetDependencyCheckContext,
} from './library-backfill-planner.js';
import {
  loadSparseBackfillSnapshot,
  type SparseBackfillSheetSnapshot,
} from './library-backfill-reader.js';
import {
  defaultSimulatedBackfillProviders,
  parseBackfillIntentPayload,
  recomputeAndPersistBackfillBatchState,
  settleBackfillIntentsFromLiveSnapshot,
  type BackfillIntentCellPayload,
  type BackfillSimulatedProviders,
  type BackfillSubSheetIntentPayload,
  type RuntimeBackfillControl,
} from './library-backfill-settle.js';
import {
  GENERATED_OCR_SOURCE_SENTINEL,
  GENERATED_TRANSCRIPT_SOURCE_SENTINEL,
  computeSourceTextFingerprint,
  createMutableBackfillServiceCalls,
  formatBackfillAudioProviderLabel,
  formatBackfillOcrProviderLabel,
  formatBackfillTranslationProviderLabel,
  snapshotBackfillServiceCalls,
  type BackfillFieldItemDetail,
  type StagedBackfillPlanPayload,
} from './library-backfill-schema.js';
import type { BackfillProvidersWithBatch } from './library-backfill-prod-providers.js';
import type { PostLibraryBackfillStore } from './library-backfill-store.js';
import {
  BatchSheetsMetricsCollector,
  SheetsQuotaAbortedError,
  prepareWriteWithQuotaRevalidation,
  runWithPreAcquiredWritePermit,
  type AccountSheetsQuotaScheduler,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
  fingerprintPayload,
  isConfirmedUnauthorizedError,
  parseConfirmedRateLimitError,
  sleepAbortableMs,
} from './library-write-helpers.js';
import {
  assertBindingStillCurrentHelper,
  updateStageInTelemetryHelper,
} from './library-write-preview.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  DEFAULT_WRITE_CHUNK_MAX_BYTES,
  DEFAULT_WRITE_CHUNK_MAX_CELLS,
  MAX_SAFE_CELL_CHARS,
  type WriteBatchRecord,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export async function runBackfillPipelineHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly backfillStore: PostLibraryBackfillStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quotaScheduler: AccountSheetsQuotaScheduler;
  readonly providers: BackfillSimulatedProviders;
  readonly accountScope: string;
  readonly batchId: string;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly stagedPlan: StagedBackfillPlanPayload;
  readonly ctrl: RuntimeBackfillControl;
  readonly isResume: boolean;
  readonly now: () => number;
  readonly chunkMaxCells?: number;
  readonly chunkMaxBytes?: number;
  readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
  readonly emitWriteUpdate: () => void;
  readonly emitLibraryUpdate: () => void;
}): Promise<WriteBatchRecord> {
  const {
    rawHost,
    libraryStore,
    writeStore,
    backfillStore,
    sandbox,
    metrics,
    quotaScheduler,
    providers,
    accountScope,
    batchId,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    stagedPlan,
    ctrl,
    isResume,
    now,
    emitWriteUpdate,
    emitLibraryUpdate,
  } = params;

  const mustGet = (): WriteBatchRecord => {
    const b = writeStore.getBatch(accountScope, batchId);
    if (!b) throw Error(`WRITE_BATCH_NOT_FOUND: ${batchId}`);
    return b;
  };

  let batch = mustGet();
  const baseReadCount = batch.telemetry.sheetsReadCount;
  const baseWriteCount = batch.telemetry.sheetsWriteCount;
  const previewReadCount =
    batch.telemetry.previewSheetsReadCount ?? stagedPlan.previewSheetsReadCount;
  const isProdMode =
    stagedPlan.serviceOptions.ocrProvider === 'prod_google_lens' ||
    stagedPlan.serviceOptions.audioProvider === 'prod_colab_notebooklm' ||
    stagedPlan.serviceOptions.translationProvider === 'prod_ai_studio';
  const serviceCalls = createMutableBackfillServiceCalls(batch.backfillSummary?.serviceCalls);
  serviceCalls.simulated = !isProdMode;

  const isStopFlagged = (): boolean =>
    ctrl.stopRequested ||
    (mustGet().stopRequestedAtMs !== null && mustGet().stopRequestedAtMs !== undefined);

  const persistServiceCallsSnapshot = (): void => {
    const cur = mustGet();
    const callsSnap = snapshotBackfillServiceCalls(serviceCalls);
    const updatedSummary = cur.backfillSummary
      ? { ...cur.backfillSummary, serviceCalls: callsSnap }
      : backfillStore.computeBatchBackfillSummary({
          accountScope,
          batchId,
          mode: stagedPlan.mode,
          fieldGroup: stagedPlan.fieldGroup,
          serviceOptions: stagedPlan.serviceOptions,
          selectedCount: stagedPlan.selectedCount,
          matchedCount: stagedPlan.matchedCount,
          actionablePostCount: stagedPlan.actionablePostCount,
          audioProcessCount: stagedPlan.audioProcessCount,
          audioTranscribeCount: stagedPlan.audioTranscribeCount,
          audioTranslateCount: stagedPlan.audioTranslateCount,
          zhTranslateCount: stagedPlan.zhTranslateCount,
          plannedCellCount: stagedPlan.plannedCellCount,
          confirmationSummaryText: stagedPlan.confirmationSummaryText,
          serviceCalls: callsSnap,
        });
    writeStore.updateBatch(accountScope, batchId, {
      backfillSummary: updatedSummary,
      nowMs: now(),
    });
  };

  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId,
    phase: isResume ? 'resume' : 'execution',
    initialStage: isResume ? 'verify' : 'enrich',
  });

  const handleQuotaWait = (notice: SheetsQuotaWaitNotice): void => {
    const cur = mustGet();
    writeStore.updateBatch(accountScope, batchId, {
      telemetry: {
        ...cur.telemetry,
        ...collector.applyToTelemetry(cur.telemetry, {
          baseReadCount,
          baseWriteCount,
          previewReadCount,
          previewWriteCount: 0,
        }),
        waitingReason: notice.reason,
        waitingSinceMs: now(),
        nextRetryAtMs: notice.retryAtMs,
      },
      nowMs: now(),
    });
    emitWriteUpdate();
  };

  const assertLiveSafety = async (): Promise<void> => {
    if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
      throw new SheetsQuotaAbortedError('收到暂停/停止指令，未发送远程请求');
    }
    sandbox.assertWriteTargetAllowed({
      accountScope,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      targetKind: 'subsheet',
      targetSpreadsheetId: page.subSheetSpreadsheetId,
      targetSheetGid: subSheetGid,
    });
    assertBindingStillCurrentHelper({ libraryStore, sandbox, accountScope, guard });
    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
  };

  const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    quota: quotaScheduler,
    priority: 'high',
    signal: ctrl.controller.signal,
    onQuotaWait: handleQuotaWait,
  });
  const verifyReadHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    quota: quotaScheduler,
    priority: 'high',
    signal: null,
    onQuotaWait: handleQuotaWait,
  });

  let fatalError: string | null = null;

  await collector.run(async () => {
    // 1. On resume, ALWAYS reconcile unsettled intents read-only FIRST, and reuse the snapshot for pre-gen checks!
    let preGenLiveSnapshot: SparseBackfillSheetSnapshot | null = null;
    if (isResume) {
      const unsettled = writeStore
        .listBatchIntents(accountScope, batchId)
        .filter(
          (it) =>
            it.status === 'submitting' ||
            it.status === 'submitted_unknown' ||
            it.status === 'pending_review',
        );
      if (unsettled.length > 0) {
        collector.setStage('verify');
        const rowsToRead = new Set<number>();
        for (const it of unsettled) {
          const p = parseBackfillIntentPayload(it.payloadJson);
          if (p) for (const c of p.cells) rowsToRead.add(c.sheetRowNumber);
        }
        for (const it of backfillStore.listCombinedItems(accountScope, batchId)) {
          if (it.result.status === 'planned' || it.result.status === 'service_failed') {
            rowsToRead.add(it.target.sheetRowNumber);
          }
        }
        const snap = await loadSparseBackfillSnapshot({
          host: verifyReadHost,
          spreadsheetId: batch.target.subSpreadsheetId,
          sheetGid: batch.target.subSheetGid,
          platform: batch.platform,
          candidateRowNumbers: [...rowsToRead],
        });
        preGenLiveSnapshot = snap;
        settleBackfillIntentsFromLiveSnapshot({
          writeStore,
          backfillStore,
          accountScope,
          batch: mustGet(),
          stagedPlan,
          page: libraryStore.getPage(accountScope, page.id),
          bindingGuard: guard,
          intents: unsettled,
          liveSnapshot: snap,
          revertBlankToPlanned: !isStopFlagged(),
          isStopped: isStopFlagged(),
          now,
        });
        emitLibraryUpdate();
      }
    }

    if (ctrl.pauseRequested || isStopFlagged()) return;

    // 2. Stage 3 (enrich): merged pre-generation live source/dependency check (saves service calls on stale sources)
    collector.setStage('enrich');
    let items = backfillStore.listCombinedItems(accountScope, batchId);
    const pendingGenItems = items.filter(
      (i) => i.result.status === 'planned' || i.result.status === 'service_failed',
    );
    if (pendingGenItems.length > 0) {
      const pendingRows = [...new Set(pendingGenItems.map((i) => i.target.sheetRowNumber))];
      const needFetchSnap =
        !preGenLiveSnapshot || pendingRows.some((r) => !preGenLiveSnapshot?.rowsByNumber.has(r));
      if (needFetchSnap) {
        try {
          await assertLiveSafety();
          preGenLiveSnapshot = await loadSparseBackfillSnapshot({
            host: readHost,
            spreadsheetId: batch.target.subSpreadsheetId,
            sheetGid: batch.target.subSheetGid,
            platform: batch.platform,
            candidateRowNumbers: pendingRows,
          });
        } catch (err) {
          if (err instanceof SheetsQuotaAbortedError || ctrl.pauseRequested || isStopFlagged()) {
            return;
          }
          if (err instanceof SandboxWriteDeniedError || isConfirmedUnauthorizedError(err)) {
            fatalError = err instanceof Error ? err.message : String(err);
            return;
          }
          // Non-fatal transient pre-gen read error: let Stage 4 pre-commit enforce hard safety
          preGenLiveSnapshot = null;
        }
      }

      if (preGenLiveSnapshot) {
        const targetsByIdPre = new Map(items.map((i) => [i.target.id, i.target]));
        const resultsByIdPre = new Map(items.map((i) => [i.target.id, i.result]));
        if (preGenLiveSnapshot.headerSignature !== stagedPlan.headerSignature) {
          for (const it of pendingGenItems) {
            backfillStore.updateResult(accountScope, it.target.id, {
              status: 'conflict',
              conflictKind: 'HEADER_CHANGED',
              conflictMessage: '生成前检测到子表表头或列结构已变更，已放弃旧计划，请重新核对预览',
              nowMs: now(),
            });
          }
        } else {
          for (const it of pendingGenItems) {
            let depCtx: BackfillTargetDependencyCheckContext | null = null;
            if (
              (it.target.fieldKey === 'audio_zh' || it.target.fieldKey === 'ocr_zh') &&
              it.target.dependsOnTargetId
            ) {
              const depTarget = targetsByIdPre.get(it.target.dependsOnTargetId);
              const depResult = resultsByIdPre.get(it.target.dependsOnTargetId) ?? null;
              if (depTarget) {
                depCtx = { target: depTarget, result: depResult };
              }
            }
            const chk = verifyBackfillTargetAgainstLiveRow({
              target: it.target,
              liveSnapshot: preGenLiveSnapshot,
              platform: batch.platform,
              mode: 'pre_gen',
              sourceValueFingerprint: it.result.sourceValueFingerprint,
              dependency: depCtx,
            });
            if (!chk.ok) {
              backfillStore.updateResult(accountScope, it.target.id, {
                status: 'conflict',
                conflictKind: chk.conflict.kind,
                conflictMessage: chk.conflict.message,
                nowMs: now(),
              });
            }
          }
        }
        items = backfillStore.listCombinedItems(accountScope, batchId);
      }
    }

    // Track already-generated results reused on resume (reused++, attempts untouched!)
    if (isResume) {
      for (const it of items) {
        if (it.result.status !== 'generated') continue;
        if (it.target.fieldKey === 'zh') serviceCalls.breakdown.zhTranslate.reused += 1;
        else if (it.target.fieldKey === 'ocr') {
          serviceCalls.breakdown.ocrExtract.reused += 1;
        } else if (it.target.fieldKey === 'ocr_zh') {
          serviceCalls.breakdown.ocrTranslate.reused += 1;
        } else if (it.target.fieldKey === 'audio_transcript') {
          serviceCalls.breakdown.audioTranscribe.reused += 1;
        } else if (it.target.fieldKey === 'audio_zh') {
          serviceCalls.breakdown.audioTranslate.reused += 1;
        }
      }
    } else {
      // Pre-existing sheet transcripts/OCR reused by audio_zh / ocr_zh
      for (const it of items) {
        if (
          it.target.fieldKey === 'audio_zh' &&
          !it.target.dependsOnTargetId &&
          it.target.sourceFingerprint !== GENERATED_TRANSCRIPT_SOURCE_SENTINEL &&
          (it.result.status === 'planned' || it.result.status === 'service_failed')
        ) {
          serviceCalls.breakdown.audioTranscribe.reused += 1;
        }
        if (
          it.target.fieldKey === 'ocr_zh' &&
          !it.target.dependsOnTargetId &&
          it.target.sourceFingerprint !== GENERATED_OCR_SOURCE_SENTINEL &&
          (it.result.status === 'planned' || it.result.status === 'service_failed')
        ) {
          serviceCalls.breakdown.ocrExtract.reused += 1;
        }
      }
    }

    const itemsByRow = new Map<number, BackfillFieldItemDetail[]>();
    for (const item of items) {
      const list = itemsByRow.get(item.target.sheetRowNumber) ?? [];
      list.push(item);
      itemsByRow.set(item.target.sheetRowNumber, list);
    }

    const audioLabel = formatBackfillAudioProviderLabel(stagedPlan.serviceOptions.audioProvider);
    const ocrLabel = formatBackfillOcrProviderLabel(
      stagedPlan.serviceOptions.ocrProvider ?? 'sim_lens',
    );
    const transLabel = formatBackfillTranslationProviderLabel(
      stagedPlan.serviceOptions.translationProvider,
    );
    const isAlreadyDone = (s: string) =>
      s === 'generated' || s === 'confirmed' || s === 'skipped' || s === 'quarantined';
    let ocrDone = items.filter(
      (i) => i.target.fieldKey === 'ocr' && isAlreadyDone(i.result.status),
    ).length;
    let audioDone = items.filter(
      (i) => i.target.fieldKey === 'audio_transcript' && isAlreadyDone(i.result.status),
    ).length;
    let translateDone = items.filter(
      (i) =>
        (i.target.fieldKey === 'zh' ||
          i.target.fieldKey === 'ocr_zh' ||
          i.target.fieldKey === 'audio_zh') &&
        isAlreadyDone(i.result.status),
    ).length;

    const updateEnrichProgress = (waitingService: string | null) => {
      const cur = mustGet();
      const tel = updateStageInTelemetryHelper(
        cur.telemetry,
        'enrich',
        'running',
        waitingService
          ? `正在调用 ${waitingService}（译文 ${translateDone}/${cur.telemetry.enrich.translateTotal} · OCR ${ocrDone}/${cur.telemetry.enrich.ocrTotal} · 音频 ${audioDone}/${cur.telemetry.enrich.audioTotal}）`
          : `内容生成中（译文 ${translateDone}/${cur.telemetry.enrich.translateTotal} · OCR ${ocrDone}/${cur.telemetry.enrich.ocrTotal} · 音频 ${audioDone}/${cur.telemetry.enrich.audioTotal}）`,
        now(),
        {
          enrich: {
            ...cur.telemetry.enrich,
            ocrDone,
            translateDone,
            audioDone,
            waitingService,
            waitingSinceMs: waitingService ? now() : null,
          },
        },
      );
      writeStore.updateBatch(accountScope, batchId, { telemetry: tel, nowMs: now() });
      emitWriteUpdate();
    };

    const batchProviders = providers as BackfillProvidersWithBatch;
    if (isProdMode && typeof batchProviders.runBatchEnrich === 'function') {
      await batchProviders.runBatchEnrich({
        accountScope,
        batchId,
        platform: batch.platform,
        stagedPlan,
        backfillStore,
        ctrl,
        isStopFlagged,
        serviceCalls,
        persistServiceCallsSnapshot,
        updateProgress: (counts) => {
          ocrDone = counts.ocrDone;
          audioDone = counts.audioDone;
          translateDone = counts.translateDone;
          updateEnrichProgress(counts.waitingService);
        },
        now,
      });
      const latestAfterBatch = backfillStore.listCombinedItems(accountScope, batchId);
      itemsByRow.clear();
      for (const item of latestAfterBatch) {
        const list = itemsByRow.get(item.target.sheetRowNumber) ?? [];
        list.push(item);
        itemsByRow.set(item.target.sheetRowNumber, list);
      }
    }

    for (const rowNum of [...itemsByRow.keys()].sort((a, b) => a - b)) {
      if (ctrl.pauseRequested || isStopFlagged()) break;
      const rowItems = itemsByRow.get(rowNum) ?? [];
      const zhItem = rowItems.find((i) => i.target.fieldKey === 'zh');
      const ocrItem = rowItems.find((i) => i.target.fieldKey === 'ocr');
      const ocrZhItem = rowItems.find((i) => i.target.fieldKey === 'ocr_zh');
      const transcriptItem = rowItems.find((i) => i.target.fieldKey === 'audio_transcript');
      const audioZhItem = rowItems.find((i) => i.target.fieldKey === 'audio_zh');

      if (
        zhItem &&
        (zhItem.result.status === 'planned' || zhItem.result.status === 'service_failed')
      ) {
        if (ctrl.pauseRequested || isStopFlagged()) break;
        backfillStore.updateResult(accountScope, zhItem.target.id, {
          status: 'generating',
          serviceProvider: stagedPlan.serviceOptions.translationProvider,
          serviceError: null,
          nowMs: now(),
        });
        updateEnrichProgress(transLabel);
        // Count at actual dispatch point (never on pre-rejected/skipped/reused items)
        serviceCalls.breakdown.zhTranslate.attempts += 1;
        serviceCalls.zhTranslate = serviceCalls.breakdown.zhTranslate.attempts;
        try {
          const res = await providers.translateText({
            batchId,
            kind: 'zh',
            target: zhItem.target,
            sourceText: zhItem.target.sourceTextSnapshot,
            provider: stagedPlan.serviceOptions.translationProvider,
            signal: ctrl.controller.signal,
          });
          serviceCalls.breakdown.zhTranslate.succeeded += 1;
          backfillStore.updateResult(accountScope, zhItem.target.id, {
            status: 'generated',
            generatedValue: res.text,
            sourceValueFingerprint: zhItem.target.sourceFingerprint,
            serviceProvider: stagedPlan.serviceOptions.translationProvider,
            serviceError: null,
            generatedAtMs: now(),
            nowMs: now(),
          });
          translateDone += 1;
          persistServiceCallsSnapshot();
        } catch (err) {
          serviceCalls.breakdown.zhTranslate.failed += 1;
          if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
            backfillStore.updateResult(accountScope, zhItem.target.id, {
              status: 'planned',
              nowMs: now(),
            });
            persistServiceCallsSnapshot();
            break;
          }
          backfillStore.updateResult(accountScope, zhItem.target.id, {
            status: 'service_failed',
            serviceError: err instanceof Error ? err.message : String(err),
            nowMs: now(),
          });
          persistServiceCallsSnapshot();
        }
      }

      let freshOcrValue: string | null = ocrItem?.result.generatedValue ?? null;
      let ocrBlocked =
        ocrItem?.result.status === 'skipped' ||
        ocrItem?.result.status === 'service_failed' ||
        ocrItem?.result.status === 'conflict' ||
        ocrItem?.result.status === 'quarantined';

      if (
        ocrItem &&
        (ocrItem.result.status === 'planned' || ocrItem.result.status === 'service_failed')
      ) {
        if (ctrl.pauseRequested || isStopFlagged()) break;
        const ocrProvider = stagedPlan.serviceOptions.ocrProvider ?? 'sim_lens';
        backfillStore.updateResult(accountScope, ocrItem.target.id, {
          status: 'generating',
          serviceProvider: ocrProvider,
          serviceError: null,
          nowMs: now(),
        });
        updateEnrichProgress(ocrLabel);
        serviceCalls.breakdown.ocrExtract.attempts += 1;
        serviceCalls.ocrExtract = serviceCalls.breakdown.ocrExtract.attempts;
        try {
          const ocrFn = providers.extractOcr ?? defaultSimulatedBackfillProviders().extractOcr;
          const res = ocrFn
            ? await ocrFn({
                batchId,
                target: ocrItem.target,
                provider: ocrProvider,
                signal: ctrl.controller.signal,
              })
            : ({ status: 'no_text', reason: '无 OCR 提供方' } as const);
          serviceCalls.breakdown.ocrExtract.succeeded += 1;
          if (res.status === 'no_text') {
            ocrBlocked = true;
            backfillStore.updateResult(accountScope, ocrItem.target.id, {
              status: 'skipped',
              conflictMessage: res.reason || '图片无可见文字，跳过 OCR',
              serviceError: null,
              nowMs: now(),
            });
            if (ocrZhItem) {
              backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
                status: 'skipped',
                conflictMessage: res.reason || '图片无可见文字，跳过 OCR 译文',
                serviceError: null,
                nowMs: now(),
              });
            }
            ocrDone += 1;
          } else {
            freshOcrValue = res.text;
            ocrBlocked = false;
            backfillStore.updateResult(accountScope, ocrItem.target.id, {
              status: 'generated',
              generatedValue: res.text,
              sourceValueFingerprint: ocrItem.target.sourceFingerprint,
              serviceProvider: ocrProvider,
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            ocrDone += 1;
          }
          persistServiceCallsSnapshot();
        } catch (err) {
          serviceCalls.breakdown.ocrExtract.failed += 1;
          if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
            backfillStore.updateResult(accountScope, ocrItem.target.id, {
              status: 'planned',
              nowMs: now(),
            });
            persistServiceCallsSnapshot();
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          ocrBlocked = true;
          backfillStore.updateResult(accountScope, ocrItem.target.id, {
            status: 'service_failed',
            serviceError: msg,
            nowMs: now(),
          });
          if (
            ocrZhItem &&
            (Boolean(ocrZhItem.target.dependsOnTargetId) ||
              ocrZhItem.target.sourceFingerprint === GENERATED_OCR_SOURCE_SENTINEL)
          ) {
            backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
              status: 'service_failed',
              serviceError: `依赖的 OCR 识别失败：${msg}`,
              nowMs: now(),
            });
          }
          persistServiceCallsSnapshot();
        }
      }

      if (
        ocrZhItem &&
        !ocrBlocked &&
        (ocrZhItem.result.status === 'planned' || ocrZhItem.result.status === 'service_failed')
      ) {
        if (ctrl.pauseRequested || isStopFlagged()) break;
        const isFromGenerated =
          Boolean(ocrZhItem.target.dependsOnTargetId) ||
          ocrZhItem.target.sourceFingerprint === GENERATED_OCR_SOURCE_SENTINEL;
        const sourceOcrText = isFromGenerated
          ? (freshOcrValue ?? '')
          : ocrZhItem.target.sourceTextSnapshot;
        if (!sourceOcrText.trim()) {
          backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
            status: 'skipped',
            conflictMessage: '无可用 OCR 文本，跳过翻译',
            nowMs: now(),
          });
        } else {
          backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
            status: 'generating',
            serviceProvider: stagedPlan.serviceOptions.translationProvider,
            serviceError: null,
            nowMs: now(),
          });
          updateEnrichProgress(transLabel);
          serviceCalls.breakdown.ocrTranslate.attempts += 1;
          serviceCalls.ocrTranslate = serviceCalls.breakdown.ocrTranslate.attempts;
          try {
            const res = await providers.translateText({
              batchId,
              kind: 'ocr_zh',
              target: ocrZhItem.target,
              sourceText: sourceOcrText,
              provider: stagedPlan.serviceOptions.translationProvider,
              signal: ctrl.controller.signal,
            });
            serviceCalls.breakdown.ocrTranslate.succeeded += 1;
            backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
              status: 'generated',
              generatedValue: res.text,
              sourceValueFingerprint: computeSourceTextFingerprint(sourceOcrText),
              serviceProvider: stagedPlan.serviceOptions.translationProvider,
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            translateDone += 1;
            persistServiceCallsSnapshot();
          } catch (err) {
            serviceCalls.breakdown.ocrTranslate.failed += 1;
            if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
              backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
                status: 'planned',
                nowMs: now(),
              });
              persistServiceCallsSnapshot();
              break;
            }
            backfillStore.updateResult(accountScope, ocrZhItem.target.id, {
              status: 'service_failed',
              serviceError: err instanceof Error ? err.message : String(err),
              nowMs: now(),
            });
            persistServiceCallsSnapshot();
          }
        }
      }

      let freshTranscriptValue: string | null = transcriptItem?.result.generatedValue ?? null;
      let transcriptBlocked =
        transcriptItem?.result.status === 'skipped' ||
        transcriptItem?.result.status === 'service_failed' ||
        transcriptItem?.result.status === 'conflict' ||
        transcriptItem?.result.status === 'quarantined';

      if (
        transcriptItem &&
        (transcriptItem.result.status === 'planned' ||
          transcriptItem.result.status === 'service_failed')
      ) {
        if (ctrl.pauseRequested || isStopFlagged()) break;
        backfillStore.updateResult(accountScope, transcriptItem.target.id, {
          status: 'generating',
          serviceProvider: stagedPlan.serviceOptions.audioProvider,
          serviceError: null,
          nowMs: now(),
        });
        updateEnrichProgress(audioLabel);
        serviceCalls.breakdown.audioTranscribe.attempts += 1;
        serviceCalls.audioTranscribe = serviceCalls.breakdown.audioTranscribe.attempts;
        try {
          const res = await providers.transcribeAudio({
            batchId,
            target: transcriptItem.target,
            provider: stagedPlan.serviceOptions.audioProvider,
            signal: ctrl.controller.signal,
          });
          serviceCalls.breakdown.audioTranscribe.succeeded += 1;
          if (res.status === 'no_audio_track') {
            transcriptBlocked = true;
            backfillStore.updateResult(accountScope, transcriptItem.target.id, {
              status: 'skipped',
              conflictMessage: res.reason || '检测到无音轨，跳过音频转写',
              serviceError: null,
              nowMs: now(),
            });
            if (audioZhItem) {
              backfillStore.updateResult(accountScope, audioZhItem.target.id, {
                status: 'skipped',
                conflictMessage: res.reason || '检测到无音轨，跳过音频翻译',
                serviceError: null,
                nowMs: now(),
              });
            }
            audioDone += 1;
          } else {
            freshTranscriptValue = res.text;
            transcriptBlocked = false;
            backfillStore.updateResult(accountScope, transcriptItem.target.id, {
              status: 'generated',
              generatedValue: res.text,
              sourceValueFingerprint: transcriptItem.target.sourceFingerprint,
              serviceProvider: stagedPlan.serviceOptions.audioProvider,
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            audioDone += 1;
          }
          persistServiceCallsSnapshot();
        } catch (err) {
          serviceCalls.breakdown.audioTranscribe.failed += 1;
          if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
            backfillStore.updateResult(accountScope, transcriptItem.target.id, {
              status: 'planned',
              nowMs: now(),
            });
            persistServiceCallsSnapshot();
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          transcriptBlocked = true;
          backfillStore.updateResult(accountScope, transcriptItem.target.id, {
            status: 'service_failed',
            serviceError: msg,
            nowMs: now(),
          });
          if (
            audioZhItem &&
            (Boolean(audioZhItem.target.dependsOnTargetId) ||
              audioZhItem.target.sourceFingerprint === GENERATED_TRANSCRIPT_SOURCE_SENTINEL)
          ) {
            backfillStore.updateResult(accountScope, audioZhItem.target.id, {
              status: 'service_failed',
              serviceError: `依赖的音频转写失败：${msg}`,
              nowMs: now(),
            });
          }
          persistServiceCallsSnapshot();
        }
      }

      if (
        audioZhItem &&
        !transcriptBlocked &&
        (audioZhItem.result.status === 'planned' || audioZhItem.result.status === 'service_failed')
      ) {
        if (ctrl.pauseRequested || isStopFlagged()) break;
        const isFromGenerated =
          Boolean(audioZhItem.target.dependsOnTargetId) ||
          audioZhItem.target.sourceFingerprint === GENERATED_TRANSCRIPT_SOURCE_SENTINEL;
        const sourceAudioText = isFromGenerated
          ? (freshTranscriptValue ?? '')
          : audioZhItem.target.sourceTextSnapshot;
        if (!sourceAudioText.trim()) {
          backfillStore.updateResult(accountScope, audioZhItem.target.id, {
            status: 'skipped',
            conflictMessage: '无可用音频转写文本，跳过翻译',
            nowMs: now(),
          });
        } else {
          backfillStore.updateResult(accountScope, audioZhItem.target.id, {
            status: 'generating',
            serviceProvider: stagedPlan.serviceOptions.translationProvider,
            serviceError: null,
            nowMs: now(),
          });
          updateEnrichProgress(transLabel);
          serviceCalls.breakdown.audioTranslate.attempts += 1;
          serviceCalls.audioTranslate = serviceCalls.breakdown.audioTranslate.attempts;
          try {
            const res = await providers.translateText({
              batchId,
              kind: 'audio_zh',
              target: audioZhItem.target,
              sourceText: sourceAudioText,
              provider: stagedPlan.serviceOptions.translationProvider,
              signal: ctrl.controller.signal,
            });
            serviceCalls.breakdown.audioTranslate.succeeded += 1;
            backfillStore.updateResult(accountScope, audioZhItem.target.id, {
              status: 'generated',
              generatedValue: res.text,
              sourceValueFingerprint: computeSourceTextFingerprint(sourceAudioText),
              serviceProvider: stagedPlan.serviceOptions.translationProvider,
              serviceError: null,
              generatedAtMs: now(),
              nowMs: now(),
            });
            translateDone += 1;
            persistServiceCallsSnapshot();
          } catch (err) {
            serviceCalls.breakdown.audioTranslate.failed += 1;
            if (ctrl.pauseRequested || isStopFlagged() || ctrl.controller.signal.aborted) {
              backfillStore.updateResult(accountScope, audioZhItem.target.id, {
                status: 'planned',
                nowMs: now(),
              });
              persistServiceCallsSnapshot();
              break;
            }
            backfillStore.updateResult(accountScope, audioZhItem.target.id, {
              status: 'service_failed',
              serviceError: err instanceof Error ? err.message : String(err),
              nowMs: now(),
            });
            persistServiceCallsSnapshot();
          }
        }
      }
    }

    batch = mustGet();
    writeStore.updateBatch(accountScope, batchId, {
      telemetry: updateStageInTelemetryHelper(
        batch.telemetry,
        'enrich',
        ctrl.pauseRequested || isStopFlagged() ? 'warn' : 'done',
        ctrl.pauseRequested
          ? '已软暂停：已生成内容已持久化至本地，续跑时无需重复调用服务'
          : isStopFlagged()
            ? '已手动停止内容生成'
            : `内容生成完成（译文 ${translateDone} · 音频转写 ${audioDone}）`,
        now(),
        {
          enrich: {
            ...batch.telemetry.enrich,
            translateDone,
            audioDone,
            waitingService: null,
            waitingSinceMs: null,
          },
        },
      ),
      nowMs: now(),
    });
    emitWriteUpdate();

    if (ctrl.pauseRequested || isStopFlagged()) return;

    // 3. Stage 4 (write_subsheet): quarantine oversize + chunk + re-validate after quota wait + RAW write
    collector.setStage('write_subsheet');
    const readyItems = backfillStore
      .listCombinedItems(accountScope, batchId)
      .filter((it) => it.result.status === 'generated' && it.result.generatedValue !== null);

    // Order zh -> audio_transcript -> audio_zh so quarantined transcripts block dependent audio_zh immediately!
    const orderedReadyItems = [...readyItems].sort((a, b) => {
      if (a.target.sheetRowNumber !== b.target.sheetRowNumber) {
        return a.target.sheetRowNumber - b.target.sheetRowNumber;
      }
      const rank = (fk: string) =>
        fk === 'zh' ? 0 : fk === 'ocr' || fk === 'audio_transcript' ? 1 : 2;
      return rank(a.target.fieldKey) - rank(b.target.fieldKey);
    });

    const quarantinedTargetIds = new Set<string>();
    const writableCells: BackfillIntentCellPayload[] = [];
    for (const it of orderedReadyItems) {
      if (it.target.dependsOnTargetId && quarantinedTargetIds.has(it.target.dependsOnTargetId)) {
        backfillStore.updateResult(accountScope, it.target.id, {
          status: 'conflict',
          conflictKind: 'CELL_CHANGED_CONFLICT',
          conflictMessage: '依赖的音频转写超长已隔离未落表，已阻断孤立写入音频译文',
          nowMs: now(),
        });
        continue;
      }
      const val = it.result.generatedValue ?? '';
      if (val.length > MAX_SAFE_CELL_CHARS) {
        quarantinedTargetIds.add(it.target.id);
        const q = writeStore.insertQuarantineAndVerify({
          batchId,
          accountScope,
          directoryId: directory.id,
          pageId: page.id,
          pageName: batch.pageName,
          subSpreadsheetId: batch.target.subSpreadsheetId,
          subSheetGid: batch.target.subSheetGid,
          subSheetTitle: batch.target.subSheetTitle,
          sheetRowNumber: it.target.sheetRowNumber,
          postId: it.target.postId,
          sourceRecordId: it.target.sourceRecordId,
          columnKey: it.target.columnKey,
          columnHeader: it.target.columnHeader,
          colIndex: it.target.colIndex,
          operationKind: 'update',
          fullValue: val,
          baselineFormatted: it.target.baselineFormatted,
          baselineFormula: it.target.baselineFormula,
          headerSignature: stagedPlan.headerSignature,
          bindingGeneration: page.bindingGeneration,
          nowMs: now(),
        });
        backfillStore.updateResult(accountScope, it.target.id, {
          status: 'quarantined',
          quarantineId: q.id,
          conflictKind: 'OVERSIZE_QUARANTINED',
          conflictMessage: `内容长 ${val.length} 字（超过 ${MAX_SAFE_CELL_CHARS} 安全阈值），全文已本地隔离保留，不移列`,
          nowMs: now(),
        });
      } else {
        writableCells.push({
          targetId: it.target.id,
          postId: it.target.postId,
          sourceRecordId: it.target.sourceRecordId,
          sheetRowNumber: it.target.sheetRowNumber,
          colIndex: it.target.colIndex,
          columnKey: it.target.columnKey,
          columnHeader: it.target.columnHeader,
          baselineFormatted: it.target.baselineFormatted,
          baselineFormula: it.target.baselineFormula,
          nextValue: val,
        });
      }
    }

    const existingIntents = writeStore.listBatchIntents(accountScope, batchId);
    const alreadyPlannedTargetIds = new Set<string>();
    let nextChunkIdx = existingIntents.reduce((m, it) => Math.max(m, it.chunkIndex + 1), 0);
    for (const it of existingIntents) {
      if (it.status !== 'planned') continue;
      const p = parseBackfillIntentPayload(it.payloadJson);
      if (p) for (const c of p.cells) alreadyPlannedTargetIds.add(c.targetId);
    }

    const freshCellsToChunk = writableCells.filter((c) => !alreadyPlannedTargetIds.has(c.targetId));
    const newChunks = chunkSheetRecords(
      freshCellsToChunk,
      params.chunkMaxCells ?? DEFAULT_WRITE_CHUNK_MAX_CELLS,
      params.chunkMaxBytes ?? DEFAULT_WRITE_CHUNK_MAX_BYTES,
    );
    for (const chunk of newChunks) {
      const payload: BackfillSubSheetIntentPayload = {
        kind: 'subsheet_update',
        valueInputOption: 'RAW',
        cells: chunk,
      };
      writeStore.createIntent({
        batchId,
        accountScope,
        targetKind: 'subsheet_update',
        chunkIndex: nextChunkIdx++,
        spreadsheetId: batch.target.subSpreadsheetId,
        sheetGid: batch.target.subSheetGid,
        sheetTitle: batch.target.subSheetTitle,
        payloadJson: JSON.stringify(payload),
        expectedFingerprint: fingerprintPayload(payload),
        status: 'planned',
        nowMs: now(),
      });
    }

    const targetById = new Map(
      backfillStore.listTargets(accountScope, batchId).map((t) => [t.id, t]),
    );
    const guardedSubSheets = sandbox.createGuardedSheetsFacade({
      rawSheets: rawHost.googleSheets,
      accountScope,
      masterSpreadsheetId: directory.spreadsheetId,
      masterSheetGid,
      expectedTargetKind: 'subsheet',
      expectedSpreadsheetId: batch.target.subSpreadsheetId,
      expectedSheetGid: batch.target.subSheetGid,
      expectedSheetTitle: batch.target.subSheetTitle,
      metrics,
      collector,
      quota: quotaScheduler,
      signal: ctrl.controller.signal,
      onQuotaWait: handleQuotaWait,
      verifyBeforeWrite: assertLiveSafety,
    });

    const plannedIntents = writeStore
      .listBatchIntents(accountScope, batchId)
      .filter((it) => it.status === 'planned' && it.targetKind === 'subsheet_update');

    if (plannedIntents.length > 0) {
      writeStore.updateBatch(accountScope, batchId, {
        currentStage: 'write_subsheet',
        subsheetStatus: 'submitting',
        telemetry: updateStageInTelemetryHelper(
          mustGet().telemetry,
          'write_subsheet',
          'running',
          `准备安全回填 ${plannedIntents.length} 个分片（RAW 仅补空白）`,
          now(),
        ),
        nowMs: now(),
      });
      emitWriteUpdate();
    }

    const sentIntentIds: string[] = [];
    const sentOkIntentIds = new Set<string>();

    for (const intent of plannedIntents) {
      if (ctrl.pauseRequested || isStopFlagged()) break;
      const payload = parseBackfillIntentPayload(intent.payloadJson);
      if (!payload || payload.cells.length === 0) {
        writeStore.updateIntent(accountScope, intent.id, {
          status: 'confirmed',
          confirmedAtMs: now(),
          nowMs: now(),
        });
        continue;
      }

      let rateLimitAttempt = 0;
      let stopBatchWrites = false;

      while (true) {
        if (ctrl.pauseRequested || isStopFlagged()) {
          stopBatchWrites = true;
          break;
        }

        let prepared: Awaited<
          ReturnType<
            typeof prepareWriteWithQuotaRevalidation<{
              readonly liveSnapshot: SparseBackfillSheetSnapshot;
              readonly approved: readonly BackfillPreCommitCellInput[];
              readonly headerChanged: boolean;
            }>
          >
        >;

        try {
          prepared = await prepareWriteWithQuotaRevalidation({
            accountScope,
            quota: quotaScheduler,
            collector,
            signal: ctrl.controller.signal,
            onQuotaWait: handleQuotaWait,
            beforeEachVerify: assertLiveSafety,
            runVerify: async () => {
              const latestResultsMap = new Map(
                backfillStore.listResults(accountScope, batchId).map((r) => [r.targetId, r]),
              );
              const candidateCells: BackfillPreCommitCellInput[] = [];
              for (const c of payload.cells) {
                const t = targetById.get(c.targetId);
                if (!t) continue;
                const latestRes = latestResultsMap.get(t.id);
                if (latestRes && latestRes.status !== 'generated') continue;
                candidateCells.push({
                  target: t,
                  nextValue: c.nextValue,
                  sourceValueFingerprint: latestRes?.sourceValueFingerprint ?? null,
                });
              }
              const liveSnapshot = await loadSparseBackfillSnapshot({
                host: readHost,
                spreadsheetId: batch.target.subSpreadsheetId,
                sheetGid: batch.target.subSheetGid,
                platform: batch.platform,
                candidateRowNumbers: candidateCells.map((c) => c.target.sheetRowNumber),
              });
              const checked = verifyBackfillChunkPreCommit({
                previewHeaderSignature: stagedPlan.headerSignature,
                liveSnapshot,
                platform: batch.platform,
                cells: candidateCells,
                allTargetsById: targetById,
                allResultsByTargetId: latestResultsMap,
                sentIntentIds: sentOkIntentIds,
              });
              for (const rej of checked.rejected) {
                backfillStore.updateResult(accountScope, rej.targetId, {
                  status: 'conflict',
                  conflictKind: rej.conflict.kind,
                  conflictMessage: rej.conflict.message,
                  nowMs: now(),
                });
              }
              return {
                liveSnapshot,
                approved: checked.approved,
                headerChanged: checked.headerChanged,
              };
            },
          });
        } catch (err) {
          if (err instanceof SheetsQuotaAbortedError || ctrl.pauseRequested || isStopFlagged()) {
            stopBatchWrites = true;
            break;
          }
          if (err instanceof SandboxWriteDeniedError || isConfirmedUnauthorizedError(err)) {
            fatalError = err instanceof Error ? err.message : String(err);
            stopBatchWrites = true;
            break;
          }
          const rl = parseConfirmedRateLimitError(err);
          if (rl && rateLimitAttempt < 3) {
            rateLimitAttempt += 1;
            const waitMs = params.rateLimitBackoffMs
              ? params.rateLimitBackoffMs(rateLimitAttempt, rl.retryAfterSec)
              : Math.max((rl.retryAfterSec ?? 5) * 1000, 2000 * rateLimitAttempt);
            quotaScheduler.recordRateLimitCooldown(
              accountScope,
              'read',
              waitMs,
              `Google Sheets 读预检触发限流 (429)，冷却 ${Math.ceil(waitMs / 1000)}s 后重验`,
            );
            handleQuotaWait({
              kind: 'read',
              reason: `Google Sheets 读预检触发限流 (429)，等待 ${Math.ceil(waitMs / 1000)}s 后重验`,
              waitMs,
              retryAtMs: now() + waitMs,
            });
            try {
              await sleepAbortableMs(waitMs, ctrl.controller.signal);
            } catch {
              stopBatchWrites = true;
              break;
            }
            continue;
          }
          fatalError = err instanceof Error ? err.message : String(err);
          stopBatchWrites = true;
          break;
        }

        if (prepared.aborted) {
          stopBatchWrites = true;
          break;
        }

        const { liveSnapshot, approved } = prepared.result;
        if (approved.length === 0) {
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'conflict',
            lastError: prepared.result.headerChanged
              ? '子表表头已变化，整片已拦截并要求重新预览'
              : '本片单元格均已冲突或被人工修改，已保留原值（0 覆盖）',
            nowMs: now(),
          });
          break;
        }

        const approvedPayloadCells: BackfillIntentCellPayload[] = approved.map((a) => ({
          targetId: a.target.id,
          postId: a.target.postId,
          sourceRecordId: a.target.sourceRecordId,
          sheetRowNumber: a.target.sheetRowNumber,
          colIndex: a.target.colIndex,
          columnKey: a.target.columnKey,
          columnHeader: a.target.columnHeader,
          baselineFormatted: a.target.baselineFormatted,
          baselineFormula: a.target.baselineFormula,
          nextValue: a.nextValue,
        }));
        writeStore.updateIntent(accountScope, intent.id, {
          payloadJson: JSON.stringify({
            kind: 'subsheet_update',
            valueInputOption: 'RAW',
            cells: approvedPayloadCells,
          } satisfies BackfillSubSheetIntentPayload),
          nowMs: now(),
        });

        const claimed = writeStore.tryClaimPlannedIntent(accountScope, intent.id, now());
        if (!claimed) {
          stopBatchWrites = true;
          break;
        }
        for (const c of approvedPayloadCells) {
          backfillStore.updateResult(accountScope, c.targetId, {
            status: 'submitting',
            writeIntentId: intent.id,
            nowMs: now(),
          });
        }

        try {
          await runWithPreAcquiredWritePermit(prepared.writePermit, () =>
            guardedSubSheets.batchUpdateCells(
              liveSnapshot.spreadsheetId,
              liveSnapshot.sheetTitle,
              approvedPayloadCells.map((c) => ({
                rowNumber: c.sheetRowNumber,
                colIndex: c.colIndex,
                value: c.nextValue,
              })),
              { valueInputOption: 'RAW' },
            ),
          );
          writeStore.updateIntent(accountScope, intent.id, {
            httpRequestsUsed: claimed.httpRequestsUsed + 1,
            lastError: null,
            nowMs: now(),
          });
          sentIntentIds.push(intent.id);
          sentOkIntentIds.add(intent.id);
          break;
        } catch (err) {
          const rl = parseConfirmedRateLimitError(err);
          if (rl && rateLimitAttempt < 3) {
            rateLimitAttempt += 1;
            writeStore.updateIntent(accountScope, intent.id, {
              status: 'planned',
              lastError: `触发 429 限流，等待退避重验 (第 ${rateLimitAttempt} 次)`,
              nowMs: now(),
            });
            for (const c of approvedPayloadCells) {
              backfillStore.updateResult(accountScope, c.targetId, {
                status: 'generated',
                writeIntentId: null,
                nowMs: now(),
              });
            }
            const waitMs = params.rateLimitBackoffMs
              ? params.rateLimitBackoffMs(rateLimitAttempt, rl.retryAfterSec)
              : Math.max((rl.retryAfterSec ?? 5) * 1000, 2000 * rateLimitAttempt);
            quotaScheduler.recordRateLimitCooldown(
              accountScope,
              'write',
              waitMs,
              `Google Sheets 写入触发限流 (429)，冷却 ${Math.ceil(waitMs / 1000)}s`,
            );
            const curTel = mustGet().telemetry;
            writeStore.updateBatch(accountScope, batchId, {
              telemetry: {
                ...curTel,
                ...collector.applyToTelemetry(curTel, {
                  baseReadCount,
                  baseWriteCount,
                  previewReadCount,
                  previewWriteCount: 0,
                }),
                backoffRetryCount: curTel.backoffRetryCount + 1,
                waitingReason: `Google Sheets 写入触发 429 限流，退避 ${Math.ceil(waitMs / 1000)}s 后重验`,
                waitingSinceMs: now(),
                nextRetryAtMs: now() + waitMs,
              },
              nowMs: now(),
            });
            emitWriteUpdate();
            try {
              await sleepAbortableMs(waitMs, ctrl.controller.signal);
            } catch {
              stopBatchWrites = true;
              break;
            }
            continue;
          }

          if (
            err instanceof SandboxWriteDeniedError ||
            err instanceof SheetsQuotaAbortedError ||
            isConfirmedUnauthorizedError(err)
          ) {
            writeStore.updateIntent(accountScope, intent.id, {
              status: 'planned',
              lastError: err instanceof Error ? err.message : String(err),
              nowMs: now(),
            });
            for (const c of approvedPayloadCells) {
              backfillStore.updateResult(accountScope, c.targetId, {
                status: 'generated',
                writeIntentId: null,
                nowMs: now(),
              });
            }
            if (!(err instanceof SheetsQuotaAbortedError)) {
              fatalError = err instanceof Error ? err.message : String(err);
            }
            stopBatchWrites = true;
            break;
          }

          const msg = err instanceof Error ? err.message : String(err);
          writeStore.updateIntent(accountScope, intent.id, {
            status: 'submitted_unknown',
            lastError: `响应未确认（不自动重发，请以回读核对为准）：${msg}`,
            nowMs: now(),
          });
          for (const c of approvedPayloadCells) {
            backfillStore.updateResult(accountScope, c.targetId, {
              status: 'submitted_unknown',
              writeIntentId: intent.id,
              nowMs: now(),
            });
          }
          sentIntentIds.push(intent.id);
          fatalError = `写入响应未确认，已停止后续分片并等待回读核对：${msg}`;
          stopBatchWrites = true;
          break;
        }
      }

      if (stopBatchWrites) break;
    }

    // 4. Stage 5 (verify): ALWAYS read-only verify sent / submitting / submitted_unknown subsheet_update intents!
    const intentsToVerify = writeStore
      .listBatchIntents(accountScope, batchId)
      .filter(
        (it) =>
          it.targetKind === 'subsheet_update' &&
          (sentIntentIds.includes(it.id) ||
            it.status === 'submitting' ||
            it.status === 'submitted_unknown'),
      );

    if (intentsToVerify.length > 0) {
      collector.setStage('verify');
      const rowsToRead = new Set<number>();
      for (const it of intentsToVerify) {
        const p = parseBackfillIntentPayload(it.payloadJson);
        if (p) for (const c of p.cells) rowsToRead.add(c.sheetRowNumber);
      }
      try {
        const liveSnapshot = await loadSparseBackfillSnapshot({
          host: verifyReadHost,
          spreadsheetId: batch.target.subSpreadsheetId,
          sheetGid: batch.target.subSheetGid,
          platform: batch.platform,
          candidateRowNumbers: [...rowsToRead],
        });
        const settled = settleBackfillIntentsFromLiveSnapshot({
          writeStore,
          backfillStore,
          accountScope,
          batch: mustGet(),
          stagedPlan,
          directory: libraryStore.getDirectory(accountScope, directory.id),
          page: libraryStore.getPage(accountScope, page.id),
          bindingGuard: guard,
          intents: intentsToVerify,
          liveSnapshot,
          revertBlankToPlanned: false,
          isStopped: isStopFlagged(),
          now,
        });
        if (settled.confirmedCellCount > 0) {
          emitLibraryUpdate();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const it of intentsToVerify) {
          if (it.status === 'submitting') {
            writeStore.updateIntent(accountScope, it.id, {
              status: 'submitted_unknown',
              lastError: `写后回读失败，待核对：${msg}`,
              nowMs: now(),
            });
            const p = parseBackfillIntentPayload(it.payloadJson);
            if (p) {
              for (const c of p.cells) {
                backfillStore.updateResult(accountScope, c.targetId, {
                  status: 'submitted_unknown',
                  nowMs: now(),
                });
              }
            }
          }
        }
        fatalError = fatalError ?? `写后回读核对失败：${msg}`;
      }
    }
  });

  const finalBatch = recomputeAndPersistBackfillBatchState({
    writeStore,
    backfillStore,
    accountScope,
    batchId,
    stagedPlan,
    collector,
    baseReadCount,
    baseWriteCount,
    serviceCalls: snapshotBackfillServiceCalls(serviceCalls),
    ctrl,
    lastErrorOverride: fatalError,
    now,
  });
  emitWriteUpdate();
  return finalBatch;
}
