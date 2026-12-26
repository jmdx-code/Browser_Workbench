import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserServiceEntry,
  BrowserServiceId,
  BrowserServiceMatrixSnapshot,
  BrowserServiceStatus,
} from '../../src/shared/plugin-sdk.js';

export interface BrowserServiceGroup {
  readonly label: string;
  readonly services: readonly BrowserServiceId[];
}

export interface CarrierSchemeRecord {
  readonly id: string;
  readonly name: string;
  readonly matrix: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  readonly updatedAtMs: number;
}

export interface BrowserServiceMatrixProps {
  readonly pluginId: string;
  readonly services?: readonly BrowserServiceId[];
  readonly groups?: readonly BrowserServiceGroup[];
  readonly onSnapshotChange?: (snapshot: BrowserServiceMatrixSnapshot) => void;
  readonly title?: string;
  readonly defaultCollapsed?: boolean;
  readonly presetsStorageKey?: string;
  readonly showColumnSelectAll?: boolean;
  readonly compactSummary?: boolean;
  readonly showPresetControls?: boolean;
  readonly layout?: 'chips' | 'table';
  readonly collapsible?: boolean;
  readonly hideHeader?: boolean;
}

interface ClientBridge {
  toast?: (message: string) => void;
  subscribeEvents?: (
    onEvent: (ev: unknown) => void,
    options?: { pluginId?: string; topics?: string[]; debounceMs?: number },
  ) => () => void;
}

interface StoredSchemesPayload {
  readonly activeSchemeId?: string;
  readonly schemes: readonly CarrierSchemeRecord[];
}

const SERVICE_LABELS: Readonly<Record<string, string>> = {
  notebooklm: 'NotebookLM',
  colab: 'Colab',
  'ai-studio': 'AI Studio',
  'google-translate': 'Google 翻译',
  'google-lens': 'Google Lens',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  youtube: 'YouTube',
};

const COMPACT_SERVICE_TAGS: Readonly<Record<string, string>> = {
  facebook: 'FB',
  instagram: 'IG',
  youtube: 'YT',
  tiktok: 'TT',
  'google-lens': 'Lens',
  'ai-studio': 'AI',
  colab: 'Colab',
  notebooklm: 'NLM',
};

const COMPACT_SUMMARY_ORDER: readonly string[] = [
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
  'google-lens',
  'ai-studio',
  'colab',
  'notebooklm',
];

const DOT_COLORS: Readonly<Record<BrowserServiceStatus, string>> = {
  ready: '#34A87F',
  starting: '#C98A2E',
  error: '#CF4B4B',
  idle: '#71717A',
};

