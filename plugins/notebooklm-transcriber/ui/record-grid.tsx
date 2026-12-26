import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type WorkspaceRowRecord,
  detectMediaProviderFromUrl,
  normalizeMediaUrl,
} from '../server/types.js';
import {
  DRAFT_ROW_ID,
  GRID_COLUMNS,
  type GridColKey,
  type GridCoord,
  type GridEditableField,
  type GridRowUpsertPatch,
  buildClearPatches,
  buildPastePatches,
  clampContextMenuPosition,
  createDraftRow,
  getCellPlaceholder,
  getRowStatusSummary,
  hasMultiRowHtmlTable,
  isCellInRect,
  isEditableField,
  normalizeRect,
  parseHtmlTableToMatrix,
  parseTsvMatrix,
  serializeMatrixToTsv,
  stepCoord,
  tabStepCoord,
} from './grid-selection.js';
import { UiIcon } from './grid-overlays.js';

export { LogDrawer, PipelineMetricsBar, RecordPreviewModal, UiIcon } from './grid-overlays.js';
export { DRAFT_ROW_ID, type GridEditableField };

export interface RecordGridProps {
  rows: readonly WorkspaceRowRecord[];
  selectedIds: ReadonlySet<string>;
  rowNumberOffset?: number;
  isRunning?: boolean;
  flushDraftRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  onToggleSelect: (rowId: string, checked: boolean) => void;
  onToggleSelectAll: (checked: boolean) => void;
  onUpsertRows: (
    patches: ReadonlyArray<GridRowUpsertPatch>,
  ) => Promise<boolean | void> | boolean | void;
  onDeleteRows?: (rowIds: string[]) => Promise<void> | void;
  onCopyText?: (text: string) => Promise<boolean>;
  onToast?: (message: string, tone?: 'info' | 'success' | 'warn' | 'error') => void;
  onOpenPreview: (title: string, content: string) => void;
}

const isExternalPasteTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(target.closest('.nlm-modal, .nlm-drawer, .nlm-popover'));
};

const PROVIDER_BADGE: Record<string, string> = {
  drive: 'Drive',
  facebook: 'FB',
  instagram: 'IG',
  tiktok: 'TikTok',
  youtube: 'YT',
  existing: '现有来源',
};

