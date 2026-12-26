import type {
  BrowserServiceId,
  BrowserServiceStatus,
  PluginErrorCode,
} from '../../../src/shared/plugin-sdk.js';
import { OcrCacheStore, sha256Hex } from './cache-store.js';
import { fetchAndValidateImage, type FetchedImage } from './image-fetcher.js';
import {
  commitOcrOutputsToResults,
  executeOcrBatchWithSlots,
  type ExecutionSlot,
} from './ocr-batch-runner.js';
import {
  GoogleLensProvider,
  matchesExpectedTargetScript,
} from './providers/google-lens-provider.js';
import { GoogleTranslateProvider } from './providers/google-translate-provider.js';
import type {
  OcrTranslateProvider,
  ProviderOcrOutputItem,
  ProviderTextOutputItem,
} from './providers/provider.js';
import { TranslateLensTabManager, type ReadinessProbeResult } from './service-readiness.js';
import {
  SlotLeaseTracker,
  isDebuggerDetachedError,
  type SlotLeaseDiagnostic,
} from './slot-lease-tracker.js';
import {
  OcrImageRequestSchema,
  TranslateTextRequestSchema,
  type BatchExecutionResponse,
  type CacheKind,
  type CacheStats,
  type HistoryEntry,
  type OcrImageRequest,
  type OcrItemResult,
  type OcrResultStatus,
  type PluginBrowserSessionHandle,
  type PluginHostSdk,
  type PluginProfileSummary,
  type PluginSettings,
  type ProviderId,
  type TranslateItemResult,
  type TranslateTextRequest,
} from './types.js';
import { LENS_RELOAD_REQUIRED_MESSAGE, LensWorkerClient } from './worker-lens-client.js';
import {
  TranslateWorkerClient,
  classifyPluginErrorCode,
  errorMessageOf,
} from './worker-translate-client.js';

export interface ServiceDeps {
  readonly host: PluginHostSdk;
  readonly cacheStore: OcrCacheStore;
  readonly providers?: Readonly<Record<ProviderId, OcrTranslateProvider>>;
  readonly fetchImpl?: typeof fetch;
  readonly workerClient?: TranslateWorkerClient;
  readonly lensWorkerClient?: LensWorkerClient;
}

export interface PluginStateSnapshot {
  readonly settings: PluginSettings;
  readonly stats: CacheStats;
  readonly profiles: readonly PluginProfileSummary[];
  readonly runningProfiles: readonly string[];
  readonly providers: ReadonlyArray<{
    readonly id: ProviderId;
    readonly name: string;
    readonly supportsTextTranslate: boolean;
  }>;
}

export interface ServiceStatusEvent {
  readonly profileId: string;
  readonly serviceId: BrowserServiceId;
  readonly status: BrowserServiceStatus;
  readonly errorCode?: PluginErrorCode;
  readonly message?: string;
  readonly tabId?: number;
  readonly url?: string;
}

function summarizeBatchStatus(statuses: readonly OcrResultStatus[]): {
  status: OcrResultStatus;
  error?: string;
} {
  if (statuses.includes('VERIFICATION_REQUIRED')) {
    return {
      status: 'VERIFICATION_REQUIRED',
      error: '触发人机验证门禁（VERIFICATION_REQUIRED），已立即终止操作。',
    };
  }
  if (statuses.some((s) => s === 'OK')) {
    return { status: 'OK' };
  }
  if (statuses.length === 0) {
    return { status: 'OK' };
  }
  return { status: 'FAILED' };
}

export function normalizeOcrCapabilityInput(raw: unknown): OcrImageRequest {
  if (typeof raw === 'object' && raw !== null && !('images' in raw)) {
    const rec = raw as Record<string, unknown>;
    const single =
      typeof rec.image === 'string'
        ? rec.image
        : typeof rec.imageUrl === 'string'
          ? rec.imageUrl
          : typeof rec.url === 'string'
            ? rec.url
            : typeof rec.source === 'string'
              ? rec.source
              : null;
    if (single !== null) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (k !== 'image' && k !== 'imageUrl' && k !== 'url' && k !== 'source') {
          rest[k] = v;
        }
      }
      return OcrImageRequestSchema.parse({ ...rest, images: [single] });
    }
  }
  return OcrImageRequestSchema.parse(raw);
}

