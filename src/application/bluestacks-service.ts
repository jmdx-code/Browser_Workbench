import type { CompatibleRepository } from '../domain/persistence.js';
import { ProductError, failError } from '../domain/workspace.js';
import {
  BluestacksInstanceIdsInput,
  BluestacksInviterSettings,
  BluestacksInviterSettingsPatch,
  BluestacksPosterSettings,
  BluestacksPosterSettingsPatch,
  BluestacksRiskLimitSettings,
  type BluestacksBumperMode,
  type BluestacksInstance,
  type BluestacksState,
} from '../shared/bluestacks.js';
import { BumperSettings } from '../shared/group-bumper.js';
import type { PostBumpRecordsPort } from '../shared/post-bump-records.js';
import type { FeatureExecutionRegistry } from './feature-execution-registry.js';
import type { Workboard } from './workboard.js';
import {
  ensureInstanceOnlineForSchedule,
  parseStopInput as parseBsStopInput,
  pumpWorkerPool,
  runScheduledInstanceStep,
  startBumperRun,
  stopBumper as stopBsBumper,
} from './bluestacks/bs-bumper.js';
import {
  closeInstanceForce,
  startActive,
  startInviter,
  startPoster,
  stopAllForInstances,
} from './bluestacks/bs-extra-modules.js';
import {
  arrangeWindowsOp,
  buildServiceState,
  closeInstancesOp,
  inspectInstancesOp,
  installApkOp,
  launchInstancesOp,
  loginInstanceOp,
  showInstanceOp,
  stopInstanceOps,
  switchIdentityOp,
} from './bluestacks/bs-instance-ops.js';
import { startBatchLogin, stopBatchLogin } from './bluestacks/bs-batch-login.js';
import {
  runScheduledHealthCheckStep,
  startHealthCheck,
  stopHealthCheck,
} from './bluestacks/bs-patrols.js';
import {
  runDirectPosterForSheet,
  runDirectPostsForSheet,
  runScheduledActiveStep,
  runScheduledInviterStep,
  runScheduledPosterStep,
  syncOnlineInstanceIdentityForSheet,
} from './bluestacks/bs-scheduled-and-sheets.js';
import {
  type BluestacksActiveRunnerPort,
  type BluestacksActiveStepParam,
  type BluestacksBumperRunnerPort,
  type BluestacksDeviceController,
  type BluestacksExtraRunners,
  type BluestacksInviterRunnerPort,
  type BluestacksPosterRunnerPort,
  type BluestacksServiceContext,
  type BluestacksServiceRepository,
  type ExtraExecutionKind,
  createBluestacksServiceContext,
  hasActiveExecution as hasBsActiveExecution,
  hasExtraExecution as hasBsExtraExecution,
  invalidateDiscoveryCache,
  isExternallyBusy,
  isProfileRunning as isBsProfileRunning,
  stopExtraWorkers,
} from './bluestacks/bs-types.js';
export type {
  BluestacksActiveRunnerPort,
  BluestacksActiveStepParam,
  BluestacksBumperRunnerPort,
  BluestacksDeviceController,
  BluestacksExtraRunners,
  BluestacksInviterRunnerPort,
  BluestacksPosterRunnerPort,
  BluestacksServiceRepository,
};
export class BluestacksService {
  private readonly ctx: BluestacksServiceContext;
  constructor(
    repo: CompatibleRepository<BluestacksServiceRepository>,
    devices: BluestacksDeviceController,
    runner: BluestacksBumperRunnerPort,
    registry?: FeatureExecutionRegistry,
    extra?: BluestacksExtraRunners,
  ) {
    this.ctx = createBluestacksServiceContext(repo, devices, runner, registry, extra);
    const initialWorkboard = this.ctx.workboard;
    void Promise.resolve(repo.savedSettings())
      .then((s) => {
        if (this.ctx.workboard === initialWorkboard && s?.bumperSettings?.maxConcurrentProfiles) {
          initialWorkboard.bluestacksPermits.setLimit(
            Math.max(1, Math.min(50, Math.round(s.bumperSettings.maxConcurrentProfiles))),
          );
        }
      })
      .catch(() => {});
    if (!registry) return;
    for (const [id, label, mode] of [
      ['bluestacks-group-bumper', '蓝蝶小组顶贴', 'group'],
      ['bluestacks-page-bumper', '蓝蝶专页顶贴', 'page'],
    ] as const) {
      registry.register({
        id,
        label,
        isProfileRunning: (instId) => this.isProfileRunning(instId, mode),
        hasActiveExecution: () => this.hasActiveExecution(mode),
        stopProfiles: async (ids) => void (await this.stopBumper(ids, mode)),
      });
    }
    for (const [id, label, kind] of [
      ['bluestacks-active', '蓝蝶活跃账号', 'active'],
      ['bluestacks-group-poster', '蓝蝶小组发帖', 'poster'],
      ['bluestacks-group-inviter', '蓝蝶小组邀请人', 'inviter'],
    ] as const) {
      registry.register({
        id,
        label,
        isProfileRunning: (instId) =>
          this.ctx.extraWorkers.get(instId)?.kind === kind ||
          this.ctx.queuedExtraTasks.get(instId)?.kind === kind,
        hasActiveExecution: () => this.hasExtraExecution(kind),
        stopProfiles: async (ids) => void (await this.stopExtra(kind, ids)),
      });
    }
    for (const [id, label, kind, stopAll, extraBusy, extraActive] of [
      [
        'bluestacks-batch-login',
        '蓝蝶批量登录',
        'batch-login',
        () => this.stopBatchLogin(),
        (pid: string) => this.ctx.loggingInIds.has(pid),
        () => Boolean(this.ctx.batchLoginState?.running) || this.ctx.loggingInIds.size > 0,
      ],
      [
        'bluestacks-health-check',
        '蓝蝶健康体检',
        'health-check',
        () => this.stopHealthCheck(),
        () => false,
        () => Boolean(this.ctx.healthCheckState?.running),
      ],
    ] as const) {
      registry.register({
        id,
        label,
        isProfileRunning: (pid) => this.ctx.extraWorkers.get(pid)?.kind === kind || extraBusy(pid),
        hasActiveExecution: () => extraActive() || this.hasExtraExecution(kind),
        stopProfiles: async (ids) =>
          void (await (!ids?.length ? stopAll() : this.stopExtra(kind, ids))),
      });
    }
  }
  setWorkboard = (workboard: Workboard) => void (this.ctx.workboard = workboard);
  getWorkboard = () => this.ctx.workboard;
  setPostBumpRecords = (port: PostBumpRecordsPort) => void (this.ctx.postBumpRecords = port);
  hasExtraExecution = (kind?: ExtraExecutionKind) => hasBsExtraExecution(this.ctx, kind);
  isProfileRunning = (instanceId: string, mode?: BluestacksBumperMode) =>
    isBsProfileRunning(this.ctx, instanceId, mode);
  hasActiveExecution = (mode?: BluestacksBumperMode) => hasBsActiveExecution(this.ctx, mode);
  state = (forceDiscover = false): Promise<BluestacksState> =>
    Promise.all([buildServiceState(this.ctx, forceDiscover), this.ctx.repo.savedSettings()]).then(
      ([base, saved]: [
        BluestacksState,
        ReturnType<BluestacksServiceRepository['savedSettings']>,
      ]) =>
        base.inviterSettings && base.posterSettings
          ? base
          : {
              ...base,
              inviterSettings:
                base.inviterSettings ??
                saved.inviterSettings ??
                BluestacksInviterSettings.parse({}),
              posterSettings:
                base.posterSettings ?? saved.posterSettings ?? BluestacksPosterSettings.parse({}),
            },
    );
  private async runAndState(fn: () => unknown, forceDiscover = false): Promise<BluestacksState> {
    await fn();
    return this.state(forceDiscover);
  }
  saveRiskLimitSettings(input: unknown): Promise<BluestacksState> {
    const parsed = BluestacksRiskLimitSettings.parse(input);
    if (!this.ctx.repo.saveRiskLimitSettings)
      throw new ProductError('BLUESTACKS_RISK_UNSUPPORTED', '当前存储层暂不支持保存风控限额', 400);
    return this.runAndState(() => this.ctx.repo.saveRiskLimitSettings?.(parsed));
  }
  saveInviterSettings(input: unknown): Promise<BluestacksState> {
    const parsed = BluestacksInviterSettingsPatch.parse(input);
    if (!this.ctx.repo.saveInviterSettings)
      throw new ProductError(
        'BLUESTACKS_INVITER_SETTINGS_UNSUPPORTED',
        '当前存储层暂不支持保存蓝蝶邀请设置',
        400,
      );
    return this.runAndState(() => this.ctx.repo.saveInviterSettings?.(parsed));
  }
  savePosterSettings(input: unknown): Promise<BluestacksState> {
    const parsed = BluestacksPosterSettingsPatch.parse(input);
    if (!this.ctx.repo.savePosterSettings)
      throw new ProductError(
        'BLUESTACKS_POSTER_SETTINGS_UNSUPPORTED',
        '当前存储层暂不支持保存蓝蝶发帖设置',
        400,
      );
    return this.runAndState(() => this.ctx.repo.savePosterSettings?.(parsed));
  }
  updatePaths = (input: unknown) =>
    this.runAndState(async () => {
      await this.ctx.repo.savePaths(input);
      invalidateDiscoveryCache(this.ctx);
    }, true);
  private async saveModeBumperSettings(
    mode: BluestacksBumperMode,
    input: unknown,
  ): Promise<BluestacksState> {
    const saved =
      mode === 'page' && this.ctx.repo.savePageBumperSettings
        ? await this.ctx.repo.savePageBumperSettings(input)
        : await this.ctx.repo.saveBumperSettings(input);
    for (const q of this.ctx.queuedTasks) if (q.mode === mode) q.settings = saved;
    for (const [id, m] of this.ctx.activeWorkerModes.entries()) {
      if (m !== mode) continue;
      const live = this.ctx.activeWorkerSettings.get(id);
      if (live) Object.assign(live, saved);
      void this.ctx.devices
        .setInstanceSoundEnabled?.(id, Boolean(saved.enableSound))
        .catch(() => {});
    }
    pumpWorkerPool(this.ctx);
    return this.state(false);
  }
  saveBumperSettings = (input: unknown) => this.saveModeBumperSettings('group', input);
  savePageBumperSettings = (input: unknown) => this.saveModeBumperSettings('page', input);
  async syncMaxConcurrency(maxConcurrentProfiles: number): Promise<void> {
    const capped = Math.max(1, Math.min(50, Math.round(maxConcurrentProfiles)));
    this.ctx.workboard.bluestacksPermits.setLimit(capped);
    const saved = await this.ctx.repo.savedSettings();
    if (saved.bumperSettings.maxConcurrentProfiles !== capped) {
      await this.ctx.repo.saveBumperSettings(
        BumperSettings.parse({ ...saved.bumperSettings, maxConcurrentProfiles: capped }),
      );
    }
    if (
      this.ctx.repo.savePageBumperSettings &&
      saved.pageBumperSettings?.maxConcurrentProfiles !== capped
    ) {
      await this.ctx.repo.savePageBumperSettings(
        BumperSettings.parse({
          ...(saved.pageBumperSettings ?? saved.bumperSettings),
          maxConcurrentProfiles: capped,
        }),
      );
    }
    for (const q of this.ctx.queuedTasks)
      q.settings = { ...q.settings, maxConcurrentProfiles: capped };
    for (const s of this.ctx.activeWorkerSettings.values()) s.maxConcurrentProfiles = capped;
    pumpWorkerPool(this.ctx);
  }
  createFolder = (input: unknown) => this.runAndState(() => this.ctx.repo.createFolder(input));
  renameFolder = (input: unknown) => this.runAndState(() => this.ctx.repo.renameFolder(input));
  deleteFolder = (input: unknown) => this.runAndState(() => this.ctx.repo.deleteFolder(input));
  reorderFolders = (input: unknown) => this.runAndState(() => this.ctx.repo.reorderFolders(input));
  renameInstance = (input: unknown) => this.runAndState(() => this.ctx.repo.renameInstance(input));
  reorderInstances = (input: unknown) =>
    this.runAndState(() => this.ctx.repo.reorderInstances(input));
  deleteInstances = (input: unknown) =>
    this.runAndState(async () => {
      const { instanceIds } = BluestacksInstanceIdsInput.parse(input);
      for (const id of instanceIds) {
        if (this.isProfileRunning(id) || (await isExternallyBusy(this.ctx, id)))
          failError('INSTANCE_BUSY', '所选模拟器正在执行任务，请先停止后再移除记录', 409);
      }
      await this.ctx.repo.deleteInstances({ instanceIds });
    });
  launchInstances = (input: unknown) => this.runAndState(() => launchInstancesOp(this.ctx, input));
  closeInstances = async (input: unknown) => this.state(await closeInstancesOp(this.ctx, input));
  inspectInstances = (input: unknown) =>
    this.runAndState(() => inspectInstancesOp(this.ctx, input));
  startBumper = (input: unknown) =>
    this.runAndState(() => startBumperRun(this.ctx, input, 'group'));
  startPageBumper = (input: unknown) =>
    this.runAndState(() => startBumperRun(this.ctx, input, 'page'));
  stopBumper = (ids?: readonly string[], mode?: BluestacksBumperMode) =>
    this.runAndState(() => stopBsBumper(this.ctx, ids, mode));
  parseStopInput = (input: unknown) => parseBsStopInput(input);
  ensureInstanceOnlineForSchedule = (
    instanceId: string,
    signal?: AbortSignal,
  ): Promise<BluestacksInstance> => ensureInstanceOnlineForSchedule(this.ctx, instanceId, signal);
  runScheduledInstanceStep = (input: Parameters<typeof runScheduledInstanceStep>[1]) =>
    runScheduledInstanceStep(this.ctx, input);
  closeInstanceForce = (instanceId: string) => closeInstanceForce(this.ctx, instanceId);
  showInstance = (input: unknown) => this.runAndState(() => showInstanceOp(this.ctx, input));
  arrangeWindows = (input: unknown) => this.runAndState(() => arrangeWindowsOp(this.ctx, input));
  installApk = (input: unknown) => this.runAndState(() => installApkOp(this.ctx, input));
  switchIdentity = (input: unknown) =>
    this.runAndState(() => switchIdentityOp(this.ctx, input), true);
  loginInstance = (input: unknown) => this.runAndState(() => loginInstanceOp(this.ctx, input));
  startBatchLogin = (input: unknown) => this.runAndState(() => startBatchLogin(this.ctx, input));
  stopBatchLogin = () => this.runAndState(() => stopBatchLogin(this.ctx));
  listLoginAccountsEditable = async () =>
    this.ctx.repo.listLoginAccountsEditable
      ? await Promise.resolve(this.ctx.repo.listLoginAccountsEditable())
      : [];
  saveLoginAccounts = async (input: unknown) => {
    const items = this.ctx.repo.upsertLoginAccounts
      ? await Promise.resolve(this.ctx.repo.upsertLoginAccounts(input))
      : [];
    return { items, state: await this.state(false) };
  };
  deleteLoginAccounts = async (input: unknown) => {
    if (this.ctx.repo.deleteLoginAccounts) {
      await Promise.resolve(this.ctx.repo.deleteLoginAccounts(input));
    }
    return this.state(false);
  };
  startHealthCheck = (input: unknown) => this.runAndState(() => startHealthCheck(this.ctx, input));
  stopHealthCheck = () => this.runAndState(() => stopHealthCheck(this.ctx));
  startActive = (input: unknown) => this.runAndState(() => startActive(this.ctx, input));
  private async mergeSavedModuleDefaults(
    kind: 'inviter' | 'poster',
    input: unknown,
  ): Promise<unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const saved = await this.ctx.repo.savedSettings();
    const defaults = kind === 'inviter' ? saved.inviterSettings : saved.posterSettings;
    if (!defaults) return input;
    const out: Record<string, unknown> = { ...defaults };
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  startPoster = (input: unknown) =>
    this.runAndState(async () =>
      startPoster(this.ctx, await this.mergeSavedModuleDefaults('poster', input)),
    );
  startInviter = (input: unknown) =>
    this.runAndState(async () =>
      startInviter(this.ctx, await this.mergeSavedModuleDefaults('inviter', input)),
    );
  stopExtra = (kind?: ExtraExecutionKind, ids?: readonly string[]) =>
    this.runAndState(() => stopExtraWorkers(this.ctx, kind, ids));
  stopBatchOp = (ids?: readonly string[]) => this.runAndState(() => stopInstanceOps(this.ctx, ids));
  stopAllForInstances = (ids?: readonly string[]) =>
    this.runAndState(() => stopAllForInstances(this.ctx, ids));
  runScheduledHealthCheckStep = (input: Parameters<typeof runScheduledHealthCheckStep>[1]) =>
    runScheduledHealthCheckStep(this.ctx, input);
  runScheduledActiveStep = (input: Parameters<typeof runScheduledActiveStep>[1]) =>
    runScheduledActiveStep(this.ctx, input);
  runScheduledPosterStep = (input: Parameters<typeof runScheduledPosterStep>[1]) =>
    runScheduledPosterStep(this.ctx, input);
  runScheduledInviterStep = (input: Parameters<typeof runScheduledInviterStep>[1]) =>
    runScheduledInviterStep(this.ctx, input);
  runDirectPostsForSheet = (input: Parameters<typeof runDirectPostsForSheet>[1]) =>
    runDirectPostsForSheet(this.ctx, input);
  runDirectPosterForSheet = (input: Parameters<typeof runDirectPosterForSheet>[1]) =>
    runDirectPosterForSheet(this.ctx, input);
  syncOnlineInstanceIdentityForSheet = (instanceId: string, signal?: AbortSignal) =>
    syncOnlineInstanceIdentityForSheet(this.ctx, instanceId, signal);
  listEvidence = () =>
    this.ctx.extra?.evidenceStore
      ? this.ctx.extra.evidenceStore.list()
      : Promise.resolve({ items: [], total: 0 });
  readEvidenceImage = (fileName: string) =>
    this.ctx.extra?.evidenceStore
      ? this.ctx.extra.evidenceStore.readImage(fileName)
      : Promise.resolve(null);
  clearEvidence = () =>
    this.ctx.extra?.evidenceStore ? this.ctx.extra.evidenceStore.clear() : Promise.resolve(0);
}
