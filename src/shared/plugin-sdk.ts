import { z } from 'zod';
import { NonNegInt, strictObj } from './contracts.js';

export const PLUGIN_SDK_VERSION = '1' as const;

export const PluginPermissionSchema = z.enum([
  'browser:agent-session',
  'browser:tab-worker',
  'workboard:pool',
  'google-sheets:read',
  'google-sheets:write',
  'image-host:upload',
  'capabilities:invoke',
  'profiles:read',
  'storage:sqlite',
]);
export type PluginPermission = z.infer<typeof PluginPermissionSchema>;

export const PluginIconSchema = z.enum([
  'puzzle',
  'download',
  'scan-text',
  'table',
  'wrench',
  'sparkles',
  'globe',
]);
export type PluginIcon = z.infer<typeof PluginIconSchema>;

export const PluginCapabilityDeclSchema = strictObj({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}:[a-z0-9][a-z0-9-]{0,63}$/),
  summary: z.string().min(1).max(160),
});
export type PluginCapabilityDecl = z.infer<typeof PluginCapabilityDeclSchema>;

export const PluginManifestSchema = strictObj({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/),
  name: z.string().min(1).max(60),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  sdkVersion: z.literal(PLUGIN_SDK_VERSION),
  description: z.string().max(300).default(''),
  icon: PluginIconSchema.default('puzzle'),
  entry: z.string().min(1).max(160),
  uiEntry: z.string().min(1).max(160).optional(),
  permissions: z.array(PluginPermissionSchema).default([]),
  capabilities: z.array(PluginCapabilityDeclSchema).default([]),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginSourceSchema = z.enum(['builtin', 'external', 'override']);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

export const PluginLifecycleStateSchema = z.enum(['active', 'disabled', 'error']);
export type PluginLifecycleState = z.infer<typeof PluginLifecycleStateSchema>;

export const PluginCapabilityInfoSchema = strictObj({
  id: z.string(),
  pluginId: z.string(),
  pluginName: z.string(),
  summary: z.string(),
});
export type PluginCapabilityInfo = z.infer<typeof PluginCapabilityInfoSchema>;

export const PluginStatusSnapshotSchema = strictObj({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  sdkVersion: z.string(),
  description: z.string(),
  icon: PluginIconSchema,
  source: PluginSourceSchema,
  enabled: z.boolean(),
  state: PluginLifecycleStateSchema,
  hasUi: z.boolean(),
  uiUrl: z.string().nullable(),
  permissions: z.array(PluginPermissionSchema),
  capabilities: z.array(PluginCapabilityDeclSchema),
  running: z.boolean(),
  lastError: z.string().nullable(),
  loadedAt: NonNegInt.nullable(),
});
export type PluginStatusSnapshot = z.infer<typeof PluginStatusSnapshotSchema>;

export const PluginsOverviewSchema = strictObj({
  externalDir: z.string(),
  plugins: z.array(PluginStatusSnapshotSchema),
  capabilities: z.array(PluginCapabilityInfoSchema),
});
export type PluginsOverview = z.infer<typeof PluginsOverviewSchema>;

export const PluginRegistryFileSchema = strictObj({
  version: z.literal(1).default(1),
  disabledIds: z.array(z.string()).default([]),
});
export type PluginRegistryFile = z.infer<typeof PluginRegistryFileSchema>;

export const PostPlatformSchema = z.enum(['facebook', 'instagram', 'youtube', 'tiktok']);
export type PostPlatform = z.infer<typeof PostPlatformSchema>;

export const PostOriginTypeSchema = z.enum(['原创贴', '转贴', '无法识别']);
export type PostOriginType = z.infer<typeof PostOriginTypeSchema>;

export const PostEditedStatusSchema = z.enum(['已改贴', '未改贴', '无法识别']);
export type PostEditedStatus = z.infer<typeof PostEditedStatusSchema>;

export const PostTypeLabelSchema = z.enum([
  '短视频',
  '视频',
  '图文',
  '纯文本',
  '链接',
  '直播',
  '其他',
]);
export type PostTypeLabel = z.infer<typeof PostTypeLabelSchema>;

export const UnifiedPostRecordSchema = strictObj({
  platform: PostPlatformSchema,
  postId: z.string().min(1).max(120),
  postUrl: z.string().min(1).max(2000),
  publishedAtIso: z.string().nullable(),
  publishedAtEpochMs: z.number().int().nullable(),
  imageUrls: z.array(z.string()).default([]),
  hostedImageUrl: z.string().nullable().default(null),
  likesCount: z.number().int().nonnegative().nullable(),
  commentsCount: z.number().int().nonnegative().nullable(),
  sharesCount: z.number().int().nonnegative().nullable(),
  viewsCount: z.number().int().nonnegative().nullable().default(null),
  contentText: z.string().default(''),
  contentTextTranslated: z.string().default(''),
  ocrText: z.string().default(''),
  ocrTextTranslated: z.string().default(''),
  audioText: z.string().default(''),
  audioTextTranslated: z.string().default(''),
  postType: PostTypeLabelSchema,
  originType: PostOriginTypeSchema,
  editedStatus: PostEditedStatusSchema,
  authorId: z.string().default(''),
  authorName: z.string().default(''),
  attributionAuthorIds: z.array(z.string()).optional(),
  attributionUrls: z.array(z.string()).optional(),
  sourceType: z.enum(['single', 'batch', 'profile', 'group']),
  sourceUrl: z.string().default(''),
  rawPacketSource: z.string().default('unknown'),
  capturedAtMs: z.number().int().nonnegative(),
});
export type UnifiedPostRecord = z.infer<typeof UnifiedPostRecordSchema>;

export interface PluginSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface PluginSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): PluginSqliteStatement;
  close(): void;
}