const MATRIX_CSS = `.wb-svm{flex:0 0 auto;background:var(--rail,#141417);border:1px solid var(--line,rgba(255,255,255,0.08));border-radius:var(--r-sm,6px);padding:6px 10px;width:100%;max-width:100%;min-width:0;overflow:hidden;box-sizing:border-box}.wb-svm-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}.wb-svm-title{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--text,#F4F4F5);min-width:0;flex:1 1 auto}.wb-svm-summary{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:500;font-family:var(--font-mono,'JetBrains Mono',monospace);font-variant-numeric:tabular-nums;color:var(--text,#F4F4F5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}.wb-svm-status-dot{width:7px;height:7px;border-radius:999px;display:inline-block;flex-shrink:0}.wb-svm-meta{font-size:11px;font-weight:400;font-family:var(--font-mono,'JetBrains Mono',monospace);font-variant-numeric:tabular-nums;color:var(--text-3,#71717A);white-space:nowrap}.wb-svm-actions{display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap}.wb-svm-select,.wb-svm-input{height:24px;padding:0 8px;border-radius:5px;border:1px solid var(--line-strong,rgba(255,255,255,0.14));background:var(--surface,#18181B);color:var(--text,#F4F4F5);font-size:11.5px;outline:none}.wb-svm-select{max-width:170px}.wb-svm-input{width:136px}.wb-svm-btn{height:24px;padding:0 8px;border-radius:5px;border:1px solid var(--line-strong,rgba(255,255,255,0.14));background:var(--surface,transparent);color:var(--text-2,#A1A1AA);font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,color 140ms ease,border-color 140ms ease}.wb-svm-btn:hover:not(:disabled){background:var(--surface-3,#202024);color:var(--text,#F4F4F5)}.wb-svm-btn:disabled{opacity:0.5;cursor:not-allowed}.wb-svm-btn.is-primary{border-color:var(--brand,#2E9B77);color:var(--brand,#2E9B77);font-weight:600}.wb-svm-scroll{margin-top:6px;max-height:176px;overflow-y:auto;overflow-x:hidden;border-top:1px solid var(--line,rgba(255,255,255,0.08));padding-top:6px}.wb-svm-batch-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:0 2px 6px;margin-bottom:4px;border-bottom:1px solid var(--line,rgba(255,255,255,0.06))}.wb-svm-batch-label{font-size:11px;font-weight:600;color:var(--text-3,#71717A);white-space:nowrap}.wb-svm-batch-btn{height:20px;padding:0 7px;border-radius:4px;border:1px solid var(--line,rgba(255,255,255,0.1));background:var(--surface,#18181B);color:var(--text-2,#A1A1AA);font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}.wb-svm-batch-btn:hover:not(:disabled){background:var(--surface-3,#202024);color:var(--text,#F4F4F5);border-color:var(--line-strong,rgba(255,255,255,0.2))}.wb-svm-batch-btn.is-all-on{border-color:var(--accent-border,rgba(46,155,119,0.4));background:var(--brand-soft,rgba(46,155,119,0.12));color:var(--brand,#2E9B77);font-weight:600}.wb-svm-batch-btn:disabled{opacity:0.45;cursor:not-allowed}.wb-svm-scheme-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 2px 6px;margin-bottom:4px;border-bottom:1px solid var(--line,rgba(255,255,255,0.06))}.wb-svm-row{display:flex;align-items:flex-start;justify-content:flex-start;gap:8px;flex-wrap:nowrap;padding:4px 2px;border-bottom:1px solid var(--line,rgba(255,255,255,0.05));min-width:0}.wb-svm-row:last-child{border-bottom:0}.wb-svm-name{font-size:12px;font-weight:600;color:var(--text,#F4F4F5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:84px;flex:0 0 84px;line-height:22px}.wb-svm-cells{display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;justify-content:flex-start;min-width:0;flex:1 1 0}.wb-svm-group{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:100%;min-width:0}.wb-svm-group.has-sep{padding-left:8px;border-left:1px solid var(--line,rgba(255,255,255,0.08))}.wb-svm-group-label{font-size:10.5px;font-weight:600;color:var(--text-3,#71717A);letter-spacing:0.02em;white-space:nowrap;padding-right:1px}.wb-svm-item{display:inline-flex;align-items:center;gap:4px;max-width:100%;min-width:0}.wb-svm-cell{display:inline-flex;align-items:center;gap:5px;padding:2px 6px;border-radius:5px;border:1px solid var(--line,rgba(255,255,255,0.08));background:var(--surface,#18181B);font-size:11.5px;color:var(--text-2,#A1A1AA);white-space:nowrap;max-width:100%;transition:border-color 140ms ease,background-color 140ms ease}.wb-svm-cell.is-ready{border-color:var(--accent-border,rgba(46,155,119,0.34));background:var(--brand-soft,rgba(46,155,119,0.1));color:var(--text,#F4F4F5)}.wb-svm-cell.is-error{border-color:rgba(207,75,75,0.36);background:rgba(207,75,75,0.08)}.wb-svm-label{display:inline-flex;align-items:center;gap:5px;cursor:pointer;user-select:none}.wb-svm-checkbox{width:13px;height:13px;margin:0;accent-color:var(--brand,#2E9B77);cursor:pointer;flex-shrink:0}.wb-svm-dot{width:6px;height:6px;border-radius:999px;display:inline-block;flex-shrink:0}.wb-svm-dot.is-starting{animation:oa-pulse 1.1s ease-in-out infinite}.wb-svm-err-inline{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}.wb-svm-err-text{font-size:11px;font-weight:500;color:var(--err,#CF4B4B)}.wb-svm-retry{border:0;background:transparent;color:var(--err,#CF4B4B);font-size:11px;font-weight:500;padding:0 2px;cursor:pointer;line-height:1}.wb-svm-retry:hover{text-decoration:underline}.wb-svm-empty{font-size:11.5px;color:var(--text-3,#71717A);padding:4px 2px}.wb-svm.is-table-mode{padding:0;border:0;background:transparent}.wb-svm-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 0 12px}.wb-svm-toolbar .wb-svm-select{height:32px;padding:0 10px;border-radius:8px;font-size:12.5px;min-width:176px;max-width:230px}.wb-svm-toolbar .wb-svm-input{height:32px;padding:0 10px;border-radius:8px;font-size:12.5px;width:168px}.wb-svm-toolbar .wb-svm-btn{height:32px;padding:0 12px;border-radius:8px;font-size:12px}.wb-svm-toolbar .wb-svm-btn.is-solid{background:var(--brand,#059669);border-color:var(--brand,#059669);color:#FFFFFF;font-weight:600}.wb-svm-toolbar .wb-svm-btn.is-solid:hover:not(:disabled){background:#047857;border-color:#047857;color:#FFFFFF}.wb-svm-toolbar .wb-svm-btn.is-solid:disabled{background:#E5E7EB;border-color:#D1D5DB;color:#6B7280;opacity:1}.wb-svm-grow{flex:1 1 auto;min-width:8px}.wb-svm-table-wrap{overflow-x:auto;border:1px solid var(--line,rgba(15,23,42,0.08));border-radius:10px;background:var(--surface,#FFFFFF)}.wb-svm-table{width:100%;border-collapse:collapse;font-size:12px}.wb-svm-table thead th{text-align:center;padding:9px 8px 8px;background:var(--rail,#F8FAFC);border-bottom:1px solid var(--line,rgba(15,23,42,0.08));color:var(--text-2,#4B5563);font-weight:600;white-space:nowrap;vertical-align:top}.wb-svm-table thead th:first-child{text-align:left;padding-left:14px;vertical-align:middle;min-width:128px}.wb-svm-th-name{font-size:12px;font-weight:600;color:var(--text,#111827)}.wb-svm-col-all{display:inline-flex;align-items:center;justify-content:center;margin-top:5px;height:20px;padding:0 7px;border-radius:5px;border:1px solid var(--line,rgba(15,23,42,0.1));background:var(--surface,#FFFFFF);color:var(--brand,#059669);font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease}.wb-svm-col-all:hover:not(:disabled){background:var(--brand-soft,#ECFDF5);border-color:var(--accent-border,rgba(5,150,105,0.3))}.wb-svm-col-all.is-all-on{background:var(--brand-soft,#ECFDF5);border-color:var(--accent-border,rgba(5,150,105,0.35))}.wb-svm-col-all:disabled{opacity:0.45;cursor:not-allowed}.wb-svm-table tbody td{padding:9px 8px;border-bottom:1px solid var(--line,rgba(15,23,42,0.06));text-align:center;vertical-align:middle}.wb-svm-table tbody tr:last-child td{border-bottom:0}.wb-svm-table tbody tr:hover td{background:rgba(248,250,252,0.85)}.wb-svm-table tbody td:first-child{text-align:left;padding-left:14px}.wb-svm-tbrowser{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;color:var(--text,#111827);max-width:150px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.wb-svm-tcell{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-width:44px;height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--line,rgba(15,23,42,0.1));background:var(--surface,#FFFFFF);cursor:pointer;user-select:none;transition:background-color 140ms ease,border-color 140ms ease}.wb-svm-tcell:hover{border-color:var(--line-strong,rgba(15,23,42,0.22));background:var(--rail,#F8FAFC)}.wb-svm-tcell.is-ready{border-color:var(--accent-border,rgba(5,150,105,0.34));background:var(--brand-soft,#ECFDF5)}.wb-svm-tcell.is-error{border-color:rgba(220,38,38,0.35);background:#FEF2F2}.wb-svm-tcell-sub{display:block;margin-top:2px;line-height:1.2}`;

