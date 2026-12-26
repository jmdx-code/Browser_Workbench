import { useEffect, useMemo, useRef, useState } from 'react';
import { flexRender } from '@tanstack/react-table';
import {
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useLegacyTable,
  type LegacyColumnDef,
} from '@tanstack/react-table/legacy';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  extractImageUrlFromCell,
  isScientificNotationCell,
  resolveScheduleColumns,
  type SheetGridRow,
  type SheetGridSnapshot,
} from '../../../shared/google-sheets.js';
import { copyTextToClipboard } from '../../clipboard.js';
import { IconRefresh } from '../../icons.js';
import {
  startHorizontalDrag,
  UI_CARD,
  UI_CHECKBOX,
  UI_INPUT_SM,
  UI_MUTED,
  UI_ROW,
} from '../../ui/primitives.js';
import { BackdropModal, Btn, Chk, FilterChip, ModalHeading } from '../shared/module-ui.js';
export type SheetRowStatusFilter =
  'all' | 'pending' | 'review' | 'running' | 'partial' | 'failed' | 'completed';
type RowStatusBucket = Exclude<SheetRowStatusFilter, 'all'>;
interface GridDataRow {
  rowNumber: number;
  isHintRow: boolean;
  values: string[];
  displayValues: string[];
}
interface RowStatusDetail {
  rowNumber: number;
  statusText: string;
  postTimeline: string;
  postedGroupsCount: string;
  groupsSpec: string;
  resourceCode: string;
  pageId: string;
  scheduleTime: string;
}
function buildStatusGuidance(statusText: string): string {
  const t = statusText.trim();
  if (/待人工核对|待核對|待核对|manual_review|review/i.test(t)) {
    return '该行部分或全部发布回执未能自动确认。请先到对应专页或小组核对是否已真实发出；确认未发或需重发时，可点上方「重置卡死行」解锁或修改表格状态。';
  }
  if (/部分完成|待续跑|待續跑|partial/i.test(t)) {
    return '部分目标已发布成功，未完成部分会在后续排期中自动续跑；如需立即重跑剩余目标，可点「重置卡死行」或使用手动发帖。';
  }
  if (/失败|失敗|受限|错误|錯誤|异常|異常|failed/i.test(t)) {
    return '执行过程中遇到账号受限或报错，请先核对上方完整报错详情以及对应设备在线/登录状态，排除问题后可修改表格状态重新触发。';
  }
  if (/发布中|發佈中|进行中|進行中|运行中|運行中|running/i.test(t)) {
    return '该行正在执行中；若长时间停留在此状态，可点击上方「重置卡死行」恢复为待续跑状态。';
  }
  if (/已完成|完成|已发布|已發佈|completed/i.test(t)) {
    return '该行排期任务已完成，可在发帖记录表中核对具体贴文链接与互动数据。';
  }
  return '该行处于等待调度状态，到达预定时间后将由可用设备自动领取执行。';
}
const STATUS_FILTER_CHIPS: ReadonlyArray<{ id: SheetRowStatusFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待发' },
  { id: 'review', label: '待核对' },
  { id: 'running', label: '发布中' },
  { id: 'partial', label: '部分完成' },
  { id: 'failed', label: '失败' },
  { id: 'completed', label: '已完成' },
];
const COL_WIDTH_STORAGE_PREFIX = 'wb.sheet-grid.col-widths.v1.';
const MIN_COL_WIDTH = 56;
const MAX_COL_WIDTH = 720;

function clampColWidth(w: number): number {
  return Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(w)));
}

function buildColWidthKeys(headers: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const labels = headers.map((h, idx) => h.trim() || `列 ${idx + 1}`);
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return labels.map((label, idx) => ((counts.get(label) ?? 0) > 1 ? `${label}#${idx}` : label));
}

function loadColWidths(linkId: string | undefined): Record<string, number> {
  if (!linkId) return {};
  try {
    const raw = window.localStorage.getItem(COL_WIDTH_STORAGE_PREFIX + linkId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = clampColWidth(v);
    }
    return out;
  } catch {
    return {};
  }
}

