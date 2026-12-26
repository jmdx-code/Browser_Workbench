// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import { registerLibraryRoutes } from '../plugins/post-exporter/server/library-routes.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertDirectoryPageInput,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import {
  LibraryRequestMetricsTracker,
  PostLibrarySyncService,
} from '../plugins/post-exporter/server/library-sync.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import {
  LibraryColumnMappingSchema,
  RowPrecheckRequestSchema,
} from '../plugins/post-exporter/server/library-types.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import { RowBackfillModal } from '../plugins/post-exporter/ui/library-backfill-modal.js';
import { LibraryBottomBar } from '../plugins/post-exporter/ui/library-bottom-bar.js';
import { LibraryQuickImportModal } from '../plugins/post-exporter/ui/library-quick-import-modal.js';
import { useLibraryGroupsAndImport } from '../plugins/post-exporter/ui/use-library-groups-and-import.js';
import type {
  LibraryDirectoryRecord,
  LibraryDockSummary,
  LibraryPageRecord as UiPageRecord,
} from '../plugins/post-exporter/ui/library-api.js';
import type { LibraryImportPresetRecord } from '../plugins/post-exporter/ui/library-group-import-api.js';
import type { Stage2ASandboxStatus } from '../plugins/post-exporter/ui/library-write-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RouteHandler = (req: {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string | undefined>;
  readonly body: unknown;
}) => Promise<unknown> | unknown;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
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

async function flush(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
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
  delete (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
});

