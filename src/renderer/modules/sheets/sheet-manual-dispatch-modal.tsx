import { useEffect, useMemo, useRef, useState } from 'react';
import { bluestacksDisplayTitle, type BluestacksState } from '../../../shared/bluestacks.js';
import { profileDisplayName, type Group, type Profile } from '../../../shared/contracts.js';
import {
  extractImageUrlFromCell,
  resolveScheduleColumns,
  type GoogleSheetLink,
  type SheetGridSnapshot,
} from '../../../shared/google-sheets.js';
import type { BumperTarget } from '../../../shared/group-bumper.js';
import type { TargetFolder } from '../../../shared/target-list.js';
import { api } from '../../api.js';
import { FinderTargetList } from '../../finder-target-list.js';
import { IconGlobe, IconSmartphone } from '../../icons.js';
import {
  UI_CARD,
  UI_CHECKBOX,
  UI_INPUT_SM,
  UI_MUTED,
  UI_SELECT_SM,
  UiSwitch,
} from '../../ui/primitives.js';
import { BackdropModal, Btn, ErrText, ModalHeading, errMsg } from '../shared/module-ui.js';

interface SelectedRowSummary {
  rowNumber: number;
  caption: string;
  pageLabel: string;
  resourceCode: string;
  dateTimeLabel: string;
  statusText: string;
  thumbnailUrl: string | null;
}

const carrierTabCls = (active: boolean) =>
  `flex-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${
    active
      ? 'border-slate-900 bg-slate-900 text-white'
      : 'border-[var(--line)] bg-white text-slate-700 hover:bg-slate-50'
  }`;