function saveColWidths(linkId: string | undefined, widths: Record<string, number>): void {
  if (!linkId) return;
  try {
    const entries = Object.entries(widths);
    if (entries.length === 0) window.localStorage.removeItem(COL_WIDTH_STORAGE_PREFIX + linkId);
    else window.localStorage.setItem(COL_WIDTH_STORAGE_PREFIX + linkId, JSON.stringify(widths));
  } catch {}
}

const estimateWidth = (h: string) =>
  /头像|缩略图|点赞|留言|AI|时间线|电脑/i.test(h)
    ? 108
    : /日期|时间|状态|类别|数量/i.test(h)
      ? 132
      : /文案|链接|素材/i.test(h)
        ? 240
        : /编号|名字|名称|专页|小组/i.test(h)
          ? 164
          : 136;
const STATUS_PILLS: ReadonlyArray<[RegExp, string]> = [
  [/待人工核对|待核对/i, 'bg-orange-50 text-orange-700'],
  [/部分完成|已过期|跳过|等待|待/i, 'bg-amber-50 text-amber-700'],
  [/失败|受限|错误/i, 'bg-rose-50 text-rose-700'],
  [/发布中|进行中|运行中/i, 'bg-[var(--brand-soft)] text-[var(--brand)]'],
  [/已完成|完成|已发布/i, 'bg-emerald-50 text-emerald-700'],
];
function classifyRowStatus(row: SheetGridRow, statusColIdx: number): RowStatusBucket | null {
  if (statusColIdx < 0) return null;
  const t = (row.displayValues[statusColIdx] ?? row.values[statusColIdx] ?? '').trim();
  if (/待人工核对|待核對|待核对|manual_review|review/i.test(t)) return 'review';
  if (/发布中|發佈中|进行中|進行中|运行中|運行中|running/i.test(t)) return 'running';
  if (/部分完成|partial/i.test(t)) return 'partial';
  if (/失败|失敗|受限|错误|錯誤|异常|異常|已过期|已過期|跳过|跳過|failed/i.test(t)) return 'failed';
  if (/已完成|完成|已发布|已發佈|completed/i.test(t)) return 'completed';
  if (!t || /待|等待|重试|重試|pending|retry/i.test(t)) return 'pending';
  return null;
}
function renderStatusPill(text: string) {
  const t = text.trim();
  if (!t) return null;
  const cls = STATUS_PILLS.find(([re]) => re.test(t))?.[1] ?? 'bg-slate-100 text-slate-600';
  return (
    <span
      className={`inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}
    >
      {t}
    </span>
  );
}
export function SheetDataGrid(p: {
  snapshot: SheetGridSnapshot | null;
  loading: boolean;
  emptyTitle: string;
  emptyHint: string;
  showToolbar?: boolean;
  enableStatusFilter?: boolean;
  selectable?: boolean;
  selectedRowNumbers?: ReadonlySet<number>;
  onSelectedRowNumbersChange?: (next: Set<number>) => void;
  isRowSelectable?: (row: SheetGridRow) => boolean;
  onResetStuckRows?: () => void;
  resettingStuck?: boolean;
  onRefresh?: () => void;
  refreshing?: boolean;
  onNotify?: (msg: string) => void;
}) {
  const {
    snapshot,
    loading,
    showToolbar = true,
    enableStatusFilter = false,
    selectable = false,
    selectedRowNumbers,
    onSelectedRowNumbersChange,
    isRowSelectable,
    onResetStuckRows,
    resettingStuck = false,
    onRefresh,
    refreshing = false,
    onNotify,
  } = p;
  const [search, setSearch] = useState(''),
    [statusFilter, setStatusFilter] = useState<SheetRowStatusFilter>('all'),
    [hideHintRows, setHideHintRows] = useState(false),
    [previewImage, setPreviewImage] = useState<string | null>(null),
    [statusDetail, setStatusDetail] = useState<RowStatusDetail | null>(null);
  const scheduleCols = useMemo(
    () => resolveScheduleColumns(snapshot?.headers ?? []),
    [snapshot?.headers],
  );
  const readRowCell = (row: GridDataRow, colIdx: number) =>
    colIdx >= 0 ? (row.displayValues[colIdx] ?? row.values[colIdx] ?? '').trim() : '';
  const loadedLinkIdRef = useRef<string | undefined>(snapshot?.linkId);
  const [colWidths, setColWidths] = useState<Record<string, number>>(() =>
    loadColWidths(snapshot?.linkId),
  );
  useEffect(() => {
    const nextId = snapshot?.linkId;
    if (loadedLinkIdRef.current !== nextId) {
      loadedLinkIdRef.current = nextId;
      setColWidths(loadColWidths(nextId));
      return;
    }
    saveColWidths(nextId, colWidths);
  }, [snapshot?.linkId, colWidths]);
  const suppressSortUntilRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const statusColIdx = useMemo(
    () =>
      (snapshot?.headers ?? []).findIndex((h) =>
        /发布状态|發布狀態|状态|狀態|status/i.test(h.trim()),
      ),
    [snapshot?.headers],
  );
  const statusCounts = useMemo(() => {
    const counts: Record<SheetRowStatusFilter, number> = {
      all: 0,
      pending: 0,
      review: 0,
      running: 0,
      partial: 0,
      failed: 0,
      completed: 0,
    };
    if (!snapshot) return counts;
    for (const row of snapshot.rows) {
      if (row.isHintRow) continue;
      counts.all++;
      const bucket = classifyRowStatus(row, statusColIdx);
      if (bucket) counts[bucket]++;
    }
    return counts;
  }, [snapshot, statusColIdx]);
  const filteredData = useMemo<GridDataRow[]>(() => {
    if (!snapshot) return [];
    const q = search.trim().toLowerCase();
    return snapshot.rows.filter((r: SheetGridRow) => {
      if (hideHintRows && r.isHintRow) return false;
      if (enableStatusFilter && statusFilter !== 'all') {
        if (r.isHintRow) return false;
        if (classifyRowStatus(r, statusColIdx) !== statusFilter) return false;
      }
      if (
        q &&
        !r.displayValues.some((c) => c.toLowerCase().includes(q)) &&
        !r.values.some((c) => c.toLowerCase().includes(q))
      )
        return false;
      return true;
    });
  }, [snapshot, search, hideHintRows, enableStatusFilter, statusFilter, statusColIdx]);
  const checkRowSelectable = (r: GridDataRow) =>
    isRowSelectable ? isRowSelectable(r) : !r.isHintRow;
  const selectableVisibleRowNumbers = useMemo(
    () => (selectable ? filteredData.filter(checkRowSelectable).map((r) => r.rowNumber) : []),
    [selectable, filteredData, isRowSelectable],
  );
  const allVisibleSelected =
    selectable &&
    selectableVisibleRowNumbers.length > 0 &&
    selectableVisibleRowNumbers.every((n) => Boolean(selectedRowNumbers?.has(n)));
  const someVisibleSelected =
    selectable && selectableVisibleRowNumbers.some((n) => Boolean(selectedRowNumbers?.has(n)));
  const selectionCtxRef = useRef<{
    selectedRowNumbers: ReadonlySet<number> | undefined;
    onSelectedRowNumbersChange: ((next: Set<number>) => void) | undefined;
    checkRowSelectable: (r: GridDataRow) => boolean;
    selectableVisibleRowNumbers: number[];
    allVisibleSelected: boolean;
    someVisibleSelected: boolean;
  }>({
    selectedRowNumbers,
    onSelectedRowNumbersChange,
    checkRowSelectable,
    selectableVisibleRowNumbers,
    allVisibleSelected,
    someVisibleSelected,
  });
  selectionCtxRef.current = {
    selectedRowNumbers,
    onSelectedRowNumbersChange,
    checkRowSelectable,
    selectableVisibleRowNumbers,
    allVisibleSelected,
    someVisibleSelected,
  };
  const widthKeys = useMemo(() => buildColWidthKeys(snapshot?.headers ?? []), [snapshot?.headers]);
  const colWidthKeyById = useMemo(() => {
    const map = new Map<string, string>();
    widthKeys.forEach((key, idx) => map.set(`col_${idx}`, key));
    return map;
  }, [widthKeys]);
  const getColumnWidth = (
    colId: string,
    defaultSize: number,
  ): { size: number; custom: boolean } => {
    const widthKey = colWidthKeyById.get(colId);
    const customWidth = widthKey ? colWidths[widthKey] : undefined;
    if (customWidth !== undefined) return { size: customWidth, custom: true };
    return { size: defaultSize, custom: false };
  };
  const columns = useMemo<LegacyColumnDef<GridDataRow>[]>(() => {
    const headers = snapshot?.headers ?? [];
    const baseCols: LegacyColumnDef<GridDataRow>[] = [
      ...(selectable
        ? [
            {
              id: '__select',
              header: () => {
                const ctx = selectionCtxRef.current;
                return (
                  <input
                    type="checkbox"
                    className={UI_CHECKBOX}
                    aria-label="全选当前可见贴文行"
                    title="全选或取消全选当前可见贴文行"
                    disabled={ctx.selectableVisibleRowNumbers.length === 0}
                    checked={ctx.allVisibleSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = ctx.someVisibleSelected && !ctx.allVisibleSelected;
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => {
                      const cur = selectionCtxRef.current;
                      const next = new Set(cur.selectedRowNumbers);
                      if (cur.allVisibleSelected) {
                        for (const n of cur.selectableVisibleRowNumbers) next.delete(n);
                      } else {
                        for (const n of cur.selectableVisibleRowNumbers) next.add(n);
                      }
                      cur.onSelectedRowNumbersChange?.(next);
                    }}
                  />
                );
              },
              size: 40,
              enableSorting: false,
              cell: (info) => {
                const cur = selectionCtxRef.current;
                const orig = info.row.original;
                if (!cur.checkRowSelectable(orig)) return null;
                const checked = Boolean(cur.selectedRowNumbers?.has(orig.rowNumber));
                return (
                  <input
                    type="checkbox"
                    className={UI_CHECKBOX}
                    aria-label={`选择第 ${orig.rowNumber} 行`}
                    checked={checked}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => {
                      const latest = selectionCtxRef.current;
                      const next = new Set(latest.selectedRowNumbers);
                      if (next.has(orig.rowNumber)) next.delete(orig.rowNumber);
                      else next.add(orig.rowNumber);
                      latest.onSelectedRowNumbersChange?.(next);
                    }}
                  />
                );
              },
            } satisfies LegacyColumnDef<GridDataRow>,
          ]
        : []),
      {
        id: '__rowNumber',
        header: '#',
        size: 64,
        enableSorting: false,
        accessorFn: (r) => r.rowNumber,
        cell: (info) =>
          info.row.original.isHintRow ? (
            <span
              className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
              title="模板说明行，同步/发帖/顶贴时自动跳过"
            >
              说明
            </span>
          ) : (
            <span className="font-mono text-[11px] text-[var(--text-3)]">
              {info.row.original.rowNumber}
            </span>
          ),
      },
      ...headers.map((header, idx): LegacyColumnDef<GridDataRow> => {
        const label = header.trim() || `列 ${idx + 1}`,
          isStatusCol = /状态|狀態|status/i.test(label),
          isImageCol = /头像|頭像|缩略图|縮略圖|image|thumb/i.test(label);
        return {
          id: `col_${idx}`,
          header: label,
          size: estimateWidth(label),
          accessorFn: (row) => row.displayValues[idx] ?? row.values[idx] ?? '',
          cell: (info) => {
            const row = info.row.original,
              raw = row.values[idx] ?? '',
              display = row.displayValues[idx] ?? '',
              sci = isScientificNotationCell(display),
              effective = sci && raw && !isScientificNotationCell(raw) ? raw : display || raw;
            if (row.isHintRow)
              return (
                <span className="truncate text-[11px] text-amber-800 italic" title={effective}>
                  {effective}
                </span>
              );
            if (sci && isScientificNotationCell(effective))
              return (
                <span
                  className="truncate text-[#b45309]"
                  title={`${effective}（Google 表格内该单元格已被转为科学计数法，请改为纯文本格式以保留完整 ID）`}
                >
                  {effective}
                </span>
              );
            const imageUrl = extractImageUrlFromCell(raw) ?? extractImageUrlFromCell(display);
            if (imageUrl && (isImageCol || /^=\s*IMAGE\s*\(/i.test(raw)))
              return (
                <button
                  type="button"
                  className="h-8 w-8 overflow-hidden rounded border border-[var(--line)] p-0"
                  title="点击放大查看图片"
                  onClick={() => setPreviewImage(imageUrl)}
                >
                  <img
                    src={imageUrl}
                    alt={label}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                </button>
              );
            if (isStatusCol && effective.trim()) {
              return (
                <button
                  type="button"
                  className="inline-flex max-w-full cursor-pointer items-center rounded-full border-0 bg-transparent p-0 text-left transition-opacity hover:opacity-85 focus:ring-2 focus:ring-[var(--brand)]/40 focus:outline-none"
                  aria-label={`查看第 ${row.rowNumber} 行完整发布状态`}
                  title={`${effective}（点击查看完整状态与说明）`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const dateStr = readRowCell(row, scheduleCols.date);
                    const timeStr = readRowCell(row, scheduleCols.time);
                    setStatusDetail({
                      rowNumber: row.rowNumber,
                      statusText: effective.trim(),
                      postTimeline: readRowCell(row, scheduleCols.postTimeline),
                      postedGroupsCount: readRowCell(row, scheduleCols.postedGroupsCount),
                      groupsSpec: readRowCell(row, scheduleCols.groupsSpec),
                      resourceCode: readRowCell(row, scheduleCols.resourceCode),
                      pageId: readRowCell(row, scheduleCols.pageId),
                      scheduleTime: [dateStr, timeStr].filter(Boolean).join(' '),
                    });
                  }}
                >
                  {renderStatusPill(effective)}
                </button>
              );
            }
            if (/^https?:\/\/\S+$/i.test(effective.trim())) {
              const url = effective.trim();
              return (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    title={url}
                    className="min-w-0 truncate text-sky-700 hover:underline"
                  >
                    {url.replace(/^https?:\/\/(?:www\.)?/i, '').slice(0, 32)}
                    {url.length > 42 ? '…' : ''}
                  </a>
                  <Btn
                    className="h-5 px-1.5 text-[10px]"
                    title="复制链接"
                    onClick={() =>
                      void copyTextToClipboard(url)
                        .then(() => onNotify?.('已复制链接'))
                        .catch(() => {})
                    }
                  >
                    复制
                  </Btn>
                </span>
              );
            }
            return (
              <span className="truncate" title={effective}>
                {effective}
              </span>
            );
          },
        };
      }),
    ];
    return baseCols;
  }, [snapshot?.headers, onNotify, selectable, scheduleCols]);
  const table = useLegacyTable({
    data: filteredData,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });
  const rows = table.getRowModel().rows;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 12,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const visibleVirtualRows =
    virtualItems.length > 0
      ? virtualItems
      : rows.slice(0, 30).map((r, index) => ({ key: r.id, index, start: index * 44, size: 44 }));
  const totalWidth = useMemo(
    () =>
      table
        .getVisibleLeafColumns()
        .reduce((acc, col) => acc + getColumnWidth(col.id, col.getSize()).size, 0),
    [table, snapshot?.headers, colWidths, selectable],
  );
  const growColumnId = useMemo(() => {
    const dataCols = columns.filter((c) => c.id && c.id !== '__rowNumber' && c.id !== '__select');
    return (
      dataCols.find((c) =>
        /名字|名称|文案|标题/i.test(typeof c.header === 'string' ? c.header : ''),
      )?.id ??
      dataCols[dataCols.length - 1]?.id ??
      null
    );
  }, [columns]);
  const refreshBtn = onRefresh && (
    <Btn
      v="icon"
      disabled={refreshing || loading}
      aria-label="刷新表格"
      title={
        snapshot
          ? `刷新表格（同步于 ${new Date(snapshot.fetchedAt).toLocaleTimeString()}）`
          : '刷新表格'
      }
      onClick={onRefresh}
    >
      <IconRefresh size={14} className={refreshing || loading ? 'animate-spin' : undefined} />
    </Btn>
  );
  if (loading && !snapshot)
    return (
      <div
        className={`${UI_CARD} flex flex-1 flex-col items-center justify-center p-6 text-sm text-[var(--text-3)]`}
      >
        <p className="m-0">正在从 Google 表格加载实时数据…</p>
      </div>
    );
  if (!snapshot)
    return (
      <div
        className={`${UI_CARD} flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center`}
      >
        {refreshBtn}
        <h3 className="m-0 text-sm font-semibold">{p.emptyTitle}</h3>
        <p className="m-0 text-xs text-[var(--text-3)]">{p.emptyHint}</p>
      </div>
    );
  const hintRowCount = snapshot.rows.filter((r) => r.isHintRow).length;
  const hasFilter = Boolean(search.trim()) || (enableStatusFilter && statusFilter !== 'all');
  const hasCustomColWidths = Object.keys(colWidths).length > 0;
  const colStyle = (size: number, isGrow: boolean, hasCustomWidth: boolean) => {
    const grow = isGrow && !hasCustomWidth;
    return {
      minWidth: `${size}px`,
      width: grow ? undefined : `${size}px`,
      flex: grow ? `1 0 ${size}px` : `0 0 ${size}px`,
    };
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--line)] bg-white">
      {showToolbar && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-slate-50 px-3 py-2 text-xs">
          <div className={UI_ROW}>
            <input
              type="search"
              className={`${UI_INPUT_SM} w-60 max-w-full`}
              placeholder="搜索表格任意列（ID、名称、文案、编号、状态…）"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {enableStatusFilter && (
              <div
                className="inline-flex flex-wrap items-center gap-1"
                role="group"
                aria-label="按状态筛选"
              >
                {STATUS_FILTER_CHIPS.map((chip) => (
                  <FilterChip
                    key={chip.id}
                    label={chip.label}
                    count={statusCounts[chip.id]}
                    active={statusFilter === chip.id}
                    countClass="text-[10px]"
                    onClick={() => setStatusFilter(chip.id)}
                  />
                ))}
              </div>
            )}
          </div>
          <div className={UI_ROW}>
            {selectable && selectedRowNumbers && selectedRowNumbers.size > 0 && (
              <>
                <span className="inline-flex items-center rounded-full bg-[var(--brand-soft)] px-2 py-0.5 font-semibold text-[var(--brand)]">
                  已选 {selectedRowNumbers.size} 条
                </span>
                <Btn onClick={() => onSelectedRowNumbersChange?.(new Set())}>清空已选</Btn>
              </>
            )}
            {onResetStuckRows && (
              <Btn
                disabled={resettingStuck || loading}
                title="将长时间卡在「发布中」的排贴行重置为可重试状态"
                onClick={onResetStuckRows}
              >
                {resettingStuck ? '重置中…' : '重置卡死行'}
              </Btn>
            )}
            {hasCustomColWidths && (
              <Btn title="恢复所有列到默认宽度" onClick={() => setColWidths({})}>
                重置列宽
              </Btn>
            )}
            <span>
              共 <strong>{snapshot.rows.length - hintRowCount}</strong> 条有效数据
              {hasFilter ? `（匹配 ${filteredData.length} 行）` : ''}
            </span>
            {hintRowCount > 0 && (
              <Chk label="隐藏模板说明行" checked={hideHintRows} onChange={setHideHintRows} />
            )}
            <span className={UI_MUTED}>
              同步于 {new Date(snapshot.fetchedAt).toLocaleTimeString()}
            </span>
            {refreshBtn}
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto" ref={scrollRef}>
        <div style={{ minWidth: `${Math.max(totalWidth, 680)}px` }}>
          <div
            className="sticky top-0 z-10 border-b border-[var(--line)] bg-slate-50"
            role="rowgroup"
          >
            {table.getHeaderGroups().map((hg) => (
              <div key={hg.id} className="flex items-stretch" role="row">
                {hg.headers.map((header) => {
                  const canSort = header.column.getCanSort(),
                    sorted = header.column.getIsSorted(),
                    widthInfo = getColumnWidth(header.column.id, header.getSize()),
                    widthKey = colWidthKeyById.get(header.column.id),
                    colLabel =
                      typeof header.column.columnDef.header === 'string'
                        ? header.column.columnDef.header
                        : header.column.id,
                    toggleSorting = canSort ? header.column.getToggleSortingHandler() : undefined;
                  return (
                    <div
                      key={header.id}
                      role="columnheader"
                      className={`relative flex h-9 items-center border-r border-slate-100 text-xs font-semibold text-slate-700 ${header.column.id === '__select' ? 'justify-center px-1' : 'gap-1 px-2.5'} ${canSort ? 'cursor-pointer select-none hover:bg-slate-100' : ''}`}
                      style={colStyle(
                        widthInfo.size,
                        header.column.id === growColumnId,
                        widthInfo.custom,
                      )}
                      onClick={(e) => {
                        if (!toggleSorting) return;
                        if (Date.now() < suppressSortUntilRef.current) return;
                        toggleSorting(e);
                      }}
                    >
                      {header.column.id === '__select' ? (
                        flexRender(header.column.columnDef.header, header.getContext())
                      ) : (
                        <>
                          <span className="truncate">
                            {flexRender(header.column.columnDef.header, header.getContext())}
                          </span>
                          {sorted === 'asc' && <span className="text-[10px]">▲</span>}
                          {sorted === 'desc' && <span className="text-[10px]">▼</span>}
                        </>
                      )}
                      {widthKey && (
                        <div
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={`调整 ${colLabel} 列宽`}
                          title="拖拽调整列宽，双击恢复默认"
                          className="absolute top-0 right-0 z-10 h-full w-2 cursor-col-resize select-none transition-colors hover:bg-[var(--brand)]/50 active:bg-[var(--brand)]"
                          onClick={(e) => e.stopPropagation()}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return;
                            e.stopPropagation();
                            e.preventDefault();
                            const headerEl = e.currentTarget.parentElement;
                            const rendered = headerEl
                              ? Math.round(headerEl.getBoundingClientRect().width)
                              : 0;
                            const startWidth = rendered > 0 ? rendered : widthInfo.size;
                            let moved = false;
                            startHorizontalDrag(e.clientX, (dx) => {
                              if (Math.abs(dx) > 2) moved = true;
                              const next = clampColWidth(startWidth + dx);
                              setColWidths((prev) =>
                                prev[widthKey] === next ? prev : { ...prev, [widthKey]: next },
                              );
                            });
                            const onUp = () => {
                              window.removeEventListener('mouseup', onUp);
                              if (moved) suppressSortUntilRef.current = Date.now() + 180;
                            };
                            window.addEventListener('mouseup', onUp);
                          }}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            setColWidths((prev) => {
                              if (!(widthKey in prev)) return prev;
                              const next = { ...prev };
                              delete next[widthKey];
                              return next;
                            });
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <div
            className="relative"
            role="rowgroup"
            style={{ height: `${Math.max(virtualizer.getTotalSize(), 120)}px` }}
          >
            {rows.length === 0 ? (
              <div className="p-8 text-center text-xs text-[var(--muted)]">
                {hasFilter ? '没有匹配筛选条件的行' : '工作表当前还没有数据行'}
              </div>
            ) : (
              visibleVirtualRows.map((vRow) => {
                const row = rows[vRow.index];
                if (!row) return null;
                const isSelected = Boolean(
                  selectable && selectedRowNumbers?.has(row.original.rowNumber),
                );
                return (
                  <div
                    key={row.id}
                    role="row"
                    className={`absolute top-0 left-0 flex w-full items-stretch border-b border-slate-100 text-xs ${
                      row.original.isHintRow
                        ? 'bg-amber-50/40'
                        : isSelected
                          ? 'bg-[var(--brand-soft)]/45 hover:bg-[var(--brand-soft)]/65'
                          : 'hover:bg-slate-50'
                    }`}
                    style={{ transform: `translateY(${vRow.start}px)`, height: `${vRow.size}px` }}
                  >
                    {row.getVisibleCells().map((cell) => {
                      const widthInfo = getColumnWidth(cell.column.id, cell.column.getSize());
                      return (
                        <div
                          key={cell.id}
                          role="cell"
                          className={`flex min-w-0 items-center border-r border-slate-100 ${cell.column.id === '__select' ? 'justify-center px-1' : 'px-2.5'}`}
                          style={colStyle(
                            widthInfo.size,
                            cell.column.id === growColumnId,
                            widthInfo.custom,
                          )}
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
      {previewImage && (
        <BackdropModal label="图片预览" modalClass="contents" onClose={() => setPreviewImage(null)}>
          <div className="modal flex max-h-[86vh] max-w-[min(680px,92vw)] flex-col gap-2.5 rounded-2xl border border-[var(--line)] bg-white p-3 text-[var(--text)] shadow-2xl">
            <img
              src={previewImage}
              alt="预览图"
              className="max-h-[70vh] rounded-lg object-contain"
            />
            <div className="flex items-center justify-between gap-2 text-xs">
              <code className="min-w-0 flex-1 truncate text-[var(--text-3)]" title={previewImage}>
                {previewImage}
              </code>
              <Btn onClick={() => setPreviewImage(null)}>关闭</Btn>
            </div>
          </div>
        </BackdropModal>
      )}
      {statusDetail && (
        <BackdropModal
          label={`第 ${statusDetail.rowNumber} 行发布状态详情`}
          modalClass="!gap-0 !p-0 flex max-h-[84vh] w-[min(560px,94vw)] flex-col overflow-hidden"
          onClose={() => setStatusDetail(null)}
        >
          <ModalHeading
            title={`第 ${statusDetail.rowNumber} 行 · 发布状态详情`}
            subtitle={
              statusDetail.scheduleTime ? `排期时间：${statusDetail.scheduleTime}` : undefined
            }
            closeText="×"
            onClose={() => setStatusDetail(null)}
          />
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
            <div className="flex flex-col gap-1.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-700">当前发布状态</span>
                {renderStatusPill(statusDetail.statusText)}
              </div>
              <div className="rounded-lg border border-slate-200/80 bg-white px-2.5 py-2 leading-relaxed break-words whitespace-pre-wrap text-slate-900">
                {statusDetail.statusText}
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-lg border border-[var(--line)] bg-white px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">是否发时间线</div>
                <div className="mt-0.5 font-medium text-slate-900">
                  {statusDetail.postTimeline || '—'}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--line)] bg-white px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">已发小组数量</div>
                <div className="mt-0.5 font-medium text-slate-900">
                  {statusDetail.postedGroupsCount || '0'}
                  {statusDetail.groupsSpec ? `（目标：${statusDetail.groupsSpec}）` : ''}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--line)] bg-white px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">资源编号</div>
                <div className="mt-0.5 flex items-center justify-between gap-2">
                  <span className="min-w-0 font-mono text-[11px] break-all text-slate-900">
                    {statusDetail.resourceCode || '—'}
                  </span>
                  {statusDetail.resourceCode && (
                    <Btn
                      className="h-5 shrink-0 px-1.5 text-[10px]"
                      onClick={() =>
                        void copyTextToClipboard(statusDetail.resourceCode)
                          .then(() => onNotify?.('已复制资源编号'))
                          .catch(() => {})
                      }
                    >
                      复制
                    </Btn>
                  )}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--line)] bg-white px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">发帖专页</div>
                <div className="mt-0.5 font-mono text-[11px] break-all text-slate-900">
                  {statusDetail.pageId || '—'}
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/50 px-3 py-2.5 text-[11px] leading-relaxed text-amber-950">
              <strong className="block font-semibold text-amber-900">处理建议</strong>
              {buildStatusGuidance(statusDetail.statusText)}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Btn
                onClick={() =>
                  void copyTextToClipboard(statusDetail.statusText)
                    .then(() => onNotify?.('已复制完整发布状态'))
                    .catch(() => {})
                }
              >
                复制状态说明
              </Btn>
              <Btn v="primary" onClick={() => setStatusDetail(null)}>
                关闭
              </Btn>
            </div>
          </div>
        </BackdropModal>
      )}
    </div>
  );
}
