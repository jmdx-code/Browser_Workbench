import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BluestacksState } from '../../../shared/bluestacks.js';
import type { Group, Profile } from '../../../shared/contracts.js';
import {
  resolveScheduleColumns,
  type GoogleSheetLink,
  type GoogleSheetsOverview,
  type PostRecordsSheetConfig,
  type PostRecordsSheetConfigPatch,
  type PostScheduleSheetConfig,
  type PostScheduleSheetConfigPatch,
  type SheetGridRow,
  type SheetGridSnapshot,
} from '../../../shared/google-sheets.js';
import type { BumperTarget } from '../../../shared/group-bumper.js';
import { api } from '../../api.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { IconActivity, IconClock } from '../../icons.js';
import { UI_ROW } from '../../ui/primitives.js';
import { Btn, errMsg } from '../shared/module-ui.js';
import { GoogleSheetsTopbar } from './google-sheets-topbar.js';
import { SheetBottomTabs } from './sheet-bottom-tabs.js';
import { RecordsBumpConfigModal, RecordsFrequencyModal } from './sheet-config-modal.js';
import { SheetConnectModal } from './sheet-connect-modal.js';
import { SheetDataGrid } from './sheet-data-grid.js';
import { SheetManualDispatchModal } from './sheet-manual-dispatch-modal.js';

export type SheetsPageKind = 'post_schedule' | 'post_records';

const KIND_ORDER: readonly SheetsPageKind[] = ['post_schedule', 'post_records'];
const KIND_META: Record<SheetsPageKind, [string, string, string]> = {
  post_schedule: [
    '排贴表',
    '连接排贴表',
    '连接排贴表后，可在顶部直接选择发帖记录表与执行方式并开启自动发帖。',
  ],
  post_records: [
    '发帖记录',
    '连接发帖记录表',
    '连接发帖记录表后，可在顶部选择顶贴账号组、编辑本机名并开启自动顶贴。',
  ],
};

function mergeScheduleCfg(
  base: PostScheduleSheetConfig | undefined,
  patch: PostScheduleSheetConfigPatch,
): PostScheduleSheetConfig | undefined {
  if (!base) return undefined;
  return { ...base, ...patch };
}

function mergeRecordsCfg(
  base: PostRecordsSheetConfig | undefined,
  patch: PostRecordsSheetConfigPatch,
): PostRecordsSheetConfig | undefined {
  if (!base) return undefined;
  return {
    ...base,
    ...patch,
    bumperSettings: patch.bumperSettings
      ? { ...base.bumperSettings, ...patch.bumperSettings }
      : base.bumperSettings,
  };
}

const clientGridCache = new Map<string, { snapshot: SheetGridSnapshot; cachedAt: number }>();
export function clearGoogleSheetsGridCache(linkId?: string): void {
  if (linkId) clientGridCache.delete(linkId);
  else clientGridCache.clear();
}

