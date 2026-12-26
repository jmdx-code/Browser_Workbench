import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ExportEnrichOptionsSchema,
  type ExportJobRecord,
} from '../../plugins/post-exporter/server/types.js';
import type {
  BrowserServiceEntry,
  BrowserServiceId,
  BrowserServiceMatrixBrowser,
  PluginHostSdk,
  PluginHttpHandler,
  PluginProfileSummary,
  PluginSqliteDatabase,
  PluginTabWorkerEnsureOptions,
  PluginTabWorkerHandle,
  PostPlatform,
  UnifiedPostRecord,
} from '../../src/shared/plugin-sdk.js';

export const ALL_SOCIAL_PLATFORMS: readonly PostPlatform[] = [
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
];

export function createTempSqlite(): {
  readonly dir: string;
  readonly db: PluginSqliteDatabase;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-pe-hotjoin-'));
  const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
  raw.exec('PRAGMA journal_mode = WAL;');
  const db: PluginSqliteDatabase = {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params) => {
          const info = stmt.run(...(params as Array<string | number | null | Uint8Array>));
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
        },
        get: (...params) =>
          stmt.get(...(params as Array<string | number | null | Uint8Array>)) as
            Record<string, unknown> | undefined,
        all: (...params) =>
          stmt.all(...(params as Array<string | number | null | Uint8Array>)) as Array<
            Record<string, unknown>
          >,
      };
    },
    close: () => raw.close(),
  };
  return {
    dir,
    db,
    cleanup: () => {
      try {
        raw.close();
      } catch {
        // ignore close errors during teardown
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function makeFakePost(overrides?: Partial<UnifiedPostRecord>): UnifiedPostRecord {
  return {
    platform: 'facebook',
    postId: `post_${Math.random().toString(36).slice(2, 10)}`,
    postUrl: 'https://www.facebook.com/page/posts/1001',
    publishedAtIso: '2026-12-20T08:00:00.000Z',
    publishedAtEpochMs: Date.parse('2026-12-20T08:00:00.000Z'),
    imageUrls: [],
    hostedImageUrl: null,
    likesCount: 88,
    commentsCount: 5,
    sharesCount: 2,
    viewsCount: null,
    contentText: 'Sample post text',
    contentTextTranslated: '',
    ocrText: '',
    ocrTextTranslated: '',
    audioText: '',
    audioTextTranslated: '',
    postType: '图文',
    originType: '原创贴',
    editedStatus: '无法识别',
    authorId: 'author_1',
    authorName: 'Page One',
    sourceType: 'profile',
    sourceUrl: 'https://www.facebook.com/page1',
    rawPacketSource: 'test-fixture',
    capturedAtMs: Date.now(),
    ...overrides,
  };
}

interface MutableCarrierProfile {
  readonly id: string;
  online: boolean;
  readyForTasks: boolean;
  supportsTabWorkers: boolean;
  supportsAgentBrowser: boolean;
  enabledPlatforms: Set<PostPlatform>;
}

export interface HotjoinHarnessOptions {
  readonly dataDir: string;
  readonly db: PluginSqliteDatabase;
  readonly maxConcurrency?: number;
  readonly initialProfiles?: ReadonlyArray<{
    readonly id: string;
    readonly online?: boolean;
    readonly supportsTabWorkers?: boolean;
    readonly platforms?: readonly PostPlatform[];
  }>;
  readonly sheetsData?: Readonly<Record<string, string[][]>>;
  readonly onBatchUpdate?: (
    spreadsheetId: string,
    sheetName: string,
    updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
  ) => void;
}

export function createHotjoinHostHarness(options: HotjoinHarnessOptions) {
  const ctrl = new AbortController();
  const routes = new Map<string, PluginHttpHandler>();
  const emittedEvents: string[] = [];
  const reservedLegacy = new Set<string>();
  const reserveCalls: string[][] = [];
  const releaseCalls: string[][] = [];
  const getReadyCalls: string[] = [];
  const profileMap = new Map<string, MutableCarrierProfile>();
  let concurrency = options.maxConcurrency ?? 3;
  let participant:
    | {
        isProfileRunning(profileId: string): boolean | Promise<boolean>;
        hasActiveExecution(): boolean | Promise<boolean>;
        stopProfiles?(profileIds: readonly string[]): Promise<void>;
      }
    | undefined;

  for (const spec of options.initialProfiles ?? []) {
    profileMap.set(spec.id, {
      id: spec.id,
      online: spec.online ?? true,
      readyForTasks: spec.online ?? true,
      supportsTabWorkers: spec.supportsTabWorkers ?? true,
      supportsAgentBrowser: true,
      enabledPlatforms: new Set(spec.platforms ?? []),
    });
  }

  const setProfilePlatforms = (profileId: string, platforms: readonly PostPlatform[]): void => {
    const existing = profileMap.get(profileId);
    if (existing) {
      existing.enabledPlatforms = new Set(platforms);
      return;
    }
    profileMap.set(profileId, {
      id: profileId,
      online: true,
      readyForTasks: true,
      supportsTabWorkers: true,
      supportsAgentBrowser: true,
      enabledPlatforms: new Set(platforms),
    });
  };

  const setProfileOnline = (profileId: string, online: boolean): void => {
    const existing = profileMap.get(profileId);
    if (existing) {
      existing.online = online;
      existing.readyForTasks = online;
    }
  };

  const buildProfilesList = (): PluginProfileSummary[] =>
    [...profileMap.values()].map((p) => ({
      id: p.id,
      displayName: p.id,
      alias: p.id,
      browserName: 'Chrome',
      groupId: null,
      online: p.online,
      readyForTasks: p.readyForTasks,
      supportsAgentBrowser: p.supportsAgentBrowser,
      supportsTabWorkers: p.supportsTabWorkers,
      account: { state: 'LOGGED_IN', id: null, name: null, identityType: null },
    }));

  const buildServiceSnapshot = (serviceIds?: readonly BrowserServiceId[]) => {
    const requested = serviceIds && serviceIds.length > 0 ? serviceIds : ALL_SOCIAL_PLATFORMS;
    const now = Date.now();
    const browsers: BrowserServiceMatrixBrowser[] = [...profileMap.values()].map((p) => {
      const services: Record<string, BrowserServiceEntry> = {};
      for (const svc of requested) {
        const isPlat =
          svc === 'facebook' || svc === 'instagram' || svc === 'youtube' || svc === 'tiktok';
        const enabled = isPlat && p.enabledPlatforms.has(svc);
        services[String(svc)] = {
          profileId: p.id,
          serviceId: svc,
          enabled,
          status: p.online && enabled ? 'ready' : 'idle',
          updatedAtMs: now,
        };
      }
      return {
        profileId: p.id,
        displayName: p.id,
        alias: p.id,
        online: p.online,
        supportsTabWorkers: p.supportsTabWorkers,
        services,
      };
    });
    return { browsers, updatedAtMs: now };
  };

  const host: PluginHostSdk = {
    pluginId: 'post-exporter',
    pluginVersion: '1.5.0',
    dataDir: options.dataDir,
    signal: ctrl.signal,
    log: () => {},
    storage: {
      openSqlite: () => options.db,
    },
    events: {
      emit: (reason?: string) => {
        emittedEvents.push(reason ?? 'updated');
      },
    },
    http: {
      registerRoute: (method, subPath, handler) => {
        routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      },
    },
    capabilities: {
      register: () => {},
      invoke: async () => ({}),
      list: () => [],
    },
    execution: {
      setParticipant: (p) => {
        participant = p;
      },
    },
    profiles: {
      list: async () => buildProfilesList(),
    },
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async (serviceIds) => buildServiceSnapshot(serviceIds),
      getReadyProfileIds: async (serviceId) => {
        getReadyCalls.push(String(serviceId));
        return [...profileMap.values()]
          .filter(
            (p) =>
              p.online &&
              (serviceId === 'facebook' ||
                serviceId === 'instagram' ||
                serviceId === 'youtube' ||
                serviceId === 'tiktok') &&
              p.enabledPlatforms.has(serviceId),
          )
          .map((p) => p.id);
      },
      reportStatus: () => {},
      toggle: async ({ profileId, serviceId, enabled }) => {
        const entry = profileMap.get(profileId);
        if (
          entry &&
          (serviceId === 'facebook' ||
            serviceId === 'instagram' ||
            serviceId === 'youtube' ||
            serviceId === 'tiktok')
        ) {
          if (enabled) entry.enabledPlatforms.add(serviceId);
          else entry.enabledPlatforms.delete(serviceId);
        }
        return {
          profileId,
          serviceId,
          enabled,
          status: enabled ? 'ready' : 'idle',
          updatedAtMs: Date.now(),
        };
      },
      recheck: async ({ profileId, serviceId }) => ({
        profileId,
        serviceId,
        enabled: true,
        status: 'ready',
        updatedAtMs: Date.now(),
      }),
    },
    workers: {
      isSupported: (profileId) => profileMap.get(profileId)?.supportsTabWorkers ?? false,
      ensure: async (opts: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle> => ({
        profileId: opts.profileId,
        tabId: opts.tabId ?? 101,
        windowId: 1,
        url: opts.navigateUrl ?? opts.url ?? 'https://www.facebook.com/',
        title: 'Mock Tab',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: Boolean(opts.tabId),
        created: !opts.tabId,
        call: async <T = unknown>() => ({}) as T,
        close: async () => true,
      }),
      call: async <T = unknown>() => ({}) as T,
      getActiveWorkers: () => [],
    },
    workboard: {
      getBrowserConcurrency: () => concurrency,
      sortTargetsOnlineFirst: (ids) => [...ids],
      createPool: <Item>(items: readonly Item[] = []) => {
        const queue = [...items];
        return {
          enqueue: (nextItems: readonly Item[]) => {
            queue.push(...nextItems);
            return nextItems.length;
          },
          claimNext: (predicate?: (item: Item) => boolean) => {
            if (!predicate) return queue.shift();
            const idx = queue.findIndex(predicate);
            if (idx < 0) return undefined;
            const [picked] = queue.splice(idx, 1);
            return picked;
          },
          requeue: (item: Item, front?: boolean) => {
            if (front) queue.unshift(item);
            else queue.push(item);
          },
          remaining: () => queue.length,
          totalAdded: () => items.length,
        };
      },
      tryReserve: async (ids) => {
        reserveCalls.push([...ids]);
        const reservedIds: string[] = [];
        const busyIds: string[] = [];
        for (const id of ids) {
          if (reservedLegacy.has(id)) {
            busyIds.push(id);
          } else {
            reservedLegacy.add(id);
            reservedIds.push(id);
          }
        }
        return { reservedIds, busyIds };
      },
      releaseReservation: (ids) => {
        releaseCalls.push([...ids]);
        for (const id of ids) {
          reservedLegacy.delete(id);
        }
      },
      runSoldier: async (carrierId, work) => {
        const value = await work({
          carrierId,
          signal: ctrl.signal,
          permitHeld: true,
        });
        return { ok: true, value };
      },
      acquireCarrierSlotAndLaunch: async () => () => {},
    },
    browser: {
      withSession: async (opts, fn) =>
        fn({
          profileId: opts.profileId,
          tabId: 201,
          reusedExistingTab: false,
          signal: opts.signal,
          page: {} as PluginHostSdk['browser']['withSession'] extends (
            o: never,
            f: (s: infer S) => Promise<unknown>,
          ) => Promise<unknown>
            ? S extends { page: infer P }
              ? P
              : never
            : never,
          guard: () => {
            if (opts.signal.aborted) throw Error('ABORTED');
          },
          onResponse: () => () => {},
          captureScreenshot: async () => new Uint8Array(),
        }),
    },
    googleSheets: {
      status: async () => ({
        authorized: true,
        authorizedEmail: 'qa@example.com',
        lastError: null,
      }),
      parseSpreadsheetId: (raw) => raw,
      getSpreadsheetMeta: async (spreadsheetId) => ({
        spreadsheetId,
        title: spreadsheetId,
        sheets: Object.keys(options.sheetsData ?? { 目录: [], 贴文回填表: [] }).map((title, i) => ({
          sheetId: i,
          title,
          rowCount: 100,
          columnCount: 20,
        })),
      }),
      readSheetValues: async (_sid, sheetName) => {
        const rows = options.sheetsData?.[sheetName] ?? [
          ['贴文ID', '贴文链接'],
          ['#p1', 'https://www.facebook.com/posts/1'],
        ];
        return {
          formattedRows: rows.map((r) => [...r]),
          formulaRows: rows.map((r) => [...r]),
        };
      },
      ensureSheetTab: async () => ({ sheetId: 9001, created: true }),
      appendRows: async () => {},
      batchUpdateCells: async (spreadsheetId, sheetName, updates) => {
        options.onBatchUpdate?.(spreadsheetId, sheetName, updates);
      },
    },
    imageHost: {
      uploadDataUrlOrUrl: async () => null,
    },
  };

  return {
    host,
    ctrl,
    routes,
    emittedEvents,
    reservedLegacy,
    reserveCalls,
    releaseCalls,
    getReadyCalls,
    setProfilePlatforms,
    setProfileOnline,
    setConcurrency: (n: number) => {
      concurrency = n;
    },
    getParticipant: () => participant,
  };
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 10_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

export function makeSeedJob(
  overrides: Partial<ExportJobRecord> & { readonly id: string },
): ExportJobRecord {
  const now = Date.now();
  return {
    platform: 'facebook',
    mode: 'profile',
    urls: ['https://www.facebook.com/page1'],
    dateFrom: null,
    dateTo: null,
    maxCount: 10,
    minLikes: 0,
    taskKind: 'quick-export',
    profileIds: [],
    enrich: ExportEnrichOptionsSchema.parse({}),
    presetId: 'standard-17',
    sheets: null,
    status: 'completed',
    totalTargets: 1,
    completedTargets: 1,
    extractedPosts: 1,
    enrichedPosts: 0,
    warningCount: 0,
    lastError: null,
    createdAtMs: now,
    updatedAtMs: now,
    finishedAtMs: now,
    ...overrides,
  };
}
