import { randomUUID } from 'node:crypto';
import type {
  PluginBrowserSessionHandle,
  PluginBrowserSessionOptions,
  PluginBrowserTabInfo,
  PluginHostSdk,
} from '../../../src/shared/plugin-sdk.js';
import {
  claimDynamicBatch,
  executeClassifyJobFlow,
  executeOrganizeJobFlow,
  type ActiveJobRuntime,
  type StudioExecutorContext,
  type StudioPromptExecutor,
} from './job-executors.js';
import {
  runDirectTranslateDynamicPool,
  type PendingTranslateSegmentItem,
} from './carrier-pool-helper.js';
import {
  buildClassificationPrompt,
  buildOrganizerBatchPrompt,
  parseClassificationResponsePartial,
  parseOrganizerBatchJson,
  splitBatchesByCountAndChars,
  type ClassificationResult,
  type ModelRowResult,
} from './prompt-engine.js';
import type { AiStudioStore } from './store.js';
import {
  AI_STUDIO_NEW_CHAT_URL,
  AI_STUDIO_TAB_URL_RE,
  checkStudioReadyViaWorker,
  discoverStudioModelsInSession,
  discoverStudioModelsViaWorker,
  runStudioPromptInSession,
  runStudioPromptViaWorker,
  type StudioCheckReadyResult,
  type StudioPromptExecutionResult,
} from './studio-driver.js';
import type { StudioImageAttachment } from './studio-worker-client.js';
import type {
  DirectTranslateBatchItemResult,
  DirectTranslateBatchRequest,
  DirectTranslateBatchResponse,
} from './translate-batch.js';
import {
  StudioCooldownRegistry,
  isStudioRateLimitError,
  selectSafeFreeChatModelId,
} from './model-and-cooldown-guard.js';
import {
  reassembleTranslatedSegments,
  resolveContextInputCharBudget,
  segmentTextSafely,
  type SafeTextSegment,
} from './text-segmenter.js';
import {
  normalizeColumnName,
  type ClassifierJobRequest,
  type DirectClassifyRequest,
  type DirectOrganizeRequest,
  type OrganizerJobRequest,
  type StudioJobRecord,
  type StudioModelOption,
  type ThinkingLevel,
} from './types.js';

export { claimDynamicBatch };

export interface StudioDriverAdapter {
  discoverModels(session: PluginBrowserSessionHandle): Promise<{
    currentModelId: string;
    models: StudioModelOption[];
    googleEmail?: string;
  }>;
  runPrompt(
    session: PluginBrowserSessionHandle,
    input: {
      readonly prompt: string;
      readonly modelId: string;
      readonly thinkingLevel: ThinkingLevel;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
    },
  ): Promise<StudioPromptExecutionResult>;
}

const DEFAULT_DRIVER: StudioDriverAdapter = {
  discoverModels: discoverStudioModelsInSession,
  runPrompt: runStudioPromptInSession,
};

