import { useState } from 'react';
import { profileDisplayName, type Profile } from '../../shared/contracts.js';
import type { BumperPendingOperation } from '../../shared/group-bumper.js';
import type { PosterPendingOperation } from '../../shared/group-poster.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { mapBumperPendingItems } from '../group-bumper-controls.js';
import {
  IconActivity,
  IconAlertTriangle,
  IconCheckCircle,
  IconCircle,
  IconStop,
  IconWindow,
} from '../icons.js';
import { EmptyState, SlideDrawer } from '../ui/primitives.js';
import { summarizeLiveRuns, type LiveRunCard } from './live-run-cards.js';
import { Btn, FilterChip } from './shared/module-ui.js';
export { buildLiveRunCards, type LiveRunCard, type LiveRunStepItem } from './live-run-cards.js';
type QueueFilter = 'all' | 'running' | 'queued' | 'bluestacks' | 'browser' | 'review';
interface QueueReviews {
  profiles?: readonly Profile[] | undefined;
  pendingPosts?: readonly PosterPendingOperation[] | undefined;
  pendingBumps?: readonly BumperPendingOperation[] | undefined;
}
function ReviewList({ profiles, pendingPosts = [], pendingBumps = [] }: QueueReviews) {
  const rows = [
    ...pendingPosts.map((op) => {
      const profile = profiles?.find((p) => p.id === op.profileId);
      return {
        key: 'post:' + op.id,
        action: '发帖',
        target: op.groupName || op.groupId,
        account: profile
          ? profileDisplayName(profile, profile.account.name || op.accountId || op.profileId)
          : op.accountId || op.profileId,
        reason: op.reason,
        updatedAt: op.updatedAt,
      };
    }),
    ...mapBumperPendingItems(pendingBumps, profiles).map((item) => ({
      key: 'bump:' + item.id,
      action: '顶贴 · ' + item.actionLabel,
      target: item.targetLabel,
      account: item.accountLabel,
      reason: item.reviewReason,
      updatedAt: item.updatedAt,
    })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);
  return (
    <section aria-label="待核对明细" className="text-xs text-slate-700">
      <p className="mb-2 rounded-md bg-amber-50 px-3 py-2 text-amber-900">
        提交结果尚未确认。请到发帖或顶贴模块的「待核对」核实，避免重复提交。
      </p>
      <ul className="divide-y divide-slate-200">
        {rows.map((row) => (
          <li key={row.key} className="space-y-1 py-3 wrap-anywhere">
            <div className="flex flex-wrap justify-between gap-1">
              <strong>
                {row.action} · {row.account}
              </strong>
              <time className="text-slate-500">{new Date(row.updatedAt).toLocaleString()}</time>
            </div>
            <div>{row.target}</div>
            {row.reason && <div className="text-amber-800">{row.reason}</div>}
          </li>
        ))}
      </ul>
    </section>
  );
}
export function LiveRunsDrawer(
  p: QueueReviews & {
    open: boolean;
    onClose: () => void;
    cards: readonly LiveRunCard[];
    busy: boolean;
    onShowBrowser: (profileId: string) => void;
    onShowBluestacks?: ((instanceId: string) => void) | undefined;
    onStopCard: (card: LiveRunCard) => void;
    onStopGoogleSheetsLink?: ((linkId: string, title?: string) => void) | undefined;
    onStopAll: () => void;
  },
) {
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [expandedKeys, setExpandedKeys] = useState<Map<string, boolean>>(() => new Map());
  const [stopScope, setStopScope] = useState<string | null>(null);
  const { runningCount, queuedCount, bsCount, chromeCount } = summarizeLiveRuns(p.cards);
  const reviewCount = (p.pendingPosts?.length ?? 0) + (p.pendingBumps?.length ?? 0);
  const reviewing = reviewCount > 0 && (filter === 'review' || !p.cards.length);
  const scopeKey = () =>
    JSON.stringify(
      p.cards
        .map((c) => [
          c.key,
          c.targetId,
          c.carrier,
          c.state,
          c.linkId,
          c.schedulerRunId,
          c.bsModuleAction,
        ])
        .sort(),
    );
  const filteredCards = p.cards.filter((c) => {
    if (filter === 'running') return c.state !== 'queued';
    if (filter === 'queued') return c.state === 'queued';
    if (filter === 'bluestacks') return c.carrier === 'bluestacks';
    if (filter === 'browser') return c.carrier === 'browser';
    return true;
  });
  return (
    <SlideDrawer
      open={p.open}
      onClose={() => {
        if (stopScope === null) p.onClose();
      }}
      title="实时任务队列"
      subtitle={
        p.cards.length > 0
          ? `全局共 ${p.cards.length} 项，当前显示 ${reviewing ? reviewCount + ' 条待核对记录' : filteredCards.length + ' 项任务'}`
          : reviewCount
            ? `${reviewCount} 条结果需要核对`
            : '浏览器与蓝蝶'
      }
      headerActions={
        p.cards.length > 0 && !reviewing ? (
          <Btn v="danger" disabled={p.busy} onClick={() => setStopScope(scopeKey())}>
            <IconStop size={12} /> 全局停止 ({p.cards.length})
          </Btn>
        ) : undefined
      }
    >
      {stopScope !== null && (
        <ConfirmDialog
          title="停止全局任务？"
          description={`将停止浏览器 ${chromeCount} 项、蓝蝶 ${bsCount} 项（含排队 ${queuedCount} 项）。\n此操作不受筛选限制，包含未显示的任务。云表任务会按整表停止，待核对记录保留。`}
          confirmText={`确认停止全部 ${p.cards.length} 项`}
          busy={p.busy}
          onClose={() => setStopScope(null)}
          onConfirm={() => {
            if (stopScope !== scopeKey()) throw Error('任务范围已变化，请取消后重新核对。');
            p.onStopAll();
          }}
        />
      )}
      {(p.cards.length > 0 || reviewCount > 0) && (
        <div className="mb-3 flex flex-col gap-2">
          <span aria-label="实时任务汇总" className="text-xs text-slate-600 tabular-nums">
            运行中 <strong className="text-blue-700">{runningCount}</strong> · 排队中{' '}
            <strong className="text-slate-900">{queuedCount}</strong> · 待核对{' '}
            <strong className={reviewCount > 0 ? 'text-amber-700' : 'text-slate-600'}>
              {reviewCount}
            </strong>
          </span>
          {p.cards.length > 0 && (
            <div role="group" aria-label="任务队列筛选" className="flex flex-wrap gap-1.5">
              {(
                [
                  ['all', '全部任务', p.cards.length],
                  ['running', '运行中', runningCount],
                  ['queued', '排队中', queuedCount],
                  ['bluestacks', '蓝蝶', bsCount],
                  ['browser', 'Chrome', chromeCount],
                  ['review', '待核对', reviewCount],
                ] as const
              ).map(([k, label, count]) =>
                k === 'review' && !count ? null : (
                  <FilterChip
                    key={k}
                    label={label}
                    count={count}
                    active={(filter === 'review' && !reviewCount ? 'all' : filter) === k}
                    countClass={k === 'review' && reviewCount ? 'text-amber-700' : ''}
                    onClick={() => setFilter(k)}
                  />
                ),
              )}
            </div>
          )}
        </div>
      )}
      {reviewing ? (
        <ReviewList {...p} />
      ) : p.cards.length === 0 ? (
        <EmptyState
          icon={<IconActivity size={28} />}
          title="当前没有正在执行的任务"
          description="从工作台或定时排班启动任务后，这里会集中展示每个账号的完整步骤待办清单。"
        />
      ) : filteredCards.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-500">
          当前筛选下没有匹配的任务
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-slate-200 border-y border-slate-200">
          {filteredCards.map((card) => {
            const expanded =
              expandedKeys.get(card.key) ??
              (p.cards.length <= 3 || card.steps.some((step) => step.state === 'failed'));
            const isQueued = card.state === 'queued';
            return (
              <article key={card.key} className="bg-white px-1 py-2.5 wrap-anywhere">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex h-5 items-center rounded bg-slate-100 px-1.5 text-[11px] font-medium text-slate-600">
                        {card.carrier === 'browser' ? '浏览器' : '蓝蝶'}
                      </span>
                      <strong className="text-[13.5px] font-semibold text-slate-900">
                        {card.targetName}
                      </strong>
                      <span
                        className={`inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium ${
                          isQueued ? 'bg-amber-50 text-amber-800' : 'bg-blue-50 text-blue-700'
                        }`}
                      >
                        {card.statusText}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {card.title} · {card.subtitle}
                    </p>
                  </div>
                  <div className="flex max-w-[63%] shrink-0 flex-wrap items-center justify-end gap-1">
                    <Btn
                      v="ghost"
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedKeys((prev) => new Map(prev).set(card.key, !expanded))
                      }
                    >
                      {expanded ? '收起详情' : '展开详情'}
                    </Btn>
                    {(card.carrier === 'browser' || p.onShowBluestacks) && (
                      <Btn
                        title={
                          card.carrier === 'browser'
                            ? '在桌面前置定位显示该浏览器窗口'
                            : '在桌面前置定位显示该蓝蝶窗口'
                        }
                        onClick={() =>
                          card.carrier === 'browser'
                            ? p.onShowBrowser(card.targetId)
                            : p.onShowBluestacks?.(card.targetId)
                        }
                      >
                        <IconWindow size={12} /> 显示窗口
                      </Btn>
                    )}
                    {card.stopKind === 'google-sheets-device' ? (
                      <>
                        {!isQueued && (
                          <Btn v="danger" disabled={p.busy} onClick={() => p.onStopCard(card)}>
                            <IconStop size={12} /> 停此设备
                          </Btn>
                        )}
                        {card.linkId && (
                          <Btn
                            v="danger"
                            disabled={p.busy}
                            onClick={() =>
                              p.onStopGoogleSheetsLink?.(card.linkId ?? '', card.title)
                            }
                          >
                            <IconStop size={12} /> 停整表任务
                          </Btn>
                        )}
                      </>
                    ) : (
                      <Btn v="danger" disabled={p.busy} onClick={() => p.onStopCard(card)}>
                        <IconStop size={12} /> 停止
                      </Btn>
                    )}
                  </div>
                </div>
                {expanded && (
                  <div className="mt-3 border-t border-slate-100 pt-2.5">
                    {(card.progressText || card.currentTarget || card.resourceCode) && (
                      <div className="mb-2 flex flex-wrap gap-1.5 text-[11px] text-slate-600">
                        {card.progressText && (
                          <span className="rounded bg-slate-100 px-2 py-0.5">
                            进度：{card.progressText}
                          </span>
                        )}
                        {card.currentTarget && (
                          <span className="rounded bg-slate-100 px-2 py-0.5">
                            目标：{card.currentTarget}
                          </span>
                        )}
                        {card.resourceCode && (
                          <span className="rounded bg-slate-100 px-2 py-0.5">
                            资源：{card.resourceCode}
                          </span>
                        )}
                      </div>
                    )}
                    <ol className="flex flex-col gap-1.5">
                      {card.steps.map((step, i) => (
                        <li key={i} className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex min-w-0 items-center gap-2">
                            {step.state === 'done' ? (
                              <IconCheckCircle size={13} className="shrink-0 text-emerald-600" />
                            ) : step.state === 'running' ? (
                              <IconActivity size={13} className="shrink-0 text-blue-600" />
                            ) : step.state === 'failed' ? (
                              <IconAlertTriangle size={13} className="shrink-0 text-rose-600" />
                            ) : (
                              <IconCircle size={13} className="shrink-0 text-slate-300" />
                            )}
                            <span
                              className={`truncate ${
                                step.state === 'done'
                                  ? 'text-slate-400 line-through'
                                  : step.state === 'running'
                                    ? 'font-medium text-slate-900'
                                    : step.state === 'failed'
                                      ? 'font-medium text-rose-700'
                                      : 'text-slate-500'
                              }`}
                            >
                              {i + 1}. {step.label}
                            </span>
                          </span>
                          {step.meta && (
                            <span
                              className={`max-w-[55%] text-[11px] ${
                                step.state === 'failed' ? 'text-rose-600' : 'text-slate-500'
                              }`}
                            >
                              {step.meta}
                            </span>
                          )}
                        </li>
                      ))}
                      {card.closeOnFinish && (
                        <li className="flex items-center gap-2 text-[11px] text-slate-400">
                          <IconCircle size={12} className="shrink-0 text-slate-300" />
                          <span>全部步骤完成后自动关窗</span>
                        </li>
                      )}
                    </ol>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </SlideDrawer>
  );
}
