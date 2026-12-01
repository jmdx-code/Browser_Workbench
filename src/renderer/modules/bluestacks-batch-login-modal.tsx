import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import {
  bluestacksDisplayTitle,
  isBluestacksPortraitResolution,
  isValidTotpSecret,
  maskLoginAccountLabel,
  normalizeTotpSecret,
  parseBatchLoginText,
  parseGridPasteText,
  type BluestacksBatchLoginItemProgress,
  type BluestacksBatchLoginItemStatus,
  type BluestacksInstance,
  type BluestacksLoginAccountEditable,
  type BluestacksLoginAccountStatus,
  type BluestacksLoginAccountSummary,
  type BluestacksLoginExistingPolicy,
  type BluestacksState,
  type GridPasteColumn,
  type GridPasteRowPatch,
} from '../../shared/bluestacks.js';
import { api } from '../api.js';
import { toggleSet } from '../selection.js';
import {
  UI_CHECKBOX,
  UI_INPUT_SM,
  UI_MUTED,
  UI_ROW_BT,
  UI_SELECT_SM,
  UI_TEXTAREA,
} from '../ui/primitives.js';
import {
  BATCH_RESULT_PILL_CLS,
  BatchStatusPill,
  type BatchTone,
} from './bluestacks-batch-result-list.js';
import {
  Btn,
  Chk,
  CtrlNum,
  FilterChip,
  NativeModalShell,
  ProgressBar,
  useBusyTask,
} from './shared/module-ui.js';

type PasteTargetMode = 'missing-or-failed' | 'selected' | 'all';
type RowFilter =
  'all' | 'unconfigured' | 'ready' | 'logged-in' | 'failed' | 'verification' | 'selected';
type AnyLoginStatus = BluestacksBatchLoginItemStatus | BluestacksLoginAccountStatus;
interface DraftCred {
  account: string;
  password: string;
  totpSecret: string;
}

function getEditableRowsRef(el: HTMLElement | null) {
  return el?.closest('table');
}

const STATUS_META: Record<AnyLoginStatus, [string, BatchTone]> = {
  idle: ['待登录', 'slate'],
  queued: ['排队中', 'slate'],
  running: ['执行中', 'blue'],
  succeeded: ['已登录', 'green'],
  skipped: ['已跳过', 'muted'],
  verification: ['需验证', 'amber'],
  restricted: ['受限/封禁', 'red'],
  failed: ['失败', 'red'],
  stopped: ['已停止', 'muted'],
};

function resolveEffectiveRowStatus(input: {
  inst: BluestacksInstance;
  liveItem?: BluestacksBatchLoginItemProgress;
  saved?: BluestacksLoginAccountEditable;
  summary?: BluestacksLoginAccountSummary;
  draft: DraftCred;
  isBusyOp: boolean;
  isLoggingIn: boolean;
  isInstalling: boolean;
  isLaunching: boolean;
  isClosing: boolean;
}): {
  statusKey: AnyLoginStatus;
  label: string;
  tone: BatchTone;
  detailText: string;
  errorText: string | null;
} {
  const {
    inst,
    liveItem,
    saved,
    summary,
    draft,
    isLoggingIn,
    isInstalling,
    isLaunching,
    isClosing,
  } = input;
  if (isClosing) {
    return {
      statusKey: 'running',
      label: '关窗中',
      tone: 'blue',
      detailText: '正在关闭窗口释放内存…',
      errorText: null,
    };
  }
  if (liveItem && (liveItem.status === 'running' || liveItem.status === 'queued')) {
    const [label, tone] = STATUS_META[liveItem.status];
    return {
      statusKey: liveItem.status,
      label,
      tone,
      detailText: liveItem.stepText,
      errorText: null,
    };
  }
  if (isInstalling || isLaunching || isLoggingIn) {
    const msg = isInstalling
      ? '正在安装 FB Lite…'
      : isLaunching
        ? '正在启动蓝蝶窗口…'
        : '正在自动登录…';
    return {
      statusKey: 'running',
      label: '执行中',
      tone: 'blue',
      detailText: msg,
      errorText: null,
    };
  }
  const liveSuperseded = Boolean(
    liveItem &&
    liveItem.status !== 'running' &&
    liveItem.status !== 'queued' &&
    ((summary &&
      (summary.lastLoginStatus === 'idle' ||
        (summary.updatedAt ?? 0) > (liveItem.finishedAt ?? 0) + 500)) ||
      (!summary && !draft.account.trim() && !draft.password)),
  );
  if (liveItem && !liveSuperseded) {
    const [label, tone] = STATUS_META[liveItem.status];
    const acctNote =
      liveItem.status === 'succeeded' && (liveItem.accountName || inst.accountName)
        ? `${liveItem.accountName || inst.accountName}${liveItem.numericAccountId || inst.numericAccountId ? ` · ID ${liveItem.numericAccountId || inst.numericAccountId}` : ''}`
        : '';
    return {
      statusKey: liveItem.status,
      label,
      tone,
      detailText: acctNote || liveItem.stepText,
      errorText: liveItem.error ?? null,
    };
  }
  const savedStatus = summary?.lastLoginStatus ?? saved?.lastLoginStatus;
  const savedError = summary?.lastLoginError ?? saved?.lastLoginError ?? null;
  const staleAbnormalOverridden = Boolean(
    (savedStatus === 'verification' || savedStatus === 'restricted') &&
    inst.accountState === 'logged-in' &&
    Boolean(inst.accountName),
  );
  if (savedStatus && savedStatus !== 'idle' && !staleAbnormalOverridden) {
    const [label, tone] = STATUS_META[savedStatus];
    const fbLabel =
      savedStatus === 'succeeded' && inst.accountName
        ? `${inst.accountName}${inst.numericAccountId ? ` · ID ${inst.numericAccountId}` : ''}`
        : '';
    return {
      statusKey: savedStatus,
      label,
      tone,
      detailText:
        fbLabel ||
        savedError ||
        (savedStatus === 'verification'
          ? '需安全验证 (Checkpoint)'
          : savedStatus === 'restricted'
            ? '账号受限/停用'
            : inst.lastStatus || ''),
      errorText: savedError,
    };
  }
  if (inst.accountState === 'logged-in') {
    return {
      statusKey: 'succeeded',
      label: '已登录',
      tone: 'green',
      detailText: inst.accountName
        ? `${inst.accountName}${inst.numericAccountId ? ` · ID ${inst.numericAccountId}` : ''}`
        : '已在蓝蝶登录',
      errorText: null,
    };
  }
  if (inst.accountState === 'verification') {
    return {
      statusKey: 'verification',
      label: '需验证',
      tone: 'amber',
      detailText: inst.lastStatus || '需安全验证 (Checkpoint)',
      errorText: inst.lastStatus,
    };
  }
  if (inst.accountState === 'restricted') {
    return {
      statusKey: 'restricted',
      label: '受限/封禁',
      tone: 'red',
      detailText: inst.lastStatus || '账号已受限/停用',
      errorText: inst.lastStatus,
    };
  }
  const hasCred = Boolean(draft.account.trim() && draft.password);
  return {
    statusKey: 'idle',
    label: hasCred ? '待登录' : inst.fbLiteInstalled === false ? '缺 APK' : '未配置',
    tone: hasCred ? 'slate' : inst.fbLiteInstalled === false ? 'orange' : 'muted',
    detailText: inst.lastStatus || (inst.online ? '在线就绪' : '离线'),
    errorText: null,
  };
}

