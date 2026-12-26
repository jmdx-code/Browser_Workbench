import { randomUUID } from 'node:crypto';
import { isAbortedBeforeSendError, type PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  BatchSheetsMetricsCollector,
  prepareWriteWithQuotaRevalidation,
  runWithPreAcquiredWritePermit,
  SheetsQuotaAbortedError,
  type AccountSheetsQuotaScheduler,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { LibraryRequestMetricsTracker, PostLibrarySyncService } from './library-sync.js';
import type {
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibrarySyncBindingGuard,
} from './library-types.js';
import {
  isOpenQuarantineStatus,
  reconcileStage2AQuarantineIntentsFromSnapshot,
} from './library-quarantine-ops.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
  executeMasterSheetWriteback,
  formatTodayYmd,
  isConfirmedUnauthorizedError,
  isRateLimitOrTransientError,
  parseConfirmedRateLimitError,
  sleepAbortableMs,
  verifySubSheetIntentsAgainstSnapshot,
  type SubSheetAppendIntentPayload,
  type SubSheetUpdateIntentPayload,
} from './library-write-helpers.js';
import {
  captureMasterRowBaseline,
  loadStrictSubSheetFullSnapshot,
  type StrictSubSheetSnapshot,
} from './library-write-planner.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  summarizeWriteIntents,
  type MasterRowBaseline,
  type WriteBatchRecord,
  type WriteBatchTelemetry,
  type WriteStageId,
  type WriteStageStatus,
} from './library-write-schema.js';
import { verifyChunkTargetBeforeWrite } from './library-write-stage-runner.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export type StageUpdaterFn = (
  telemetry: WriteBatchTelemetry,
  stage: WriteStageId,
  status: WriteStageStatus,
  detail: string,
  patch?: Partial<WriteBatchTelemetry>,
) => WriteBatchTelemetry;

export interface ReconcileBatchOutcome {
  readonly batch: WriteBatchRecord;
  readonly settledCount: number;
  readonly remainingPendingCount: number;
  readonly unsubmittedChunks: number;
  readonly unsubmittedRows: number;
  readonly conflictCount: number;
}

