import { ProductError } from '../../domain/workspace.js';
import {
  formatReadableErrorReason,
  normalizeAutomationError,
} from '../../shared/automation-errors.js';
import { bluestacksDisplayTitle } from '../../shared/bluestacks.js';
import { profileDisplayName } from '../../shared/contracts.js';
import {
  inferBumperSourceMode,
  isDirectFacebookPostUrl,
  nextTieredPollingState,
  resolveEffectiveInstanceIds,
  resolveRecordColumns,
  type GoogleSheetLink,
  type GoogleSheetsActiveStep,
  type GoogleSheetsQueuedJob,
  type PostRecordsSheetConfig,
} from '../../shared/google-sheets.js';
import type {
  DirectPostBumpItem,
  LiveDirectBumpConfig,
  SheetRecordPostPortRecord,
} from '../google-sheets-ports.js';
import { errMsg, recordPostBumpFailure, sortTargetsOnlineFirst } from '../module-worker-pool.js';
import { type Workboard, createTestWorkboard, isWorkAbortError } from '../workboard.js';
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
  releaseProfile,
  resolveBoundBluestacksInstances,
  resolveBoundBumperProfiles,
  runSerializedRecordWrite,
  setQueuedJobsForLink,
  tryClaimProfile,
  updateActiveProfileTelemetry,
  type GoogleSheetsContext,
} from './gs-context-and-library.js';
import {
  buildRecordFromRow,
  collectDueMetricsForLink,
  ensureMachineColumnAndWriteCells,
  resolveRecordRowIdentity,
  writeBatchRecordCellsByKey,
  type SheetCellUpdateEntry,
} from './gs-metrics-collector.js';
type PendingBumpEntry = {
  item: DirectPostBumpItem;
  postKind: 'group' | 'page';
  rowNumber: number;
  record: SheetRecordPostPortRecord;
};
const POST_UNAVAILABLE_RE = /content_unavailable|无法查看|不可用|已删除/i;
const WORKER_NAV_SKIP_RE = /no_action_bar|home_tab_bar/i;
const SKIP_IGNORE_RE = /日限额|操作上限|单号顶贴上限|单帖顶贴上限/i;
/** Tracks post-level unavailability confirmations (2+ workers -> 6h global cooldown) and per-worker skip backoff (30m -> 2h). */
export function recordPostSkipCooldown(
  ctx: GoogleSheetsContext,
  linkId: string,
  workerId: string,
  postCode: string,
  reason: string,
): { globalCooled: boolean; workerCooldownMs: number; isNavBarFailure: boolean } {
  const r = reason.trim();
  if (!postCode.trim() || !r || SKIP_IGNORE_RE.test(r)) {
    return { globalCooled: false, workerCooldownMs: 0, isNavBarFailure: false };
  }
  const now = ctx.nowFn();
  if (POST_UNAVAILABLE_RE.test(r)) {
    const key = `${linkId}:${postCode}`;
    let entry = ctx.unavailablePostConfirmations.get(key);
    if (!entry) {
      entry = { workers: new Set<string>(), cooledUntil: 0 };
      ctx.unavailablePostConfirmations.set(key, entry);
    }
    entry.workers.add(workerId);
    const globalCooled = entry.workers.size >= 2;
    if (globalCooled) entry.cooledUntil = now + 6 * 3_600_000;
    return { globalCooled, workerCooldownMs: 0, isNavBarFailure: false };
  }
  const wKey = `${workerId}:${postCode}`;
  const prev = ctx.workerPostSkipCooldown.get(wKey);
  const nextCount = (prev?.count ?? 0) + 1;
  const workerCooldownMs = nextCount >= 2 ? 2 * 3_600_000 : 30 * 60_000;
  ctx.workerPostSkipCooldown.set(wKey, { count: nextCount, until: now + workerCooldownMs });
  return { globalCooled: false, workerCooldownMs, isNavBarFailure: WORKER_NAV_SKIP_RE.test(r) };
}
function createBumpWritebackManager(
  ctx: GoogleSheetsContext,
  activeLink: GoogleSheetLink,
  machineColIndex: number,
  cols: ReturnType<typeof resolveRecordColumns>,
  initialCells: readonly SheetCellUpdateEntry[],
) {
  const pending = new Map<string, SheetCellUpdateEntry>(initialCells.map((c) => [c.postCode, c]));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tail: Promise<void> = Promise.resolve();
  const flushNow = (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    return (tail = tail.then(async () => {
      if (!pending.size) return;
      const batch = [...pending.values()];
      pending.clear();
      try {
        await writeBatchRecordCellsByKey(ctx, activeLink, machineColIndex, batch, cols);
      } catch (err) {
        for (const item of batch) if (!pending.has(item.postCode)) pending.set(item.postCode, item);
        await logSheetEvent(
          ctx,
          activeLink.id,
          'warn',
          'records_bump_writeback_retry',
          `批量回写顶贴计数暂时失败（${batch.length} 条），将在本轮结束时重试：${errMsg(err)}`,
        );
      }
    }));
  };
  const schedule = (entry: SheetCellUpdateEntry) => {
    pending.set(entry.postCode, entry);
    if (pending.size >= 25) return void flushNow();
    if (!timer) {
      timer = setTimeout(() => ((timer = null), void flushNow()), 2500);
      timer.unref?.();
    }
  };
  return { flushNow, schedule };
}
export async function runRecordsPoll(
  ctx: GoogleSheetsContext,
  linkId: string,
  workboard: Workboard = createTestWorkboard(),
): Promise<{ summary: string }> {
  let semiActiveFallbackMin = 10;
  return withSheetLinkPollRun(
    ctx,
    ctx.runningRecordLinks,
    linkId,
    '正在检查中',
    '正在扫描发帖记录表…',
    'records_poll_error',
    '发帖记录监听异常',
    () => ctx.nowFn() + semiActiveFallbackMin * 60_000,
    async (activeLink) => {
      const cfg = activeLink.recordsConfig;
      if (!cfg) throw new ProductError('SHEET_CONFIG_MISSING', '发帖记录表缺少配置', 400);
      semiActiveFallbackMin = Math.max(2, cfg.semiActivePollMinutes);
      const grid = await ctx.readGrid(activeLink.id, { force: true });
      const cols = resolveRecordColumns(grid.headers, cfg.machineName);
      if (cols.postUrl < 0)
        throw new ProductError('SHEET_HEADER_MISSING', '发帖记录表第一行未找到「贴文链接」列', 400);
      const knownByCode = new Map(
        (await ctx.repo.listRecordPosts(activeLink.id)).map((r) => [r.postCode, r]),
      );
      let newlyDiscoveredCount = 0;
      const pendingBumpPosts: PendingBumpEntry[] = [];
      const reconcileBumpCells: SheetCellUpdateEntry[] = [];
      const log = (level: 'info' | 'warn' | 'error', action: string, summary: string) =>
        logSheetEvent(ctx, activeLink.id, level, action, summary);
      for (const row of grid.rows) {
        if (row.isHintRow) continue;
        const { postUrl, postId, postCode } = resolveRecordRowIdentity(row, cols);
        const hasExplicitCode =
          cols.postCode >= 0 && Boolean((row.displayValues[cols.postCode] ?? '').trim());
        if (!postUrl.startsWith('http') && (!hasExplicitCode || !postCode)) continue;
        const existing = knownByCode.get(postCode) ?? null;
        const rawCnt =
          cols.machineColumn >= 0 ? (row.displayValues[cols.machineColumn] ?? '').trim() : '';
        const sheetMachineCount = /^\d+$/.test(rawCnt) ? Number(rawCnt) : 0;
        const record = buildRecordFromRow(
          ctx,
          activeLink.id,
          row,
          cols,
          postCode,
          postUrl,
          postId,
          existing,
        );
        if (!existing) newlyDiscoveredCount++;
        await ctx.repo.upsertRecordPost(record);
        knownByCode.set(postCode, record);
        if (record.localBumpedCount > sheetMachineCount)
          reconcileBumpCells.push({ postCode, postUrl, value: String(record.localBumpedCount) });
        if (!isDirectFacebookPostUrl(postUrl)) continue;
        const now = ctx.nowFn();
        const unavail = ctx.unavailablePostConfirmations.get(`${activeLink.id}:${postCode}`);
        if (unavail && unavail.cooledUntil > now) continue;
        const postKind = inferBumperSourceMode({
          groupId: record.groupId,
          pageId: record.pageId,
          postUrl,
        });
        const effSettings = cfg.bumperSettings;
        const ageHours = record.postedAtMs ? (now - record.postedAtMs) / 3_600_000 : 0;
        if (
          ageHours <= Math.max(1, effSettings.maxPostAgeHours) &&
          record.localBumpedCount < effSettings.maxLikesPerPost
        ) {
          pendingBumpPosts.push({
            rowNumber: row.rowNumber,
            postKind,
            record,
            item: {
              postCode,
              postUrl,
              postId,
              groupId: record.groupId,
              groupName: record.groupName,
              pageId: record.pageId,
              pageName: record.pageName,
            },
          });
        }
      }
      const effectiveBsIds = resolveEffectiveInstanceIds(
        cfg.bumperBluestacksIds,
        cfg.selectedInstanceIds,
      );
      const [bumperProfiles, bumperBluestacks] = await Promise.all([
        resolveBoundBumperProfiles(
          ctx,
          cfg.bumperProfileGroupIds,
          cfg.bumperProfileIds,
          Boolean(ctx.deps.profileLifecycle),
          Boolean(cfg.includeUngrouped),
        ),
        resolveBoundBluestacksInstances(ctx, cfg.bumperBluestacksFolderIds, effectiveBsIds),
      ]);
      let totalBumpsThisRound = 0;
      const hasChromeWorkers = bumperProfiles.length > 0 && Boolean(ctx.deps.automation);
      const hasBsWorkers = bumperBluestacks.length > 0 && Boolean(ctx.deps.bluestacks);
      if (pendingBumpPosts.length && !hasChromeWorkers && !hasBsWorkers) {
        const hasAnyBound =
          Boolean(cfg.includeUngrouped) ||
          cfg.bumperProfileGroupIds.length > 0 ||
          cfg.bumperProfileIds.length > 0 ||
          cfg.bumperBluestacksFolderIds.length > 0 ||
          effectiveBsIds.length > 0;
        await log(
          'warn',
          'records_no_workers',
          hasAnyBound
            ? `发现 ${pendingBumpPosts.length} 条待顶贴，但所选顶贴账号组暂无在线或可唤醒的浏览器/蓝蝶`
            : `发现 ${pendingBumpPosts.length} 条待顶贴，但尚未在顶栏「选择顶贴账号组」中绑定任何浏览器或蓝蝶分组`,
        );
      }
      if (
        reconcileBumpCells.length &&
        !(pendingBumpPosts.length && (hasChromeWorkers || hasBsWorkers))
      ) {
        await ensureMachineColumnAndWriteCells(
          ctx,
          activeLink,
          grid.headers,
          cfg.machineName,
          cols,
          reconcileBumpCells,
        ).catch(() => {});
      }
      if (pendingBumpPosts.length && (hasChromeWorkers || hasBsWorkers)) {
        const machineColIndex = await ensureMachineColumnAndWriteCells(
          ctx,
          activeLink,
          grid.headers,
          cfg.machineName,
          cols,
          [],
        );
        const reservedByPostCode = new Map<string, number>();
        const readLatestLinkState = async (): Promise<{
          enabled: boolean;
          recordsConfig: PostRecordsSheetConfig;
        }> => {
          const latest = await Promise.resolve(ctx.repo.getLink(activeLink.id)).catch(() => null);
          return {
            enabled: latest
              ? latest.enabled && Boolean(latest.recordsConfig?.enabled)
              : cfg.enabled,
            recordsConfig: latest?.recordsConfig ?? cfg,
          };
        };
        const buildLiveDirectConfig = async (): Promise<LiveDirectBumpConfig | null> => {
          const { enabled, recordsConfig: liveCfg } = await readLatestLinkState();
          return {
            enabled,
            settings: liveCfg.bumperSettings,
            groupBumpMode: liveCfg.groupBumpMode,
            groupFallbackToDirect: liveCfg.groupFallbackToDirect,
            pageBumpMode: liveCfg.pageBumpMode,
            pageFallbackToDirect: liveCfg.pageFallbackToDirect,
            commentPool: [...liveCfg.commentPool],
            isPostStillNeeded: async (postCode) => {
              if (!postCode) return true;
              const freshRec = await Promise.resolve(
                ctx.repo.getRecordPost(activeLink.id, postCode),
              ).catch(() => null);
              if (!freshRec) return true;
              return freshRec.localBumpedCount < liveCfg.bumperSettings.maxLikesPerPost;
            },
          };
        };
        const consumeComment = async (usedComment: string): Promise<void> => {
          if (!usedComment) return;
          await runSerializedRecordWrite(ctx, `${activeLink.id}:comment-pool`, async () => {
            const { recordsConfig: liveCfg } = await readLatestLinkState();
            if (!liveCfg.bumperSettings.consumeCommentOnUse) return;
            const livePool = [...liveCfg.commentPool];
            const idx = livePool.indexOf(usedComment);
            if (idx >= 0) {
              const nextPool = [...livePool.slice(0, idx), ...livePool.slice(idx + 1)];
              await ctx.repo.updateLink({
                id: activeLink.id,
                recordsConfig: { commentPool: nextPool },
              });
            }
          });
        };
        const writeback = createBumpWritebackManager(
          ctx,
          activeLink,
          machineColIndex,
          cols,
          reconcileBumpCells,
        );
        const recordPostBumpOutcome = (workerId: string, postCode: string, postUrl: string) =>
          runSerializedRecordWrite(ctx, `${activeLink.id}:${postCode}`, async () => {
            totalBumpsThisRound++;
            const memEntry = pendingBumpPosts.find((t) => t.item.postCode === postCode);
            const cur = (await ctx.repo.getRecordPost(activeLink.id, postCode)) ?? memEntry?.record;
            if (!cur) return;
            const nextProfiles = [...new Set([...cur.bumpedProfileIds, workerId])];
            const nextCount = Math.max(cur.localBumpedCount + 1, nextProfiles.length);
            const updated = {
              ...cur,
              localBumpedCount: nextCount,
              bumpedProfileIds: nextProfiles,
              updatedAt: ctx.nowFn(),
            };
            await ctx.repo.upsertRecordPost(updated);
            if (memEntry) memEntry.record = updated;
            const curRes = reservedByPostCode.get(postCode) ?? 0;
            if (curRes > 0) reservedByPostCode.set(postCode, curRes - 1);
            writeback.schedule({
              postCode,
              postUrl,
              value: String(nextCount),
              hintRowNumber: memEntry?.rowNumber,
            });
          });
        const poolPromises: Promise<void>[] = [];
        const queuedJobsById = new Map<string, GoogleSheetsQueuedJob>();
        const syncRecordsQueuedJobs = () =>
          setQueuedJobsForLink(ctx, activeLink.id, [...queuedJobsById.values()]);
        const makeBumpSteps = (
          s1: GoogleSheetsActiveStep['status'],
          s2: GoogleSheetsActiveStep['status'],
          s3: GoogleSheetsActiveStep['status'],
          bumpLabel = '执行顶贴',
        ): GoogleSheetsActiveStep[] => [
          { label: '设备就绪', status: s1 },
          { label: bumpLabel, status: s2 },
          { label: '回写表格计数', status: s3 },
        ];
        const enqueueCarrierPool = <T extends { id: string }>(
          items: readonly T[],
          carrierKind: 'browser' | 'bluestacks',
          prepStatus: string,
          describeItem: (item: T) => { deviceLabel: string; accountName?: string },
          execute: (
            item: T,
            todo: PendingBumpEntry[],
            bumped: Set<string>,
            signal: AbortSignal,
            liveCfg: PostRecordsSheetConfig,
          ) => Promise<void>,
          onError: (item: T, todo: PendingBumpEntry[], err: unknown) => Promise<void>,
          onOfflineClose: (item: T) => Promise<void>,
        ) => {
          const pool = workboard.createPool(items, (item) => item.id);
          for (const item of items) {
            const desc = describeItem(item);
            queuedJobsById.set(item.id, {
              id: `rec:${activeLink.id}:${item.id}`,
              linkId: activeLink.id,
              kind: 'post_records',
              title: activeLink.title,
              carrier: carrierKind === 'bluestacks' ? 'bluestacks' : 'chrome',
              targetId: item.id,
              deviceLabel: desc.deviceLabel,
              accountName: desc.accountName,
              status: '排队等待顶贴槽位',
              progress: `0/${pendingBumpPosts.length} 贴`,
            });
          }
          syncRecordsQueuedJobs();
          let latestLiveCfg: PostRecordsSheetConfig = cfg;
          let liveDisabled = false;
          let activeWorkers = 0;
          const getDynamicCap = () =>
            carrierKind === 'bluestacks'
              ? Math.max(1, workboard.bluestacksPermits.max)
              : Math.min(
                  Math.max(1, workboard.browserPermits.max),
                  Math.max(1, latestLiveCfg.bumperSettings.maxConcurrentProfiles),
                );
          const poolWork = (async () => {
            let unsub = () => {};
            try {
              await new Promise<void>((resolve, reject) => {
                let settled = false;
                let pumpPoolWorkers = () => {};
                const maybeFinish = () => {
                  if (settled) return;
                  if (
                    activeWorkers === 0 &&
                    (pool.remainingCount() === 0 ||
                      liveDisabled ||
                      ctx.cancelledLinks.has(activeLink.id))
                  ) {
                    settled = true;
                    resolve();
                  }
                };
                const runWorkerLoop = async () => {
                  try {
                    for (;;) {
                      if (
                        liveDisabled ||
                        ctx.cancelledLinks.has(activeLink.id) ||
                        activeWorkers > getDynamicCap()
                      )
                        return;
                      const item = pool.claimNext();
                      if (!item) return;
                      queuedJobsById.delete(item.id);
                      syncRecordsQueuedJobs();
                      const { enabled: liveEnabled, recordsConfig: liveCfg } =
                        await readLatestLinkState();
                      latestLiveCfg = liveCfg;
                      if (!liveEnabled) {
                        liveDisabled = true;
                        return;
                      }
                      pumpPoolWorkers();
                      const desc = describeItem(item);
                      if (
                        !(await tryClaimProfile(ctx, item.id, {
                          linkId: activeLink.id,
                          kind: 'post_records',
                          title: activeLink.title,
                          status: prepStatus,
                          carrier: carrierKind === 'bluestacks' ? 'bluestacks' : 'chrome',
                          deviceLabel: desc.deviceLabel,
                          accountName: desc.accountName,
                          state: 'queued',
                          steps: makeBumpSteps('pending', 'pending', 'pending'),
                        }))
                      )
                        continue;
                      const now = ctx.nowFn();
                      const todo = pendingBumpPosts.filter((entry) => {
                        if (entry.record.bumpedProfileIds.includes(item.id)) return false;
                        const unavail = ctx.unavailablePostConfirmations.get(
                          `${activeLink.id}:${entry.item.postCode}`,
                        );
                        if (unavail && unavail.cooledUntil > now) return false;
                        const skipCooldown = ctx.workerPostSkipCooldown.get(
                          `${item.id}:${entry.item.postCode}`,
                        );
                        if (skipCooldown && skipCooldown.until > now) return false;
                        const effSettings = liveCfg.bumperSettings;
                        const inflight = reservedByPostCode.get(entry.item.postCode) ?? 0;
                        if (entry.record.localBumpedCount + inflight >= effSettings.maxLikesPerPost)
                          return false;
                        reservedByPostCode.set(entry.item.postCode, inflight + 1);
                        return true;
                      });
                      if (!todo.length) {
                        releaseProfile(ctx, item.id, activeLink.id);
                        continue;
                      }
                      updateActiveProfileTelemetry(ctx, item.id, activeLink.id, {
                        progress: `0/${todo.length} 贴`,
                        currentTarget: todo[0]?.item.postCode,
                        steps: makeBumpSteps(
                          'running',
                          'pending',
                          'pending',
                          `执行顶贴 (0/${todo.length})`,
                        ),
                      });
                      const bumped = new Set<string>();
                      try {
                        await runWithCarrierPermit(
                          workboard,
                          {
                            carrierKind,
                            executorId: item.id,
                            moduleId:
                              carrierKind === 'bluestacks'
                                ? 'sheets-bluestacks-bumper'
                                : 'sheets-chrome-bumper',
                          },
                          async (signal) => {
                            updateActiveProfileTelemetry(ctx, item.id, activeLink.id, {
                              state: 'running',
                              steps: makeBumpSteps(
                                'done',
                                'running',
                                'pending',
                                `执行顶贴 (0/${todo.length})`,
                              ),
                            });
                            await execute(item, todo, bumped, signal, liveCfg);
                            updateActiveProfileTelemetry(ctx, item.id, activeLink.id, {
                              steps: makeBumpSteps(
                                'done',
                                'done',
                                'done',
                                `执行顶贴 (${bumped.size}/${todo.length})`,
                              ),
                            });
                          },
                        );
                      } catch (err) {
                        if (!isWorkAbortError(err)) await onError(item, todo, err);
                      } finally {
                        for (const e of todo) {
                          if (!bumped.has(e.item.postCode)) {
                            const cur = reservedByPostCode.get(e.item.postCode) ?? 0;
                            if (cur > 0) reservedByPostCode.set(e.item.postCode, cur - 1);
                          }
                        }
                        releaseProfile(ctx, item.id, activeLink.id);
                        await onOfflineClose(item);
                      }
                    }
                  } finally {
                    activeWorkers = Math.max(0, activeWorkers - 1);
                  }
                };
                pumpPoolWorkers = () => {
                  if (settled || liveDisabled || ctx.cancelledLinks.has(activeLink.id)) {
                    maybeFinish();
                    return;
                  }
                  while (
                    activeWorkers < getDynamicCap() &&
                    pool.remainingCount() > 0 &&
                    !ctx.cancelledLinks.has(activeLink.id) &&
                    !liveDisabled
                  ) {
                    activeWorkers += 1;
                    void runWorkerLoop()
                      .then(() => {
                        pumpPoolWorkers();
                        maybeFinish();
                      })
                      .catch((err) => {
                        if (!settled) {
                          settled = true;
                          reject(err);
                        }
                      });
                  }
                  maybeFinish();
                };
                unsub = workboard.onLimitChange(() => pumpPoolWorkers());
                pumpPoolWorkers();
              });
            } finally {
              unsub();
            }
          })();
          poolPromises.push(poolWork);
        };
        const handleBumpWorkerError = async (
          carrier: 'browser' | 'bluestacks',
          workerId: string,
          workerLabel: string,
          todo: PendingBumpEntry[],
          workerErr: unknown,
          alreadyRecorded: boolean,
        ) => {
          const norm = normalizeAutomationError(workerErr);
          if (
            norm.category === 'risk_limit' ||
            isCarrierExecutionCancelled(ctx, activeLink.id, workerId)
          ) {
            return;
          }
          const cleanMsg = formatReadableErrorReason(workerErr, 120) || norm.message;
          if (!alreadyRecorded) {
            const first = todo[0]?.item;
            const isPage = todo.every((e) => e.postKind === 'page');
            recordPostBumpFailure(ctx.deps.postBumpRecords, {
              recordType: isPage ? 'page_bump' : 'group_bump',
              carrier,
              status: 'failed',
              profileId: workerId,
              groupId: isPage ? '' : (first?.groupId ?? ''),
              groupName: isPage ? '' : (first?.groupName ?? ''),
              pageId: first?.pageId ?? '',
              pageName: first?.pageName ?? '',
              errorReason: cleanMsg,
            });
          }
          await log(
            'warn',
            carrier === 'bluestacks'
              ? 'records_bump_bluestacks_error'
              : 'records_bump_worker_error',
            carrier === 'bluestacks'
              ? `蓝蝶实例 ${workerLabel} 顶贴中止：${cleanMsg}`
              : `顶贴浏览器 ${workerLabel} 中止：${cleanMsg}`,
          );
        };
        if (hasChromeWorkers) {
          const orderedChrome = await sortTargetsOnlineFirst(bumperProfiles, (p) => p.online);
          const wokeOfflineProfiles = new Set<string>();
          enqueueCarrierPool(
            orderedChrome,
            'browser',
            '准备顶贴…',
            (profile) => ({
              deviceLabel: profileDisplayName(profile),
              accountName: (profile.account.name ?? '').trim() || undefined,
            }),
            async (profile, todo, bumped, signal, liveCfg) => {
              if (ctx.deps.checkDailyRiskLimit) {
                const limitRes = await Promise.resolve(
                  ctx.deps.checkDailyRiskLimit(profile.id, 'bump'),
                );
                if (!limitRes.allowed) {
                  await log(
                    'warn',
                    'records_bump_risk_limit',
                    `顶贴浏览器 ${profile.browserName || profile.alias} 已达日限额：${limitRes.reason ?? '自动休眠保护'}`,
                  );
                  return;
                }
              }
              const liveSnap = await ctx.deps.workspace.snapshot().catch(() => null);
              const liveProfile = liveSnap?.profiles.find((p) => p.id === profile.id);
              const liveOnline = liveProfile ? liveProfile.online : profile.online;
              if (!liveOnline && ctx.deps.profileLifecycle) {
                wokeOfflineProfiles.add(profile.id);
                await ensureBrowserProfileOnline(
                  ctx,
                  workboard,
                  activeLink.id,
                  profile.id,
                  false,
                  signal,
                );
              }
              const comments = [...liveCfg.commentPool];
              if (ctx.deps.automation) {
                const chromeReq = {
                  profileId: profile.id,
                  posts: todo.map((t) => t.item),
                  settings: liveCfg.bumperSettings,
                  groupBumpMode: liveCfg.groupBumpMode,
                  groupFallbackToDirect: liveCfg.groupFallbackToDirect,
                  pageBumpMode: liveCfg.pageBumpMode,
                  pageFallbackToDirect: liveCfg.pageFallbackToDirect,
                  commentPool: comments,
                  resolveLiveConfig: buildLiveDirectConfig,
                  cancelled: () =>
                    isCarrierExecutionCancelled(ctx, activeLink.id, profile.id, signal),
                  onStatus: (text: string) =>
                    reportCarrierJobStatus(
                      ctx,
                      activeLink.id,
                      profile.id,
                      `${profile.browserName || profile.alias} · ${text}`,
                      text,
                    ),
                  onCommentConsumed: consumeComment,
                  onPostSkipped: ({ postCode, reason }: { postCode: string; reason: string }) => {
                    recordPostSkipCooldown(ctx, activeLink.id, profile.id, postCode, reason);
                    updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                      currentTarget: postCode,
                    });
                  },
                  onPostBumped: async (res: { postCode: string; postUrl: string }) => {
                    bumped.add(res.postCode);
                    updateActiveProfileTelemetry(ctx, profile.id, activeLink.id, {
                      progress: `${bumped.size}/${todo.length} 贴`,
                      currentTarget: res.postCode,
                      steps: makeBumpSteps(
                        'done',
                        'running',
                        'pending',
                        `执行顶贴 (${bumped.size}/${todo.length})`,
                      ),
                    });
                    await recordPostBumpOutcome(profile.id, res.postCode, res.postUrl);
                  },
                };
                await ctx.deps.automation.bumpDirectPosts(chromeReq);
              }
            },
            async (profile, todo, workerErr) =>
              handleBumpWorkerError(
                'browser',
                profile.id,
                profile.browserName || profile.alias,
                todo,
                workerErr,
                false,
              ),
            async (profile) => {
              const shouldClose = wokeOfflineProfiles.has(profile.id);
              wokeOfflineProfiles.delete(profile.id);
              await closeOfflineBrowserIfNeeded(ctx, profile.id, shouldClose);
            },
          );
        }
        if (hasBsWorkers && ctx.deps.bluestacks) {
          const bluestacksSvc = ctx.deps.bluestacks;
          const orderedBs = await sortTargetsOnlineFirst(bumperBluestacks, (i) => i.online);
          const wokeOfflineBs = new Set<string>();
          const bsNavSkipsByWorker = new Map<string, number>();
          enqueueCarrierPool(
            orderedBs,
            'bluestacks',
            '准备蓝蝶顶贴…',
            (inst) => ({
              deviceLabel: bluestacksDisplayTitle(inst),
              accountName: inst.accountName.trim() || undefined,
            }),
            async (inst, todo, bumped, signal, liveCfg) => {
              const liveBs = await bluestacksSvc.state(false).catch(() => null);
              const liveInst = liveBs?.instances.find((i) => i.id === inst.id);
              if (!(liveInst ? liveInst.online : inst.online)) wokeOfflineBs.add(inst.id);
              const postCodeById = new Map<string, { postCode: string; postUrl: string }>();
              const postsInput = todo.map(({ item }) => {
                const postId = item.postId ?? item.postCode;
                postCodeById.set(postId, { postCode: item.postCode, postUrl: item.postUrl });
                return {
                  postCode: item.postCode,
                  postId,
                  postUrl: item.postUrl,
                  groupId: item.groupId,
                  groupName: item.groupName,
                  pageId: item.pageId,
                  pageName: item.pageName,
                };
              });
              const comments = [...liveCfg.commentPool];
              try {
                await runWithLinkedBluestacksAbort(ctx, inst.id, signal, (bsSignal) => {
                  const bsReq = {
                    instanceId: inst.id,
                    posts: postsInput,
                    settings: liveCfg.bumperSettings,
                    groupBumpMode: liveCfg.groupBumpMode,
                    groupFallbackToDirect: liveCfg.groupFallbackToDirect,
                    pageBumpMode: liveCfg.pageBumpMode,
                    pageFallbackToDirect: liveCfg.pageFallbackToDirect,
                    commentPool: comments,
                    resolveLiveConfig: buildLiveDirectConfig,
                    signal: bsSignal,
                    onProgress: (text: string) =>
                      reportCarrierJobStatus(
                        ctx,
                        activeLink.id,
                        inst.id,
                        `[蓝蝶] ${bluestacksDisplayTitle(inst)} · ${text}`,
                        text,
                      ),
                    onPostSkipped: ({
                      postCode,
                      postId,
                      reason,
                    }: {
                      postCode?: string;
                      postId?: string;
                      reason: string;
                    }) => {
                      const resolvedCode =
                        postCode || (postId ? postCodeById.get(postId)?.postCode : '') || '';
                      if (!resolvedCode) return;
                      const outcome = recordPostSkipCooldown(
                        ctx,
                        activeLink.id,
                        inst.id,
                        resolvedCode,
                        reason,
                      );
                      if (outcome.isNavBarFailure) {
                        bsNavSkipsByWorker.set(inst.id, (bsNavSkipsByWorker.get(inst.id) ?? 0) + 1);
                      }
                    },
                    onPostDone: async (res: { postId: string; commentText?: string | null }) => {
                      const meta = postCodeById.get(res.postId);
                      if (!meta) return;
                      bumped.add(meta.postCode);
                      updateActiveProfileTelemetry(ctx, inst.id, activeLink.id, {
                        progress: `${bumped.size}/${todo.length} 贴`,
                        currentTarget: meta.postCode,
                        steps: makeBumpSteps(
                          'done',
                          'running',
                          'pending',
                          `执行顶贴 (${bumped.size}/${todo.length})`,
                        ),
                      });
                      if (res.commentText) await consumeComment(res.commentText);
                      await recordPostBumpOutcome(inst.id, meta.postCode, meta.postUrl);
                    },
                  };
                  return bluestacksSvc.runDirectPostsForSheet(bsReq);
                });
              } finally {
                if (
                  (bsNavSkipsByWorker.get(inst.id) ?? 0) >= 3 &&
                  !isCarrierExecutionCancelled(ctx, activeLink.id, inst.id, signal)
                ) {
                  const synced = await bluestacksSvc
                    .syncOnlineInstanceIdentityForSheet?.(inst.id, signal)
                    .catch(() => null);
                  if (
                    synced &&
                    (synced.accountState === 'verification' ||
                      synced.accountState === 'restricted' ||
                      synced.accountState === 'logged-out')
                  ) {
                    ctx.bsAbnormalEvictions.set(inst.id, synced.updatedAt);
                    await log(
                      'warn',
                      'records_bump_bluestacks_evicted',
                      `蓝蝶实例 ${bluestacksDisplayTitle(synced)} 账号异常（${synced.accountState}），已立即移出自动顶贴轮询队列`,
                    );
                  }
                }
              }
            },
            async (inst, todo, workerErr) =>
              handleBumpWorkerError(
                'bluestacks',
                inst.id,
                bluestacksDisplayTitle(inst),
                todo,
                workerErr,
                true,
              ),
            async (inst) => {
              const shouldClose = wokeOfflineBs.has(inst.id);
              wokeOfflineBs.delete(inst.id);
              if (shouldClose) await bluestacksSvc.closeInstanceForce(inst.id).catch(() => {});
            },
          );
        }
        ctx.activeBumpFlushers.set(activeLink.id, writeback.flushNow);
        try {
          await Promise.all(poolPromises);
        } finally {
          queuedJobsById.clear();
          setQueuedJobsForLink(ctx, activeLink.id, []);
          await writeback.flushNow();
          if (ctx.activeBumpFlushers.get(activeLink.id) === writeback.flushNow)
            ctx.activeBumpFlushers.delete(activeLink.id);
        }
      }
      let metricsSummary = '';
      if (cfg.collectMetricsOnThisPc && !ctx.cancelledLinks.has(activeLink.id)) {
        try {
          const mRes = await collectDueMetricsForLink(ctx, activeLink.id, false);
          if (mRes.updated > 0) metricsSummary = `；刷新赞/评 ${mRes.updated} 条`;
        } catch (mErr) {
          await log('warn', 'metrics_scrape_error', `赞/评采集异常：${errMsg(mErr)}`);
        }
      }
      const hasNewActivity = newlyDiscoveredCount > 0 || totalBumpsThisRound > 0;
      const nextTier = nextTieredPollingState({
        currentMode: activeLink.runtime.pollingMode,
        consecutiveIdlePolls: activeLink.runtime.consecutiveIdlePolls,
        hasNewActivity,
        activePollMinutes: cfg.activePollMinutes,
        semiActivePollMinutes: cfg.semiActivePollMinutes,
        semiActiveAfterIdlePolls: cfg.semiActiveAfterIdlePolls,
        nowMs: ctx.nowFn(),
      });
      const summary = `新贴 ${newlyDiscoveredCount}，本轮顶贴 ${totalBumpsThisRound}${metricsSummary} · ${nextTier.pollingMode === 'active' ? `积极监听(${cfg.activePollMinutes}m)` : `半积极(${cfg.semiActivePollMinutes}m)`}`;
      await ctx.repo.updateLinkRuntime(activeLink.id, {
        lastSyncedAt: ctx.nowFn(),
        lastSyncSummary: summary,
        pollingMode: nextTier.pollingMode,
        consecutiveIdlePolls: nextTier.consecutiveIdlePolls,
        nextPollAt: nextTier.nextPollAt,
        activeJobText: '',
        lastError: null,
      });
      if (hasNewActivity || metricsSummary) await log('info', 'records_poll', summary);
      return { summary };
    },
  );
}
