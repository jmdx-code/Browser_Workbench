import { useEffect, useRef, useState, type ReactNode } from 'react';
import { profileDisplayName, type Profile } from '../../shared/contracts.js';
import type { PendingRecheckResult } from '../../shared/group-bumper.js';
import {
  isPendingApprovalPostId,
  stripAnsi,
  type PendingOperationResolution,
  type PosterLog,
  type PosterState,
} from '../../shared/group-poster.js';
import type { MaterialDraft } from '../../domain/poster-material-table.js';
import { api } from '../api.js';
import { copyTextToClipboard } from '../clipboard.js';
import {
  PosterMaterialSummaryBox,
  PosterMediaPreviewModal,
  posterRowBadge,
  taskStatusBadge,
} from './poster-material-modals.js';
import { BackdropModal, Btn, DataTbl, errMsg, ModalHeading } from './shared/module-ui.js';
import { UI_CARD, UI_HINT, UI_ROW, UI_ROW_BT, UI_ROW_SM } from '../ui/primitives.js';
const TD = 'px-2.5 py-2 align-middle';
const SectionCard = ({
  title,
  right,
  children,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
}) => (
  <div className={`${UI_CARD} flex flex-col gap-2 p-3`}>
    <div className={UI_ROW_BT}>
      <strong className="text-xs font-semibold text-slate-900">{title}</strong>
      {right}
    </div>
    {children}
  </div>
);
const EmptyMsg = ({ text }: { text: string }) => (
  <div className="py-3 text-center text-xs text-[var(--text-3)]">{text}</div>
);
export function PosterMaterialDetailModal({
  material,
  state,
  profiles,
  busy,
  blockEscape = false,
  onClose,
  onCancelTask,
  onDeleteTask,
  onOpenRecords,
  onOpenPendingReview,
  onMessage,
}: {
  material: MaterialDraft;
  state: PosterState | null;
  profiles: readonly Profile[];
  busy: boolean;
  blockEscape?: boolean;
  onClose: () => void;
  onCancelTask: (taskId: string) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenRecords?: (() => void) | undefined;
  onOpenPendingReview?: (() => void) | undefined;
  onMessage: (text: string) => void;
}) {
  const [latestLog, setLatestLog] = useState<PosterLog | null>(null);
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const reqSeqRef = useRef(0);
  const lastTotalRef = useRef<number | undefined>(state?.total);
  const activeGroups = state?.activeGroupsByMaterial?.[material.id] ?? [];
  const materialTasks = (state?.tasks ?? []).filter((t) => t.materialId === material.id);
  const postedGroupIds = state?.postedGroupIdsByMaterial?.[material.id] ?? [];
  const pendingOps = (state?.pendingReviewOperations ?? []).filter(
    (op) => op.materialId === material.id,
  );
  const sentCount = Math.max(postedGroupIds.length, material.usedCount ?? 0);
  const failedOrSkippedCount = materialTasks.reduce(
    (acc, t) =>
      acc +
      t.skippedCount +
      (t.status === 'failed' ? Math.max(1, t.totalGroups - t.postedCount) : 0),
    0,
  );
  const latestTaskIssue = materialTasks
    .filter((t) => t.status === 'failed' || t.status === 'partial')
    .map((t) => stripAnsi(t.statusReason ?? '').trim())
    .find(Boolean);
  const latestPendingReason = pendingOps
    .map((op) => stripAnsi(op.reason ?? '').trim())
    .find(Boolean);
  const sanitizedError = latestPendingReason || latestTaskIssue || '';
  const loadLatestSummary = async () => {
    const seq = ++reqSeqRef.current;
    setLoadingLatest(true);
    try {
      const rows = await api.posterLogs('', undefined, undefined, material.id);
      if (reqSeqRef.current === seq) setLatestLog(rows[0] ?? null);
    } catch (e) {
      if (reqSeqRef.current === seq) onMessage(errMsg(e, String(e)));
    } finally {
      if (reqSeqRef.current === seq) setLoadingLatest(false);
    }
  };
  useEffect(() => {
    lastTotalRef.current = state?.total;
    void loadLatestSummary();
  }, [material.id]);
  useEffect(() => {
    if (state?.total !== undefined && state.total !== lastTotalRef.current) {
      lastTotalRef.current = state.total;
      void loadLatestSummary();
    }
  }, [state?.total]);
  return (
    <>
      <BackdropModal
        label="贴文发帖详情"
        modalClass="!gap-0 !p-0 flex max-h-[88vh] w-[min(860px,95vw)] flex-col overflow-hidden"
        blockEscape={previewOpen || blockEscape}
        onClose={() => {
          if (!document.querySelector('dialog[open]')) onClose();
        }}
      >
        <ModalHeading title="贴文发帖详情" closeText="×" onClose={onClose} />
        <PosterMaterialSummaryBox
          row={material}
          badge={posterRowBadge(material)}
          onPreview={() => setPreviewOpen(true)}
          className="flex gap-3 border-b border-[var(--line)] bg-slate-50/70 px-4 py-3"
          metaRow={
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span>
                已发小组数：<strong>{sentCount}</strong> 个
              </span>
              <span>
                正在发/排队：<strong>{activeGroups.length}</strong> 个
              </span>
              {pendingOps.length > 0 && (
                <span className="font-semibold text-amber-700">
                  待核对：<strong>{pendingOps.length}</strong> 项
                </span>
              )}
            </div>
          }
        />
        <div
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
          onKeyDown={(e) => {
            if (e.key === 'Escape') e.stopPropagation();
          }}
        >
          <SectionCard
            title="执行摘要"
            right={
              <div className={UI_ROW_SM}>
                {pendingOps.length > 0 && onOpenPendingReview && (
                  <Btn onClick={onOpenPendingReview}>查看待核对 ({pendingOps.length})</Btn>
                )}
                {onOpenRecords && (
                  <Btn
                    v="primary"
                    onClick={() => {
                      onClose();
                      onOpenRecords();
                    }}
                  >
                    前往「数据与记录」查看完整明细
                  </Btn>
                )}
              </div>
            }
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  [
                    'border-emerald-200 bg-emerald-50/60 text-emerald-700 text-emerald-900',
                    '已发确认',
                    sentCount,
                  ],
                  [
                    'border-amber-200 bg-amber-50/60 text-amber-700 text-amber-900',
                    '待核对',
                    pendingOps.length,
                  ],
                  [
                    'border-rose-200 bg-rose-50/60 text-rose-700 text-rose-900',
                    '失败 / 跳过',
                    failedOrSkippedCount,
                  ],
                ] as const
              ).map(([cls, lbl, val]) => {
                const [b, bg, t1, t2] = cls.split(' ');
                return (
                  <div key={lbl} className={`rounded-lg border ${b} ${bg} px-3 py-2 text-xs`}>
                    <div className={`text-[11px] ${t1}`}>{lbl}</div>
                    <strong className={`text-base font-semibold ${t2} tabular-nums`}>{val}</strong>
                  </div>
                );
              })}
            </div>
            <div className="flex flex-col gap-1.5 rounded-lg border border-[var(--line)] bg-slate-50/70 px-3 py-2 text-xs">
              <div className={UI_ROW_BT}>
                <span className="font-medium text-slate-700">最新发帖回执</span>
                {loadingLatest ? (
                  <span className={UI_HINT}>正在读取…</span>
                ) : latestLog ? (
                  <span className={UI_HINT}>
                    {latestLog.groupName || latestLog.groupId} ·{' '}
                    {new Date(latestLog.postedAt).toLocaleString()}
                  </span>
                ) : (
                  <span className={UI_HINT}>暂无发帖记录</span>
                )}
              </div>
              {latestLog && (
                <div className={UI_ROW}>
                  {isPendingApprovalPostId(latestLog.postId) && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                      已提交待群管审核
                    </span>
                  )}
                  {/^https?:\/\//i.test(latestLog.postUrl) ? (
                    <>
                      <span className="min-w-0 flex-1 truncate text-[11px] text-slate-600">
                        {latestLog.postUrl}
                      </span>
                      <Btn
                        onClick={() =>
                          void copyTextToClipboard(latestLog.postUrl)
                            .then(() => onMessage('已复制发帖链接'))
                            .catch((e) => onMessage(String(e)))
                        }
                      >
                        复制链接
                      </Btn>
                      <a
                        href={latestLog.postUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-[var(--line-strong)] bg-white px-2.5 text-xs font-medium whitespace-nowrap text-[var(--text)] no-underline transition-colors hover:border-slate-300 hover:bg-slate-100"
                      >
                        打开链接
                      </a>
                    </>
                  ) : (
                    <span className={UI_HINT}>无直链（移动端或待审核回执）</span>
                  )}
                </div>
              )}
              {sanitizedError && (
                <div
                  className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                  role="note"
                >
                  最近提示：{sanitizedError}
                </div>
              )}
            </div>
          </SectionCard>
          <SectionCard title={`正在发 / 排队中的小组 (${activeGroups.length})`}>
            {!activeGroups.length ? (
              <EmptyMsg text="当前没有正在发送或排队中的小组" />
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {activeGroups.map((item) => {
                  const prof = profiles.find((pr) => pr.id === item.profileId);
                  const acct = prof
                    ? profileDisplayName(prof, prof.account.name || prof.id)
                    : (item.profileId ?? '等待空闲账号领取');
                  return (
                    <div
                      key={item.groupId}
                      className={`flex flex-col gap-1 rounded-lg border p-2 text-xs ${item.state === 'posting' ? 'border-blue-200 bg-blue-50/60' : 'border-amber-200 bg-amber-50/50'}`}
                    >
                      <div className={UI_ROW_SM}>
                        <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold">
                          {item.state === 'posting' ? '▶ 正在发帖' : '⏳ 排队待发'}
                        </span>
                        <strong>{item.groupName}</strong>
                        <small className="text-[var(--text-3)]">({item.groupId})</small>
                      </div>
                      <div className="text-[11px] text-[var(--text-2)]">
                        执行账号：{acct}
                        {item.statusText ? ` · ${item.statusText}` : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </SectionCard>
          <SectionCard title={`该贴文的任务与定时记录 (${materialTasks.length})`}>
            {!materialTasks.length ? (
              <EmptyMsg text="暂无该贴文的任务记录" />
            ) : (
              <DataTbl
                headers={['状态', '执行时间', '账号模式', '完成进度', '状态说明', '操作']}
                rows={materialTasks}
                empty="暂无任务记录"
                renderRow={(t) => {
                  const tb = taskStatusBadge(t.status);
                  return (
                    <tr key={t.id}>
                      <td className={TD}>
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${tb.cls}`}
                        >
                          {tb.label}
                        </span>
                      </td>
                      <td className={TD}>
                        {`${t.scheduledAt ? '定时' : '立即'}：${new Date(t.scheduledAt ?? t.createdAt).toLocaleString()}`}
                      </td>
                      <td className={TD}>
                        {t.accountMode === 'all_online'
                          ? '🌐 全部在线账号'
                          : `👤 指定 ${t.profileIds.length} 个账号`}
                      </td>
                      <td className={TD}>
                        已发 <strong>{t.postedCount}</strong> / {t.totalGroups} 组
                        {t.skippedCount > 0 ? `（跳过 ${t.skippedCount} 组）` : ''}
                      </td>
                      <td className={TD}>{stripAnsi(t.statusReason ?? '')}</td>
                      <td className={TD}>
                        {t.status === 'scheduled' || t.status === 'running' ? (
                          <Btn v="danger" disabled={busy} onClick={() => void onCancelTask(t.id)}>
                            {t.status === 'scheduled' ? '取消定时' : '停止任务'}
                          </Btn>
                        ) : (
                          <Btn disabled={busy} onClick={() => void onDeleteTask(t.id)}>
                            删除记录
                          </Btn>
                        )}
                      </td>
                    </tr>
                  );
                }}
              />
            )}
          </SectionCard>
        </div>
      </BackdropModal>
      {previewOpen && (
        <PosterMediaPreviewModal row={material} onClose={() => setPreviewOpen(false)} />
      )}
    </>
  );
}
export interface PendingReviewDisplayItem {
  id: string;
  targetLabel: string;
  accountLabel: string;
  actionLabel?: string;
  postUrl?: string;
  postId?: string;
  commentText?: string;
  supportsRecheck?: boolean;
  updatedAt: number;
  reviewReason: string;
}
function resolvePendingPostUrl(item: PendingReviewDisplayItem): string | null {
  const raw = item.postUrl?.trim();
  if (raw && /^https?:\/\//i.test(raw)) return raw;
  const pid = item.postId?.trim();
  if (pid && !/^pending/i.test(pid)) return `https://www.facebook.com/${encodeURIComponent(pid)}`;
  return null;
}
export function PendingReviewModal({
  title,
  items,
  busy,
  error,
  onResolve,
  onResolveBatch,
  onRecheck,
  onClose,
}: {
  title: string;
  items: readonly PendingReviewDisplayItem[];
  busy: boolean;
  error?: string;
  onResolve: (operationId: string, resolution: PendingOperationResolution) => Promise<void>;
  onResolveBatch?: (
    operationIds: string[],
    resolution: PendingOperationResolution,
  ) => Promise<void>;
  onRecheck?: (operationIds?: string[]) => Promise<PendingRecheckResult | void>;
  onClose: () => void;
}) {
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [recheckNotice, setRecheckNotice] = useState('');
  const [recheckError, setRecheckError] = useState('');
  const [recheckDetails, setRecheckDetails] = useState<Record<string, string>>({});
  const [locallyResolvedIds, setLocallyResolvedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const visibleItems = items.filter((item) => !locallyResolvedIds.has(item.id));
  const recheckableIds = visibleItems
    .filter((item) => item.supportsRecheck || Boolean(onRecheck))
    .map((item) => item.id);
  const anyBusy = busy || batchBusy || Boolean(resolvingId);
  useEffect(() => {
    const activeIds = new Set(items.map((item) => item.id));
    setLocallyResolvedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (activeIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [items]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !anyBusy) {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [anyBusy, onClose]);
  const handleAction = async (id: string, resolution: PendingOperationResolution) => {
    setResolvingId(id);
    setRecheckError('');
    try {
      await onResolve(id, resolution);
    } finally {
      setResolvingId(null);
    }
  };
  const handleRecheck = async (operationIds?: string[]) => {
    const targetIds = operationIds?.length ? operationIds : recheckableIds;
    if (!targetIds.length && !onRecheck) return;
    const singleId = operationIds?.length === 1 ? operationIds[0] : null;
    if (singleId) setResolvingId(singleId);
    else setBatchBusy(true);
    setRecheckError('');
    setRecheckNotice('');
    try {
      const result = onRecheck
        ? await onRecheck(targetIds)
        : await api.recheckBumperPending(targetIds);
      if (result && typeof result === 'object' && 'results' in result) {
        const resolvedNow = result.results
          .filter((r) => r.verdict !== 'inconclusive')
          .map((r) => r.operationId);
        if (resolvedNow.length > 0) {
          setLocallyResolvedIds((prev) => new Set([...prev, ...resolvedNow]));
        }
        const detailMap: Record<string, string> = {};
        for (const r of result.results) {
          if (r.verdict === 'inconclusive' && r.detail) detailMap[r.operationId] = r.detail;
        }
        if (Object.keys(detailMap).length > 0) {
          setRecheckDetails((prev) => ({ ...prev, ...detailMap }));
        }
        setRecheckNotice(
          `自动复查完成：确认已发 ${result.confirmedCount} 条，解锁未发 ${result.notAppliedCount} 条，需人工核对 ${result.inconclusiveCount} 条`,
        );
      } else {
        setRecheckNotice('已完成自动复查');
      }
    } catch (e) {
      setRecheckError(errMsg(e, '自动复查失败'));
    } finally {
      if (singleId) setResolvingId(null);
      else setBatchBusy(false);
    }
  };
  const handleResolveAll = async (resolution: PendingOperationResolution) => {
    if (!visibleItems.length) return;
    const ids = visibleItems.map((i) => i.id);
    setBatchBusy(true);
    setRecheckError('');
    setRecheckNotice('');
    try {
      if (onResolveBatch) {
        await onResolveBatch(ids, resolution);
      } else {
        for (const id of ids) await onResolve(id, resolution);
      }
      setLocallyResolvedIds((prev) => new Set([...prev, ...ids]));
      setRecheckNotice(
        resolution === 'confirmed'
          ? `已批量确认 ${ids.length} 条记录`
          : `已批量解锁 ${ids.length} 条记录`,
      );
    } catch (e) {
      setRecheckError(errMsg(e, '自动复查失败'));
    } finally {
      setBatchBusy(false);
    }
  };
  const showRecheckBar = recheckableIds.length > 0 || Boolean(onRecheck);
  const combinedError = error || recheckError;
  return (
    <BackdropModal
      label={title}
      modalClass="!gap-0 !p-0 flex max-h-[86vh] w-[min(780px,94vw)] flex-col overflow-hidden"
      busy={anyBusy}
      blockEscape
      onClose={onClose}
    >
      <ModalHeading
        title={`${title} (${visibleItems.length})`}
        subtitle="提交后未收到明确成功/失败回执的操作已锁定防重，可先只读自动复查或人工核对后处理。"
        disabled={anyBusy}
        closeText="×"
        onClose={onClose}
      />
      {visibleItems.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-slate-50/80 px-4 py-2 text-xs">
          <span className="text-[11px] text-[var(--text-2)]">
            共 <strong className="text-slate-900">{visibleItems.length}</strong> 条待核对
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {showRecheckBar && (
              <Btn
                disabled={anyBusy || !recheckableIds.length}
                onClick={() => void handleRecheck()}
              >
                一键自动复查
              </Btn>
            )}
            <Btn disabled={anyBusy} onClick={() => void handleResolveAll('not_applied')}>
              全部解锁重试
            </Btn>
            <Btn v="primary" disabled={anyBusy} onClick={() => void handleResolveAll('confirmed')}>
              全部确认已发
            </Btn>
          </div>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-4">
        {combinedError && (
          <p
            className="m-0 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
            role="alert"
          >
            {combinedError}
          </p>
        )}
        {recheckNotice && (
          <p
            className="m-0 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800"
            role="status"
          >
            {recheckNotice}
          </p>
        )}
        {!visibleItems.length ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center text-xs text-[var(--text-3)]">
            当前没有待核对的操作
          </div>
        ) : (
          visibleItems.map((item) => {
            const itemBusy = anyBusy || resolvingId === item.id;
            const cleanReason = stripAnsi(item.reviewReason).trim();
            const postLink = resolvePendingPostUrl(item);
            const commentSnippet = item.commentText?.trim();
            const recheckNote = recheckDetails[item.id];
            const itemCanRecheck = Boolean(item.supportsRecheck || onRecheck);
            return (
              <div
                key={item.id}
                className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50/40 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="shrink-0 rounded bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                      {item.actionLabel || '发帖'}
                    </span>
                    <strong className="min-w-0 break-words text-slate-900">
                      {item.targetLabel}
                    </strong>
                    <span
                      className="font-mono text-[10px] text-[var(--text-3)]"
                      title={`操作编号：${item.id}`}
                    >
                      #{item.id.slice(0, 8)}
                    </span>
                  </div>
                  <span className={`${UI_HINT} shrink-0`}>
                    {new Date(item.updatedAt).toLocaleString()}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-2)]">
                  <span>
                    执行账号：
                    <strong className="font-medium text-slate-800">{item.accountLabel}</strong>
                  </span>
                  {postLink && (
                    <a
                      href={postLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-[var(--brand)] no-underline transition-colors hover:border-slate-300 hover:bg-slate-50"
                    >
                      打开原帖 ↗
                    </a>
                  )}
                </div>
                {commentSnippet && (
                  <div className="rounded-lg border border-slate-200/80 bg-white px-2.5 py-1.5 text-[11px] leading-relaxed break-words text-slate-700">
                    留言内容：{commentSnippet}
                  </div>
                )}
                <div className="rounded-lg border border-amber-200/80 bg-white px-2.5 py-1.5 text-[11px] leading-relaxed break-words text-slate-700">
                  原因：{cleanReason || '未能确认发布回执，请核对目标页面是否已有对应内容'}
                </div>
                {recheckNote && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600">
                    复查结果：{recheckNote}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {itemCanRecheck && (
                    <Btn disabled={itemBusy} onClick={() => void handleRecheck([item.id])}>
                      自动复查
                    </Btn>
                  )}
                  <Btn
                    disabled={itemBusy}
                    onClick={() => void handleAction(item.id, 'not_applied')}
                  >
                    确认未发，解锁重试
                  </Btn>
                  <Btn
                    v="primary"
                    disabled={itemBusy}
                    onClick={() => void handleAction(item.id, 'confirmed')}
                  >
                    确认已发
                  </Btn>
                </div>
              </div>
            );
          })
        )}
      </div>
    </BackdropModal>
  );
}