export const RecordGrid: React.FC<RecordGridProps> = ({
  rows,
  selectedIds,
  rowNumberOffset = 0,
  isRunning = false,
  flushDraftRef,
  onToggleSelect,
  onToggleSelectAll,
  onUpsertRows,
  onDeleteRows,
  onCopyText,
  onToast,
  onOpenPreview,
}) => {
  const [colWidths, setColWidths] = useState<number[]>(() =>
    GRID_COLUMNS.map((c) => c.defaultWidth),
  );
  const [userResizedCols, setUserResizedCols] = useState(false);
  const [draftValues, setDraftValues] = useState<Record<string, Partial<WorkspaceRowRecord>>>({});
  const [anchorCell, setAnchorCell] = useState<GridCoord | null>(null);
  const [focusCell, setFocusCell] = useState<GridCoord | null>(null);
  const [editingCell, setEditingCell] = useState<GridCoord | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [clipboardFeedback, setClipboardFeedback] = useState('');
  const [contextMenu, setContextMenu] = useState<{
    left: number;
    top: number;
    rowIdx: number;
    colIdx: number;
  } | null>(null);

  const gridWrapRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const dragStateRef = useRef<{ colIdx: number; startX: number; startWidth: number } | null>(null);
  const isDraggingRangeRef = useRef(false);
  const suppressBlurCommitRef = useRef(false);
  const editingOriginalRef = useRef('');
  const feedbackTimerRef = useRef<number | null>(null);
  const handledPasteEventsRef = useRef(new WeakSet<Event>());
  const lastPasteHandledAtRef = useRef(0);
  const pendingPasteFallbackRef = useRef<number | null>(null);
  const applyPasteTextRef = useRef<
    (rawText: string, options?: { overrideCoord?: GridCoord; html?: string }) => Promise<void>
  >(async () => {});
  const pasteFromClipboardApiRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});

  const draftValuesRef = useRef(draftValues);
  draftValuesRef.current = draftValues;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const editingCellRef = useRef(editingCell);
  editingCellRef.current = editingCell;
  const editingValueRef = useRef(editingValue);
  editingValueRef.current = editingValue;

  const displayRows = useMemo(() => {
    const maxOrder = rows.reduce((acc, r) => Math.max(acc, r.sortOrder), 0);
    return [...rows, createDraftRow(maxOrder + 1)];
  }, [rows]);

  const savedRowIdSet = useMemo(() => new Set(rows.map((r) => r.rowId)), [rows]);
  const maxSelectableRow = rows.length > 0 ? rows.length - 1 : 0;

  const selectionRect = useMemo(
    () =>
      anchorCell && focusCell
        ? normalizeRect(anchorCell, focusCell, displayRows.length, GRID_COLUMNS.length)
        : null,
    [anchorCell, focusCell, displayRows.length],
  );
  const activeCell = focusCell ?? anchorCell;

  const showFeedback = useCallback((msg: string) => {
    setClipboardFeedback(msg);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setClipboardFeedback('');
      feedbackTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const stopDrag = (): void => {
      isDraggingRangeRef.current = false;
    };
    window.addEventListener('mouseup', stopDrag);
    return () => {
      window.removeEventListener('mouseup', stopDrag);
    };
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const close = (): void => setContextMenu(null);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!editingCell) return;
    const colMeta = GRID_COLUMNS[editingCell.col];
    if (!colMeta) return;
    const el = colMeta.multiline ? editTextareaRef.current : editInputRef.current;
    if (el) {
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [editingCell]);

  useEffect(() => {
    if (!focusCell || editingCell || isDraggingRangeRef.current) return;
    const el = gridWrapRef.current?.querySelector<HTMLElement>(
      `[data-cell-coord="${focusCell.row}:${focusCell.col}"]`,
    );
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focusCell, editingCell]);

  const getCellValue = useCallback(
    (row: WorkspaceRowRecord, field: GridEditableField): string => {
      const localDraft = draftValues[row.rowId];
      if (localDraft && typeof localDraft[field] === 'string') {
        return localDraft[field] as string;
      }
      return row[field];
    },
    [draftValues],
  );

  const isRowCellEditable = useCallback(
    (rowIndex: number, colKey: GridColKey): boolean => {
      if (rowIndex < 0) return false;
      const colMeta = GRID_COLUMNS.find((c) => c.key === colKey);
      if (!colMeta || !colMeta.editable) return false;
      const row = rows[rowIndex];
      if (!row) return true;
      const isWorking = row.phase === 'working' || row.translationPhase === 'working';
      if (isWorking) return false;
      if (colKey === 'displayId' && row.locked && row.phase === 'done') return false;
      return true;
    },
    [rows],
  );

  useEffect(() => {
    if (!flushDraftRef) return;
    flushDraftRef.current = async () => {
      const snapshot = { ...draftValuesRef.current };
      const activeEdit = editingCellRef.current;
      const currentRows = rowsRef.current;
      if (activeEdit) {
        const colMeta = GRID_COLUMNS[activeEdit.col];
        const editRow =
          currentRows[activeEdit.row] ??
          (activeEdit.row === currentRows.length ? createDraftRow(0) : null);
        if (editRow && colMeta && isEditableField(colMeta.key)) {
          snapshot[editRow.rowId] = {
            ...(snapshot[editRow.rowId] ?? {}),
            [colMeta.key]: editingValueRef.current,
          };
        }
        setEditingCell(null);
      }

      const entries = Object.entries(snapshot);
      if (entries.length === 0) return;

      let nextOrder = currentRows.reduce((acc, r) => Math.max(acc, r.sortOrder), 0) + 1;
      const patches: GridRowUpsertPatch[] = [];

      for (const [key, patchFields] of entries) {
        if (key === DRAFT_ROW_ID) {
          const displayId = (patchFields.displayId ?? '').trim();
          const url = normalizeMediaUrl(patchFields.url ?? '');
          const transcript = patchFields.transcript ?? '';
          const translation = patchFields.translation ?? '';
          if (!displayId && !url && !transcript.trim() && !translation.trim()) {
            continue;
          }
          patches.push({
            rowId: `row_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            displayId,
            url,
            transcript,
            translation,
            sortOrder: nextOrder++,
          });
        } else {
          const existing = currentRows.find((r) => r.rowId === key);
          if (!existing) continue;
          const nextPatch: GridRowUpsertPatch = {
            rowId: existing.rowId,
            sortOrder: existing.sortOrder,
          };
          let changed = false;
          for (const field of ['displayId', 'url', 'transcript', 'translation'] as const) {
            if (patchFields[field] !== undefined) {
              const normalized =
                field === 'url'
                  ? normalizeMediaUrl(String(patchFields[field] ?? ''))
                  : patchFields[field];
              if (normalized !== existing[field]) {
                nextPatch[field] = normalized;
                changed = true;
              }
            }
          }
          if (changed) patches.push(nextPatch);
        }
      }

      setDraftValues({});
      if (patches.length > 0) {
        await onUpsertRows(patches);
      }
    };
    return () => {
      flushDraftRef.current = null;
    };
  }, [flushDraftRef, onUpsertRows]);

  const allSavedSelected = rows.length > 0 && rows.every((row) => selectedIds.has(row.rowId));

  const startResize = (colIdx: number, evt: React.MouseEvent<HTMLDivElement>): void => {
    evt.preventDefault();
    evt.stopPropagation();
    const colMeta = GRID_COLUMNS[colIdx];
    const startX = evt.clientX;
    let initialWidths = colWidths;
    if (!userResizedCols && tableRef.current) {
      const ths = tableRef.current.querySelectorAll('thead th');
      const measured = GRID_COLUMNS.map((col, idx) => {
        const th = ths[idx + 1];
        const w = th ? Math.round(th.getBoundingClientRect().width) : col.defaultWidth;
        return Math.max(col.minWidth, Math.min(col.maxWidth, w || col.defaultWidth));
      });
      initialWidths = measured;
      setColWidths(measured);
      setUserResizedCols(true);
    }
    const startWidth = initialWidths[colIdx] ?? colMeta?.defaultWidth ?? 200;
    dragStateRef.current = { colIdx, startX, startWidth };

    const handleMove = (moveEvt: MouseEvent): void => {
      const current = dragStateRef.current;
      if (!current) return;
      const meta = GRID_COLUMNS[current.colIdx];
      const minW = meta?.minWidth ?? 84;
      const maxW = meta?.maxWidth ?? 600;
      const nextWidth = Math.max(
        minW,
        Math.min(maxW, current.startWidth + (moveEvt.clientX - current.startX)),
      );
      setColWidths((prev) => {
        const copy = [...prev];
        copy[current.colIdx] = nextWidth;
        return copy;
      });
    };

    const handleUp = (): void => {
      dragStateRef.current = null;
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
  };

  const commitInlineEdit = useCallback(
    (moveOption?: { dRow?: number; dCol?: number; tab?: boolean; backwards?: boolean }): void => {
      const currentEdit = editingCellRef.current;
      if (!currentEdit) return;
      const { row: rowIdx, col: colIdx } = currentEdit;
      const colMeta = GRID_COLUMNS[colIdx];
      const row = displayRows[rowIdx];
      const rawValue = editingValueRef.current;

      setEditingCell(null);

      if (row && colMeta && isEditableField(colMeta.key)) {
        const field = colMeta.key;
        const normalized = field === 'url' ? normalizeMediaUrl(rawValue) : rawValue;
        const isSaved = savedRowIdSet.has(row.rowId);

        setDraftValues((prev) => {
          const existingDraft = prev[row.rowId];
          if (!existingDraft || existingDraft[field] === undefined) return prev;
          const nextRowDraft = { ...existingDraft };
          delete nextRowDraft[field];
          const copy = { ...prev };
          if (Object.keys(nextRowDraft).length === 0) {
            delete copy[row.rowId];
          } else {
            copy[row.rowId] = nextRowDraft;
          }
          return copy;
        });

        const shouldSave = isSaved ? normalized !== row[field] : normalized.trim().length > 0;
        if (shouldSave) {
          void onUpsertRows([
            {
              rowId: isSaved
                ? row.rowId
                : `row_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              displayId: field === 'displayId' ? normalized : row.displayId,
              url: field === 'url' ? normalized : row.url,
              transcript: field === 'transcript' ? normalized : row.transcript,
              translation: field === 'translation' ? normalized : row.translation,
              sortOrder: row.sortOrder,
            },
          ]);
        }
      }

      if (moveOption) {
        const nextCoord = moveOption.tab
          ? tabStepCoord(
              { row: rowIdx, col: colIdx },
              Boolean(moveOption.backwards),
              displayRows.length,
              GRID_COLUMNS.length,
            )
          : stepCoord(
              { row: rowIdx, col: colIdx },
              moveOption.dRow ?? 0,
              moveOption.dCol ?? 0,
              displayRows.length,
              GRID_COLUMNS.length,
            );
        setAnchorCell(nextCoord);
        setFocusCell(nextCoord);
        window.requestAnimationFrame(() => {
          gridWrapRef.current?.focus({ preventScroll: true });
        });
      }
    },
    [displayRows, onUpsertRows, savedRowIdSet],
  );

  const cancelInlineEdit = useCallback((): void => {
    suppressBlurCommitRef.current = true;
    setEditingCell(null);
    setEditingValue(editingOriginalRef.current);
    window.requestAnimationFrame(() => {
      gridWrapRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const openPreviewForCell = useCallback(
    (rowIdx: number, colIdx: number): void => {
      const row = displayRows[rowIdx];
      const colMeta = GRID_COLUMNS[colIdx];
      if (!row || !colMeta) return;
      const isSaved = savedRowIdSet.has(row.rowId);
      const rowTitle = row.displayId || `#${rowNumberOffset + rowIdx + 1}`;
      if (colMeta.key === 'status') {
        const summary = getRowStatusSummary(row, isSaved);
        onOpenPreview(`状态详情 · ${rowTitle}`, summary.detail || summary.label);
        return;
      }
      const text = getCellValue(row, colMeta.key).trim();
      if (text) {
        const colTitle = colMeta.label.split(' ')[0] ?? colMeta.label;
        onOpenPreview(`${colTitle} · ${rowTitle}`, text);
      } else if (row.error.trim()) {
        onOpenPreview(`错误信息 · ${rowTitle}`, row.error);
      } else {
        onToast?.('当前单元格暂无可预览的文本', 'info');
      }
    },
    [displayRows, getCellValue, onOpenPreview, onToast, rowNumberOffset, savedRowIdSet],
  );

  const openInlineEdit = useCallback(
    (rowIdx: number, colIdx: number, initialChar?: string): void => {
      const colMeta = GRID_COLUMNS[colIdx];
      const row = displayRows[rowIdx];
      if (!colMeta || !row) return;
      if (!isEditableField(colMeta.key) || !isRowCellEditable(rowIdx, colMeta.key)) {
        if (
          colMeta.key === 'status' ||
          getCellValue(row, 'transcript').trim() ||
          row.error.trim()
        ) {
          openPreviewForCell(rowIdx, colIdx);
        }
        return;
      }
      const current = getCellValue(row, colMeta.key);
      editingOriginalRef.current = current;
      suppressBlurCommitRef.current = false;
      setAnchorCell({ row: rowIdx, col: colIdx });
      setFocusCell({ row: rowIdx, col: colIdx });
      setEditingCell({ row: rowIdx, col: colIdx });
      setEditingValue(initialChar !== undefined ? initialChar : current);
    },
    [displayRows, getCellValue, isRowCellEditable, openPreviewForCell],
  );

  const writeClipboard = useCallback(
    async (text: string): Promise<boolean> => {
      if (onCopyText) {
        try {
          if (await onCopyText(text)) return true;
        } catch {
          // Fall through to navigator.clipboard
        }
      }
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    [onCopyText],
  );

  const copySelectionRange = useCallback(async (): Promise<void> => {
    const rect =
      selectionRect ??
      (activeCell
        ? normalizeRect(activeCell, activeCell, displayRows.length, GRID_COLUMNS.length)
        : null);
    if (!rect) {
      onToast?.('请先选中要复制的单元格或区域', 'warn');
      return;
    }

    const matrix: string[][] = [];
    for (let r = rect.minRow; r <= rect.maxRow; r += 1) {
      const row = displayRows[r];
      if (!row) continue;
      const isSaved = savedRowIdSet.has(row.rowId);
      const outRow: string[] = [];
      for (let c = rect.minCol; c <= rect.maxCol; c += 1) {
        const colMeta = GRID_COLUMNS[c];
        if (!colMeta) continue;
        if (colMeta.key === 'status') {
          const st = getRowStatusSummary(row, isSaved);
          outRow.push(st.tone === 'failed' && st.detail ? `失败: ${st.detail}` : st.label);
        } else {
          outRow.push(getCellValue(row, colMeta.key));
        }
      }
      matrix.push(outRow);
    }

    const tsv = serializeMatrixToTsv(matrix);
    const ok = await writeClipboard(tsv);
    if (ok) {
      const msg = `已复制 ${rect.rowCount}×${rect.colCount} (TSV)`;
      showFeedback(msg);
      onToast?.(msg, 'success');
    } else {
      onToast?.('剪贴板写入失败，请检查权限', 'error');
    }
  }, [
    activeCell,
    displayRows,
    getCellValue,
    onToast,
    savedRowIdSet,
    selectionRect,
    showFeedback,
    writeClipboard,
  ]);

  const applyPasteText = useCallback(
    async (
      rawText: string,
      options?: { overrideCoord?: GridCoord; html?: string },
    ): Promise<void> => {
      const tsvMatrix = parseTsvMatrix(rawText);
      const matrix =
        tsvMatrix.length > 0
          ? tsvMatrix
          : options?.html
            ? parseHtmlTableToMatrix(options.html)
            : [];
      if (matrix.length === 0) return;

      const targetAnchor = options?.overrideCoord ?? activeCell ?? { row: rows.length, col: 0 };
      const effectiveRect = options?.overrideCoord ? null : selectionRect;
      const { patches, appliedCellCount, skippedReadOnlyCount, pastedRect } = buildPastePatches({
        matrix,
        anchor: targetAnchor,
        selectionRect: effectiveRect,
        savedRows: rows,
        columns: GRID_COLUMNS,
        isCellEditable: isRowCellEditable,
        looksLikeUrl: (val) => /^https?:\/\//i.test(val) || detectMediaProviderFromUrl(val) !== '',
        normalizeUrl: normalizeMediaUrl,
      });

      if (patches.length > 0) {
        const savedOk = await onUpsertRows(patches);
        if (savedOk === false) return;
        if (pastedRect) {
          setAnchorCell({ row: pastedRect.minRow, col: pastedRect.minCol });
          setFocusCell({ row: pastedRect.maxRow, col: pastedRect.maxCol });
        }
        const msg =
          skippedReadOnlyCount > 0
            ? `已粘贴 ${appliedCellCount} 格（跳过 ${skippedReadOnlyCount} 个只读格）`
            : `已粘贴 ${patches.length} 行 (${appliedCellCount} 格)`;
        showFeedback(msg);
        onToast?.(msg, 'success');
      } else if (skippedReadOnlyCount > 0) {
        onToast?.('目标单元格为只读列或正在处理，无法粘贴', 'warn');
      }
    },
    [activeCell, isRowCellEditable, onToast, onUpsertRows, rows, selectionRect, showFeedback],
  );

  const pasteFromClipboardApi = useCallback(
    async (silent = false): Promise<void> => {
      try {
        const text = await navigator.clipboard.readText();
        if (!text) {
          if (!silent) onToast?.('剪贴板为空', 'warn');
          return;
        }
        await applyPasteText(text);
      } catch {
        if (!silent) {
          onToast?.('浏览器未授予读取剪贴板权限，请直接使用 Ctrl+V 粘贴', 'warn');
        }
      }
    },
    [applyPasteText, onToast],
  );

  applyPasteTextRef.current = applyPasteText;
  pasteFromClipboardApiRef.current = pasteFromClipboardApi;

  const processNativePaste = useCallback(
    (nativeEvt: ClipboardEvent, clipboardData: DataTransfer | null): void => {
      if (editingCellRef.current || handledPasteEventsRef.current.has(nativeEvt)) return;
      if (
        isExternalPasteTarget(nativeEvt.target) ||
        isExternalPasteTarget(document.activeElement)
      ) {
        return;
      }
      const raw = clipboardData?.getData('text/plain') ?? '';
      const html = clipboardData?.getData('text/html') ?? '';
      if (!raw.trim() && !/<tr[\s>]/i.test(html)) return;
      handledPasteEventsRef.current.add(nativeEvt);
      lastPasteHandledAtRef.current = Date.now();
      if (pendingPasteFallbackRef.current !== null) {
        window.clearTimeout(pendingPasteFallbackRef.current);
        pendingPasteFallbackRef.current = null;
      }
      nativeEvt.preventDefault();
      void applyPasteTextRef.current(raw, { html });
    },
    [],
  );

  useEffect(() => {
    const onWindowPaste = (evt: ClipboardEvent): void => {
      processNativePaste(evt, evt.clipboardData);
    };
    const onWindowKeyDown = (evt: KeyboardEvent): void => {
      if (editingCellRef.current) return;
      const mod = evt.ctrlKey || evt.metaKey;
      if (!mod || evt.shiftKey || evt.altKey || evt.key.toLowerCase() !== 'v') return;
      if (isExternalPasteTarget(evt.target) || isExternalPasteTarget(document.activeElement))
        return;
      const triggeredAt = Date.now();
      if (pendingPasteFallbackRef.current !== null) {
        window.clearTimeout(pendingPasteFallbackRef.current);
      }
      pendingPasteFallbackRef.current = window.setTimeout(() => {
        pendingPasteFallbackRef.current = null;
        if (lastPasteHandledAtRef.current < triggeredAt && !editingCellRef.current) {
          void pasteFromClipboardApiRef.current(true);
        }
      }, 80);
    };
    window.addEventListener('paste', onWindowPaste);
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      window.removeEventListener('paste', onWindowPaste);
      window.removeEventListener('keydown', onWindowKeyDown);
      if (pendingPasteFallbackRef.current !== null) {
        window.clearTimeout(pendingPasteFallbackRef.current);
        pendingPasteFallbackRef.current = null;
      }
    };
  }, [processNativePaste]);

  const clearSelectionRange = useCallback(async (): Promise<void> => {
    const rect =
      selectionRect ??
      (activeCell
        ? normalizeRect(activeCell, activeCell, displayRows.length, GRID_COLUMNS.length)
        : null);
    if (!rect) return;

    const { patches, clearedCount, skippedReadOnlyCount } = buildClearPatches({
      selectionRect: rect,
      savedRows: rows,
      columns: GRID_COLUMNS,
      isCellEditable: isRowCellEditable,
    });

    setDraftValues((prev) => {
      const copy = { ...prev };
      let changed = false;
      for (let r = rect.minRow; r <= rect.maxRow; r += 1) {
        const row = displayRows[r];
        if (!row || !copy[row.rowId]) continue;
        const rowDraft = { ...copy[row.rowId] };
        for (let c = rect.minCol; c <= rect.maxCol; c += 1) {
          const colMeta = GRID_COLUMNS[c];
          if (colMeta && isEditableField(colMeta.key) && isRowCellEditable(r, colMeta.key)) {
            if (rowDraft[colMeta.key] !== undefined) {
              delete rowDraft[colMeta.key];
              changed = true;
            }
          }
        }
        if (Object.keys(rowDraft).length === 0) {
          delete copy[row.rowId];
        } else {
          copy[row.rowId] = rowDraft;
        }
      }
      return changed ? copy : prev;
    });

    if (patches.length > 0) {
      await onUpsertRows(patches);
      const msg = `已清空 ${clearedCount} 个单元格`;
      showFeedback(msg);
    } else if (skippedReadOnlyCount > 0) {
      onToast?.('选中区域为只读列或处理中状态，无法清空', 'warn');
    }
  }, [
    activeCell,
    displayRows,
    isRowCellEditable,
    onToast,
    onUpsertRows,
    rows,
    selectionRect,
    showFeedback,
  ]);

  const selectedSavedRowIdsInRange = useMemo(() => {
    if (!selectionRect) return [];
    const ids: string[] = [];
    for (let r = selectionRect.minRow; r <= selectionRect.maxRow; r += 1) {
      const row = rows[r];
      if (row) ids.push(row.rowId);
    }
    return ids;
  }, [rows, selectionRect]);

  const deleteSelectionRows = useCallback(async (): Promise<void> => {
    if (isRunning) {
      onToast?.('任务运行中，无法删除行', 'warn');
      return;
    }
    if (selectedSavedRowIdsInRange.length === 0) {
      onToast?.('当前选中区域没有可删除的已保存行', 'warn');
      return;
    }
    await onDeleteRows?.(selectedSavedRowIdsInRange);
    setAnchorCell(null);
    setFocusCell(null);
    showFeedback(`已删除 ${selectedSavedRowIdsInRange.length} 行`);
  }, [isRunning, onDeleteRows, onToast, selectedSavedRowIdsInRange, showFeedback]);

  const selectAllGridCells = useCallback((): void => {
    setAnchorCell({ row: 0, col: 0 });
    setFocusCell({ row: maxSelectableRow, col: GRID_COLUMNS.length - 1 });
  }, [maxSelectableRow]);

  const handleGridKeyDown = (evt: React.KeyboardEvent<HTMLDivElement>): void => {
    if (editingCell) return;
    const targetTag = (evt.target as HTMLElement | null)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') {
      return;
    }

    const mod = evt.ctrlKey || evt.metaKey;
    if (mod && evt.key.toLowerCase() === 'a') {
      evt.preventDefault();
      selectAllGridCells();
      return;
    }
    if (mod && evt.key.toLowerCase() === 'c') {
      evt.preventDefault();
      void copySelectionRange();
      return;
    }
    if (evt.key === 'Escape') {
      if (contextMenu) {
        setContextMenu(null);
      } else {
        setAnchorCell(null);
        setFocusCell(null);
      }
      return;
    }
    if (evt.key === 'Delete' || evt.key === 'Backspace') {
      evt.preventDefault();
      void clearSelectionRange();
      return;
    }

    const base = activeCell ?? { row: 0, col: 0 };
    if (
      evt.key === 'ArrowUp' ||
      evt.key === 'ArrowDown' ||
      evt.key === 'ArrowLeft' ||
      evt.key === 'ArrowRight'
    ) {
      evt.preventDefault();
      const dRow = evt.key === 'ArrowUp' ? -1 : evt.key === 'ArrowDown' ? 1 : 0;
      const dCol = evt.key === 'ArrowLeft' ? -1 : evt.key === 'ArrowRight' ? 1 : 0;
      const next = stepCoord(base, dRow, dCol, displayRows.length, GRID_COLUMNS.length);
      if (evt.shiftKey && anchorCell) {
        setFocusCell(next);
      } else {
        setAnchorCell(next);
        setFocusCell(next);
      }
      return;
    }

    if (evt.key === 'Tab') {
      evt.preventDefault();
      const next = tabStepCoord(base, evt.shiftKey, displayRows.length, GRID_COLUMNS.length);
      setAnchorCell(next);
      setFocusCell(next);
      return;
    }

    if (evt.key === 'Enter' || evt.key === 'F2') {
      evt.preventDefault();
      openInlineEdit(base.row, base.col);
      return;
    }

    if (!mod && !evt.altKey && evt.key.length === 1) {
      evt.preventDefault();
      openInlineEdit(base.row, base.col, evt.key);
    }
  };

  const handleGridPaste = (evt: React.ClipboardEvent<HTMLDivElement>): void => {
    processNativePaste(evt.nativeEvent, evt.clipboardData);
  };

  const handleCellEditorPaste = (
    rowIdx: number,
    colIdx: number,
    multiline: boolean,
    evt: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    const raw = evt.clipboardData.getData('text/plain');
    const html = evt.clipboardData.getData('text/html');
    const htmlMulti = !raw || multiline ? hasMultiRowHtmlTable(html) : false;
    const isMultiCell = raw.includes('\t') || (!multiline && /[\r\n]/.test(raw)) || htmlMulti;
    if (!isMultiCell) return;
    evt.preventDefault();
    evt.stopPropagation();
    handledPasteEventsRef.current.add(evt.nativeEvent);
    lastPasteHandledAtRef.current = Date.now();
    suppressBlurCommitRef.current = true;
    setEditingCell(null);
    setAnchorCell({ row: rowIdx, col: colIdx });
    setFocusCell({ row: rowIdx, col: colIdx });
    void applyPasteText(raw, { overrideCoord: { row: rowIdx, col: colIdx }, html });
  };

  const handleEditorKeyDown = (
    multiline: boolean,
    evt: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    if (evt.key === 'Escape') {
      evt.preventDefault();
      cancelInlineEdit();
    } else if (evt.key === 'Enter' && (!multiline || !evt.shiftKey)) {
      evt.preventDefault();
      suppressBlurCommitRef.current = true;
      commitInlineEdit({ dRow: 1, dCol: 0 });
    } else if (evt.key === 'Tab') {
      evt.preventDefault();
      suppressBlurCommitRef.current = true;
      commitInlineEdit({ tab: true, backwards: evt.shiftKey });
    }
  };

  const handleEditorBlur = (): void => {
    if (suppressBlurCommitRef.current) {
      suppressBlurCommitRef.current = false;
      return;
    }
    commitInlineEdit();
  };

  const handleCellMouseDown = (
    rowIdx: number,
    colIdx: number,
    evt: React.MouseEvent<HTMLTableCellElement>,
  ): void => {
    if (editingCell && editingCell.row === rowIdx && editingCell.col === colIdx) {
      return;
    }
    if (editingCell) {
      suppressBlurCommitRef.current = true;
      commitInlineEdit();
    }

    gridWrapRef.current?.focus({ preventScroll: true });

    if (evt.button === 2) {
      if (!isCellInRect(rowIdx, colIdx, selectionRect)) {
        setAnchorCell({ row: rowIdx, col: colIdx });
        setFocusCell({ row: rowIdx, col: colIdx });
      }
      return;
    }
    if (evt.button !== 0) return;

    evt.preventDefault();
    if (evt.shiftKey && anchorCell) {
      setFocusCell({ row: rowIdx, col: colIdx });
    } else {
      setAnchorCell({ row: rowIdx, col: colIdx });
      setFocusCell({ row: rowIdx, col: colIdx });
      isDraggingRangeRef.current = true;
    }
  };

  const handleCellMouseEnter = (rowIdx: number, colIdx: number): void => {
    if (!isDraggingRangeRef.current) return;
    setFocusCell({ row: rowIdx, col: colIdx });
  };

  const handleColumnHeaderClick = (
    colIdx: number,
    evt: React.MouseEvent<HTMLTableCellElement>,
  ): void => {
    if ((evt.target as HTMLElement | null)?.classList.contains('nlm-col-resizer')) return;
    if (editingCell) {
      suppressBlurCommitRef.current = true;
      commitInlineEdit();
    }
    gridWrapRef.current?.focus({ preventScroll: true });
    if (evt.shiftKey && anchorCell) {
      setAnchorCell({ row: 0, col: anchorCell.col });
      setFocusCell({ row: maxSelectableRow, col: colIdx });
    } else {
      setAnchorCell({ row: 0, col: colIdx });
      setFocusCell({ row: maxSelectableRow, col: colIdx });
    }
  };

  const handleRowIndexClick = (
    rowIdx: number,
    evt: React.MouseEvent<HTMLTableCellElement>,
  ): void => {
    if ((evt.target as HTMLElement | null)?.tagName === 'INPUT') return;
    if (editingCell) {
      suppressBlurCommitRef.current = true;
      commitInlineEdit();
    }
    gridWrapRef.current?.focus({ preventScroll: true });
    if (evt.shiftKey && anchorCell) {
      setAnchorCell({ row: anchorCell.row, col: 0 });
      setFocusCell({ row: rowIdx, col: GRID_COLUMNS.length - 1 });
    } else {
      setAnchorCell({ row: rowIdx, col: 0 });
      setFocusCell({ row: rowIdx, col: GRID_COLUMNS.length - 1 });
    }
  };

  const handleCellContextMenu = (
    rowIdx: number,
    colIdx: number,
    evt: React.MouseEvent<HTMLTableCellElement>,
  ): void => {
    evt.preventDefault();
    if (!isCellInRect(rowIdx, colIdx, selectionRect)) {
      setAnchorCell({ row: rowIdx, col: colIdx });
      setFocusCell({ row: rowIdx, col: colIdx });
    }
    const pos = clampContextMenuPosition(
      evt.clientX,
      evt.clientY,
      window.innerWidth,
      window.innerHeight,
    );
    setContextMenu({ ...pos, rowIdx, colIdx });
  };

  const defaultWidthSum = useMemo(
    () => GRID_COLUMNS.reduce((sum, c) => sum + c.defaultWidth, 0),
    [],
  );
  const totalTableWidth = 56 + colWidths.reduce((sum, w) => sum + w, 0);

  return (
    <div
      ref={gridWrapRef}
      className="nlm-grid-wrap"
      data-testid="nlm-record-grid"
      tabIndex={0}
      onKeyDown={handleGridKeyDown}
      onPaste={handleGridPaste}
    >
      <div className="nlm-grid-status-bar">
        <div className="nlm-grid-status-left">
          {selectionRect ? (
            <span className="nlm-selection-badge nlm-mono" data-testid="nlm-grid-selection-badge">
              已框选 {selectionRect.rowCount}×{selectionRect.colCount}
            </span>
          ) : (
            <span className="nlm-grid-hint">
              单击选格 · 拖拽框选 · 双击/Enter 编辑 · Ctrl+C/V 复制粘贴 TSV · 右键菜单
            </span>
          )}
          {clipboardFeedback ? (
            <span className="nlm-grid-feedback nlm-mono">{clipboardFeedback}</span>
          ) : null}
        </div>
        {selectionRect ? (
          <div className="nlm-grid-status-actions">
            <button type="button" className="nlm-mini-op" onClick={() => void copySelectionRange()}>
              复制 TSV
            </button>
            <button
              type="button"
              className="nlm-mini-op"
              onClick={() => void clearSelectionRange()}
            >
              清空选中
            </button>
            {activeCell ? (
              <button
                type="button"
                className="nlm-mini-op"
                onClick={() => openPreviewForCell(activeCell.row, activeCell.col)}
              >
                预览全文
              </button>
            ) : null}
            {selectedSavedRowIdsInRange.length > 0 && onDeleteRows ? (
              <button
                type="button"
                className="nlm-mini-op is-danger"
                disabled={isRunning}
                onClick={() => void deleteSelectionRows()}
              >
                删除行 ({selectedSavedRowIdsInRange.length})
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="nlm-grid-scroll">
        <table
          ref={tableRef}
          className="nlm-grid-table"
          style={{ width: userResizedCols ? `max(100%, ${totalTableWidth}px)` : '100%' }}
        >
          <colgroup>
            <col style={{ width: '56px' }} />
            {GRID_COLUMNS.map((col, idx) => (
              <col
                key={col.key}
                style={{
                  width: userResizedCols
                    ? `${colWidths[idx] ?? col.defaultWidth}px`
                    : `${((col.defaultWidth / defaultWidthSum) * 100).toFixed(2)}%`,
                }}
              />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th
                className="nlm-grid-check-col nlm-grid-corner-th"
                title="点击全选单元格"
                onClick={(e) => {
                  if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
                  gridWrapRef.current?.focus({ preventScroll: true });
                  selectAllGridCells();
                }}
              >
                <div className="nlm-row-index-cell">
                  <input
                    type="checkbox"
                    aria-label="全选行"
                    checked={allSavedSelected}
                    onChange={(e) => onToggleSelectAll(e.target.checked)}
                  />
                  <span className="nlm-row-num nlm-mono">#</span>
                </div>
              </th>
              {GRID_COLUMNS.map((col, colIdx) => {
                const colSelected =
                  selectionRect !== null &&
                  colIdx >= selectionRect.minCol &&
                  colIdx <= selectionRect.maxCol &&
                  selectionRect.rowCount >= Math.max(1, rows.length);
                return (
                  <th
                    key={col.key}
                    className={`nlm-grid-col-th ${colSelected ? 'is-col-selected' : ''}`}
                    title="点击选中整列，拖动右边界调整列宽"
                    onClick={(e) => handleColumnHeaderClick(colIdx, e)}
                  >
                    <div className="nlm-th-inner">
                      <span>{col.label}</span>
                      <div
                        className="nlm-col-resizer"
                        onMouseDown={(e) => startResize(colIdx, e)}
                      />
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {displayRows.map((row, idx) => {
              const isSaved = savedRowIdSet.has(row.rowId);
              const isWorking = row.phase === 'working' || row.translationPhase === 'working';
              const isFailed = Boolean(row.error) || row.phase === 'failed';
              const badge = PROVIDER_BADGE[row.provider] ?? '';
              const statusInfo = getRowStatusSummary(row, isSaved);
              const rowSelected =
                selectionRect !== null &&
                idx >= selectionRect.minRow &&
                idx <= selectionRect.maxRow;

              return (
                <tr
                  key={row.rowId}
                  className={`nlm-grid-row ${isWorking ? 'is-working' : ''} ${isFailed ? 'is-failed' : ''} ${!isSaved ? 'is-draft' : ''}`}
                  data-testid={isSaved ? `nlm-row-${idx}` : 'nlm-row-draft'}
                >
                  <td
                    className={`nlm-grid-check-col nlm-row-index-td ${rowSelected ? 'is-row-selected' : ''}`}
                    title="点击选中整行"
                    onClick={(e) => handleRowIndexClick(idx, e)}
                  >
                    {isSaved ? (
                      <div className="nlm-row-index-cell">
                        <input
                          type="checkbox"
                          aria-label={`选择第 ${rowNumberOffset + idx + 1} 行`}
                          checked={selectedIds.has(row.rowId)}
                          onChange={(e) => onToggleSelect(row.rowId, e.target.checked)}
                        />
                        <span className="nlm-row-num nlm-mono">{rowNumberOffset + idx + 1}</span>
                      </div>
                    ) : (
                      <span className="nlm-row-plus" title="新增记录">
                        +
                      </span>
                    )}
                  </td>

                  {GRID_COLUMNS.map((col, colIdx) => {
                    const inRect = isCellInRect(idx, colIdx, selectionRect);
                    const isActive = activeCell?.row === idx && activeCell?.col === colIdx;
                    const isEditing = editingCell?.row === idx && editingCell?.col === colIdx;
                    const editable = isRowCellEditable(idx, col.key);

                    const cellClasses = [
                      'nlm-grid-cell',
                      !editable && col.editable ? 'is-locked' : '',
                      !col.editable ? 'is-readonly-col' : '',
                      inRect ? 'is-selected' : '',
                      isActive ? 'is-active' : '',
                      isEditing ? 'is-editing' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');

                    if (col.key === 'status') {
                      return (
                        <td
                          key={col.key}
                          className={cellClasses}
                          data-cell-coord={`${idx}:${colIdx}`}
                          title={statusInfo.detail}
                          onMouseDown={(e) => handleCellMouseDown(idx, colIdx, e)}
                          onMouseEnter={() => handleCellMouseEnter(idx, colIdx)}
                          onDoubleClick={() => openPreviewForCell(idx, colIdx)}
                          onContextMenu={(e) => handleCellContextMenu(idx, colIdx, e)}
                        >
                          <div className="nlm-status-cell-wrap">
                            <span className={`nlm-status-pill is-${statusInfo.tone}`}>
                              {statusInfo.label}
                            </span>
                            {statusInfo.tone === 'failed' && statusInfo.detail ? (
                              <span className="nlm-status-summary-text">{statusInfo.detail}</span>
                            ) : null}
                          </div>
                        </td>
                      );
                    }

                    const field = col.key as GridEditableField;
                    const displayVal = getCellValue(row, field);
                    const placeholderText = getCellPlaceholder(row, field, isSaved);
                    const canPreview = displayVal.trim().length > 0;

                    return (
                      <td
                        key={col.key}
                        className={cellClasses}
                        data-cell-coord={`${idx}:${colIdx}`}
                        onMouseDown={(e) => handleCellMouseDown(idx, colIdx, e)}
                        onMouseEnter={() => handleCellMouseEnter(idx, colIdx)}
                        onDoubleClick={() => openInlineEdit(idx, colIdx)}
                        onContextMenu={(e) => handleCellContextMenu(idx, colIdx, e)}
                      >
                        {isEditing ? (
                          col.multiline ? (
                            <textarea
                              ref={editTextareaRef}
                              className="nlm-cell-textarea nlm-cell-editing-input"
                              rows={3}
                              value={editingValue}
                              placeholder={placeholderText}
                              onChange={(e) => setEditingValue(e.target.value)}
                              onPaste={(e) => handleCellEditorPaste(idx, colIdx, true, e)}
                              onKeyDown={(e) => handleEditorKeyDown(true, e)}
                              onBlur={handleEditorBlur}
                            />
                          ) : (
                            <input
                              ref={editInputRef}
                              className="nlm-cell-input nlm-mono nlm-cell-editing-input"
                              value={editingValue}
                              placeholder={placeholderText}
                              onChange={(e) => setEditingValue(e.target.value)}
                              onPaste={(e) => handleCellEditorPaste(idx, colIdx, false, e)}
                              onKeyDown={(e) => handleEditorKeyDown(false, e)}
                              onBlur={handleEditorBlur}
                            />
                          )
                        ) : (
                          <div className={`nlm-cell-view ${col.multiline ? 'is-multiline' : ''}`}>
                            <div
                              className={`nlm-cell-text ${field === 'displayId' || field === 'url' ? 'nlm-mono' : ''} ${!displayVal ? 'is-placeholder' : ''}`}
                              title={displayVal || placeholderText || undefined}
                            >
                              {displayVal || placeholderText}
                            </div>
                            <div className="nlm-cell-accessories">
                              {field === 'url' && badge ? (
                                <span className="nlm-provider-tag">{badge}</span>
                              ) : null}
                              {canPreview ? (
                                <button
                                  type="button"
                                  className="nlm-cell-preview-btn"
                                  title="预览完整文本"
                                  aria-label="预览完整文本"
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openPreviewForCell(idx, colIdx);
                                  }}
                                >
                                  <UiIcon kind="expand" />
                                </button>
                              ) : null}
                            </div>
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>

        {rows.length === 0 ? (
          <div className="nlm-grid-empty">
            <svg
              className="nlm-grid-empty-icon"
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M3 10h18" />
              <path d="M9 4v16" />
            </svg>
            <div className="nlm-grid-empty-copy">
              <div className="nlm-grid-empty-title">
                在上方输入行选中单元格并直接输入或 Ctrl+V 粘贴
              </div>
              <div className="nlm-grid-empty-desc">
                支持 Google Drive / Facebook / Instagram / TikTok / YouTube；支持从 Excel 或 Google
                Sheets 复制多列 TSV 自动分列填表。拖拽框选区域，双击编辑，右键打开快捷菜单。
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {contextMenu ? (
        <div
          className="nlm-context-menu"
          data-testid="nlm-grid-context-menu"
          style={{ left: `${contextMenu.left}px`, top: `${contextMenu.top}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="nlm-context-item"
            onClick={() => {
              setContextMenu(null);
              void copySelectionRange();
            }}
          >
            <span>复制选中区域 (TSV)</span>
            <span className="nlm-context-kbd nlm-mono">Ctrl+C</span>
          </button>
          <button
            type="button"
            className="nlm-context-item"
            onClick={() => {
              setContextMenu(null);
              void pasteFromClipboardApi();
            }}
          >
            <span>粘贴</span>
            <span className="nlm-context-kbd nlm-mono">Ctrl+V</span>
          </button>
          <button
            type="button"
            className="nlm-context-item"
            onClick={() => {
              setContextMenu(null);
              void clearSelectionRange();
            }}
          >
            <span>清空选中内容</span>
            <span className="nlm-context-kbd nlm-mono">Del</span>
          </button>
          <div className="nlm-context-sep" />
          <button
            type="button"
            className="nlm-context-item"
            onClick={() => {
              const { rowIdx, colIdx } = contextMenu;
              setContextMenu(null);
              openPreviewForCell(rowIdx, colIdx);
            }}
          >
            <span>预览完整文本</span>
          </button>
          <button
            type="button"
            className="nlm-context-item is-danger"
            disabled={isRunning || selectedSavedRowIdsInRange.length === 0 || !onDeleteRows}
            onClick={() => {
              setContextMenu(null);
              void deleteSelectionRows();
            }}
          >
            <span>
              删除选中行
              {selectedSavedRowIdsInRange.length > 0
                ? ` (${selectedSavedRowIdsInRange.length})`
                : ''}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
};
