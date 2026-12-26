import { ProductError } from '../../domain/workspace.js';
import {
  formatReadableErrorReason,
  isUncertainAutomationError,
} from '../../shared/automation-errors.js';
import { bluestacksDisplayTitle, resolveDisplayBsNumericId } from '../../shared/bluestacks.js';
import { profileDisplayName } from '../../shared/contracts.js';
import {
  extractPendingPostIdFromUrl,
  isPendingApprovalFacebookPostUrl,
} from '../../shared/google-sheets-metrics.js';
import {
  extractFacebookPostIdFromUrl,
  extractFacebookTargetId,
  extractImageUrlFromCell,
  generatePostCode,
  generateResourceCode,
  isDirectFacebookPostUrl,
  ManualDispatchScheduleInput,
  PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
  parseAiLabelCell,
  parseBooleanCell,
  parseScheduleDateTimeMs,
  resolveScheduleColumns,
  toSheetsImageFormula,
  type GoogleSheetsActiveStep,
  type SheetGridRow,
} from '../../shared/google-sheets.js';
import type { BumperTarget } from '../../shared/group-bumper.js';
import {
  formatPosterCaptionPreview,
  type PosterLog,
  type PosterMaterial,
} from '../../shared/group-poster.js';
import { errMsg, ignoreError, sortTargetsOnlineFirst } from '../module-worker-pool.js';
import { createTestWorkboard } from '../workboard.js';
import {
  closeOfflineBrowserIfNeeded,
  ensureBrowserProfileOnline,
  isCarrierExecutionCancelled,
  logSheetEvent,
  reportCarrierJobStatus,
  runWithCarrierPermit,
  runWithLinkedBluestacksAbort,
  withSheetLinkPollRun,
} from './gs-carrier-helper.js';
import {
  recordLinkPollFailure,
  releaseProfile,
  runSerializedRecordWrite,
  setQueuedJobsForLink,
  tryClaimProfile,
  updateActiveProfileTelemetry,
  type GoogleSheetsContext,
} from './gs-context-and-library.js';
import { appendPostToRecordsSheet, updateScheduleRowByKey } from './gs-schedule-helpers.js';

export interface ManualScheduleDispatchResult {
  summary: string;
  postedCount: number;
  timelinePostedCount: number;
  failedCount: number;
}

export interface StartManualScheduleDispatchResult extends ManualScheduleDispatchResult {
  started: true;
}

type ParsedManualDispatchInput = ReturnType<typeof ManualDispatchScheduleInput.parse>;
type SheetLinkRecord = NonNullable<Awaited<ReturnType<GoogleSheetsContext['repo']['getLink']>>>;

function dedupeGroupIds(groupIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawGid of groupIds) {
    const gid = rawGid.trim();
    if (!gid || seen.has(gid.toLowerCase())) continue;
    seen.add(gid.toLowerCase());
    out.push(gid);
  }
  return out;
}

async function validateManualDispatchPreflight(
  ctx: GoogleSheetsContext,
  rawInput: unknown,
): Promise<{
  input: ParsedManualDispatchInput;
  existingLink: SheetLinkRecord;
  dedupedGroupIds: string[];
}> {
  const input = ManualDispatchScheduleInput.parse(rawInput);
  const dedupedGroupIds = dedupeGroupIds(input.groupIds);
  if (!dedupedGroupIds.length && !input.postToTimeline) {
    throw new ProductError(
      'MANUAL_DISPATCH_NO_TARGETS',
      '请至少选择一个目标小组或开启「同时发时间线」',
      400,
    );
  }
  const existingLink = await ctx.repo.getLink(input.id);
  if (!existingLink) throw new ProductError('SHEET_LINK_NOT_FOUND', '表格连接不存在', 404);
  if (existingLink.kind !== 'post_schedule') {
    throw new ProductError('SHEET_KIND_MISMATCH', '只有排贴表支持手动发帖调度', 400);
  }
  if (!(await ctx.deps.oauth.status()).authorized) {
    throw new ProductError(
      'GOOGLE_SHEETS_UNAUTHORIZED',
      'Google 表格尚未授权或授权已失效，请先重新授权',
      401,
    );
  }
  return { input, existingLink, dedupedGroupIds };
}

interface ManualRowState {
  row: SheetGridRow;
  resourceCode: string;
  sheetPageId: string;
  scheduledAt: number;
  hasFutureSchedule: boolean;
  caption: string;
  mediaSource: string;
  aiLabel: 'default' | 'on' | 'off';
  sheetPostTimeline: boolean;
  thumbnailUrl: string | null;
  groupsSpecRaw: string;
  material: PosterMaterial;
  downloadedTempMediaPath: string | null;
  prevStatus: 'pending' | 'partial' | 'completed' | 'failed';
  timelinePosted: boolean;
  postedGroupIds: string[];
  targetGroupCount: number;
  prevAttemptCount: number;
  sessionPostedGroups: string[];
  sessionTimelinePosted: boolean;
  uncertainCount: number;
  firstUncertainReason: string;
  errors: string[];
}