export async function reconcileBatchHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly syncService: PostLibrarySyncService;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly updateStage: StageUpdaterFn;
  readonly now: () => number;
  readonly todayYmd: () => string;
}): Promise<ReconcileBatchOutcome> {
  const {
    rawHost,
    writeStore,
    sandbox,
    syncService,
    metrics,
    quota,
    accountScope,
    batch,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    assertBindingStillCurrent,
    updateStage,
    now,
    todayYmd,
  } = params;
  const batchId = batch.id;
  const baseReadCount = batch.telemetry.sheetsReadCount;
  const baseWriteCount = batch.telemetry.sheetsWriteCount;
  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId,
    phase: 'reconcile',
    initialStage: 'verify',
  });

  return collector.run(async () => {
    const initialIntents = writeStore.listBatchIntents(accountScope, batchId);
    const initialLedger = summarizeWriteIntents(initialIntents);

    if (
      batch.status === 'previewed' ||
      !batch.telemetry.crawlCompleted ||
      (initialLedger.subEverSubmitted === 0 && initialLedger.masterTotal === 0) ||
      (batch.status === 'stopped' &&
        initialLedger.subUnconfirmed === 0 &&
        initialLedger.masterUnconfirmed === 0)
    ) {
      throw Error(
        'RECONCILE_NOT_ALLOWED_FOR_STATE: 仅预览、未启动、已终止或无已发送意图的批次不可执行核对',
      );
    }

    await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
    const meta = writeStore.getBatchInternalMeta(accountScope, batchId);
    const activeGuard = meta?.bindingGuardJson
      ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
      : guard;
    assertBindingStillCurrent(activeGuard);

    const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
      accountScope,
      collector,
      ...(quota ? { quota } : {}),
      priority: 'high',
    });
    const liveSnapshot = await loadStrictSubSheetFullSnapshot({
      host: readHost,
      spreadsheetId: page.subSheetSpreadsheetId,
      sheetGid: subSheetGid,
      platform: page.platform,
    });
    // GROUP B: Re-verify binding against ORIGINAL stored guard AFTER async read and BEFORE confirming/mirroring!
    assertBindingStillCurrent(activeGuard);

    const quarantineBefore = writeStore.listQuarantine(accountScope, { batchId });
    const qByIntentId = new Map(
      quarantineBefore
        .filter((q) => Boolean(q.writeIntentId))
        .map((q) => [q.writeIntentId as string, q]),
    );
    const unsettledQIntents = writeStore
      .listBatchIntents(accountScope, batchId)
      .filter(
        (it) =>
          it.targetKind === 'quarantine_truncate' &&
          (it.status === 'submitting' ||
            it.status === 'submitted_unknown' ||
            it.status === 'pending_review' ||
            (it.status === 'confirmed' &&
              qByIntentId.has(it.id) &&
              qByIntentId.get(it.id)?.status !== 'written_truncated')),
      );
    const qVerifyRes =
      unsettledQIntents.length > 0
        ? reconcileStage2AQuarantineIntentsFromSnapshot({
            writeStore,
            accountScope,
            batch,
            platform: page.platform,
            intents: unsettledQIntents,
            liveSnapshot,
            isStopped: batch.status === 'stopped',
            now,
          })
        : { settledCount: 0, unconfirmedCount: 0, conflictCount: 0, lastConflictMessage: null };

    const quarantine = writeStore.listQuarantine(accountScope, { batchId });
    const verifyRes = verifySubSheetIntentsAgainstSnapshot({
      writeStore,
      accountScope,
      batchId,
      platform: page.platform,
      snapshot: liveSnapshot,
      quarantinedRecords: quarantine,
      nowMs: now(),
    });

    let subsheetStatus = batch.subsheetStatus;
    let masterStatus = batch.masterStatus;
    let nextStatus = batch.status;
    let nextError: string | null = batch.lastError;
    const hasOpenQuarantine = quarantine.some((q) => isOpenQuarantineStatus(q.status));
    const totalUnconfirmed = verifyRes.unconfirmedCount + qVerifyRes.unconfirmedCount;
    const totalConflicts = verifyRes.conflictCount + qVerifyRes.conflictCount;

    if (totalUnconfirmed > 0 || totalConflicts > 0) {
      subsheetStatus = 'pending_review';
      nextStatus = 'pending_review';
      nextError =
        qVerifyRes.lastConflictMessage ??
        verifyRes.conflicts[0]?.message ??
        `核对完成：仍有 ${totalUnconfirmed} 个待核对/冲突分片，${verifyRes.plannedChunks} 个未提交分片`;
    } else if (verifyRes.plannedChunks > 0) {
      // Unsubmitted planned chunks still remain -> NEVER mark completed, NEVER write master!
      subsheetStatus = 'pending_review';
      nextStatus = batch.status === 'paused' ? 'paused' : 'partial';
      syncService.applyVerifiedSubSheetSnapshot({
        page,
        guard: activeGuard,
        snapshot: liveSnapshot,
        nowMs: now(),
      });
      collector.recordCacheHit(1);
      nextError = `已核对确认 ${verifyRes.confirmedRows} 条，仍有 ${verifyRes.plannedRows} 条（${verifyRes.plannedChunks} 个分片）尚未提交待续跑`;
    } else if (batch.status === 'stopped') {
      // Stopped batch: keep stopped, never promote to completed or advance crawl date!
      subsheetStatus = 'pending_review';
      nextStatus = 'stopped';
      nextError = `已终止批次核对完成（已确认 ${verifyRes.confirmedRows} 条），不推进采集成功时间或写回母表`;
    } else {
      // All sub-sheet chunks confirmed (0 planned, 0 unconfirmed, 0 conflict)
      subsheetStatus = 'confirmed';
      syncService.applyVerifiedSubSheetSnapshot({
        page,
        guard: activeGuard,
        snapshot: liveSnapshot,
        nowMs: now(),
      });
      collector.recordCacheHit(1);
      writeStore.updatePageCrawlMetadata(accountScope, page.id, {
        lastCrawlSucceededAtMs: now(),
      });

      if (masterStatus !== 'confirmed') {
        // Strictly READ-ONLY master verification (NEVER sends master writes inside reconcile!)
        const savedBaseline = meta?.masterBaselineJson
          ? (JSON.parse(meta.masterBaselineJson) as MasterRowBaseline)
          : (
              await captureMasterRowBaseline({
                host: readHost,
                directory,
                page,
                masterSheetGid,
                subSheetGid,
              })
            ).baseline;
        const businessDateYmd = meta?.businessDateYmd ?? todayYmd();
        const masterCheck = await executeMasterSheetWriteback({
          rawHost,
          writeStore,
          sandbox,
          metrics,
          collector,
          ...(quota ? { quota } : {}),
          readHost,
          accountScope,
          batchId,
          directory,
          page,
          masterSheetGid,
          masterBaseline: savedBaseline,
          confirmedUniquePostCount: liveSnapshot.uniqueExactPostCount,
          businessDateYmd,
          skipExportDateUpdate: Boolean(batch.filterScope.historyBackfillMode),
          readOnlyVerifyOnly: true,
          now,
        });
        if (masterCheck.outcome === 'confirmed') {
          masterStatus = 'confirmed';
          nextStatus =
            hasOpenQuarantine || batch.telemetry.conflictCount > 0 ? 'partial' : 'completed';
          nextError = null;
        } else if (masterCheck.outcome === 'conflict') {
          masterStatus = 'pending_review';
          nextStatus = 'partial';
          nextError = masterCheck.error;
        } else {
          masterStatus = masterStatus === 'failed' ? 'failed' : 'pending';
          nextStatus = 'partial';
          nextError = '子表已全部回读确认，母表尚未写入（请点击「写回母表统计」独立执行）';
        }
      } else {
        nextStatus =
          hasOpenQuarantine || batch.telemetry.conflictCount > 0 ? 'partial' : 'completed';
        nextError = null;
      }
    }

    const remainingPendingCount = totalUnconfirmed + totalConflicts + verifyRes.plannedChunks;

    const nextTelemetry = collector.applyToTelemetry(
      updateStage(
        batch.telemetry,
        'verify',
        remainingPendingCount === 0 && masterStatus === 'confirmed' ? 'done' : 'warn',
        remainingPendingCount === 0 && masterStatus === 'confirmed'
          ? `回读核对已全部结算（确认 ${verifyRes.confirmedChunks} 分片，去重总数 ${liveSnapshot.uniqueExactPostCount}）`
          : verifyRes.plannedChunks > 0
            ? `已确认 ${verifyRes.confirmedRows} 条，尚有 ${verifyRes.plannedRows} 条（${verifyRes.plannedChunks} 分片）未提交待续跑`
            : (nextError ?? `尚有 ${remainingPendingCount} 个待核对/冲突分片`),
        {
          confirmedChunks: verifyRes.confirmedChunks,
          confirmedRows: verifyRes.confirmedRows,
          unsubmittedChunks: verifyRes.plannedChunks,
          unsubmittedRows: verifyRes.plannedRows,
          unconfirmedChunks: verifyRes.ledger.subUnconfirmed,
          conflictChunks: totalConflicts,
          waitingReason: null,
          waitingSinceMs: null,
          nextRetryAtMs: null,
        },
      ),
      { baseReadCount, baseWriteCount },
    );

    const updated =
      writeStore.updateBatch(accountScope, batchId, {
        status: nextStatus,
        subsheetStatus,
        masterStatus,
        telemetry: nextTelemetry,
        newlyAddedPostIds: [
          ...new Set([...batch.newlyAddedPostIds, ...verifyRes.confirmedAddedPostIds]),
        ],
        lastError: nextError,
        finishedAtMs: nextStatus === 'completed' ? now() : batch.finishedAtMs,
        nowMs: now(),
      }) ?? batch;

    return {
      batch: updated,
      settledCount: verifyRes.confirmedChunks + qVerifyRes.settledCount,
      remainingPendingCount,
      unsubmittedChunks: verifyRes.plannedChunks,
      unsubmittedRows: verifyRes.plannedRows,
      conflictCount: totalConflicts,
    };
  });
}

