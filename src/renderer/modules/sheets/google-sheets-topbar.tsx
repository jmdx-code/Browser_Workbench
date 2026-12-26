import type { BluestacksState } from '../../../shared/bluestacks.js';
import type { Group, Profile } from '../../../shared/contracts.js';
import type {
  GoogleSheetLink,
  PostRecordsSheetConfig,
  PostScheduleSheetConfig,
  ScheduleExecutionCarrier,
} from '../../../shared/google-sheets.js';
import { api } from '../../api.js';
import { IconMore } from '../../icons.js';
import { PopoverMenu } from '../../popover-menu.js';
import { UI_INPUT_SM, UI_ROW_SM, UI_SELECT_SM } from '../../ui/primitives.js';
import { Btn, Chk } from '../shared/module-ui.js';
import {
  RecordsAccountGroupDropdown,
  ScheduleBluestacksDropdown,
  SchedulePolicyDropdown,
} from './sheet-config-modal.js';
export function GoogleSheetsTopbar(p: {
  kind: 'post_schedule' | 'post_records';
  title: string;
  addLabel: string;
  activeLink: GoogleSheetLink | null;
  allRecordLinks: readonly GoogleSheetLink[];
  profileGroups: readonly Group[];
  profiles: readonly Profile[];
  bluestacksState?: BluestacksState | null;
  isAuthorized: boolean;
  isRunning: boolean;
  isAutoEnabled: boolean;
  busyAction: string | null;
  stoppingLink: boolean;
  patchingConfig: boolean;
  machineNameDraft: string;
  selectedRowCount?: number;
  onOpenConnect: () => void;
  onOpenConnectRecordForSchedule: (id: string) => void;
  onOpenBumpModal: () => void;
  onOpenFreqModal: () => void;
  onOpenManualDispatch?: () => void;
  onRunAction: (label: string, work: () => Promise<string | void>) => void;
  onStopActiveLink: (id: string) => void;
  onPatchScheduleConfig: (
    id: string,
    patch: Partial<PostScheduleSheetConfig>,
    toast?: string,
  ) => void;
  onPatchRecordsConfig: (
    id: string,
    patch: Partial<PostRecordsSheetConfig>,
    toast?: string,
  ) => void;
  onMachineNameChange: (id: string, val: string) => void;
  onMachineNameBlur: () => void;
}) {
  const {
    activeLink,
    busyAction,
    isAuthorized,
    isAutoEnabled,
    isRunning,
    patchingConfig,
    stoppingLink,
  } = p;
  const ctrlCls = `${UI_SELECT_SM} max-w-[175px]`,
    skyCtrlCls = `${ctrlCls} border-sky-200 bg-sky-50/80 text-sky-900 hover:border-sky-300`,
    skyBtnCls =
      'border-sky-200 bg-sky-50/80 text-sky-800 hover:not-disabled:border-sky-300 hover:not-disabled:bg-sky-100/75',
    amberBtnCls =
      'border-amber-200 bg-amber-50/80 font-medium text-amber-800 hover:not-disabled:border-amber-300 hover:not-disabled:bg-amber-100/75',
    tealBtnCls =
      'border-teal-200 bg-teal-50/75 text-teal-800 hover:not-disabled:border-teal-300 hover:not-disabled:bg-teal-100/75',
    divider = (
      <span className="hidden h-4 w-px bg-slate-200 min-[1440px]:inline-block" aria-hidden="true" />
    ),
    busy = Boolean(busyAction);
  const autoRunPair = (
    onLbl: string,
    offLbl: string,
    stopLbl: string,
    runLbl: string,
    busyLbl: string,
    tip: string,
    onToggle: () => void,
    onRunClick: () => void,
    extraMenu?: React.ReactNode,
  ) =>
    activeLink && (
      <>
        {divider}
        <Btn
          className={`inline-flex items-center gap-1.5 font-semibold ${isAutoEnabled ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'text-[var(--muted)]'}`}
          disabled={busy || patchingConfig || !isAuthorized}
          onClick={onToggle}
        >
          <i
            className={`inline-block h-[7px] w-[7px] rounded-full ${isAutoEnabled ? 'bg-emerald-600' : 'bg-slate-400'}`}
          />
          {isAutoEnabled ? onLbl : offLbl}
        </Btn>
        {isRunning ? (
          <Btn v="danger" disabled={stoppingLink} onClick={() => p.onStopActiveLink(activeLink.id)}>
            {stoppingLink ? '停止中…' : stopLbl}
          </Btn>
        ) : (
          <Btn v="primary" disabled={busy || !isAuthorized} title={tip} onClick={onRunClick}>
            {busyAction === runLbl ? busyLbl : runLbl}
          </Btn>
        )}
        {extraMenu}
      </>
    );
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-white px-3 py-2 shadow-xs">
      <div className="flex items-center gap-1.5">
        <h2 className="m-0 text-[15px] font-bold">{p.title}</h2>
        {activeLink && (
          <a
            className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--line)] bg-white text-xs text-[var(--text-2)] no-underline hover:bg-slate-100"
            href={activeLink.spreadsheetUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="在浏览器中打开原 Google 表格"
            title={`在浏览器中打开：${activeLink.spreadsheetTitle} / ${activeLink.sheetName}`}
          >
            ↗
          </a>
        )}
        {activeLink && isRunning && (
          <span className="inline-flex items-center rounded-full bg-[var(--brand-soft)] px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[var(--brand)]">
            {activeLink.runtime.activeJobText || '执行中…'}
          </span>
        )}
        {activeLink?.runtime.lastError && (
          <span
            className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-rose-700"
            title={activeLink.runtime.lastError}
          >
            异常
          </span>
        )}
      </div>
      <div className={UI_ROW_SM}>
        {!activeLink ? (
          <Btn v="primary" disabled={!isAuthorized} onClick={p.onOpenConnect}>
            + {p.addLabel}
          </Btn>
        ) : (
          <>
            {p.kind === 'post_schedule' && (
              <>
                <select
                  className={ctrlCls}
                  aria-label="选择要登记的发帖记录表"
                  title="选择发帖后登记的发帖记录表"
                  disabled={busy || patchingConfig}
                  value={activeLink.scheduleConfig?.targetRecordLinkId ?? ''}
                  onChange={(e) => {
                    const nid = e.target.value || null,
                      rt = p.allRecordLinks.find((r) => r.id === nid)?.title ?? '不登记记录表';
                    p.onPatchScheduleConfig(
                      activeLink.id,
                      { targetRecordLinkId: nid },
                      nid ? `已绑定记录表「${rt}」` : '已取消登记记录表',
                    );
                  }}
                >
                  <option value="">不登记记录表</option>
                  {p.allRecordLinks.map((rec) => (
                    <option key={rec.id} value={rec.id}>
                      记录表：{rec.title}
                    </option>
                  ))}
                </select>
                {isAuthorized && (
                  <Btn
                    className={tealBtnCls}
                    title="连接新的发帖记录表并绑定"
                    aria-label="连接新发帖记录表"
                    disabled={busy}
                    onClick={() => p.onOpenConnectRecordForSchedule(activeLink.id)}
                  >
                    ＋记录表
                  </Btn>
                )}
                {divider}
                <select
                  className={skyCtrlCls}
                  aria-label="选择发帖执行方式"
                  title="选择发帖执行方式"
                  disabled={busy || patchingConfig}
                  value={activeLink.scheduleConfig?.executionCarrier ?? 'browser'}
                  onChange={(e) =>
                    p.onPatchScheduleConfig(activeLink.id, {
                      executionCarrier: e.target.value as ScheduleExecutionCarrier,
                    })
                  }
                >
                  <option value="browser">仅浏览器</option>
                  <option value="bluestacks">仅蓝蝶模拟器</option>
                  <option value="auto">双引擎自动</option>
                </select>
                {(activeLink.scheduleConfig?.executionCarrier ?? 'browser') !== 'browser' && (
                  <ScheduleBluestacksDropdown
                    link={activeLink}
                    bluestacksState={p.bluestacksState}
                    disabled={busy}
                    buttonClassName={skyBtnCls}
                    onChange={(patch) => p.onPatchScheduleConfig(activeLink.id, patch)}
                  />
                )}
                <SchedulePolicyDropdown
                  link={activeLink}
                  disabled={busy || patchingConfig}
                  buttonClassName={amberBtnCls}
                  onChange={(patch) => p.onPatchScheduleConfig(activeLink.id, patch)}
                />
                {(() => {
                  const selectedCount = p.selectedRowCount ?? 0;
                  const manualSendLabel =
                    selectedCount > 0 ? `立即发选中贴 (${selectedCount})` : '立即发选中贴';
                  const manualSendTip =
                    selectedCount > 0
                      ? `已选 ${selectedCount} 条贴文，点击确认执行账号和目标小组后立即发帖`
                      : '请先在下方排贴表中勾选要发布的贴文行，并在左侧勾选执行账号';
                  return autoRunPair(
                    '自动发帖：已开启',
                    '开启自动发帖',
                    '停止发帖',
                    manualSendLabel,
                    '执行中…',
                    manualSendTip,
                    () =>
                      p.onPatchScheduleConfig(
                        activeLink.id,
                        { enabled: !isAutoEnabled },
                        !isAutoEnabled ? '已开启自动发帖' : '已关闭自动发帖',
                      ),
                    () =>
                      p.onOpenManualDispatch
                        ? p.onOpenManualDispatch()
                        : p.onRunAction(
                            '立即发选中贴',
                            async () => (await api.googleSheetsPollSchedule(activeLink.id)).summary,
                          ),
                    <PopoverMenu
                      label="更多排贴操作"
                      trigger={<IconMore size={13} />}
                      items={[
                        {
                          label: busyAction === '扫描到期排贴' ? '扫描中…' : '扫描到期排贴',
                          disabled: busy || !isAuthorized || isRunning,
                          onSelect: () =>
                            p.onRunAction(
                              '扫描到期排贴',
                              async () =>
                                (await api.googleSheetsPollSchedule(activeLink.id)).summary,
                            ),
                        },
                      ]}
                    />,
                  );
                })()}
              </>
            )}
            {p.kind === 'post_records' && (
              <>
                <RecordsAccountGroupDropdown
                  link={activeLink}
                  profileGroups={p.profileGroups}
                  profiles={p.profiles}
                  bluestacksState={p.bluestacksState}
                  disabled={busy}
                  buttonClassName={skyBtnCls}
                  onChange={(patch) => p.onPatchRecordsConfig(activeLink.id, patch)}
                />
                <Btn className={amberBtnCls} disabled={busy} onClick={p.onOpenBumpModal}>
                  顶贴配置
                </Btn>
                <Btn className="text-slate-700" disabled={busy} onClick={p.onOpenFreqModal}>
                  监听频率
                </Btn>
                {divider}
                <input
                  type="text"
                  maxLength={60}
                  className={`${UI_INPUT_SM} w-[88px] text-slate-700`}
                  aria-label="本机名字"
                  title="本机名字（右侧顶贴计数列名，修改后自动保存）"
                  placeholder="本机名字"
                  disabled={busy}
                  value={p.machineNameDraft}
                  onChange={(e) => p.onMachineNameChange(activeLink.id, e.target.value)}
                  onBlur={p.onMachineNameBlur}
                />
                <Chk
                  className="gs-bar-check h-7 rounded-md border border-[var(--line-strong)] bg-white px-2 text-slate-700 whitespace-nowrap hover:border-slate-400"
                  label="本机采赞评"
                  title="由本机采集满 24h / 72h 贴文的点赞与评论数"
                  disabled={busy}
                  checked={Boolean(activeLink.recordsConfig?.collectMetricsOnThisPc)}
                  onChange={(c) =>
                    p.onPatchRecordsConfig(activeLink.id, { collectMetricsOnThisPc: c })
                  }
                />
                <Btn
                  className={tealBtnCls}
                  disabled={busy || !isAuthorized}
                  title="立刻采集已满 24h / 72h 贴文的点赞和评论数"
                  onClick={() =>
                    p.onRunAction(
                      '采集赞/评',
                      async () => (await api.googleSheetsRefreshMetrics(activeLink.id)).summary,
                    )
                  }
                >
                  {busyAction === '采集赞/评' ? '采集中…' : '采集赞/评'}
                </Btn>
                {autoRunPair(
                  '自动顶贴：已开启',
                  '开启自动顶贴',
                  '停止顶贴',
                  '立即顶一次',
                  '顶贴中…',
                  '立刻扫描记录表并顶贴一次',
                  () =>
                    p.onPatchRecordsConfig(
                      activeLink.id,
                      { enabled: !isAutoEnabled },
                      !isAutoEnabled ? '已开启自动顶贴' : '已关闭自动顶贴',
                    ),
                  () =>
                    p.onRunAction(
                      '立即顶一次',
                      async () => (await api.googleSheetsPollRecords(activeLink.id)).summary,
                    ),
                )}
              </>
            )}
          </>
        )}
      </div>
    </header>
  );
}