export function normalizeTranslateCapabilityInput(raw: unknown): TranslateTextRequest {
  if (typeof raw === 'object' && raw !== null && !('texts' in raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (k !== 'text') rest[k] = v;
      }
      return TranslateTextRequestSchema.parse({ ...rest, texts: [rec.text] });
    }
  }
  return TranslateTextRequestSchema.parse(raw);
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export class OcrTranslateService {
  private readonly host: PluginHostSdk;
  private readonly cacheStore: OcrCacheStore;
  private readonly providers: Readonly<Record<ProviderId, OcrTranslateProvider>>;
  private readonly fetchImpl: typeof fetch;
  private readonly workerClient: TranslateWorkerClient;
  private readonly lensWorkerClient: LensWorkerClient;
  private readonly tabManager: TranslateLensTabManager;
  private readonly leaseTracker = new SlotLeaseTracker();
  private readonly activeSlotPromises = new Set<Promise<void>>();
  private readonly reportedServiceErrors = new Set<string>();
  private serviceStatusObserver: ((event: ServiceStatusEvent) => void) | null = null;

  constructor(deps: ServiceDeps) {
    this.host = deps.host;
    this.cacheStore = deps.cacheStore;
    const translateProvider = new GoogleTranslateProvider();
    this.providers = deps.providers ?? {
      'google-translate': translateProvider,
      'google-lens': new GoogleLensProvider(),
    };
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.workerClient = deps.workerClient ?? new TranslateWorkerClient(deps.host);
    this.lensWorkerClient = deps.lensWorkerClient ?? new LensWorkerClient(deps.host);
    const providedTranslate = this.providers['google-translate'];
    const translateForTabs =
      providedTranslate instanceof GoogleTranslateProvider ? providedTranslate : translateProvider;
    this.tabManager = new TranslateLensTabManager(
      deps.host,
      this.workerClient,
      translateForTabs,
      this.lensWorkerClient,
    );
  }

  getWorkerClient(): TranslateWorkerClient {
    return this.workerClient;
  }

  getLensWorkerClient(): LensWorkerClient {
    return this.lensWorkerClient;
  }

  setServiceStatusObserver(observer: ((event: ServiceStatusEvent) => void) | null): void {
    this.serviceStatusObserver = observer;
  }

  getManagedTranslateTabId(profileId: string): number | undefined {
    return this.tabManager.getManagedTranslateTabId(profileId);
  }

  getManagedLensTabId(profileId: string): number | undefined {
    return this.tabManager.getManagedLensTabId(profileId);
  }

  isProfileRunning(profileId: string): boolean {
    return this.leaseTracker.isProfileRunning(profileId);
  }

  hasActiveExecution(): boolean {
    return this.leaseTracker.hasAnyActive();
  }

  getSlotDiagnostics(): {
    readonly active: readonly SlotLeaseDiagnostic[];
    readonly recentReleased: readonly SlotLeaseDiagnostic[];
  } {
    return this.leaseTracker.getDiagnostics();
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    for (const id of profileIds) {
      this.leaseTracker.abortProfile(id, 'USER_STOPPED');
    }
  }

  shutdown(): void {
    this.leaseTracker.abortAll('PLUGIN_DEACTIVATED');
  }

  async dispose(): Promise<void> {
    const pendingSlots = [...this.activeSlotPromises];
    this.shutdown();

    if (pendingSlots.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pendingSlots),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    await this.lensWorkerClient.dispose();
    await this.workerClient.dispose();
    await this.tabManager.dispose();
  }

  private syncServiceStatus(event: ServiceStatusEvent): void {
    const key = `${event.serviceId}::${event.profileId}`;
    if (event.status === 'error') {
      this.reportedServiceErrors.add(key);
      this.serviceStatusObserver?.(event);
      this.host.services?.reportStatus({
        profileId: event.profileId,
        serviceId: event.serviceId,
        status: 'error',
        ...(event.errorCode ? { errorCode: event.errorCode } : {}),
        ...(event.message ? { message: event.message } : {}),
        ...(event.tabId && event.tabId > 0 ? { tabId: event.tabId } : {}),
        ...(event.url ? { url: event.url } : {}),
      });
      return;
    }

    if (event.status === 'ready' && this.reportedServiceErrors.delete(key)) {
      this.serviceStatusObserver?.(event);
      this.host.services?.reportStatus({
        profileId: event.profileId,
        serviceId: event.serviceId,
        status: 'ready',
        ...(event.tabId && event.tabId > 0 ? { tabId: event.tabId } : {}),
        ...(event.url ? { url: event.url } : {}),
      });
    }
  }

  private createExecutionSlot(
    mode: 'worker' | 'legacy',
    profileId: string,
    callerSignal?: AbortSignal,
    onRelease?: () => void,
    taskLabel = 'ocr-translate',
  ): ExecutionSlot {
    const controller = new AbortController();
    const onPluginAbort = () => controller.abort('PLUGIN_DEACTIVATED');
    const onCallerAbort = () => controller.abort(callerSignal?.reason ?? 'CALLER_ABORTED');
    if (this.host.signal.aborted) controller.abort('PLUGIN_DEACTIVATED');
    if (callerSignal?.aborted) controller.abort(callerSignal.reason ?? 'CALLER_ABORTED');
    this.host.signal.addEventListener('abort', onPluginAbort, { once: true });
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let markSettled: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    this.activeSlotPromises.add(settled);

    const lease = this.leaseTracker.acquire({
      profileId,
      mode,
      taskLabel,
      controller,
      onRelease: () => {
        this.host.signal.removeEventListener('abort', onPluginAbort);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        onRelease?.();
        this.activeSlotPromises.delete(settled);
        markSettled();
      },
    });

    return {
      mode,
      profileId,
      holderId: lease.holderId,
      generation: lease.generation,
      controller,
      touchProgress: () => {
        this.leaseTracker.touchProgress(profileId, lease.holderId, lease.generation);
      },
      markDetached: () => {
        this.leaseTracker.markTerminating(profileId, lease.holderId, lease.generation, 'detached');
      },
      release: (reason = 'completed') => {
        this.leaseTracker.release(profileId, lease.holderId, lease.generation, reason);
      },
    };
  }

  private pickLeastBusyId(ids: readonly string[]): string | undefined {
    let bestId: string | undefined;
    let bestCount = Number.POSITIVE_INFINITY;
    for (const id of ids) {
      const count = this.leaseTracker.getActiveCount(id);
      if (count < bestCount) {
        bestCount = count;
        bestId = id;
      }
    }
    return bestId;
  }

  private async reserveLegacySlot(
    candidateIds: readonly string[],
    requestedProfileId: string | undefined,
    callerSignal?: AbortSignal,
    taskLabel = 'ocr-translate:legacy',
  ): Promise<{ ok: true; slot: ExecutionSlot } | { ok: false; error: string }> {
    const busyReasons: string[] = [];
    for (const candidateId of candidateIds) {
      const localDiag = this.leaseTracker.diagnoseProfileBusy(candidateId);
      if (localDiag.kind === 'terminating') {
        busyReasons.push(`${candidateId}:terminating`);
        continue;
      }
      if (localDiag.kind === 'occupied_local') {
        busyReasons.push(`${candidateId}:occupied_local`);
        continue;
      }
      const reservation = await this.host.workboard.tryReserve([candidateId]);
      if (reservation.reservedIds.includes(candidateId)) {
        return {
          ok: true,
          slot: this.createExecutionSlot(
            'legacy',
            candidateId,
            callerSignal,
            () => {
              this.host.workboard.releaseReservation([candidateId]);
            },
            taskLabel,
          ),
        };
      }
      busyReasons.push(`${candidateId}:occupied_external`);
    }

    const detail = busyReasons.length > 0 ? `（状态: ${busyReasons.join(', ')}）` : '';
    return {
      ok: false,
      error: requestedProfileId
        ? `浏览器 ${requestedProfileId} 正在执行其他任务，请稍后重试${detail}`
        : `所有在线浏览器窗口均正忙，请稍后重试${detail}`,
    };
  }

  private async selectTranslateSlot(
    requestedProfileId: string | undefined,
    callerSignal?: AbortSignal,
  ): Promise<{ ok: true; slot: ExecutionSlot } | { ok: false; error: string }> {
    const onlineProfiles = (await this.host.profiles.list({ onlineOnly: true })).filter(
      (p) => p.online,
    );
    const onlineById = new Map(onlineProfiles.map((p) => [p.id, p]));
    const workers = this.host.workers;

    if (requestedProfileId && requestedProfileId.trim()) {
      const targetId = requestedProfileId.trim();
      const found = onlineById.get(targetId);
      if (!found) {
        return {
          ok: false,
          error: `浏览器 ${targetId} 未在线或不支持执行（已禁止自动冷启动）`,
        };
      }
      if (workers?.isSupported(found.id)) {
        return {
          ok: true,
          slot: this.createExecutionSlot('worker', found.id, callerSignal),
        };
      }
      if (!found.supportsAgentBrowser) {
        return {
          ok: false,
          error: `浏览器 ${targetId} 未在线或不支持 Agent Browser，无法执行（已禁止自动冷启动）`,
        };
      }
      return await this.reserveLegacySlot([found.id], requestedProfileId, callerSignal);
    }

    const readyServiceIds =
      (await this.host.services?.getReadyProfileIds('google-translate').catch(() => [])) ?? [];

    if (workers) {
      const readyWorkerIds = readyServiceIds.filter(
        (id) => onlineById.has(id) && workers.isSupported(id),
      );
      const otherReadyTaskWorkers = this.host.workboard.sortTargetsOnlineFirst(
        onlineProfiles
          .filter(
            (p) => p.readyForTasks && workers.isSupported(p.id) && !readyWorkerIds.includes(p.id),
          )
          .map((p) => p.id),
      );
      const otherOnlineWorkers = this.host.workboard.sortTargetsOnlineFirst(
        onlineProfiles
          .filter(
            (p) => !p.readyForTasks && workers.isSupported(p.id) && !readyWorkerIds.includes(p.id),
          )
          .map((p) => p.id),
      );

      const chosenWorkerId =
        this.pickLeastBusyId(readyWorkerIds) ??
        this.pickLeastBusyId(otherReadyTaskWorkers) ??
        this.pickLeastBusyId(otherOnlineWorkers);
      if (chosenWorkerId) {
        return {
          ok: true,
          slot: this.createExecutionSlot('worker', chosenWorkerId, callerSignal),
        };
      }
    }

    const legacyEligible = onlineProfiles.filter((p) => p.supportsAgentBrowser);
    const legacyReadyService = readyServiceIds.filter((id) =>
      legacyEligible.some((p) => p.id === id),
    );
    const legacyReady = this.host.workboard.sortTargetsOnlineFirst(
      legacyEligible.filter((p) => p.readyForTasks).map((p) => p.id),
    );
    const legacyFallback = this.host.workboard.sortTargetsOnlineFirst(
      legacyEligible.filter((p) => !p.readyForTasks).map((p) => p.id),
    );
    const legacyCandidates = dedupeStrings([
      ...legacyReadyService,
      ...legacyReady,
      ...legacyFallback,
    ]);

    if (legacyCandidates.length === 0) {
      return {
        ok: false,
        error: '没有在线且就绪的 Chrome 配置文件，请先在工作台启动至少一个浏览器窗口',
      };
    }
    return await this.reserveLegacySlot(legacyCandidates, undefined, callerSignal);
  }

  private async selectLensSlot(
    requestedProfileId: string | undefined,
    callerSignal?: AbortSignal,
  ): Promise<{ ok: true; slot: ExecutionSlot } | { ok: false; error: string }> {
    const onlineProfiles = (await this.host.profiles.list({ onlineOnly: true })).filter(
      (p) => p.online,
    );

    if (requestedProfileId && requestedProfileId.trim()) {
      const targetId = requestedProfileId.trim();
      const found = onlineProfiles.find((p) => p.id === targetId);
      if (!found) {
        return {
          ok: false,
          error: `浏览器 ${targetId} 未在线，无法执行（已禁止自动冷启动）`,
        };
      }
      if (this.lensWorkerClient.isProfileEligible(found)) {
        return {
          ok: true,
          slot: this.createExecutionSlot(
            'worker',
            found.id,
            callerSignal,
            undefined,
            'ocr-translate:lens-worker',
          ),
        };
      }
      if (!found.supportsAgentBrowser) {
        return {
          ok: false,
          error: this.host.workers?.isSupported(found.id)
            ? LENS_RELOAD_REQUIRED_MESSAGE
            : `浏览器 ${targetId} 未在线或不支持 Agent Browser，无法执行（已禁止自动冷启动）`,
        };
      }
      return await this.reserveLegacySlot([found.id], requestedProfileId, callerSignal);
    }

    const readyLensIds =
      (await this.host.services?.getReadyProfileIds('google-lens').catch(() => [])) ?? [];

    const workerEligible = onlineProfiles.filter((p) => this.lensWorkerClient.isProfileEligible(p));
    if (workerEligible.length > 0) {
      const workerEligibleIds = new Set(workerEligible.map((p) => p.id));
      const readyWorkerIds = readyLensIds.filter((id) => workerEligibleIds.has(id));
      const otherReadyTaskWorkers = this.host.workboard.sortTargetsOnlineFirst(
        workerEligible
          .filter((p) => p.readyForTasks && !readyWorkerIds.includes(p.id))
          .map((p) => p.id),
      );
      const otherOnlineWorkers = this.host.workboard.sortTargetsOnlineFirst(
        workerEligible
          .filter((p) => !p.readyForTasks && !readyWorkerIds.includes(p.id))
          .map((p) => p.id),
      );
      const chosenWorkerId =
        this.pickLeastBusyId(readyWorkerIds) ??
        this.pickLeastBusyId(otherReadyTaskWorkers) ??
        this.pickLeastBusyId(otherOnlineWorkers);
      if (chosenWorkerId) {
        return {
          ok: true,
          slot: this.createExecutionSlot(
            'worker',
            chosenWorkerId,
            callerSignal,
            undefined,
            'ocr-translate:lens-worker',
          ),
        };
      }
    }

    const eligible = onlineProfiles.filter((p) => p.supportsAgentBrowser);
    const eligibleIdSet = new Set(eligible.map((p) => p.id));
    const serviceReadyIds = readyLensIds.filter((id) => eligibleIdSet.has(id));
    const readyIds = this.host.workboard.sortTargetsOnlineFirst(
      eligible.filter((p) => p.readyForTasks).map((p) => p.id),
    );
    const fallbackIds = this.host.workboard.sortTargetsOnlineFirst(
      eligible.filter((p) => !p.readyForTasks).map((p) => p.id),
    );
    const candidateIds = dedupeStrings([...serviceReadyIds, ...readyIds, ...fallbackIds]);

    if (candidateIds.length === 0) {
      return {
        ok: false,
        error: onlineProfiles.some((p) => this.host.workers?.isSupported(p.id))
          ? LENS_RELOAD_REQUIRED_MESSAGE
          : '没有在线且就绪的 Chrome 配置文件，请先在工作台启动至少一个浏览器窗口',
      };
    }

    return await this.reserveLegacySlot(candidateIds, requestedProfileId, callerSignal);
  }

  private async reserveLegacyLensSlots(
    preferredIds: readonly string[],
    maxSlots: number,
    callerSignal?: AbortSignal,
  ): Promise<ExecutionSlot[]> {
    const onlineProfiles = (await this.host.profiles.list({ onlineOnly: true })).filter(
      (p) => p.online && p.supportsAgentBrowser,
    );
    const eligibleSet = new Set(onlineProfiles.map((p) => p.id));
    const readyLensIds =
      (await this.host.services?.getReadyProfileIds('google-lens').catch(() => [])) ?? [];
    const candidates = dedupeStrings([
      ...preferredIds.filter((id) => eligibleSet.has(id)),
      ...readyLensIds.filter((id) => eligibleSet.has(id)),
      ...this.host.workboard.sortTargetsOnlineFirst(onlineProfiles.map((p) => p.id)),
    ]);
    const slots: ExecutionSlot[] = [];
    for (const id of candidates) {
      if (slots.length >= maxSlots) break;
      const res = await this.reserveLegacySlot([id], undefined, callerSignal);
      if (res.ok) slots.push(res.slot);
    }
    return slots;
  }

  private async selectOcrSlots(input: {
    readonly effectiveProviderId: ProviderId;
    readonly requestedProfileId: string | undefined;
    readonly itemCount: number;
    readonly callerSignal?: AbortSignal;
  }): Promise<
    | { ok: true; slots: ExecutionSlot[]; effectiveProviderId: ProviderId }
    | { ok: false; error: string }
  > {
    const { effectiveProviderId, requestedProfileId, itemCount, callerSignal } = input;
    const maxConcurrency = Math.max(1, this.host.workboard.getBrowserConcurrency());

    if (effectiveProviderId === 'google-lens' && !requestedProfileId && itemCount > 1) {
      const onlineProfiles = (await this.host.profiles.list({ onlineOnly: true })).filter(
        (p) => p.online,
      );
      const readyLensIds =
        (await this.host.services?.getReadyProfileIds('google-lens').catch(() => [])) ?? [];
      const workerEligible = onlineProfiles.filter((p) =>
        this.lensWorkerClient.isProfileEligible(p),
      );
      const workerEligibleSet = new Set(workerEligible.map((p) => p.id));
      const readyWorkerIds = dedupeStrings(readyLensIds).filter((id) => workerEligibleSet.has(id));
      if (readyWorkerIds.length >= 2) {
        const targetCount = Math.min(readyWorkerIds.length, itemCount, maxConcurrency);
        const slots = readyWorkerIds
          .slice(0, targetCount)
          .map((id) =>
            this.createExecutionSlot(
              'worker',
              id,
              callerSignal,
              undefined,
              'ocr-translate:lens-worker',
            ),
          );
        return { ok: true, slots, effectiveProviderId: 'google-lens' };
      }

      if (readyWorkerIds.length === 0) {
        const eligible = onlineProfiles.filter((p) => p.supportsAgentBrowser);
        const eligibleIdSet = new Set(eligible.map((p) => p.id));
        const serviceReadyIds = dedupeStrings(readyLensIds).filter((id) => eligibleIdSet.has(id));

        if (serviceReadyIds.length >= 2) {
          const targetCount = Math.min(serviceReadyIds.length, itemCount, maxConcurrency);
          const reservedSlots: ExecutionSlot[] = [];
          for (const id of serviceReadyIds) {
            if (reservedSlots.length >= targetCount) break;
            const res = await this.reserveLegacySlot([id], undefined, callerSignal);
            if (res.ok) reservedSlots.push(res.slot);
          }
          if (reservedSlots.length > 0) {
            return { ok: true, slots: reservedSlots, effectiveProviderId: 'google-lens' };
          }
        }
      }
    }

    if (
      effectiveProviderId === 'google-translate' &&
      !requestedProfileId &&
      itemCount > 1 &&
      this.host.workers
    ) {
      const workers = this.host.workers;
      const onlineProfiles = (await this.host.profiles.list({ onlineOnly: true })).filter(
        (p) => p.online && workers.isSupported(p.id),
      );
      const onlineSet = new Set(onlineProfiles.map((p) => p.id));
      const readyIds =
        (await this.host.services?.getReadyProfileIds('google-translate').catch(() => [])) ?? [];
      const readyWorkerIds = dedupeStrings(readyIds).filter((id) => onlineSet.has(id));
      if (readyWorkerIds.length >= 2) {
        const targetCount = Math.min(readyWorkerIds.length, itemCount, maxConcurrency);
        const slots = readyWorkerIds
          .slice(0, targetCount)
          .map((id) => this.createExecutionSlot('worker', id, callerSignal));
        return { ok: true, slots, effectiveProviderId: 'google-translate' };
      }
    }

    const single =
      effectiveProviderId === 'google-translate'
        ? await this.selectTranslateSlot(requestedProfileId, callerSignal)
        : await this.selectLensSlot(requestedProfileId, callerSignal);
    if (!single.ok) return single;
    return { ok: true, slots: [single.slot], effectiveProviderId };
  }

  private async findWorkerTranslateProfile(preferredProfileId?: string): Promise<string | null> {
    const workers = this.host.workers;
    if (!workers) return null;
    if (preferredProfileId && workers.isSupported(preferredProfileId)) {
      return preferredProfileId;
    }
    const readyIds =
      (await this.host.services?.getReadyProfileIds('google-translate').catch(() => [])) ?? [];
    const onlineProfiles = (
      await this.host.profiles.list({ onlineOnly: true }).catch(() => [])
    ).filter((p) => p.online && workers.isSupported(p.id));
    const onlineSet = new Set(onlineProfiles.map((p) => p.id));
    const readyCandidates = readyIds.filter((id) => onlineSet.has(id));
    if (readyCandidates.length > 0) {
      return this.pickLeastBusyId(readyCandidates) ?? null;
    }
    return this.pickLeastBusyId(onlineProfiles.map((p) => p.id)) ?? null;
  }

  private reserveForReadiness = async (
    ids: readonly string[],
    requested: string | undefined,
    sig?: AbortSignal,
  ) => {
    const res = await this.reserveLegacySlot(ids, requested, sig);
    if (!res.ok) return res;
    return { ok: true as const, release: res.slot.release, signal: res.slot.controller.signal };
  };

  verifyTranslateLegacy(profileId: string, signal: AbortSignal): Promise<ReadinessProbeResult> {
    return this.tabManager.verifyTranslateLegacy(profileId, signal, this.reserveForReadiness);
  }

  verifyLensReady(profileId: string, signal: AbortSignal): Promise<ReadinessProbeResult> {
    return this.tabManager.verifyLensReady(profileId, signal, this.reserveForReadiness);
  }

  disableTranslateTab(profileId: string, tabId?: number): Promise<void> {
    return this.tabManager.disableTranslateTab(profileId, tabId);
  }

  disableLensTab(profileId: string, tabId?: number): Promise<void> {
    return this.tabManager.disableLensTab(profileId, tabId);
  }

  async getState(): Promise<PluginStateSnapshot> {
    const settings = this.cacheStore.getSettings();
    const stats = this.cacheStore.stats();
    const profiles = await this.host.profiles.list().catch(() => []);
    return {
      settings,
      stats,
      profiles,
      runningProfiles: this.leaseTracker.getRunningProfileIds(),
      providers: Object.values(this.providers).map((p) => ({
        id: p.id,
        name: p.name,
        supportsTextTranslate: p.supportsTextTranslate,
      })),
    };
  }

  listHistory(options?: { kind?: CacheKind; limit?: number; offset?: number }): {
    items: HistoryEntry[];
    stats: CacheStats;
  } {
    return {
      items: this.cacheStore.listHistory(options),
      stats: this.cacheStore.stats(),
    };
  }

  clearCache(kind?: CacheKind): { cleared: number; stats: CacheStats } {
    const cleared = this.cacheStore.clearCache(kind);
    this.host.events.emit('ocr-updated');
    return { cleared, stats: this.cacheStore.stats() };
  }

  saveSettings(patch: unknown): PluginSettings {
    const settings = this.cacheStore.saveSettings(patch);
    this.host.events.emit('ocr-updated');
    return settings;
  }

  private async translateOcrTextsViaLegacyOrWorker(input: {
    readonly session?: PluginBrowserSessionHandle;
    readonly fallbackProfileId: string;
    readonly working: Array<{
      usedProvider: ProviderId;
      output: ProviderOcrOutputItem | undefined;
    }>;
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly bypassCache: boolean;
    readonly defaultProviderId: ProviderId;
    readonly strictLensOnly?: boolean;
    readonly allowTranslateFallback?: boolean;
    readonly skipTranslation?: boolean;
    readonly signal: AbortSignal;
  }): Promise<boolean> {
    const {
      session,
      fallbackProfileId,
      working,
      sourceLang,
      targetLang,
      bypassCache,
      defaultProviderId,
      strictLensOnly,
      allowTranslateFallback,
      skipTranslation,
      signal,
    } = input;
    const hasAnyGate = working.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
    if (hasAnyGate || skipTranslation || !targetLang.trim()) return false;

    let cacheMutated = false;
    const needTranslateIndices: number[] = [];
    const textsToTranslate: string[] = [];

    for (let idx = 0; idx < working.length; idx += 1) {
      const entry = working[idx];
      const out = entry?.output;
      if (strictLensOnly && !allowTranslateFallback && entry?.usedProvider === 'google-lens') {
        continue;
      }
      const needsTargetTranslation =
        out &&
        out.status === 'OK' &&
        Boolean(out.ocrText.trim()) &&
        (!out.translatedText.trim() ||
          (/[^\x00-\x7f]/.test(out.ocrText) &&
            !matchesExpectedTargetScript(out.translatedText, targetLang)));
      if (needsTargetTranslation) {
        const ocrHash = sha256Hex(out.ocrText);
        const cachedTrans = !bypassCache
          ? this.cacheStore.get({
              kind: 'translate',
              contentHash: ocrHash,
              targetLang,
              provider: 'google-translate',
            })
          : null;
        if (cachedTrans && cachedTrans.translatedText.trim()) {
          working[idx] = {
            usedProvider: working[idx]?.usedProvider ?? defaultProviderId,
            output: {
              ...out,
              translatedText: cachedTrans.translatedText,
              detectedLang: out.detectedLang || cachedTrans.detectedLang,
            },
          };
        } else {
          needTranslateIndices.push(idx);
          textsToTranslate.push(out.ocrText);
        }
      }
    }

    if (textsToTranslate.length === 0) return cacheMutated;

    let transOutputs: ProviderTextOutputItem[] = [];
    const workerProfileId = await this.findWorkerTranslateProfile(fallbackProfileId);
    if (workerProfileId) {
      const workerRes = await this.workerClient.translateTexts({
        profileId: workerProfileId,
        texts: textsToTranslate,
        sourceLang,
        targetLang,
        signal,
      });
      transOutputs = workerRes.outputs;
      this.syncWorkerBatchOutcome(workerProfileId, 'google-translate', transOutputs, workerRes);
    } else if (session) {
      transOutputs = await this.providers['google-translate'].translateTexts({
        session,
        texts: textsToTranslate,
        sourceLang,
        targetLang,
      });
    }

    for (let j = 0; j < needTranslateIndices.length; j += 1) {
      const targetIdx = needTranslateIndices[j];
      const tr = transOutputs[j];
      if (targetIdx === undefined || !tr) continue;
      const entry = working[targetIdx];
      if (!entry?.output || entry.output.status !== 'OK') continue;
      if (tr.status === 'VERIFICATION_REQUIRED') {
        working[targetIdx] = {
          usedProvider: 'google-translate',
          output: {
            ...entry.output,
            status: 'VERIFICATION_REQUIRED',
            error: tr.error ?? 'VERIFICATION_REQUIRED',
          },
        };
      } else if (tr.status === 'OK' && tr.translatedText.trim()) {
        this.cacheStore.put({
          kind: 'translate',
          contentHash: sha256Hex(entry.output.ocrText),
          sourceLang,
          targetLang,
          provider: 'google-translate',
          sourcePreview: entry.output.ocrText,
          ocrText: '',
          translatedText: tr.translatedText,
          detectedLang: tr.detectedLang,
        });
        cacheMutated = true;
        working[targetIdx] = {
          usedProvider: entry.usedProvider,
          output: {
            ...entry.output,
            translatedText: tr.translatedText,
            detectedLang: entry.output.detectedLang || tr.detectedLang,
          },
        };
      }
    }

    return cacheMutated;
  }

  private syncWorkerBatchOutcome(
    profileId: string,
    serviceId: BrowserServiceId,
    outputs: ReadonlyArray<{ readonly status: OcrResultStatus; readonly error?: string }>,
    meta: { readonly tabId?: number; readonly url?: string },
  ): void {
    const blocked = outputs.find((o) => o.status === 'VERIFICATION_REQUIRED');
    if (blocked) {
      this.syncServiceStatus({
        profileId,
        serviceId,
        status: 'error',
        errorCode: 'VERIFICATION_REQUIRED',
        message: blocked.error ?? 'VERIFICATION_REQUIRED',
        tabId: meta.tabId,
        url: meta.url,
      });
    } else if (outputs.some((o) => o.status === 'OK')) {
      this.syncServiceStatus({
        profileId,
        serviceId,
        status: 'ready',
        tabId: meta.tabId,
        url: meta.url,
      });
    }
  }

  async ocrImages(
    rawReq: OcrImageRequest,
    callerSignal?: AbortSignal,
  ): Promise<BatchExecutionResponse<OcrItemResult>> {
    const req = OcrImageRequestSchema.parse(rawReq);
    const settings = this.cacheStore.getSettings();
    const providerExplicit = req.provider !== undefined;
    const providerId = req.provider ?? settings.provider;
    const skipTranslation = req.skipTranslation === true;
    const strictLensOnly = req.strictLensOnly === true;
    const autoFallbackToTranslate =
      !skipTranslation &&
      (req.fallbackToTranslateOnFailure === true ||
        (!providerExplicit &&
          providerId === 'google-lens' &&
          !strictLensOnly &&
          req.fallbackToTranslateOnFailure !== false));
    let effectiveProviderId: ProviderId = providerId;
    const sourceLang = req.sourceLang || settings.sourceLang || 'auto';
    const targetLang = req.targetLang || settings.targetLang || 'zh-CN';
    const cacheTargetLang = skipTranslation ? '__ocr_only__' : targetLang;
    const requestedProfileId = req.profileId ?? settings.profileId ?? undefined;

    const results: Array<OcrItemResult | null> = req.images.map(() => null);
    const uncached: Array<{ index: number; fetched: FetchedImage }> = [];
    let cacheHits = 0;

    const fetchSignal = callerSignal
      ? AbortSignal.any([this.host.signal, callerSignal])
      : this.host.signal;

    for (let i = 0; i < req.images.length; i += 1) {
      const source = req.images[i] ?? '';
      try {
        const fetched = await fetchAndValidateImage(source, fetchSignal, this.fetchImpl);
        if (!req.bypassCache) {
          const isValidCachedOcr = (entry: HistoryEntry | null): entry is HistoryEntry => {
            if (!entry) return false;
            if (skipTranslation) {
              return entry.ocrText.trim().length > 0;
            }
            return (
              !targetLang.trim() ||
              !/[^\x00-\x7f]/.test(entry.ocrText) ||
              (entry.translatedText.trim().length > 0 &&
                matchesExpectedTargetScript(entry.translatedText, targetLang))
            );
          };
          const primaryCachedRaw = this.cacheStore.get({
            kind: 'ocr',
            contentHash: fetched.contentHash,
            targetLang: cacheTargetLang,
            provider: providerId,
          });
          const primaryCached = isValidCachedOcr(primaryCachedRaw) ? primaryCachedRaw : null;
          const fallbackCachedRaw =
            !primaryCached && autoFallbackToTranslate && !strictLensOnly && !skipTranslation
              ? this.cacheStore.get({
                  kind: 'ocr',
                  contentHash: fetched.contentHash,
                  targetLang,
                  provider: 'google-translate',
                })
              : null;
          const cached =
            primaryCached ?? (isValidCachedOcr(fallbackCachedRaw) ? fallbackCachedRaw : null);
          if (cached) {
            cacheHits += 1;
            results[i] = {
              source,
              status: 'OK',
              ocrText: cached.ocrText,
              translatedText: skipTranslation ? '' : cached.translatedText,
              detectedLang: cached.detectedLang,
              provider: cached.provider,
              targetLang,
              contentHash: fetched.contentHash,
              cached: true,
            };
            continue;
          }
        }
        uncached.push({ index: i, fetched });
      } catch (error) {
        results[i] = {
          source,
          status: 'FAILED',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          provider: providerId,
          targetLang,
          contentHash: '',
          cached: false,
          error: error instanceof Error ? error.message : String(error ?? 'IMAGE_FETCH_FAILED'),
        };
      }
    }

    if (uncached.length === 0) {
      const finalResults = results.filter((item): item is OcrItemResult => item !== null);
      const summary = summarizeBatchStatus(finalResults.map((r) => r.status));
      return {
        status: summary.status,
        provider: providerId,
        profileId: null,
        sourceLang,
        targetLang,
        total: finalResults.length,
        cacheHits,
        results: finalResults,
        ...(summary.error ? { error: summary.error } : {}),
      };
    }

    let reserved = await this.selectOcrSlots({
      effectiveProviderId,
      requestedProfileId,
      itemCount: uncached.length,
      callerSignal,
    });

    if (!reserved.ok && effectiveProviderId === 'google-lens' && autoFallbackToTranslate) {
      const fallbackReserved = await this.selectOcrSlots({
        effectiveProviderId: 'google-translate',
        requestedProfileId: undefined,
        itemCount: uncached.length,
        callerSignal,
      });
      if (fallbackReserved.ok) {
        effectiveProviderId = 'google-translate';
        reserved = fallbackReserved;
      }
    }

    if (!reserved.ok) {
      for (const entry of uncached) {
        results[entry.index] = {
          source: entry.fetched.source,
          status: 'FAILED',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          provider: providerId,
          targetLang,
          contentHash: entry.fetched.contentHash,
          cached: false,
          error: reserved.error,
        };
      }
      const finalResults = results.filter((item): item is OcrItemResult => item !== null);
      return {
        status: 'FAILED',
        provider: providerId,
        profileId: null,
        sourceLang,
        targetLang,
        total: finalResults.length,
        cacheHits,
        results: finalResults,
        error: reserved.error,
      };
    }

    const { slots } = reserved;
    const primaryProfileId = slots[0]?.profileId ?? null;
    let cacheMutated = false;

    try {
      const batchOutcome = await executeOcrBatchWithSlots(
        {
          host: this.host,
          cacheStore: this.cacheStore,
          providers: this.providers,
          workerClient: this.workerClient,
          lensWorkerClient: this.lensWorkerClient,
          tabManager: this.tabManager,
          findWorkerTranslateProfile: (pref) => this.findWorkerTranslateProfile(pref),
          reserveLegacyLensSlots: (prefIds, maxSlots, sig) =>
            this.reserveLegacyLensSlots(prefIds, maxSlots, sig),
          syncWorkerBatchOutcome: (pid, sid, outputs, meta) =>
            this.syncWorkerBatchOutcome(pid, sid, outputs, meta),
          syncServiceStatus: (ev) => this.syncServiceStatus(ev),
          translateOcrTextsViaLegacyOrWorker: (inp) => this.translateOcrTextsViaLegacyOrWorker(inp),
        },
        {
          slots,
          uncached,
          providerId,
          effectiveProviderId,
          sourceLang,
          targetLang,
          bypassCache: req.bypassCache,
          strictLensOnly,
          autoFallbackToTranslate,
          skipTranslation,
          callerSignal,
        },
      );
      if (batchOutcome.cacheMutated) cacheMutated = true;

      const committedCache = commitOcrOutputsToResults({
        cacheStore: this.cacheStore,
        uncached,
        resolvedOutputs: batchOutcome.working,
        results,
        providerId,
        effectiveProviderId,
        sourceLang,
        targetLang,
        cacheTargetLang,
        strictLensOnly,
        skipTranslation,
      });
      if (committedCache) cacheMutated = true;
    } catch (error) {
      const code = classifyPluginErrorCode(error);
      const msg = errorMessageOf(error, 'OCR_SESSION_FAILED');
      if (isDebuggerDetachedError(error)) {
        for (const slot of slots) {
          slot.markDetached?.();
        }
      }
      if (primaryProfileId && (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED')) {
        const meta =
          effectiveProviderId === 'google-lens'
            ? this.lensWorkerClient.getTrackedTab(primaryProfileId)
            : this.workerClient.getTrackedTab(primaryProfileId);
        this.syncServiceStatus({
          profileId: primaryProfileId,
          serviceId: effectiveProviderId,
          status: 'error',
          errorCode: code,
          message: msg,
          ...(meta ? { tabId: meta.tabId, url: meta.url } : {}),
        });
      }
      this.host.log('WARN', 'OCR_SESSION_FAILED', {
        ...(primaryProfileId ? { profileId: primaryProfileId } : {}),
        reason: msg,
      });
      const itemStatus: OcrResultStatus =
        code === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'FAILED';
      for (const entry of uncached) {
        if (results[entry.index] === null) {
          results[entry.index] = {
            source: entry.fetched.source,
            status: itemStatus,
            ocrText: '',
            translatedText: '',
            detectedLang: '',
            provider: effectiveProviderId,
            targetLang,
            contentHash: entry.fetched.contentHash,
            cached: false,
            error: msg,
          };
        }
      }
    } finally {
      for (const slot of slots) {
        slot.release();
      }
      if (cacheMutated) {
        this.host.events.emit('ocr-updated');
      }
    }

    const finalResults = results.filter((item): item is OcrItemResult => item !== null);
    const summary = summarizeBatchStatus(finalResults.map((r) => r.status));
    return {
      status: summary.status,
      provider: effectiveProviderId,
      profileId: primaryProfileId,
      sourceLang,
      targetLang,
      total: finalResults.length,
      cacheHits,
      results: finalResults,
      ...(summary.error ? { error: summary.error } : {}),
    };
  }

  async translateTexts(
    rawReq: TranslateTextRequest,
    callerSignal?: AbortSignal,
  ): Promise<BatchExecutionResponse<TranslateItemResult>> {
    const req = TranslateTextRequestSchema.parse(rawReq);
    const settings = this.cacheStore.getSettings();
    const requestedProviderId = req.provider ?? settings.provider;
    const chosenProvider = this.providers[requestedProviderId];
    const effectiveProvider = chosenProvider.supportsTextTranslate
      ? chosenProvider
      : this.providers['google-translate'];
    const providerId = effectiveProvider.id;

    const sourceLang = req.sourceLang || settings.sourceLang || 'auto';
    const targetLang = req.targetLang || settings.targetLang || 'zh-CN';
    const requestedProfileId = req.profileId ?? settings.profileId ?? undefined;

    const results: Array<TranslateItemResult | null> = req.texts.map(() => null);
    const uncached: Array<{ index: number; text: string; contentHash: string }> = [];
    let cacheHits = 0;

    for (let i = 0; i < req.texts.length; i += 1) {
      const text = req.texts[i] ?? '';
      const contentHash = sha256Hex(text);
      if (!text.trim()) {
        results[i] = {
          sourceText: text,
          status: 'OK',
          translatedText: '',
          detectedLang: '',
          provider: providerId,
          targetLang,
          contentHash,
          cached: false,
        };
        continue;
      }
      if (!req.bypassCache) {
        const cached = this.cacheStore.get({
          kind: 'translate',
          contentHash,
          targetLang,
          provider: providerId,
        });
        if (cached) {
          cacheHits += 1;
          results[i] = {
            sourceText: text,
            status: 'OK',
            translatedText: cached.translatedText,
            detectedLang: cached.detectedLang,
            provider: providerId,
            targetLang,
            contentHash,
            cached: true,
          };
          continue;
        }
      }
      uncached.push({ index: i, text, contentHash });
    }

    if (uncached.length === 0) {
      const finalResults = results.filter((item): item is TranslateItemResult => item !== null);
      return {
        status: 'OK',
        provider: providerId,
        profileId: null,
        sourceLang,
        targetLang,
        total: finalResults.length,
        cacheHits,
        results: finalResults,
      };
    }

    const reserved = await this.selectTranslateSlot(requestedProfileId, callerSignal);
    if (!reserved.ok) {
      for (const entry of uncached) {
        results[entry.index] = {
          sourceText: entry.text,
          status: 'FAILED',
          translatedText: '',
          detectedLang: '',
          provider: providerId,
          targetLang,
          contentHash: entry.contentHash,
          cached: false,
          error: reserved.error,
        };
      }
      const finalResults = results.filter((item): item is TranslateItemResult => item !== null);
      return {
        status: 'FAILED',
        provider: providerId,
        profileId: null,
        sourceLang,
        targetLang,
        total: finalResults.length,
        cacheHits,
        results: finalResults,
        error: reserved.error,
      };
    }

    const { slot } = reserved;
    let cacheMutated = false;

    try {
      let outputs: ProviderTextOutputItem[];
      if (slot.mode === 'worker') {
        const workerRes = await this.workerClient.translateTexts({
          profileId: slot.profileId,
          texts: uncached.map((u) => u.text),
          sourceLang,
          targetLang,
          signal: slot.controller.signal,
        });
        outputs = workerRes.outputs;
        this.syncWorkerBatchOutcome(slot.profileId, 'google-translate', outputs, workerRes);
      } else {
        outputs = await this.tabManager.withSession(
          {
            profileId: slot.profileId,
            providerId,
            signal: slot.controller.signal,
            purpose: 'chrome-ocr-translate:translate-text',
          },
          async (session) => {
            const legacyOutputs = await effectiveProvider.translateTexts({
              session,
              texts: uncached.map((u) => u.text),
              sourceLang,
              targetLang,
            });
            this.syncWorkerBatchOutcome(slot.profileId, 'google-translate', legacyOutputs, {
              tabId: session.tabId,
              url: session.page.url(),
            });
            return legacyOutputs;
          },
        );
      }

      for (let idx = 0; idx < uncached.length; idx += 1) {
        const entry = uncached[idx];
        if (!entry) continue;
        const output = outputs[idx];
        if (!output) {
          results[entry.index] = {
            sourceText: entry.text,
            status: 'FAILED',
            translatedText: '',
            detectedLang: '',
            provider: providerId,
            targetLang,
            contentHash: entry.contentHash,
            cached: false,
            error: '文本翻译未返回对应条目结果',
          };
          continue;
        }
        if (output.status === 'OK') {
          this.cacheStore.put({
            kind: 'translate',
            contentHash: entry.contentHash,
            sourceLang,
            targetLang,
            provider: providerId,
            sourcePreview: entry.text,
            ocrText: '',
            translatedText: output.translatedText,
            detectedLang: output.detectedLang,
          });
          cacheMutated = true;
        }
        results[entry.index] = {
          sourceText: entry.text,
          status: output.status,
          translatedText: output.translatedText,
          detectedLang: output.detectedLang,
          provider: providerId,
          targetLang,
          contentHash: entry.contentHash,
          cached: false,
          ...(output.error ? { error: output.error } : {}),
        };
      }
    } catch (error) {
      const code = classifyPluginErrorCode(error);
      const msg = errorMessageOf(error, 'TRANSLATE_SESSION_FAILED');
      if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED') {
        const meta = this.workerClient.getTrackedTab(slot.profileId);
        this.syncServiceStatus({
          profileId: slot.profileId,
          serviceId: 'google-translate',
          status: 'error',
          errorCode: code,
          message: msg,
          ...(meta ? { tabId: meta.tabId, url: meta.url } : {}),
        });
      }
      this.host.log('WARN', 'TRANSLATE_SESSION_FAILED', {
        profileId: slot.profileId,
        reason: msg,
      });
      const itemStatus: OcrResultStatus =
        code === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'FAILED';
      for (const entry of uncached) {
        if (results[entry.index] === null) {
          results[entry.index] = {
            sourceText: entry.text,
            status: itemStatus,
            translatedText: '',
            detectedLang: '',
            provider: providerId,
            targetLang,
            contentHash: entry.contentHash,
            cached: false,
            error: msg,
          };
        }
      }
    } finally {
      slot.release();
      if (cacheMutated) {
        this.host.events.emit('ocr-updated');
      }
    }

    const finalResults = results.filter((item): item is TranslateItemResult => item !== null);
    const summary = summarizeBatchStatus(finalResults.map((r) => r.status));
    return {
      status: summary.status,
      provider: providerId,
      profileId: slot.profileId,
      sourceLang,
      targetLang,
      total: finalResults.length,
      cacheHits,
      results: finalResults,
      ...(summary.error ? { error: summary.error } : {}),
    };
  }
}