export async function retryMasterOnlyHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly isStopRequested?: () => boolean;
  readonly signal?: AbortSignal;
  readonly updateStage: StageUpdaterFn;
  readonly now: () => number;
  readonly todayYmd: () => string;
}): Promise<WriteBatchRecord> {
  const {
    rawHost,
    writeStore,
    sandbox,
    metrics,
    quota,
    accountScope,
    batch,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    assertBindingStillCurrent,
    isStopRequested = () => false,
    signal,
    updateStage,
    now,
    todayYmd,
  } = params;
  const batchId = batch.id;
  const ownerId = `retry_master_${batchId}_${randomUUID().slice(0, 8)}`;
  const lockRes = sandbox.tryAcquireLocks(
    [`batch:${batchId}`, `sheet:${directory.spreadsheetId}:${masterSheetGid}`],
    ownerId,
    batchId,
  );
  if (!lockRes.ok) {
    throw new SandboxWriteDeniedError(
      'CONCURRENT_WRITE_LOCKED',
      '当前批次或母表正在执行中，请稍后重试',
    );
  }

  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId,
    phase: 'retry_master',
    initialStage: 'verify',
  });

  try {
    return await collector.run(async () => {
      const freshBatch = writeStore.getBatch(accountScope, batchId) ?? batch;
      const baseReadCount = freshBatch.telemetry.sheetsReadCount;
      const baseWriteCount = freshBatch.telemetry.sheetsWriteCount;
      const checkStopped = (): boolean => {
        if (isStopRequested() || signal?.aborted) return true;
        const latest = writeStore.getBatch(accountScope, batchId);
        return latest?.status === 'stopped' || latest?.stopRequestedAtMs !== null;
      };
      const settleStoppedUnsent = (reason: string): WriteBatchRecord => {
        const latest = writeStore.getBatch(accountScope, batchId) ?? freshBatch;
        const telemetry = collector.applyToTelemetry(
          updateStage(latest.telemetry, 'verify', 'warn', reason, {
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
          }),
          { baseReadCount, baseWriteCount },
        );
        return (
          writeStore.updateBatch(accountScope, batchId, {
            status: 'stopped',
            subsheetStatus: latest.subsheetStatus,
            masterStatus: latest.masterStatus === 'pending_review' ? 'pending_review' : 'pending',
            telemetry,
            lastError: reason,
            finishedAtMs: latest.finishedAtMs ?? now(),
            nowMs: now(),
          }) ?? latest
        );
      };

      if (checkStopped()) {
        return settleStoppedUnsent('仅重试母表前已收到停止指令，未发送母表写请求');
      }

      const intents = writeStore.listBatchIntents(accountScope, batchId);
      const ledger = summarizeWriteIntents(intents);
      if (
        freshBatch.subsheetStatus !== 'confirmed' ||
        ledger.subPlanned > 0 ||
        ledger.subUnconfirmed > 0 ||
        ledger.subConflict > 0 ||
        ledger.subFailed > 0
      ) {
        throw Error('SUBSHEET_NOT_CONFIRMED: 子表尚有未提交或未核对分片，禁止单独写入母表');
      }

      await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
      if (checkStopped()) {
        return settleStoppedUnsent('仅重试母表账号复核后收到停止指令，未发送母表写请求');
      }
      const meta = writeStore.getBatchInternalMeta(accountScope, batchId);
      if (meta?.bindingGuardJson) {
        assertBindingStillCurrent(JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard);
      } else {
        assertBindingStillCurrent(guard);
      }

      const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
        accountScope,
        collector,
        ...(quota ? { quota } : {}),
        ...(signal ? { signal } : {}),
        priority: 'high',
      });

      let subSnapshot: StrictSubSheetSnapshot;
      let masterBaseline: MasterRowBaseline;
      try {
        subSnapshot = await loadStrictSubSheetFullSnapshot({
          host: readHost,
          spreadsheetId: page.subSheetSpreadsheetId,
          sheetGid: subSheetGid,
          platform: page.platform,
        });
        if (checkStopped()) {
          return settleStoppedUnsent('仅重试母表子表重读后收到停止指令，未发送母表写请求');
        }
        masterBaseline = meta?.masterBaselineJson
          ? (JSON.parse(meta.masterBaselineJson) as MasterRowBaseline)
          : (
              await captureMasterRowBaseline({
                host: readHost,
                directory,
                page,
                masterSheetGid,
                subSheetGid,
              })
            ).baseline;
        if (checkStopped()) {
          return settleStoppedUnsent('仅重试母表母表基线复核后收到停止指令，未发送母表写请求');
        }
      } catch (readErr) {
        if (
          readErr instanceof SheetsQuotaAbortedError ||
          isAbortedBeforeSendError(readErr) ||
          checkStopped()
        ) {
          return settleStoppedUnsent('仅重试母表读取阶段收到停止指令，未发送母表写请求');
        }
        throw readErr;
      }

      const businessDateYmd = meta?.businessDateYmd ?? todayYmd() ?? formatTodayYmd(now());
      const activeGuardForMaster = meta?.bindingGuardJson
        ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
        : guard;
      const masterRes = await executeMasterSheetWriteback({
        rawHost,
        writeStore,
        sandbox,
        metrics,
        collector,
        ...(quota ? { quota } : {}),
        ...(signal ? { signal } : {}),
        readHost,
        accountScope,
        batchId,
        directory,
        page,
        masterSheetGid,
        masterBaseline,
        confirmedUniquePostCount: subSnapshot.uniqueExactPostCount,
        businessDateYmd,
        skipExportDateUpdate: Boolean(batch.filterScope.historyBackfillMode),
        assertBindingStillCurrent: () => assertBindingStillCurrent(activeGuardForMaster),
        isControlAborted: checkStopped,
        now,
      });

      // If stopped BEFORE actually sending the master write, NEVER mark master confirmed or batch completed!
      if (masterRes.outcome === 'pending_write' && checkStopped()) {
        return settleStoppedUnsent('仅重试母表发送前收到停止指令，母表未写入（子表结果保留）');
      }

      const quarantine = writeStore.listQuarantine(accountScope, { batchId });
      const hasOpenQuarantine = quarantine.some((q) => q.status === 'quarantined');
      const hasUnresolvedConflicts = freshBatch.telemetry.conflictCount > 0;
      const nextMasterStatus =
        masterRes.outcome === 'confirmed'
          ? 'confirmed'
          : masterRes.outcome === 'unknown' || masterRes.outcome === 'conflict'
            ? 'pending_review'
            : masterRes.outcome === 'pending_write'
              ? 'pending'
              : 'failed';
      const nextStatus =
        masterRes.outcome === 'confirmed'
          ? hasOpenQuarantine || hasUnresolvedConflicts
            ? 'partial'
            : 'completed'
          : masterRes.outcome === 'unknown'
            ? 'pending_review'
            : checkStopped()
              ? 'stopped'
              : 'partial';

      const telemetry = collector.applyToTelemetry(
        updateStage(
          freshBatch.telemetry,
          'verify',
          masterRes.ok ? (hasOpenQuarantine ? 'warn' : 'done') : 'error',
          masterRes.ok
            ? masterRes.writeCalls === 0
              ? `母表核对已一致并结算（0 次重复写入，去重总数 ${subSnapshot.uniqueExactPostCount}）`
              : `仅重试母表成功：已回写日期 ${businessDateYmd} 与去重总数 ${subSnapshot.uniqueExactPostCount}（子表零改动）`
            : `仅重试母表未完成：${masterRes.error}`,
        ),
        { baseReadCount, baseWriteCount },
      );

      return (
        writeStore.updateBatch(accountScope, batchId, {
          status: nextStatus,
          masterStatus: nextMasterStatus,
          telemetry,
          lastError: masterRes.ok ? null : masterRes.error,
          finishedAtMs:
            nextStatus === 'completed' || nextStatus === 'stopped'
              ? now()
              : freshBatch.finishedAtMs,
          nowMs: now(),
        }) ?? freshBatch
      );
    });
  } finally {
    sandbox.releaseLocksForOwner(ownerId);
  }
}