interface DispatchJob {
  rowState: ManualRowState;
  target: BumperTarget;
}

const makeStubGroup = (id: string, name: string): BumperTarget => ({
  id,
  name,
  avatarUrl: null,
  folderId: null,
  sortOrder: 0,
  totalBumpedCount: 0,
  createdAt: 0,
  updatedAt: 0,
});

async function executeManualScheduleDispatchBody(
  ctx: GoogleSheetsContext,
  input: ParsedManualDispatchInput,
  activeLink: SheetLinkRecord,
  dedupedGroupIds: readonly string[],
  workboard: ReturnType<typeof createTestWorkboard>,
): Promise<ManualScheduleDispatchResult> {
  let totalPosted = 0;
  let totalTimeline = 0;
  let failedCount = 0;
  const startNow = ctx.nowFn();
  const grid = await ctx.readGrid(activeLink.id, { force: true });
  const cols = resolveScheduleColumns(grid.headers);
  const selectedRowSet = new Set(input.rowNumbers);
  const rawRows = grid.rows.filter((r) => !r.isHintRow && selectedRowSet.has(r.rowNumber));
  const cell = (row: SheetGridRow, idx: number) =>
    idx >= 0 ? (row.displayValues[idx] ?? '').trim() : '';

  const bumperState = await ctx.deps.groupBumper.state();
  const groupById = new Map(bumperState.groups.map((g) => [g.id.toLowerCase(), g]));
  const resolvedGroups: BumperTarget[] = dedupedGroupIds.map(
    (gid) => groupById.get(gid.toLowerCase()) ?? makeStubGroup(gid, gid),
  );
  if (!resolvedGroups.length && !input.postToTimeline) {
    throw new ProductError(
      'MANUAL_DISPATCH_NO_TARGETS',
      '请至少选择一个目标小组或开启「同时发时间线」',
      400,
    );
  }

  const rowStates: ManualRowState[] = [];
  const mediaPreparer = ctx.deps.prepareMaterialMedia ?? ctx.deps.automation?.prepareMaterialMedia;
  try {
    for (let idx = 0; idx < rawRows.length; idx++) {
      const row = rawRows[idx];
      if (!row) continue;
      const caption = cell(row, cols.caption);
      const mediaSource = cell(row, cols.media);
      if (!caption && !mediaSource) continue;

      const existingCode = cell(row, cols.resourceCode);
      const scheduledAtRaw = parseScheduleDateTimeMs(cell(row, cols.date), cell(row, cols.time));
      const resourceCode = existingCode || generateResourceCode(startNow + idx);
      const existingPrev = existingCode
        ? await ctx.repo.getScheduleItem(activeLink.id, existingCode)
        : null;
      let thumbnailUrl = extractImageUrlFromCell(
        cols.thumbnail >= 0 ? (row.values[cols.thumbnail] ?? '').trim() : '',
      );
      let localFilePath: string | null = null;
      let mediaKind: 'none' | 'image' | 'video' = 'none';
      let downloadedTempMediaPath: string | null = null;

      if (mediaSource && mediaPreparer) {
        await ctx.repo.updateLinkRuntime(activeLink.id, {
          activeJobText: `准备手动发帖素材 · ${resourceCode}`,
        });
        const prep = await mediaPreparer(mediaSource);
        localFilePath = prep.localFilePath;
        mediaKind = prep.mediaKind;
        if (prep.isTemporaryCache && prep.localFilePath)
          downloadedTempMediaPath = prep.localFilePath;
        if (!thumbnailUrl && prep.thumbnailDataUrl) {
          const up = await ctx.deps.imageHost
            .uploadDataUrlOrUrl({
              source: prep.thumbnailDataUrl,
              filenameHint: `thumb-${resourceCode}`,
            })
            .catch(() => null);
          if (up) thumbnailUrl = up.remoteUrl;
        }
      }

      const aiLabelVal: 'default' | 'on' | 'off' =
        cols.aiLabel >= 0 ? parseAiLabelCell(row.displayValues[cols.aiLabel]) : 'default';
      const material: PosterMaterial = {
        id: resourceCode,
        caption,
        mediaSource,
        mediaKind,
        background: 'plain',
        aiLabel: aiLabelVal,
        localFilePath,
        hasThumbnail: Boolean(thumbnailUrl),
        cacheStatus: 'ready',
        cacheError: null,
        selected: true,
        sortOrder: idx,
        usedCount: 0,
        createdAt: startNow,
        updatedAt: startNow,
      };

      const prevPosted = [...(existingPrev?.postedGroupIds ?? [])];
      const prevStatusRaw = existingPrev?.status;
      const prevStatus: ManualRowState['prevStatus'] =
        prevStatusRaw === 'completed' || prevStatusRaw === 'partial' || prevStatusRaw === 'failed'
          ? prevStatusRaw
          : 'pending';

      rowStates.push({
        row,
        resourceCode,
        sheetPageId: extractFacebookTargetId(cell(row, cols.pageId), 'page') ?? '',
        scheduledAt: scheduledAtRaw ?? 0,
        hasFutureSchedule: scheduledAtRaw !== null && scheduledAtRaw > startNow,
        caption,
        mediaSource,
        aiLabel: aiLabelVal,
        sheetPostTimeline:
          cols.postTimeline >= 0
            ? parseBooleanCell(row.displayValues[cols.postTimeline])
            : Boolean(existingPrev?.postTimeline),
        thumbnailUrl,
        groupsSpecRaw: cell(row, cols.groupsSpec),
        material,
        downloadedTempMediaPath,
        prevStatus,
        timelinePosted: Boolean(existingPrev?.timelinePosted),
        postedGroupIds: prevPosted,
        targetGroupCount: Math.max(
          existingPrev?.targetGroupCount ?? 0,
          new Set([...prevPosted, ...resolvedGroups.map((g) => g.id)]).size,
        ),
        prevAttemptCount: existingPrev?.attemptCount ?? 0,
        sessionPostedGroups: [],
        sessionTimelinePosted: false,
        uncertainCount: 0,
        firstUncertainReason: '',
        errors: [],
      });
    }

    if (!rowStates.length) {
      throw new ProductError('MANUAL_DISPATCH_EMPTY_ROWS', '所选行均缺少文案或素材，无法发布', 400);
    }

    const pendingJobs: DispatchJob[] = [];
    const timelineTarget = makeStubGroup(PAGE_TIMELINE_SYNTHETIC_GROUP_ID, '个人/专页时间线');
    for (const rs of rowStates) {
      if (input.postToTimeline) pendingJobs.push({ rowState: rs, target: timelineTarget });
      for (const g of resolvedGroups) pendingJobs.push({ rowState: rs, target: g });
    }
    const totalDispatchJobs = pendingJobs.length;
    const syncManualQueuedJobs = () => {
      setQueuedJobsForLink(
        ctx,
        activeLink.id,
        pendingJobs.map((job, idx) => ({
          id: `manual:${activeLink.id}:${job.rowState.resourceCode}:${job.target.id}:${idx}`,
          linkId: activeLink.id,
          kind: 'post_schedule',
          title: activeLink.title,
          carrier: input.carrier === 'bluestacks' ? 'bluestacks' : 'chrome',
          targetId: job.target.id,
          deviceLabel:
            job.target.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID
              ? '个人/专页时间线'
              : job.target.name,
          accountName: job.rowState.sheetPageId || undefined,
          status: '排队等待账号认领',
          progress: job.rowState.caption.slice(0, 24) || job.rowState.resourceCode,
          resourceCode: job.rowState.resourceCode,
        })),
      );
    };
    syncManualQueuedJobs();

    const claimJob = (): DispatchJob | null => {
      const next = pendingJobs.shift() ?? null;
      syncManualQueuedJobs();
      return next;
    };
    const requeueJob = (group: BumperTarget, material: PosterMaterial) => {
      const rs = rowStates.find((r) => r.resourceCode === material.id);
      if (rs) {
        pendingJobs.unshift({ rowState: rs, target: group });
        syncManualQueuedJobs();
      }
    };
    const makeManualSteps = (
      s1: GoogleSheetsActiveStep['status'],
      s2: GoogleSheetsActiveStep['status'],
      s3: GoogleSheetsActiveStep['status'],
      prepLabel: string,
    ): GoogleSheetsActiveStep[] => [
      { label: prepLabel, status: s1 },
      { label: '执行选贴发布', status: s2 },
      { label: '回写云表状态', status: s3 },
    ];

    const rowByCode = new Map(rowStates.map((r) => [r.resourceCode, r]));
    const recordHeadersCache = new Map<string, string[]>();
    const recLinkId = activeLink.scheduleConfig?.targetRecordLinkId ?? null;
    let wokeRecordsLink = false;

    const recordPostSuccess = async (opts: {
      carrier: 'browser' | 'bluestacks';
      executorId: string;
      executorAccountId: string;
      executorAccountName: string;
      postLog: PosterLog;
      rowState: ManualRowState;
      isTimeline: boolean;
    }) => {
      const {
        carrier,
        executorId,
        executorAccountId,
        executorAccountName,
        postLog,
        rowState,
        isTimeline,
      } = opts;
      if (isTimeline) {
        totalTimeline++;
        rowState.timelinePosted = true;
        rowState.sessionTimelinePosted = true;
      } else {
        totalPosted++;
        rowState.sessionPostedGroups.push(postLog.groupId);
        if (!rowState.postedGroupIds.includes(postLog.groupId)) {
          rowState.postedGroupIds.push(postLog.groupId);
        }
      }

      await runSerializedRecordWrite(
        ctx,
        `${activeLink.id}:manual:${rowState.resourceCode}`,
        async () => {
          const postCode = generatePostCode(rowState.resourceCode);
          const actingId =
            postLog.accountId?.trim() || executorAccountId || rowState.sheetPageId || '';
          const actingName =
            postLog.accountName?.trim() || executorAccountName || rowState.sheetPageId || actingId;
          const rawUrl = (postLog.postUrl ?? '').trim();
          const isDirect = isDirectFacebookPostUrl(rawUrl);
          const isPendingUrl = isPendingApprovalFacebookPostUrl(rawUrl);
          const safeUrl = isDirect || isPendingUrl ? rawUrl : '';
          const pendingPid = isPendingUrl ? extractPendingPostIdFromUrl(rawUrl) : null;
          const safeId = isDirect
            ? postLog.postId || extractFacebookPostIdFromUrl(rawUrl) || ''
            : pendingPid
              ? `pending-${pendingPid}`
              : postLog.postId === 'pending_approval' || postLog.postId.startsWith('pending-')
                ? postLog.postId
                : 'pending_approval';

          void ignoreError(
            ctx.deps.postBumpRecords?.insert({
              id: `pbp:${postLog.id}`,
              recordType: 'post',
              carrier,
              status: 'success',
              profileId: executorId,
              accountId: actingId,
              accountName: actingName,
              groupId: isTimeline ? '' : postLog.groupId,
              groupName: isTimeline ? '专页时间线' : postLog.groupName,
              pageId: actingId,
              pageName: actingName,
              postId: safeId,
              postUrl: safeUrl,
              captionPreview: formatPosterCaptionPreview(rowState.caption),
              sourceLogId: postLog.id,
              createdAt: postLog.postedAt,
            }),
          );

          await ctx.repo.upsertScheduleItem({
            linkId: activeLink.id,
            resourceCode: rowState.resourceCode,
            pageId: rowState.sheetPageId || actingId,
            scheduledAt: rowState.scheduledAt,
            caption: rowState.caption,
            mediaSource: rowState.mediaSource,
            aiLabel: rowState.aiLabel,
            postTimeline: rowState.timelinePosted,
            groupsSpec: rowState.groupsSpecRaw,
            thumbnailUrl: rowState.thumbnailUrl,
            status: rowState.hasFutureSchedule ? rowState.prevStatus : 'running',
            timelinePosted: rowState.timelinePosted,
            postedGroupIds: rowState.postedGroupIds,
            targetGroupCount: rowState.targetGroupCount,
            postedGroupCount: rowState.postedGroupIds.length,
            errorMessage: null,
            attemptCount: rowState.prevAttemptCount,
            nextRetryAt: null,
            lastError: null,
            updatedAt: ctx.nowFn(),
          });

          if (recLinkId) {
            await appendPostToRecordsSheet(
              ctx,
              recLinkId,
              {
                postedAtMs: postLog.postedAt,
                groupId: isTimeline ? '-' : postLog.groupId,
                groupName: isTimeline ? '专页时间线' : postLog.groupName,
                pageId: actingId || '-',
                pageName: actingName || actingId || '-',
                postUrl: safeUrl,
                postId: safeId || null,
                postCode,
                resourceCode: rowState.resourceCode,
                thumbnailUrl: rowState.thumbnailUrl,
              },
              recordHeadersCache,
            ).catch(
              (err) =>
                void logSheetEvent(
                  ctx,
                  activeLink.id,
                  'error',
                  'record_writeback_error',
                  `手动发帖回写记录失败 (${postCode})：${errMsg(err)}`,
                ),
            );
            if (activeLink.scheduleConfig?.autoWakeBumper !== false && !wokeRecordsLink) {
              wokeRecordsLink = true;
              void ctx
                .wakeRecordsLinkToActive(
                  recLinkId,
                  `排贴表「${activeLink.title}」手动发布新贴 ${postCode}`,
                )
                .catch(() => {});
            }
          }

          await updateScheduleRowByKey(
            ctx,
            activeLink,
            rowState.row.rowNumber,
            rowState.resourceCode,
            {
              resourceCode: rowState.resourceCode,
              ...(rowState.thumbnailUrl
                ? { thumbnailFormula: toSheetsImageFormula(rowState.thumbnailUrl) }
                : {}),
              postedGroupsCount: `'${rowState.postedGroupIds.length}/${rowState.targetGroupCount}`,
            },
            cols,
            true,
          ).catch(() => {});
        },
      );
    };

    const files = rowStates
      .map((r) => r.material.localFilePath)
      .filter((p): p is string => Boolean(p));
    const selectedAccountSet = new Set(input.accountIds);

    if (input.carrier === 'browser') {
      if (!ctx.deps.automation)
        throw new ProductError('BRIDGE_UNAVAILABLE', '发帖执行器未就绪', 503);
      const snap = await ctx.deps.workspace.snapshot();
      const chosen = snap.profiles.filter((p) => selectedAccountSet.has(p.id));
      if (!chosen.length) {
        throw new ProductError(
          'MANUAL_DISPATCH_NO_ACCOUNTS',
          '未找到选中的 Chrome 浏览器账号',
          400,
        );
      }
      const ordered = await sortTargetsOnlineFirst(chosen, (p) => p.online);
      const closeOnFinish = input.closeOnFinish !== false;

      await Promise.all(
        ordered.map(async (profile) => {
          if (!pendingJobs.length || ctx.cancelledLinks.has(activeLink.id)) return;
          const claimMeta = {
            linkId: activeLink.id,
            kind: 'post_schedule' as const,
            title: activeLink.title,
            status: '手动选贴发布中…',
            carrier: 'chrome' as const,
            deviceLabel: profileDisplayName(profile),
            accountName: (profile.account.name ?? '').trim() || undefined,
            state: 'queued' as const,
            progress: `0/${totalDispatchJobs} 项`,
            steps: makeManualSteps(
              profile.online ? 'done' : 'pending',
              'pending',
              'pending',
              '唤醒浏览器',
            ),
          };
          if (!(await tryClaimProfile(ctx, profile.id, claimMeta))) return;
          let wokeOffline = false;
          let accountPosted = 0;
          try {
            await runWithCarrierPermit(
              workboard,
              {
                carrierKind: 'browser',
                executorId: profile.id,
                moduleId: 'sheets-schedule',
                swallowWorkAbort: true,
              },
              async (signal) => {
                updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                  state: 'running',
                  steps: makeManualSteps(
                    profile.online ? 'done' : 'running',
                    'pending',
                    'pending',
                    '唤醒浏览器',
                  ),
                });
                const liveOnline = (await ctx.deps.workspace.snapshot()).profiles.some(
                  (p) => p.id === profile.id && p.online,
                );
                if (!liveOnline) {
                  wokeOffline = true;
                  await ensureBrowserProfileOnline(
                    ctx,
                    workboard,
                    activeLink.id,
                    profile.id,
                    false,
                    signal,
                  );
                }
                updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                  steps: makeManualSteps('done', 'running', 'pending', '唤醒浏览器'),
                });
                const handleStatus = (text: string) =>
                  reportCarrierJobStatus(
                    ctx,
                    activeLink.id,
                    profile.id,
                    `[手动发帖] ${profileDisplayName(profile)} · ${text}`,
                    text,
                  );
                const claimWithRiskGuard = async () => {
                  if (
                    isCarrierExecutionCancelled(ctx, activeLink.id, profile.id, signal) ||
                    !pendingJobs.length
                  )
                    return null;
                  if (ctx.deps.checkDailyRiskLimit) {
                    const cap = await Promise.resolve(
                      ctx.deps.checkDailyRiskLimit(profile.id, 'post'),
                    ).catch(() => ({ allowed: true as const, reason: undefined }));
                    if (!cap.allowed) {
                      handleStatus(cap.reason ?? '今日已达浏览器安全发帖日限额');
                      return null;
                    }
                  }
                  const job = claimJob();
                  if (job) {
                    updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                      currentTarget:
                        job.target.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID
                          ? '个人/专页时间线'
                          : job.target.name,
                    });
                  }
                  return job ? { group: job.target, material: job.rowState.material } : null;
                };
                const auto = ctx.deps.automation;
                if (!auto) return;
                if (auto.publishManualWorkPool) {
                  const res = await auto.publishManualWorkPool({
                    profileId: profile.id,
                    files,
                    claimNextTask: claimWithRiskGuard,
                    requeueTask: requeueJob,
                    onPosted: async (log, mat, isTimeline) => {
                      accountPosted++;
                      updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                        progress: `已发 ${accountPosted} 项`,
                        currentTarget: isTimeline ? '个人/专页时间线' : log.groupName,
                      });
                      const rs = rowByCode.get(mat.id);
                      if (!rs) return;
                      await recordPostSuccess({
                        carrier: 'browser',
                        executorId: profile.id,
                        executorAccountId: profile.account.id || '',
                        executorAccountName: profile.account.name || profileDisplayName(profile),
                        postLog: log,
                        rowState: rs,
                        isTimeline,
                      });
                    },
                    onTargetError: (_gid, mat, reason) => {
                      const rs = rowByCode.get(mat.id);
                      if (!rs) return;
                      if (isUncertainAutomationError(reason)) {
                        rs.uncertainCount++;
                        if (!rs.firstUncertainReason) rs.firstUncertainReason = reason;
                      } else if (reason) {
                        rs.errors.push(reason);
                      }
                    },
                    onStatus: handleStatus,
                    cancelled: () =>
                      isCarrierExecutionCancelled(ctx, activeLink.id, profile.id, signal),
                  });
                  if (res.error && rowStates.every((r) => r.errors.length === 0)) {
                    for (const rs of rowStates) rs.errors.push(res.error);
                  }
                } else {
                  while (pendingJobs.length) {
                    const next = await claimWithRiskGuard();
                    if (!next) break;
                    const rs = rowByCode.get(next.material.id);
                    if (!rs) continue;
                    const res = await auto.publishScheduledMaterial({
                      profileId: profile.id,
                      material: next.material,
                      targets: [next.group],
                      onPosted: async (log, isTimeline) => {
                        accountPosted++;
                        updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                          progress: `已发 ${accountPosted} 项`,
                          currentTarget: isTimeline ? '个人/专页时间线' : log.groupName,
                        });
                        await recordPostSuccess({
                          carrier: 'browser',
                          executorId: profile.id,
                          executorAccountId: profile.account.id || '',
                          executorAccountName: profile.account.name || profileDisplayName(profile),
                          postLog: log,
                          rowState: rs,
                          isTimeline,
                        });
                      },
                      onStatus: handleStatus,
                      cancelled: () =>
                        isCarrierExecutionCancelled(ctx, activeLink.id, profile.id, signal),
                    });
                    if (res.error) rs.errors.push(res.error);
                  }
                }
                updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                  steps: makeManualSteps('done', 'done', 'running', '唤醒浏览器'),
                });
              },
            );
          } finally {
            await closeOfflineBrowserIfNeeded(ctx, profile.id, wokeOffline && closeOnFinish);
            releaseProfile(ctx, profile.id, activeLink.id);
          }
        }),
      );
    } else {
      const bsSvc = ctx.deps.bluestacks;
      if (!bsSvc) throw new ProductError('BLUESTACKS_UNAVAILABLE', '蓝蝶发帖服务未就绪', 503);
      const bsState = await bsSvc.state(false);
      const chosen = bsState.instances.filter((i) => selectedAccountSet.has(i.id));
      if (!chosen.length) {
        throw new ProductError('MANUAL_DISPATCH_NO_ACCOUNTS', '未找到选中的蓝蝶模拟器窗口', 400);
      }
      const ordered = await sortTargetsOnlineFirst(chosen, (i) => i.online);

      await Promise.all(
        ordered.map(async (inst) => {
          if (!pendingJobs.length || ctx.cancelledLinks.has(activeLink.id)) return;
          const claimMeta = {
            linkId: activeLink.id,
            kind: 'post_schedule' as const,
            title: activeLink.title,
            status: '蓝蝶手动选贴发布中…',
            carrier: 'bluestacks' as const,
            deviceLabel: bluestacksDisplayTitle(inst),
            accountName: inst.accountName.trim() || undefined,
            state: 'queued' as const,
            progress: `0/${totalDispatchJobs} 项`,
            steps: makeManualSteps(
              inst.online ? 'done' : 'pending',
              'pending',
              'pending',
              '准备蓝蝶环境',
            ),
          };
          if (!(await tryClaimProfile(ctx, inst.id, claimMeta))) return;
          const fallbackRow = rowStates[0];
          if (!fallbackRow) {
            releaseProfile(ctx, inst.id, activeLink.id);
            return;
          }
          let bsPosted = 0;
          try {
            await runWithCarrierPermit(
              workboard,
              {
                carrierKind: 'bluestacks',
                executorId: inst.id,
                moduleId: 'sheets-schedule',
                swallowWorkAbort: true,
              },
              async (signal) => {
                updateActiveProfileTelemetry(ctx, inst.id, activeLink.id, {
                  state: 'running',
                  steps: makeManualSteps('done', 'running', 'pending', '准备蓝蝶环境'),
                });
                const res = await runWithLinkedBluestacksAbort(ctx, inst.id, signal, (bsSignal) =>
                  bsSvc.runDirectPosterForSheet({
                    instanceId: inst.id,
                    material: fallbackRow.material,
                    materials: rowStates.map((r) => r.material),
                    targets: [],
                    claimNextGroupJob: async () => {
                      if (isCarrierExecutionCancelled(ctx, activeLink.id, inst.id, bsSignal))
                        return null;
                      const job = claimJob();
                      if (job) {
                        updateActiveProfileTelemetry(ctx, inst.id, activeLink.id, {
                          currentTarget:
                            job.target.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID
                              ? '个人/专页时间线'
                              : job.target.name,
                        });
                      }
                      return job ? { group: job.target, material: job.rowState.material } : null;
                    },
                    releaseGroupJob: (gid, matId, posted) => {
                      if (posted || gid === '') return;
                      const rs = rowByCode.get(matId);
                      if (!rs) return;
                      const t =
                        gid === PAGE_TIMELINE_SYNTHETIC_GROUP_ID
                          ? timelineTarget
                          : (resolvedGroups.find((g) => g.id === gid) ?? makeStubGroup(gid, gid));
                      // Requeue only if interrupted before failure attribution
                      if (isCarrierExecutionCancelled(ctx, activeLink.id, inst.id, bsSignal)) {
                        pendingJobs.unshift({ rowState: rs, target: t });
                        syncManualQueuedJobs();
                      }
                    },
                    closeOnFinish: input.closeOnFinish !== false,
                    signal: bsSignal,
                    onStatus: (text) =>
                      reportCarrierJobStatus(
                        ctx,
                        activeLink.id,
                        inst.id,
                        `[蓝蝶手动] ${bluestacksDisplayTitle(inst)} · ${text}`,
                        text,
                      ),
                    onPosted: async (log, isTimeline) => {
                      bsPosted++;
                      updateActiveProfileTelemetry(ctx, inst.id, activeLink.id, {
                        progress: `已发 ${bsPosted} 项`,
                        currentTarget: isTimeline ? '个人/专页时间线' : log.groupName,
                      });
                      const rs = rowByCode.get(log.materialId) ?? fallbackRow;
                      await recordPostSuccess({
                        carrier: 'bluestacks',
                        executorId: inst.id,
                        executorAccountId: resolveDisplayBsNumericId(inst) || inst.accountId || '',
                        executorAccountName: inst.accountName || bluestacksDisplayTitle(inst),
                        postLog: log,
                        rowState: rs,
                        isTimeline,
                      });
                    },
                    onTargetFailed: (info) => {
                      const rs = rowByCode.get(info.material.id) ?? fallbackRow;
                      if (isUncertainAutomationError(info.reason)) {
                        rs.uncertainCount++;
                        if (!rs.firstUncertainReason) rs.firstUncertainReason = info.reason;
                      } else if (info.reason) {
                        rs.errors.push(info.reason);
                      }
                    },
                  }),
                );
                if (res.error && rowStates.every((r) => r.errors.length === 0)) {
                  for (const rs of rowStates) rs.errors.push(res.error);
                }
                updateActiveProfileTelemetry(ctx, inst.id, activeLink.id, {
                  steps: makeManualSteps('done', 'done', 'running', '准备蓝蝶环境'),
                });
              },
            );
          } finally {
            releaseProfile(ctx, inst.id, activeLink.id);
          }
        }),
      );
    }

    const expectedPerRow = resolvedGroups.length + (input.postToTimeline ? 1 : 0);
    for (const rs of rowStates) {
      const doneInSession = rs.sessionPostedGroups.length + (rs.sessionTimelinePosted ? 1 : 0);
      const hasAnyProgress = doneInSession > 0 || rs.timelinePosted || rs.postedGroupIds.length > 0;
      const allSessionOk =
        doneInSession >= expectedPerRow && rs.uncertainCount === 0 && rs.errors.length === 0;
      if (!allSessionOk && doneInSession === 0) failedCount++;

      const wasCancelled = ctx.cancelledLinks.has(activeLink.id);
      const stopReason = wasCancelled
        ? '已手动停止'
        : rs.errors[0]
          ? formatReadableErrorReason(rs.errors[0], 24)
          : '';
      const errText = formatReadableErrorReason(
        rs.firstUncertainReason || rs.errors[0] || (wasCancelled ? '已手动停止' : '未发布成功'),
        44,
      );
      let sheetStatus: string;
      let dbStatus: ManualRowState['prevStatus'];
      if (rs.hasFutureSchedule) {
        dbStatus = rs.prevStatus;
        sheetStatus =
          doneInSession > 0
            ? `待发布(已手动发 ${rs.sessionPostedGroups.length} 组${rs.sessionTimelinePosted ? '+时间线' : ''})`
            : rowStates.length === 1 && rs.errors[0]
              ? `待发布(上次手动失败：${errText.slice(0, 22)})`
              : '待发布';
      } else if (allSessionOk) {
        dbStatus = 'completed';
        sheetStatus = '已完成';
      } else if (rs.uncertainCount > 0) {
        dbStatus = hasAnyProgress ? 'partial' : 'failed';
        sheetStatus = `待人工核对：${errText}`;
      } else if (doneInSession > 0 || hasAnyProgress) {
        dbStatus = 'partial';
        const timelineTag = rs.sessionTimelinePosted ? '时间线已发·' : '';
        const reasonTag = stopReason ? `·${stopReason}` : '';
        sheetStatus = `部分完成(${timelineTag}手动发 ${rs.sessionPostedGroups.length}/${resolvedGroups.length} 组${reasonTag})`;
      } else {
        dbStatus = 'failed';
        sheetStatus = `失败：${errText}`;
      }

      await ctx.repo.upsertScheduleItem({
        linkId: activeLink.id,
        resourceCode: rs.resourceCode,
        pageId: rs.sheetPageId,
        scheduledAt: rs.scheduledAt,
        caption: rs.caption,
        mediaSource: rs.mediaSource,
        aiLabel: rs.aiLabel,
        postTimeline: rs.sheetPostTimeline,
        groupsSpec: rs.groupsSpecRaw,
        thumbnailUrl: rs.thumbnailUrl,
        status: dbStatus,
        timelinePosted: rs.timelinePosted,
        postedGroupIds: rs.postedGroupIds,
        targetGroupCount: rs.targetGroupCount,
        postedGroupCount: rs.postedGroupIds.length,
        errorMessage: allSessionOk ? null : errText,
        attemptCount: rs.prevAttemptCount,
        nextRetryAt: null,
        lastError: allSessionOk ? null : errText,
        updatedAt: ctx.nowFn(),
      });

      await updateScheduleRowByKey(
        ctx,
        activeLink,
        rs.row.rowNumber,
        rs.resourceCode,
        {
          resourceCode: rs.resourceCode,
          ...(rs.thumbnailUrl ? { thumbnailFormula: toSheetsImageFormula(rs.thumbnailUrl) } : {}),
          status: sheetStatus,
          postedGroupsCount: `'${rs.postedGroupIds.length}/${rs.targetGroupCount}`,
        },
        cols,
        true,
      ).catch(() => {});
    }

    const msg = `手动发帖完成：${rowStates.length} 条贴文 · 成功小组 ${totalPosted} 条${totalTimeline ? ` · 时间线 ${totalTimeline} 条` : ''}${failedCount ? ` · 未发出 ${failedCount} 条` : ''}`;
    await ctx.repo.updateLinkRuntime(activeLink.id, {
      lastSyncedAt: ctx.nowFn(),
      lastSyncSummary: msg,
      activeJobText: '',
      lastError: null,
    });
    await logSheetEvent(ctx, activeLink.id, 'info', 'manual_dispatch_done', msg);
    return {
      summary: msg,
      postedCount: totalPosted,
      timelinePostedCount: totalTimeline,
      failedCount,
    };
  } finally {
    setQueuedJobsForLink(ctx, activeLink.id, []);
    for (const rs of rowStates) {
      if (rs.downloadedTempMediaPath) {
        await (ctx.deps.cleanupPreparedMedia ?? ctx.deps.automation?.cleanupPreparedMedia)?.(
          rs.downloadedTempMediaPath,
        ).catch(() => {});
      }
    }
    ctx.invalidateGridCache(activeLink.id);
  }
}