export function BluestacksBatchLoginModal({
  state,
  selected,
  onSelect,
  onChange,
  onOpenConfig,
  onClose,
}: {
  state: BluestacksState;
  selected: ReadonlySet<string>;
  onSelect: (next: Set<string>) => void;
  onChange: (next: BluestacksState) => void;
  onOpenConfig?: () => void;
  onClose: () => void;
}) {
  const batchLogin = state.batchLogin ?? null;
  const [filter, setFilter] = useState<RowFilter>('all');
  const [search, setSearch] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteTargetMode, setPasteTargetMode] = useState<PasteTargetMode>('missing-or-failed');
  const [showPasswords, setShowPasswords] = useState(true);
  const [justPastedIds, setJustPastedIds] = useState<Set<string>>(() => new Set());
  const [rawText, setRawText] = useState('');
  const [drafts, setDrafts] = useState<Record<string, DraftCred>>({});
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(() => new Set());
  const [savedById, setSavedById] = useState<Record<string, BluestacksLoginAccountEditable>>({});
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [opts, setOpts] = useState(() => ({
    maxConcurrency: Math.max(1, Math.min(3, state.bumperSettings.maxConcurrentProfiles || 2)),
    ifAlreadyLoggedIn: 'skip' as BluestacksLoginExistingPolicy,
    autoLaunch: true,
    autoInstallApk: true,
    saveLoginInfo: true,
    closeOnFinish: true,
    keepOpenOnVerification: false,
  }));
  const { busy, error, notice, setError, setNotice, run } = useBusyTask();
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    const fetchAccounts =
      typeof api.bluestacksLoginAccounts === 'function'
        ? api.bluestacksLoginAccounts(ctrl.signal)
        : Promise.resolve({ items: [] as BluestacksLoginAccountEditable[] });
    void fetchAccounts
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const nextSaved: Record<string, BluestacksLoginAccountEditable> = {};
        const nextDrafts: Record<string, DraftCred> = {};
        for (const item of res.items ?? []) {
          nextSaved[item.instanceId] = item;
          nextDrafts[item.instanceId] = {
            account: item.account,
            password: item.password,
            totpSecret: item.totpSecret,
          };
        }
        setSavedById(nextSaved);
        setDrafts((prev) => ({ ...nextDrafts, ...prev }));
        setLoadedOnce(true);
        if ((res.items?.length ?? 0) === 0 && !batchLogin?.running) {
          setPasteOpen(true);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setLoadedOnce(true);
      });
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    if (justPastedIds.size === 0) return;
    const t = setTimeout(() => setJustPastedIds(new Set()), 2600);
    return () => clearTimeout(t);
  }, [justPastedIds]);

  const portraitInstances = useMemo(
    () => state.instances.filter((i) => isBluestacksPortraitResolution(i.fbWidth, i.fbHeight)),
    [state.instances],
  );
  const landscapeCount = state.instances.length - portraitInstances.length;
  const liveById = useMemo(
    () => new Map((batchLogin?.items ?? []).map((it) => [it.instanceId, it])),
    [batchLogin?.items],
  );
  const launchingSet = useMemo(() => new Set(state.launchingIds ?? []), [state.launchingIds]);
  const closingSet = useMemo(() => new Set(state.closingIds ?? []), [state.closingIds]);
  const installingSet = useMemo(() => new Set(state.installingIds ?? []), [state.installingIds]);
  const loggingSet = useMemo(() => new Set(state.loggingInIds ?? []), [state.loggingInIds]);

  const enrichedRows = useMemo(() => {
    return portraitInstances.map((inst) => {
      const saved = savedById[inst.id];
      const summary = state.loginAccounts?.[inst.id];
      const draft = drafts[inst.id] ?? {
        account: saved?.account ?? '',
        password: saved?.password ?? '',
        totpSecret: saved?.totpSecret ?? '',
      };
      const status = resolveEffectiveRowStatus({
        inst,
        liveItem: liveById.get(inst.id),
        saved,
        summary,
        draft,
        isBusyOp: false,
        isLoggingIn: loggingSet.has(inst.id),
        isInstalling: installingSet.has(inst.id),
        isLaunching: launchingSet.has(inst.id),
        isClosing: closingSet.has(inst.id),
      });
      const hasValidCred =
        Boolean(draft.account.trim() && draft.password) &&
        (!draft.totpSecret.trim() || isValidTotpSecret(draft.totpSecret));
      return { inst, saved, summary, draft, status, hasValidCred };
    });
  }, [
    portraitInstances,
    savedById,
    state.loginAccounts,
    drafts,
    liveById,
    loggingSet,
    installingSet,
    launchingSet,
    closingSet,
  ]);

  const filterCounts = useMemo(() => {
    const c = {
      all: enrichedRows.length,
      unconfigured: 0,
      ready: 0,
      'logged-in': 0,
      failed: 0,
      verification: 0,
      selected: 0,
    };
    for (const r of enrichedRows) {
      if (selected.has(r.inst.id)) c.selected++;
      if (!r.draft.account.trim() && !r.draft.password) c.unconfigured++;
      if (r.hasValidCred && r.status.statusKey === 'idle') c.ready++;
      if (r.status.statusKey === 'succeeded') c['logged-in']++;
      if (['failed', 'restricted', 'stopped'].includes(r.status.statusKey)) c.failed++;
      if (r.status.statusKey === 'verification') c.verification++;
    }
    return c;
  }, [enrichedRows, selected]);

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (filter === 'unconfigured' && (r.draft.account.trim() || r.draft.password)) return false;
      if (filter === 'ready' && !(r.hasValidCred && r.status.statusKey === 'idle')) return false;
      if (filter === 'logged-in' && r.status.statusKey !== 'succeeded') return false;
      if (filter === 'failed' && !['failed', 'restricted', 'stopped'].includes(r.status.statusKey))
        return false;
      if (filter === 'verification' && r.status.statusKey !== 'verification') return false;
      if (filter === 'selected' && !selected.has(r.inst.id)) return false;
      if (!q) return true;
      return (
        bluestacksDisplayTitle(r.inst).toLowerCase().includes(q) ||
        r.inst.instanceKey.toLowerCase().includes(q) ||
        String(r.inst.adbPort).includes(q) ||
        r.draft.account.toLowerCase().includes(q) ||
        r.inst.accountName.toLowerCase().includes(q)
      );
    });
  }, [enrichedRows, filter, search, selected]);

  const parsedPaste = useMemo(() => parseBatchLoginText(rawText), [rawText]);
  const hasApk = Boolean(
    state.config.apkReady ??
    (state.config.effectiveApkPath ||
      state.config.apkPath?.trim() ||
      state.config.detectedApkPath?.trim()),
  );
  const missingApkSelected = useMemo(
    () =>
      enrichedRows.some(
        (r) =>
          selected.has(r.inst.id) &&
          (r.inst.fbLiteInstalled === false || r.inst.accountState === 'missing-app'),
      ),
    [enrichedRows, selected],
  );
  const readySelectedRows = useMemo(
    () => enrichedRows.filter((r) => selected.has(r.inst.id) && r.hasValidCred),
    [enrichedRows, selected],
  );
  const retryFailedRows = useMemo(
    () =>
      enrichedRows.filter(
        (r) => r.hasValidCred && ['failed', 'restricted', 'stopped'].includes(r.status.statusKey),
      ),
    [enrichedRows],
  );
  const verificationOfflineIds = useMemo(
    () =>
      enrichedRows
        .filter((r) => r.status.statusKey === 'verification' && !r.inst.online)
        .map((r) => r.inst.id),
    [enrichedRows],
  );
  const onlinePortraitIds = useMemo(
    () => enrichedRows.filter((r) => r.inst.online).map((r) => r.inst.id),
    [enrichedRows],
  );

  function updateDraft(id: string, patch: Partial<DraftCred>) {
    setDrafts((prev) => {
      const cur = prev[id] ?? {
        account: savedById[id]?.account ?? '',
        password: savedById[id]?.password ?? '',
        totpSecret: savedById[id]?.totpSecret ?? '',
      };
      return { ...prev, [id]: { ...cur, ...patch } };
    });
    setDirtyIds((prev) => new Set(prev).add(id));
    setError('');
  }

  async function persistDirtyRows(targetIds?: readonly string[]): Promise<boolean> {
    const ids = targetIds ? [...new Set(targetIds)] : [...dirtyIds];
    if (!ids.length || typeof api.saveBluestacksLoginAccounts !== 'function') return true;
    const payload: Array<{
      instanceId: string;
      account: string;
      password: string;
      totpSecret?: string;
    }> = [];
    for (const id of ids) {
      const d = drafts[id];
      if (!d) continue;
      const totp = d.totpSecret.trim();
      if (totp && !isValidTotpSecret(totp)) {
        setError('存在格式无效的 2FA 密钥（需至少 8 位 Base32 字符 A-Z / 2-7）');
        return false;
      }
      payload.push({
        instanceId: id,
        account: d.account.trim(),
        password: d.password,
        ...(totp ? { totpSecret: normalizeTotpSecret(totp) } : {}),
      });
    }
    if (!payload.length) return true;
    const res = await api.saveBluestacksLoginAccounts(payload);
    const nextSaved = { ...savedById };
    for (const row of res.items) nextSaved[row.instanceId] = row;
    for (const p of payload) {
      if (!p.account && !p.password && !p.totpSecret) delete nextSaved[p.instanceId];
    }
    setSavedById(nextSaved);
    setDirtyIds((prev) => {
      const next = new Set(prev);
      for (const p of payload) next.delete(p.instanceId);
      return next;
    });
    onChange(res.state);
    return true;
  }

  function handleImportFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (!text.trim()) return;
      setRawText(text);
      setNotice(`已读取文件「${file.name}」，点击下方填充按钮写入表格`);
      setError('');
    };
    reader.readAsText(file, 'utf-8');
  }

  function resolvePasteTargets(mode: PasteTargetMode) {
    return enrichedRows.filter((r) =>
      mode === 'selected'
        ? selected.has(r.inst.id)
        : mode === 'all'
          ? true
          : !r.hasValidCred || ['failed', 'restricted', 'stopped'].includes(r.status.statusKey),
    );
  }
  const pastePreviewTargets = useMemo(
    () => resolvePasteTargets(pasteTargetMode),
    [enrichedRows, selected, pasteTargetMode],
  );
  const readyPendingIds = useMemo(
    () =>
      enrichedRows
        .filter((r) => r.hasValidCred && r.status.statusKey !== 'succeeded')
        .map((r) => r.inst.id),
    [enrichedRows],
  );

  function applyMatrixPatches(
    patches: readonly GridPasteRowPatch[],
    targetRows: typeof enrichedRows,
    sourceLabel: string,
    extraWarn = '',
  ) {
    if (!patches.length || !targetRows.length) return;
    const count = Math.min(targetRows.length, patches.length);
    const itemsToSave: Array<{
      instanceId: string;
      account: string;
      password: string;
      totpSecret?: string;
    }> = [];
    const nextDrafts = { ...drafts };
    const touchedIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const row = targetRows[i];
      const patch = patches[i];
      if (!row || !patch) continue;
      const prevDraft = nextDrafts[row.inst.id] ?? {
        account: row.saved?.account ?? '',
        password: row.saved?.password ?? '',
        totpSecret: row.saved?.totpSecret ?? '',
      };
      const merged: DraftCred = {
        account: patch.account !== undefined ? patch.account.trim() : prevDraft.account.trim(),
        password: patch.password !== undefined ? patch.password : prevDraft.password,
        totpSecret:
          patch.totpSecret !== undefined
            ? patch.totpSecret.trim()
              ? normalizeTotpSecret(patch.totpSecret)
              : ''
            : prevDraft.totpSecret.trim()
              ? normalizeTotpSecret(prevDraft.totpSecret)
              : '',
      };
      nextDrafts[row.inst.id] = merged;
      touchedIds.push(row.inst.id);
      if (merged.account || merged.password || merged.totpSecret) {
        itemsToSave.push({
          instanceId: row.inst.id,
          account: merged.account,
          password: merged.password,
          ...(merged.totpSecret ? { totpSecret: merged.totpSecret } : {}),
        });
      }
    }
    setDrafts(nextDrafts);
    setJustPastedIds(new Set(touchedIds));
    onSelect(new Set([...selected, ...touchedIds]));
    setDirtyIds((prev) => {
      const n = new Set(prev);
      for (const id of touchedIds) n.delete(id);
      return n;
    });
    const overflowNote =
      patches.length > count
        ? `（表格仅余 ${count} 台可填，其余 ${patches.length - count} 条未填入）`
        : '';
    const warnSuffix = [overflowNote, extraWarn].filter(Boolean).join(' · ');
    if (itemsToSave.length > 0 && typeof api.saveBluestacksLoginAccounts === 'function') {
      void run(async () => {
        const res = await api.saveBluestacksLoginAccounts(itemsToSave);
        const nextSaved = { ...savedById };
        for (const item of res.items) nextSaved[item.instanceId] = item;
        setSavedById(nextSaved);
        onChange(res.state);
        setNotice(
          `${sourceLabel}已填入并加密存盘 ${count} 台${warnSuffix ? ` · ${warnSuffix}` : ''}`,
        );
      }, '保存批量粘贴账号失败');
    } else {
      setNotice(`${sourceLabel}已填入 ${count} 台${warnSuffix ? ` · ${warnSuffix}` : ''}`);
    }
  }

  function applyParsedToTargets(targetMode: PasteTargetMode) {
    if (parsedPaste.errors.length > 0)
      return setError(`清单存在 ${parsedPaste.errors.length} 处格式错误，请先修正`);
    if (!parsedPaste.entries.length) return setError('请先粘贴至少 1 条有效账号密码');
    const targets = resolvePasteTargets(targetMode);
    if (!targets.length) {
      return setError(
        targetMode === 'selected'
          ? '当前没有已勾选的竖屏蓝蝶窗口'
          : targetMode === 'all'
            ? '当前没有可填充的竖屏蓝蝶窗口'
            : '没有未配置或失败状态的竖屏蓝蝶窗口',
      );
    }
    setRawText('');
    applyMatrixPatches(
      parsedPaste.entries.map((cred) => ({
        account: cred.account,
        password: cred.password,
        totpSecret: cred.totpSecret,
      })),
      targets,
      '批量导入',
    );
  }

  async function handleClipboardOneClick() {
    setError('');
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text || !text.trim()) {
        setPasteOpen(true);
        return setNotice('剪贴板为空，请直接在下方粘贴清单或到表格单元格 Ctrl+V');
      }
      const parsed = parseBatchLoginText(text);
      if (parsed.entries.length === 0 || parsed.errors.length > 0) {
        setRawText(text);
        setPasteOpen(true);
        if (parsed.errors.length > 0) {
          setError(`剪贴板存在 ${parsed.errors.length} 处格式错误，请在下方确认调整后填入`);
        } else {
          setNotice('已读取剪贴板内容到批量粘贴框，请确认格式');
        }
        return;
      }
      const targets = resolvePasteTargets(pasteTargetMode);
      if (!targets.length) {
        setRawText(text);
        setPasteOpen(true);
        return setError('当前目标范围没有可填充的蓝蝶行，请切换填充范围或勾选目标行');
      }
      applyMatrixPatches(
        parsed.entries.map((c) => ({
          account: c.account,
          password: c.password,
          totpSecret: c.totpSecret,
        })),
        targets,
        '一键剪贴板',
      );
    } catch {
      setPasteOpen(true);
      setNotice('当前环境不支持直接读取系统剪贴板，请直接选中表格「账号」格按 Ctrl+V 或在此粘贴');
    }
  }

  function handleCellPaste(
    e: ClipboardEvent<HTMLInputElement>,
    rowIndex: number,
    col: GridPasteColumn,
  ) {
    const pasted = e.clipboardData?.getData('text') ?? '';
    if (!pasted) return;
    const result = parseGridPasteText(pasted, col);
    if (result.kind === 'passthrough') return;
    e.preventDefault();
    setError('');
    if (result.errors.length > 0 && result.rows.length === 0) {
      return setError(
        `第 ${result.errors[0]?.lineNumber ?? 1} 行粘贴格式异常：${result.errors[0]?.reason ?? ''}`,
      );
    }
    const availableTargets = visibleRows
      .slice(rowIndex)
      .filter(
        (r) =>
          !(
            busy ||
            Boolean(batchLogin?.running) ||
            loggingSet.has(r.inst.id) ||
            launchingSet.has(r.inst.id) ||
            closingSet.has(r.inst.id) ||
            installingSet.has(r.inst.id)
          ),
      );
    if (!availableTargets.length) return;
    const warn = result.errors.length > 0 ? `${result.errors.length} 行 2FA 格式无效已忽略` : '';
    applyMatrixPatches(result.rows, availableTargets, '单元格批量粘贴', warn);
  }

  function handleCellKeyDown(
    e: KeyboardEvent<HTMLInputElement>,
    rowIndex: number,
    col: GridPasteColumn,
  ) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    const delta = e.key === 'ArrowUp' ? -1 : 1;
    const nextRow = rowIndex + delta;
    if (nextRow < 0 || nextRow >= visibleRows.length) return;
    const table = getEditableRowsRef(e.currentTarget);
    const nextInput = table?.querySelector<HTMLInputElement>(
      `input[data-grid-row="${nextRow}"][data-grid-col="${col}"]`,
    );
    if (nextInput && !nextInput.disabled) {
      e.preventDefault();
      nextInput.focus();
      nextInput.select();
    }
  }

  function startBatchWithRows(rows: typeof enrichedRows, forceRelogin: boolean, emptyErr: string) {
    if (busy || batchLogin?.running) return;
    if (!rows.length) return setError(emptyErr);
    const invalidTotp = rows.find(
      (r) => r.draft.totpSecret.trim() && !isValidTotpSecret(r.draft.totpSecret),
    );
    if (invalidTotp) {
      return setError(
        `${bluestacksDisplayTitle(invalidTotp.inst)} 的 2FA 密钥格式无效（需至少 8 位 Base32）`,
      );
    }
    void run(async () => {
      if (!(await persistDirtyRows())) return;
      const next = await api.bluestacksAction('batch-login/start', {
        items: rows.map((r) => ({
          instanceId: r.inst.id,
          account: r.draft.account.trim(),
          password: r.draft.password,
          ...(r.draft.totpSecret.trim()
            ? { totpSecret: normalizeTotpSecret(r.draft.totpSecret) }
            : {}),
          forceClearAndRelogin: forceRelogin,
        })),
        ...opts,
      });
      onChange(next);
    }, '启动批量自动登录失败');
  }

  const handleStop = () =>
    void run(
      async () => onChange(await api.bluestacksAction('batch-login/stop', {})),
      '停止批量登录失败',
    );

  const visibleSelectedAll =
    visibleRows.length > 0 && visibleRows.every((r) => selected.has(r.inst.id));

  return (
    <NativeModalShell
      title="蓝蝶账号与自动登录表格（支持 2FA）"
      subtitle="账密与 2FA 密钥采用 Windows 本机 DPAPI 加密存盘并可随时编辑替换；批量重跑与单行重登支持一键清理旧会话与失败自动关窗。"
      width="min(1160px, 95vw)"
      error={error}
      notice={notice}
      onClose={onClose}
      footer={
        <>
          <div className="flex flex-wrap items-center gap-2">
            {dirtyIds.size > 0 && (
              <Btn
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (await persistDirtyRows()) setNotice('已加密保存表格修改');
                  }, '保存表格修改失败')
                }
              >
                保存修改 ({dirtyIds.size})
              </Btn>
            )}
            {retryFailedRows.length > 0 && !batchLogin?.running && (
              <Btn
                disabled={busy}
                onClick={() => {
                  onSelect(new Set(retryFailedRows.map((r) => r.inst.id)));
                  startBatchWithRows(retryFailedRows, true, '没有可重登的失败账号');
                }}
              >
                重登失败项 ({retryFailedRows.length})
              </Btn>
            )}
            {verificationOfflineIds.length > 0 && !batchLogin?.running && (
              <Btn
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    onChange(
                      await api.bluestacksAction('instances/launch', {
                        instanceIds: verificationOfflineIds,
                      }),
                    );
                    setNotice(`正在拉起 ${verificationOfflineIds.length} 台待安全验证蓝蝶窗口`);
                  }, '拉起待验证窗口失败')
                }
              >
                启动待验证窗口 ({verificationOfflineIds.length})
              </Btn>
            )}
            {onlinePortraitIds.length > 0 && !batchLogin?.running && (
              <Btn
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    onChange(
                      await api.bluestacksAction('instances/close', {
                        instanceIds: onlinePortraitIds,
                      }),
                    );
                    setNotice(`已关闭 ${onlinePortraitIds.length} 台在线蓝蝶窗口`);
                  }, '关闭在线窗口失败')
                }
              >
                关闭在线窗口 ({onlinePortraitIds.length})
              </Btn>
            )}
          </div>
          <div className="flex gap-2">
            {batchLogin?.running ? (
              <>
                <Btn sm={false} onClick={onClose}>
                  后台运行
                </Btn>
                <Btn v="danger" sm={false} disabled={busy} onClick={handleStop}>
                  {busy ? '正在停止…' : '中止执行'}
                </Btn>
              </>
            ) : (
              <>
                <Btn sm={false} onClick={onClose}>
                  关闭
                </Btn>
                <Btn
                  v="primary"
                  sm={false}
                  disabled={busy || !readySelectedRows.length}
                  onClick={() =>
                    startBatchWithRows(
                      readySelectedRows,
                      opts.ifAlreadyLoggedIn === 'clear-and-relogin',
                      '请先在表格中勾选至少 1 台且已填写有效账密的竖屏蓝蝶',
                    )
                  }
                >
                  {busy ? '正在启动…' : `开始批量登录 (${readySelectedRows.length} 台)`}
                </Btn>
              </>
            )}
          </div>
        </>
      }
    >
      {batchLogin && (batchLogin.running || batchLogin.total > 0) && (
        <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px] text-slate-900">{batchLogin.statusText}</strong>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(
                [
                  ['总计', batchLogin.total, undefined],
                  ['成功', batchLogin.succeeded, 'text-emerald-700'],
                  ['跳过', batchLogin.skipped, undefined],
                  ['需验证', batchLogin.verification, 'text-amber-700'],
                  ['受限', batchLogin.restricted, 'text-rose-700'],
                  ['失败', batchLogin.failed, 'text-rose-700'],
                  ...(batchLogin.stopped > 0
                    ? ([['已停', batchLogin.stopped, undefined]] as const)
                    : []),
                ] as const
              ).map(([label, val, cls]) => (
                <span key={label} className={`${BATCH_RESULT_PILL_CLS} ${cls ?? ''}`}>
                  {label} {val}
                </span>
              ))}
              {batchLogin.running && (
                <Btn v="danger" disabled={busy} onClick={handleStop}>
                  中止执行
                </Btn>
              )}
            </div>
          </div>
          <div className="mt-2">
            <ProgressBar
              pct={
                batchLogin.total > 0
                  ? Math.round((batchLogin.completed / batchLogin.total) * 100)
                  : 0
              }
              active={batchLogin.running}
            />
          </div>
        </div>
      )}

      {(state.config.apkPathInvalid || (opts.autoInstallApk && !hasApk && missingApkSelected)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <span>
            {state.config.apkPathInvalid
              ? `FB Lite APK 路径无效或文件不存在（${state.config.apkPath ?? ''}），请重新选择正确的 .apk 文件。`
              : '未配置有效的 FB Lite APK 安装包路径，缺包实例将在启动前被拦截。'}
          </span>
          {onOpenConfig && (
            <Btn v="primary" onClick={onOpenConfig}>
              设置路径与 APK
            </Btn>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label="登录表格状态筛选"
        >
          {(
            [
              ['all', '全部', filterCounts.all],
              ['unconfigured', '未配置', filterCounts.unconfigured],
              ['ready', '待登录', filterCounts.ready],
              ['logged-in', '已登录', filterCounts['logged-in']],
              ['failed', '失败/异常', filterCounts.failed],
              ['verification', '需验证', filterCounts.verification],
              ['selected', '已勾选', filterCounts.selected],
            ] as const
          ).map(([k, lbl, cnt]) => (
            <FilterChip
              key={k}
              label={lbl}
              count={cnt}
              active={filter === k}
              onClick={() => setFilter(k)}
            />
          ))}
          {landscapeCount > 0 && (
            <span className={`${UI_MUTED} ml-1 text-[11px]`}>已排除 {landscapeCount} 台横屏</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索窗口、端口或账号"
            className={`${UI_INPUT_SM} w-[160px]`}
          />
          {readyPendingIds.length > 0 && (
            <Btn
              disabled={busy}
              onClick={() => onSelect(new Set(readyPendingIds))}
              title="一键选中所有已填好有效账密且尚未登录的蓝蝶"
            >
              勾选待登 ({readyPendingIds.length})
            </Btn>
          )}
          <Btn onClick={() => setShowPasswords((v) => !v)} title="切换密码明文/隐藏显示">
            {showPasswords ? '隐藏密码' : '显示密码'}
          </Btn>
          <Btn
            v="primary"
            disabled={busy}
            onClick={() => void handleClipboardOneClick()}
            title="直接读取剪贴板中的多行账号清单并按序写入表格"
          >
            一键粘贴剪贴板
          </Btn>
          <Btn onClick={() => setPasteOpen((v) => !v)}>
            {pasteOpen ? '收起批量导入' : '批量粘贴 / 导入账号'}
          </Btn>
        </div>
      </div>

      {pasteOpen && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--surface-2)] p-3">
          <div className={UI_ROW_BT}>
            <span className="text-xs font-semibold text-slate-900">
              批量粘贴多行 <code>账号|密码|2FA</code>、<code>账号 ⇥ 密码 ⇥ 2FA</code>（Excel
              直接复制）或 <code>账号:/密码:/totp:</code>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <select
                aria-label="批量填充目标范围"
                value={pasteTargetMode}
                onChange={(e) =>
                  setPasteTargetMode(
                    e.target.value === 'selected'
                      ? 'selected'
                      : e.target.value === 'all'
                        ? 'all'
                        : 'missing-or-failed',
                  )
                }
                className={UI_SELECT_SM}
              >
                <option value="missing-or-failed">填入未配置或失败行</option>
                <option value="selected">按序填入已勾选行 ({selected.size})</option>
                <option value="all">从第 1 台起顺序覆盖 ({enrichedRows.length})</option>
              </select>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.csv,.tsv"
                className="hidden"
                onChange={(e) => (handleImportFile(e.target.files?.[0]), (e.target.value = ''))}
              />
              <Btn onClick={() => fileInputRef.current?.click()}>导入 .txt / .csv</Btn>
              {rawText && (
                <Btn v="ghost" onClick={() => setRawText('')}>
                  清空
                </Btn>
              )}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-[1.45fr_1fr]">
            <textarea
              value={rawText}
              onChange={(e) => (setRawText(e.target.value), setError(''))}
              rows={4}
              spellCheck={false}
              placeholder={
                'demo1@example.com\tPass123\tJBSWY3DPEHPK3PXP\ndemo2@example.com|Pass456|XXXX XXXX XXXX XXXX\n账号:demo3@example.com\n密码:Pass789'
              }
              className={`${UI_TEXTAREA} min-h-[168px] font-mono`}
            />
            <div className="flex flex-col justify-between rounded-lg border border-[var(--line)] bg-white p-2.5 text-xs">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between font-semibold text-slate-800">
                  <span>即时映射预览</span>
                  <span className="text-[11px] font-normal text-[var(--text-3)]">
                    可填 {pastePreviewTargets.length} 台 · 识别 {parsedPaste.entries.length} 条
                  </span>
                </div>
                {parsedPaste.entries.length === 0 ? (
                  <p className="py-5 text-center text-[11px] text-[var(--text-3)]">
                    在左侧粘贴多行账密后，这里会预览即将写入的蓝蝶窗口对照。
                  </p>
                ) : (
                  <ul className="space-y-1">
                    {parsedPaste.entries.slice(0, 5).map((cred, idx) => {
                      const targetRow = pastePreviewTargets[idx];
                      return (
                        <li
                          key={`${cred.lineNumber}-${cred.account}`}
                          className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1 text-[11px]"
                        >
                          <span className="truncate font-medium text-slate-700">
                            {targetRow ? bluestacksDisplayTitle(targetRow.inst) : '超出可填行数'}
                          </span>
                          <span className="truncate font-mono text-[var(--text-2)]">
                            {maskLoginAccountLabel(cred.account)}
                            {cred.totpSecret ? ' · 2FA' : ''}
                          </span>
                        </li>
                      );
                    })}
                    {parsedPaste.entries.length > 5 && (
                      <li className="text-right text-[11px] text-[var(--text-3)]">
                        另有 {parsedPaste.entries.length - 5} 条…
                      </li>
                    )}
                  </ul>
                )}
              </div>
              <div className="mt-2 flex flex-wrap justify-end gap-1.5 border-t border-slate-100 pt-2">
                <Btn
                  disabled={busy || !parsedPaste.entries.length}
                  onClick={() => applyParsedToTargets('missing-or-failed')}
                >
                  填入未配置或失败行
                </Btn>
                <Btn
                  v="primary"
                  disabled={busy || !parsedPaste.entries.length}
                  onClick={() => applyParsedToTargets(pasteTargetMode)}
                >
                  一键填入并加密存盘 (
                  {Math.min(parsedPaste.entries.length, pastePreviewTargets.length)})
                </Btn>
              </div>
            </div>
          </div>
          {parsedPaste.errors.length > 0 && (
            <div className="max-h-[72px] overflow-y-auto rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
              {parsedPaste.errors.slice(0, 5).map((eItem) => (
                <div key={`${eItem.lineNumber}-${eItem.reason}`}>
                  第 {eItem.lineNumber} 行：{eItem.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-[12px]">
        <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <span className="text-[var(--text-2)]">并发台数</span>
          <CtrlNum
            aria="批量登录并发台数"
            min={1}
            max={10}
            def={2}
            val={opts.maxConcurrency}
            onChange={(maxConcurrency) => setOpts((p) => ({ ...p, maxConcurrency }))}
          />
          <span className={`${UI_MUTED} text-[11px]`}>建议 2~3</span>
        </label>
        <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <span className="text-[var(--text-2)]">未换号已登录</span>
          <select
            value={opts.ifAlreadyLoggedIn}
            onChange={(e) =>
              setOpts((p) => ({
                ...p,
                ifAlreadyLoggedIn:
                  e.target.value === 'clear-and-relogin' ? 'clear-and-relogin' : 'skip',
              }))
            }
            className={`${UI_SELECT_SM} w-auto`}
          >
            <option value="skip">跳过（换号/单行重登仍自动覆盖）</option>
            <option value="clear-and-relogin">全部清旧会话覆盖重登</option>
          </select>
        </label>
        {(
          [
            ['自动拉起离线蓝蝶', 'autoLaunch'],
            ['缺 FB Lite 自动安装 APK', 'autoInstallApk'],
            ['允许保存登录信息', 'saveLoginInfo'],
            ['单台完成后自动关窗释放内存（含失败/超时）', 'closeOnFinish'],
          ] as const
        ).map(([label, key]) => (
          <Chk
            key={key}
            label={label}
            checked={opts[key]}
            onChange={(v) => setOpts((p) => ({ ...p, [key]: v }))}
          />
        ))}
        {opts.closeOnFinish && (
          <Chk
            label="需安全验证 (Checkpoint) 时保留窗口供人工处理"
            checked={opts.keepOpenOnVerification}
            onChange={(v) => setOpts((p) => ({ ...p, keepOpenOnVerification: v }))}
          />
        )}
      </div>

      <div className="flex items-center justify-between gap-2 rounded-lg border border-sky-200/80 bg-sky-50/70 px-3 py-1.5 text-[11.5px] text-sky-900">
        <span>
          <strong>表格直贴技巧：</strong>支持从 Excel / 记事本复制多行或多列（账号 ⇥ 密码 ⇥
          2FA），点选下方任意「账号」格按{' '}
          <kbd className="rounded border border-sky-300 bg-white px-1 font-mono text-[10.5px]">
            Ctrl+V
          </kbd>{' '}
          即可自动拆列并向下顺延批量填入、存盘；在「密码」/「2FA」格同样支持整列直贴，按{' '}
          <kbd className="rounded border border-sky-300 bg-white px-1 font-mono text-[10.5px]">
            ↑ / ↓ / Enter
          </kbd>{' '}
          换行。
        </span>
      </div>

      <div className="max-h-[400px] overflow-auto rounded-lg border border-[var(--line)] bg-white">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="sticky top-0 z-10 border-b border-[var(--line)] bg-slate-50 text-left text-[11px] font-semibold text-[var(--text-3)]">
              <th className="w-8 border-r border-slate-100 px-2 py-2">
                <input
                  type="checkbox"
                  aria-label="全选当前显示蓝蝶"
                  className={UI_CHECKBOX}
                  checked={visibleSelectedAll}
                  onChange={() => {
                    const next = new Set(selected);
                    if (visibleSelectedAll) {
                      for (const r of visibleRows) next.delete(r.inst.id);
                    } else {
                      for (const r of visibleRows) next.add(r.inst.id);
                    }
                    onSelect(next);
                  }}
                />
              </th>
              <th className="min-w-[140px] border-r border-slate-100 px-2.5 py-2">蓝蝶窗口</th>
              <th className="min-w-[155px] border-r border-slate-100 px-2.5 py-2">
                账号 / 邮箱 / 手机（可 Ctrl+V 整批粘贴）
              </th>
              <th className="min-w-[125px] border-r border-slate-100 px-2.5 py-2">
                密码（{showPasswords ? '明文核对' : '已掩码'}）
              </th>
              <th className="min-w-[130px] border-r border-slate-100 px-2.5 py-2">
                2FA 密钥（可选）
              </th>
              <th className="min-w-[175px] border-r border-slate-100 px-2.5 py-2">
                登录状态与结果
              </th>
              <th className="w-[128px] px-2.5 py-2 text-right">单台操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-6 text-center text-[var(--text-2)]">
                  {loadedOnce ? '当前筛选条件下没有竖屏蓝蝶实例' : '正在读取已保存账号表格…'}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, rowIdx) => {
                const { inst, draft, status, hasValidCred } = row;
                const totpInvalid =
                  Boolean(draft.totpSecret.trim()) && !isValidTotpSecret(draft.totpSecret);
                const rowBusy =
                  busy ||
                  Boolean(batchLogin?.running) ||
                  loggingSet.has(inst.id) ||
                  launchingSet.has(inst.id) ||
                  closingSet.has(inst.id) ||
                  installingSet.has(inst.id);
                const rowHighlight = justPastedIds.has(inst.id)
                  ? 'bg-emerald-50/70 transition-colors'
                  : ['failed', 'restricted'].includes(status.statusKey)
                    ? 'bg-rose-50/40'
                    : 'hover:bg-slate-50/70';
                const cellInputCls =
                  'h-8 w-full border-0 bg-transparent px-2.5 font-mono text-[11.5px] text-slate-900 placeholder:text-slate-300 focus:bg-white focus:outline-none focus:ring-2 focus:ring-inset focus:ring-[var(--brand)] disabled:cursor-not-allowed disabled:bg-slate-50/60';
                return (
                  <tr key={inst.id} className={rowHighlight}>
                    <td className="border-r border-slate-100 px-2 py-1 align-middle">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${bluestacksDisplayTitle(inst)}`}
                        className={UI_CHECKBOX}
                        checked={selected.has(inst.id)}
                        onChange={() => onSelect(toggleSet(selected, inst.id))}
                      />
                    </td>
                    <td className="border-r border-slate-100 px-2.5 py-1.5 align-middle">
                      <div className="flex items-center gap-1.5 font-medium text-slate-900">
                        <span
                          className={`inline-block h-2 w-2 shrink-0 rounded-full ${inst.online ? 'bg-emerald-500' : 'bg-slate-300'}`}
                          title={inst.online ? '在线' : '离线'}
                        />
                        <span className="truncate">{bluestacksDisplayTitle(inst)}</span>
                      </div>
                      <div className="text-[11px] text-[var(--text-3)]">
                        :{inst.adbPort} ·{' '}
                        {inst.fbLiteVersion
                          ? `FB v${inst.fbLiteVersion}`
                          : inst.fbLiteInstalled === false
                            ? '缺 APK'
                            : '未检测'}
                      </div>
                    </td>
                    <td className="border-r border-slate-100 p-0 align-middle">
                      <input
                        type="text"
                        aria-label={`${bluestacksDisplayTitle(inst)} 账号`}
                        data-grid-row={rowIdx}
                        data-grid-col="account"
                        value={draft.account}
                        disabled={rowBusy}
                        onChange={(e) => updateDraft(inst.id, { account: e.target.value })}
                        onBlur={() => void persistDirtyRows([inst.id]).catch(() => {})}
                        onPaste={(e) => handleCellPaste(e, rowIdx, 'account')}
                        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, 'account')}
                        placeholder="输入或粘贴账号/多行清单"
                        className={cellInputCls}
                      />
                    </td>
                    <td className="border-r border-slate-100 p-0 align-middle">
                      <input
                        type={showPasswords ? 'text' : 'password'}
                        aria-label={`${bluestacksDisplayTitle(inst)} 密码`}
                        data-grid-row={rowIdx}
                        data-grid-col="password"
                        value={draft.password}
                        disabled={rowBusy}
                        onChange={(e) => updateDraft(inst.id, { password: e.target.value })}
                        onBlur={() => void persistDirtyRows([inst.id]).catch(() => {})}
                        onPaste={(e) => handleCellPaste(e, rowIdx, 'password')}
                        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, 'password')}
                        placeholder="密码"
                        className={cellInputCls}
                      />
                    </td>
                    <td className="border-r border-slate-100 p-0 align-middle">
                      <input
                        type="text"
                        aria-label={`${bluestacksDisplayTitle(inst)} 2FA 密钥`}
                        data-grid-row={rowIdx}
                        data-grid-col="totpSecret"
                        value={draft.totpSecret}
                        disabled={rowBusy}
                        onChange={(e) => updateDraft(inst.id, { totpSecret: e.target.value })}
                        onBlur={() => void persistDirtyRows([inst.id]).catch(() => {})}
                        onPaste={(e) => handleCellPaste(e, rowIdx, 'totpSecret')}
                        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, 'totpSecret')}
                        placeholder="Base32(可选)"
                        className={`${cellInputCls} ${totpInvalid ? 'bg-rose-50 text-rose-700' : ''}`}
                      />
                    </td>
                    <td className="border-r border-slate-100 px-2.5 py-1.5 align-middle">
                      <div className="flex flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <BatchStatusPill label={status.label} tone={status.tone} />
                          {inst.numericAccountId && status.statusKey === 'succeeded' && (
                            <span className="font-mono text-[10.5px] text-[var(--text-3)]">
                              {inst.numericAccountId}
                            </span>
                          )}
                        </div>
                        {status.detailText && (
                          <span
                            className={`line-clamp-2 text-[11px] leading-snug ${['failed', 'restricted'].includes(status.statusKey) ? 'text-rose-700' : 'text-[var(--text-2)]'}`}
                            title={status.errorText || status.detailText}
                          >
                            {status.detailText}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 text-right align-middle whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Btn
                          v={hasValidCred ? 'primary' : 'default'}
                          disabled={rowBusy || !hasValidCred}
                          onClick={() =>
                            startBatchWithRows([row], true, '请先填写该行的有效账号和密码')
                          }
                        >
                          {status.statusKey === 'idle' ? '登录' : '重登'}
                        </Btn>
                        <Btn
                          disabled={rowBusy}
                          onClick={() =>
                            void run(
                              async () => {
                                onChange(
                                  await api.bluestacksAction(
                                    inst.online ? 'instances/close' : 'instances/launch',
                                    { instanceIds: [inst.id] },
                                  ),
                                );
                              },
                              inst.online ? '关闭窗口失败' : '启动窗口失败',
                            )
                          }
                        >
                          {inst.online ? '关窗' : '开机'}
                        </Btn>
                        {(draft.account || draft.password || draft.totpSecret || row.saved) && (
                          <Btn
                            v="ghost"
                            disabled={rowBusy}
                            onClick={() =>
                              void run(async () => {
                                setDrafts((prev) => ({
                                  ...prev,
                                  [inst.id]: { account: '', password: '', totpSecret: '' },
                                }));
                                setDirtyIds((prev) => {
                                  const n = new Set(prev);
                                  n.delete(inst.id);
                                  return n;
                                });
                                setSavedById((prev) => {
                                  const n = { ...prev };
                                  delete n[inst.id];
                                  return n;
                                });
                                if (typeof api.deleteBluestacksLoginAccounts === 'function') {
                                  onChange(await api.deleteBluestacksLoginAccounts([inst.id]));
                                }
                              }, '清空账号行失败')
                            }
                          >
                            清空
                          </Btn>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </NativeModalShell>
  );
}
