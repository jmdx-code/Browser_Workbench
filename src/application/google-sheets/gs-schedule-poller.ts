import { ProductError, failError } from '../../domain/workspace.js';
import {
  formatReadableErrorReason,
  isUncertainAutomationError,
  normalizeAutomationError,
} from '../../shared/automation-errors.js';
import {
  extractPendingPostIdFromUrl,
  isPendingApprovalFacebookPostUrl,
} from '../../shared/google-sheets-metrics.js';
import { bluestacksDisplayTitle } from '../../shared/bluestacks.js';
import { profileDisplayName } from '../../shared/contracts.js';
import {
  extractFacebookPostIdFromUrl,
  generatePostCode,
  generateResourceCode,
  isDirectFacebookPostUrl,
  PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
  randomCodeSegment,
  resolveScheduleColumns,
  toSheetsImageFormula,
  type GoogleSheetLink,
  type GoogleSheetsActiveStep,
  type GoogleSheetsQueuedJob,
} from '../../shared/google-sheets.js';
import {
  formatPosterCaptionPreview,
  type PosterLog,
  type PosterMaterial,
} from '../../shared/group-poster.js';
import { errMsg, ignoreError, sleepMs } from '../module-worker-pool.js';
import { createTestWorkboard } from '../workboard.js';
import {
  closeOfflineBrowserIfNeeded,
  isCarrierExecutionCancelled,
  logSheetEvent,
  reportCarrierJobStatus,
  runWithCarrierPermit,
  runWithLinkedBluestacksAbort,
  withSheetLinkPollRun,
} from './gs-carrier-helper.js';
import {
  releaseProfile,
  setQueuedJobsForLink,
  updateActiveProfileTelemetry,
  type GoogleSheetsContext,
} from './gs-context-and-library.js';
import {
  type ScheduleReconcileTargetResult,
  type SheetAutomationBridgePort,
} from '../google-sheets-ports.js';
import {
  appendPostToRecordsSheet,
  AUTO_RECONCILE_DONE_PREFIX,
  buildScheduleTargets,
  collectDueScheduleRows,
  computeScheduleRetryState,
  findBluestacksInstanceForPage,
  findOrWakeProfileForPage,
  parseAutoReconcileMarker,
  resetStuckRowsForLink,
  resolvePageDisplayName,
  SCHEDULE_AUTO_RECONCILE_DELAY_MS,
  serializeAutoReconcileMarker,
  switchChromeProfilePageIfNeeded,
  updateScheduleRowByKey,
  type DueScheduleRow,
} from './gs-schedule-helpers.js';
const saveScheduleProgress = (
  ctx: GoogleSheetsContext,
  linkId: string,
  task: DueScheduleRow,
  resourceCode: string,
  patch: {
    thumbnailUrl?: string | null;
    status: 'running' | 'pending' | 'completed' | 'partial' | 'failed';
    timelinePosted?: boolean;
    postedGroupIds?: string[];
    targetGroupCount: number;
    errorMessage?: string | null;
    attemptCount?: number;
    nextRetryAt?: number | null;
    lastError?: string | null;
  },
) => {
  const postedGroupIds = patch.postedGroupIds ?? [...task.prevPostedGroupIds];
  const errorMessage = patch.errorMessage ?? null;
  return ctx.repo.upsertScheduleItem({
    linkId,
    resourceCode,
    pageId: task.pageId,
    scheduledAt: task.scheduledAt,
    caption: task.caption,
    mediaSource: task.mediaSource,
    aiLabel: task.aiLabel,
    postTimeline: task.postTimeline,
    groupsSpec: task.groupsSpecRaw,
    thumbnailUrl: patch.thumbnailUrl ?? task.existingThumbnailUrl,
    status: patch.status,
    timelinePosted: patch.timelinePosted ?? task.prevTimelinePosted,
    postedGroupIds,
    targetGroupCount: patch.targetGroupCount,
    postedGroupCount: postedGroupIds.length,
    errorMessage,
    attemptCount: patch.attemptCount ?? task.prevAttemptCount,
    nextRetryAt: patch.nextRetryAt ?? null,
    lastError: patch.lastError ?? errorMessage,
    updatedAt: ctx.nowFn(),
  });
};
interface ConfirmedSchedulePostInput {
  ctx: GoogleSheetsContext;
  activeLink: GoogleSheetLink;
  task: DueScheduleRow;
  resourceCode: string;
  recordCarrier: 'browser' | 'bluestacks';
  executorId: string;
  executorAccountName: string;
  pageName: string;
  thumbnailUrl: string | null;
  postId: string;
  postUrl: string;
  groupId: string;
  groupName: string;
  isTimeline: boolean;
  postedAt: number;
  sourceLogId: string;
  accountId: string;
  recordHeadersCache: Map<string, string[]>;
  wokeRecordsThisTask: boolean;
  skipPostBumpInsert?: boolean;
  log: (level: 'info' | 'warn' | 'error', action: string, summary: string) => Promise<void>;
}
async function recordConfirmedSchedulePost(input: ConfirmedSchedulePostInput): Promise<boolean> {
  const {
    ctx,
    activeLink,
    task,
    resourceCode,
    recordCarrier,
    executorId,
    executorAccountName,
    pageName,
    thumbnailUrl,
    isTimeline,
    recordHeadersCache,
    log,
  } = input;
  const postCode = generatePostCode(resourceCode);
  const rawUrl = input.postUrl.trim();
  const isDirect = isDirectFacebookPostUrl(rawUrl);
  const isPendingUrl = !isTimeline && isPendingApprovalFacebookPostUrl(rawUrl);
  const safeUrl = isDirect || isPendingUrl ? rawUrl : '';
  const pendingPid = isPendingUrl ? extractPendingPostIdFromUrl(rawUrl) : null;
  const safeId = isDirect
    ? input.postId || extractFacebookPostIdFromUrl(rawUrl) || ''
    : isTimeline
      ? input.postId && input.postId !== 'pending_approval' && !input.postId.startsWith('pending-')
        ? input.postId
        : ''
      : pendingPid
        ? `pending-${pendingPid}`
        : input.postId === 'pending_approval' || input.postId.startsWith('pending-')
          ? input.postId
          : 'pending_approval';
  if (!input.skipPostBumpInsert) {
    void ignoreError(
      ctx.deps.postBumpRecords?.insert({
        id: `pbp:${input.sourceLogId}`,
        recordType: 'post',
        carrier: recordCarrier,
        status: 'success',
        profileId: executorId,
        accountId: input.accountId,
        accountName: executorAccountName,
        groupId: isTimeline ? '' : input.groupId,
        groupName: isTimeline ? '专页时间线' : input.groupName,
        pageId: task.pageId,
        pageName,
        postId: safeId,
        postUrl: safeUrl,
        captionPreview: formatPosterCaptionPreview(task.caption),
        sourceLogId: input.sourceLogId,
        createdAt: input.postedAt,
      }),
    );
  }
  const recLinkId = activeLink.scheduleConfig?.targetRecordLinkId ?? null;
  let wokeRecords = input.wokeRecordsThisTask;
  if (recLinkId) {
    await appendPostToRecordsSheet(
      ctx,
      recLinkId,
      {
        postedAtMs: input.postedAt,
        groupId: isTimeline ? '-' : input.groupId,
        groupName: isTimeline ? '专页时间线' : input.groupName,
        pageId: task.pageId,
        pageName,
        postUrl: safeUrl,
        postId: safeId || null,
        postCode,
        resourceCode,
        thumbnailUrl,
      },
      recordHeadersCache,
    ).catch(
      (err) =>
        void log(
          'error',
          'record_writeback_error',
          `回写发帖记录失败 (${postCode})：${errMsg(err)}`,
        ),
    );
    if (activeLink.scheduleConfig?.autoWakeBumper !== false && !wokeRecords) {
      wokeRecords = true;
      void ctx
        .wakeRecordsLinkToActive(recLinkId, `排贴表「${activeLink.title}」刚发布新贴 ${postCode}`)
        .catch(() => {});
    }
  }
  return wokeRecords;
}
async function reconcileScheduleTaskReadOnly(input: {
  ctx: GoogleSheetsContext;
  activeLink: GoogleSheetLink;
  task: DueScheduleRow;
  taskIdx: number;
  totalDue: number;
  resourceCode: string;
  resolvedCarrier: 'browser' | 'bluestacks';
  executorId: string;
  executorAccountName: string;
  needsChromePageSwitch: boolean;
  autoReconcileFn?: SheetAutomationBridgePort['reconcileUncertainSchedule'];
  recordHeadersCache: Map<string, string[]>;
  signal: AbortSignal;
  writeRow: (
    patch: { resourceCode?: string; status?: string; postedGroupsCount?: string },
    allowHint?: boolean,
  ) => Promise<void>;
  log: (level: 'info' | 'warn' | 'error', action: string, summary: string) => Promise<void>;
  makeSteps: (
    s1: GoogleSheetsActiveStep['status'],
    s2: GoogleSheetsActiveStep['status'],
    s3: GoogleSheetsActiveStep['status'],
  ) => GoogleSheetsActiveStep[];
}): Promise<void> {
  const {
    ctx,
    activeLink,
    task,
    taskIdx,
    totalDue,
    resourceCode,
    resolvedCarrier,
    executorId,
    executorAccountName,
    needsChromePageSwitch,
    autoReconcileFn,
    recordHeadersCache,
    signal,
    writeRow,
    log,
    makeSteps,
  } = input;
  const scheduleKey = `${activeLink.id}:${resourceCode}`;
  const parsedMarker = parseAutoReconcileMarker(task.prevLastError);
  const pageName = await resolvePageDisplayName(ctx, task.pageId, executorAccountName);
  const recordCarrier = resolvedCarrier === 'bluestacks' ? 'bluestacks' : 'browser';
  if (resolvedCarrier === 'browser' && needsChromePageSwitch && executorId) {
    await switchChromeProfilePageIfNeeded(ctx, {
      profileId: executorId,
      needsPageSwitch: true,
      targetPageId: task.pageId,
      targetPageName: pageName,
    }).catch(() => false);
  }
  let targetsToCheck = parsedMarker?.targets ?? [];
  if (targetsToCheck.length === 0) {
    const uncertainSet = ctx.uncertainGroupIdsByScheduleKey.get(scheduleKey);
    const derived: Array<{ isTimeline: boolean; groupId: string; groupName: string }> = [];
    if (task.postTimeline && !task.prevTimelinePosted) {
      derived.push({
        isTimeline: true,
        groupId: PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
        groupName: '专页时间线',
      });
    }
    if (uncertainSet) {
      for (const gid of uncertainSet) {
        if (gid.trim())
          derived.push({ isTimeline: false, groupId: gid.trim(), groupName: gid.trim() });
      }
    }
    if (derived.length === 0 && task.groupsSpecRaw.trim()) {
      const built = await buildScheduleTargets(
        ctx,
        executorAccountName || task.pageId,
        task.postTimeline && !task.prevTimelinePosted,
        task.groupsSpecRaw,
        task.extraCategory,
        task.prevPostedGroupIds,
      );
      for (const item of built) {
        derived.push({
          isTimeline: item.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
          groupId: item.id,
          groupName: item.name,
        });
      }
    }
    targetsToCheck = derived;
  }
  if (executorId) {
    updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
      state: 'running',
      progress: `第 ${taskIdx + 1}/${totalDue} 条 · 自动复核中`,
      steps: makeSteps('done', 'running', 'pending'),
    });
  }
  let probeResults: ScheduleReconcileTargetResult[] = [];
  let probeError = '';
  if (autoReconcileFn && targetsToCheck.length > 0 && executorId) {
    try {
      probeResults = await autoReconcileFn({
        carrier: resolvedCarrier,
        executorId,
        pageId: task.pageId,
        pageName,
        caption: task.caption,
        targets: targetsToCheck,
        signal,
      });
    } catch (err) {
      probeError = errMsg(err);
    }
  }
  const resultMap = new Map<
    string,
    ScheduleReconcileTargetResult & { fromExistingRecord?: boolean; createdAt?: number }
  >();
  for (const r of probeResults) {
    const key = r.isTimeline ? 'tl' : r.groupId.trim().toLowerCase();
    resultMap.set(key, r);
  }
  const existingPosts = await Promise.resolve(
    ctx.deps.postBumpRecords?.list({ recordType: 'post', limit: 100 }),
  ).then(
    (res) => res?.records ?? [],
    () => [],
  );
  const expectedPreview = task.caption.trim() ? formatPosterCaptionPreview(task.caption) : '';
  for (const t of targetsToCheck) {
    const key = t.isTimeline ? 'tl' : t.groupId.trim().toLowerCase();
    const cur = resultMap.get(key);
    if (cur && (cur.verdict === 'published' || cur.verdict === 'pending_approval')) continue;
    const match = existingPosts.find((r) => {
      if (r.pageId.trim() !== task.pageId.trim() || r.status !== 'success') return false;
      if (r.createdAt < task.scheduledAt - 3_600_000) return false;
      if (
        t.isTimeline
          ? r.groupId.trim() !== ''
          : r.groupId.trim().toLowerCase() !== t.groupId.trim().toLowerCase()
      )
        return false;
      if (expectedPreview && r.captionPreview.trim() && r.captionPreview !== expectedPreview)
        return false;
      return (
        isDirectFacebookPostUrl(r.postUrl) ||
        (!t.isTimeline &&
          (isPendingApprovalFacebookPostUrl(r.postUrl) || r.postId.trim().length > 0)) ||
        (t.isTimeline &&
          r.postId.trim().length > 0 &&
          r.postId !== 'pending_approval' &&
          !r.postId.startsWith('pending-'))
      );
    });
    if (match) {
      const isPending =
        !t.isTimeline &&
        (isPendingApprovalFacebookPostUrl(match.postUrl) ||
          match.postId === 'pending_approval' ||
          match.postId.startsWith('pending-'));
      resultMap.set(key, {
        isTimeline: t.isTimeline,
        groupId: t.groupId,
        verdict: isPending ? 'pending_approval' : 'published',
        postId: match.postId,
        postUrl: match.postUrl,
        fromExistingRecord: true,
        createdAt: match.createdAt,
      });
    }
  }
  const postedGroupIds = [...task.prevPostedGroupIds];
  let timelinePosted = task.prevTimelinePosted;
  let wokeRecordsThisTask = false;
  const uncertainSet = ctx.uncertainGroupIdsByScheduleKey.get(scheduleKey);
  for (const t of targetsToCheck) {
    const key = t.isTimeline ? 'tl' : t.groupId.trim().toLowerCase();
    const res = resultMap.get(key);
    if (!res || (res.verdict !== 'published' && res.verdict !== 'pending_approval')) continue;
    if (t.isTimeline) timelinePosted = true;
    else if (
      !postedGroupIds.some((id) => id.trim().toLowerCase() === t.groupId.trim().toLowerCase())
    ) {
      postedGroupIds.push(t.groupId);
    }
    uncertainSet?.delete(t.groupId.trim().toLowerCase());
    const nowTs = res.createdAt ?? ctx.nowFn();
    wokeRecordsThisTask = await recordConfirmedSchedulePost({
      ctx,
      activeLink,
      task,
      resourceCode,
      recordCarrier,
      executorId,
      executorAccountName,
      pageName,
      thumbnailUrl: task.existingThumbnailUrl,
      postId: res.postId ?? (res.verdict === 'pending_approval' ? 'pending_approval' : ''),
      postUrl: res.postUrl ?? '',
      groupId: t.groupId,
      groupName: t.groupName,
      isTimeline: t.isTimeline,
      postedAt: nowTs,
      sourceLogId: `reconcile-${resourceCode}-${t.isTimeline ? 'tl' : t.groupId}-${nowTs}`,
      accountId: '',
      recordHeadersCache,
      wokeRecordsThisTask,
      skipPostBumpInsert: res.fromExistingRecord,
      log,
    });
  }
  const groupTargetCount = Math.max(
    task.prevTargetGroupCount,
    task.prevPostedGroupIds.length + targetsToCheck.filter((t) => !t.isTimeline).length,
    postedGroupIds.length,
  );
  const remainingUnconfirmed = targetsToCheck.filter((t) =>
    t.isTimeline
      ? !timelinePosted
      : !postedGroupIds.some((id) => id.trim().toLowerCase() === t.groupId.trim().toLowerCase()),
  );
  const allSettled =
    (!task.postTimeline || timelinePosted) &&
    postedGroupIds.length >= groupTargetCount &&
    remainingUnconfirmed.length === 0;
  if (allSettled) {
    await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
      thumbnailUrl: task.existingThumbnailUrl,
      status: 'completed',
      timelinePosted,
      postedGroupIds,
      targetGroupCount: groupTargetCount,
      errorMessage: null,
      attemptCount: 0,
      nextRetryAt: null,
      lastError: null,
    });
    await writeRow({
      resourceCode,
      status: '已完成',
      postedGroupsCount: `'${postedGroupIds.length}/${groupTargetCount}`,
    });
    if (executorId) {
      updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
        progress: `第 ${taskIdx + 1}/${totalDue} 条 · 已完成`,
        steps: makeSteps('done', 'done', 'done'),
      });
    }
    await log(
      'info',
      'schedule_auto_reconcile_confirmed',
      `[${resourceCode}] 自动复核只读回查确认发布成功（已完成 ${postedGroupIds.length}/${groupTargetCount} 组${timelinePosted ? '+时间线' : ''}）`,
    );
    return;
  }
  const hasProgress = timelinePosted || postedGroupIds.length > 0;
  const firstReason =
    probeError ||
    remainingUnconfirmed
      .map((t) => resultMap.get(t.isTimeline ? 'tl' : t.groupId.trim().toLowerCase())?.reason ?? '')
      .find((r) => r.trim().length > 0) ||
    parsedMarker?.reason ||
    '只读复核未确认到帖子';
  const escalatedLabel = hasProgress
    ? `待人工核对(${task.postTimeline ? (timelinePosted ? '时间线已发·' : '时间线未发·') : ''}小组${postedGroupIds.length}/${groupTargetCount}·${formatReadableErrorReason(firstReason, 26)})`
    : `待人工核对：${formatReadableErrorReason(firstReason, 44)}`;
  await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
    thumbnailUrl: task.existingThumbnailUrl,
    status: hasProgress ? 'partial' : 'failed',
    timelinePosted,
    postedGroupIds,
    targetGroupCount: groupTargetCount,
    errorMessage: escalatedLabel,
    attemptCount: Math.max(1, task.prevAttemptCount + 1),
    nextRetryAt: null,
    lastError: `${AUTO_RECONCILE_DONE_PREFIX}${firstReason}`,
  });
  await writeRow({
    resourceCode,
    status: escalatedLabel,
    postedGroupsCount: `'${postedGroupIds.length}/${groupTargetCount}`,
  });
  if (executorId) {
    updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
      progress: `第 ${taskIdx + 1}/${totalDue} 条 · 待人工核对`,
      steps: makeSteps('done', 'failed', 'done'),
    });
  }
  await log(
    'warn',
    'schedule_auto_reconcile_escalated',
    `[${resourceCode}] 自动复核未确认（${firstReason}），已升级为待人工核对`,
  );
}
async function persistFailureWithRetry(
  ctx: GoogleSheetsContext,
  linkId: string,
  task: DueScheduleRow,
  resourceCode: string,
  thumbnailUrl: string | null,
  targetGroupCount: number,
  errorText: string,
  logAction: string,
  logSummary: string,
  writeRow?: (
    patch: { resourceCode?: string; status?: string },
    allowHint?: boolean,
  ) => Promise<void>,
  opts?: {
    allowHint?: boolean;
    logLevel?: 'error' | 'warn';
    statusText?: string;
    forceTerminal?: boolean;
  },
) {
  const retry = opts?.forceTerminal
    ? {
        status: 'failed' as const,
        attemptCount: task.prevAttemptCount + 1,
        nextRetryAt: null,
        terminal: true,
        sheetStatus: `失败：${errorText.slice(0, 48)}`,
      }
    : computeScheduleRetryState(
        task.prevAttemptCount,
        errorText,
        ctx.nowFn(),
        task.prevTimelinePosted || task.prevPostedGroupIds.length > 0,
      );
  await saveScheduleProgress(ctx, linkId, task, resourceCode, {
    thumbnailUrl,
    status: retry.status,
    targetGroupCount,
    errorMessage: errorText,
    attemptCount: retry.attemptCount,
    nextRetryAt: retry.nextRetryAt,
    lastError: errorText,
  });
  if (writeRow) {
    await writeRow(
      {
        resourceCode,
        status: opts?.statusText ?? retry.sheetStatus,
      },
      opts?.allowHint ?? false,
    ).catch((wbErr) =>
      logSheetEvent(
        ctx,
        linkId,
        'error',
        'schedule_writeback_error',
        `[${resourceCode}] 回写状态失败：${errMsg(wbErr)}`,
      ),
    );
  }
  await logSheetEvent(ctx, linkId, opts?.logLevel ?? 'error', logAction, logSummary);
}
async function verifyScheduleClaim(
  ctx: GoogleSheetsContext,
  link: GoogleSheetLink,
  task: DueScheduleRow,
  resourceCode: string,
  runningClaimText: string,
  cols: ReturnType<typeof resolveScheduleColumns>,
): Promise<boolean> {
  if (!ctx.deps.sheetsApi.readColumnValues || cols.status < 0 || cols.resourceCode < 0) return true;
  await updateScheduleRowByKey(
    ctx,
    link,
    task.row.rowNumber,
    resourceCode,
    { resourceCode, status: runningClaimText },
    cols,
    !task.existingResourceCode,
  );
  const delay = ctx.deps.claimVerifyDelayMs ?? 1200;
  if (delay > 0) await sleepMs(delay);
  const [statusCol, codeCol] = await Promise.all([
    ctx.deps.sheetsApi
      .readColumnValues(link.spreadsheetId, link.sheetName, cols.status)
      .catch(() => null),
    ctx.deps.sheetsApi
      .readColumnValues(link.spreadsheetId, link.sheetName, cols.resourceCode)
      .catch(() => null),
  ]);
  const idx =
    statusCol && codeCol
      ? codeCol.findIndex((c, i) => i >= 1 && c.trim() === resourceCode.trim())
      : -1;
  const observed = idx >= 1 && statusCol ? (statusCol[idx] ?? '').trim() : '';
  if (!statusCol || !codeCol || idx < 1 || observed !== runningClaimText) {
    await logSheetEvent(
      ctx,
      link.id,
      'info',
      'schedule_claim_lost',
      !statusCol || !codeCol
        ? `[${resourceCode}] 抢占校验读取失败，为防多机重发本轮自动跳过`
        : `[${resourceCode}] 检测到另一台电脑已抢占该排贴（状态：${observed || '编号已被覆盖'}），本机自动跳过防重发`,
    );
    return false;
  }
  return true;
}
export async function runSchedulePoll(
  ctx: GoogleSheetsContext,
  linkId: string,
  manualTrigger = false,
  workboard = createTestWorkboard(),
  options?: {
    autoReconcileDelayMs?: number;
    reconcileUncertainSchedule?: SheetAutomationBridgePort['reconcileUncertainSchedule'];
  },
): Promise<{ summary: string }> {
  const autoReconcileFn =
    options?.reconcileUncertainSchedule ??
    (ctx.deps.automation?.reconcileUncertainSchedule
      ? (
          inp: Parameters<NonNullable<SheetAutomationBridgePort['reconcileUncertainSchedule']>>[0],
        ) =>
          ctx.deps.automation?.reconcileUncertainSchedule
            ? ctx.deps.automation.reconcileUncertainSchedule(inp)
            : Promise.resolve([])
      : undefined);
  let intervalMs = 120_000;
  return withSheetLinkPollRun(
    ctx,
    ctx.runningScheduleLinks,
    linkId,
    '正在执行中',
    '正在读取排贴表…',
    'schedule_poll_error',
    '排贴表轮询异常',
    () => ctx.nowFn() + intervalMs,
    async (activeLink) => {
      intervalMs = Math.max(1, activeLink.scheduleConfig?.pollIntervalMinutes ?? 2) * 60_000;
      if (!ctx.recoveredStuckLinks.has(activeLink.id)) {
        ctx.recoveredStuckLinks.add(activeLink.id);
        await ignoreError(
          resetStuckRowsForLink(ctx, activeLink.id, {
            onlyThisMachine: true,
            allowDuringPollSetup: true,
          }).then(() => undefined),
        );
      }
      const grid = await ctx.readGrid(activeLink.id, { force: true });
      const cols = resolveScheduleColumns(grid.headers);
      if (cols.pageId < 0 || cols.date < 0 || cols.status < 0 || cols.resourceCode < 0)
        failError(
          'SHEET_HEADER_MISSING',
          '排贴表缺少必填表头「发帖专页」「发帖日期」「资源编号」或「发布状态」',
          400,
        );
      const dueRows = await collectDueScheduleRows(ctx, activeLink, grid, cols, manualTrigger);
      if (!dueRows.length) {
        const summary = `检查完成，暂无到期可发的排贴任务（共 ${grid.rows.filter((r) => !r.isHintRow).length} 行）`;
        await ctx.repo.updateLinkRuntime(activeLink.id, {
          lastSyncedAt: ctx.nowFn(),
          lastSyncSummary: summary,
          activeJobText: '',
          nextPollAt: ctx.nowFn() + intervalMs,
        });
        return { summary };
      }
      const carrier = activeLink.scheduleConfig?.executionCarrier ?? 'browser';
      if (carrier === 'browser' && !ctx.deps.automation)
        throw new ProductError('SHEET_AUTOMATION_UNAVAILABLE', '发帖执行桥接未就绪', 503);
      if (carrier === 'bluestacks' && !ctx.deps.bluestacks)
        throw new ProductError('SHEET_BLUESTACKS_UNAVAILABLE', '蓝蝶模拟器发帖服务未就绪', 503);
      if (carrier === 'auto' && !ctx.deps.automation && !ctx.deps.bluestacks)
        throw new ProductError('SHEET_AUTOMATION_UNAVAILABLE', '发帖执行桥接未就绪', 503);
      let executedCount = 0;
      let totalPublishedPosts = 0;
      const recordHeadersCache = new Map<string, string[]>();
      const pageNameById = new Map(
        (await ctx.deps.groupBumper.state()).pages.map((p) => [p.id.toLowerCase(), p.name]),
      );
      try {
        for (let taskIdx = 0; taskIdx < dueRows.length; taskIdx++) {
          const task = dueRows[taskIdx];
          if (!task || ctx.cancelledLinks.has(activeLink.id)) break;
          const remainingQueued: GoogleSheetsQueuedJob[] = dueRows
            .slice(taskIdx + 1)
            .map((qTask, qOff) => {
              const qCode = qTask.existingResourceCode || `ROW-${qTask.row.rowNumber}`;
              const qPageName = pageNameById.get(qTask.pageId.toLowerCase()) || qTask.pageId;
              return {
                id: `sched:${activeLink.id}:${qCode}`,
                linkId: activeLink.id,
                kind: 'post_schedule',
                title: activeLink.title,
                carrier: carrier === 'bluestacks' ? 'bluestacks' : 'chrome',
                targetId: qTask.pageId,
                deviceLabel: qPageName,
                accountName: qPageName,
                status: '排队等待排贴执行',
                progress: `第 ${taskIdx + 2 + qOff}/${dueRows.length} 条`,
                resourceCode: qCode,
              };
            });
          setQueuedJobsForLink(ctx, activeLink.id, remainingQueued);
          const resourceCode = task.existingResourceCode || generateResourceCode(task.scheduledAt);
          const log = (level: 'info' | 'warn' | 'error', action: string, summary: string) =>
            logSheetEvent(ctx, activeLink.id, level, action, summary);
          const writeRow = (
            patch: Parameters<typeof updateScheduleRowByKey>[4],
            allowHint = false,
          ) =>
            updateScheduleRowByKey(
              ctx,
              activeLink,
              task.row.rowNumber,
              resourceCode,
              patch,
              cols,
              allowHint,
            );
          const failTask = (
            errorText: string,
            logAction: string,
            opts?: Parameters<typeof persistFailureWithRetry>[10] & {
              thumbnailUrl?: string | null;
              targetGroupCount?: number;
              logSummary?: string;
              write?: typeof writeRow;
            },
          ) =>
            persistFailureWithRetry(
              ctx,
              activeLink.id,
              task,
              resourceCode,
              opts?.thumbnailUrl !== undefined ? opts.thumbnailUrl : task.existingThumbnailUrl,
              opts?.targetGroupCount ?? task.prevPostedGroupIds.length,
              errorText,
              logAction,
              opts?.logSummary ?? `[${resourceCode}] ${errorText}`,
              opts?.write,
              opts,
            );
          const resolvedPageName = await resolvePageDisplayName(ctx, task.pageId, null);
          let matchedCarrier: 'browser' | 'bluestacks' | null = null;
          let executorId = '';
          let executorDeviceLabel = resolvedPageName;
          let executorAccountName = resolvedPageName;
          let wokeChromeFromOffline = false;
          let needsChromePageSwitch = false;
          let busyLabel: string | null = null;
          let riskLimitedMsg: string | null = null;
          if ((carrier === 'browser' || carrier === 'auto') && ctx.deps.automation) {
            const res = await findOrWakeProfileForPage(
              ctx,
              task.pageId,
              activeLink.id,
              activeLink.title,
              resolvedPageName,
              workboard,
            );
            if (res.status === 'found') {
              matchedCarrier = 'browser';
              executorId = res.profile.id;
              executorDeviceLabel = profileDisplayName(res.profile);
              executorAccountName = res.profile.account.name || resolvedPageName;
              wokeChromeFromOffline = res.wokeFromOffline;
              needsChromePageSwitch = res.needsPageSwitch;
            } else if (res.status === 'busy') busyLabel = res.label;
            else if (res.status === 'risk_limited') riskLimitedMsg = res.reason;
          }
          if (!matchedCarrier && (carrier === 'bluestacks' || carrier === 'auto')) {
            const res = await findBluestacksInstanceForPage(
              ctx,
              task.pageId,
              resolvedPageName,
              activeLink,
            );
            if (res.status === 'found') {
              matchedCarrier = 'bluestacks';
              executorId = res.instance.id;
              executorDeviceLabel = bluestacksDisplayTitle(res.instance);
              executorAccountName = res.instance.accountName || resolvedPageName;
            } else if (res.status === 'busy' && !busyLabel) busyLabel = res.label;
          }
          const makeSteps = (
            s1: GoogleSheetsActiveStep['status'],
            s2: GoogleSheetsActiveStep['status'],
            s3: GoogleSheetsActiveStep['status'],
          ): GoogleSheetsActiveStep[] => [
            { label: '抢占与准备素材', status: s1 },
            { label: '发布贴文', status: s2 },
            { label: '回写记录与状态', status: s3 },
          ];
          if (!matchedCarrier || !executorId) {
            if (busyLabel) {
              await log(
                'info',
                'schedule_executor_busy_defer',
                `[${resourceCode}] 专页 ${task.pageId} 对应执行端（${busyLabel}）正忙，顺延下一轮自动尝试`,
              );
            } else if (task.isAutoReconcile) {
              await reconcileScheduleTaskReadOnly({
                ctx,
                activeLink,
                task,
                taskIdx,
                totalDue: dueRows.length,
                resourceCode,
                resolvedCarrier: carrier === 'bluestacks' ? 'bluestacks' : 'browser',
                executorId: '',
                executorAccountName: resolvedPageName,
                needsChromePageSwitch: false,
                autoReconcileFn,
                recordHeadersCache,
                signal: new AbortController().signal,
                writeRow,
                log,
                makeSteps,
              });
            } else {
              const msg =
                riskLimitedMsg ??
                (carrier === 'bluestacks'
                  ? `未找到匹配专页 ${task.pageId} 的可用蓝蝶模拟器`
                  : carrier === 'auto'
                    ? `未找到专页 ${task.pageId} 对应的浏览器或蓝蝶模拟器`
                    : `未找到当前专页为 ${task.pageId} 的在线/可唤醒浏览器`);
              await failTask(
                msg,
                riskLimitedMsg ? 'schedule_risk_limit_blocked' : 'schedule_no_browser',
                {
                  write: writeRow,
                  allowHint: !task.existingResourceCode,
                  logLevel: 'warn',
                  statusText: `失败：${msg.slice(0, 48)}`,
                },
              );
            }
            continue;
          }
          let downloadedTempMediaPath: string | null = null;
          const resolvedCarrier = matchedCarrier;
          const telemetryCarrier: 'chrome' | 'bluestacks' =
            resolvedCarrier === 'bluestacks' ? 'bluestacks' : 'chrome';
          updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
            carrier: telemetryCarrier,
            deviceLabel: executorDeviceLabel,
            accountName: executorAccountName,
            state: 'queued',
            progress: `第 ${taskIdx + 1}/${dueRows.length} 条`,
            currentTarget: resolvedPageName,
            steps: makeSteps('pending', 'pending', 'pending'),
          });
          try {
            await runWithCarrierPermit(
              workboard,
              {
                carrierKind: resolvedCarrier,
                executorId,
                moduleId:
                  resolvedCarrier === 'bluestacks'
                    ? 'sheets-bluestacks-poster'
                    : 'sheets-chrome-poster',
                swallowWorkAbort: true,
              },
              async (signal) => {
                updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                  state: 'running',
                  steps: makeSteps('running', 'pending', 'pending'),
                });
                if (task.isAutoReconcile) {
                  await reconcileScheduleTaskReadOnly({
                    ctx,
                    activeLink,
                    task,
                    taskIdx,
                    totalDue: dueRows.length,
                    resourceCode,
                    resolvedCarrier,
                    executorId,
                    executorAccountName,
                    needsChromePageSwitch,
                    autoReconcileFn,
                    recordHeadersCache,
                    signal,
                    writeRow,
                    log,
                    makeSteps,
                  });
                  return;
                }
                const scheduleKey = `${activeLink.id}:${resourceCode}`;
                const uncertainForKey = ctx.uncertainGroupIdsByScheduleKey.get(scheduleKey);
                const targetList = await buildScheduleTargets(
                  ctx,
                  executorAccountName || task.pageId,
                  task.postTimeline && !task.prevTimelinePosted,
                  task.groupsSpecRaw,
                  task.extraCategory,
                  [...task.prevPostedGroupIds, ...(uncertainForKey ?? [])],
                );
                if (!targetList.length) {
                  if (uncertainForKey && uncertainForKey.size > 0) {
                    const hasPriorProgress =
                      task.prevTimelinePosted || task.prevPostedGroupIds.length > 0;
                    const totalWithUncertain =
                      task.prevPostedGroupIds.length + uncertainForKey.size;
                    const uncertainMsg = `待人工核对：含 ${uncertainForKey.size} 个未确认小组（已停止自动重试）`;
                    await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                      thumbnailUrl: task.existingThumbnailUrl,
                      status: hasPriorProgress ? 'partial' : 'failed',
                      targetGroupCount: totalWithUncertain,
                      errorMessage: uncertainMsg,
                      attemptCount: task.prevAttemptCount,
                      nextRetryAt: null,
                      lastError: uncertainMsg,
                    });
                    await writeRow(
                      {
                        resourceCode,
                        status: uncertainMsg,
                        ...(hasPriorProgress
                          ? {
                              postedGroupsCount: `'${task.prevPostedGroupIds.length}/${totalWithUncertain}`,
                            }
                          : {}),
                      },
                      !task.existingResourceCode,
                    );
                    await log(
                      'warn',
                      'schedule_uncertain_terminal',
                      `[${resourceCode}] ${uncertainMsg}`,
                    );
                    return;
                  }
                  await writeRow(
                    task.prevTimelinePosted || task.prevPostedGroupIds.length > 0
                      ? {
                          resourceCode,
                          status: '已完成',
                          postedGroupsCount: `'${task.prevPostedGroupIds.length}/${task.prevPostedGroupIds.length}`,
                        }
                      : {
                          resourceCode,
                          status: '失败：未匹配到可发布的目标小组（请检查小组表/类别或开启时间线）',
                        },
                    !task.existingResourceCode,
                  );
                  return;
                }
                if (resolvedCarrier === 'browser' && ctx.deps.checkDailyRiskLimit) {
                  const limitRes = await Promise.resolve(
                    ctx.deps.checkDailyRiskLimit(executorId, 'post'),
                  );
                  if (!limitRes.allowed) {
                    const limitReason = limitRes.reason ?? '今日已达浏览器发帖日限额，自动休眠保护';
                    await failTask(limitReason, 'schedule_risk_limit_blocked', {
                      write: writeRow,
                      allowHint: !task.existingResourceCode,
                      logLevel: 'warn',
                      forceTerminal: true,
                    });
                    return;
                  }
                }
                if (resolvedCarrier === 'browser' && needsChromePageSwitch) {
                  await switchChromeProfilePageIfNeeded(ctx, {
                    profileId: executorId,
                    needsPageSwitch: true,
                    targetPageId: task.pageId,
                    targetPageName: resolvedPageName,
                  });
                }
                const pcTag = ((await ctx.repo.getImageHostConfig()).defaultMachineName || '本机')
                  .trim()
                  .slice(0, 16);
                const runningClaimText = `${resolvedCarrier === 'bluestacks' ? '蓝蝶发布中' : '发布中'}(${pcTag}#${randomCodeSegment(4)})…`;
                try {
                  if (
                    !(await verifyScheduleClaim(
                      ctx,
                      activeLink,
                      task,
                      resourceCode,
                      runningClaimText,
                      cols,
                    ))
                  )
                    return;
                } catch (claimErr) {
                  const m = errMsg(claimErr);
                  await failTask(m, 'schedule_writeback_error', {
                    targetGroupCount: targetList.filter(
                      (t) => t.id !== PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                    ).length,
                    logSummary: `[${resourceCode}] 排贴抢占回写失败：${m}`,
                  });
                  return;
                }
                let localFilePath: string | null = null;
                let mediaKind: 'none' | 'image' | 'video' = 'none';
                let permanentThumbnailUrl = task.existingThumbnailUrl;
                await ctx.repo.updateLinkRuntime(activeLink.id, {
                  activeJobText: `准备素材 · ${resourceCode}`,
                });
                const mediaPreparer =
                  ctx.deps.prepareMaterialMedia ?? ctx.deps.automation?.prepareMaterialMedia;
                try {
                  if (task.mediaSource && mediaPreparer) {
                    const prep = await mediaPreparer(task.mediaSource);
                    localFilePath = prep.localFilePath;
                    mediaKind = prep.mediaKind;
                    if (prep.isTemporaryCache && prep.localFilePath)
                      downloadedTempMediaPath = prep.localFilePath;
                    if (!permanentThumbnailUrl && prep.thumbnailDataUrl) {
                      const up = await ctx.deps.imageHost
                        .uploadDataUrlOrUrl({
                          source: prep.thumbnailDataUrl,
                          filenameHint: `thumb-${resourceCode}`,
                        })
                        .catch(() => null);
                      if (up) permanentThumbnailUrl = up.remoteUrl;
                    }
                  }
                } catch (prepErr) {
                  const m = errMsg(prepErr);
                  await failTask(`素材准备失败：${m}`, 'schedule_media_error', {
                    thumbnailUrl: permanentThumbnailUrl,
                    targetGroupCount: targetList.filter(
                      (t) => t.id !== PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                    ).length,
                    write: writeRow,
                  });
                  return;
                }
                const groupTargetCount =
                  task.prevPostedGroupIds.length +
                  targetList.filter((t) => t.id !== PAGE_TIMELINE_SYNTHETIC_GROUP_ID).length;
                await writeRow({
                  resourceCode,
                  thumbnailFormula: permanentThumbnailUrl
                    ? toSheetsImageFormula(permanentThumbnailUrl)
                    : undefined,
                  status: runningClaimText,
                  postedGroupsCount: `'${task.prevPostedGroupIds.length}/${groupTargetCount}`,
                });
                await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                  thumbnailUrl: permanentThumbnailUrl,
                  status: 'running',
                  targetGroupCount: groupTargetCount,
                });
                updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                  progress: `第 ${taskIdx + 1}/${dueRows.length} 条 · ${task.prevPostedGroupIds.length}/${groupTargetCount} 组`,
                  steps: makeSteps('done', 'running', 'pending'),
                });
                const material: PosterMaterial = {
                  id: resourceCode,
                  caption: task.caption,
                  mediaSource: task.mediaSource,
                  mediaKind,
                  background: 'plain',
                  aiLabel: task.aiLabel,
                  localFilePath,
                  hasThumbnail: Boolean(permanentThumbnailUrl),
                  cacheStatus: 'ready',
                  cacheError: null,
                  selected: true,
                  sortOrder: 0,
                  usedCount: 0,
                  createdAt: ctx.nowFn(),
                  updatedAt: ctx.nowFn(),
                };
                const postedGroupIds = [...task.prevPostedGroupIds];
                let timelinePosted = task.prevTimelinePosted;
                const pageName = await resolvePageDisplayName(
                  ctx,
                  task.pageId,
                  executorAccountName,
                );
                let wokeRecordsThisTask = false;
                const recordCarrier = resolvedCarrier === 'bluestacks' ? 'bluestacks' : 'browser';
                const handleStatus = (text: string) =>
                  reportCarrierJobStatus(
                    ctx,
                    activeLink.id,
                    executorId,
                    `[${resourceCode}] ${text}`,
                    text,
                  );
                const handlePosted = async (postLog: PosterLog, isTimeline: boolean) => {
                  totalPublishedPosts++;
                  if (isTimeline) timelinePosted = true;
                  else postedGroupIds.push(postLog.groupId);
                  updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                    progress: `第 ${taskIdx + 1}/${dueRows.length} 条 · ${postedGroupIds.length}/${groupTargetCount} 组${timelinePosted ? '+时间线' : ''}`,
                    currentTarget: isTimeline ? '专页时间线' : postLog.groupName,
                  });
                  await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                    thumbnailUrl: permanentThumbnailUrl,
                    status: 'running',
                    timelinePosted,
                    postedGroupIds,
                    targetGroupCount: groupTargetCount,
                  });
                  wokeRecordsThisTask = await recordConfirmedSchedulePost({
                    ctx,
                    activeLink,
                    task,
                    resourceCode,
                    recordCarrier,
                    executorId,
                    executorAccountName,
                    pageName,
                    thumbnailUrl: permanentThumbnailUrl,
                    postId: postLog.postId,
                    postUrl: postLog.postUrl ?? '',
                    groupId: postLog.groupId,
                    groupName: postLog.groupName,
                    isTimeline,
                    postedAt: postLog.postedAt,
                    sourceLogId: postLog.id,
                    accountId: postLog.accountId ?? '',
                    recordHeadersCache,
                    wokeRecordsThisTask,
                    log,
                  });
                  await writeRow({
                    postedGroupsCount: `'${postedGroupIds.length}/${groupTargetCount}`,
                  }).catch(() => {});
                };
                let result: {
                  postedCount: number;
                  timelinePosted: boolean;
                  error?: string;
                  uncertainTargets?: Array<{
                    isTimeline: boolean;
                    groupId: string;
                    groupName: string;
                    reason: string;
                  }>;
                  failureRecorded?: boolean;
                };
                try {
                  if (resolvedCarrier === 'bluestacks' && ctx.deps.bluestacks) {
                    const bsSvc = ctx.deps.bluestacks;
                    result = await runWithLinkedBluestacksAbort(
                      ctx,
                      executorId,
                      signal,
                      (bsSignal) =>
                        bsSvc.runDirectPosterForSheet({
                          instanceId: executorId,
                          targetPageId: task.pageId,
                          targetPageName: pageName,
                          material,
                          targets: targetList,
                          closeOnFinish:
                            activeLink.scheduleConfig?.closeBluestacksOnFinish !== false,
                          signal: bsSignal,
                          onStatus: handleStatus,
                          onPosted: handlePosted,
                        }),
                    );
                  } else if (ctx.deps.automation) {
                    result = await ctx.deps.automation.publishScheduledMaterial({
                      profileId: executorId,
                      material,
                      targets: targetList,
                      targetPageId: task.pageId,
                      targetPageName: pageName,
                      cancelled: () =>
                        isCarrierExecutionCancelled(ctx, activeLink.id, executorId, signal),
                      onStatus: handleStatus,
                      onPosted: handlePosted,
                    });
                  } else
                    result = { postedCount: 0, timelinePosted: false, error: '发帖执行器未就绪' };
                } catch (pubErr) {
                  result = { postedCount: 0, timelinePosted, error: errMsg(pubErr) };
                }
                executedCount++;
                const uncertainTargets = result.uncertainTargets ?? [];
                let hasTimelineUncertain = false;
                if (uncertainTargets.length > 0) {
                  let set = ctx.uncertainGroupIdsByScheduleKey.get(scheduleKey);
                  if (!set) {
                    set = new Set<string>();
                    ctx.uncertainGroupIdsByScheduleKey.set(scheduleKey, set);
                  }
                  for (const u of uncertainTargets) {
                    if (u.isTimeline || u.groupId === PAGE_TIMELINE_SYNTHETIC_GROUP_ID) {
                      hasTimelineUncertain = true;
                    } else if (u.groupId.trim()) {
                      set.add(u.groupId.trim().toLowerCase());
                    }
                  }
                }
                const uncertainCount =
                  ctx.uncertainGroupIdsByScheduleKey.get(scheduleKey)?.size ?? 0;
                const allOk =
                  (!task.postTimeline || timelinePosted) &&
                  postedGroupIds.length >= groupTargetCount &&
                  !result.error &&
                  uncertainTargets.length === 0;
                const hasProgress = timelinePosted || postedGroupIds.length > 0;
                const firstUncertainReason = uncertainTargets[0]?.reason ?? '';
                const errDetailRaw = result.error || firstUncertainReason || '未发布成功';
                const errDetail = formatReadableErrorReason(errDetailRaw, 120) || errDetailRaw;
                const allRemainingUncertain =
                  uncertainTargets.length > 0 &&
                  (!task.postTimeline || timelinePosted || hasTimelineUncertain) &&
                  postedGroupIds.length + uncertainCount >= groupTargetCount;
                const isUncertainFailure =
                  !allOk &&
                  (hasTimelineUncertain ||
                    isUncertainAutomationError(errDetailRaw) ||
                    allRemainingUncertain);
                const shouldDeferToAutoReconcile =
                  isUncertainFailure && Boolean(autoReconcileFn) && !task.hasAttemptedAutoReconcile;
                if (shouldDeferToAutoReconcile) {
                  const markerTargets =
                    uncertainTargets.length > 0
                      ? uncertainTargets.map((u) => ({
                          isTimeline:
                            u.isTimeline || u.groupId === PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                          groupId: u.groupId,
                          groupName: u.groupName,
                        }))
                      : targetList
                          .filter((t) =>
                            t.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID
                              ? !timelinePosted
                              : !postedGroupIds.includes(t.id),
                          )
                          .map((t) => ({
                            isTimeline: t.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
                            groupId: t.id,
                            groupName: t.name,
                          }));
                  const reconcileMarker = serializeAutoReconcileMarker({
                    reason: formatReadableErrorReason(errDetailRaw, 80),
                    targets: markerTargets,
                  });
                  const reconcileDelayMs = Math.max(
                    0,
                    options?.autoReconcileDelayMs ?? SCHEDULE_AUTO_RECONCILE_DELAY_MS,
                  );
                  const reconcileLabel = hasProgress
                    ? `自动复核中(小组${postedGroupIds.length}/${groupTargetCount})`
                    : '自动复核中(待只读核验)';
                  await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                    thumbnailUrl: permanentThumbnailUrl,
                    status: hasProgress ? 'partial' : 'pending',
                    timelinePosted,
                    postedGroupIds,
                    targetGroupCount: groupTargetCount,
                    errorMessage: '自动复核中：待只读二次核验发布结果',
                    attemptCount: task.prevAttemptCount,
                    nextRetryAt: ctx.nowFn() + reconcileDelayMs,
                    lastError: reconcileMarker,
                  });
                  updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                    progress: `第 ${taskIdx + 1}/${dueRows.length} 条 · ${postedGroupIds.length}/${groupTargetCount} 组 · 自动复核中`,
                    steps: makeSteps('done', 'running', 'done'),
                  });
                  await writeRow({
                    resourceCode,
                    status: reconcileLabel,
                    postedGroupsCount: `'${postedGroupIds.length}/${groupTargetCount}`,
                  }).catch(() => {});
                  await log(
                    'info',
                    'schedule_auto_reconcile_scheduled',
                    `[${resourceCode}] 检测到不确定结果（${formatReadableErrorReason(errDetailRaw, 60)}），已排期 ${Math.round(reconcileDelayMs / 1000)}s 后单次只读自动复核`,
                  );
                  return;
                }
                const retryPlan = allOk
                  ? null
                  : isUncertainFailure
                    ? {
                        terminal: true,
                        status: (hasProgress ? 'partial' : 'failed') as 'partial' | 'failed',
                        attemptCount: Math.max(0, task.prevAttemptCount) + 1,
                        nextRetryAt: null,
                        delayMs: 0,
                        sheetStatus: `待人工核对：${formatReadableErrorReason(errDetailRaw, 44)}`,
                      }
                    : computeScheduleRetryState(
                        task.prevAttemptCount,
                        errDetailRaw,
                        ctx.nowFn(),
                        hasProgress,
                      );
                const finalStatus = allOk
                  ? ('completed' as const)
                  : (retryPlan?.status ?? 'failed');
                const finalLabel = allOk
                  ? '已完成'
                  : isUncertainFailure
                    ? hasProgress
                      ? `待人工核对(${task.postTimeline ? (timelinePosted ? '时间线已发·' : '时间线未发·') : ''}小组${postedGroupIds.length}/${groupTargetCount}·${formatReadableErrorReason(errDetailRaw, 26)})`
                      : (retryPlan?.sheetStatus ??
                        `待人工核对：${formatReadableErrorReason(errDetailRaw, 44)}`)
                    : hasProgress
                      ? retryPlan && !retryPlan.terminal
                        ? `待重试(${retryPlan.attemptCount}/${3}·时间线${timelinePosted ? '已发' : '未发'}·小组${postedGroupIds.length}/${groupTargetCount})`
                        : `部分完成(${task.postTimeline ? (timelinePosted ? '时间线已发·' : '时间线未发·') : ''}小组${postedGroupIds.length}/${groupTargetCount}${errDetail ? `·${errDetail.slice(0, 26)}` : ''})`
                      : (retryPlan?.sheetStatus ?? `失败：${errDetail.slice(0, 48)}`);
                const normErr = normalizeAutomationError(errDetailRaw);
                const isCancelled = isCarrierExecutionCancelled(
                  ctx,
                  activeLink.id,
                  executorId,
                  signal,
                );
                if (
                  !allOk &&
                  !hasProgress &&
                  retryPlan?.terminal &&
                  !result.failureRecorded &&
                  normErr.category !== 'risk_limit' &&
                  !isCancelled
                ) {
                  void ignoreError(
                    ctx.deps.postBumpRecords?.insert({
                      recordType: 'post',
                      carrier: recordCarrier,
                      status: 'failed',
                      profileId: executorId,
                      accountName: executorAccountName,
                      pageId: task.pageId,
                      pageName,
                      captionPreview: formatPosterCaptionPreview(task.caption),
                      errorReason: errDetail,
                    }),
                  );
                }
                const progressBase = {
                  thumbnailUrl: permanentThumbnailUrl,
                  status: finalStatus,
                  timelinePosted,
                  postedGroupIds,
                  targetGroupCount: groupTargetCount,
                };
                await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                  ...progressBase,
                  errorMessage: allOk ? null : errDetail,
                  attemptCount: allOk ? 0 : (retryPlan?.attemptCount ?? task.prevAttemptCount + 1),
                  nextRetryAt: allOk ? null : (retryPlan?.nextRetryAt ?? null),
                  lastError: allOk ? null : errDetail,
                });
                updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                  progress: `第 ${taskIdx + 1}/${dueRows.length} 条 · ${postedGroupIds.length}/${groupTargetCount} 组`,
                  steps: makeSteps('done', allOk ? 'done' : 'failed', 'running'),
                });
                try {
                  await writeRow({
                    resourceCode,
                    status: finalLabel,
                    postedGroupsCount: `'${postedGroupIds.length}/${groupTargetCount}`,
                  });
                } catch (wbErr) {
                  const wbMsg = errMsg(wbErr);
                  await saveScheduleProgress(ctx, activeLink.id, task, resourceCode, {
                    ...progressBase,
                    errorMessage: wbMsg,
                    attemptCount: retryPlan?.attemptCount ?? task.prevAttemptCount,
                    nextRetryAt: retryPlan?.nextRetryAt ?? null,
                    lastError: `回写状态失败：${wbMsg}`,
                  });
                  await log(
                    'error',
                    'schedule_writeback_error',
                    `[${resourceCode}] 回写排贴状态失败：${wbMsg}`,
                  );
                  throw wbErr;
                }
                await log(
                  finalStatus === 'failed' ? 'error' : 'info',
                  'schedule_publish_done',
                  `${resolvedCarrier === 'bluestacks' ? '[蓝蝶] ' : ''}[${resourceCode}] ${finalLabel}（时间线：${timelinePosted ? '已发' : '未发'}，小组：${postedGroupIds.length}/${groupTargetCount}）`,
                );
                updateActiveProfileTelemetry(ctx, executorId, activeLink.id, {
                  steps: makeSteps('done', allOk ? 'done' : 'failed', 'done'),
                });
              },
            );
          } finally {
            const mediaCleaner =
              ctx.deps.cleanupPreparedMedia ?? ctx.deps.automation?.cleanupPreparedMedia;
            if (downloadedTempMediaPath && mediaCleaner)
              await mediaCleaner(downloadedTempMediaPath).catch(() => {});
            releaseProfile(ctx, executorId, activeLink.id);
            await closeOfflineBrowserIfNeeded(
              ctx,
              executorId,
              wokeChromeFromOffline && resolvedCarrier === 'browser',
            );
          }
        }
      } finally {
        setQueuedJobsForLink(ctx, activeLink.id, []);
      }
      const summary = `本轮处理 ${executedCount} 条排贴任务，成功发布 ${totalPublishedPosts} 篇贴文`;
      await ctx.repo.updateLinkRuntime(activeLink.id, {
        lastSyncedAt: ctx.nowFn(),
        lastSyncSummary: summary,
        activeJobText: '',
        lastError: null,
        nextPollAt: ctx.nowFn() + intervalMs,
      });
      return { summary };
    },
  );
}
