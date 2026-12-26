import {
  isAbortedBeforeSendError,
  type PluginHostSdk,
  type UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import {
  AccountSheetsQuotaScheduler,
  BatchSheetsMetricsCollector,
  SheetsQuotaAbortedError,
  prepareWriteWithQuotaRevalidation,
  runWithManagedSheetsQuotaCall,
  runWithPreAcquiredWritePermit,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import {
  assertLiveAuthorizedAccountMatches,
  createMeteredReadHostForWrite,
} from './library-write-helpers.js';
import { loadStrictSubSheetFullSnapshot } from './library-write-planner.js';
import type { Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS,
  DEFAULT_WRITE_CHUNK_MAX_BYTES,
  type PlannedOversizeCellItem,
} from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';
import { STANDARD_17_COLUMNS } from './types.js';
import {
  buildAutoCreateAppendRowsWithQuarantine,
  classifyMemberSubsheetPlanKind,
  computeProvisionFingerprint,
  computeStagedAutoCreatePlanDigest,
  evaluateMasterPostCountCell,
  normalizeTitleKey,
  parseStagedAutoCreatePlan,
  projectConfirmedSubSheetPostsToLibrary,
  resolveAutoCreateSubSheetTitle,
  verifyFrozenAutoCreatePlan,
  verifyMasterCellSafeForAutoBind,
  verifySubSheetSnapshotAgainstPlannedPosts,
  type MasterAutoBindPrecheckResult,
  type ProvisionMasterCountStatus,
  type ProvisionMasterLinkStatus,
  type StagedAutoCreatePlanPayload,
  type SubSheetCellMismatch,
  type SubSheetUnexpectedRow,
  type SubsheetProvisionRecord,
  type SubsheetProvisionStorePort,
} from './library-auto-create-verify.js';
export {
  previewAutoCreateMemberForQuickImport,
  reconcileAutoCreateMemberReadOnly,
  runAutoCreateMemberInQuickImport,
} from './library-auto-create-quick-import.js';

export {
  classifyMemberSubsheetPlanKind,
  computeProvisionFingerprint,
  computeStagedAutoCreatePlanDigest,
  evaluateMasterPostCountCell,
  parseStagedAutoCreatePlan,
  resolveAutoCreateSubSheetTitle,
  verifyFrozenAutoCreatePlan,
  verifyMasterCellSafeForAutoBind,
  verifySubSheetSnapshotAgainstPlannedPosts,
};
export type {
  MasterAutoBindPrecheckResult,
  ProvisionMasterCountStatus,
  ProvisionMasterLinkStatus,
  StagedAutoCreatePlanPayload,
  SubSheetCellMismatch,
  SubSheetUnexpectedRow,
  SubsheetProvisionRecord,
  SubsheetProvisionStorePort,
};

export interface AutoCreateExecutionResult {
  readonly outcome:
    'completed' | 'zero_new_skipped' | 'pending_review' | 'conflict' | 'stopped' | 'failed';
  readonly provision: SubsheetProvisionRecord | null;
  readonly createdSpreadsheetId: string | null;
  readonly createdSpreadsheetUrl: string | null;
  readonly createdSheetGid: number | null;
  readonly boundBindingGeneration: number | null;
  readonly createdFilesCount: number;
  readonly confirmedPostIds: readonly string[];
  readonly realSubSheetRowCount: number | null;
  readonly masterLinkStatus: ProvisionMasterLinkStatus;
  readonly masterCountStatus: ProvisionMasterCountStatus;
  readonly cellMismatches?: readonly SubSheetCellMismatch[];
  readonly unexpectedRows?: readonly SubSheetUnexpectedRow[];
  readonly oversizeCells?: readonly PlannedOversizeCellItem[];
  readonly error: string | null;
}

function splitRowsIntoBoundedChunks(rows: readonly string[][]): string[][][] {
  const chunks: string[][][] = [];
  let current: string[][] = [];
  let currentBytes = 0;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
    if (
      current.length > 0 &&
      (current.length >= DEFAULT_WRITE_CHUNK_MAX_APPEND_ROWS ||
        currentBytes + rowBytes > DEFAULT_WRITE_CHUNK_MAX_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push([...row]);
    currentBytes += rowBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Executes step-ledgered auto-create -> chunked RAW append + full-field readback ->
 * master cell link & count bind + readback -> immediate local SQLite projection:
 * - Zero files created when `newPosts.length === 0` (`zero_new_skipped`).
 * - Acquires atomic page + master-row + filename locks (dual-window safe).
 * - Reuses `createdSpreadsheetId` on retry/restart when creation succeeded but bind failed.
 * - Full-field + formula + unexpected-row readback catches manual edits to text/author/extra rows
 *   BEFORE binding master; never overwrites manual master count edits (e.g. `777`); never binds
 *   wrong tab gid (`gid=999` vs `gid=0`); tracks master link and count status independently.
 */
export async function executeAutoCreateSubSheetForPage(params: {
  readonly rawHost: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly provisionStore: SubsheetProvisionStorePort;
  readonly writeStore?: PostLibraryWriteStore;
  readonly writeBatchId?: string | null;
  readonly sandbox: Stage2ASandboxGuard;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly quota?: AccountSheetsQuotaScheduler;
  readonly accountScope: string;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly jobId: string;
  readonly memberId: string;
  readonly page: LibraryPageRecord;
  readonly plannedTitle: string;
  readonly planKind: 'create_new' | 'same_name_disambiguated';
  readonly newPosts: readonly UnifiedPostRecord[];
  readonly expectedMasterCountBaseline?: string | null;
  readonly planDigest?: string | null;
  readonly signal?: AbortSignal | null;
  readonly isControlAborted?: () => boolean;
  readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
  readonly nowMs?: () => number;
}): Promise<AutoCreateExecutionResult> {
  const {
    rawHost,
    libraryStore,
    provisionStore,
    writeStore,
    writeBatchId,
    sandbox,
    metrics,
    quota,
    accountScope,
    directory,
    masterSheetGid,
    jobId,
    memberId,
    page,
    plannedTitle,
    planKind,
    newPosts,
    expectedMasterCountBaseline,
    planDigest,
    signal,
    isControlAborted,
    onQuotaWait,
  } = params;
  const now = () => (params.nowMs ? params.nowMs() : Date.now());

  const makeResult = (
    patch: Partial<AutoCreateExecutionResult> & Pick<AutoCreateExecutionResult, 'outcome'>,
  ): AutoCreateExecutionResult => ({
    provision: null,
    createdSpreadsheetId: null,
    createdSpreadsheetUrl: null,
    createdSheetGid: null,
    boundBindingGeneration: null,
    createdFilesCount: 0,
    confirmedPostIds: [],
    realSubSheetRowCount: null,
    masterLinkStatus: 'pending',
    masterCountStatus: 'pending',
    error: null,
    ...patch,
  });

  if (newPosts.length === 0) {
    return makeResult({ outcome: 'zero_new_skipped' });
  }

  const autoAuth = sandbox.isAutoCreateSubSheetAllowed({
    accountScope,
    masterSpreadsheetId: directory.spreadsheetId,
    masterSheetGid,
  });
  if (!autoAuth.allowed) {
    return makeResult({
      outcome: 'failed',
      error: autoAuth.reason ?? 'SANDBOX_AUTO_CREATE_FORBIDDEN: 未允许自动建表',
    });
  }

  const lockOwnerId = `autocreate:${jobId}:${memberId}`;
  const lockKeys = [
    `page:${accountScope}:${directory.id}:${page.id}`,
    `master_row:${accountScope}:${directory.spreadsheetId}:${masterSheetGid}:${page.sheetRowNumber}`,
    `autocreate_title:${accountScope}:${autoAuth.folderId ?? 'root'}:${normalizeTitleKey(plannedTitle)}`,
  ];
  const lockRes = sandbox.tryAcquireLocks(lockKeys, lockOwnerId, jobId);
  if (!lockRes.ok) {
    return makeResult({
      outcome: 'conflict',
      error: `CONCURRENT_WRITE_LOCKED: 目标专页/母表行正被另一任务（${lockRes.holderBatchId}）操作，已阻止重复建表或错绑`,
    });
  }

  const collector = new BatchSheetsMetricsCollector({
    accountScope,
    batchId: `${jobId}:${memberId}`,
    phase: 'execution',
    initialStage: 'check_sheet',
  });
  const readHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    ...(quota ? { quota } : {}),
    priority: 'high',
    ...(signal !== undefined ? { signal } : {}),
    ...(onQuotaWait ? { onQuotaWait } : {}),
  });
  const verifyReadHost = createMeteredReadHostForWrite(rawHost, metrics, {
    accountScope,
    collector,
    ...(quota ? { quota } : {}),
    priority: 'high',
    signal: null,
    ...(onQuotaWait ? { onQuotaWait } : {}),
  });

  let createdFilesCount = 0;
  try {
    return await collector.run(async () => {
      if (isControlAborted?.() || signal?.aborted) {
        return makeResult({
          outcome: 'stopped',
          error: '收到停止/暂停指令，尚未建表或写入',
        });
      }

      await assertLiveAuthorizedAccountMatches(rawHost, accountScope);

      let provision =
        provisionStore.getProvisionForMember(accountScope, jobId, memberId) ??
        provisionStore.findReusableProvisionForPage(accountScope, directory.id, page.id);

      if (provision?.status === 'create_unknown') {
        return makeResult({
          outcome: 'pending_review',
          provision,
          createdSpreadsheetId: provision.createdSpreadsheetId,
          createdSpreadsheetUrl: provision.createdSpreadsheetUrl,
          createdSheetGid: provision.createdSheetGid,
          masterLinkStatus: provision.masterLinkStatus,
          masterCountStatus: provision.masterCountStatus,
          error:
            provision.lastError ??
            '上次建表请求失去响应，无法按同名文件推断是否成功，禁止自动重建，请先核对云端文件',
        });
      }

      // Step 1: Pre-create / pre-bind master cell verification
      const precheck = await verifyMasterCellSafeForAutoBind({
        readHost,
        directory,
        masterSheetGid,
        page,
        expectedCreatedSpreadsheetId: provision?.createdSpreadsheetId ?? null,
        expectedCreatedSheetGid: provision?.createdSheetGid ?? null,
      });

      if (!precheck.ok) {
        if (provision) {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'conflict',
              masterLinkStatus:
                precheck.reasonCode === 'MASTER_SUBSHEET_GID_MISMATCH'
                  ? 'conflict'
                  : provision.masterLinkStatus,
              lastError: precheck.reason,
              nowMs: now(),
            }) ?? provision;
        }
        return makeResult({
          outcome: 'conflict',
          provision,
          createdSpreadsheetId: provision?.createdSpreadsheetId ?? null,
          createdSpreadsheetUrl: provision?.createdSpreadsheetUrl ?? null,
          createdSheetGid: provision?.createdSheetGid ?? null,
          masterLinkStatus: provision?.masterLinkStatus ?? 'conflict',
          masterCountStatus: provision?.masterCountStatus ?? 'pending',
          error: precheck.reason ?? '母表目标单元格安全核对未通过',
        });
      }

      if (!provision) {
        provision = provisionStore.upsertProvision({
          accountScope,
          directoryId: directory.id,
          jobId,
          memberId,
          pageId: page.id,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid,
          masterRowNumber: page.sheetRowNumber,
          masterSubColIndex: precheck.subColIndex,
          pageUrlSnapshot: page.pageUrl,
          plannedTitle,
          planKind,
          folderId: autoAuth.folderId,
          templateId: autoAuth.templateId,
          status: 'planned',
          planDigest: planDigest ?? null,
          nowMs: now(),
        });
      }

      // Step 2: Create spreadsheet ONLY if no known `createdSpreadsheetId` exists
      let subSpreadsheetId = provision.createdSpreadsheetId;
      let subSpreadsheetUrl = provision.createdSpreadsheetUrl;
      let subSheetGid = provision.createdSheetGid ?? 0;
      let subSheetTitle = provision.createdSheetTitle || '贴文库';

      if (!subSpreadsheetId) {
        const createSpreadsheetFn = rawHost.googleSheets.createSpreadsheet;
        if (!createSpreadsheetFn) {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'failed',
              lastError: 'CREATE_SPREADSHEET_UNAVAILABLE: 当前宿主未提供正式建表接口',
              nowMs: now(),
            }) ?? provision;
          return makeResult({
            outcome: 'failed',
            provision,
            error: provision.lastError,
          });
        }

        const createPrep = await prepareWriteWithQuotaRevalidation({
          accountScope,
          ...(quota ? { quota } : {}),
          collector,
          ...(signal !== undefined ? { signal } : {}),
          ...(onQuotaWait ? { onQuotaWait } : {}),
          isControlAborted: () => Boolean(isControlAborted?.() || signal?.aborted),
          beforeEachVerify: async () => {
            await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
            const liveAuth = sandbox.isAutoCreateSubSheetAllowed({
              accountScope,
              masterSpreadsheetId: directory.spreadsheetId,
              masterSheetGid,
            });
            if (!liveAuth.allowed) {
              throw Error(liveAuth.reason ?? 'SANDBOX_AUTO_CREATE_FORBIDDEN');
            }
          },
          runVerify: async ({ waitedForWritePermit, attempt }) => {
            if (!waitedForWritePermit && attempt === 0) return precheck;
            return verifyMasterCellSafeForAutoBind({
              readHost,
              directory,
              masterSheetGid,
              page,
            });
          },
          shouldStopVerify: (r) => !r.ok,
        });

        if (createPrep.aborted || isControlAborted?.() || signal?.aborted) {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'stopped',
              lastError: '收到停止/暂停指令，建表前已中止（0 新建文件）',
              nowMs: now(),
            }) ?? provision;
          return makeResult({ outcome: 'stopped', provision, error: provision.lastError });
        }
        if (!createPrep.result.ok) {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'conflict',
              lastError: createPrep.result.reason,
              nowMs: now(),
            }) ?? provision;
          return makeResult({
            outcome: 'conflict',
            provision,
            error: createPrep.result.reason,
          });
        }

        provision =
          provisionStore.updateProvision(provision.id, {
            status: 'creating',
            lastError: null,
            nowMs: now(),
          }) ?? provision;

        try {
          const created = await runWithPreAcquiredWritePermit(createPrep.writePermit, () =>
            runWithManagedSheetsQuotaCall({
              accountScope,
              kind: 'write',
              priority: 'high',
              ...(quota ? { quota } : {}),
              collector,
              ...(signal !== undefined ? { signal } : {}),
              ...(onQuotaWait ? { onQuotaWait } : {}),
              fn: () =>
                metrics.track('drive', `createSpreadsheet:${plannedTitle}`, () =>
                  createSpreadsheetFn({
                    title: plannedTitle,
                    ...(autoAuth.templateId ? { templateSpreadsheetId: autoAuth.templateId } : {}),
                    ...(autoAuth.folderId ? { folderId: autoAuth.folderId } : {}),
                    ...(!autoAuth.templateId
                      ? {
                          firstSheetName: '贴文库',
                          headers: STANDARD_17_COLUMNS.map((c) => c.header),
                        }
                      : {}),
                  }),
                ),
            }),
          );
          createdFilesCount = 1;
          subSpreadsheetId = created.spreadsheetId;
          subSheetGid = created.firstSheetId;
          subSheetTitle = created.firstSheetName || '贴文库';
          const baseUrl =
            created.spreadsheetUrl ||
            `https://docs.google.com/spreadsheets/d/${created.spreadsheetId}/edit`;
          subSpreadsheetUrl = baseUrl.includes('gid=')
            ? baseUrl
            : `${baseUrl.replace(/#.*$/, '')}#gid=${subSheetGid}`;

          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'created_unbound',
              createdSpreadsheetId: subSpreadsheetId,
              createdSpreadsheetUrl: subSpreadsheetUrl,
              createdSheetGid: subSheetGid,
              createdSheetTitle: subSheetTitle,
              lastError: null,
              nowMs: now(),
            }) ?? provision;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (err instanceof SheetsQuotaAbortedError || isAbortedBeforeSendError(err)) {
            provision =
              provisionStore.updateProvision(provision.id, {
                status: 'stopped',
                lastError: `建表发送前已中止：${msg}`,
                nowMs: now(),
              }) ?? provision;
            return makeResult({ outcome: 'stopped', provision, error: provision.lastError });
          }
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'create_unknown',
              lastError: `建表请求失去响应（${msg}），禁止按同名推断或自动重建，亦不自动删文件，请人工核对`,
              nowMs: now(),
            }) ?? provision;
          return makeResult({ outcome: 'pending_review', provision, error: provision.lastError });
        }
      }

      if (!subSpreadsheetId || !subSpreadsheetUrl) {
        return makeResult({
          outcome: 'failed',
          provision,
          createdFilesCount,
          error: 'AUTO_CREATE_MISSING_SPREADSHEET_ID',
        });
      }

      // Register newly created file in sandbox allowlist using actual `subSheetGid`
      sandbox.registerAutoCreatedSubSheet({
        spreadsheetId: subSpreadsheetId,
        sheetGid: subSheetGid,
        label: plannedTitle,
      });

      // Step 3: Full-field pre-append readback -> chunked RAW append -> full-field post-append readback
      const subSnapBefore = await loadStrictSubSheetFullSnapshot({
        host: verifyReadHost,
        spreadsheetId: subSpreadsheetId,
        sheetGid: subSheetGid,
        platform: page.platform,
      });

      const beforeCheck = verifySubSheetSnapshotAgainstPlannedPosts({
        snapshot: subSnapBefore,
        platform: page.platform,
        plannedPosts: newPosts,
        requireAllPresent: false,
      });

      // Any manual edit (text/author/formula), duplicate ID, or unexpected external row MUST block master bind!
      if (!beforeCheck.ok) {
        provision =
          provisionStore.updateProvision(provision.id, {
            status: 'conflict',
            expectedTotalRowCount: beforeCheck.actualSubSheetRowCount,
            lastError: beforeCheck.errorSummary,
            nowMs: now(),
          }) ?? provision;
        return makeResult({
          outcome: 'conflict',
          provision,
          createdSpreadsheetId: subSpreadsheetId,
          createdSpreadsheetUrl: subSpreadsheetUrl,
          createdSheetGid: subSheetGid,
          createdFilesCount,
          confirmedPostIds: beforeCheck.matchedPostIds,
          realSubSheetRowCount: beforeCheck.actualSubSheetRowCount,
          cellMismatches: beforeCheck.cellMismatches,
          unexpectedRows: beforeCheck.unexpectedRows,
          error: beforeCheck.errorSummary,
        });
      }

      let verifiedSubSnap = subSnapBefore;
      let verifiedCheck = beforeCheck;
      const recordedOversizeCells: PlannedOversizeCellItem[] = [];

      if (beforeCheck.missingPosts.length > 0) {
        const subSigForQuarantine = `${subSpreadsheetId}:gid=${subSheetGid}`;
        const built = buildAutoCreateAppendRowsWithQuarantine({
          snapshot: subSnapBefore,
          posts: beforeCheck.missingPosts,
          accountScope,
          pageId: page.id,
          subBindingSignature: subSigForQuarantine,
        });
        recordedOversizeCells.push(...built.oversizeCells);
        if (writeStore && writeBatchId && built.oversizeCells.length > 0) {
          for (const oc of built.oversizeCells) {
            writeStore.insertQuarantineAndVerify({
              batchId: writeBatchId,
              accountScope,
              directoryId: directory.id,
              pageId: page.id,
              pageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
              subSpreadsheetId,
              subSheetGid,
              subSheetTitle: subSnapBefore.sheetTitle,
              sheetRowNumber: oc.sheetRowNumber,
              postId: oc.postId,
              sourceRecordId: oc.sourceRecordId,
              columnKey: oc.columnKey,
              columnHeader: oc.columnHeader,
              colIndex: oc.colIndex,
              operationKind: oc.operationKind,
              fullValue: oc.fullValue,
              baselineFormatted: oc.baselineFormatted,
              baselineFormula: oc.baselineFormula,
              headerSignature: subSnapBefore.headerSignature,
              bindingGeneration: page.bindingGeneration,
              nowMs: now(),
            });
          }
        }

        const rowChunks = splitRowsIntoBoundedChunks(built.rows);
        let nextAnchorRow = Math.max(
          subSnapBefore.dataStartRow,
          subSnapBefore.lastPopulatedRow + 1,
        );

        const guardedSub = sandbox.createGuardedSheetsFacade({
          rawSheets: rawHost.googleSheets,
          accountScope,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid,
          expectedTargetKind: 'subsheet',
          expectedSpreadsheetId: subSpreadsheetId,
          expectedSheetGid: subSheetGid,
          expectedSheetTitle: subSnapBefore.sheetTitle,
          metrics,
          collector,
          ...(quota ? { quota } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(onQuotaWait ? { onQuotaWait } : {}),
          verifyBeforeWrite: () => assertLiveAuthorizedAccountMatches(rawHost, accountScope),
        });

        for (let ci = 0; ci < rowChunks.length; ci += 1) {
          const chunkRows = rowChunks[ci];
          if (!chunkRows || chunkRows.length === 0) continue;

          const chunkPrep = await prepareWriteWithQuotaRevalidation({
            accountScope,
            ...(quota ? { quota } : {}),
            collector,
            ...(signal !== undefined ? { signal } : {}),
            ...(onQuotaWait ? { onQuotaWait } : {}),
            isControlAborted: () => Boolean(isControlAborted?.() || signal?.aborted),
            beforeEachVerify: async () => {
              await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
            },
            runVerify: async ({ waitedForWritePermit, attempt }) => {
              if (!waitedForWritePermit && attempt === 0 && ci === 0) {
                return { ok: true as const, anchorRow: nextAnchorRow };
              }
              const liveSnap = await loadStrictSubSheetFullSnapshot({
                host: readHost,
                spreadsheetId: subSpreadsheetId,
                sheetGid: subSheetGid,
                platform: page.platform,
              });
              return {
                ok: true as const,
                anchorRow: Math.max(liveSnap.dataStartRow, liveSnap.lastPopulatedRow + 1),
              };
            },
            shouldStopVerify: (r) => !r.ok,
          });

          if (chunkPrep.aborted || isControlAborted?.() || signal?.aborted) {
            return makeResult({
              outcome: 'stopped',
              provision,
              createdSpreadsheetId: subSpreadsheetId,
              createdSpreadsheetUrl: subSpreadsheetUrl,
              createdSheetGid: subSheetGid,
              createdFilesCount,
              confirmedPostIds: beforeCheck.matchedPostIds,
              oversizeCells: recordedOversizeCells,
              error: '已建表但收到停止指令，保留新建文件链接待续跑（不重复建表）',
            });
          }

          try {
            await runWithPreAcquiredWritePermit(chunkPrep.writePermit, () =>
              guardedSub.appendRows(subSpreadsheetId, subSnapBefore.sheetTitle, chunkRows, {
                valueInputOption: 'RAW',
                startRow: chunkPrep.result.anchorRow,
                singleAttempt: true,
              }),
            );
            nextAnchorRow = chunkPrep.result.anchorRow + chunkRows.length;
          } catch (appendErr) {
            const msg = appendErr instanceof Error ? appendErr.message : String(appendErr);
            if (
              appendErr instanceof SheetsQuotaAbortedError ||
              isAbortedBeforeSendError(appendErr)
            ) {
              return makeResult({
                outcome: 'stopped',
                provision,
                createdSpreadsheetId: subSpreadsheetId,
                createdSpreadsheetUrl: subSpreadsheetUrl,
                createdSheetGid: subSheetGid,
                createdFilesCount,
                confirmedPostIds: beforeCheck.matchedPostIds,
                oversizeCells: recordedOversizeCells,
                error: `写入新子表前已中止（保留已建文件，续跑不重复建表）：${msg}`,
              });
            }
            provision =
              provisionStore.updateProvision(provision.id, {
                status: 'created_unbound',
                lastError: `新子表写入响应异常，续跑将先回读核对且不重复建表：${msg}`,
                nowMs: now(),
              }) ?? provision;
            return makeResult({
              outcome: 'pending_review',
              provision,
              createdSpreadsheetId: subSpreadsheetId,
              createdSpreadsheetUrl: subSpreadsheetUrl,
              createdSheetGid: subSheetGid,
              createdFilesCount,
              confirmedPostIds: beforeCheck.matchedPostIds,
              oversizeCells: recordedOversizeCells,
              error: provision.lastError,
            });
          }
        }

        const subSnapAfter = await loadStrictSubSheetFullSnapshot({
          host: verifyReadHost,
          spreadsheetId: subSpreadsheetId,
          sheetGid: subSheetGid,
          platform: page.platform,
        });
        const afterCheck = verifySubSheetSnapshotAgainstPlannedPosts({
          snapshot: subSnapAfter,
          platform: page.platform,
          plannedPosts: newPosts,
          requireAllPresent: true,
        });
        if (!afterCheck.ok) {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'conflict',
              expectedTotalRowCount: afterCheck.actualSubSheetRowCount,
              lastError: afterCheck.errorSummary,
              nowMs: now(),
            }) ?? provision;
          return makeResult({
            outcome: 'conflict',
            provision,
            createdSpreadsheetId: subSpreadsheetId,
            createdSpreadsheetUrl: subSpreadsheetUrl,
            createdSheetGid: subSheetGid,
            createdFilesCount,
            confirmedPostIds: afterCheck.matchedPostIds,
            realSubSheetRowCount: afterCheck.actualSubSheetRowCount,
            cellMismatches: afterCheck.cellMismatches,
            unexpectedRows: afterCheck.unexpectedRows,
            oversizeCells: recordedOversizeCells,
            error: afterCheck.errorSummary,
          });
        }
        verifiedSubSnap = subSnapAfter;
        verifiedCheck = afterCheck;
      }

      const confirmedPostIds = verifiedCheck.matchedPostIds;
      const realTotalRowCount = verifiedCheck.actualSubSheetRowCount;

      provision =
        provisionStore.updateProvision(provision.id, {
          status: 'appended_unbound',
          expectedTotalRowCount: realTotalRowCount,
          lastError: null,
          nowMs: now(),
        }) ?? provision;

      // Step 4: Re-verify master row, exact gid link, AND postCount cell right before binding!
      const bindPrep = await prepareWriteWithQuotaRevalidation({
        accountScope,
        ...(quota ? { quota } : {}),
        collector,
        ...(signal !== undefined ? { signal } : {}),
        ...(onQuotaWait ? { onQuotaWait } : {}),
        isControlAborted: () => Boolean(isControlAborted?.() || signal?.aborted),
        beforeEachVerify: async () => {
          await assertLiveAuthorizedAccountMatches(rawHost, accountScope);
        },
        runVerify: () =>
          verifyMasterCellSafeForAutoBind({
            readHost,
            directory,
            masterSheetGid,
            page,
            expectedCreatedSpreadsheetId: subSpreadsheetId,
            expectedCreatedSheetGid: subSheetGid,
          }),
        shouldStopVerify: (r) => !r.ok,
      });

      if (bindPrep.aborted) {
        return makeResult({
          outcome: 'stopped',
          provision,
          createdSpreadsheetId: subSpreadsheetId,
          createdSpreadsheetUrl: subSpreadsheetUrl,
          createdSheetGid: subSheetGid,
          createdFilesCount,
          confirmedPostIds,
          realSubSheetRowCount: realTotalRowCount,
          oversizeCells: recordedOversizeCells,
          error: '新子表已落表，回填母表前收到停止指令，已保留新表链接待续跑（不重复建表）',
        });
      }

      const bindVerify = bindPrep.result;
      if (!bindVerify.ok) {
        provision =
          provisionStore.updateProvision(provision.id, {
            status: 'conflict',
            masterLinkStatus:
              bindVerify.reasonCode === 'MASTER_SUBSHEET_GID_MISMATCH'
                ? 'conflict'
                : provision.masterLinkStatus,
            lastError: bindVerify.reason,
            nowMs: now(),
          }) ?? provision;
        return makeResult({
          outcome: 'conflict',
          provision,
          createdSpreadsheetId: subSpreadsheetId,
          createdSpreadsheetUrl: subSpreadsheetUrl,
          createdSheetGid: subSheetGid,
          createdFilesCount,
          confirmedPostIds,
          realSubSheetRowCount: realTotalRowCount,
          masterLinkStatus: provision.masterLinkStatus,
          masterCountStatus: provision.masterCountStatus,
          oversizeCells: recordedOversizeCells,
          error: bindVerify.reason,
        });
      }

      const linkAlreadyBound = bindVerify.reasonCode === 'MASTER_ALREADY_BOUND_SAME_TARGET';
      const countEval = evaluateMasterPostCountCell({
        postCountColIndex: bindVerify.postCountColIndex,
        countCellA1: bindVerify.countCellA1,
        liveCountFormatted: bindVerify.liveCountFormatted,
        liveCountFormula: bindVerify.liveCountFormula,
        expectedRealCount: realTotalRowCount,
        baselineCountFormatted: expectedMasterCountBaseline ?? page.masterPostCountRaw ?? '',
      });

      // NEVER overwrite manually modified master count (e.g. '777')!
      if (countEval.status === 'manual_conflict') {
        provision =
          provisionStore.updateProvision(provision.id, {
            status: 'conflict',
            masterLinkStatus: linkAlreadyBound ? 'confirmed' : 'pending',
            masterCountStatus: 'conflict',
            expectedTotalRowCount: realTotalRowCount,
            lastError: countEval.reason,
            nowMs: now(),
          }) ?? provision;
        return makeResult({
          outcome: 'conflict',
          provision,
          createdSpreadsheetId: subSpreadsheetId,
          createdSpreadsheetUrl: subSpreadsheetUrl,
          createdSheetGid: subSheetGid,
          createdFilesCount,
          confirmedPostIds,
          realSubSheetRowCount: realTotalRowCount,
          masterLinkStatus: provision.masterLinkStatus,
          masterCountStatus: 'conflict',
          oversizeCells: recordedOversizeCells,
          error: countEval.reason,
        });
      }

      const masterUpdates: Array<{ rowNumber: number; colIndex: number; value: string }> = [];
      if (!linkAlreadyBound) {
        masterUpdates.push({
          rowNumber: page.sheetRowNumber,
          colIndex: bindVerify.subColIndex,
          value: subSpreadsheetUrl,
        });
      }
      if (countEval.status === 'safe_to_write') {
        masterUpdates.push({
          rowNumber: page.sheetRowNumber,
          colIndex: bindVerify.postCountColIndex,
          value: String(realTotalRowCount),
        });
      }

      let finalMasterCountStatus: ProvisionMasterCountStatus =
        countEval.status === 'skip_no_column'
          ? 'skipped_no_column'
          : countEval.status === 'formula_protected'
            ? 'formula_skipped'
            : countEval.status === 'already_matches'
              ? 'confirmed'
              : 'pending';

      if (masterUpdates.length > 0) {
        if (isControlAborted?.() || signal?.aborted) {
          return makeResult({
            outcome: 'stopped',
            provision,
            createdSpreadsheetId: subSpreadsheetId,
            createdSpreadsheetUrl: subSpreadsheetUrl,
            createdSheetGid: subSheetGid,
            createdFilesCount,
            confirmedPostIds,
            realSubSheetRowCount: realTotalRowCount,
            masterLinkStatus: linkAlreadyBound ? 'confirmed' : 'pending',
            masterCountStatus: finalMasterCountStatus,
            oversizeCells: recordedOversizeCells,
            error: '回填母表前收到停止指令，保留新建文件链接待续跑（不重复建表）',
          });
        }

        const guardedMaster = sandbox.createGuardedSheetsFacade({
          rawSheets: rawHost.googleSheets,
          accountScope,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid,
          expectedTargetKind: 'master',
          expectedSpreadsheetId: directory.spreadsheetId,
          expectedSheetGid: masterSheetGid,
          expectedSheetTitle: bindVerify.masterSheetTitle,
          metrics,
          collector,
          ...(quota ? { quota } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(onQuotaWait ? { onQuotaWait } : {}),
          verifyBeforeWrite: () => assertLiveAuthorizedAccountMatches(rawHost, accountScope),
        });

        provision =
          provisionStore.updateProvision(provision.id, {
            status: 'binding_unknown',
            masterLinkStatus: linkAlreadyBound ? 'confirmed' : 'pending',
            masterCountStatus: finalMasterCountStatus,
            bindAttemptCount: provision.bindAttemptCount + 1,
            nowMs: now(),
          }) ?? provision;

        try {
          await runWithPreAcquiredWritePermit(bindPrep.writePermit, () =>
            guardedMaster.batchUpdateCells(
              directory.spreadsheetId,
              bindVerify.masterSheetTitle,
              masterUpdates,
              { valueInputOption: 'RAW', singleAttempt: true },
            ),
          );
        } catch (bindErr) {
          const msg = bindErr instanceof Error ? bindErr.message : String(bindErr);
          if (bindErr instanceof SheetsQuotaAbortedError || isAbortedBeforeSendError(bindErr)) {
            provision =
              provisionStore.updateProvision(provision.id, {
                status: 'appended_unbound',
                lastError: `回填母表发送前已中止（保留已建文件，续跑仅重绑不重建）：${msg}`,
                nowMs: now(),
              }) ?? provision;
            return makeResult({
              outcome: 'stopped',
              provision,
              createdSpreadsheetId: subSpreadsheetId,
              createdSpreadsheetUrl: subSpreadsheetUrl,
              createdSheetGid: subSheetGid,
              createdFilesCount,
              confirmedPostIds,
              realSubSheetRowCount: realTotalRowCount,
              masterLinkStatus: provision.masterLinkStatus,
              masterCountStatus: provision.masterCountStatus,
              oversizeCells: recordedOversizeCells,
              error: provision.lastError,
            });
          }
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'binding_unknown',
              lastError: `母表回填响应异常（已保留新表链接，重试前先只读核对，不重复建表）：${msg}`,
              nowMs: now(),
            }) ?? provision;
          return makeResult({
            outcome: 'pending_review',
            provision,
            createdSpreadsheetId: subSpreadsheetId,
            createdSpreadsheetUrl: subSpreadsheetUrl,
            createdSheetGid: subSheetGid,
            createdFilesCount,
            confirmedPostIds,
            realSubSheetRowCount: realTotalRowCount,
            masterLinkStatus: provision.masterLinkStatus,
            masterCountStatus: provision.masterCountStatus,
            oversizeCells: recordedOversizeCells,
            error: provision.lastError,
          });
        }

        // Immediate full readback verify of BOTH exact gid link AND postCount cell!
        const readback = await verifyMasterCellSafeForAutoBind({
          readHost: verifyReadHost,
          directory,
          masterSheetGid,
          page,
          expectedCreatedSpreadsheetId: subSpreadsheetId,
          expectedCreatedSheetGid: subSheetGid,
        });
        if (!readback.ok || readback.reasonCode !== 'MASTER_ALREADY_BOUND_SAME_TARGET') {
          provision =
            provisionStore.updateProvision(provision.id, {
              status: 'conflict',
              masterLinkStatus: 'conflict',
              lastError:
                readback.reason ??
                '母表回填后回读链接或页签 gid 不一致，已标记待核对（保留新表链接不重建）',
              nowMs: now(),
            }) ?? provision;
          return makeResult({
            outcome: 'conflict',
            provision,
            createdSpreadsheetId: subSpreadsheetId,
            createdSpreadsheetUrl: subSpreadsheetUrl,
            createdSheetGid: subSheetGid,
            createdFilesCount,
            confirmedPostIds,
            realSubSheetRowCount: realTotalRowCount,
            masterLinkStatus: 'conflict',
            masterCountStatus: finalMasterCountStatus,
            oversizeCells: recordedOversizeCells,
            error: provision.lastError,
          });
        }

        if (countEval.status === 'safe_to_write') {
          const readCount = readback.liveCountFormatted.trim();
          if (readCount !== String(realTotalRowCount)) {
            provision =
              provisionStore.updateProvision(provision.id, {
                status: 'binding_unknown',
                masterLinkStatus: 'confirmed',
                masterCountStatus: 'pending',
                expectedTotalRowCount: realTotalRowCount,
                lastError: `母表子表链接已回读确认，但库存计数格 ${bindVerify.countCellA1 ?? ''} 未落表（预期 ${realTotalRowCount}，实读「${readCount || '空'}」），请核对后仅补写缺失统计`,
                nowMs: now(),
              }) ?? provision;
            return makeResult({
              outcome: 'pending_review',
              provision,
              createdSpreadsheetId: subSpreadsheetId,
              createdSpreadsheetUrl: subSpreadsheetUrl,
              createdSheetGid: subSheetGid,
              createdFilesCount,
              confirmedPostIds,
              realSubSheetRowCount: realTotalRowCount,
              masterLinkStatus: 'confirmed',
              masterCountStatus: 'pending',
              oversizeCells: recordedOversizeCells,
              error: provision.lastError,
            });
          }
          finalMasterCountStatus = 'confirmed';
        }
      }

      // Step 5: Confirm provision, bind page in SQLite, AND immediately project confirmed rows to `library_posts`!
      const confirmedAtMs = now();
      provision =
        provisionStore.updateProvision(provision.id, {
          status: 'bound_confirmed',
          masterLinkStatus: 'confirmed',
          masterCountStatus: finalMasterCountStatus,
          expectedTotalRowCount: realTotalRowCount,
          lastError: null,
          nowMs: confirmedAtMs,
        }) ?? provision;

      const subSig = `${subSpreadsheetId}:gid=${subSheetGid}`;
      const boundPage = libraryStore.bindPageSubSheetConfirmed({
        accountScope,
        pageId: page.id,
        subSheetUrl: subSpreadsheetUrl,
        subSheetSpreadsheetId: subSpreadsheetId,
        subSheetGid,
        subSheetTitle,
        subBindingSignature: subSig,
        masterPostCount: realTotalRowCount,
        syncedAtMs: confirmedAtMs,
      });

      const finalBoundPage = boundPage
        ? projectConfirmedSubSheetPostsToLibrary({
            libraryStore,
            boundPage,
            snapshot: verifiedSubSnap,
            syncedAtMs: confirmedAtMs,
          })
        : null;

      return makeResult({
        outcome: 'completed',
        provision,
        createdSpreadsheetId: subSpreadsheetId,
        createdSpreadsheetUrl: subSpreadsheetUrl,
        createdSheetGid: subSheetGid,
        boundBindingGeneration: finalBoundPage?.bindingGeneration ?? null,
        createdFilesCount,
        confirmedPostIds,
        realSubSheetRowCount: realTotalRowCount,
        masterLinkStatus: 'confirmed',
        masterCountStatus: finalMasterCountStatus,
        oversizeCells: recordedOversizeCells,
      });
    });
  } finally {
    sandbox.releaseLocksForOwner(lockOwnerId);
  }
}
