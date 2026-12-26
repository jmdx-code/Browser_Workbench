import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import type { AutoSchedulerService } from '../../application/auto-scheduler-service.js';
import { BluestacksService } from '../../application/bluestacks-service.js';
import type { ActiveResourceMaterialLease } from '../../application/bluestacks/bs-types.js';
import type { FeatureExecutionRegistry } from '../../application/feature-execution-registry.js';
import type { GoogleSheetsService } from '../../application/google-sheets-service.js';
import type { GroupBumperService } from '../../application/group-bumper-service.js';
import type { GroupInviterService } from '../../application/group-inviter-service.js';
import type { GroupPosterService } from '../../application/group-poster-service.js';
import type { PluginHostService } from '../../application/plugin-host-service.js';
import type { ProfileInspectionService } from '../../application/profile-inspection.js';
import type { TaskService } from '../../application/task-service.js';
import type { WorkspaceService } from '../../application/workspace-service.js';
import type { Core } from '../../bridge/core.js';
import { resourceEffectiveRow } from '../../domain/resource-materials.js';
import { hasResource, resourceSupportsDestination } from '../../domain/resource-table.js';
import { ProductError } from '../../domain/workspace.js';
import type { BrowserWindowPort } from '../../shared/browser-window.js';
import type { PosterMaterial } from '../../shared/group-poster.js';
import { ResourceMaterialOrigin } from '../../shared/resource-materials.js';
import type { ReloadResult } from '../../shared/software-update.js';
import type { WindowLayoutPort } from '../../shared/window-layout.js';
import type { ActiveAccountRuntime } from '../active-account-runtime.js';
import { syncProductAiWorkspaceDirectory } from '../ai-workspace.js';
import { BluestacksActiveRunner } from '../bluestacks-active-runner.js';
import { BluestacksGroupBumperRunner } from '../bluestacks-bumper-runner.js';
import { BluestacksEvidenceRecorder } from '../bluestacks-device/bs-evidence-recorder.js';
import { BluestacksDeviceManager } from '../bluestacks-device-manager.js';
import { BluestacksGroupInviterRunner } from '../bluestacks-inviter-runner.js';
import { BluestacksGroupPosterRunner } from '../bluestacks-poster-runner.js';
import { WindowsOcrClient } from '../bluestacks-vision.js';
import { BrowserLifecycleManager } from '../browser-lifecycle-manager.js';
import type { KernelBridge } from '../kernel-bridge.js';
import type { LocalBrowserLabels } from '../local-browser-labels.js';
import { materialUsageSourceKey } from '../material-usage-store.js';
import type { BridgeStorePort, WorkspaceStorePort } from '../persistence-port.js';
import { PublicDriveDownloader } from '../public-drive-download.js';
import { FilesystemResourceMaterialVerifier } from '../resource-material-verifier.js';
import { checkKnownFacebookVideoPath } from '../video-metadata.js';
import {
  cleanupAllLocalBrowserProfiles,
  cleanupOfflineRegisteredProfiles,
  defaultLocalBrowserUserDataRoots,
} from '../saved-tab-groups-hygiene.js';
import { AgentBrowserManager } from './agent-browser-manager.js';
import type { WorkbenchMcpDependencies } from './mcp-context.js';
import { createWorkbenchMcpHttpHandler } from './mcp-server.js';
export interface McpRuntimeWiringInput {
  softwareVersion: string;
  extensionVersion: string;
  dataDir: string;
  port: number;
  core: Core;
  store: BridgeStorePort;
  repository: WorkspaceStorePort;
  browserLabels: LocalBrowserLabels;
  getMainKernel: () => KernelBridge | undefined;
  activeRuntime?: ActiveAccountRuntime | undefined;
  workspaceService: WorkspaceService;
  taskService: TaskService;
  inspection?: ProfileInspectionService | undefined;
  featureExecution: FeatureExecutionRegistry;
  groupPosterService: GroupPosterService;
  groupBumperService: GroupBumperService;
  groupInviterService: GroupInviterService;
  bluestacksService: BluestacksService;
  getAutoSchedulerService?: (() => AutoSchedulerService | undefined) | undefined;
  getGoogleSheetsService?: (() => GoogleSheetsService | undefined) | undefined;
  getPluginHost?: (() => PluginHostService | undefined) | undefined;
  browserWindow?: BrowserWindowPort | undefined;
  windowLayout?: WindowLayoutPort | undefined;
  captureDiagnostics: WorkbenchMcpDependencies['captureDiagnostics'];
  devDiagFilePath: string;
  reloadExtensions: (ids?: string[]) => Promise<ReloadResult>;
  withMutation: <T>(work: () => Promise<T>) => Promise<T>;
}
export function createBluestacksRuntime(
  repository: WorkspaceStorePort,
  featureExecution: FeatureExecutionRegistry,
  posterMediaSource?:
    GroupPosterService | ((mediaSource: string) => Promise<{ localFilePath: string }>),
  evidenceDataDir?: string,
) {
  const ocrClient = new WindowsOcrClient();
  const evidenceRecorder = evidenceDataDir
    ? new BluestacksEvidenceRecorder(evidenceDataDir)
    : undefined;
  const devices = new BluestacksDeviceManager(repository.bluestacks, ocrClient, evidenceRecorder);
  const claimedBsResourceKeys = new Set<string>();
  const acquireActiveResourceMaterial = async (input: {
    combinationId: string;
    accountId: string;
    allowRepeat: boolean;
    destination: 'post' | 'story';
    signal: AbortSignal;
  }): Promise<ActiveResourceMaterialLease | null> => {
    const table = await repository.resourceTables.read(input.combinationId);
    const candidates = table.rows.filter(
      (r) => hasResource(r) && resourceSupportsDestination(r, input.destination),
    );
    for (const row of candidates) {
      if (input.signal.aborted) throw new Error('TASK_STOPPED');
      const origin = ResourceMaterialOrigin.parse({
        version: 1,
        combinationId: input.combinationId,
        revision: table.revision,
        row,
      });
      const usageKey = materialUsageSourceKey(origin);
      let claimed = false;
      if (!input.allowRepeat) {
        if (claimedBsResourceKeys.has(usageKey)) continue;
        if (await repository.tasks.isMaterialSourceUsed(usageKey)) continue;
        claimedBsResourceKeys.add(usageKey);
        claimed = true;
      }
      const downloadDir = evidenceDataDir
        ? path.join(evidenceDataDir, 'drive-cache', randomUUID())
        : null;
      const cleanup = async () => {
        if (claimed) claimedBsResourceKeys.delete(usageKey);
        if (downloadDir && row.media.some((m) => m.kind === 'drive')) {
          await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
        }
      };
      try {
        const downloader = downloadDir ? new PublicDriveDownloader(downloadDir) : undefined;
        const verifier = new FilesystemResourceMaterialVerifier(
          undefined,
          undefined,
          downloader,
          checkKnownFacebookVideoPath,
        );
        const guard = () => {
          if (input.signal.aborted) throw new Error('TASK_STOPPED');
        };
        const material = await verifier.snapshot(row, guard);
        if (
          input.accountId &&
          (await repository.tasks.hasAccountPublishedFingerprint(
            input.accountId,
            material.fingerprint,
          ))
        ) {
          await cleanup();
          continue;
        }
        const effective = resourceEffectiveRow(row, material);
        const firstMedia = effective.media[0];
        const firstFile = material.files[0];
        const background = effective.background === 'color' ? 'color' : 'plain';
        return {
          caption: material.text,
          ...(firstMedia?.source ? { mediaPath: firstMedia.source } : {}),
          mediaKind:
            firstFile?.role === 'video' ? 'video' : firstFile?.role === 'image' ? 'image' : 'none',
          background,
          commitSuccess: async (postId: string) => {
            await repository.tasks.recordDirectPublication({
              jobId: `bs_active_${input.combinationId}`,
              stepId: `bs_${input.destination}`,
              accountId: input.accountId || 'bluestacks',
              combinationId: input.combinationId,
              fingerprint: material.fingerprint,
              postId,
              usageSourceKey: usageKey,
              allowRepeat: input.allowRepeat,
              resourceOrigin: origin,
            });
            if (!input.allowRepeat) {
              await repository.resourceTables.removePublishedRow(
                input.combinationId,
                row,
                Date.now(),
              );
            }
          },
          cleanup,
        };
      } catch (err) {
        await cleanup();
        if (err instanceof Error && err.message === 'TASK_STOPPED') throw err;
      }
    }
    return null;
  };
  const ensurePosterMaterialLocal = posterMediaSource
    ? async (mat: PosterMaterial) => {
        if (!mat.mediaSource.trim()) return mat;
        if (typeof posterMediaSource === 'function')
          return mat.localFilePath && existsSync(mat.localFilePath)
            ? mat
            : { ...mat, localFilePath: (await posterMediaSource(mat.mediaSource)).localFilePath };
        return (
          (await posterMediaSource.prepareMaterialById(mat.id)) ??
          (mat.localFilePath && existsSync(mat.localFilePath)
            ? mat
            : await posterMediaSource.prepareAdHocMaterial(mat))
        );
      }
    : undefined;
  const service = new BluestacksService(
    repository.bluestacks,
    devices,
    new BluestacksGroupBumperRunner(
      repository.bluestacks,
      repository.targetLibrary,
      devices,
      ocrClient,
    ),
    featureExecution,
    {
      activeRunner: new BluestacksActiveRunner(devices, ocrClient),
      posterRunner: new BluestacksGroupPosterRunner(devices, ocrClient, {
        recordPost: (log) => repository.groupPoster.recordPost(log),
      }),
      inviterRunner: new BluestacksGroupInviterRunner(devices, ocrClient, {
        recordInvites: (entries) => repository.groupInviter.recordInvites(entries),
      }),
      ...(evidenceRecorder ? { evidenceStore: evidenceRecorder } : {}),
      acquireActiveResourceMaterial,
      listCombinations: () => repository.combinations(),
      listPosterMaterials: () => repository.groupPoster.materials(),
      hasGroupPostedMaterial: (gid, mid) => repository.groupPoster.hasGroupPostedMaterial(gid, mid),
      recordActiveProgress: (d) =>
        repository.activityStats.recordDailyActivity({
          carrier: 'bluestacks',
          profileId: d.profileId,
          accountId: d.accountId,
          durationMsDelta: d.durationMsDelta,
          friendsDelta: d.friendsDelta,
          likesDelta: 0,
          actionsDelta: 0,
          at: d.at,
        }),
      ...(ensurePosterMaterialLocal && { ensurePosterMaterialLocal }),
    },
  );
  return { ocrClient, service };
}
export function schedulePosterDriveCacheCleanup(groupPosterService: GroupPosterService): void {
  const run = () => void groupPosterService.cleanupExpiredDriveCache().catch(() => {});
  const t1 = setTimeout(run, 30_000).unref();
  const t2 = setInterval(run, 6 * 3600_000).unref();
  process.once('exit', () => (clearTimeout(t1), clearInterval(t2)));
}
export function openDesktopExtensionDirViaParent(): void {
  if (!process.parentPort)
    throw new ProductError('UPDATE_DESKTOP_REQUIRED', '请在桌面工作台中打开插件目录', 409);
  process.parentPort.postMessage({ type: 'OPEN_EXTENSION_DIRECTORY' });
}
export async function openDesktopAiWorkspaceViaParent(rootDir: string, softwareVersion: string) {
  if (!process.parentPort)
    throw new ProductError('UPDATE_DESKTOP_REQUIRED', '请在桌面工作台中打开 AI 专属工作夹', 409);
  const { directory } = await syncProductAiWorkspaceDirectory({ rootDir, softwareVersion });
  process.parentPort.postMessage({ type: 'OPEN_AI_WORKSPACE_DIRECTORY', directory });
  return { directory };
}
export function wireLifecycleAndMcpRuntime(input: McpRuntimeWiringInput): {
  profileLifecycle: BrowserLifecycleManager;
  agentBrowserManager: AgentBrowserManager;
  mcpHttpHandler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
} {
  const { core, store, repository, browserLabels, activeRuntime, featureExecution } = input;
  const profileLifecycle = new BrowserLifecycleManager({
    core,
    store,
    browserLabels,
    persistBindings: (bindings) => repository.upsertProfileLaunchBindings(bindings),
    stopActiveTasksForProfile: async (profileId) => {
      await featureExecution.stopProfilesAcrossModules([profileId]);
      const peer = core.peers.get(profileId);
      if (peer?.online && peer.phase === 'RUNNING') await core.stop(profileId);
    },
    releaseIdleKernelSession: async (profileId) => {
      await activeRuntime?.waitUntilProfileIdle(profileId, 5_000).catch(() => {});
      const peer = core.peers.get(profileId);
      if (peer?.online) await input.getMainKernel()?.releaseIdleForExtension(peer);
    },
  });
  void Promise.all([repository.profileLaunchBindings(), store.profileList()])
    .then(([bindings, rows]) => {
      browserLabels.hydrateBindings(bindings, new Set(rows.map((r) => String(r.profileId))));
      if (!process.env.BRIDGE_TEST_DATA_DIR && !process.env.WORKBENCH_SMOKE_OUT) {
        setTimeout(() => {
          try {
            const all = browserLabels.allBindings();
            const isOnline = (id: string) => Boolean(core.peers.get(id)?.online);
            cleanupOfflineRegisteredProfiles(all, isOnline, 'keep-one');
            cleanupAllLocalBrowserProfiles(
              defaultLocalBrowserUserDataRoots(),
              new Set(
                all
                  .filter((b) => isOnline(b.profileId))
                  .map((b) => path.join(b.userDataDir, b.profileDirectory)),
              ),
              'keep-one',
            );
          } catch {}
        }, 1500).unref();
      }
    })
    .catch(() => {});
  input.groupBumperService.setProfileLifecycle(profileLifecycle);
  input.groupPosterService.setProfileLifecycle(profileLifecycle);
  input.groupInviterService.setProfileLifecycle(profileLifecycle);
  const agentBrowserManager = new AgentBrowserManager(
    () => core,
    input.getMainKernel,
    featureExecution,
  );
  return {
    profileLifecycle,
    agentBrowserManager,
    mcpHttpHandler: createWorkbenchMcpHttpHandler(
      {
        ...input,
        getGroupBumperService: () => input.groupBumperService,
        agentBrowser: agentBrowserManager,
        profileLifecycle,
      },
      input.port,
    ),
  };
}
