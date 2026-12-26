import { useEffect, useRef, type RefObject } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { PLUGIN_ID, getClient } from './types.js';
import { classifyPluginSseEvent } from './library-query-guard.js';

export type ServiceReadinessPhase = 'probing' | 'unauthorized' | 'offline' | 'ready';

export function classifyServiceReadinessState(
  serviceSnapshot: BrowserServiceMatrixSnapshot | null,
  authState?: 'authorized' | 'unauthorized' | 'network_degraded' | null,
): ServiceReadinessPhase {
  if (authState === 'unauthorized') return 'unauthorized';
  if (!serviceSnapshot) return 'probing';
  let onlineBrowsers = 0;
  let readyServices = 0;
  let checkingServices = 0;
  for (const b of serviceSnapshot.browsers) {
    if (!b.online) continue;
    onlineBrowsers += 1;
    for (const s of Object.values(b.services)) {
      if (!s.enabled) continue;
      if (s.status === 'ready') readyServices += 1;
      else if (s.status === 'checking') checkingServices += 1;
    }
  }
  if (readyServices > 0) return 'ready';
  if (checkingServices > 0) return 'probing';
  return onlineBrowsers > 0 ? 'offline' : 'offline';
}

const SERVICE_STATE_QUERY_URL =
  '/api/plugins/_services/state?services=facebook,instagram,youtube,tiktok,google-lens,google-translate,ai-studio,notebooklm,colab';

export function useLibraryLiveSync(params: {
  readonly loadBootstrap: (refreshAuth?: boolean) => Promise<unknown>;
  readonly loadTasks: () => Promise<void>;
  readonly notify: (msg: string) => void;
  readonly onServiceSnapshot: (snap: BrowserServiceMatrixSnapshot) => void;
  readonly onDirectoryRefreshNeeded: () => void;
}): void {
  const { loadBootstrap, loadTasks, notify, onServiceSnapshot, onDirectoryRefreshNeeded } = params;

  useEffect(() => {
    let disposed = false;
    let startupServiceRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let mergedRefreshConsumed = false;

    const fetchServiceStateOnce = async (allowSingleFollowup: boolean) => {
      try {
        const res = await fetch(SERVICE_STATE_QUERY_URL, { credentials: 'same-origin' });
        if (disposed || !res.ok) return;
        const snap: unknown = await res.json();
        if (
          disposed ||
          !snap ||
          typeof snap !== 'object' ||
          !Array.isArray((snap as { browsers?: unknown }).browsers)
        ) {
          return;
        }
        const typedSnap = snap as BrowserServiceMatrixSnapshot;
        onServiceSnapshot(typedSnap);
        // Allow ONE merged post-startup refresh if services are still probing or haven't reported ready yet.
        // Never polls permanently, never triggers crawl/write/login/translate, and cancels cleanly on unmount.
        if (
          allowSingleFollowup &&
          !mergedRefreshConsumed &&
          classifyServiceReadinessState(typedSnap) !== 'ready'
        ) {
          mergedRefreshConsumed = true;
          startupServiceRefreshTimer = setTimeout(() => {
            startupServiceRefreshTimer = null;
            if (!disposed) {
              void fetchServiceStateOnce(false);
            }
          }, 2_500);
        }
      } catch {
        // Non-fatal read-only service status probe failure
      }
    };

    void loadBootstrap(false).catch((err) => {
      if (!disposed) {
        notify(err instanceof Error ? err.message : '初始化贴文库失败');
      }
    });
    void loadTasks();
    void fetchServiceStateOnce(true);

    let tasksTimer: ReturnType<typeof setTimeout> | null = null;
    let libraryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleTasks = () => {
      if (disposed) return;
      if (tasksTimer !== null) clearTimeout(tasksTimer);
      tasksTimer = setTimeout(() => {
        tasksTimer = null;
        if (!disposed) void loadTasks();
      }, 250);
    };
    const scheduleLibrary = (alsoTasks: boolean) => {
      if (disposed) return;
      if (alsoTasks) scheduleTasks();
      if (libraryTimer !== null) clearTimeout(libraryTimer);
      libraryTimer = setTimeout(() => {
        libraryTimer = null;
        if (disposed) return;
        void loadBootstrap(false)
          .then(() => {
            if (!disposed) onDirectoryRefreshNeeded();
          })
          .catch(() => {});
      }, 300);
    };

    const client = getClient();
    const unsub = client
      ? client.subscribeEvents(
          (ev) => {
            if (disposed) return;
            const action = classifyPluginSseEvent(ev, PLUGIN_ID);
            if (action === 'ignore') return;
            if (action === 'tasks') {
              scheduleTasks();
            } else if (action === 'preindex') {
              scheduleLibrary(true);
            } else if (action === 'library') {
              scheduleLibrary(false);
            }
          },
          { pluginId: PLUGIN_ID, topics: ['plugins'], debounceMs: 0 },
        )
      : () => {};
    return () => {
      disposed = true;
      if (startupServiceRefreshTimer !== null) clearTimeout(startupServiceRefreshTimer);
      if (tasksTimer !== null) clearTimeout(tasksTimer);
      if (libraryTimer !== null) clearTimeout(libraryTimer);
      unsub();
    };
  }, [loadBootstrap, loadTasks, notify, onServiceSnapshot, onDirectoryRefreshNeeded]);
}