/**
 * Explicitly user-confirmed continuation of unsubmitted `planned` chunks ONLY:
 * - Re-verifies live auth, binding, strict gid, headers, and already-present rows so confirmed chunks
 *   are NEVER re-appended.
 * - Submits only remaining unsubmitted items, verifies field-by-field, and settles master if complete.
 */
export async function resumeRemainingChunksHelper(params: {
  readonly rawHost: PluginHostSdk;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly syncService: PostLibrarySyncService;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly batch: WriteBatchRecord;
  readonly directory: LibraryDirectoryRecord;
  readonly page: LibraryPageRecord;
  readonly guard: LibrarySyncBindingGuard;
  readonly masterSheetGid: number;
  readonly subSheetGid: number;
  readonly assertBindingStillCurrent: (guard: LibrarySyncBindingGuard) => void;
  readonly isPauseRequested?: () => boolean;
  readonly isStopRequested?: () => boolean;
  readonly signal?: AbortSignal;
  readonly onBatchUpdated?: () => void;
  readonly rateLimitBackoffMs?: (attempt: number, retryAfterSec: number | null) => number;
  readonly updateStage: StageUpdaterFn;
  readonly now: () => number;
  readonly todayYmd: () => string;
}): Promise<WriteBatchRecord> {
  const {
    rawHost,
    writeStore,
    sandbox,
    syncService,
    metrics,
    quota,
    accountScope,
    batch,
    directory,
    page,
    guard,
    masterSheetGid,
    subSheetGid,
    assertBindingStillCurrent,
    isPauseRequested = () => false,
    isStopRequested = () => false,
    signal,
    onBatchUpdated,
    rateLimitBackoffMs,
    updateStage,
    now,
    todayYmd,
  } = params;
  const batchId = batch.id;
  const ownerId = `resume_${batchId}_${randomUUID().slice(0, 8)}`;

  // Acquire exclusive non-reentrant execution locks BEFORE reading ledger/intents or awaiting!
  const lockKeys = [
    `batch:${batchId}`,
    `page:${page.id}`,
    `sheet:${page.subSheetSpreadsheetId}:${subSheetGid}`,
    `sheet:${directory.spreadsheetId}:${masterSheetGid}`,
  ];
  const lockRes = sandbox.tryAcquireLocks(lockKeys, ownerId, batchId);
  if (!lockRes.ok) {
    throw new SandboxWriteDeniedError(
      'CONCURRENT_WRITE_LOCKED',
      '当前批次或目标工作表正在执行中，禁止并发续跑',
    );
  }

  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId,
    phase: 'resume',
    initialStage: 'write_subsheet',
  });

  try {
    return await collector.run(async () => {
      // Re-read fresh batch, binding guard, and ledger AFTER acquiring exclusive execution ownership!
      const freshBatch = writeStore.getBatch(accountScope, batchId) ?? batch;
      const baseReadCount = freshBatch.telemetry.sheetsReadCount;
      const baseWriteCount = freshBatch.telemetry.sheetsWriteCount;
      const withMetrics = (t: WriteBatchTelemetry): WriteBatchTelemetry =>
        collector.applyToTelemetry(t, { baseReadCount, baseWriteCount });
      if (freshBatch.status === 'stopped') {
        throw Error('RESUME_BLOCKED_STOPPED: 已终止的批次不可从旧入口续跑，请核对或发起新预览');
      }
      await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
      const meta = writeStore.getBatchInternalMeta(accountScope, batchId);
      const activeGuard = meta?.bindingGuardJson
        ? (JSON.parse(meta.bindingGuardJson) as LibrarySyncBindingGuard)
        : guard;
      assertBindingStillCurrent(activeGuard);

      const allIntents = writeStore.listBatchIntents(accountScope, batchId);
      const ledgerBefore = summarizeWriteIntents(allIntents);
      if (ledgerBefore.subUnconfirmed > 0 || ledgerBefore.subConflict > 0) {
        throw Error(
          'RESUME_BLOCKED_UNCONFIRMED: 尚有未核对或冲突分片，请先完成「仅核对未确认项」后再续跑',
        );
      }
      const plannedSubIntents = allIntents.filter(
        (i) =>
          (i.targetKind === 'subsheet_update' || i.targetKind === 'subsheet_append') &&
          i.status === 'planned',
      );
      if (plannedSubIntents.length === 0) {
        throw Error('RESUME_NO_PLANNED_CHUNKS: 当前批次没有尚未提交的分片需要续跑');
      }

      // Clear previous pauseRequested and publish running state so other windows can issue pause/stop!
      let liveTelemetry = withMetrics(
        updateStage(
          freshBatch.telemetry,
          'write_subsheet',
          'running',
          `正在续跑剩余 ${plannedSubIntents.length} 个未提交分片…`,
          {
            pauseRequested: false,
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
          },
        ),
      );
      writeStore.updateBatch(accountScope, batchId, {
        status: 'running',
        currentStage: 'write_subsheet',
        subsheetStatus: 'submitting',
        telemetry: liveTelemetry,
        lastError: null,
        nowMs: now(),
      });
      onBatchUpdated?.();

      const checkControlStoppedOrPaused = (): 'stopped' | 'paused' | null => {
        const latest = writeStore.getBatch(accountScope, batchId);
        if (isStopRequested() || signal?.aborted || latest?.status === 'stopped') {
          return 'stopped';
        }
        if (isPauseRequested() || latest?.telemetry.pauseRequested) {
          return 'paused';
        }
        return null;
      };

      const handleQuotaWait = (notice: SheetsQuotaWaitNotice): void => {
        liveTelemetry = withMetrics(
          updateStage(
            liveTelemetry,
            'write_subsheet',
            'warn',
            `${notice.reason}（预计 ${Math.max(1, Math.ceil(notice.waitMs / 1000))}s 后继续）`,
            {
              waitingReason: notice.reason,
              waitingSinceMs: now(),
              nextRetryAtMs: notice.retryAtMs,
            },
          ),
        );
        writeStore.updateBatch(accountScope, batchId, {
          telemetry: liveTelemetry,
          nowMs: now(),
        });
        onBatchUpdated?.();
      };

      const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
        accountScope,
        collector,
        ...(quota ? { quota } : {}),
        priority: 'high',
        ...(signal ? { signal } : {}),
        onQuotaWait: handleQuotaWait,
      });
      const initSnap = await loadStrictSubSheetFullSnapshot({
        host: readHost,
        spreadsheetId: page.subSheetSpreadsheetId,
        sheetGid: subSheetGid,
        platform: page.platform,
      });
      const expectedHeaderSignature = freshBatch.target.headerSignature || initSnap.headerSignature;
      if (initSnap.headerSignature !== expectedHeaderSignature) {
        throw Error('HEADER_CHANGED_BEFORE_RESUME: 子表表头已变化，禁止续跑，请重新预览');
      }
      const postIdColIdx = initSnap.columnsByKey.get('postId')?.colIndex ?? 0;

      let writeCalls = 0;
      const guardedSub = sandbox.createGuardedSheetsFacade({
        rawSheets: rawHost.googleSheets,
        accountScope,
        masterSpreadsheetId: directory.spreadsheetId,
        masterSheetGid,
        expectedTargetKind: 'subsheet',
        expectedSpreadsheetId: initSnap.spreadsheetId,
        expectedSheetGid: initSnap.sheetGid,
        expectedSheetTitle: initSnap.sheetTitle,
        metrics,
        collector,
        ...(quota ? { quota } : {}),
        ...(signal ? { signal } : {}),
        onQuotaWait: handleQuotaWait,
        onWriteCall: () => {
          writeCalls += 1;
        },
        verifyBeforeWrite: () => assertLiveAuthorizedAccountMatches(rawHost, accountScope),
      });

      const markPriorSubmittingUnknown = (reason: string): void => {
        for (const prev of writeStore.listBatchIntents(accountScope, batchId)) {
          if (prev.status === 'submitting') {
            writeStore.updateIntent(accountScope, prev.id, {
              status: 'submitted_unknown',
              lastError: reason,
              nowMs: now(),
            });
          }
        }
      };

      let hitUnknown = false;
      let stopReason: string | null = null;
      let controlInterrupted: 'stopped' | 'paused' | null = null;

      for (const intent of plannedSubIntents) {
        let rateLimitRetryAttempt = 0;
        let chunkDone = false;
        let abortLoop = false;

        while (!chunkDone) {
          const ctrlBefore = checkControlStoppedOrPaused();
          if (ctrlBefore) {
            controlInterrupted = ctrlBefore;
            abortLoop = true;
            break;
          }

          const payload = JSON.parse(intent.payloadJson) as
            SubSheetUpdateIntentPayload | SubSheetAppendIntentPayload;

          const assertResumeAllowAndBinding = (): void => {
            sandbox.assertWriteTargetAllowed({
              accountScope,
              masterSpreadsheetId: directory.spreadsheetId,
              masterSheetGid,
              targetKind: 'subsheet',
              targetSpreadsheetId: intent.spreadsheetId,
              targetSheetGid: intent.sheetGid,
            });
            assertBindingStillCurrent(activeGuard);
          };

          // Acquire write-lane permit BEFORE final pre-write guard so any quota/cooldown wait finishes
          // before inspecting live remote evidence, and re-verify if pre-check itself crosses a wait!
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
              collector,
              ...(signal ? { signal } : {}),
              onQuotaWait: handleQuotaWait,
              isControlAborted: () => checkControlStoppedOrPaused() !== null,
              beforeEachVerify: assertResumeAllowAndBinding,
              runVerify: () =>
                verifyChunkTargetBeforeWrite({
                  rawHost,
                  readHost,
                  accountScope,
                  platform: page.platform,
                  targetPageUrl: page.pageUrl,
                  intent,
                  payload,
                  expectedHeaderSignature,
                  postIdColIdx,
                  dataStartRow: initSnap.dataStartRow,
                  assertBindingStillCurrent: () => assertBindingStillCurrent(activeGuard),
                  skipRemoteCheck: false,
                }),
              shouldStopVerify: (res) => !res.ok,
            });
          } catch (prepErr) {
            const msg = prepErr instanceof Error ? prepErr.message : String(prepErr);
            if (prepErr instanceof SheetsQuotaAbortedError) {
              controlInterrupted = checkControlStoppedOrPaused() ?? 'stopped';
              abortLoop = true;
              break;
            }
            stopReason = msg;
            markPriorSubmittingUnknown(`续跑分片写前校验拦截，待核对：${msg}`);
            hitUnknown = true;
            abortLoop = true;
            break;
          }

          // Re-check control state RIGHT AFTER async prepare/pre-check AND BEFORE claiming!
          const ctrlAfterPreCheck = checkControlStoppedOrPaused();
          if (prepared.aborted || ctrlAfterPreCheck) {
            controlInterrupted = ctrlAfterPreCheck ?? 'paused';
            abortLoop = true;
            break;
          }

          const preCheck = prepared.result;
          if (!preCheck.ok) {
            stopReason = preCheck.reason;
            markPriorSubmittingUnknown(`续跑分片预检拦截，待核对：${preCheck.reason}`);
            if (preCheck.kind === 'drift') {
              writeStore.updateIntent(accountScope, intent.id, {
                status: 'conflict',
                lastError: preCheck.reason,
                nowMs: now(),
              });
            }
            hitUnknown = true;
            abortLoop = true;
            break;
          }

          // Atomic conditional claim (`planned -> submitting`): ONLY right at the actual send point!
          const claimed = writeStore.tryClaimPlannedIntent(accountScope, intent.id, now());
          if (!claimed) {
            stopReason = `分片 #${intent.chunkIndex + 1} 已被其他执行者领取，已停止重复提交`;
            hitUnknown = true;
            abortLoop = true;
            break;
          }

          try {
            await runWithPreAcquiredWritePermit(prepared.writePermit, async () => {
              if (payload.kind === 'subsheet_append') {
                await guardedSub.appendRows(
                  intent.spreadsheetId,
                  intent.sheetTitle,
                  payload.rows.map((r) => [...r.values]),
                  {
                    startRow: preCheck.liveAnchorRow ?? payload.anchorRow,
                    valueInputOption: 'RAW',
                  },
                );
              } else {
                await guardedSub.batchUpdateCells(
                  intent.spreadsheetId,
                  intent.sheetTitle,
                  payload.cells.map((c) => ({
                    rowNumber: c.sheetRowNumber,
                    colIndex: c.colIndex,
                    value: c.nextValue,
                  })),
                  { valueInputOption: payload.valueInputOption },
                );
              }
            });
            writeStore.updateIntent(accountScope, intent.id, {
              httpRequestsUsed: claimed.httpRequestsUsed + 1,
              nowMs: now(),
            });
            chunkDone = true;

            // Re-check control state right after in-flight chunk finished so we NEVER claim the next chunk!
            const ctrlAfterChunk = checkControlStoppedOrPaused();
            if (ctrlAfterChunk) {
              controlInterrupted = ctrlAfterChunk;
              abortLoop = true;
              break;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            stopReason = msg;
            if (err instanceof SheetsQuotaAbortedError || isAbortedBeforeSendError(err)) {
              writeStore.updateIntent(accountScope, intent.id, {
                status: 'planned',
                lastError: msg,
                nowMs: now(),
              });
              controlInterrupted = checkControlStoppedOrPaused() ?? 'stopped';
              abortLoop = true;
              break;
            }
            if (err instanceof SandboxWriteDeniedError) {
              writeStore.updateIntent(accountScope, intent.id, {
                status: 'planned',
                lastError: msg,
                nowMs: now(),
              });
              markPriorSubmittingUnknown(`续跑分片写前被拒，待核对：${msg}`);
              hitUnknown = true;
              if (!isRateLimitOrTransientError(err) && err.code !== 'SANDBOX_ACCOUNT_MISMATCH') {
                throw err;
              }
              abortLoop = true;
              break;
            }
            const rateLimit = parseConfirmedRateLimitError(err);
            if (rateLimit) {
              writeStore.updateIntent(accountScope, intent.id, {
                status: 'planned',
                httpRequestsUsed: claimed.httpRequestsUsed + 1,
                lastError: `续跑触发限流 (429)，等待退避后重验账号、表头与基线：${msg}`,
                nowMs: now(),
              });
              const backoffMs = rateLimitBackoffMs
                ? rateLimitBackoffMs(rateLimitRetryAttempt, rateLimit.retryAfterSec)
                : rateLimit.retryAfterSec !== null
                  ? Math.min(15_000, rateLimit.retryAfterSec * 1000)
                  : Math.min(8_000, 1000 * 2 ** rateLimitRetryAttempt);
              const nowTs = now();
              quota?.recordRateLimitCooldown(
                accountScope,
                'write',
                backoffMs,
                `续跑触发 Google Sheets 写通道限流 (429) 退避冷却`,
              );
              liveTelemetry = withMetrics(
                updateStage(
                  liveTelemetry,
                  'write_subsheet',
                  'warn',
                  `续跑分片 #${intent.chunkIndex + 1} 触发限流 (429)，退避 ${Math.max(1, Math.ceil(backoffMs / 1000))}s 后重新核验账号、绑定、表头与基线`,
                  {
                    backoffRetryCount: liveTelemetry.backoffRetryCount + 1,
                    sheetsWriteCount: freshBatch.telemetry.sheetsWriteCount + writeCalls,
                    waitingReason: `触发限流 (429) 退避（第 ${rateLimitRetryAttempt + 1} 次）：${msg}`,
                    waitingSinceMs: nowTs,
                    nextRetryAtMs: nowTs + backoffMs,
                  },
                ),
              );
              writeStore.updateBatch(accountScope, batchId, {
                telemetry: liveTelemetry,
                nowMs: now(),
              });
              onBatchUpdated?.();
              if (rateLimitRetryAttempt < 2 && !checkControlStoppedOrPaused()) {
                rateLimitRetryAttempt += 1;
                try {
                  await sleepAbortableMs(backoffMs, signal);
                } catch {
                  controlInterrupted = checkControlStoppedOrPaused() ?? 'stopped';
                  abortLoop = true;
                  break;
                }
                continue;
              }
              markPriorSubmittingUnknown(`续跑限流退避达上限，已停止：${msg}`);
              hitUnknown = true;
              abortLoop = true;
              break;
            }
            if (isConfirmedUnauthorizedError(err)) {
              writeStore.updateIntent(accountScope, intent.id, {
                status: 'planned',
                httpRequestsUsed: claimed.httpRequestsUsed + 1,
                lastError: msg,
                nowMs: now(),
              });
              markPriorSubmittingUnknown(`续跑授权失效 (401)，待核对：${msg}`);
              hitUnknown = true;
              abortLoop = true;
              break;
            }
            writeStore.updateIntent(accountScope, intent.id, {
              status: 'submitted_unknown',
              httpRequestsUsed: claimed.httpRequestsUsed + 1,
              lastError: `续跑提交响应异常，需回读核对：${msg}`,
              nowMs: now(),
            });
            hitUnknown = true;
            abortLoop = true;
            break;
          }
        }

        if (abortLoop) {
          break;
        }
      }

      collector.setStage('verify');
      // Post-chunk readback MUST run even after user Stop so in-flight completed chunks are verified cleanly!
      const verifyReadHost = createMeteredReadHostForWrite(rawHost, metrics, {
        accountScope,
        collector,
        ...(quota ? { quota } : {}),
        priority: 'high',
        signal: null,
      });
      const postSnap = await loadStrictSubSheetFullSnapshot({
        host: verifyReadHost,
        spreadsheetId: page.subSheetSpreadsheetId,
        sheetGid: subSheetGid,
        platform: page.platform,
      });
      const quarantine = writeStore.listQuarantine(accountScope, { batchId });
      const verifyRes = verifySubSheetIntentsAgainstSnapshot({
        writeStore,
        accountScope,
        batchId,
        platform: page.platform,
        snapshot: postSnap,
        quarantinedRecords: quarantine,
        nowMs: now(),
      });

      // Always re-check final stop/pause control BEFORE settling or touching Master Sheet!
      // Late completions MUST NEVER clear a stop request!
      const finalControl = checkControlStoppedOrPaused() ?? controlInterrupted;
      if (finalControl === 'stopped' || finalControl === 'paused') {
        syncService.applyVerifiedSubSheetSnapshot({
          page,
          guard: activeGuard,
          snapshot: postSnap,
          nowMs: now(),
        });
        collector.recordCacheHit(1);
        const isStopped = finalControl === 'stopped';
        const detailMsg = isStopped
          ? `续跑已手动停止：已确认 ${verifyRes.confirmedRows} 条，剩余 ${verifyRes.plannedRows} 条未提交，待核对/冲突 ${verifyRes.unconfirmedCount + verifyRes.conflictCount}（未写母表）`
          : `续跑已软暂停：已确认 ${verifyRes.confirmedRows} 条，剩余 ${verifyRes.plannedRows} 条（${verifyRes.plannedChunks} 分片）未提交（未写母表）`;
        const tel = withMetrics(
          updateStage(
            updateStage(liveTelemetry, 'write_subsheet', 'warn', detailMsg, {
              confirmedChunks: verifyRes.confirmedChunks,
              confirmedRows: verifyRes.confirmedRows,
              unsubmittedChunks: verifyRes.plannedChunks,
              unsubmittedRows: verifyRes.plannedRows,
              unconfirmedChunks: verifyRes.ledger.subUnconfirmed,
              conflictChunks: verifyRes.conflictCount,
              pauseRequested: !isStopped,
              waitingReason: null,
              waitingSinceMs: null,
              nextRetryAtMs: null,
            }),
            'verify',
            'warn',
            detailMsg,
          ),
        );
        return (
          writeStore.updateBatch(accountScope, batchId, {
            status: isStopped ? 'stopped' : 'paused',
            subsheetStatus:
              verifyRes.plannedChunks > 0 ||
              verifyRes.unconfirmedCount > 0 ||
              verifyRes.conflictCount > 0
                ? 'pending_review'
                : 'confirmed',
            masterStatus: 'pending',
            telemetry: tel,
            newlyAddedPostIds: [
              ...new Set([...freshBatch.newlyAddedPostIds, ...verifyRes.confirmedAddedPostIds]),
            ],
            lastError: isStopped
              ? (stopReason ?? '用户已手动停止续跑，未决意图已保留待核对')
              : null,
            ...(isStopped ? { finishedAtMs: now() } : {}),
            nowMs: now(),
          }) ?? freshBatch
        );
      }

      if (
        hitUnknown ||
        verifyRes.unconfirmedCount > 0 ||
        verifyRes.conflictCount > 0 ||
        verifyRes.plannedChunks > 0
      ) {
        const tel = withMetrics(
          updateStage(
            liveTelemetry,
            'verify',
            'warn',
            stopReason ??
              `续跑后已确认 ${verifyRes.confirmedRows} 条 · 尚未提交 ${verifyRes.plannedRows} 条 · 待核对/冲突 ${verifyRes.unconfirmedCount + verifyRes.conflictCount}`,
            {
              confirmedChunks: verifyRes.confirmedChunks,
              confirmedRows: verifyRes.confirmedRows,
              unsubmittedChunks: verifyRes.plannedChunks,
              unsubmittedRows: verifyRes.plannedRows,
              unconfirmedChunks: verifyRes.ledger.subUnconfirmed,
              conflictChunks: verifyRes.conflictCount,
              conflictCount: freshBatch.telemetry.conflictCount + verifyRes.conflictCount,
              waitingReason: null,
              waitingSinceMs: null,
              nextRetryAtMs: null,
            },
          ),
        );
        return (
          writeStore.updateBatch(accountScope, batchId, {
            status: 'pending_review',
            subsheetStatus: 'pending_review',
            masterStatus: 'pending',
            telemetry: tel,
            newlyAddedPostIds: [
              ...new Set([...freshBatch.newlyAddedPostIds, ...verifyRes.confirmedAddedPostIds]),
            ],
            lastError:
              stopReason ??
              verifyRes.conflicts[0]?.message ??
              '续跑存在冲突、未确认或未提交分片，已停止母表写回',
            nowMs: now(),
          }) ?? freshBatch
        );
      }

      syncService.applyVerifiedSubSheetSnapshot({
        page,
        guard: activeGuard,
        snapshot: postSnap,
        nowMs: now(),
      });
      collector.recordCacheHit(1);
      writeStore.updatePageCrawlMetadata(accountScope, page.id, { lastCrawlSucceededAtMs: now() });

      const ctrlBeforeMaster = checkControlStoppedOrPaused();
      if (ctrlBeforeMaster) {
        const isStopped = ctrlBeforeMaster === 'stopped';
        const tel = withMetrics(
          updateStage(
            liveTelemetry,
            'verify',
            'warn',
            isStopped
              ? '母表写回前收到停止指令，已停止并保留子表确认结果'
              : '母表写回前收到暂停指令，已暂停并保留子表确认结果',
            {
              confirmedChunks: verifyRes.confirmedChunks,
              confirmedRows: verifyRes.confirmedRows,
              unsubmittedChunks: 0,
              unsubmittedRows: 0,
              unconfirmedChunks: 0,
              conflictChunks: 0,
              pauseRequested: !isStopped,
              nextRetryAtMs: null,
            },
          ),
        );
        return (
          writeStore.updateBatch(accountScope, batchId, {
            status: isStopped ? 'stopped' : 'paused',
            subsheetStatus: 'confirmed',
            masterStatus: 'pending',
            telemetry: tel,
            newlyAddedPostIds: [
              ...new Set([...freshBatch.newlyAddedPostIds, ...verifyRes.confirmedAddedPostIds]),
            ],
            ...(isStopped ? { finishedAtMs: now() } : {}),
            nowMs: now(),
          }) ?? freshBatch
        );
      }

      const masterBaseline = meta?.masterBaselineJson
        ? (JSON.parse(meta.masterBaselineJson) as MasterRowBaseline)
        : (
            await captureMasterRowBaseline({
              host: readHost,
              directory,
              page,
              masterSheetGid,
              subSheetGid,
            })
          ).baseline;
      const businessDateYmd = meta?.businessDateYmd ?? todayYmd();
      const masterRes = await executeMasterSheetWriteback({
        rawHost,
        writeStore,
        sandbox,
        metrics,
        collector,
        ...(quota ? { quota } : {}),
        ...(signal ? { signal } : {}),
        onQuotaWait: handleQuotaWait,
        readHost,
        accountScope,
        batchId,
        directory,
        page,
        masterSheetGid,
        masterBaseline,
        confirmedUniquePostCount: postSnap.uniqueExactPostCount,
        businessDateYmd,
        skipExportDateUpdate: Boolean(batch.filterScope.historyBackfillMode),
        assertBindingStillCurrent: () => assertBindingStillCurrent(activeGuard),
        isControlAborted: () => checkControlStoppedOrPaused() !== null,
        now,
      });
      const hasOpenQ = quarantine.some((q) => q.status === 'quarantined');
      const nextMasterStatus =
        masterRes.outcome === 'confirmed'
          ? 'confirmed'
          : masterRes.outcome === 'unknown' || masterRes.outcome === 'conflict'
            ? 'pending_review'
            : 'failed';
      const stoppedAfterMaster = checkControlStoppedOrPaused() === 'stopped';
      const nextStatus = stoppedAfterMaster
        ? 'stopped'
        : masterRes.outcome === 'confirmed'
          ? hasOpenQ
            ? 'partial'
            : 'completed'
          : masterRes.outcome === 'unknown'
            ? 'pending_review'
            : 'partial';
      const tel = withMetrics(
        updateStage(
          liveTelemetry,
          'verify',
          nextStatus === 'completed' ? 'done' : 'warn',
          stoppedAfterMaster
            ? `续跑过程中收到停止指令（已确认 ${verifyRes.confirmedRows} 条，保留停止态）`
            : `续跑全部完成（已确认 ${verifyRes.confirmedRows} 条，去重总数 ${postSnap.uniqueExactPostCount}）`,
          {
            confirmedChunks: verifyRes.confirmedChunks,
            confirmedRows: verifyRes.confirmedRows,
            unsubmittedChunks: 0,
            unsubmittedRows: 0,
            unconfirmedChunks: 0,
            conflictChunks: 0,
            waitingReason: null,
            waitingSinceMs: null,
            nextRetryAtMs: null,
          },
        ),
      );
      return (
        writeStore.updateBatch(accountScope, batchId, {
          status: nextStatus,
          subsheetStatus: 'confirmed',
          masterStatus: nextMasterStatus,
          telemetry: tel,
          newlyAddedPostIds: [
            ...new Set([...freshBatch.newlyAddedPostIds, ...verifyRes.confirmedAddedPostIds]),
          ],
          lastError: masterRes.ok ? null : masterRes.error,
          finishedAtMs: nextStatus === 'completed' || stoppedAfterMaster ? now() : null,
          nowMs: now(),
        }) ?? freshBatch
      );
    });
  } finally {
    sandbox.releaseLocksForOwner(ownerId);
  }
}