export function GoogleSheetsPage(p: {
  kind: SheetsPageKind;
  overview: GoogleSheetsOverview | null;
  onOverview: (next: GoogleSheetsOverview) => void;
  profileGroups: readonly Group[];
  profiles: readonly Profile[];
  bluestacksState?: BluestacksState | null;
  sharedGroups?: readonly BumperTarget[];
  activeCarrier?: 'browser' | 'bluestacks';
  selectedProfileIds?: ReadonlySet<string>;
  selectedBluestacksIds?: ReadonlySet<string>;
  onRefreshSharedGroups?: () => Promise<unknown>;
  globalMaxConcurrency?: number | null;
  onSelectKind?: (kind: SheetsPageKind) => void;
  onOpenAuthMenu: () => void;
  onOpenRiskLimits?: ((carrier: 'browser' | 'bluestacks') => void) | undefined;
  onAfterLibrarySync?: () => void;
  onNotify: (msg: string) => void;
}) {
  const { kind, overview, onOverview, onOpenAuthMenu, onNotify } = p;
  const [title, addLabel, emptyHint] = KIND_META[kind];

  const patchQueueByLinkRef = useRef<Map<string, Promise<void>>>(new Map());
  const inFlightPatchLinksRef = useRef<Map<string, number>>(new Map());
  const localCommittedCfgRef = useRef<
    Map<
      string,
      {
        scheduleConfig?: PostScheduleSheetConfig;
        recordsConfig?: PostRecordsSheetConfig;
      }
    >
  >(new Map());
  const [patchingConfig, setPatchingConfig] = useState(false);

  const effectiveOverview = useMemo(() => {
    if (!overview) return null;
    const inFlight = inFlightPatchLinksRef.current;
    if (inFlight.size === 0) return overview;
    let changed = false;
    const links = overview.links.map((l) => {
      if ((inFlight.get(l.id) ?? 0) <= 0) return l;
      const committed = localCommittedCfgRef.current.get(l.id);
      if (!committed) return l;
      changed = true;
      return {
        ...l,
        ...(committed.scheduleConfig ? { scheduleConfig: committed.scheduleConfig } : {}),
        ...(committed.recordsConfig ? { recordsConfig: committed.recordsConfig } : {}),
      };
    });
    return changed ? { ...overview, links } : overview;
  }, [overview, patchingConfig]);

  const overviewRef = useRef(effectiveOverview);
  const prevOverviewPropRef = useRef(overview);
  if (prevOverviewPropRef.current !== overview) {
    prevOverviewPropRef.current = overview;
    overviewRef.current = effectiveOverview;
  }

  const linksOfKind = useMemo(
    () => (effectiveOverview?.links ?? []).filter((l) => l.kind === kind),
    [effectiveOverview?.links, kind],
  );
  const allRecordLinks = useMemo(
    () => (effectiveOverview?.links ?? []).filter((l) => l.kind === 'post_records'),
    [effectiveOverview?.links],
  );

  const [activeLinkId, setActiveLinkId] = useState<string | null>(null),
    [gridByLink, setGridByLink] = useState<Record<string, SheetGridSnapshot>>(() =>
      Object.fromEntries([...clientGridCache.entries()].map(([id, e]) => [id, e.snapshot])),
    ),
    [gridLoading, setGridLoading] = useState(false),
    [busyAction, setBusyAction] = useState<string | null>(null),
    [stoppingLink, setStoppingLink] = useState(false),
    [connectTarget, setConnectTarget] = useState<{
      kind: 'post_schedule' | 'post_records';
      bindScheduleId?: string;
    } | null>(null),
    [modal, setModal] = useState<'bump' | 'freq' | 'manual' | null>(null),
    [selectedScheduleRows, setSelectedScheduleRows] = useState<Set<number>>(new Set()),
    [logsExpanded, setLogsExpanded] = useState(false),
    [confirmDisconnect, setConfirmDisconnect] = useState<GoogleSheetLink | null>(null);

  const activeLink = useMemo(
    () =>
      (activeLinkId && linksOfKind.find((l) => l.id === activeLinkId)) || linksOfKind[0] || null,
    [linksOfKind, activeLinkId],
  );
  useEffect(() => {
    if (activeLink && activeLink.id !== activeLinkId) setActiveLinkId(activeLink.id);
    else if (!activeLink && activeLinkId !== null) setActiveLinkId(null);
  }, [activeLink, activeLinkId]);
  useEffect(() => {
    setSelectedScheduleRows(new Set());
  }, [activeLink?.id]);

  const refreshOverview = useCallback(async () => {
    const next = await api.googleSheetsOverview();
    onOverview(next);
    return next;
  }, [onOverview]);

  const [machineNameDraft, setMachineNameDraft] = useState('');
  const machineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null),
    machineSavedRef = useRef<{ linkId: string; value: string } | null>(null),
    machineLatestRef = useRef<{ linkId: string; value: string } | null>(null);
  const flushMachineName = useCallback(
    async (override?: { linkId: string; value: string }) => {
      if (machineTimerRef.current) clearTimeout(machineTimerRef.current);
      machineTimerRef.current = null;
      const target = override ?? machineLatestRef.current;
      if (!target) return;
      const norm = target.value.trim() || '电脑1号';
      if (
        machineSavedRef.current?.linkId === target.linkId &&
        machineSavedRef.current.value === norm
      )
        return;
      try {
        await api.googleSheetsUpdateLink({
          id: target.linkId,
          recordsConfig: { machineName: norm },
        });
        machineSavedRef.current = { linkId: target.linkId, value: norm };
        await refreshOverview();
      } catch (err) {
        onNotify(errMsg(err, '保存本机名称失败'));
      }
    },
    [onNotify, refreshOverview],
  );
  const activeRecMachine =
    activeLink?.kind === 'post_records' ? (activeLink.recordsConfig?.machineName ?? '电脑1号') : '';
  const activeRecId = activeLink?.kind === 'post_records' ? activeLink.id : null;
  useEffect(() => {
    if (
      machineLatestRef.current &&
      machineLatestRef.current.linkId !== activeRecId &&
      machineTimerRef.current
    )
      void flushMachineName(machineLatestRef.current);
    if (!activeRecId) {
      machineSavedRef.current = null;
      machineLatestRef.current = null;
      setMachineNameDraft('');
      return;
    }
    if (
      machineSavedRef.current?.linkId !== activeRecId ||
      (machineTimerRef.current === null && machineSavedRef.current.value !== activeRecMachine)
    ) {
      machineSavedRef.current = { linkId: activeRecId, value: activeRecMachine };
      machineLatestRef.current = { linkId: activeRecId, value: activeRecMachine };
      setMachineNameDraft(activeRecMachine);
    }
  }, [activeRecId, activeRecMachine, flushMachineName]);
  useEffect(
    () => () => {
      if (!machineTimerRef.current || !machineLatestRef.current) return;
      clearTimeout(machineTimerRef.current);
      const pending = machineLatestRef.current,
        norm = pending.value.trim() || '电脑1号';
      if (
        machineSavedRef.current?.linkId !== pending.linkId ||
        machineSavedRef.current.value !== norm
      )
        void api
          .googleSheetsUpdateLink({ id: pending.linkId, recordsConfig: { machineName: norm } })
          .catch(() => {});
    },
    [],
  );

  const failedGridLinksRef = useRef<Set<string>>(new Set()),
    activeGridReqSeqRef = useRef(0),
    activeLinkIdRef = useRef<string | null>(activeLink?.id ?? null);
  activeLinkIdRef.current = activeLink?.id ?? null;

  const isAuthorized = Boolean(effectiveOverview?.auth.authorized);
  const prevAuthorizedRef = useRef<boolean>(isAuthorized);
  useEffect(() => {
    const wasAuthorized = prevAuthorizedRef.current;
    prevAuthorizedRef.current = isAuthorized;
    if (!wasAuthorized && isAuthorized) failedGridLinksRef.current.clear();
  }, [isAuthorized]);

  const loadGrid = useCallback(
    async (linkId: string, manual = false, silent = false) => {
      if (!effectiveOverview?.auth.authorized) return;
      if (manual) failedGridLinksRef.current.delete(linkId);
      const reqSeq = silent ? activeGridReqSeqRef.current : ++activeGridReqSeqRef.current;
      if (!silent) setGridLoading(true);
      try {
        const snap = await api.googleSheetsReadGrid(linkId, manual);
        failedGridLinksRef.current.delete(linkId);
        clientGridCache.set(linkId, { snapshot: snap, cachedAt: Date.now() });
        setGridByLink((prev) => ({ ...prev, [linkId]: snap }));
      } catch (err) {
        failedGridLinksRef.current.add(linkId);
        if (!silent && activeLinkIdRef.current === linkId && activeGridReqSeqRef.current === reqSeq)
          onNotify(errMsg(err, '读取 Google 表格内容失败'));
      } finally {
        if (!silent && activeGridReqSeqRef.current === reqSeq) setGridLoading(false);
      }
    },
    [effectiveOverview?.auth.authorized, onNotify],
  );

  const activeLinkIdResolved = activeLink?.id ?? null;
  useEffect(() => {
    if (
      !activeLinkIdResolved ||
      !effectiveOverview?.auth.authorized ||
      failedGridLinksRef.current.has(activeLinkIdResolved)
    )
      return;
    const cached = clientGridCache.get(activeLinkIdResolved);
    if (!cached) return void loadGrid(activeLinkIdResolved, false, false);
    setGridByLink((prev) =>
      prev[activeLinkIdResolved] === cached.snapshot
        ? prev
        : { ...prev, [activeLinkIdResolved]: cached.snapshot },
    );
    if (Date.now() - cached.cachedAt > 60_000) void loadGrid(activeLinkIdResolved, false, true);
  }, [activeLinkIdResolved, effectiveOverview?.auth.authorized, loadGrid]);

  const activeGrid = activeLink ? (gridByLink[activeLink.id] ?? null) : null;
  const scheduleCols = useMemo(
    () => resolveScheduleColumns(activeGrid?.headers ?? []),
    [activeGrid?.headers],
  );
  const isScheduleRowSelectable = useCallback(
    (row: SheetGridRow) => {
      if (row.isHintRow) return false;
      if (scheduleCols.caption < 0 && scheduleCols.media < 0) {
        return (
          row.displayValues.some((v) => v.trim().length > 0) ||
          row.values.some((v) => v.trim().length > 0)
        );
      }
      const cap =
        scheduleCols.caption >= 0
          ? (
              row.displayValues[scheduleCols.caption] ??
              row.values[scheduleCols.caption] ??
              ''
            ).trim()
          : '';
      const media =
        scheduleCols.media >= 0
          ? (row.displayValues[scheduleCols.media] ?? row.values[scheduleCols.media] ?? '').trim()
          : '';
      return cap.length > 0 || media.length > 0;
    },
    [scheduleCols],
  );
  useEffect(() => {
    if (kind !== 'post_schedule' || !activeGrid) return;
    const valid = new Set(activeGrid.rows.filter(isScheduleRowSelectable).map((r) => r.rowNumber));
    setSelectedScheduleRows((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const n of prev) {
        if (valid.has(n)) next.add(n);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [kind, activeGrid, isScheduleRowSelectable]);
  const activeLogs = useMemo(() => {
    const logs = effectiveOverview?.logs ?? [];
    return activeLink
      ? logs.filter((i) => i.linkId === activeLink.id || i.linkId === null).slice(0, 30)
      : logs.slice(0, 20);
  }, [effectiveOverview?.logs, activeLink]);

  async function runAction(
    label: string,
    work: () => Promise<string | void>,
    options?: { skipReloadGrid?: boolean },
  ) {
    if (busyAction) return;
    setBusyAction(label);
    try {
      const msg = await work();
      await refreshOverview();
      if (!options?.skipReloadGrid && activeLink) await loadGrid(activeLink.id, true);
      if (msg) onNotify(msg);
    } catch (err) {
      onNotify(errMsg(err, `${label}失败`));
    } finally {
      setBusyAction(null);
    }
  }

  async function stopActiveLink(linkId: string) {
    if (stoppingLink) return;
    setStoppingLink(true);
    try {
      await api.googleSheetsStopLink(linkId);
      await refreshOverview();
      onNotify('已发送停止指令');
    } catch (err) {
      onNotify(errMsg(err, '发送停止指令失败'));
    } finally {
      setStoppingLink(false);
    }
  }

  const syncPatchingIndicator = () => {
    let anyPending = false;
    for (const count of inFlightPatchLinksRef.current.values()) {
      if (count > 0) {
        anyPending = true;
        break;
      }
    }
    setPatchingConfig(anyPending);
  };

  function patchLinkCfg<K extends 'scheduleConfig' | 'recordsConfig'>(
    key: K,
    linkId: string,
    patch: K extends 'scheduleConfig' ? PostScheduleSheetConfigPatch : PostRecordsSheetConfigPatch,
    options?: { toast?: string; rethrow?: boolean },
  ): Promise<void> {
    inFlightPatchLinksRef.current.set(linkId, (inFlightPatchLinksRef.current.get(linkId) ?? 0) + 1);
    syncPatchingIndicator();

    const cur = overviewRef.current;
    const prevCommitted = localCommittedCfgRef.current.get(linkId);
    const curLink = cur?.links.find((l) => l.id === linkId);
    const nextSched =
      key === 'scheduleConfig'
        ? mergeScheduleCfg(
            prevCommitted?.scheduleConfig ?? curLink?.scheduleConfig,
            patch as PostScheduleSheetConfigPatch,
          )
        : (prevCommitted?.scheduleConfig ?? curLink?.scheduleConfig);
    const nextRec =
      key === 'recordsConfig'
        ? mergeRecordsCfg(
            prevCommitted?.recordsConfig ?? curLink?.recordsConfig,
            patch as PostRecordsSheetConfigPatch,
          )
        : (prevCommitted?.recordsConfig ?? curLink?.recordsConfig);

    localCommittedCfgRef.current.set(linkId, {
      ...(nextSched ? { scheduleConfig: nextSched } : {}),
      ...(nextRec ? { recordsConfig: nextRec } : {}),
    });

    if (cur) {
      const nextOverview: GoogleSheetsOverview = {
        ...cur,
        links: cur.links.map((l) =>
          l.id === linkId
            ? {
                ...l,
                ...(nextSched ? { scheduleConfig: nextSched } : {}),
                ...(nextRec ? { recordsConfig: nextRec } : {}),
              }
            : l,
        ),
      };
      overviewRef.current = nextOverview;
      onOverview(nextOverview);
    }

    const prevQueue = patchQueueByLinkRef.current.get(linkId) ?? Promise.resolve();
    const runTask = async () => {
      try {
        const updated = await api.googleSheetsUpdateLink({ id: linkId, [key]: patch });
        const remaining = (inFlightPatchLinksRef.current.get(linkId) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightPatchLinksRef.current.delete(linkId);
          localCommittedCfgRef.current.delete(linkId);
          const latest = overviewRef.current;
          if (latest) {
            const committedOverview: GoogleSheetsOverview = {
              ...latest,
              links: latest.links.map((l) => (l.id === updated.id ? updated : l)),
            };
            overviewRef.current = committedOverview;
            onOverview(committedOverview);
          } else {
            await refreshOverview();
          }
        } else {
          inFlightPatchLinksRef.current.set(linkId, remaining);
        }
        syncPatchingIndicator();
        if (options?.toast) onNotify(options.toast);
      } catch (err) {
        const remaining = (inFlightPatchLinksRef.current.get(linkId) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightPatchLinksRef.current.delete(linkId);
          localCommittedCfgRef.current.delete(linkId);
          await refreshOverview().catch(() => {});
        } else {
          inFlightPatchLinksRef.current.set(linkId, remaining);
        }
        syncPatchingIndicator();
        onNotify(errMsg(err, '保存设置失败'));
        if (options?.rethrow) throw err;
      }
    };

    const nextQueue = prevQueue.then(runTask, runTask);
    const settledQueue = nextQueue.catch(() => {});
    patchQueueByLinkRef.current.set(linkId, settledQueue);
    void settledQueue.finally(() => {
      if (patchQueueByLinkRef.current.get(linkId) === settledQueue)
        patchQueueByLinkRef.current.delete(linkId);
    });
    return nextQueue;
  }

  const isRunning = Boolean(activeLink && activeLink.runtime.activeRunningCount > 0);
  const prevRunningRef = useRef<{ linkId: string | null; running: boolean }>({
    linkId: null,
    running: false,
  });
  useEffect(() => {
    const linkId = activeLink?.id ?? null;
    const prev = prevRunningRef.current;
    prevRunningRef.current = { linkId, running: isRunning };
    if (linkId && prev.linkId === linkId && prev.running && !isRunning && isAuthorized) {
      void loadGrid(linkId, true, true);
    }
  }, [activeLink?.id, isRunning, isAuthorized, loadGrid]);
  const overviewGlobalConcurrency =
    (effectiveOverview as { globalMaxConcurrency?: number | null } | null)?.globalMaxConcurrency ??
    null;
  const effectiveGlobalConcurrency = p.globalMaxConcurrency ?? overviewGlobalConcurrency;
  const isAutoEnabled =
    activeLink?.kind === 'post_schedule'
      ? Boolean(activeLink.scheduleConfig?.enabled)
      : activeLink?.kind === 'post_records'
        ? Boolean(activeLink.recordsConfig?.enabled)
        : false;

  const kindOptions = useMemo(() => {
    const links = effectiveOverview?.links ?? [];
    return KIND_ORDER.map((value) => {
      const matching = links.filter((l) => l.kind === value);
      const autoActive = matching.some((l) =>
        value === 'post_schedule'
          ? Boolean(l.scheduleConfig?.enabled)
          : Boolean(l.recordsConfig?.enabled),
      );
      return { value, label: KIND_META[value][0], count: matching.length, autoActive };
    });
  }, [effectiveOverview?.links]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2 overflow-hidden bg-[var(--bg)] p-3">
      {p.onSelectKind && (
        <div className="flex shrink-0 items-center justify-between gap-2 pt-0.5">
          <div
            className="inline-flex h-9 items-center gap-1 rounded-xl border border-[var(--line-strong)] bg-slate-100/90 p-1 shadow-2xs"
            role="tablist"
            aria-label="切换云表类型"
          >
            {kindOptions.map((opt) => {
              const active = kind === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => p.onSelectKind?.(opt.value)}
                  className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold whitespace-nowrap transition-all ${
                    active
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-white/80 hover:text-slate-900'
                  }`}
                >
                  {opt.value === 'post_schedule' ? (
                    <IconClock size={14} />
                  ) : (
                    <IconActivity size={14} />
                  )}
                  <span>{opt.label}</span>
                  {opt.count > 0 && (
                    <span
                      className={`inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 py-0.2 text-[11px] font-bold tabular-nums ${
                        active ? 'bg-white/20 text-white' : 'bg-slate-200/80 text-slate-700'
                      }`}
                    >
                      {opt.count}
                    </span>
                  )}
                  {opt.autoActive && (
                    <i
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        active ? 'bg-emerald-400' : 'bg-emerald-500'
                      }`}
                      title="已开启自动运行"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {!isAuthorized && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <div className={UI_ROW}>
            <strong>
              {effectiveOverview?.auth.lastError
                ? 'Google 表格授权已失效'
                : '尚未完成 Google 表格授权'}
            </strong>
            <span className="text-xs text-amber-800">
              {effectiveOverview?.auth.lastError || '请先前往授权与图床设置完成 Google 授权。'}
            </span>
          </div>
          <Btn v="primary" onClick={onOpenAuthMenu}>
            前往授权设置
          </Btn>
        </div>
      )}
      <GoogleSheetsTopbar
        kind={kind}
        title={title}
        addLabel={addLabel}
        activeLink={activeLink}
        allRecordLinks={allRecordLinks}
        profileGroups={p.profileGroups}
        profiles={p.profiles}
        bluestacksState={p.bluestacksState}
        isAuthorized={isAuthorized}
        isRunning={isRunning}
        isAutoEnabled={isAutoEnabled}
        busyAction={busyAction}
        stoppingLink={stoppingLink}
        patchingConfig={patchingConfig}
        machineNameDraft={machineNameDraft}
        selectedRowCount={kind === 'post_schedule' ? selectedScheduleRows.size : 0}
        onOpenConnect={() => setConnectTarget({ kind })}
        onOpenConnectRecordForSchedule={(id) =>
          setConnectTarget({ kind: 'post_records', bindScheduleId: id })
        }
        onOpenBumpModal={() => setModal('bump')}
        onOpenFreqModal={() => setModal('freq')}
        onOpenManualDispatch={() => {
          if (selectedScheduleRows.size === 0) {
            onNotify('请先在下方排贴表中勾选要发布的贴文行');
            return;
          }
          setModal('manual');
        }}
        onRunAction={(l, w) => void runAction(l, w)}
        onStopActiveLink={(id) => void stopActiveLink(id)}
        onPatchScheduleConfig={(id, patch, toast) =>
          void patchLinkCfg('scheduleConfig', id, patch, toast ? { toast } : undefined)
        }
        onPatchRecordsConfig={(id, patch, toast) =>
          void patchLinkCfg('recordsConfig', id, patch, toast ? { toast } : undefined)
        }
        onMachineNameChange={(linkId, val) => {
          setMachineNameDraft(val);
          const payload = { linkId, value: val };
          machineLatestRef.current = payload;
          if (machineTimerRef.current) clearTimeout(machineTimerRef.current);
          machineTimerRef.current = setTimeout(() => {
            machineTimerRef.current = null;
            void flushMachineName(payload);
          }, 450);
        }}
        onMachineNameBlur={() => void flushMachineName()}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <SheetDataGrid
          key={activeLink?.id ?? kind}
          snapshot={activeGrid}
          loading={gridLoading}
          emptyTitle={activeLink ? '表格暂无数据' : `尚未连接${title}`}
          emptyHint={emptyHint}
          showToolbar={true}
          enableStatusFilter={true}
          selectable={kind === 'post_schedule'}
          selectedRowNumbers={kind === 'post_schedule' ? selectedScheduleRows : undefined}
          onSelectedRowNumbersChange={
            kind === 'post_schedule' ? setSelectedScheduleRows : undefined
          }
          isRowSelectable={kind === 'post_schedule' ? isScheduleRowSelectable : undefined}
          onResetStuckRows={
            kind === 'post_schedule' && activeLink && isAuthorized
              ? () =>
                  void runAction('重置卡死行', async () => {
                    const res = await api.googleSheetsResetStuckRows(activeLink.id);
                    return (
                      res.summary ||
                      (res.resetCount > 0
                        ? `已重置 ${res.resetCount} 条卡死行`
                        : '当前没有卡死行需要重置')
                    );
                  })
              : undefined
          }
          resettingStuck={busyAction === '重置卡死行'}
          refreshing={gridLoading}
          onNotify={onNotify}
          onRefresh={
            activeLink && isAuthorized ? () => void loadGrid(activeLink.id, true) : undefined
          }
        />
      </div>
      {activeLogs.length > 0 && (
        <div className="shrink-0 overflow-hidden rounded-lg border border-[var(--line)] bg-white">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 bg-slate-50 px-2.5 py-1.5 text-left text-xs hover:bg-slate-100"
            onClick={() => setLogsExpanded((v) => !v)}
          >
            <span className="min-w-0 truncate">
              <strong>动态日志</strong> ·{' '}
              {new Date(activeLogs[0]?.createdAt ?? Date.now()).toLocaleTimeString()} ·{' '}
              {activeLogs[0]?.summary}
            </span>
            <span className="shrink-0 text-xs text-[var(--text-3)]">
              {logsExpanded ? '收起 ▲' : `展开最近 ${activeLogs.length} 条 ▼`}
            </span>
          </button>
          {logsExpanded && (
            <div className="flex max-h-40 flex-col gap-1 overflow-y-auto border-t border-[var(--line)] px-2.5 py-1.5 text-xs">
              {activeLogs.map((log) => (
                <div
                  key={log.id}
                  className={`flex items-baseline gap-2 ${log.level === 'error' ? 'text-rose-700' : log.level === 'warn' ? 'text-amber-700' : ''}`}
                >
                  <span className="shrink-0 font-mono text-[11px] text-[var(--text-3)]">
                    {new Date(log.createdAt).toLocaleTimeString()}
                  </span>
                  <span>{log.summary}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {linksOfKind.length > 0 && (
        <SheetBottomTabs
          links={linksOfKind}
          activeLinkId={activeLink?.id ?? null}
          addLabel={addLabel}
          onSelect={setActiveLinkId}
          onAdd={() => (!isAuthorized ? onOpenAuthMenu() : setConnectTarget({ kind }))}
          onDelete={(link) => setConfirmDisconnect(link)}
          onRename={async (id, nextTitle) => {
            try {
              await api.googleSheetsUpdateLink({ id, title: nextTitle });
              await refreshOverview();
              onNotify(`已重命名为「${nextTitle}」`);
            } catch (err) {
              onNotify(errMsg(err, '重命名失败'));
            }
          }}
        />
      )}
      {connectTarget && (
        <SheetConnectModal
          kind={connectTarget.kind}
          sameDocSuggestionUrl={activeLink?.spreadsheetUrl}
          sameDocSuggestionLabel={
            connectTarget.bindScheduleId ? '填入当前排贴表所属文档并读取' : undefined
          }
          existingLinks={effectiveOverview?.links ?? []}
          onClose={() => setConnectTarget(null)}
          onConnected={(id) => {
            const bindId = connectTarget.bindScheduleId;
            setConnectTarget(null);
            if (bindId)
              void patchLinkCfg(
                'scheduleConfig',
                bindId,
                { targetRecordLinkId: id },
                { toast: '已连接发帖记录表并自动绑定' },
              );
            else {
              setActiveLinkId(id);
              void refreshOverview().then(() => loadGrid(id, true));
              onNotify(`已连接${title}`);
            }
          }}
        />
      )}
      {modal === 'bump' && activeLink?.kind === 'post_records' && (
        <RecordsBumpConfigModal
          link={activeLink}
          onClose={() => setModal(null)}
          onOpenRiskLimits={p.onOpenRiskLimits}
          onAutoSavePatch={(patch) =>
            patchLinkCfg('recordsConfig', activeLink.id, patch, { rethrow: true })
          }
        />
      )}
      {modal === 'freq' && activeLink?.kind === 'post_records' && (
        <RecordsFrequencyModal
          link={activeLink}
          globalMaxConcurrency={effectiveGlobalConcurrency}
          onClose={() => setModal(null)}
          onAutoSavePatch={(patch) =>
            patchLinkCfg('recordsConfig', activeLink.id, patch, { rethrow: true })
          }
        />
      )}
      {modal === 'manual' && activeLink?.kind === 'post_schedule' && (
        <SheetManualDispatchModal
          link={activeLink}
          gridSnapshot={activeGrid}
          selectedRowNumbers={[...selectedScheduleRows].sort((a, b) => a - b)}
          activeCarrier={p.activeCarrier}
          selectedProfileIds={p.selectedProfileIds}
          selectedBluestacksIds={p.selectedBluestacksIds}
          profiles={p.profiles}
          profileGroups={p.profileGroups}
          bluestacksState={p.bluestacksState}
          sharedGroups={p.sharedGroups}
          onRefreshSharedGroups={p.onRefreshSharedGroups}
          onClose={() => setModal(null)}
          onDispatched={(summary) => {
            setSelectedScheduleRows(new Set());
            onNotify(summary);
            void refreshOverview();
          }}
        />
      )}
      {confirmDisconnect && (
        <ConfirmDialog
          title={`确认移除「${confirmDisconnect.title}」`}
          description="移除连接后工作台将停止读写此工作表（不会删除或修改 Google 云端表格文件）。"
          label="确认移除"
          onClose={() => setConfirmDisconnect(null)}
          onConfirm={async () => {
            const link = confirmDisconnect;
            setConfirmDisconnect(null);
            const idx = linksOfKind.findIndex((i) => i.id === link.id),
              fallback = linksOfKind[idx + 1]?.id ?? linksOfKind[idx - 1]?.id ?? null;
            await runAction(
              '移除表格连接',
              async () => {
                await api.googleSheetsDeleteLink(link.id);
                failedGridLinksRef.current.delete(link.id);
                clientGridCache.delete(link.id);
                setGridByLink((prev) => {
                  const n = { ...prev };
                  delete n[link.id];
                  return n;
                });
                if (activeLinkId === link.id) setActiveLinkId(fallback);
                return `已移除「${link.title}」`;
              },
              { skipReloadGrid: true },
            );
          }}
        />
      )}
    </div>
  );
}