export function countOnlineReadyServices(
  serviceSnapshot: BrowserServiceMatrixSnapshot | null,
): number {
  if (!serviceSnapshot) return 0;
  let ready = 0;
  for (const b of serviceSnapshot.browsers) {
    if (!b.online) continue;
    for (const s of Object.values(b.services)) {
      if (s.enabled && s.status === 'ready') ready += 1;
    }
  }
  return ready;
}

export interface WriteBatchSettlementSnapshot {
  readonly id: string;
  readonly mode: string;
  readonly status: string;
}

const SETTLED_WRITE_BATCH_STATUSES = new Set([
  'completed',
  'partial',
  'partial_failed',
  'pending_review',
]);
const ACTIVE_WRITE_BATCH_STATUSES = new Set(['previewed', 'running', 'paused']);

export function useSettledWritePostsRefresh(
  enabled: boolean,
  lightboxOpen: boolean,
  hasBatchSnapshot: boolean,
  batches: readonly WriteBatchSettlementSnapshot[],
  onRefreshPosts: () => void,
): void {
  const initializedRef = useRef(false);
  const statusByIdRef = useRef<Map<string, string>>(new Map());
  const onRefreshRef = useRef(onRefreshPosts);
  onRefreshRef.current = onRefreshPosts;

  useEffect(() => {
    if (!hasBatchSnapshot) return;
    const prevMap = statusByIdRef.current;
    if (!initializedRef.current) {
      for (const b of batches) prevMap.set(b.id, b.status);
      initializedRef.current = true;
      return;
    }
    let shouldRefresh = false;
    for (const b of batches) {
      const prevStatus = prevMap.get(b.id);
      if (SETTLED_WRITE_BATCH_STATUSES.has(b.status)) {
        const transitionedFromActive =
          prevStatus !== undefined && ACTIVE_WRITE_BATCH_STATUSES.has(prevStatus);
        const newlySettledBackfill = prevStatus === undefined && b.mode === 'targeted_backfill';
        const newlySettledWhileLightbox = prevStatus === undefined && lightboxOpen;
        if (transitionedFromActive || newlySettledBackfill || newlySettledWhileLightbox) {
          shouldRefresh = true;
        }
      }
      prevMap.set(b.id, b.status);
    }
    if (shouldRefresh && enabled) {
      onRefreshRef.current();
    }
  }, [hasBatchSnapshot, batches, enabled, lightboxOpen]);
}

export function useLibraryKeyboardShortcuts(params: {
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly previewOpen: boolean;
  readonly showMoreFilters: boolean;
  readonly showSavePreset: boolean;
  readonly showSavedFilters: boolean;
  readonly precheckOpen: boolean;
  readonly showSettings: boolean;
  readonly showTasks: boolean;
  readonly onClosePreview: () => void;
  readonly onCloseMoreFilters: () => void;
  readonly onCloseSavePreset: () => void;
  readonly onCloseSavedFilters: () => void;
  readonly onClosePrecheck: () => void;
  readonly onCloseSettings: () => void;
  readonly onCloseTasks: () => void;
}): void {
  const {
    searchInputRef,
    previewOpen,
    showMoreFilters,
    showSavePreset,
    showSavedFilters,
    precheckOpen,
    showSettings,
    showTasks,
    onClosePreview,
    onCloseMoreFilters,
    onCloseSavePreset,
    onCloseSavedFilters,
    onClosePrecheck,
    onCloseSettings,
    onCloseTasks,
  } = params;

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (previewOpen) {
          onClosePreview();
          return;
        }
        if (showMoreFilters) {
          onCloseMoreFilters();
          return;
        }
        if (showSavePreset) {
          onCloseSavePreset();
          return;
        }
        if (showSavedFilters) {
          onCloseSavedFilters();
          return;
        }
        if (precheckOpen) {
          onClosePrecheck();
          return;
        }
        if (showSettings) {
          onCloseSettings();
          return;
        }
        if (showTasks) {
          onCloseTasks();
          return;
        }
      }
      if (
        ev.key === '/' &&
        !previewOpen &&
        !showMoreFilters &&
        !showSavePreset &&
        !showSavedFilters &&
        !precheckOpen &&
        !showSettings &&
        !showTasks
      ) {
        const tag = (ev.target as HTMLElement | null)?.tagName ?? '';
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
          ev.preventDefault();
          searchInputRef.current?.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    searchInputRef,
    previewOpen,
    showMoreFilters,
    showSavePreset,
    showSavedFilters,
    precheckOpen,
    showSettings,
    showTasks,
    onClosePreview,
    onCloseMoreFilters,
    onCloseSavePreset,
    onCloseSavedFilters,
    onClosePrecheck,
    onCloseSettings,
    onCloseTasks,
  ]);
}