export async function runManualScheduleDispatch(
  ctx: GoogleSheetsContext,
  rawInput: unknown,
  workboard = createTestWorkboard(),
): Promise<ManualScheduleDispatchResult> {
  const { input, dedupedGroupIds } = await validateManualDispatchPreflight(ctx, rawInput);
  if (ctx.runningScheduleLinks.has(input.id)) {
    throw new ProductError(
      'SHEET_SCHEDULE_BUSY',
      '该排贴表正在执行发布任务，请等待当前任务完成或先停止后再试',
      409,
    );
  }
  let result: ManualScheduleDispatchResult = {
    summary: '',
    postedCount: 0,
    timelinePostedCount: 0,
    failedCount: 0,
  };
  await withSheetLinkPollRun(
    ctx,
    ctx.runningScheduleLinks,
    input.id,
    '该排贴表正在执行中',
    '正在准备手动发帖任务…',
    'manual_dispatch_error',
    '手动发帖执行异常',
    (l) => l?.runtime.nextPollAt ?? ctx.nowFn() + 120_000,
    async (activeLink) => {
      result = await executeManualScheduleDispatchBody(
        ctx,
        input,
        activeLink,
        dedupedGroupIds,
        workboard,
      );
      return { summary: result.summary };
    },
  );
  return result;
}