export class AiStudioJobRunner {
  private readonly activeJobs = new Map<string, ActiveJobRuntime>();
  private readonly managedPersistentTabs = new Map<string, number>();
  private readonly profileLocks = new Map<string, Promise<unknown>>();
  private readonly cooldownRegistry: StudioCooldownRegistry;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly store: AiStudioStore,
    private readonly driver: StudioDriverAdapter = DEFAULT_DRIVER,
    nowMs: () => number = () => Date.now(),
  ) {
    this.cooldownRegistry = new StudioCooldownRegistry(nowMs);
  }

  getCooldownRegistry(): StudioCooldownRegistry {
    return this.cooldownRegistry;
  }

  hasActiveExecution(): boolean {
    return this.activeJobs.size > 0;
  }

  getActiveJobIds(): string[] {
    return [...this.activeJobs.keys()];
  }

  getActiveProfiles(): string[] {
    const ids = new Set<string>();
    for (const active of this.activeJobs.values()) {
      for (const pid of active.activeProfiles) ids.add(pid);
    }
    return [...ids];
  }

  isProfileRunning(profileId: string): boolean {
    for (const active of this.activeJobs.values()) {
      if (active.activeProfiles.has(profileId)) return true;
    }
    return false;
  }

  isManagedTab(profileId: string, tabId: number): boolean {
    return this.managedPersistentTabs.get(profileId) === tabId;
  }

  forgetManagedTab(profileId: string, tabId?: number): void {
    if (tabId === undefined || this.managedPersistentTabs.get(profileId) === tabId) {
      this.managedPersistentTabs.delete(profileId);
    }
  }

  private readonly trackManagedTab = (profileId: string, tabId: number): void => {
    if (tabId > 0) this.managedPersistentTabs.set(profileId, tabId);
  };

  private readonly invalidateManagedTab = (profileId: string): void => {
    this.managedPersistentTabs.delete(profileId);
  };

  private async withProfileLock<T>(profileId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(profileId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    this.profileLocks.set(profileId, next);
    try {
      return await next;
    } finally {
      if (this.profileLocks.get(profileId) === next) {
        this.profileLocks.delete(profileId);
      }
    }
  }

  async stopProfiles(profileIds: readonly string[]): Promise<void> {
    const targets = new Set(profileIds);
    for (const active of this.activeJobs.values()) {
      for (const pid of active.activeProfiles) {
        if (targets.has(pid)) {
          await this.stopJob(active.jobId, '用户停止了相关浏览器配置文件任务');
          break;
        }
      }
    }
  }

  async stopAll(reason = '插件卸载停止全部 AI Studio 任务'): Promise<void> {
    const ids = [...this.activeJobs.keys()];
    for (const id of ids) {
      await this.stopJob(id, reason);
    }
  }

  async dispose(): Promise<void> {
    await this.stopAll();
    if (this.host.browser.closeTab) {
      await Promise.allSettled(
        [...this.managedPersistentTabs.entries()].map(([profileId, tabId]) =>
          Promise.resolve(this.host.browser.closeTab?.(profileId, tabId)).catch(() => false),
        ),
      );
    }
    this.managedPersistentTabs.clear();
  }

  pauseJob(jobId: string): StudioJobRecord | null {
    const active = this.activeJobs.get(jobId);
    if (active) active.paused = true;
    const existing = this.store.getJob(jobId);
    if (!existing) return null;
    if (existing.status === 'running' || existing.status === 'queued') {
      this.store.updateJob(jobId, {
        status: 'paused',
        message: '任务已暂停（等待当前请求结束后保持进度）',
      });
      this.store.appendLog(jobId, 'INFO', '用户暂停任务');
      this.host.events.emit('ai-studio-updated');
    }
    return this.store.getJob(jobId);
  }

  async resumeJob(jobId: string): Promise<StudioJobRecord | null> {
    const active = this.activeJobs.get(jobId);
    const existing = this.store.getJob(jobId);
    if (!existing) return null;

    if (active) {
      active.paused = false;
      const waiters = active.pauseWaiters.splice(0, active.pauseWaiters.length);
      for (const wake of waiters) wake();
      this.store.updateJob(jobId, {
        status: 'running',
        lastError: null,
        message: '任务已恢复运行',
      });
      this.store.appendLog(jobId, 'INFO', '用户恢复任务');
      this.host.events.emit('ai-studio-updated');
      return this.store.getJob(jobId);
    }

    if (
      existing.status === 'paused' ||
      existing.status === 'stopped' ||
      existing.status === 'failed' ||
      existing.status === 'quota_exceeded'
    ) {
      this.store.updateJob(jobId, {
        status: 'queued',
        lastError: null,
        finishedAtMs: null,
        message: '正在重新续跑未完成行...',
      });
      this.store.appendLog(jobId, 'INFO', '重新续跑任务（自动跳过已写回结果）');
      this.host.events.emit('ai-studio-updated');
      void this.executeJob(jobId).catch((err) => {
        this.host.log('ERROR', 'AI_STUDIO_RESUME_UNHANDLED', {
          reason: err instanceof Error ? err.message : String(err),
          data: { jobId },
        });
      });
    }
    return this.store.getJob(jobId);
  }

  async stopJob(jobId: string, reason = '任务已被手动停止'): Promise<StudioJobRecord | null> {
    const active = this.activeJobs.get(jobId);
    if (active) {
      active.paused = false;
      for (const wake of active.pauseWaiters.splice(0, active.pauseWaiters.length)) wake();
      active.controller.abort(reason);
    }
    const existing = this.store.getJob(jobId);
    if (!existing) return null;
    if (
      existing.status === 'queued' ||
      existing.status === 'running' ||
      existing.status === 'paused'
    ) {
      this.store.updateJob(jobId, {
        status: 'stopped',
        lastError: reason,
        finishedAtMs: Date.now(),
        message: reason,
      });
      this.store.appendLog(jobId, 'WARN', reason);
      this.host.events.emit('ai-studio-updated');
    }
    return this.store.getJob(jobId);
  }

  private async resolveCandidateProfiles(requestedIds: readonly string[]): Promise<string[]> {
    const allProfiles = await this.host.profiles.list();
    const capable = allProfiles.filter(
      (p) =>
        p.supportsTabWorkers ||
        p.supportsAgentBrowser ||
        Boolean(this.host.workers?.isSupported(p.id)),
    );
    const validIds = new Set(capable.map((p) => p.id));
    const settings = this.store.getSettings();
    const serviceReadyIds =
      requestedIds.length === 0 && settings.defaultProfileIds.length === 0
        ? ((await this.host.services?.getReadyProfileIds('ai-studio').catch(() => [])) ?? [])
        : [];
    const sourceIds =
      requestedIds.length > 0
        ? requestedIds
        : settings.defaultProfileIds.length > 0
          ? settings.defaultProfileIds
          : serviceReadyIds;

    let orderedIds: string[];
    if (sourceIds.length > 0) {
      const filtered = sourceIds.filter((id) => validIds.has(id));
      orderedIds = this.host.workboard.sortTargetsOnlineFirst(filtered);
    } else {
      const readyOnline = capable.filter((p) => p.readyForTasks);
      if (readyOnline.length > 0) {
        orderedIds = this.host.workboard.sortTargetsOnlineFirst(readyOnline.map((p) => p.id));
      } else {
        const online = capable.filter((p) => p.online);
        orderedIds = this.host.workboard.sortTargetsOnlineFirst(online.map((p) => p.id));
      }
    }

    if (!this.host.browser.listTabs || orderedIds.length <= 1) return orderedIds;

    const tabStates = await Promise.all(
      orderedIds.map(async (id) => {
        const tabs = (await this.host.browser.listTabs?.(id).catch(() => [])) ?? [];
        return { id, hasStudioTab: tabs.some((tab) => AI_STUDIO_TAB_URL_RE.test(tab.url)) };
      }),
    );
    const withStudioTab: string[] = [];
    const withoutStudioTab: string[] = [];
    for (const entry of tabStates) {
      if (entry.hasStudioTab) withStudioTab.push(entry.id);
      else withoutStudioTab.push(entry.id);
    }
    return [...withStudioTab, ...withoutStudioTab];
  }

  private async withStudioSession<T>(
    profileId: string,
    purpose: string,
    signal: AbortSignal,
    work: (session: PluginBrowserSessionHandle) => Promise<T>,
  ): Promise<T> {
    let tabs: PluginBrowserTabInfo[] = [];
    let listedTabsOk = false;
    if (this.host.browser.listTabs) {
      try {
        tabs = await this.host.browser.listTabs(profileId);
        listedTabsOk = true;
      } catch {
        tabs = [];
      }
    }
    const studioTabs = tabs.filter((tab) => AI_STUDIO_TAB_URL_RE.test(tab.url));
    const managedTabId = this.managedPersistentTabs.get(profileId);
    if (
      listedTabsOk &&
      managedTabId !== undefined &&
      !studioTabs.some((tab) => tab.tabId === managedTabId)
    ) {
      this.managedPersistentTabs.delete(profileId);
    }
    const existingTab =
      (managedTabId !== undefined
        ? studioTabs.find((tab) => tab.tabId === managedTabId)
        : undefined) ?? studioTabs[0];

    const options: PluginBrowserSessionOptions = existingTab
      ? {
          profileId,
          initialUrl: AI_STUDIO_NEW_CHAT_URL,
          reuseTabId: existingTab.tabId,
          skipInitialGotoIfReused: true,
          keepTabOpen: true,
          foreground: false,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal,
          purpose,
        }
      : {
          profileId,
          initialUrl: AI_STUDIO_NEW_CHAT_URL,
          keepTabOpen: true,
          foreground: false,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal,
          purpose,
        };

    return this.host.browser.withSession(options, async (session) => {
      if (!session.reusedExistingTab && typeof session.tabId === 'number') {
        if (!existingTab || session.tabId !== existingTab.tabId) {
          this.managedPersistentTabs.set(profileId, session.tabId);
        }
      }
      return work(session);
    });
  }

  private readonly withProfileExecutor = async <T>(
    profileId: string,
    purpose: string,
    signal: AbortSignal,
    work: (executePrompt: StudioPromptExecutor) => Promise<T>,
  ): Promise<T> => {
    if (this.host.workers?.isSupported(profileId)) {
      return this.withProfileLock(profileId, async () =>
        work(async (input) =>
          runStudioPromptViaWorker(this.host, profileId, {
            ...input,
            managedTabId: this.managedPersistentTabs.get(profileId),
            onManagedTabCreated: this.trackManagedTab,
            onManagedTabInvalidated: this.invalidateManagedTab,
          }),
        ),
      );
    }
    return this.withStudioSession(profileId, purpose, signal, async (session) =>
      work((input) => this.driver.runPrompt(session, input)),
    );
  };

  async ensureServiceReady(
    profileId: string,
    signal: AbortSignal,
  ): Promise<StudioCheckReadyResult> {
    if (this.host.workers?.isSupported(profileId)) {
      const res = await this.withProfileLock(profileId, () =>
        checkStudioReadyViaWorker(this.host, profileId, {
          signal,
          managedTabId: this.managedPersistentTabs.get(profileId),
          onManagedTabCreated: this.trackManagedTab,
          onManagedTabInvalidated: this.invalidateManagedTab,
        }),
      );
      if (res.googleEmail) this.store.upsertProfileAccount(profileId, res.googleEmail);
      return res;
    }

    const reservation = await this.host.workboard.tryReserve([profileId]);
    if (reservation.reservedIds.length === 0) {
      throw Error('所选浏览器当前忙碌，请稍后再试');
    }
    try {
      const discovered = await this.withStudioSession(
        profileId,
        'ai-studio-workbench:service-check',
        signal,
        async (session) => this.driver.discoverModels(session),
      );
      if (discovered.googleEmail) {
        this.store.upsertProfileAccount(profileId, discovered.googleEmail);
      }
      return {
        ok: true,
        ready: true,
        googleEmail: discovered.googleEmail ?? '',
        currentModelId: discovered.currentModelId,
        tabId: this.managedPersistentTabs.get(profileId) ?? 0,
        url: AI_STUDIO_NEW_CHAT_URL,
      };
    } finally {
      this.host.workboard.releaseReservation(reservation.reservedIds);
    }
  }

  async discoverModels(requestedProfileId?: string): Promise<{
    currentModelId: string;
    models: StudioModelOption[];
    profileId: string;
  }> {
    const candidates = await this.resolveCandidateProfiles(
      requestedProfileId ? [requestedProfileId] : [],
    );
    const profileId = candidates[0];
    if (!profileId) {
      throw Error('未找到在线的 Chrome 配置文件，请先启动至少一个已登录 Google 的浏览器窗口');
    }

    const nonCdp = Boolean(this.host.workers?.isSupported(profileId));
    const reservation = nonCdp
      ? { reservedIds: [] as string[], busyIds: [] as string[] }
      : await this.host.workboard.tryReserve([profileId]);
    if (!nonCdp && reservation.reservedIds.length === 0) {
      throw Error('所选浏览器当前忙碌，请稍后再试');
    }

    const ctrl = new AbortController();
    const onHostAbort = () => ctrl.abort('PLUGIN_DEACTIVATED');
    if (this.host.signal.aborted) ctrl.abort('PLUGIN_DEACTIVATED');
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    try {
      const result = nonCdp
        ? await this.withProfileLock(profileId, () =>
            discoverStudioModelsViaWorker(this.host, profileId, {
              signal: ctrl.signal,
              managedTabId: this.managedPersistentTabs.get(profileId),
              onManagedTabCreated: this.trackManagedTab,
              onManagedTabInvalidated: this.invalidateManagedTab,
            }),
          )
        : await this.withStudioSession(
            profileId,
            'ai-studio-workbench:discover-models',
            ctrl.signal,
            async (session) => this.driver.discoverModels(session),
          );
      if (result.googleEmail) this.store.upsertProfileAccount(profileId, result.googleEmail);
      this.store.saveCachedModels(result.models);
      const freeModels = this.store.listFreeCachedModels();
      this.host.events.emit('ai-studio-updated');
      return { currentModelId: result.currentModelId, models: freeModels, profileId };
    } finally {
      this.host.signal.removeEventListener('abort', onHostAbort);
      if (reservation.reservedIds.length > 0) {
        this.host.workboard.releaseReservation(reservation.reservedIds);
      }
    }
  }

  private logThinkingFallbackIfNeeded(
    modelId: string,
    requestedThinkingLevel: ThinkingLevel,
    res: { readonly actualThinkingLevel?: string | null; readonly thinkingFallbackUsed?: boolean },
  ): void {
    if (!res.thinkingFallbackUsed) return;
    this.host.log('INFO', 'AI_STUDIO_THINKING_FALLBACK', {
      reason: `模型 ${modelId} 不支持 ${requestedThinkingLevel}，已自适应回退到 ${res.actualThinkingLevel ?? '默认'}`,
      data: {
        modelId,
        requestedThinkingLevel,
        actualThinkingLevel: res.actualThinkingLevel ?? null,
      },
    });
  }

  async runDirectOrganize(req: DirectOrganizeRequest): Promise<{
    modelId: string;
    thinkingLevel: ThinkingLevel;
    results: ModelRowResult[];
    missingRows: number[];
    rawText: string;
  }> {
    const settings = this.store.getSettings();
    const modelId = req.studioModelId ?? settings.studioModelId;
    const thinkingLevel = req.thinkingLevel ?? settings.thinkingLevel;
    const candidates = await this.resolveCandidateProfiles(req.profileIds);
    const profileId = candidates[0];
    if (!profileId) throw Error('未找到在线且空闲的 Chrome 配置文件');
    const nonCdp = Boolean(this.host.workers?.isSupported(profileId));
    const reservation = nonCdp
      ? { reservedIds: [] as string[], busyIds: [] as string[] }
      : await this.host.workboard.tryReserve([profileId]);
    if (!nonCdp && reservation.reservedIds.length === 0) {
      throw Error('所选浏览器当前被占用，请稍后再试');
    }
    const ctrl = new AbortController();
    const timeoutTimer = setTimeout(() => ctrl.abort('DIRECT_TIMEOUT'), 180_000);
    try {
      const prompt = buildOrganizerBatchPrompt(req.rows);
      const res = await this.withProfileExecutor(
        profileId,
        'ai-studio-workbench:direct-organize',
        ctrl.signal,
        (executePrompt) =>
          executePrompt({
            prompt,
            modelId,
            thinkingLevel,
            timeoutMs: settings.responseTimeoutSeconds * 1000,
            signal: ctrl.signal,
          }),
      );
      if (!res.ok) throw Error(res.error || 'AI Studio 返回失败');
      this.logThinkingFallbackIfNeeded(modelId, thinkingLevel, res);
      const parsed = parseOrganizerBatchJson(
        res.text,
        req.rows.map((r) => r.rowNumber),
      );
      return {
        modelId,
        thinkingLevel,
        results: parsed.results,
        missingRows: parsed.missingRows,
        rawText: res.text,
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (reservation.reservedIds.length > 0) {
        this.host.workboard.releaseReservation(reservation.reservedIds);
      }
    }
  }

  async runDirectClassify(req: DirectClassifyRequest): Promise<{
    modelId: string;
    thinkingLevel: ThinkingLevel;
    results: ClassificationResult[];
    retryRows: number[];
    errors: string[];
    rawText: string;
  }> {
    const settings = this.store.getSettings();
    const modelId = req.studioModelId ?? settings.studioModelId;
    const thinkingLevel = req.thinkingLevel ?? settings.thinkingLevel;
    const candidates = await this.resolveCandidateProfiles(req.profileIds);
    const profileId = candidates[0];
    if (!profileId) throw Error('未找到在线且空闲的 Chrome 配置文件');
    const nonCdp = Boolean(this.host.workers?.isSupported(profileId));
    const reservation = nonCdp
      ? { reservedIds: [] as string[], busyIds: [] as string[] }
      : await this.host.workboard.tryReserve([profileId]);
    if (!nonCdp && reservation.reservedIds.length === 0) {
      throw Error('所选浏览器当前被占用，请稍后再试');
    }
    const ctrl = new AbortController();
    const timeoutTimer = setTimeout(() => ctrl.abort('DIRECT_TIMEOUT'), 180_000);
    try {
      const prompt = buildClassificationPrompt(req.items, req.categories, req.examples);
      const res = await this.withProfileExecutor(
        profileId,
        'ai-studio-workbench:direct-classify',
        ctrl.signal,
        (executePrompt) =>
          executePrompt({
            prompt,
            modelId,
            thinkingLevel,
            timeoutMs: settings.responseTimeoutSeconds * 1000,
            signal: ctrl.signal,
          }),
      );
      if (!res.ok) throw Error(res.error || 'AI Studio 返回失败');
      this.logThinkingFallbackIfNeeded(modelId, thinkingLevel, res);
      const parsed = parseClassificationResponsePartial(
        res.text,
        req.items.map((it) => it.row),
        req.categories,
      );
      return {
        modelId,
        thinkingLevel,
        results: parsed.results,
        retryRows: parsed.retryRows,
        errors: parsed.errors,
        rawText: res.text,
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (reservation.reservedIds.length > 0) {
        this.host.workboard.releaseReservation(reservation.reservedIds);
      }
    }
  }

  private async resolveTranslateCarrierProfiles(
    requestedIds: readonly string[],
  ): Promise<string[]> {
    if (requestedIds.length > 0) {
      const allProfiles = await this.host.profiles.list().catch(() => []);
      const onlineCapableIds = new Set(
        allProfiles
          .filter(
            (p) =>
              p.online &&
              (p.supportsTabWorkers ||
                p.supportsAgentBrowser ||
                Boolean(this.host.workers?.isSupported(p.id))),
          )
          .map((p) => p.id),
      );
      const filtered = requestedIds.filter((id) => onlineCapableIds.has(id));
      return this.host.workboard.sortTargetsOnlineFirst(filtered);
    }

    if (this.host.services) {
      const readyIds = await this.host.services.getReadyProfileIds('ai-studio').catch(() => []);
      if (readyIds.length === 0) return [];
      const allProfiles = await this.host.profiles.list().catch(() => []);
      const onlineCapableIds = new Set(
        allProfiles
          .filter(
            (p) =>
              p.online &&
              (p.supportsTabWorkers ||
                p.supportsAgentBrowser ||
                Boolean(this.host.workers?.isSupported(p.id))),
          )
          .map((p) => p.id),
      );
      const filtered = readyIds.filter((id) => onlineCapableIds.has(id));
      return this.host.workboard.sortTargetsOnlineFirst(filtered);
    }

    return await this.resolveCandidateProfiles([]);
  }

  async runDirectVisionPrompt(
    input: {
      readonly prompt: string;
      readonly images: readonly StudioImageAttachment[];
      readonly profileId?: string;
      readonly modelId?: string;
      readonly thinkingLevel?: ThinkingLevel;
      readonly timeoutMs?: number;
    },
    callerSignal?: AbortSignal,
  ): Promise<{
    readonly ok: boolean;
    readonly text: string;
    readonly error: string;
    readonly elapsedMs: number;
    readonly profileId: string;
    readonly tabId: number;
    readonly modelId: string;
    readonly attachedImageCount: number;
    readonly actualThinkingLevel?: string | null;
    readonly thinkingFallbackUsed?: boolean;
  }> {
    const settings = this.store.getSettings();
    const cachedModels = this.store.listCachedModels();
    const modelCheck = selectSafeFreeChatModelId({
      ...(input.modelId ? { requestedModelId: input.modelId } : {}),
      configuredDefaultModelId: settings.studioModelId,
      discoveredModels: cachedModels,
    });
    if (!modelCheck.ok) {
      throw Error(modelCheck.reason);
    }
    const modelId = modelCheck.modelId;
    const thinkingLevel = input.thinkingLevel ?? settings.thinkingLevel;
    const timeoutMs = input.timeoutMs ?? settings.responseTimeoutSeconds * 1000;

    const candidates = await this.resolveTranslateCarrierProfiles(
      input.profileId ? [input.profileId] : [],
    );
    const profileId = candidates[0];
    if (!profileId) {
      throw Error('AI_STUDIO_NO_READY_CARRIER: 未找到就绪的 AI Studio 浏览器载体');
    }
    const cd = this.cooldownRegistry.getActiveCooldown(profileId, modelId);
    if (cd) {
      throw Error(`AI_STUDIO_COOLDOWN_ACTIVE: 模型 ${modelId} 正在限流冷却中（${cd.reason}）`);
    }
    if (!this.host.workers?.isSupported(profileId)) {
      throw Error(
        `CAPABILITY_MISSING: 浏览器 ${profileId} 不支持无 CDP TabWorker，请重载扩展后重试`,
      );
    }
    const combinedSignal = callerSignal
      ? AbortSignal.any([this.host.signal, callerSignal])
      : this.host.signal;
    const res = await this.withProfileLock(profileId, () =>
      runStudioPromptViaWorker(this.host, profileId, {
        prompt: input.prompt,
        images: input.images,
        modelId,
        thinkingLevel,
        timeoutMs,
        signal: combinedSignal,
        managedTabId: this.managedPersistentTabs.get(profileId),
        onManagedTabCreated: this.trackManagedTab,
        onManagedTabInvalidated: this.invalidateManagedTab,
      }),
    );
    if (!res.ok && isStudioRateLimitError(res.error)) {
      this.cooldownRegistry.recordCooldown({
        profileId,
        modelId,
        durationMs: 60_000,
        reason: res.error,
      });
    }
    this.logThinkingFallbackIfNeeded(modelId, thinkingLevel, res);
    return {
      ok: res.ok,
      text: res.text,
      error: res.error,
      elapsedMs: res.elapsedMs,
      profileId,
      tabId: res.tabId,
      modelId,
      attachedImageCount: res.attachedImageCount ?? 0,
      ...(res.actualThinkingLevel ? { actualThinkingLevel: res.actualThinkingLevel } : {}),
      ...(res.thinkingFallbackUsed ? { thinkingFallbackUsed: true } : {}),
    };
  }

  async runDirectTranslateBatch(
    req: DirectTranslateBatchRequest,
    callerSignal?: AbortSignal,
  ): Promise<DirectTranslateBatchResponse> {
    const settings = this.store.getSettings();
    const cachedModels = this.store.listCachedModels();
    const modelCheck = selectSafeFreeChatModelId({
      ...(req.studioModelId ? { requestedModelId: req.studioModelId } : {}),
      configuredDefaultModelId: settings.studioModelId,
      discoveredModels: cachedModels,
    });
    if (!modelCheck.ok) {
      return {
        status: 'FAILED',
        modelId: req.studioModelId ?? settings.studioModelId,
        results: req.texts.map((t) =>
          t.trim()
            ? { status: 'FAILED', translatedText: '', error: modelCheck.reason }
            : { status: 'OK', translatedText: '' },
        ),
        error: modelCheck.reason,
      };
    }
    const modelId = modelCheck.modelId;
    const thinkingLevel = req.thinkingLevel ?? settings.thinkingLevel;

    const results: Array<DirectTranslateBatchItemResult | null> = req.texts.map(() => null);
    let maxBatchCharBudget = resolveContextInputCharBudget(req.context);
    const itemPlans = new Map<number, readonly SafeTextSegment[]>();
    const pendingSegments: PendingTranslateSegmentItem[] = [];
    let nextFlatIdx = 0;

    for (let i = 0; i < req.texts.length; i += 1) {
      const text = req.texts[i] ?? '';
      if (!text.trim()) {
        results[i] = { status: 'OK', translatedText: '' };
      } else {
        const itemCharBudget = resolveContextInputCharBudget(req.context, text);
        if (itemCharBudget > maxBatchCharBudget) {
          maxBatchCharBudget = itemCharBudget;
        }
        const plan = segmentTextSafely({
          text,
          field: req.context,
          maxChars: itemCharBudget,
        });
        itemPlans.set(i, plan.segments);
        for (const seg of plan.segments) {
          pendingSegments.push({
            idx: nextFlatIdx,
            origItemIdx: i,
            segment: seg,
            text: seg.text,
          });
          nextFlatIdx += 1;
        }
      }
    }

    if (pendingSegments.length === 0) {
      return {
        status: 'OK',
        modelId,
        results: results.map((r) => r ?? { status: 'OK', translatedText: '' }),
      };
    }

    const candidates = await this.resolveTranslateCarrierProfiles(req.profileIds);
    if (candidates.length === 0) {
      const errMsg = 'AI_STUDIO_NO_READY_CARRIER: 未找到就绪的 AI Studio 浏览器载体';
      return {
        status: 'FAILED',
        modelId,
        results: results.map((r) => r ?? { status: 'FAILED', translatedText: '', error: errMsg }),
        error: errMsg,
      };
    }

    // Respect scoped rate-limit cooldowns strictly; NEVER bypass cooldowns by rotating accounts.
    const availableAfterCooldown = candidates.filter(
      (pid) => this.cooldownRegistry.getActiveCooldown(pid, modelId) === null,
    );
    if (availableAfterCooldown.length === 0) {
      const firstCd = this.cooldownRegistry.getActiveCooldown(candidates[0] ?? '', modelId);
      const errMsg = `AI_STUDIO_COOLDOWN_ACTIVE: 模型 ${modelId} 正在限流冷却中（${firstCd?.reason ?? 'QUOTA_EXCEEDED'}）`;
      return {
        status: 'QUOTA_EXCEEDED',
        modelId,
        results: results.map((r) => r ?? { status: 'FAILED', translatedText: '', error: errMsg }),
        error: errMsg,
      };
    }

    const nonCdpIds = availableAfterCooldown.filter((id) =>
      Boolean(this.host.workers?.isSupported(id)),
    );
    const legacyIds = availableAfterCooldown.filter((id) => !this.host.workers?.isSupported(id));
    let reservedLegacy: string[] = [];
    if (legacyIds.length > 0) {
      const reservation = await this.host.workboard.tryReserve(legacyIds);
      reservedLegacy = reservation.reservedIds;
    }
    const usableProfiles = [...nonCdpIds, ...reservedLegacy];
    if (usableProfiles.length === 0) {
      const errMsg = 'AI_STUDIO_CARRIER_BUSY: AI Studio 浏览器载体当前正忙，请稍后重试';
      return {
        status: 'FAILED',
        modelId,
        results: results.map((r) => r ?? { status: 'FAILED', translatedText: '', error: errMsg }),
        error: errMsg,
      };
    }

    const maxItemsPerBatch = req.context === 'audio' ? 3 : req.context === 'ocr' ? 10 : 15;
    const chunks = splitBatchesByCountAndChars(
      pendingSegments,
      maxItemsPerBatch,
      maxBatchCharBudget,
      (it) => it.text.length,
    );

    const localCtrl = new AbortController();
    const timeoutTimer = setTimeout(
      () => localCtrl.abort('DIRECT_TRANSLATE_TIMEOUT'),
      Math.min(600_000, Math.max(180_000, chunks.length * 120_000)),
    );
    const combinedSignal = callerSignal
      ? AbortSignal.any([this.host.signal, callerSignal, localCtrl.signal])
      : AbortSignal.any([this.host.signal, localCtrl.signal]);

    let gateError: string | null = null;
    let quotaError: string | null = null;
    let lastError = '';
    let observedThinkingLevel: string | undefined;
    let observedThinkingFallback = false;
    let segmentTranslations: ReadonlyMap<number, ReadonlyMap<number, string>> = new Map();

    try {
      const poolResult = await runDirectTranslateDynamicPool({
        host: this.host,
        req,
        initialUsableProfiles: usableProfiles,
        initialReservedLegacy: reservedLegacy,
        ...(req.profileIds.length > 0 ? { lockedFixedProfileIds: usableProfiles } : {}),
        chunks,
        modelId,
        thinkingLevel,
        responseTimeoutSeconds: settings.responseTimeoutSeconds,
        cooldownRegistry: this.cooldownRegistry,
        combinedSignal,
        withProfileExecutor: (pid, label, sig, fn) => this.withProfileExecutor(pid, label, sig, fn),
        onThinkingFallback: (mId, tLvl, r) => this.logThinkingFallbackIfNeeded(mId, tLvl, r),
      });
      gateError = poolResult.gateError;
      quotaError = poolResult.quotaError;
      lastError = poolResult.lastError;
      observedThinkingLevel = poolResult.observedThinkingLevel;
      observedThinkingFallback = poolResult.observedThinkingFallback;
      segmentTranslations = poolResult.segmentTranslations;
    } finally {
      clearTimeout(timeoutTimer);
      if (reservedLegacy.length > 0) {
        this.host.workboard.releaseReservation(reservedLegacy);
      }
    }

    const fallbackErr = gateError ?? quotaError ?? (lastError || 'AI Studio 翻译未返回有效结果');
    const missingStatus: DirectTranslateBatchItemResult['status'] = gateError
      ? 'VERIFICATION_REQUIRED'
      : 'FAILED';

    // All-or-nothing assembly per original item: ONLY commit if ALL segments of that item succeeded!
    for (const [origIdx, segments] of itemPlans.entries()) {
      const translatedMap = segmentTranslations.get(origIdx) ?? new Map<number, string>();
      const assembled = reassembleTranslatedSegments(segments, translatedMap);
      if (assembled.complete) {
        results[origIdx] = { status: 'OK', translatedText: assembled.joinedText };
      } else {
        results[origIdx] = {
          status: missingStatus,
          translatedText: '',
          error:
            segments.length > 1
              ? `分段翻译未齐全（缺少第 ${assembled.missingSegmentIndices.map((i) => i + 1).join(',')} / ${segments.length} 段）：${fallbackErr}`
              : fallbackErr,
        };
      }
    }

    const finalResults: DirectTranslateBatchItemResult[] = results.map(
      (r) =>
        r ?? {
          status: missingStatus,
          translatedText: '',
          error: fallbackErr,
        },
    );

    const anyVerifiedGate = finalResults.some((r) => r.status === 'VERIFICATION_REQUIRED');
    const anyNonEmptyOk = [...itemPlans.keys()].some((idx) => finalResults[idx]?.status === 'OK');
    const batchStatus: DirectTranslateBatchResponse['status'] =
      anyVerifiedGate && !anyNonEmptyOk
        ? 'VERIFICATION_REQUIRED'
        : anyNonEmptyOk
          ? 'OK'
          : quotaError
            ? 'QUOTA_EXCEEDED'
            : 'FAILED';

    return {
      status: batchStatus,
      modelId,
      results: finalResults,
      ...(batchStatus !== 'OK' ? { error: fallbackErr } : {}),
      ...(observedThinkingLevel ? { actualThinkingLevel: observedThinkingLevel } : {}),
      ...(observedThinkingFallback ? { thinkingFallbackUsed: true } : {}),
    };
  }

  async createAndStartOrganizeJob(req: OrganizerJobRequest): Promise<StudioJobRecord> {
    if (req.endRow > 0 && req.endRow < req.startRow) {
      throw Error('结束行不能小于开始行；填 0 表示到表尾');
    }
    const now = Date.now();
    const job: StudioJobRecord = {
      id: `ais_${now.toString(36)}_${randomUUID().slice(0, 8)}`,
      kind: 'organize',
      status: 'queued',
      config: req,
      sheetTitle: '',
      totalRows: 0,
      currentRow: req.startRow,
      processedRows: 0,
      skippedRows: 0,
      failedRows: 0,
      message: '已进入队列，正在连接 Google Sheets...',
      lastError: null,
      createdAtMs: now,
      updatedAtMs: now,
      finishedAtMs: null,
    };
    this.store.createJob(job);
    this.store.appendLog(job.id, 'INFO', `创建文案整理任务（起始行 ${req.startRow}）`);
    this.host.events.emit('ai-studio-updated');
    void this.executeJob(job.id).catch((err) => {
      this.host.log('ERROR', 'AI_STUDIO_ORGANIZE_UNHANDLED', {
        reason: err instanceof Error ? err.message : String(err),
        data: { jobId: job.id },
      });
    });
    return this.store.getJob(job.id) ?? job;
  }

  async createAndStartClassifyJob(req: ClassifierJobRequest): Promise<StudioJobRecord> {
    if (req.endRow > 0 && req.endRow < req.startRow) {
      throw Error('结束行不能小于开始行；填 0 表示到表尾');
    }
    const sourceCol = normalizeColumnName(req.sourceColumn);
    const targetCol = normalizeColumnName(req.targetColumn);
    if (sourceCol === targetCol) throw Error('来源列和写回列不能相同');
    const normalizedReq: ClassifierJobRequest = {
      ...req,
      sourceColumn: sourceCol,
      targetColumn: targetCol,
    };
    const now = Date.now();
    const job: StudioJobRecord = {
      id: `ais_${now.toString(36)}_${randomUUID().slice(0, 8)}`,
      kind: 'classify',
      status: 'queued',
      config: normalizedReq,
      sheetTitle: '',
      totalRows: 0,
      currentRow: normalizedReq.startRow,
      processedRows: 0,
      skippedRows: 0,
      failedRows: 0,
      message: '已进入队列，正在读取分类目录...',
      lastError: null,
      createdAtMs: now,
      updatedAtMs: now,
      finishedAtMs: null,
    };
    this.store.createJob(job);
    this.store.appendLog(job.id, 'INFO', `创建 AI 分类任务（${sourceCol} 列 -> ${targetCol} 列）`);
    this.host.events.emit('ai-studio-updated');
    void this.executeJob(job.id).catch((err) => {
      this.host.log('ERROR', 'AI_STUDIO_CLASSIFY_UNHANDLED', {
        reason: err instanceof Error ? err.message : String(err),
        data: { jobId: job.id },
      });
    });
    return this.store.getJob(job.id) ?? job;
  }

  private readonly waitIfPaused = async (runtime: ActiveJobRuntime): Promise<void> => {
    while (runtime.paused && !runtime.controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        runtime.pauseWaiters.push(resolve);
      });
    }
  };

  private readonly runProfileWorker = async (
    profileId: string,
    runtime: ActiveJobRuntime,
    work: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> => {
    if (this.host.workers?.isSupported(profileId)) {
      runtime.activeProfiles.add(profileId);
      try {
        await work(runtime.controller.signal);
      } finally {
        runtime.activeProfiles.delete(profileId);
      }
      return;
    }

    await this.host.workboard.runSoldier(profileId, async (soldierCtx) => {
      runtime.activeProfiles.add(profileId);
      let releasePermit: (() => void) | null = null;
      const workerSignal = AbortSignal.any([soldierCtx.signal, runtime.controller.signal]);
      try {
        releasePermit = await this.host.workboard.acquireCarrierSlotAndLaunch({
          carrierId: profileId,
          signal: workerSignal,
          allowAutoLaunch: false,
          launchTimeoutMs: 25_000,
        });
        await work(workerSignal);
      } finally {
        runtime.activeProfiles.delete(profileId);
        releasePermit?.();
      }
    });
  };

  private executorContext(): StudioExecutorContext {
    return {
      host: this.host,
      store: this.store,
      waitIfPaused: this.waitIfPaused,
      runProfileWorker: this.runProfileWorker,
      withProfileExecutor: this.withProfileExecutor,
    };
  }

  private async executeJob(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) return;

    const jobCtrl = new AbortController();
    const onHostAbort = () => jobCtrl.abort('PLUGIN_DEACTIVATED');
    if (this.host.signal.aborted) jobCtrl.abort('PLUGIN_DEACTIVATED');
    this.host.signal.addEventListener('abort', onHostAbort, { once: true });

    const runtime: ActiveJobRuntime = {
      jobId,
      controller: jobCtrl,
      activeProfiles: new Set<string>(),
      paused: false,
      pauseWaiters: [],
    };
    this.activeJobs.set(jobId, runtime);

    let reservedLegacyProfiles: string[] = [];
    try {
      const candidates = await this.resolveCandidateProfiles(job.config.profileIds ?? []);
      if (candidates.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: '未找到在线且支持受控浏览器的 Chrome 配置文件',
          message: '无可用在线 Chrome 配置文件',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('ai-studio-updated');
        return;
      }

      const nonCdpIds = candidates.filter((id) => Boolean(this.host.workers?.isSupported(id)));
      const legacyIds = candidates.filter((id) => !this.host.workers?.isSupported(id));
      if (legacyIds.length > 0) {
        const reservation = await this.host.workboard.tryReserve(legacyIds);
        reservedLegacyProfiles = reservation.reservedIds;
      }
      const usableProfiles = [...nonCdpIds, ...reservedLegacyProfiles];
      if (usableProfiles.length === 0) {
        this.store.updateJob(jobId, {
          status: 'failed',
          lastError: '所选 Chrome 配置文件均被占用，请稍后重试',
          message: '所选浏览器配置文件忙碌中',
          finishedAtMs: Date.now(),
        });
        this.host.events.emit('ai-studio-updated');
        return;
      }

      this.store.updateJob(jobId, { status: 'running', lastError: null });
      this.host.events.emit('ai-studio-updated');

      if (job.kind === 'organize') {
        await executeOrganizeJobFlow(
          this.executorContext(),
          jobId,
          job.config as OrganizerJobRequest,
          usableProfiles,
          runtime,
        );
      } else {
        await executeClassifyJobFlow(
          this.executorContext(),
          jobId,
          job.config as ClassifierJobRequest,
          usableProfiles,
          runtime,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const current = this.store.getJob(jobId);
      if (current?.status !== 'stopped') {
        const mappedStatus = msg.startsWith('VERIFICATION_REQUIRED:')
          ? 'verification_required'
          : msg.startsWith('LOGIN_REQUIRED:')
            ? 'login_required'
            : 'failed';
        this.store.updateJob(jobId, {
          status: mappedStatus,
          lastError: msg,
          message: msg,
          finishedAtMs: Date.now(),
        });
        this.store.appendLog(jobId, 'ERROR', msg);
      }
      this.host.events.emit('ai-studio-updated');
    } finally {
      this.host.signal.removeEventListener('abort', onHostAbort);
      if (reservedLegacyProfiles.length > 0) {
        this.host.workboard.releaseReservation(reservedLegacyProfiles);
      }
      this.activeJobs.delete(jobId);
    }
  }
}