function getBridge(): ClientBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { WorkbenchPluginClient?: ClientBridge }).WorkbenchPluginClient;
}

function readStoredSchemes(storageKey?: string): StoredSchemesPayload {
  if (!storageKey || typeof window === 'undefined') {
    return { schemes: [] };
  }
  try {
    const raw = window.localStorage?.getItem(storageKey);
    if (!raw) return { schemes: [] };
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter(isCarrierSchemeRecord);
      return { schemes: valid, activeSchemeId: valid[0]?.id };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { activeSchemeId?: unknown; schemes?: unknown };
      const schemes = Array.isArray(obj.schemes) ? obj.schemes.filter(isCarrierSchemeRecord) : [];
      const activeSchemeId =
        typeof obj.activeSchemeId === 'string' && schemes.some((s) => s.id === obj.activeSchemeId)
          ? obj.activeSchemeId
          : schemes[0]?.id;
      return { schemes, ...(activeSchemeId ? { activeSchemeId } : {}) };
    }
  } catch {
    // Ignore invalid storage contents
  }
  return { schemes: [] };
}

function writeStoredSchemes(storageKey: string | undefined, payload: StoredSchemesPayload): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    window.localStorage?.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

function isCarrierSchemeRecord(value: unknown): value is CarrierSchemeRecord {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    v.id.trim().length > 0 &&
    typeof v.name === 'string' &&
    v.name.trim().length > 0 &&
    v.matrix !== null &&
    typeof v.matrix === 'object'
  );
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const msg =
      typeof data === 'object' && data !== null && 'error' in data
        ? String((data as { error?: unknown }).error ?? `HTTP ${res.status}`)
        : `HTTP ${res.status}`;
    throw Error(msg);
  }
  return data as T;
}