function openTempSqlite() {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'wb-gate2-s2-reg-'));
  const dbPath = path.join(tmpDir, 'plugin.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  const db = raw as unknown as PluginSqliteDatabase;
  return {
    tmpDir,
    db,
    cleanup: () => {
      try {
        raw.close();
      } catch {
        // ignore
      }
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makePageInput(rowNumber: number, slug: string): UpsertDirectoryPageInput {
  return {
    sheetRowNumber: rowNumber,
    platform: 'facebook',
    pageName: `Page_${slug}`,
    pageNameZh: `专页_${slug}`,
    pageUrl: `https://www.facebook.com/${slug}`,
    canonicalPageKey: `facebook:${slug}`,
    avatarUrl: '',
    followersRaw: '10k',
    followersCount: 10000,
    faction: '',
    pageType: '图文',
    subSheetUrl: `https://docs.google.com/spreadsheets/d/SUB_${slug}/edit#gid=0`,
    subSheetSpreadsheetId: `SUB_${slug}`,
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: `SUB_${slug}:0:贴文库`,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '',
    masterPostCount: 10,
    masterPostCountRaw: '10',
    reviewNotes: '',
  };
}

function makePostInput(
  overrides: Partial<UpsertSubSheetPostInput> & {
    readonly sheetRowNumber: number;
    readonly postId: string;
  },
): UpsertSubSheetPostInput {
  return {
    sheetRowNumber: overrides.sheetRowNumber,
    platform: overrides.platform ?? 'facebook',
    postId: overrides.postId,
    canonicalPostKey: `pid:${overrides.platform ?? 'facebook'}:${overrides.postId}`,
    postUrl: overrides.postUrl ?? `https://www.facebook.com/posts/${overrides.postId}`,
    publishedAtText: overrides.publishedAtText ?? '2026-12-20',
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : new Date(2026, 11, 20, 12, 0, 0, 0).getTime(),
    imageUrl: overrides.imageUrl ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 100,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 5,
    sharesCount: overrides.sharesCount ?? null,
    viewsCount: overrides.viewsCount ?? null,
    contentText: overrides.contentText ?? `orig ${overrides.postId}`,
    contentTextZh: overrides.contentTextZh ?? `中文 ${overrides.postId}`,
    ocrText: overrides.ocrText ?? '',
    ocrTextZh: overrides.ocrTextZh ?? '',
    audioText: overrides.audioText ?? '',
    audioTextZh: overrides.audioTextZh ?? '',
    postType: overrides.postType ?? 'photo',
    originType: overrides.originType ?? '',
    editedStatus: overrides.editedStatus ?? '',
    authorId: overrides.authorId ?? '',
    topicCategory: overrides.topicCategory ?? '',
    reviewNotes: overrides.reviewNotes ?? '',
    audioState: overrides.audioState ?? 'missing',
    hasZhCopy: overrides.hasZhCopy ?? true,
    rowFingerprint:
      overrides.rowFingerprint ?? `fp_${overrides.postId}_${overrides.sheetRowNumber}`,
  };
}

function makeUiPage(overrides: Partial<UiPageRecord> = {}): UiPageRecord {
  return {
    id: 'pg_1',
    accountScope: 'scope_1',
    directoryId: 'dir_1',
    sheetRowNumber: 2,
    platform: 'facebook',
    pageName: 'TestPage',
    pageNameZh: '测试专页',
    pageUrl: 'https://www.facebook.com/testpage',
    canonicalPageKey: 'facebook:testpage',
    avatarUrl: '',
    hasAvatar: false,
    followersRaw: '10K',
    followersCount: 10000,
    faction: '',
    pageType: '',
    subSheetUrl: 'https://docs.google.com/spreadsheets/d/SUB_1/edit#gid=0',
    subSheetSpreadsheetId: 'SUB_1',
    subSheetGid: 0,
    subSheetTitle: '贴文库',
    subBindingSignature: 'SUB_1:0:贴文库',
    bindingGeneration: 1,
    rating: '',
    notes: '',
    collector: '',
    masterLastExportDate: '',
    masterPostCount: null,
    masterPostCountRaw: '',
    reviewNotes: '',
    lastSheetSyncedAtMs: 1_765_000_000_000,
    lastCrawlSucceededAtMs: 1_765_000_000_000,
    subLastSyncedAtMs: 1_765_000_000_000,
    subLastSyncError: null,
    subIndexedState: 'indexed',
    cachedPostCount: 1,
    cachedUniquePostCount: 1,
    duplicateRowCount: 0,
    latestPostPublishedAtIso: '2026-12-20T00:00:00Z',
    latestPostPublishedAtMs: 1_765_324_800_000,
    missingAudioCount: 0,
    missingZhCount: 0,
    medianLikes: 100,
    medianLikesSampleCount: 5,
    updatedAtMs: 1_765_000_000_000,
    ...overrides,
  };
}

const WRITABLE_SANDBOX: Stage2ASandboxStatus = {
  enabled: true,
  activeDirectoryWritable: true,
  badgeLabel: '测试副本',
  reason: null,
  allowedSubSheetsCount: 1,
  masterSpreadsheetIdMasked: 'M***',
  masterSheetGid: 0,
};

describe('Gate 2 Shard 2 Regressions', () => {
  it('REG-1: /library/precheck & RowBackfillModal preserve ocr/all fieldGroup so photo posts missing OCR are counted as actionable', async () => {
    const { tmpDir, db, cleanup } = openTempSqlite();
    try {
      const store = new PostLibraryStore(db);
      const email = 'reg1@example.com';
      const scope = computeAccountScopeHash(email);
      const colMap = LibraryColumnMappingSchema.parse({});
      const dir = store.upsertDirectory({
        accountScope: scope,
        name: 'Reg1',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit#gid=0',
        spreadsheetId: 'M1',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: colMap,
      });
      store.replaceDirectoryPages({
        accountScope: scope,
        directoryId: dir.id,
        spreadsheetId: 'M1',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: colMap,
        syncedAtMs: Date.now(),
        pages: [makePageInput(2, 'ocr_gap')],
      });
      const dbPage = store.listPages({ accountScope: scope, directoryId: dir.id })[0];
      expect(dbPage).toBeTruthy();
      if (!dbPage) return;

      const seeded = store.replacePagePosts({
        guard: {
          accountScope: scope,
          directoryId: dir.id,
          pageId: dbPage.id,
          subSheetSpreadsheetId: dbPage.subSheetSpreadsheetId,
          subSheetGid: dbPage.subSheetGid,
          subBindingSignature: dbPage.subBindingSignature,
          bindingGeneration: dbPage.bindingGeneration,
        },
        subSpreadsheetId: dbPage.subSheetSpreadsheetId,
        subSheetGid: dbPage.subSheetGid,
        subSheetTitle: dbPage.subSheetTitle,
        posts: [
          makePostInput({
            sheetRowNumber: 2,
            postId: 'photo_missing_ocr',
            postType: 'photo',
            audioState: 'not_applicable',
            contentText: 'Hello photo',
            contentTextZh: '你好图片',
            hasZhCopy: true,
            imageUrl: 'https://example.com/pic.jpg',
            ocrText: '',
            ocrTextZh: '',
          }),
        ],
        syncedAtMs: Date.now(),
      });
      expect(seeded.committed).toBe(true);
      const post = store.getAllPostsForPage(scope, dbPage.id)[0];
      expect(post).toBeTruthy();
      if (!post) return;

      // Backend schema must accept 'ocr' and 'all' directly (SPEC §1.2.2 / §1.5.1)
      expect(
        RowPrecheckRequestSchema.safeParse({
          pageId: dbPage.id,
          mode: 'selected',
          selectedPostRowIds: [post.id],
          rowSpec: '',
          fieldGroup: 'ocr',
        }).success,
      ).toBe(true);
      expect(
        RowPrecheckRequestSchema.safeParse({
          pageId: dbPage.id,
          mode: 'selected',
          selectedPostRowIds: [post.id],
          rowSpec: '',
          fieldGroup: 'all',
        }).success,
      ).toBe(true);

      const routes = new Map<string, RouteHandler>();
      const hostBase = {
        pluginId: 'post-exporter',
        pluginVersion: '1.3.0',
        dataDir: tmpDir,
        signal: new AbortController().signal,
        log: () => {},
        events: { emit: () => {} },
        http: {
          registerRoute: (method: string, routePath: string, handler: (req: never) => unknown) => {
            routes.set(`${method.toUpperCase()} ${routePath}`, handler as RouteHandler);
          },
        },
        storage: { openSqlite: () => db },
        googleSheets: {
          status: async () => ({ authorized: true, authorizedEmail: email, lastError: null }),
        },
      } as unknown as PluginHostSdk;
      const metrics = new LibraryRequestMetricsTracker();
      registerLibraryRoutes({
        host: hostBase,
        libraryStore: store,
        syncService: new PostLibrarySyncService(hostBase, store, metrics),
        thumbProxy: new LibraryThumbProxy(tmpDir, metrics),
        metrics,
        legacyStore: new PostExporterStore(db),
        isLegacyRunning: () => false,
      });

      const precheckPayloads: Array<{ fieldGroup?: string }> = [];
      (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
        get: async (_pid: string, subPath: string) => {
          if (subPath === '/ai-studio/models') {
            return { ok: true, defaultModelId: 'gemini-2.5-flash', models: [] };
          }
          return { ok: true };
        },
        post: async (_pid: string, subPath: string, body?: unknown) => {
          if (subPath === '/library/precheck') {
            precheckPayloads.push((body ?? {}) as { fieldGroup?: string });
            const handler = routes.get('POST /library/precheck');
            if (!handler) throw new Error('missing /library/precheck');
            return handler({ method: 'POST', path: '/library/precheck', query: {}, body });
          }
          return { ok: true };
        },
        onHostContext: () => () => {},
        toast: vi.fn(),
        subscribeEvents: () => () => {},
        copyText: async () => {},
      };

      const host = mount(
        <RowBackfillModal
          page={makeUiPage({ id: dbPage.id, directoryId: dir.id })}
          initialMode="selected"
          initialFieldGroup="ocr"
          selectedPostRowIds={[post.id]}
          sandbox={WRITABLE_SANDBOX}
          onClose={() => {}}
          onSwitchToLegacy={() => {}}
        />,
      );

      await act(async () => {
        await new Promise((r) => setTimeout(r, 220));
      });
      await flush(5);

      expect(precheckPayloads.at(-1)?.fieldGroup).toBe('ocr');
      expect(host.querySelector('[data-testid="pl-precheck-summary"]')?.textContent).toContain(
        '可更新 1 条',
      );
    } finally {
      cleanup();
    }
  });

  it('REG-2: applying history_deep preset in LibraryQuickImportModal populates valid YYYY-MM-DD dateFrom/dateTo instead of empty strings', async () => {
    const historyPreset: LibraryImportPresetRecord = {
      id: 'p_history',
      accountScope: 's1',
      directoryId: 'dir_1',
      name: '历史深挖',
      presetKind: 'history_deep',
      isBuiltin: true,
      config: {
        recentDays: 30,
        maxCount: 200,
        minLikes: 100,
        historyBackfillMode: true,
        translateWithAiOnly: false,
        autoTriggerBackfill: false,
        minLikesForAudio: 0,
        fieldGroup: 'all',
        audioProvider: 'prod_colab_notebooklm',
        translationProvider: 'prod_ai_studio',
        ocrProvider: 'prod_google_lens',
        aiStudioModelId: '',
        aiStudioThinkingLevel: 'Low',
        skipVideoCoverOcrWhenAudioEnabled: true,
        autoCreateUnlinked: true,
      },
      createdAtMs: 3,
      updatedAtMs: 3,
    };

    const previewPayloads: Array<{ dateFrom?: string; dateTo?: string }> = [];

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: async (_pid: string, subPath: string) => {
        if (subPath.startsWith('/library/import-presets')) {
          return { ok: true, presets: [historyPreset] };
        }
        if (subPath.startsWith('/library/groups')) {
          return { ok: true, groups: [], checkByPageId: {} };
        }
        if (subPath.startsWith('/library/quick-import/jobs')) {
          return { ok: true, jobs: [], serverNowMs: Date.now() };
        }
        return { ok: true };
      },
      post: async (_pid: string, subPath: string, body?: unknown) => {
        if (subPath === '/library/quick-import/preview') {
          previewPayloads.push((body ?? {}) as { dateFrom?: string; dateTo?: string });
          return {
            ok: true,
            job: {
              id: 'qj_hist',
              accountScope: 's1',
              directoryId: 'dir_1',
              mode: 'manual_selection',
              status: 'previewed',
              recentDays: 30,
              maxCount: 200,
              historyBackfillMode: true,
              dateFrom: (body as { dateFrom?: string })?.dateFrom ?? '',
              dateTo: (body as { dateTo?: string })?.dateTo ?? '',
              members: [],
              summary: {
                executableCount: 0,
                plannedAppendTotal: 0,
                confirmedAppendTotal: 0,
                completedCount: 0,
                failedCount: 0,
                conflictCount: 0,
              },
              optionsFingerprint: 'fp',
              confirmedAtMs: null,
              createdAtMs: 1,
              updatedAtMs: 1,
            },
          };
        }
        return { ok: true };
      },
      onHostContext: () => () => {},
      toast: vi.fn(),
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    function QiHarness() {
      const ctrl = useLibraryGroupsAndImport({
        accountScopePrefix: 's1',
        activeDirId: 'dir_1',
        dirPages: [makeUiPage()],
        sandboxWritable: true,
        onNotify: () => {},
        onRefreshAfterWrite: () => {},
      });
      return (
        <div>
          <button
            type="button"
            data-testid="open-qi-reg2"
            onClick={() =>
              ctrl.openQuickImportModal({
                mode: 'manual_selection',
                title: '导新',
                pageIds: ['pg_1'],
                targetCountHint: 1,
              })
            }
          >
            open
          </button>
          {ctrl.quickImportModal ? (
            <LibraryQuickImportModal
              sandboxWritable={true}
              directoryId={ctrl.quickImportModal.directoryId}
              mode={ctrl.quickImportModal.mode}
              title={ctrl.quickImportModal.title}
              targetPageIds={ctrl.quickImportModal.pageIds}
              targetCountHint={ctrl.quickImportModal.targetCountHint}
              hiddenSelectedCount={0}
              gapWarningSummary={null}
              recentDays={ctrl.quickImportModal.recentDays}
              maxCount={ctrl.quickImportModal.maxCount}
              rangeMode={ctrl.quickImportModal.rangeMode}
              dateFrom={ctrl.quickImportModal.dateFrom}
              dateTo={ctrl.quickImportModal.dateTo}
              minLikes={ctrl.quickImportModal.minLikes}
              translateWithAiOnly={ctrl.quickImportModal.translateWithAiOnly}
              aiStudioModelId={ctrl.quickImportModal.aiStudioModelId}
              aiStudioThinkingLevel={ctrl.quickImportModal.aiStudioThinkingLevel}
              autoTriggerBackfill={ctrl.quickImportModal.autoTriggerBackfill}
              backfillFieldGroup={ctrl.quickImportModal.backfillFieldGroup}
              minLikesForAudio={ctrl.quickImportModal.minLikesForAudio}
              job={ctrl.quickImportModal.job}
              previewing={ctrl.quickImportModal.previewing}
              confirming={ctrl.quickImportModal.confirming}
              error={ctrl.quickImportModal.error}
              onChangeScope={ctrl.handleChangeQuickImportScope}
              onChangeHistoryOptions={ctrl.handleChangeQuickImportHistoryOptions}
              onGeneratePlan={ctrl.handleGeneratePlan}
              onStopPreview={ctrl.handleStopPreview}
              onConfirmImport={ctrl.handleConfirmImport}
              onOpenGroupResults={() => {}}
              onOpenTasks={() => {}}
              onClose={() => void ctrl.closeQuickImportModal()}
            />
          ) : null}
        </div>
      );
    }

    const host = mount(<QiHarness />);
    await flush(5);
    await click(host.querySelector('[data-testid="open-qi-reg2"]'));
    await flush(5);

    await click(host.querySelector('[data-testid="pl-qi-preset-pill-history_deep"]'));
    await flush(4);
    await click(host.querySelector('[data-testid="pl-qi-generate-plan-btn"]'));
    await flush(5);

    expect(previewPayloads.length).toBe(1);
    expect(previewPayloads[0]?.dateFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(previewPayloads[0]?.dateTo).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('REG-3: LibraryBottomBar ignores stale directory dock-summary responses when activeDirectory switches before completion', async () => {
    let resolveDirA: ((v: LibraryDockSummary) => void) | null = null;
    let resolveDirB: ((v: LibraryDockSummary) => void) | null = null;

    const makeDock = (label: string, lensCount: number): LibraryDockSummary => ({
      ok: true,
      running: true,
      activeKind: 'backfill',
      activeStages: ['ocr'],
      activeTaskLabel: label,
      activeGroupJobId: null,
      activeWriteBatchId: null,
      activeBackfillBatchId: 'bf_1',
      activeLegacyJobId: null,
      crawl: { pagesDone: 0, pagesTotal: 0, postsCaptured: 0 },
      ocr: { done: 1, total: 5 },
      audio: { done: 0, total: 0 },
      translation: { done: 0, total: 0 },
      write: { done: 0, total: 0, chunksDone: 0, chunksTotal: 0 },
      waitingReason: null,
      waitingService: null,
      waitingSinceMs: null,
      nextRetryAtMs: null,
      cooldownRemainingSec: null,
      carriers: { googleLens: lensCount, colab: 0, notebooklm: 0, aiStudio: 0 },
      updatedAtMs: Date.now(),
    });

    (window as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient = {
      get: (_pid: string, subPath: string) => {
        if (subPath.includes('dir_A')) {
          return new Promise<LibraryDockSummary>((resolve) => {
            resolveDirA = resolve;
          });
        }
        if (subPath.includes('dir_B')) {
          return new Promise<LibraryDockSummary>((resolve) => {
            resolveDirB = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      },
      post: async () => ({ ok: true }),
      onHostContext: () => () => {},
      toast: vi.fn(),
      subscribeEvents: () => () => {},
      copyText: async () => {},
    };

    const makeDir = (id: string): LibraryDirectoryRecord => ({
      id,
      accountScope: 's1',
      name: id,
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/M1/edit#gid=0',
      spreadsheetId: 'M1',
      sheetGid: 0,
      sheetName: '目录',
      columnMapping: {
        targetUrlHeader: '',
        targetNameHeader: '',
        targetNameZhHeader: '',
        platformHeader: '',
        avatarHeader: '',
        followersHeader: '',
        factionHeader: '',
        pageTypeHeader: '',
        subSheetLinkHeader: '',
        ratingHeader: '',
        notesHeader: '',
        collectorHeader: '',
        lastExportDateHeader: '',
        postCountHeader: '',
        reviewNotesHeader: '',
      },
      lastSyncedAtMs: null,
      lastSyncError: null,
      pageCount: 1,
      linkedPageCount: 1,
      pendingReadPageCount: 0,
      unlinkedPageCount: 0,
      indexedPageCount: 1,
      totalCachedPosts: 10,
      unresolvedBookmarkCount: 0,
      isActive: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    });

    const host = mount(
      <LibraryBottomBar
        activeDirectory={makeDir('dir_A')}
        preIndex={null}
        activeWriteBatch={null}
        latestNewlyAddedBatch={null}
        activeLegacyTaskCount={0}
        activeLegacyStageSummary={null}
        pendingIssueCount={0}
        metrics={null}
        toastMsg={null}
        onPauseWriteBatch={() => {}}
        onOpenNewlyAdded={() => {}}
        onOpenTasks={() => {}}
      />,
    );
    await flush(3);

    act(() => {
      activeRoot?.render(
        <LibraryBottomBar
          activeDirectory={makeDir('dir_B')}
          preIndex={null}
          activeWriteBatch={null}
          latestNewlyAddedBatch={null}
          activeLegacyTaskCount={0}
          activeLegacyStageSummary={null}
          pendingIssueCount={0}
          metrics={null}
          toastMsg={null}
          onPauseWriteBatch={() => {}}
          onOpenNewlyAdded={() => {}}
          onOpenTasks={() => {}}
        />,
      );
    });
    await flush(3);

    await act(async () => {
      resolveDirB?.(makeDock('Task_B_Correct', 5));
      await Promise.resolve();
    });
    await flush(3);
    expect(host.textContent).toContain('Task_B_Correct');

    await act(async () => {
      resolveDirA?.(makeDock('Task_A_Stale', 1));
      await Promise.resolve();
    });
    await flush(3);

    expect(host.textContent).toContain('Task_B_Correct');
    expect(host.textContent).not.toContain('Task_A_Stale');
    expect(host.querySelector('[data-testid="pl-footer-carriers"]')?.textContent).toBe(
      '载体：Lens 5 · Colab 0 · AI 0',
    );
  });
});