export type PluginErrorCode =
  | 'BROWSER_OFFLINE'
  | 'CAPABILITY_MISSING'
  | 'LOGIN_REQUIRED'
  | 'VERIFICATION_REQUIRED'
  | 'QUOTA_FULL'
  | 'TAB_CLOSED'
  | 'WORKER_TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'BUSINESS_ERROR';

export class PluginTaskError extends Error {
  readonly code: PluginErrorCode;
  readonly retryable: boolean;
  readonly profileId?: string;
  readonly tabId?: number;

  constructor(
    code: PluginErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      profileId?: string;
      tabId?: number;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PluginTaskError';
    this.code = code;
    this.retryable =
      options?.retryable ??
      (code === 'WORKER_TIMEOUT' || code === 'TRANSPORT_ERROR' || code === 'TAB_CLOSED');
    if (options?.profileId !== undefined) this.profileId = options.profileId;
    if (options?.tabId !== undefined) this.tabId = options.tabId;
  }
}

export interface PluginProfileSummary {
  readonly id: string;
  readonly displayName: string;
  readonly alias: string;
  readonly browserName: string | null;
  readonly groupId: string | null;
  readonly online: boolean;
  readonly readyForTasks: boolean;
  readonly supportsAgentBrowser: boolean;
  readonly supportsTabWorkers?: boolean;
  readonly account: {
    readonly state: string;
    readonly id: string | null;
    readonly name: string | null;
    readonly identityType: string | null;
  };
}

export interface PluginBrowserResponseSnapshot {
  readonly url: string;
  readonly status: number;
  readonly method: string;
  readonly resourceType: string;
  readonly contentType: string;
  text(): Promise<string>;
}

export interface PluginBrowserPage {
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  isClosed(): boolean;
  goto(
    url: string,
    options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number },
  ): Promise<unknown>;
  waitForTimeout(timeout: number): Promise<void>;
  evaluate<R>(fn: string | (() => R | Promise<R>)): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  setInputFiles(selector: string, files: string | string[]): Promise<void>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, options?: { timeout?: number }): Promise<void>;
  addInitScript(script: string | (() => void)): Promise<void>;
  bringToFront(): Promise<void>;
  readChildFramesText?(urlSubstring?: string): Promise<Array<{ url: string; text: string }>>;
}