export function SheetManualDispatchModal(p: {
  link: GoogleSheetLink;
  gridSnapshot: SheetGridSnapshot | null;
  selectedRowNumbers: readonly number[];
  activeCarrier?: 'browser' | 'bluestacks';
  selectedProfileIds?: ReadonlySet<string>;
  selectedBluestacksIds?: ReadonlySet<string>;
  profiles: readonly Profile[];
  profileGroups: readonly Group[];
  bluestacksState?: BluestacksState | null;
  sharedGroups?: readonly BumperTarget[];
  onRefreshSharedGroups?: () => Promise<unknown>;
  onDispatched: (summary: string) => void;
  onClose: () => void;
}) {
  const { link, gridSnapshot, profiles, profileGroups, bluestacksState, onClose } = p;
  const cols = useMemo(() => resolveScheduleColumns(gridSnapshot?.headers ?? []), [gridSnapshot]);
  const selectedRowNumbersSorted = useMemo(
    () => [...new Set(p.selectedRowNumbers)].sort((a, b) => a - b),
    [p.selectedRowNumbers],
  );

  const selectedRowSummaries = useMemo<SelectedRowSummary[]>(() => {
    const headers = gridSnapshot?.headers ?? [];
    const rowMap = new Map((gridSnapshot?.rows ?? []).map((r) => [r.rowNumber, r]));
    const cell = (vals: readonly string[], idx: number) =>
      idx >= 0 ? (vals[idx] ?? '').trim() : '';
    return selectedRowNumbersSorted.map((rowNumber) => {
      const r = rowMap.get(rowNumber);
      if (!r) {
        return {
          rowNumber,
          caption: '',
          pageLabel: '',
          resourceCode: '',
          dateTimeLabel: '',
          statusText: '',
          thumbnailUrl: null,
        };
      }
      const caption = cell(r.displayValues, cols.caption);
      const pageLabel = cell(r.displayValues, cols.pageId);
      const resourceCode = cell(r.displayValues, cols.resourceCode);
      const d = cell(r.displayValues, cols.date);
      const t = cell(r.displayValues, cols.time);
      const statusText = cell(r.displayValues, cols.status);
      let thumbnailUrl: string | null = null;
      if (cols.thumbnail >= 0) {
        thumbnailUrl =
          extractImageUrlFromCell(r.values[cols.thumbnail]) ??
          extractImageUrlFromCell(r.displayValues[cols.thumbnail]);
      }
      if (!thumbnailUrl) {
        for (let i = 0; i < headers.length; i++) {
          const header = (headers[i] ?? '').trim();
          const raw = r.values[i] ?? '';
          const display = r.displayValues[i] ?? '';
          if (/头像|頭像|缩略图|縮略圖|image|thumb/i.test(header) || /^=\s*IMAGE\s*\(/i.test(raw)) {
            thumbnailUrl = extractImageUrlFromCell(raw) ?? extractImageUrlFromCell(display);
            if (thumbnailUrl) break;
          }
        }
      }
      return {
        rowNumber,
        caption,
        pageLabel,
        resourceCode,
        dateTimeLabel: [d, t].filter(Boolean).join(' '),
        statusText,
        thumbnailUrl,
      };
    });
  }, [gridSnapshot, cols, selectedRowNumbersSorted]);

  const bsInstances = bluestacksState?.instances ?? [];
  const bsFolders = bluestacksState?.folders ?? [];

  const [initBrowserIds] = useState<string[]>(() =>
    [...(p.selectedProfileIds ?? [])].filter((id) => profiles.some((pr) => pr.id === id)),
  );
  const [initBsIds] = useState<string[]>(() =>
    [...(p.selectedBluestacksIds ?? [])].filter((id) => bsInstances.some((i) => i.id === id)),
  );
  const initCarrier: 'browser' | 'bluestacks' = useMemo(() => {
    if (p.activeCarrier === 'bluestacks' && initBsIds.length > 0) return 'bluestacks';
    if (p.activeCarrier === 'browser' && initBrowserIds.length > 0) return 'browser';
    if (initBsIds.length > 0 && initBrowserIds.length === 0) return 'bluestacks';
    if (initBrowserIds.length > 0 && initBsIds.length === 0) return 'browser';
    if (p.activeCarrier) return p.activeCarrier;
    if (link.scheduleConfig?.executionCarrier === 'bluestacks' && bsInstances.length > 0)
      return 'bluestacks';
    return 'browser';
  }, [
    p.activeCarrier,
    initBsIds.length,
    initBrowserIds.length,
    link.scheduleConfig?.executionCarrier,
    bsInstances.length,
  ]);

  const [carrier, setCarrier] = useState<'browser' | 'bluestacks'>(initCarrier);
  const [accountSearch, setAccountSearch] = useState('');
  const [selectedBrowserIds, setSelectedBrowserIds] = useState<Set<string>>(
    () => new Set(initBrowserIds),
  );
  const [selectedBsIds, setSelectedBsIds] = useState<Set<string>>(() => new Set(initBsIds));

  const [fallbackGroups, setFallbackGroups] = useState<BumperTarget[]>([]);
  const [groupFolders, setGroupFolders] = useState<TargetFolder[]>([]);
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set());
  const [postToTimeline, setPostToTimeline] = useState(false);
  const [closeOnFinish, setCloseOnFinish] = useState(
    link.scheduleConfig?.closeBluestacksOnFinish ?? true,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .targetFolders('shared_groups')
      .then((res) => {
        if (!cancelled) setGroupFolders(res);
      })
      .catch(() => {});
    if (!p.sharedGroups?.length) {
      void api
        .posterState()
        .then((st) => {
          if (!cancelled && st.groups?.length) setFallbackGroups(st.groups);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [p.sharedGroups?.length]);

  const effectiveGroups = useMemo(
    () => (p.sharedGroups?.length ? p.sharedGroups : fallbackGroups),
    [p.sharedGroups, fallbackGroups],
  );

  const filteredBrowserProfiles = useMemo(() => {
    const q = accountSearch.trim().toLowerCase();
    return profiles
      .filter((pr) => {
        if (!q) return true;
        const text =
          `${profileDisplayName(pr)} ${pr.account.name ?? ''} ${pr.account.id ?? ''}`.toLowerCase();
        return text.includes(q);
      })
      .sort((a, b) => {
        const aChecked = selectedBrowserIds.has(a.id) ? 0 : 1;
        const bChecked = selectedBrowserIds.has(b.id) ? 0 : 1;
        if (aChecked !== bChecked) return aChecked - bChecked;
        const aOnline = a.online ? 0 : 1;
        const bOnline = b.online ? 0 : 1;
        return aOnline - bOnline;
      });
  }, [profiles, accountSearch, selectedBrowserIds]);

  const filteredBsInstances = useMemo(() => {
    const q = accountSearch.trim().toLowerCase();
    return bsInstances
      .filter((inst) => {
        if (!q) return true;
        const text =
          `${bluestacksDisplayTitle(inst)} ${inst.accountName} ${inst.accountId}`.toLowerCase();
        return text.includes(q);
      })
      .sort((a, b) => {
        const aChecked = selectedBsIds.has(a.id) ? 0 : 1;
        const bChecked = selectedBsIds.has(b.id) ? 0 : 1;
        if (aChecked !== bChecked) return aChecked - bChecked;
        const aOnline = a.online ? 0 : 1;
        const bOnline = b.online ? 0 : 1;
        return aOnline - bOnline;
      });
  }, [bsInstances, accountSearch, selectedBsIds]);

  const activeAccountIds = carrier === 'browser' ? selectedBrowserIds : selectedBsIds;
  const setActiveAccountIds = carrier === 'browser' ? setSelectedBrowserIds : setSelectedBsIds;
  const onlineAccountIds =
    carrier === 'browser'
      ? profiles.filter((pr) => pr.online).map((pr) => pr.id)
      : bsInstances.filter((i) => i.online).map((i) => i.id);
  const initCountForActiveCarrier =
    carrier === 'browser' ? initBrowserIds.length : initBsIds.length;

  const toggleInSet = <T,>(setter: (fn: (prev: Set<T>) => Set<T>) => void, item: T) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(item)) next.delete(item);
      else next.add(item);
      return next;
    });
  };

  const handleSubmit = () => {
    if (submitting) return;
    if (!selectedRowNumbersSorted.length) {
      setError('请先在排贴表中勾选至少 1 条贴文行');
      return;
    }
    if (!activeAccountIds.size) {
      setError(carrier === 'browser' ? '请至少选择 1 个浏览器账号' : '请至少选择 1 个蓝蝶模拟器');
      return;
    }
    if (!selectedGroups.size && !postToTimeline) {
      setError('请至少选择 1 个目标小组，或开启「同时发时间线」');
      return;
    }
    setSubmitting(true);
    setError('');
    void api
      .googleSheetsManualDispatch({
        id: link.id,
        rowNumbers: selectedRowNumbersSorted,
        carrier,
        accountIds: [...activeAccountIds],
        groupIds: [...selectedGroups],
        postToTimeline,
        closeOnFinish,
      })
      .then((res) => {
        p.onDispatched(res.summary);
        if (mountedRef.current) onClose();
      })
      .catch((err) => {
        if (mountedRef.current) setError(errMsg(err, '手动发帖启动失败'));
      })
      .finally(() => {
        if (mountedRef.current) setSubmitting(false);
      });
  };

  const canSubmit =
    !submitting &&
    selectedRowNumbersSorted.length > 0 &&
    activeAccountIds.size > 0 &&
    (selectedGroups.size > 0 || postToTimeline);

  return (
    <BackdropModal
      label="立即发选中贴"
      modalClass="w-[min(860px,94vw)] max-h-[90vh]"
      onClose={onClose}
    >
      <ModalHeading
        title={`立即发选中贴 · ${link.title}`}
        subtitle="确认左侧已选执行账号并选择目标小组后，立即发布已在排贴表勾选的贴文"
        onClose={onClose}
      />

      <div className="flex shrink-0 flex-col gap-1.5 rounded-xl border border-[var(--line)] bg-slate-50/80 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <strong className="font-semibold text-slate-900">
            已选贴文（{selectedRowSummaries.length} 条）
          </strong>
          <span className="text-[11px] text-[var(--text-3)]">
            来自排贴表勾选；如需调整素材请关闭弹框返回表格修改
          </span>
        </div>
        <div className="flex max-h-[104px] flex-wrap gap-1.5 overflow-y-auto pr-0.5">
          {selectedRowSummaries.map((row) => (
            <div
              key={row.rowNumber}
              className="flex max-w-[260px] items-center gap-2 rounded-lg border border-[var(--line)] bg-white px-2 py-1 text-xs"
            >
              {row.thumbnailUrl && (
                <img
                  src={row.thumbnailUrl}
                  alt={`第 ${row.rowNumber} 行缩略图`}
                  className="h-8 w-8 shrink-0 rounded border border-slate-200 object-cover"
                />
              )}
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-1">
                  <span className="font-mono text-[11px] font-semibold text-[var(--brand)]">
                    #{row.rowNumber}
                  </span>
                  {(row.resourceCode || row.pageLabel) && (
                    <span className="truncate rounded bg-slate-100 px-1 py-0 text-[10px] font-medium text-slate-700">
                      {row.resourceCode || row.pageLabel}
                    </span>
                  )}
                </div>
                <span
                  className="truncate text-[11px] text-slate-800"
                  title={row.caption || '（纯素材贴文）'}
                >
                  {row.caption || '（纯素材贴文）'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto lg:grid-cols-2">
        {/* Pane 1: Confirm Carrier & Accounts */}
        <div className={`${UI_CARD} flex min-h-[280px] flex-col gap-2 overflow-hidden p-3`}>
          <div className="flex items-center justify-between gap-2 text-xs">
            <strong className="font-semibold text-slate-900">1. 确认执行账号</strong>
            <span className={UI_MUTED}>已选 {activeAccountIds.size} 个</span>
          </div>
          <div className="flex gap-1.5" role="tablist" aria-label="选择执行载体">
            <button
              type="button"
              role="tab"
              aria-selected={carrier === 'browser'}
              className={carrierTabCls(carrier === 'browser')}
              onClick={() => setCarrier('browser')}
            >
              <IconGlobe size={13} /> Chrome ({profiles.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={carrier === 'bluestacks'}
              className={carrierTabCls(carrier === 'bluestacks')}
              onClick={() => setCarrier('bluestacks')}
            >
              <IconSmartphone size={13} /> 蓝蝶 ({bsInstances.length})
            </button>
          </div>
          {activeAccountIds.size === 0 ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800">
              左侧尚未勾选执行账号，请直接在此勾选，或关闭弹框回左侧选择
            </div>
          ) : initCountForActiveCarrier > 0 ? (
            <div className="text-[11px] text-[var(--text-3)]">已同步左侧选中，可在此确认或微调</div>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="search"
              className={`${UI_INPUT_SM} min-w-[110px] flex-1`}
              placeholder={carrier === 'browser' ? '搜索浏览器/FB号…' : '搜索蓝蝶窗口/FB号…'}
              value={accountSearch}
              onChange={(e) => setAccountSearch(e.target.value)}
            />
            <Btn
              disabled={onlineAccountIds.length === 0}
              onClick={() => setActiveAccountIds(new Set(onlineAccountIds))}
            >
              全选在线 ({onlineAccountIds.length})
            </Btn>
            <Btn
              disabled={activeAccountIds.size === 0}
              onClick={() => setActiveAccountIds(new Set())}
            >
              清空
            </Btn>
            {(carrier === 'browser' ? profileGroups : bsFolders).length > 0 && (
              <select
                className={UI_SELECT_SM}
                aria-label="按分组快选账号"
                value=""
                onChange={(e) => {
                  const gid = e.target.value;
                  if (!gid) return;
                  if (carrier === 'browser') {
                    setSelectedBrowserIds(
                      new Set(profiles.filter((pr) => pr.groupId === gid).map((pr) => pr.id)),
                    );
                  } else {
                    setSelectedBsIds(
                      new Set(bsInstances.filter((i) => i.folderId === gid).map((i) => i.id)),
                    );
                  }
                }}
              >
                <option value="">按分组快选…</option>
                {(carrier === 'browser' ? profileGroups : bsFolders).map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-0.5">
            {carrier === 'browser' ? (
              !filteredBrowserProfiles.length ? (
                <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--line)] p-4 text-xs text-[var(--muted)]">
                  暂无可选浏览器账号
                </div>
              ) : (
                filteredBrowserProfiles.map((pr) => {
                  const checked = selectedBrowserIds.has(pr.id);
                  return (
                    <label
                      key={pr.id}
                      className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 text-xs transition-colors ${
                        checked
                          ? 'border-[var(--brand)] bg-[var(--brand-soft)]/50'
                          : 'border-[var(--line)] bg-white hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        className={UI_CHECKBOX}
                        checked={checked}
                        aria-label={`选择浏览器 ${profileDisplayName(pr)}`}
                        onChange={() => toggleInSet(setSelectedBrowserIds, pr.id)}
                      />
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          pr.online ? 'bg-emerald-500' : 'bg-slate-300'
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-slate-900">
                        {profileDisplayName(pr)}
                      </span>
                      {pr.account.name && (
                        <span className="max-w-[110px] truncate text-[11px] text-[var(--text-3)]">
                          {pr.account.name}
                        </span>
                      )}
                    </label>
                  );
                })
              )
            ) : !filteredBsInstances.length ? (
              <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--line)] p-4 text-xs text-[var(--muted)]">
                暂无可选蓝蝶窗口
              </div>
            ) : (
              filteredBsInstances.map((inst) => {
                const checked = selectedBsIds.has(inst.id);
                return (
                  <label
                    key={inst.id}
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2 py-1.5 text-xs transition-colors ${
                      checked
                        ? 'border-[var(--brand)] bg-[var(--brand-soft)]/50'
                        : 'border-[var(--line)] bg-white hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      className={UI_CHECKBOX}
                      checked={checked}
                      aria-label={`选择蓝蝶 ${bluestacksDisplayTitle(inst)}`}
                      onChange={() => toggleInSet(setSelectedBsIds, inst.id)}
                    />
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        inst.online ? 'bg-emerald-500' : 'bg-slate-300'
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium text-slate-900">
                      {bluestacksDisplayTitle(inst)}
                    </span>
                    {inst.accountName && (
                      <span className="max-w-[110px] truncate text-[11px] text-[var(--text-3)]">
                        {inst.accountName}
                      </span>
                    )}
                  </label>
                );
              })
            )}
          </div>
        </div>

        {/* Pane 2: Target Groups */}
        <div className="flex min-h-[280px] flex-col overflow-hidden">
          <FinderTargetList
            title="2. 选择目标小组"
            countLabel="累计发帖"
            listKind="shared_groups"
            items={effectiveGroups.map((g) => ({ ...g, count: g.totalBumpedCount }))}
            selected={selectedGroups}
            onSelect={setSelectedGroups}
            disabled={submitting}
            onFolders={setGroupFolders}
            onDelete={async (ids) => {
              await api.posterAction('groups/delete', { ids });
              await p.onRefreshSharedGroups?.();
            }}
            onChanged={async () => {
              await p.onRefreshSharedGroups?.();
              const refreshed = await api.posterState().catch(() => null);
              if (refreshed?.groups) setFallbackGroups(refreshed.groups);
            }}
          />
          {groupFolders.length === 0 && effectiveGroups.length === 0 && (
            <p className="mt-1 text-[11px] text-[var(--muted)]">
              小组列表为空时，仍可开启下方「同时发时间线」发布到所选账号个人/专页时间线。
            </p>
          )}
        </div>
      </div>

      <ErrText msg={error} />

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <UiSwitch
            checked={postToTimeline}
            label="同时发时间线"
            ariaLabel="同时发时间线"
            onCheckedChange={setPostToTimeline}
          />
          <UiSwitch
            checked={closeOnFinish}
            label="完成后关闭离线启动的窗口"
            ariaLabel="完成后关闭离线启动的窗口"
            onCheckedChange={setCloseOnFinish}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-[var(--text-2)]">
            已选 {selectedRowNumbersSorted.length} 条贴文 · {activeAccountIds.size} 个账号 ·{' '}
            {selectedGroups.size} 个小组{postToTimeline ? ' + 时间线' : ''}
          </span>
          <Btn sm={false} onClick={onClose}>
            取消
          </Btn>
          <Btn v="primary" sm={false} disabled={!canSubmit} onClick={handleSubmit}>
            {submitting ? '启动中…' : '立即开始发帖'}
          </Btn>
        </div>
      </footer>
    </BackdropModal>
  );
}