export const BrowserServiceMatrix: React.FC<BrowserServiceMatrixProps> = ({
  pluginId,
  services = [],
  groups,
  onSnapshotChange,
  title = '浏览器功能载体',
  defaultCollapsed = false,
  presetsStorageKey,
  showColumnSelectAll = true,
  compactSummary = false,
  showPresetControls,
  layout = 'chips',
  collapsible = true,
  hideHeader = false,
}) => {
  const [snapshot, setSnapshot] = useState<BrowserServiceMatrixSnapshot>({
    browsers: [],
    updatedAtMs: 0,
  });
  const [collapsed, setCollapsed] = useState<boolean>(defaultCollapsed);
  const [pendingKeys, setPendingKeys] = useState<
    Readonly<Record<string, 'enable' | 'disable' | 'recheck'>>
  >({});
  const [batchBusy, setBatchBusy] = useState(false);

  const initialSchemesState = useMemo(
    () => readStoredSchemes(presetsStorageKey),
    [presetsStorageKey],
  );
  const [schemes, setSchemes] = useState<readonly CarrierSchemeRecord[]>(
    initialSchemesState.schemes,
  );
  const [activeSchemeId, setActiveSchemeId] = useState<string>(
    initialSchemesState.activeSchemeId ?? '',
  );
  const [saveInputOpen, setSaveInputOpen] = useState(false);
  const [schemeNameDraft, setSchemeNameDraft] = useState('');

  const presetsEnabled = Boolean(presetsStorageKey) && showPresetControls !== false;

  useEffect(() => {
    const loaded = readStoredSchemes(presetsStorageKey);
    setSchemes(loaded.schemes);
    setActiveSchemeId(loaded.activeSchemeId ?? '');
  }, [presetsStorageKey]);

  const resolvedGroups = useMemo<readonly BrowserServiceGroup[]>(() => {
    if (groups && groups.length > 0) return groups;
    return [{ label: '', services }];
  }, [groups, services]);

  const allServices = useMemo(() => {
    const out: BrowserServiceId[] = [];
    for (const grp of resolvedGroups) {
      for (const sid of grp.services) {
        if (!out.includes(sid)) out.push(sid);
      }
    }
    return out;
  }, [resolvedGroups]);

  const servicesKey = allServices.map(String).join(',');
  const cbRef = useRef(onSnapshotChange);
  cbRef.current = onSnapshotChange;
  const loadSeqRef = useRef(0);

  const loadSnapshot = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const qs = servicesKey ? `?services=${encodeURIComponent(servicesKey)}` : '';
      const next = await requestJson<BrowserServiceMatrixSnapshot>(
        `/api/plugins/_services/state${qs}`,
      );
      if (seq !== loadSeqRef.current) return;
      setSnapshot(next);
      cbRef.current?.(next);
    } catch {
      // Quiet retry on next SSE or manual refresh
    }
  }, [servicesKey]);

  useEffect(() => {
    void loadSnapshot();
    const bridge = getBridge();
    const unsub = bridge?.subscribeEvents?.(
      () => {
        void loadSnapshot();
      },
      { topics: ['plugins', 'profiles', 'workspace'], debounceMs: 80 },
    );
    const onFocusOrVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void loadSnapshot();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      unsub?.();
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [loadSnapshot]);

  const onlineBrowsers = useMemo(
    () => snapshot.browsers.filter((b) => b.online),
    [snapshot.browsers],
  );

  const readyCountByService = useMemo(() => {
    const counts = new Map<string, number>();
    for (const sid of allServices) {
      counts.set(String(sid), 0);
    }
    for (const b of onlineBrowsers) {
      for (const sid of allServices) {
        const key = String(sid);
        if (b.services[key]?.status === 'ready') {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    return counts;
  }, [onlineBrowsers, allServices]);

  const readyCount = useMemo(() => {
    let n = 0;
    for (const v of readyCountByService.values()) {
      n += v;
    }
    return n;
  }, [readyCountByService]);

  const compactSummaryText = useMemo(() => {
    const parts: string[] = [`在线 ${onlineBrowsers.length} 窗口`];
    const serviceSet = new Set(allServices.map(String));
    for (const sid of COMPACT_SUMMARY_ORDER) {
      if (serviceSet.size > 0 && !serviceSet.has(sid)) continue;
      const tag = COMPACT_SERVICE_TAGS[sid] ?? sid;
      parts.push(`${tag} ${readyCountByService.get(sid) ?? 0}`);
    }
    return parts.join(' · ');
  }, [allServices, onlineBrowsers.length, readyCountByService]);

  const runAction = async (
    profileId: string,
    serviceId: BrowserServiceId,
    mode: 'enable' | 'disable' | 'recheck',
  ) => {
    const k = `${profileId}::${String(serviceId)}`;
    setPendingKeys((prev) => ({ ...prev, [k]: mode }));
    try {
      const endpoint =
        mode === 'recheck' ? '/api/plugins/_services/recheck' : '/api/plugins/_services/toggle';
      const body =
        mode === 'recheck'
          ? { profileId, serviceId }
          : { profileId, serviceId, enabled: mode === 'enable' };
      await requestJson<{ ok: boolean; entry: BrowserServiceEntry }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      getBridge()?.toast?.(err instanceof Error ? err.message : '操作失败');
    } finally {
      await loadSnapshot();
      setPendingKeys((prev) => {
        const next = { ...prev };
        delete next[k];
        return next;
      });
    }
  };

  const handleToggleColumnSelectAll = async (serviceId: BrowserServiceId): Promise<void> => {
    if (onlineBrowsers.length === 0 || batchBusy) return;
    const key = String(serviceId);
    const allEnabled = onlineBrowsers.every((b) => Boolean(b.services[key]?.enabled));
    const targetEnabled = !allEnabled;
    const targets = onlineBrowsers.filter(
      (b) => Boolean(b.services[key]?.enabled) !== targetEnabled,
    );
    if (targets.length === 0) return;

    setBatchBusy(true);
    setPendingKeys((prev) => {
      const next = { ...prev };
      for (const b of targets) {
        next[`${b.profileId}::${key}`] = targetEnabled ? 'enable' : 'disable';
      }
      return next;
    });

    try {
      await Promise.allSettled(
        targets.map((b) =>
          requestJson<{ ok: boolean; entry: BrowserServiceEntry }>(
            '/api/plugins/_services/toggle',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ profileId: b.profileId, serviceId, enabled: targetEnabled }),
            },
          ),
        ),
      );
      const label = SERVICE_LABELS[key] ?? key;
      getBridge()?.toast?.(
        targetEnabled
          ? `已为 ${targets.length} 个在线窗口开启 ${label}`
          : `已清空所有在线窗口的 ${label}`,
      );
    } catch (err) {
      getBridge()?.toast?.(err instanceof Error ? err.message : '批量切换失败');
    } finally {
      await loadSnapshot();
      setPendingKeys((prev) => {
        const next = { ...prev };
        for (const b of targets) {
          delete next[`${b.profileId}::${key}`];
        }
        return next;
      });
      setBatchBusy(false);
    }
  };

  const handleSaveScheme = (): void => {
    if (!presetsEnabled) return;
    const cleanName = schemeNameDraft.trim();
    if (!cleanName) {
      getBridge()?.toast?.('请先输入方案名称');
      return;
    }
    const matrix: Record<string, Record<string, boolean>> = {};
    for (const b of snapshot.browsers) {
      const row: Record<string, boolean> = {};
      for (const sid of allServices) {
        const key = String(sid);
        row[key] = Boolean(b.services[key]?.enabled);
      }
      matrix[b.profileId] = row;
    }
    const newId = `scheme-${Date.now()}`;
    const nextRecord: CarrierSchemeRecord = {
      id: newId,
      name: cleanName,
      matrix,
      updatedAtMs: Date.now(),
    };
    const nextSchemes = [...schemes.filter((s) => s.name !== cleanName), nextRecord];
    setSchemes(nextSchemes);
    setActiveSchemeId(newId);
    setSchemeNameDraft('');
    setSaveInputOpen(false);
    writeStoredSchemes(presetsStorageKey, { activeSchemeId: newId, schemes: nextSchemes });
    getBridge()?.toast?.(`已保存载体方案「${cleanName}」`);
  };

  const handleApplyScheme = async (): Promise<void> => {
    const scheme = schemes.find((s) => s.id === activeSchemeId);
    if (!scheme || batchBusy) return;

    const onlineIds = new Set(onlineBrowsers.map((b) => b.profileId));
    let skippedOffline = 0;
    for (const pid of Object.keys(scheme.matrix)) {
      if (!onlineIds.has(pid)) {
        const row = scheme.matrix[pid];
        if (row && Object.values(row).some(Boolean)) {
          skippedOffline += 1;
        }
      }
    }

    const ops: Array<{ profileId: string; serviceId: BrowserServiceId; enabled: boolean }> = [];
    for (const b of onlineBrowsers) {
      const targetRow = scheme.matrix[b.profileId] ?? {};
      for (const sid of allServices) {
        const key = String(sid);
        const want = Boolean(targetRow[key]);
        const current = Boolean(b.services[key]?.enabled);
        if (want !== current) {
          ops.push({ profileId: b.profileId, serviceId: sid, enabled: want });
        }
      }
    }

    writeStoredSchemes(presetsStorageKey, { activeSchemeId: scheme.id, schemes });

    if (ops.length === 0) {
      getBridge()?.toast?.(
        skippedOffline > 0
          ? `方案「${scheme.name}」已同步（跳过 ${skippedOffline} 个离线窗口）`
          : `方案「${scheme.name}」已是当前状态`,
      );
      return;
    }

    setBatchBusy(true);
    setPendingKeys((prev) => {
      const next = { ...prev };
      for (const op of ops) {
        next[`${op.profileId}::${String(op.serviceId)}`] = op.enabled ? 'enable' : 'disable';
      }
      return next;
    });

    try {
      await Promise.allSettled(
        ops.map((op) =>
          requestJson<{ ok: boolean; entry: BrowserServiceEntry }>(
            '/api/plugins/_services/toggle',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(op),
            },
          ),
        ),
      );
      getBridge()?.toast?.(
        skippedOffline > 0
          ? `已恢复方案「${scheme.name}」（安全跳过 ${skippedOffline} 个离线窗口）`
          : `已一键恢复载体方案「${scheme.name}」`,
      );
    } catch (err) {
      getBridge()?.toast?.(err instanceof Error ? err.message : '恢复方案失败');
    } finally {
      await loadSnapshot();
      setPendingKeys((prev) => {
        const next = { ...prev };
        for (const op of ops) {
          delete next[`${op.profileId}::${String(op.serviceId)}`];
        }
        return next;
      });
      setBatchBusy(false);
    }
  };

  const handleDeleteScheme = (): void => {
    if (!presetsEnabled || !activeSchemeId) return;
    const target = schemes.find((s) => s.id === activeSchemeId);
    if (!target) return;
    const nextSchemes = schemes.filter((s) => s.id !== activeSchemeId);
    const nextActive = nextSchemes[0]?.id ?? '';
    setSchemes(nextSchemes);
    setActiveSchemeId(nextActive);
    writeStoredSchemes(presetsStorageKey, {
      ...(nextActive ? { activeSchemeId: nextActive } : {}),
      schemes: nextSchemes,
    });
    getBridge()?.toast?.(`已删除载体方案「${target.name}」`);
  };

  const selectedScheme = schemes.find((s) => s.id === activeSchemeId) ?? null;

  const isTableLayout = layout === 'table';
  const effectiveCollapsed = collapsible ? collapsed : false;

  return (
    <section
      className={`wb-svm ${isTableLayout && hideHeader ? 'is-table-mode' : ''}`}
      data-plugin-id={pluginId}
      data-testid="wb-service-matrix"
      data-collapsed={effectiveCollapsed ? 'true' : 'false'}
      data-layout={layout}
    >
      <style>{MATRIX_CSS}</style>
      {!hideHeader ? (
        <div className="wb-svm-head">
          <div className="wb-svm-title">
            {compactSummary && effectiveCollapsed ? (
              <span
                className="wb-svm-summary"
                data-testid="wb-svm-summary"
                title={compactSummaryText}
              >
                <span
                  className="wb-svm-status-dot"
                  style={{
                    backgroundColor: onlineBrowsers.length > 0 ? '#10B981' : DOT_COLORS.idle,
                  }}
                />
                <span>{compactSummaryText}</span>
              </span>
            ) : (
              <>
                <span>{title}</span>
                <span className="wb-svm-meta">
                  在线 {onlineBrowsers.length} · 就绪 {readyCount}
                </span>
              </>
            )}
          </div>

          <div className="wb-svm-actions">
            {presetsEnabled && (!isTableLayout || effectiveCollapsed) ? (
              <>
                <select
                  aria-label="载体方案"
                  data-testid="wb-svm-scheme-select"
                  className="wb-svm-select"
                  value={activeSchemeId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setActiveSchemeId(nextId);
                    writeStoredSchemes(presetsStorageKey, {
                      ...(nextId ? { activeSchemeId: nextId } : {}),
                      schemes,
                    });
                  }}
                >
                  {schemes.length === 0 ? <option value="">暂无保存方案</option> : null}
                  {schemes.map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      方案：{sc.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="wb-svm-scheme-apply"
                  className="wb-svm-btn"
                  disabled={!selectedScheme || batchBusy || onlineBrowsers.length === 0}
                  onClick={() => void handleApplyScheme()}
                  title="一键恢复已选方案（自动跳过离线浏览器窗口）"
                >
                  一键恢复
                </button>
              </>
            ) : null}

            {!compactSummary || !effectiveCollapsed ? (
              <button
                type="button"
                className="wb-svm-btn"
                onClick={() => void loadSnapshot()}
                disabled={batchBusy}
              >
                刷新
              </button>
            ) : null}

            {collapsible ? (
              <button
                type="button"
                data-testid="wb-svm-toggle"
                className={`wb-svm-btn ${compactSummary ? 'is-primary' : ''}`}
                onClick={() => setCollapsed((v) => !v)}
              >
                {compactSummary
                  ? effectiveCollapsed
                    ? '配置载体 ▾'
                    : '收起矩阵 ▴'
                  : effectiveCollapsed
                    ? '展开'
                    : '折叠'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!effectiveCollapsed && isTableLayout ? (
        <div
          className={hideHeader ? '' : 'wb-svm-scroll'}
          style={hideHeader ? undefined : { maxHeight: 340, paddingTop: 10 }}
        >
          {presetsEnabled ? (
            <div className="wb-svm-toolbar" data-testid="wb-svm-scheme-bar">
              <select
                aria-label="载体方案"
                data-testid="wb-svm-scheme-select"
                className="wb-svm-select"
                value={activeSchemeId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setActiveSchemeId(nextId);
                  writeStoredSchemes(presetsStorageKey, {
                    ...(nextId ? { activeSchemeId: nextId } : {}),
                    schemes,
                  });
                }}
              >
                {schemes.length === 0 ? <option value="">暂无保存方案</option> : null}
                {schemes.map((sc) => (
                  <option key={sc.id} value={sc.id}>
                    {sc.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="wb-svm-scheme-apply"
                className="wb-svm-btn is-solid"
                disabled={!selectedScheme || batchBusy || onlineBrowsers.length === 0}
                onClick={() => void handleApplyScheme()}
                title="一键恢复已选方案（自动跳过离线浏览器窗口）"
              >
                一键恢复方案
              </button>
              {selectedScheme ? (
                <button
                  type="button"
                  data-testid="wb-svm-scheme-delete"
                  className="wb-svm-btn"
                  onClick={handleDeleteScheme}
                >
                  删除
                </button>
              ) : null}
              <div className="wb-svm-grow" />
              <input
                type="text"
                data-testid="wb-svm-scheme-name-input"
                className="wb-svm-input"
                placeholder="输入新方案名称..."
                value={schemeNameDraft}
                onChange={(e) => setSchemeNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveScheme();
                }}
              />
              <button
                type="button"
                data-testid="wb-svm-scheme-save-confirm"
                className="wb-svm-btn"
                onClick={handleSaveScheme}
              >
                保存当前勾选
              </button>
              {hideHeader ? (
                <button
                  type="button"
                  className="wb-svm-btn"
                  onClick={() => void loadSnapshot()}
                  disabled={batchBusy}
                  title="刷新在线浏览器与服务就绪状态"
                >
                  刷新
                </button>
              ) : null}
            </div>
          ) : null}

          {onlineBrowsers.length === 0 ? (
            <div className="wb-svm-empty" style={{ padding: '18px 12px', textAlign: 'center' }}>
              暂无在线浏览器，请先在主工作台启动至少一个 Chrome 窗口。
            </div>
          ) : (
            <div className="wb-svm-table-wrap" data-testid="wb-svm-table-wrap">
              <table className="wb-svm-table">
                <thead>
                  <tr>
                    <th>在线 Chrome 载体（{onlineBrowsers.length}）</th>
                    {allServices.map((sid) => {
                      const key = String(sid);
                      const label = SERVICE_LABELS[key] ?? key;
                      const allOn = onlineBrowsers.every((b) => Boolean(b.services[key]?.enabled));
                      return (
                        <th key={key}>
                          <div className="wb-svm-th-name">{label}</div>
                          {showColumnSelectAll ? (
                            <button
                              type="button"
                              data-testid={`wb-svm-col-all-${key}`}
                              className={`wb-svm-col-all ${allOn ? 'is-all-on' : ''}`}
                              disabled={batchBusy}
                              title={
                                allOn
                                  ? `清空所有在线浏览器的 ${label}`
                                  : `为所有在线浏览器开启 ${label}`
                              }
                              onClick={() => void handleToggleColumnSelectAll(sid)}
                            >
                              {allOn ? '清空在线' : '全选在线'}
                            </button>
                          ) : null}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {onlineBrowsers.map((b) => {
                    const name = b.displayName || b.alias || b.profileId.slice(0, 8);
                    return (
                      <tr key={b.profileId}>
                        <td>
                          <span className="wb-svm-tbrowser" title={name}>
                            <span className="wb-svm-dot" style={{ backgroundColor: '#10B981' }} />
                            <span>{name}</span>
                          </span>
                        </td>
                        {allServices.map((sid) => {
                          const key = String(sid);
                          const entry = b.services[key];
                          const pendingMode = pendingKeys[`${b.profileId}::${key}`];
                          const pending = Boolean(pendingMode);
                          const status: BrowserServiceStatus = pending
                            ? 'starting'
                            : (entry?.status ?? 'idle');
                          const checked = pending
                            ? pendingMode !== 'disable'
                            : Boolean(entry?.enabled);
                          const tip =
                            status === 'error'
                              ? entry?.message || '服务未就绪，点击重试'
                              : status === 'starting'
                                ? '正在打开并校验...'
                                : status === 'ready'
                                  ? entry?.url || entry?.message || '已就绪'
                                  : checked
                                    ? '已勾选（待核验）'
                                    : '未启用';
                          const cellStateClass =
                            status === 'ready' && checked
                              ? 'is-ready'
                              : status === 'error'
                                ? 'is-error'
                                : '';
                          const isLoginRequired = entry?.errorCode === 'LOGIN_REQUIRED';
                          return (
                            <td key={key}>
                              <label className={`wb-svm-tcell ${cellStateClass}`} title={tip}>
                                <input
                                  type="checkbox"
                                  className="wb-svm-checkbox"
                                  checked={checked}
                                  disabled={pending}
                                  onChange={(e) =>
                                    void runAction(
                                      b.profileId,
                                      sid,
                                      e.target.checked ? 'enable' : 'disable',
                                    )
                                  }
                                />
                                <span
                                  className={`wb-svm-dot ${status === 'starting' ? 'is-starting' : ''}`}
                                  style={{ backgroundColor: DOT_COLORS[status] }}
                                />
                              </label>
                              {status === 'error' && !pending ? (
                                <span className="wb-svm-tcell-sub" title={tip}>
                                  {isLoginRequired ? (
                                    <span className="wb-svm-err-text">未登录 </span>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="wb-svm-retry"
                                    onClick={() => void runAction(b.profileId, sid, 'recheck')}
                                  >
                                    重试
                                  </button>
                                </span>
                              ) : checked && status === 'idle' && !pending ? (
                                <span className="wb-svm-tcell-sub" title={tip}>
                                  <button
                                    type="button"
                                    className="wb-svm-retry"
                                    style={{ color: 'var(--text-3, #6B7280)' }}
                                    onClick={() => void runAction(b.profileId, sid, 'recheck')}
                                  >
                                    核验
                                  </button>
                                </span>
                              ) : null}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : !effectiveCollapsed ? (
        <div className="wb-svm-scroll">
          {presetsEnabled ? (
            <div className="wb-svm-scheme-bar" data-testid="wb-svm-scheme-bar">
              <span className="wb-svm-batch-label">载体方案：</span>
              {!saveInputOpen ? (
                <button
                  type="button"
                  data-testid="wb-svm-scheme-save-open"
                  className="wb-svm-btn"
                  onClick={() => setSaveInputOpen(true)}
                >
                  保存当前为方案
                </button>
              ) : (
                <>
                  <input
                    type="text"
                    data-testid="wb-svm-scheme-name-input"
                    className="wb-svm-input"
                    placeholder="输入方案名称..."
                    value={schemeNameDraft}
                    onChange={(e) => setSchemeNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSaveScheme();
                      if (e.key === 'Escape') {
                        setSaveInputOpen(false);
                        setSchemeNameDraft('');
                      }
                    }}
                  />
                  <button
                    type="button"
                    data-testid="wb-svm-scheme-save-confirm"
                    className="wb-svm-btn is-primary"
                    onClick={handleSaveScheme}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className="wb-svm-btn"
                    onClick={() => {
                      setSaveInputOpen(false);
                      setSchemeNameDraft('');
                    }}
                  >
                    取消
                  </button>
                </>
              )}
              {selectedScheme ? (
                <button
                  type="button"
                  data-testid="wb-svm-scheme-delete"
                  className="wb-svm-btn"
                  onClick={handleDeleteScheme}
                >
                  删除方案
                </button>
              ) : null}
            </div>
          ) : null}

          {showColumnSelectAll && onlineBrowsers.length > 0 && allServices.length > 0 ? (
            <div className="wb-svm-batch-bar" data-testid="wb-svm-batch-bar">
              <span className="wb-svm-batch-label">全选在线：</span>
              {allServices.map((sid) => {
                const key = String(sid);
                const label = COMPACT_SERVICE_TAGS[key] ?? SERVICE_LABELS[key] ?? key;
                const allOn = onlineBrowsers.every((b) => Boolean(b.services[key]?.enabled));
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`wb-svm-col-all-${key}`}
                    className={`wb-svm-batch-btn ${allOn ? 'is-all-on' : ''}`}
                    disabled={batchBusy}
                    title={
                      allOn
                        ? `点击清空所有在线浏览器的 ${SERVICE_LABELS[key] ?? key}`
                        : `点击为所有在线浏览器启用 ${SERVICE_LABELS[key] ?? key}`
                    }
                    onClick={() => void handleToggleColumnSelectAll(sid)}
                  >
                    {allServices.length === 1
                      ? allOn
                        ? '清空在线'
                        : '全选在线'
                      : allOn
                        ? `${label} · 清空`
                        : `${label} · 全选`}
                  </button>
                );
              })}
            </div>
          ) : null}

          {onlineBrowsers.length === 0 ? (
            <div className="wb-svm-empty">暂无在线浏览器，请先在左侧启动至少一个浏览器窗口。</div>
          ) : (
            onlineBrowsers.map((b) => {
              const name = b.displayName || b.alias || b.profileId.slice(0, 8);
              return (
                <div key={b.profileId} className="wb-svm-row">
                  <span className="wb-svm-name" title={name}>
                    {name}
                  </span>
                  <div className="wb-svm-cells">
                    {resolvedGroups.map((grp, grpIdx) => (
                      <div
                        key={grp.label || `grp-${grpIdx}`}
                        className={`wb-svm-group ${grpIdx > 0 ? 'has-sep' : ''}`}
                      >
                        {grp.label ? <span className="wb-svm-group-label">{grp.label}</span> : null}
                        {grp.services.map((sid) => {
                          const key = String(sid);
                          const entry = b.services[key];
                          const pendingMode = pendingKeys[`${b.profileId}::${key}`];
                          const pending = Boolean(pendingMode);
                          const status: BrowserServiceStatus = pending
                            ? 'starting'
                            : (entry?.status ?? 'idle');
                          const checked = pending
                            ? pendingMode !== 'disable'
                            : Boolean(entry?.enabled);
                          const label = SERVICE_LABELS[key] ?? key;
                          const tip =
                            status === 'error'
                              ? entry?.message || '服务未就绪，点击重试'
                              : status === 'starting'
                                ? '正在打开并校验...'
                                : status === 'ready'
                                  ? entry?.url || entry?.message || '已就绪'
                                  : checked
                                    ? '已勾选（工作台重启后待核验，点击「核验」可立即检查）'
                                    : '未启用';
                          const cellStateClass =
                            status === 'ready' && checked
                              ? 'is-ready'
                              : status === 'error'
                                ? 'is-error'
                                : '';
                          const isLoginRequired = entry?.errorCode === 'LOGIN_REQUIRED';
                          return (
                            <div key={key} className="wb-svm-item">
                              <div className={`wb-svm-cell ${cellStateClass}`} title={tip}>
                                <label className="wb-svm-label">
                                  <input
                                    type="checkbox"
                                    className="wb-svm-checkbox"
                                    checked={checked}
                                    disabled={pending}
                                    onChange={(e) =>
                                      void runAction(
                                        b.profileId,
                                        sid,
                                        e.target.checked ? 'enable' : 'disable',
                                      )
                                    }
                                  />
                                  <span
                                    className={`wb-svm-dot ${status === 'starting' ? 'is-starting' : ''}`}
                                    style={{ backgroundColor: DOT_COLORS[status] }}
                                  />
                                  <span>{label}</span>
                                </label>
                              </div>
                              {status === 'error' && !pending ? (
                                <span className="wb-svm-err-inline" title={tip}>
                                  {isLoginRequired ? (
                                    <span className="wb-svm-err-text">未登录</span>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="wb-svm-retry"
                                    title={tip}
                                    onClick={() => void runAction(b.profileId, sid, 'recheck')}
                                  >
                                    重试
                                  </button>
                                </span>
                              ) : checked && status === 'idle' && !pending ? (
                                <span className="wb-svm-err-inline" title={tip}>
                                  <button
                                    type="button"
                                    className="wb-svm-retry"
                                    style={{ color: 'var(--text-3, #A1A1AA)' }}
                                    title={tip}
                                    onClick={() => void runAction(b.profileId, sid, 'recheck')}
                                  >
                                    核验
                                  </button>
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
};