export interface PluginBrowserTabInfo {
  readonly tabId: number;
  readonly windowId: number;
  readonly groupId?: number;
  readonly groupTitle?: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface PluginTabWorkerEnsureOptions {
  readonly profileId: string;
  readonly workerKey: string;
  readonly url?: string;
  readonly navigateUrl?: string;
  readonly tabId?: number;
  readonly matchUrlPrefix?: string;
  readonly matchUrlPrefixes?: readonly string[];
  readonly reuseExisting?: boolean;
  readonly openIfMissing?: boolean;
  readonly active?: boolean;
  readonly injectEarly?: boolean;
  readonly preventDiscard?: boolean;
  readonly groupTitle?: string;
  readonly loadTimeoutMs?: number;
  readonly allowAutoLaunch?: boolean;
  readonly launchTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PluginTabWorkerHandle {
  readonly profileId: string;
  readonly tabId: number;
  readonly windowId: number;
  readonly url: string;
  readonly title: string;
  readonly workerKey: string;
  readonly workerVersion: string;
  readonly reused: boolean;
  readonly created: boolean;
  call<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  close(): Promise<boolean>;
}

export interface PluginTabWorkerCallOptions {
  readonly profileId: string;
  readonly tabId: number;
  readonly workerKey: string;
  readonly method: string;
  readonly params?: unknown;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PluginTabWorkerActiveInfo {
  readonly profileId: string;
  readonly tabId: number;
  readonly workerKey: string;
  readonly method: string;
  readonly startedAtMs: number;
}

export interface PluginTabWorkerFacade {
  isSupported(profileId: string): boolean;
  ensure(options: PluginTabWorkerEnsureOptions): Promise<PluginTabWorkerHandle>;
  call<T = unknown>(options: PluginTabWorkerCallOptions): Promise<T>;
  getActiveWorkers(profileId?: string): PluginTabWorkerActiveInfo[];
}

export type BrowserServiceId =
  | 'notebooklm'
  | 'colab'
  | 'ai-studio'
  | 'google-translate'
  | 'google-lens'
  | 'facebook'
  | 'instagram'
  | 'tiktok'
  | 'youtube'
  | (string & {});

export type BrowserServiceStatus = 'idle' | 'starting' | 'ready' | 'error';

export interface BrowserServiceEntry {
  readonly profileId: string;
  readonly serviceId: BrowserServiceId;
  readonly enabled: boolean;
  readonly status: BrowserServiceStatus;
  readonly errorCode?: PluginErrorCode | (string & {});
  readonly message?: string;
  readonly tabId?: number;
  readonly url?: string;
  readonly updatedAtMs: number;
}

export interface BrowserServiceMatrixBrowser {
  readonly profileId: string;
  readonly displayName: string;
  readonly alias: string;
  readonly online: boolean;
  readonly supportsTabWorkers: boolean;
  readonly services: Readonly<Record<string, BrowserServiceEntry>>;
}

export interface BrowserServiceMatrixSnapshot {
  readonly browsers: readonly BrowserServiceMatrixBrowser[];
  readonly updatedAtMs: number;
}

export interface PluginBrowserServiceDriverResult {
  readonly ok: boolean;
  readonly tabId?: number;
  readonly url?: string;
  readonly errorCode?: PluginErrorCode | (string & {});
  readonly message?: string;
}

export interface PluginBrowserServiceReconcileResult {
  readonly status: BrowserServiceStatus;
  readonly tabId?: number;
  readonly url?: string;
  readonly errorCode?: PluginErrorCode | (string & {});
  readonly message?: string;
}

export interface PluginBrowserServiceDriver {
  ensureReady(ctx: {
    readonly profileId: string;
    readonly signal: AbortSignal;
  }): Promise<PluginBrowserServiceDriverResult>;
  disable?(ctx: {
    readonly profileId: string;
    readonly tabId?: number;
    readonly signal: AbortSignal;
  }): Promise<void>;
  reconcile?(ctx: {
    readonly profileId: string;
    readonly tabs: readonly PluginBrowserTabInfo[];
  }):
    | Promise<PluginBrowserServiceReconcileResult | null>
    | PluginBrowserServiceReconcileResult
    | null;
}

export interface PluginServicesFacade {
  registerDriver(serviceId: BrowserServiceId, driver: PluginBrowserServiceDriver): void;
  unregisterDriver(serviceId: BrowserServiceId): void;
  getSnapshot(serviceIds?: readonly BrowserServiceId[]): Promise<BrowserServiceMatrixSnapshot>;
  getReadyProfileIds(serviceId: BrowserServiceId): Promise<string[]>;
  reportStatus(input: {
    readonly profileId: string;
    readonly serviceId: BrowserServiceId;
    readonly status: BrowserServiceStatus;
    readonly errorCode?: PluginErrorCode | (string & {});
    readonly message?: string;
    readonly tabId?: number;
    readonly url?: string;
  }): void;
  toggle(input: {
    readonly profileId: string;
    readonly serviceId: BrowserServiceId;
    readonly enabled: boolean;
  }): Promise<BrowserServiceEntry>;
  recheck(input: {
    readonly profileId: string;
    readonly serviceId: BrowserServiceId;
  }): Promise<BrowserServiceEntry>;
}

export interface PluginBrowserSessionHandle {
  readonly profileId: string;
  readonly tabId?: number;
  readonly reusedExistingTab?: boolean;
  readonly signal: AbortSignal;
  readonly page: PluginBrowserPage;
  guard(): void;
  onResponse(
    filter: (res: PluginBrowserResponseSnapshot) => boolean,
    handler: (res: PluginBrowserResponseSnapshot) => void | Promise<void>,
  ): () => void;
  captureScreenshot(options?: { quality?: number; fullPage?: boolean }): Promise<Uint8Array>;
}

export interface PluginBrowserSessionOptions {
  readonly profileId: string;
  readonly initialUrl: string;
  readonly files?: readonly string[];
  readonly foreground?: boolean;
  readonly allowAutoLaunch?: boolean;
  readonly launchTimeoutMs?: number;
  readonly closeBrowserOnFinish?: boolean;
  readonly keepTabOpen?: boolean;
  readonly reuseTabId?: number;
  readonly reuseUrlMatch?: string;
  readonly skipInitialGotoIfReused?: boolean;
  readonly signal: AbortSignal;
  readonly purpose?: string;
}

export interface PluginWorkPool<Item> {
  enqueue(items: readonly Item[], keyOf?: (item: Item) => string): number;
  claimNext(predicate?: (item: Item) => boolean): Item | undefined;
  requeue(item: Item, front?: boolean): void;
  remaining(): number;
  totalAdded(): number;
}

export interface PluginSoldierContext {
  readonly carrierId: string;
  readonly signal: AbortSignal;
  readonly permitHeld: boolean;
}

export interface PluginWorkboardFacade {
  getBrowserConcurrency(): number;
  createPool<Item>(items?: readonly Item[], keyOf?: (item: Item) => string): PluginWorkPool<Item>;
  sortTargetsOnlineFirst(ids: readonly string[]): string[];
  tryReserve(profileIds: readonly string[]): Promise<{ reservedIds: string[]; busyIds: string[] }>;
  releaseReservation(profileIds: readonly string[]): void;
  runSoldier<R>(
    carrierId: string,
    work: (ctx: PluginSoldierContext) => Promise<R>,
  ): Promise<{ ok: true; value: R } | { ok: false; aborted: boolean; error: string }>;
  acquireCarrierSlotAndLaunch(options: {
    carrierId: string;
    signal: AbortSignal;
    allowAutoLaunch?: boolean;
    launchTimeoutMs?: number;
  }): Promise<() => void>;
}

export interface PluginGoogleSheetsFacade {
  status(): Promise<{
    authorized: boolean;
    authorizedEmail: string | null;
    lastError: string | null;
  }>;
  parseSpreadsheetId(urlOrId: string): string;
  parseDriveFolderId?(urlOrId: string): string;
  getSpreadsheetMeta(spreadsheetId: string): Promise<{
    spreadsheetId: string;
    title: string;
    timeZone?: string;
    sheets: Array<{ sheetId: number; title: string; rowCount: number; columnCount: number }>;
  }>;
  readSheetValues(
    spreadsheetId: string,
    sheetName: string,
  ): Promise<{ formulaRows: string[][]; formattedRows: string[][] }>;
  readHeaderRow?(spreadsheetId: string, sheetName: string): Promise<string[]>;
  readColumnValues?(spreadsheetId: string, sheetName: string, colIndex: number): Promise<string[]>;
  readRanges?(
    spreadsheetId: string,
    ranges: readonly string[],
    options?: {
      readonly renderOption?: 'FORMATTED_VALUE' | 'FORMULA' | 'UNFORMATTED_VALUE';
      readonly majorDimension?: 'ROWS' | 'COLUMNS';
    },
  ): Promise<string[][][]>;
  ensureSheetTab(
    spreadsheetId: string,
    sheetName: string,
    headers?: readonly string[],
  ): Promise<{ sheetId: number; created: boolean }>;
  appendRows(
    spreadsheetId: string,
    sheetName: string,
    rows: readonly (readonly (string | null)[])[],
    options?: {
      readonly startRow?: number;
      readonly valueInputOption?: 'USER_ENTERED' | 'RAW';
      readonly singleAttempt?: boolean;
    },
  ): Promise<void>;
  batchUpdateCells(
    spreadsheetId: string,
    sheetName: string,
    updates: ReadonlyArray<{ rowNumber: number; colIndex: number; value: string }>,
    options?: {
      readonly valueInputOption?: 'USER_ENTERED' | 'RAW';
      readonly singleAttempt?: boolean;
    },
  ): Promise<void>;
  createSpreadsheet?(input: {
    title: string;
    templateSpreadsheetId?: string | null;
    folderId?: string | null;
    firstSheetName?: string | null;
    headers?: readonly string[];
  }): Promise<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    title: string;
    firstSheetId: number;
    firstSheetName: string;
    copiedFromTemplate: boolean;
  }>;
}

export interface PluginImageHostFacade {
  uploadDataUrlOrUrl(input: {
    source: string;
    filenameHint: string;
    requiredHost?: 'gyazo' | 'drive';
  }): Promise<{ remoteUrl: string; host: 'gyazo' | 'drive'; cached: boolean } | null>;
  getStatus?(): Promise<{
    preferredHost: 'auto' | 'gyazo' | 'drive';
    hasGyazoToken: boolean;
    gyazoTokenCount: number;
  }>;
}

export interface PluginHttpRequest {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface PluginHttpResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly rawText?: string;
  readonly rawBytes?: Uint8Array;
}

export type PluginHttpHandler = (
  req: PluginHttpRequest,
) => Promise<PluginHttpResponse | unknown> | PluginHttpResponse | unknown;

export type PluginCapabilityHandler = (
  input: unknown,
  ctx: { signal: AbortSignal; callerPluginId: string },
) => Promise<unknown> | unknown;

export interface PluginHostSdk {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly dataDir: string;
  readonly signal: AbortSignal;
  readonly storage: {
    openSqlite(filename?: string): PluginSqliteDatabase;
  };
  readonly profiles: {
    list(options?: { onlineOnly?: boolean }): Promise<PluginProfileSummary[]>;
  };
  readonly workboard: PluginWorkboardFacade;
  readonly browser: {
    withSession<T>(
      options: PluginBrowserSessionOptions,
      fn: (session: PluginBrowserSessionHandle) => Promise<T>,
    ): Promise<T>;
    listTabs?(profileId: string): Promise<PluginBrowserTabInfo[]>;
    closeTab?(profileId: string, tabId: number): Promise<boolean>;
  };
  readonly workers?: PluginTabWorkerFacade;
  readonly services?: PluginServicesFacade;
  readonly googleSheets: PluginGoogleSheetsFacade;
  readonly imageHost: PluginImageHostFacade;
  readonly capabilities: {
    register(capabilityId: string, handler: PluginCapabilityHandler): void;
    invoke(capabilityId: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
    list(): PluginCapabilityInfo[];
  };
  readonly http: {
    registerRoute(method: 'GET' | 'POST', subPath: string, handler: PluginHttpHandler): void;
  };
  readonly events: {
    emit(reason?: string): void;
  };
  readonly execution: {
    setParticipant(participant: {
      isProfileRunning(profileId: string): boolean | Promise<boolean>;
      hasActiveExecution(): boolean | Promise<boolean>;
      stopProfiles?(profileIds: readonly string[]): Promise<void>;
    }): void;
  };
  log(
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    detail?: { profileId?: string; reason?: string; data?: Record<string, unknown> },
  ): void;
}

export interface WorkbenchPluginModule {
  activate(host: PluginHostSdk): Promise<void> | void;
  deactivate?(): Promise<void> | void;
}

export function defineWorkbenchPlugin(mod: WorkbenchPluginModule): WorkbenchPluginModule {
  return mod;
}

export { isPrivateNetworkHost, parseSafeRemoteHttpUrl } from './url-safety.js';
export {
  SheetsWriteAbortedBeforeSendError,
  assertSheetsHttpCanSendNow,
  awaitSheetsHttpBeforeAttempt,
  getActiveSheetsTraceContext,
  getGlobalSheetsTraceAls,
  hasActiveSheetsBeforeAttempt,
  isAbortedBeforeSendError,
  setGlobalSheetsTraceAls,
  type SheetsHttpAttemptEvent,
  type SheetsHttpAttemptKind,
  type SheetsHttpBeforeAttemptContext,
  type SheetsHttpTraceContext,
} from './google-sheets-telemetry.js';