export async function startManualScheduleDispatch(
  ctx: GoogleSheetsContext,
  rawInput: unknown,
  workboard = createTestWorkboard(),
): Promise<StartManualScheduleDispatchResult> {
  const { input, existingLink, dedupedGroupIds } = await validateManualDispatchPreflight(
    ctx,
    rawInput,
  );
  if (ctx.runningScheduleLinks.has(input.id)) {
    throw new ProductError(
      'SHEET_SCHEDULE_BUSY',
      '该排贴表正在执行发布任务，请等待当前任务完成或先停止后再试',
      409,
    );
  }
  ctx.runningScheduleLinks.add(input.id);
  ctx.cancelledLinks.delete(input.id);

  const carrierLabel = input.carrier === 'bluestacks' ? '蓝蝶' : 'Chrome';
  const targetDesc = [
    ...(dedupedGroupIds.length ? [`${dedupedGroupIds.length} 个小组`] : []),
    ...(input.postToTimeline ? ['时间线'] : []),
  ].join(' + ');
  const startSummary = `已启动手动发帖：${input.rowNumbers.length} 条贴文 · ${input.accountIds.length} 个${carrierLabel}账号 · ${targetDesc}（后台执行中）`;

  try {
    await ctx.repo.updateLinkRuntime(existingLink.id, {
      activeJobText: '正在准备手动发帖任务…',
      lastError: null,
    });
    await logSheetEvent(ctx, existingLink.id, 'info', 'manual_dispatch_started', startSummary);
  } catch (err) {
    ctx.runningScheduleLinks.delete(input.id);
    ctx.cancelledLinks.delete(input.id);
    throw err;
  }

  void (async () => {
    try {
      await executeManualScheduleDispatchBody(ctx, input, existingLink, dedupedGroupIds, workboard);
    } catch (err) {
      await recordLinkPollFailure(
        ctx,
        existingLink,
        existingLink.runtime.nextPollAt ?? ctx.nowFn() + 120_000,
        'manual_dispatch_error',
        '手动发帖执行异常',
        err,
      );
    } finally {
      ctx.runningScheduleLinks.delete(input.id);
      ctx.cancelledLinks.delete(input.id);
    }
  })();

  return {
    started: true,
    summary: startSummary,
    postedCount: 0,
    timelinePostedCount: 0,
    failedCount: 0,
  };
}
