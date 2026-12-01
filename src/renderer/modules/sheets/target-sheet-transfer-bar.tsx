import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoogleSheetsOverview, LibrarySyncSummary } from '../../../shared/google-sheets.js';
import { api } from '../../api.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { Btn, errMsg, NoticeBanner } from '../shared/module-ui.js';
import { SheetConnectModal } from './sheet-connect-modal.js';

export function TargetSheetTransferBar(p: {
  kind: 'group_library' | 'page_library';
  disabled?: boolean | undefined;
  onSyncComplete: () => Promise<unknown>;
}) {
  const { kind, disabled = false, onSyncComplete } = p;
  const label = kind === 'group_library' ? '小组表' : '专页表';

  const [overview, setOverview] = useState<GoogleSheetsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<'import_overwrite' | 'export_overwrite' | null>(
    null,
  );
  const [resultBanner, setResultBanner] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const next = await api.googleSheetsOverview();
      if (mountedRef.current) setOverview(next);
    } catch (err) {
      if (mountedRef.current) setLoadError(errMsg(err, '读取 Google 表格连接状态失败'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const isAuthorized = Boolean(overview?.auth.authorized);
  const link = overview?.links.find((l) => l.kind === kind) ?? null;
  const sameDocSuggestionUrl = link?.spreadsheetUrl || overview?.links[0]?.spreadsheetUrl;
  const actionDisabled = disabled || Boolean(busyAction) || !isAuthorized;

  const runTransfer = async (
    actionLabel: string,
    work: () => Promise<LibrarySyncSummary>,
    refreshLocal: boolean,
  ) => {
    if (busyAction || disabled || !isAuthorized) return;
    setBusyAction(actionLabel);
    setResultBanner(null);
    try {
      const res = await work();
      if (refreshLocal) await onSyncComplete();
      if (mountedRef.current) setResultBanner({ tone: 'ok', text: res.summary });
    } catch (err) {
      if (mountedRef.current)
        setResultBanner({ tone: 'err', text: errMsg(err, `${actionLabel}失败`) });
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  return (
    <div
      className="target-sheet-transfer-bar flex flex-col gap-2 border-b border-[var(--line)] bg-slate-50/90 px-3 py-2 text-xs"
      aria-label={`${label}云表同步`}
    >
      {loading && !overview ? (
        <div className="flex items-center justify-between gap-2 text-[var(--text-3)]">
          <span>正在读取{label}连接状态…</span>
        </div>
      ) : loadError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-rose-700">
          <span>{loadError}</span>
          <Btn onClick={() => void loadOverview()}>重试</Btn>
        </div>
      ) : !isAuthorized ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-amber-900">
          <span>
            {overview?.auth.lastError
              ? `Google 表格授权已失效：${overview.auth.lastError}`
              : '尚未完成 Google 表格授权，请先前往右上角「菜单 → 授权与图床设置」完成授权。'}
          </span>
          <Btn onClick={() => void loadOverview()}>刷新状态</Btn>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {link ? (
              <>
                <span className="font-medium text-[var(--text-2)]">
                  已连接{label}：
                  <strong className="font-semibold text-[var(--text)]">
                    {link.spreadsheetTitle
                      ? `${link.spreadsheetTitle} / ${link.sheetName}`
                      : link.title}
                  </strong>
                </span>
                {link.spreadsheetUrl && (
                  <a
                    className="inline-flex h-5 w-5 items-center justify-center rounded border border-[var(--line)] bg-white text-[11px] text-[var(--text-2)] no-underline hover:bg-slate-100"
                    href={link.spreadsheetUrl}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`在浏览器中打开${label}`}
                    title={`在浏览器中打开：${link.spreadsheetTitle || link.title} / ${link.sheetName}`}
                  >
                    ↗
                  </a>
                )}
              </>
            ) : (
              <span className="text-[var(--text-3)]">尚未连接{label}</span>
            )}
            <Btn
              v={link ? 'default' : 'primary'}
              disabled={disabled || Boolean(busyAction)}
              onClick={() => setConnectOpen(true)}
            >
              {link ? '更换表格' : '连接表格'}
            </Btn>
          </div>

          {link && (
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="flex items-center gap-1 rounded-lg border border-[var(--line)] bg-white px-2 py-1"
                role="group"
                aria-label="从表格导入"
              >
                <span className="pr-1 text-[11px] font-semibold text-[var(--text-3)]">
                  从表格导入
                </span>
                <Btn
                  disabled={actionDisabled}
                  title="新增表格中的新条目并按「类别」同步分组，保留软件中多余条目"
                  onClick={() =>
                    void runTransfer(
                      '追加导入',
                      () => api.googleSheetsImportLibrary(link.id, 'incremental'),
                      true,
                    )
                  }
                >
                  {busyAction === '追加导入' ? '导入中…' : '追加导入'}
                </Btn>
                <Btn
                  disabled={actionDisabled}
                  title="以表格为准对齐本地库，会删除软件中多余的不在表格里的条目"
                  onClick={() => setConfirmMode('import_overwrite')}
                >
                  {busyAction === '覆盖导入' ? '导入中…' : '覆盖导入'}
                </Btn>
              </div>

              <div
                className="flex items-center gap-1 rounded-lg border border-[var(--line)] bg-white px-2 py-1"
                role="group"
                aria-label="导出到表格"
              >
                <span className="pr-1 text-[11px] font-semibold text-[var(--text-3)]">
                  导出到表格
                </span>
                <Btn
                  disabled={actionDisabled}
                  title="仅更新与追加本机条目到表格，保留表格中已有的额外行"
                  onClick={() =>
                    void runTransfer(
                      '追加导出',
                      () => api.googleSheetsSyncLibrary(link.id, 'append'),
                      false,
                    )
                  }
                >
                  {busyAction === '追加导出' ? '导出中…' : '追加导出'}
                </Btn>
                <Btn
                  disabled={actionDisabled}
                  title="以本机库为准同步到表格，会删除表格中多余的条目"
                  onClick={() => setConfirmMode('export_overwrite')}
                >
                  {busyAction === '覆盖导出' ? '导出中…' : '覆盖导出'}
                </Btn>
              </div>
            </div>
          )}
        </div>
      )}

      {resultBanner && <NoticeBanner tone={resultBanner.tone}>{resultBanner.text}</NoticeBanner>}

      {connectOpen && (
        <SheetConnectModal
          kind={kind}
          sameDocSuggestionUrl={sameDocSuggestionUrl}
          existingLinks={overview?.links ?? []}
          onClose={() => setConnectOpen(false)}
          onConnected={() => {
            setConnectOpen(false);
            setResultBanner(null);
            void loadOverview();
          }}
        />
      )}

      {confirmMode && link && (
        <ConfirmDialog
          title={
            confirmMode === 'import_overwrite' ? `确认覆盖导入${label}` : `确认覆盖导出到${label}`
          }
          description={
            confirmMode === 'import_overwrite'
              ? `确定要执行「覆盖导入」吗？软件内存在但云端${label}里没有的多余条目将被从本机库删除（已有本地头像不会被清空）。`
              : `确定要执行「覆盖导出」吗？云端${label}中存在但本机库里没有的多余行将被从 Google 表格删除。`
          }
          confirmText={confirmMode === 'import_overwrite' ? '确认覆盖导入' : '确认覆盖导出'}
          danger
          onClose={() => setConfirmMode(null)}
          onConfirm={async () => {
            const mode = confirmMode;
            setConfirmMode(null);
            if (mode === 'import_overwrite') {
              await runTransfer(
                '覆盖导入',
                () => api.googleSheetsImportLibrary(link.id, 'overwrite'),
                true,
              );
            } else {
              await runTransfer(
                '覆盖导出',
                () => api.googleSheetsSyncLibrary(link.id, 'overwrite'),
                false,
              );
            }
          }}
        />
      )}
    </div>
  );
}
