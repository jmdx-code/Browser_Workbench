import type React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  LibraryBootstrapPayload,
  LibraryDirectoryRecord,
  LibraryPageRecord,
  LibraryPostRecord,
} from '../../plugins/post-exporter/ui/library-api.js';
import { SHARED_SERVICES } from '../../plugins/post-exporter/ui/types.js';
import type { BrowserServiceMatrixSnapshot } from '../../src/shared/plugin-sdk.js';

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

export function mount(element: React.ReactElement): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  activeHost = host;
  activeRoot = root;
  act(() => {
    root.render(element);
  });
  return host;
}

export function cleanupMountedUi(): void {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeHost) {
    activeHost.remove();
    activeHost = null;
  }
  window.localStorage.clear();
  delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
}

export async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw Error('Expected clickable DOM element, received null/undefined');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

export function setInputValue(
  el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null,
  value: string,
): void {
  if (!el) throw Error('Expected input/select/textarea element, received null');
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
    if (!(el instanceof HTMLSelectElement)) {
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
}

export function makeSnapshot(
  browsers: ReadonlyArray<{
    readonly profileId: string;
    readonly online?: boolean;
    readonly ready?: readonly string[];
    readonly enabled?: readonly string[];
  }>,
): BrowserServiceMatrixSnapshot {
  const now = Date.now();
  return {
    updatedAtMs: now,
    browsers: browsers.map((b) => {
      const readySet = new Set(b.ready ?? []);
      const enabledSet = new Set([...(b.enabled ?? []), ...readySet]);
      const services: Record<
        string,
        {
          profileId: string;
          serviceId: string;
          enabled: boolean;
          status: 'idle' | 'starting' | 'ready' | 'error';
          updatedAtMs: number;
        }
      > = {};
      for (const sid of SHARED_SERVICES) {
        const key = String(sid);
        const isReady = readySet.has(key);
        const isEnabled = enabledSet.has(key);
        services[key] = {
          profileId: b.profileId,
          serviceId: sid,
          enabled: isEnabled,
          status: isReady ? 'ready' : 'idle',
          updatedAtMs: now,
        };
      }
      return {
        profileId: b.profileId,
        displayName: b.profileId,
        alias: b.profileId,
        online: b.online ?? true,
        supportsTabWorkers: true,
        services,
      };
    }),
  };
}

export function makeLibraryPost(overrides: Partial<LibraryPostRecord> = {}): LibraryPostRecord {
  return {
    id: overrides.id ?? 'src_post_1',
    accountScope: 'scope_v3',
    directoryId: overrides.directoryId ?? 'dir_1',
    pageId: overrides.pageId ?? 'pg_1',
    subSpreadsheetId: 'SUB_1',
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: 'SUB_1:0',
    sheetRowNumber: overrides.sheetRowNumber ?? 2,
    platform: overrides.platform ?? 'facebook',
    postId: overrides.postId ?? 'FB_1001',
    canonicalPostKey: 'pid:facebook:FB_1001',
    identityKind: 'exact_id',
    matchStatus: 'unique',
    postUrl: 'https://www.facebook.com/page1/posts/1001',
    publishedAtText: '2026-12-20',
    publishedAtEpochMs: Date.parse('2026-12-20T08:00:00.000Z'),
    imageUrl: 'https://img.example.com/p1.jpg',
    hasThumb: true,
    likesCount: overrides.likesCount ?? 2500,
    commentsCount: 25,
    sharesCount: 10,
    viewsCount: null,
    contentText: 'Burmese source copy',
    contentTextZh: overrides.contentTextZh ?? '高赞中文爆款文案内容',
    ocrText: '',
    ocrTextZh: '',
    audioText: '',
    audioTextZh: overrides.audioTextZh ?? '口播中文金句',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'pg_1',
    topicCategory: '',
    reviewNotes: '',
    audioState: 'ready',
    hasZhCopy: true,
    isDuplicateRow: false,
    duplicateGroupSize: 1,
    rowFingerprint: 'fp_1',
    updatedAtMs: 1_765_000_000_000,
    bookmarked: overrides.bookmarked ?? false,
    pageName: overrides.pageName ?? '测试专页',
    pageNameZh: overrides.pageNameZh ?? '测试专页',
    pageHasAvatar: false,
    isRead: overrides.isRead ?? false,
    readAtMs: overrides.readAtMs ?? null,
    directoryName: overrides.directoryName ?? '目录主库',
    directoryKind: overrides.directoryKind ?? 'directory',
    ...overrides,
  };
}

export function makeLibraryPage(overrides: Partial<LibraryPageRecord> = {}): LibraryPageRecord {
  return {
    id: overrides.id ?? 'pg_1',
    accountScope: 'scope_v3',
    directoryId: overrides.directoryId ?? 'dir_1',
    sheetRowNumber: 2,
    platform: 'facebook',
    pageName: '测试专页',
    pageNameZh: '测试专页',
    pageUrl: 'https://www.facebook.com/page1',
    canonicalPageKey: 'facebook:page1',
    avatarUrl: '',
    hasAvatar: false,
    followersRaw: '10K',
    followersCount: 10_000,
    faction: '',
    pageType: '',
    subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=0',
    subSheetSpreadsheetId: 'SUB_1',
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: 'SUB_1:0',
    bindingGeneration: 1,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '',
    masterPostCount: 10,
    masterPostCountRaw: '10',
    reviewNotes: '',
    lastSheetSyncedAtMs: 1_765_000_000_000,
    lastCrawlSucceededAtMs: 1_765_000_000_000,
    subLastSyncedAtMs: 1_765_000_000_000,
    subLastSyncError: null,
    subIndexedState: 'indexed',
    cachedPostCount: 2,
    cachedUniquePostCount: 2,
    duplicateRowCount: 0,
    latestPostPublishedAtIso: '2026-12-20T08:00:00.000Z',
    latestPostPublishedAtMs: 1_765_324_800_000,
    missingAudioCount: 0,
    missingZhCount: 0,
    medianLikes: 500,
    medianLikesSampleCount: 5,
    updatedAtMs: 1_765_000_000_000,
    ...overrides,
  };
}

export function makeBootstrapPayload(
  directories: readonly LibraryDirectoryRecord[],
  activeDirectoryId: string | null,
): LibraryBootstrapPayload {
  return {
    readOnlyPhase: true,
    authState: 'authorized',
    authorizedEmailMasked: 'v3***@example.com',
    accountScopePrefix: 'scope_v3',
    authError: null,
    directories: [...directories],
    activeDirectoryId,
    candidates: [],
    recentPages: [],
    unresolvedBookmarks: [],
    followedPageIds: [],
    savedFilters: [],
    lastReadingSession: null,
    preIndexStatus: {
      running: false,
      directoryId: null,
      totalTargetPages: 0,
      processedPages: 0,
      succeededPages: 0,
      failedPages: 0,
      currentPageName: null,
      lastError: null,
      updatedAtMs: 0,
    },
    metrics: {
      sessionStartedAtMs: Date.now(),
      sheetsReadRequests: 0,
      sheetsWriteRequests: 0,
      driveRequests: 0,
      exportRequests: 0,
      thumbUpstreamFetches: 0,
      thumbCacheHits: 0,
      recentEvents: [],
    },
  };
}
