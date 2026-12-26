import { z } from 'zod';
import {
  defineWorkbenchPlugin,
  type PluginBrowserTabInfo,
  type PluginErrorCode,
  type WorkbenchPluginModule,
} from '../../../src/shared/plugin-sdk.js';
import { ColabController } from './colab-controller.js';
import { NotebookLmJobRunner } from './job-runner.js';
import { LocalMediaEngine } from './local-media-engine.js';
import { NotebookDriver } from './notebook-driver.js';
import { inspectRegistrationSheet, registerWorkspaceRowsToSheet } from './sheets-sink.js';
import { NotebookLmStore } from './store.js';
import {
  type AccountPoolEntry,
  type ColabRuntimeState,
  DirectTranscribeCapabilityInputSchema,
  type DiscoveredNotebookCarrier,
  EnsureNotebookReadyRequestSchema,
  InspectSheetsRequestSchema,
  NotebookActionRequestSchema,
  type NotebookCarrierStatus,
  NotebookLmSettingsPatchSchema,
  PollDirectStreamCapabilityInputSchema,
  RegisterSheetsRequestSchema,
  RowsDeleteRequestSchema,
  RowsUpsertRequestSchema,
  StartTranscribeJobInputSchema,
  WorkspaceRunRequestSchema,
  buildNotebookUrl,
  isNotebookLandingUrl,
  isNotebookLmUrl,
  parseNotebookId,
} from './types.js';

const JobActionSchema = z
  .object({
    jobId: z.string().trim().min(1),
  })
  .strict();

const StartColabSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
    keepTabAlive: z.boolean().optional(),
  })
  .strict();

const StopColabSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
  })
  .strict();

const ProbeAccountSchema = z
  .object({
    profileId: z.string().trim().min(1),
  })
  .strict();

const DeleteSourcesBodySchema = NotebookActionRequestSchema.extend({
  sourceIds: z.array(z.string().trim().min(1)).optional(),
  onlyFailed: z.boolean().optional(),
}).strict();

function extractEmailFromText(text: string): string {
  const match = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return match?.[0] ?? '';
}

function makeDefaultColabState(profileId: string, googleEmail?: string): ColabRuntimeState {
  return {
    status: 'idle',
    profileId,
    tabId: null,
    tabUrl: '',
    bridgeUrl: '',
    bridgeToken: '',
    tunnelType: 'none',
    keepTabAlive: false,
    activeUploads: 0,
    ...(googleEmail ? { googleEmail } : {}),
  };
}

function classifyServiceErrorCode(err: unknown): PluginErrorCode {
  if (err && typeof err === 'object' && 'code' in err) {
    const raw = String((err as { code?: unknown }).code ?? '').toUpperCase();
    if (
      raw === 'BROWSER_OFFLINE' ||
      raw === 'CAPABILITY_MISSING' ||
      raw === 'LOGIN_REQUIRED' ||
      raw === 'VERIFICATION_REQUIRED' ||
      raw === 'QUOTA_FULL' ||
      raw === 'TAB_CLOSED' ||
      raw === 'WORKER_TIMEOUT' ||
      raw === 'TRANSPORT_ERROR'
    ) {
      return raw;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('LOGIN_REQUIRED')) return 'LOGIN_REQUIRED';
  if (msg.includes('VERIFICATION_REQUIRED')) return 'VERIFICATION_REQUIRED';
  if (msg.includes('TAB_CLOSED')) return 'TAB_CLOSED';
  if (msg.includes('CAPABILITY_MISSING')) return 'CAPABILITY_MISSING';
  if (msg.includes('BROWSER_OFFLINE')) return 'BROWSER_OFFLINE';
  if (msg.includes('TIMEOUT') || msg.includes('TIMED OUT')) return 'WORKER_TIMEOUT';
  return 'BUSINESS_ERROR';
}

function pickBestNotebookTab(
  tabs: readonly PluginBrowserTabInfo[],
  preferredNotebookId?: string,
): PluginBrowserTabInfo | undefined {
  const nbTabs = tabs.filter((t) => isNotebookLmUrl(t.url));
  if (nbTabs.length === 0) return undefined;
  if (preferredNotebookId) {
    const exact = nbTabs.find((t) => parseNotebookId(t.url) === preferredNotebookId);
    if (exact) return exact;
  }
  return nbTabs.find((t) => Boolean(parseNotebookId(t.url))) ?? nbTabs[0];
}

function createNotebookLmPlugin(): WorkbenchPluginModule {
  const cleanups = new Set<() => Promise<void>>();
  return {
    async activate(host) {
      const db = host.storage.openSqlite('plugin.sqlite');
      const store = new NotebookLmStore(db);
      store.markStaleRunningJobsStopped();

      const driver = new NotebookDriver(host, (profileId, email) => {
        store.upsertGoogleAccount(profileId, email);
      });
      const colab = new ColabController(host);
      colab.setEmailObserver((profileId, email) => {
        store.upsertGoogleAccount(profileId, email);
      });
      const localMedia = new LocalMediaEngine(host);
      const runner = new NotebookLmJobRunner(host, store, driver, colab, localMedia);
      const carrierHealthByProfile = new Map<
        string,
        {
          status: NotebookCarrierStatus;
          notebookId: string;
          notebookUrl: string;
          tabId: number;
          tabTitle: string;
          sourceCount?: number;
          lastError?: string;
          verified: boolean;
          updatedAtMs: number;
        }
      >();
      const preparingProfiles = new Set<string>();

      const ensureNotebookCarrierReady = async (
        profileId: string,
        preferredNotebookId: string | undefined,
        signal: AbortSignal,
      ) => {
        preparingProfiles.add(profileId);
        host.events.emit('notebooklm-transcriber-updated');
        try {
          const remembered = store.getProfileNotebook(profileId);
          const carrier = await driver.ensureNotebookReady({
            profileId,
            preferredNotebookId,
            rememberedNotebookId: remembered?.notebookId,
            signal,
          });
          carrierHealthByProfile.set(profileId, {
            status: carrier.status,
            notebookId: carrier.notebookId,
            notebookUrl: carrier.notebookUrl,
            tabId: carrier.tabId,
            tabTitle: carrier.tabTitle,
            sourceCount: carrier.sourceCount,
            lastError: carrier.lastError,
            verified: carrier.status === 'ready',
            updatedAtMs: Date.now(),
          });
          if (carrier.googleEmail) {
            store.upsertGoogleAccount(profileId, carrier.googleEmail);
          }
          if (carrier.status === 'ready' && carrier.notebookId) {
            store.upsertProfileNotebook({
              profileId,
              notebookId: carrier.notebookId,
              notebookUrl: carrier.notebookUrl,
              title: carrier.tabTitle,
            });
          }
          return carrier;
        } finally {
          preparingProfiles.delete(profileId);
          host.events.emit('notebooklm-transcriber-updated');
        }
      };

      host.services?.registerDriver('notebooklm', {
        async ensureReady({ profileId, signal }) {
          const carrier = await ensureNotebookCarrierReady(profileId, undefined, signal);
          if (carrier.status === 'ready') {
            return {
              ok: true,
              ...(carrier.tabId > 0 ? { tabId: carrier.tabId } : {}),
              ...(carrier.notebookUrl ? { url: carrier.notebookUrl } : {}),
            };
          }
          const errorCode: PluginErrorCode =
            carrier.status === 'login_required'
              ? 'LOGIN_REQUIRED'
              : carrier.status === 'verification_required'
                ? 'VERIFICATION_REQUIRED'
                : 'BUSINESS_ERROR';
          return {
            ok: false,
            ...(carrier.tabId > 0 ? { tabId: carrier.tabId } : {}),
            ...(carrier.notebookUrl ? { url: carrier.notebookUrl } : {}),
            errorCode,
            message: carrier.lastError || 'NotebookLM 服务尚未就绪',
          };
        },
        async disable({ profileId, tabId }) {
          carrierHealthByProfile.delete(profileId);
          if (tabId !== undefined && driver.isOwnedTab(profileId, tabId)) {
            await host.browser?.closeTab?.(profileId, tabId).catch(() => false);
          }
          host.events.emit('notebooklm-transcriber-updated');
        },
        reconcile({ profileId, tabs }) {
          const cached = carrierHealthByProfile.get(profileId);
          const trackedTab =
            cached && cached.tabId > 0 ? tabs.find((t) => t.tabId === cached.tabId) : undefined;
          if (trackedTab) {
            const lowerUrl = trackedTab.url.toLowerCase();
            if (lowerUrl.includes('accounts.google.com') || isNotebookLandingUrl(trackedTab.url)) {
              return {
                status: 'error',
                errorCode: 'LOGIN_REQUIRED',
                message: 'Google 登录已失效，请重新登录',
                tabId: trackedTab.tabId,
                url: trackedTab.url,
              };
            }
            if (/\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//.test(lowerUrl)) {
              return {
                status: 'error',
                errorCode: 'VERIFICATION_REQUIRED',
                message: 'NotebookLM 页面触发安全验证，请手动处理',
                tabId: trackedTab.tabId,
                url: trackedTab.url,
              };
            }
          }
          const nbTab = pickBestNotebookTab(tabs, cached?.notebookId);
          if (!nbTab) {
            return {
              status: 'error',
              errorCode: 'TAB_CLOSED',
              message: 'NotebookLM 标签页已关闭',
            };
          }
          const nbLowerUrl = nbTab.url.toLowerCase();
          if (nbLowerUrl.includes('accounts.google.com') || isNotebookLandingUrl(nbTab.url)) {
            return {
              status: 'error',
              errorCode: 'LOGIN_REQUIRED',
              message: 'Google / NotebookLM 尚未登录，请登录后重检',
              tabId: nbTab.tabId,
              url: nbTab.url,
            };
          }
          if (/\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//.test(nbLowerUrl)) {
            return {
              status: 'error',
              errorCode: 'VERIFICATION_REQUIRED',
              message: 'NotebookLM 页面触发安全验证，请手动处理',
              tabId: nbTab.tabId,
              url: nbTab.url,
            };
          }
          if (
            cached &&
            cached.tabId === nbTab.tabId &&
            (cached.status === 'login_required' || cached.status === 'verification_required')
          ) {
            return {
              status: 'error',
              errorCode:
                cached.status === 'login_required' ? 'LOGIN_REQUIRED' : 'VERIFICATION_REQUIRED',
              message: cached.lastError || '请完成账号验证后重检',
              tabId: nbTab.tabId,
              url: nbTab.url,
            };
          }
          if (
            cached?.verified === true &&
            cached.status === 'ready' &&
            isNotebookLmUrl(nbTab.url) &&
            !isNotebookLandingUrl(nbTab.url) &&
            Boolean(parseNotebookId(nbTab.url))
          ) {
            return {
              status: 'ready',
              tabId: nbTab.tabId,
              url: nbTab.url,
            };
          }
          return {
            status: 'error',
            errorCode: 'BUSINESS_ERROR',
            message: cached?.lastError || 'NotebookLM 状态尚未验证，请点击重检',
            tabId: nbTab.tabId,
            url: nbTab.url,
          };
        },
      });

      host.services?.registerDriver('colab', {
        async ensureReady({ profileId, signal }) {
          try {
            const node = await colab.start({ profileId, keepTabAlive: true, active: true, signal });
            host.events.emit('notebooklm-transcriber-updated');
            return {
              ok: true,
              ...(node.tabId !== null ? { tabId: node.tabId } : {}),
              url: node.tabUrl || 'https://colab.research.google.com/',
            };
          } catch (err) {
            const node = colab.getNode(profileId);
            host.events.emit('notebooklm-transcriber-updated');
            return {
              ok: false,
              ...(node?.tabId !== null && node?.tabId !== undefined ? { tabId: node.tabId } : {}),
              ...(node?.tabUrl ? { url: node.tabUrl } : {}),
              errorCode: classifyServiceErrorCode(err),
              message: err instanceof Error ? err.message : String(err),
            };
          }
        },
        async disable({ profileId }) {
          await colab.stop(profileId);
          host.events.emit('notebooklm-transcriber-updated');
        },
        reconcile({ profileId, tabs }) {
          colab.reconcileProfileTabs(profileId, new Set(tabs.map((t) => t.tabId)));
          const node = colab.getNode(profileId);
          if (node?.status === 'starting') return null;
          const tab =
            (node?.tabId !== null && node?.tabId !== undefined
              ? tabs.find((t) => t.tabId === node.tabId)
              : undefined) ?? tabs.find((t) => t.url.includes('colab.research.google.com'));
          if (
            tab &&
            (tab.url.toLowerCase().includes('accounts.google.com') ||
              /\/(?:trynow|welcome)(?:[/?#]|$)/i.test(tab.url))
          ) {
            return {
              status: 'error',
              errorCode: 'LOGIN_REQUIRED',
              message: 'Google 登录已失效，请重新登录',
              tabId: tab.tabId,
              url: tab.url,
            };
          }
          if (node?.status === 'ready' && tab) {
            return {
              status: 'ready',
              tabId: tab.tabId,
              url: tab.url,
            };
          }
          if (node?.status === 'error') {
            return {
              status: 'error',
              errorCode: classifyServiceErrorCode(node.lastError ?? ''),
              message: node.lastError || 'Colab 节点异常',
              ...(tab ? { tabId: tab.tabId, url: tab.url } : {}),
            };
          }
          if (!tab) {
            return {
              status: 'error',
              errorCode: 'TAB_CLOSED',
              message: 'Colab 标签页已关闭',
            };
          }
          return {
            status: 'error',
            errorCode: 'COLAB_NOT_READY',
            message: 'Colab 运行时未启动，请点击重检启动',
            tabId: tab.tabId,
            url: tab.url,
          };
        },
      });

      host.execution.setParticipant({
        isProfileRunning: (profileId) => runner.isProfileRunning(profileId),
        hasActiveExecution: () => runner.hasActiveExecution(),
        stopProfiles: (profileIds) => runner.stopProfiles(profileIds),
      });

      host.capabilities.register('notebooklm-transcriber:transcribe', async (rawInput, ctx) => {
        const parsed = DirectTranscribeCapabilityInputSchema.parse(rawInput ?? {});
        const callerSignal = ctx?.signal;
        if (parsed.items && parsed.items.length > 0) {
          const results = await runner.runDirectTranscribeBatch({
            items: parsed.items,
            profileId: parsed.profileId,
            notebookUrl: parsed.notebookUrl,
            downloadEngine: parsed.downloadEngine,
            enableTranslation: parsed.enableTranslation,
            targetLang: parsed.targetLang,
            autoDeleteSource: parsed.autoDeleteSource,
            maxAudioDurationSec: parsed.maxAudioDurationSec,
            maxAudioBytes: parsed.maxAudioBytes,
            streamBatchId: parsed.streamBatchId,
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const first = results[0];
          return {
            ok: true,
            results,
            transcript: first?.transcript ?? '',
            translation: first?.translation ?? '',
            engineUsed: first?.engineUsed ?? 'local',
            sourceId: first?.sourceId,
            notebookId: first?.notebookId ?? '',
          };
        }
        const result = await runner.runDirectTranscribe({
          ...parsed,
          ...(callerSignal ? { signal: callerSignal } : {}),
        });
        return {
          ok: true,
          results: [result],
          transcript: result.transcript,
          translation: result.translation,
          engineUsed: result.engineUsed,
          sourceId: result.sourceId,
          notebookId: result.notebookId,
        };
      });

      host.capabilities.register('notebooklm-transcriber:poll-direct-stream', async (rawInput) => {
        const parsed = PollDirectStreamCapabilityInputSchema.parse(rawInput ?? {});
        return runner.pollDirectStream(parsed.streamBatchId, parsed.afterSeq);
      });

      host.capabilities.register('notebooklm-transcriber:colab-status', async () => {
        return {
          ok: true,
          colab: colab.getState(),
          colabNodes: colab.listNodes(),
          localToolchain: localMedia.inspectToolchain(),
        };
      });

      const ColabExtractFramesInputSchema = z
        .object({
          mediaUrl: z.string().trim().min(1).max(2000),
          profileId: z.string().trim().min(1).optional(),
          minFrames: z.number().int().min(1).max(12).optional(),
          maxFrames: z.number().int().min(1).max(12).optional(),
          maxDurationSec: z.number().int().min(10).max(7200).optional(),
          tileSide: z.number().int().min(200).max(512).optional(),
          jpegQuality: z.number().int().min(50).max(92).optional(),
        })
        .strict();

      host.capabilities.register(
        'notebooklm-transcriber:colab-extract-frames',
        async (rawInput, ctx) => {
          const parsed = ColabExtractFramesInputSchema.parse(rawInput ?? {});
          return await colab.extractVideoFramesViaColab({ ...parsed, signal: ctx.signal });
        },
      );

      const buildRuntimeSnapshot = async (queryJobId?: string) => {
        const [profiles, sheetsStatus] = await Promise.all([
          host.profiles.list().catch(() => []),
          host.googleSheets.status().catch(() => ({
            authorized: false,
            authorizedEmail: null,
            lastError: 'Google Sheets 状态读取失败',
          })),
        ]);

        const settings = store.getSettings();
        const cachedEmails = store.listGoogleAccounts();
        const rememberedNotebooks = store.listProfileNotebooks();
        const capableProfiles = profiles.filter(
          (p) => p.supportsTabWorkers || p.supportsAgentBrowser,
        );
        const discoveredNotebooks: DiscoveredNotebookCarrier[] = [];
        const seenKeys = new Set<string>();
        const openTabsByProfile = new Map<string, Set<number>>();

        const listTabsFn = host.browser.listTabs;
        if (listTabsFn) {
          await Promise.all(
            capableProfiles
              .filter((p) => p.online)
              .map(async (p) => {
                const tabs = await listTabsFn(p.id).catch(() => []);
                openTabsByProfile.set(
                  p.id,
                  new Set(tabs.map((t) => t.tabId).filter((id): id is number => id !== undefined)),
                );
                let hasReadyNotebook = false;
                let firstHomeTab: { tabId: number; url: string; title: string } | null = null;
                const cachedHealth = carrierHealthByProfile.get(p.id);
                const cachedErrStatus: NotebookCarrierStatus | undefined =
                  cachedHealth &&
                  (cachedHealth.status === 'login_required' ||
                    cachedHealth.status === 'verification_required' ||
                    cachedHealth.status === 'error')
                    ? cachedHealth.status
                    : undefined;

                for (const tab of tabs) {
                  const emailFromTab = extractEmailFromText(tab.title || '');
                  if (emailFromTab && !cachedEmails.has(p.id)) {
                    cachedEmails.set(p.id, emailFromTab);
                    store.upsertGoogleAccount(p.id, emailFromTab);
                  }
                  if (!isNotebookLmUrl(tab.url)) {
                    continue;
                  }
                  const nbId = parseNotebookId(tab.url);
                  if (!nbId) {
                    if (!firstHomeTab) {
                      firstHomeTab = {
                        tabId: tab.tabId ?? 0,
                        url: tab.url,
                        title: tab.title || 'Gemini Notebook',
                      };
                    }
                    continue;
                  }
                  hasReadyNotebook = true;
                  const key = `${p.id}::${nbId}`;
                  if (seenKeys.has(key)) {
                    continue;
                  }
                  seenKeys.add(key);
                  let tabOrigin = 'https://notebooklm.google.com';
                  try {
                    tabOrigin = new URL(tab.url).origin;
                  } catch {
                    // keep default origin
                  }
                  const rawTitle = (tab.title || '')
                    .replace(/\s*[-–|]\s*(?:NotebookLM|Gemini Notebook).*$/i, '')
                    .trim();
                  const nbUrl = buildNotebookUrl(nbId, tabOrigin);
                  store.upsertProfileNotebook({
                    profileId: p.id,
                    notebookId: nbId,
                    notebookUrl: nbUrl,
                    title: rawTitle,
                  });
                  const tabErrMatches =
                    cachedErrStatus && cachedHealth?.tabId === (tab.tabId ?? 0)
                      ? cachedErrStatus
                      : undefined;
                  const carrierStatus: NotebookCarrierStatus = preparingProfiles.has(p.id)
                    ? 'preparing'
                    : (tabErrMatches ?? 'ready');
                  discoveredNotebooks.push({
                    key,
                    profileId: p.id,
                    displayName: p.displayName,
                    notebookId: nbId,
                    notebookUrl: nbUrl,
                    tabId: tab.tabId ?? 0,
                    tabTitle: rawTitle || `笔记本 ${nbId.slice(0, 8)}`,
                    googleEmail: cachedEmails.get(p.id) ?? '',
                    online: p.online,
                    status: carrierStatus,
                    sourceCount:
                      cachedHealth?.notebookId === nbId ? cachedHealth.sourceCount : undefined,
                    maxSources: settings.maxSourcesPerNotebook,
                    lastError: tabErrMatches ? cachedHealth?.lastError : undefined,
                    verified: Boolean(cachedHealth?.verified && cachedHealth.notebookId === nbId),
                  });
                }

                if (!hasReadyNotebook && firstHomeTab) {
                  const key = `${p.id}::__home__`;
                  if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    const remembered = rememberedNotebooks.get(p.id);
                    const isLanding = isNotebookLandingUrl(firstHomeTab.url);
                    discoveredNotebooks.push({
                      key,
                      profileId: p.id,
                      displayName: p.displayName,
                      notebookId: remembered?.notebookId ?? '',
                      notebookUrl: firstHomeTab.url,
                      tabId: firstHomeTab.tabId,
                      tabTitle: firstHomeTab.title || 'NotebookLM 主页（勾选后自动打开）',
                      googleEmail: cachedEmails.get(p.id) ?? '',
                      online: p.online,
                      status: preparingProfiles.has(p.id)
                        ? 'preparing'
                        : isLanding
                          ? 'login_required'
                          : (cachedErrStatus ?? 'home'),
                      maxSources: settings.maxSourcesPerNotebook,
                      lastError: isLanding
                        ? '当前浏览器尚未登录 Google / NotebookLM 账号'
                        : cachedErrStatus
                          ? cachedHealth?.lastError
                          : undefined,
                    });
                  }
                } else if (!hasReadyNotebook) {
                  const key = `${p.id}::__unprepared__`;
                  if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    const remembered = rememberedNotebooks.get(p.id);
                    discoveredNotebooks.push({
                      key,
                      profileId: p.id,
                      displayName: p.displayName,
                      notebookId: remembered?.notebookId ?? '',
                      notebookUrl: remembered?.notebookUrl ?? '',
                      tabId: 0,
                      tabTitle: remembered?.title
                        ? `未打开（上次：${remembered.title}）`
                        : '勾选后自动打开笔记本',
                      googleEmail: cachedEmails.get(p.id) ?? '',
                      online: p.online,
                      status: preparingProfiles.has(p.id)
                        ? 'preparing'
                        : (cachedErrStatus ?? 'unprepared'),
                      maxSources: settings.maxSourcesPerNotebook,
                      lastError: cachedErrStatus ? cachedHealth?.lastError : undefined,
                    });
                  }
                }
              }),
          );
        }

        colab.reconcileWithOpenTabs(openTabsByProfile);
        const colabNodes = colab.listNodes();
        const colabByProfile = new Map(colabNodes.map((n) => [n.profileId, n]));
        for (const node of colabNodes) {
          if (node.googleEmail) {
            cachedEmails.set(node.profileId, node.googleEmail);
            store.upsertGoogleAccount(node.profileId, node.googleEmail);
          }
        }

        const statusRank = (s?: NotebookCarrierStatus): number => {
          if (s === 'ready') return 0;
          if (s === 'preparing') return 1;
          if (s === 'home') return 2;
          if (s === 'unprepared') return 3;
          return 4;
        };
        discoveredNotebooks.sort((a, b) => {
          const ra = statusRank(a.status);
          const rb = statusRank(b.status);
          if (ra !== rb) return ra - rb;
          if (a.profileId !== b.profileId) return a.profileId.localeCompare(b.profileId);
          return a.tabTitle.localeCompare(b.tabTitle);
        });

        const orderedProfiles = [...capableProfiles].sort((a, b) => {
          if (a.online !== b.online) return a.online ? -1 : 1;
          return a.displayName.localeCompare(b.displayName);
        });

        const accountPool: AccountPoolEntry[] = orderedProfiles.map((p) => {
          const googleEmail = cachedEmails.get(p.id) ?? '';
          return {
            profileId: p.id,
            displayName: p.displayName,
            googleEmail,
            online: p.online,
            readyForTasks: p.readyForTasks,
            colab: colabByProfile.get(p.id) ?? makeDefaultColabState(p.id, googleEmail),
          };
        });

        const jobs = store.listJobs(30);
        const runningWorkspace = runner.getWorkspaceRunState();
        const selectedJobId = queryJobId?.trim() || runningWorkspace.jobId || jobs[0]?.id;

        return {
          snapshot: {
            pluginId: host.pluginId,
            version: host.pluginVersion,
            settings,
            profiles,
            sheetsStatus,
            discoveredNotebooks,
            accountPool,
            colabNodes,
            colab: colab.getState(),
            localToolchain: localMedia.inspectToolchain(),
            runningWorkspace,
            jobs,
          },
          selectedJobId,
        };
      };

      host.http.registerRoute('GET', '/state', async (req) => {
        const { snapshot, selectedJobId } = await buildRuntimeSnapshot(req.query.jobId);
        return {
          ...snapshot,
          workspaceRows: store.listWorkspaceRows(),
          logs: selectedJobId ? store.listLogs(selectedJobId, 150) : [],
        };
      });

      host.http.registerRoute('GET', '/runtime', async (req) => {
        const { snapshot, selectedJobId } = await buildRuntimeSnapshot(req.query.jobId);
        return {
          ...snapshot,
          rowStats: store.getWorkspaceRowStats(),
          logs: selectedJobId ? store.listLogs(selectedJobId, 50) : [],
        };
      });

      host.http.registerRoute('GET', '/rows', async (req) => {
        const parsedOffset = Number.parseInt(req.query.offset ?? '0', 10);
        const parsedLimit = Number.parseInt(req.query.limit ?? '100', 10);
        const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
        const limit =
          Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(500, parsedLimit) : 100;
        const rows = store.listWorkspaceRowsPage(offset, limit);
        const total = store.countWorkspaceRows();
        return { rows, total, offset, limit };
      });

      host.http.registerRoute('POST', '/settings', async (req) => {
        const patch = NotebookLmSettingsPatchSchema.parse(req.body ?? {});
        const settings = store.updateSettings(patch);
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, settings };
      });

      host.http.registerRoute('POST', '/accounts/probe', async (req) => {
        const { profileId } = ProbeAccountSchema.parse(req.body ?? {});
        const tabs = (await host.browser?.listTabs?.(profileId).catch(() => [])) ?? [];
        for (const tab of tabs) {
          const emailFromTitle = extractEmailFromText(tab.title || '');
          if (emailFromTitle) {
            store.upsertGoogleAccount(profileId, emailFromTitle);
            host.events.emit('notebooklm-transcriber-updated');
            return { ok: true, profileId, googleEmail: emailFromTitle };
          }
        }

        if (host.workers?.isSupported(profileId)) {
          const probedEmail = await driver.probeGoogleEmail(profileId, host.signal);
          if (probedEmail) {
            store.upsertGoogleAccount(profileId, probedEmail);
            host.events.emit('notebooklm-transcriber-updated');
          }
          return { ok: true, profileId, googleEmail: probedEmail };
        }

        const reservation = await host.workboard.tryReserve([profileId]);
        if (reservation.reservedIds.length === 0) {
          throw new Error('所选浏览器当前被占用或未在线');
        }
        try {
          const isGoogleHost = (rawUrl: string): boolean => {
            if (isNotebookLmUrl(rawUrl)) return true;
            try {
              const h = new URL(rawUrl).hostname.toLowerCase();
              return h === 'google.com' || h.endsWith('.google.com');
            } catch {
              return false;
            }
          };
          const reusableTab =
            tabs.find((t) => isNotebookLmUrl(t.url)) ??
            tabs.find((t) => isGoogleHost(t.url) && !t.url.includes('accounts.google.com')) ??
            tabs.find((t) => isGoogleHost(t.url));

          const probedEmail = await host.browser.withSession(
            reusableTab
              ? {
                  profileId,
                  initialUrl: 'https://notebooklm.google.com/',
                  reuseTabId: reusableTab.tabId,
                  skipInitialGotoIfReused: true,
                  keepTabOpen: true,
                  foreground: false,
                  allowAutoLaunch: false,
                  closeBrowserOnFinish: false,
                  signal: host.signal,
                  purpose: `notebooklm:probe-email-${profileId}`,
                }
              : {
                  profileId,
                  initialUrl: 'https://notebooklm.google.com/',
                  keepTabOpen: false,
                  foreground: false,
                  allowAutoLaunch: false,
                  closeBrowserOnFinish: false,
                  signal: host.signal,
                  purpose: `notebooklm:probe-email-${profileId}`,
                },
            async (session) => {
              await session.page.waitForTimeout(reusableTab ? 600 : 1500);
              session.guard();
              return session.page.evaluate(() => {
                const wiz = (window as unknown as { WIZ_global_data?: Record<string, unknown> })
                  .WIZ_global_data;
                const wizEmail = typeof wiz?.oPEP7c === 'string' ? wiz.oPEP7c.trim() : '';
                if (/@/.test(wizEmail)) return wizEmail;
                const els = Array.from(document.querySelectorAll('[aria-label*="@"]'));
                for (const el of els) {
                  const match = (el.getAttribute('aria-label') ?? '').match(
                    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
                  );
                  if (match?.[0]) return match[0];
                }
                return '';
              });
            },
          );
          if (probedEmail) {
            store.upsertGoogleAccount(profileId, probedEmail);
            host.events.emit('notebooklm-transcriber-updated');
          }
          return { ok: true, profileId, googleEmail: probedEmail };
        } finally {
          host.workboard.releaseReservation(reservation.reservedIds);
        }
      });

      host.http.registerRoute('POST', '/colab/start', async (req) => {
        const body = StartColabSchema.parse(req.body ?? {});
        const settings = store.getSettings();
        let profileId = body.profileId || settings.colabProfileId || settings.profileIds[0] || '';
        if (!profileId) {
          const profiles = await host.profiles.list();
          const online =
            profiles.find(
              (p) => (p.supportsTabWorkers || p.supportsAgentBrowser) && p.readyForTasks,
            ) ?? profiles.find((p) => (p.supportsTabWorkers || p.supportsAgentBrowser) && p.online);
          profileId = online?.id || '';
        }
        if (!profileId) {
          throw new Error(
            'NO_COLAB_PROFILE: 请先选择一个已登录 Google 且在线的 Chrome 配置文件用于运行 Colab',
          );
        }
        const colabState = await colab.start({
          profileId,
          keepTabAlive: body.keepTabAlive,
          active: true,
        });
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, colab: colabState };
      });

      host.http.registerRoute('GET', '/colab/health', async (req) => {
        const profileId = req.query.profileId?.trim() || undefined;
        const res = await colab.checkHealth(profileId);
        host.events.emit('notebooklm-transcriber-updated');
        return {
          ok: res.healthy,
          colab: profileId ? (colab.getNode(profileId) ?? colab.getState()) : colab.getState(),
          colabNodes: colab.listNodes(),
          detail: res.detail,
        };
      });

      host.http.registerRoute('POST', '/colab/stop', async (req) => {
        const body = StopColabSchema.parse(req.body ?? {});
        const colabState = await colab.stop(body.profileId);
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, colab: colabState, colabNodes: colab.listNodes() };
      });

      host.http.registerRoute('POST', '/rows/upsert', async (req) => {
        const parsed = RowsUpsertRequestSchema.parse(req.body ?? {});
        const workspaceRows = store.upsertWorkspaceRows(parsed.rows);
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, workspaceRows };
      });

      host.http.registerRoute('POST', '/rows/delete', async (req) => {
        const parsed = RowsDeleteRequestSchema.parse(req.body ?? {});
        let workspaceRows = store.listWorkspaceRows();
        if (parsed.clearAll) {
          workspaceRows = store.clearWorkspaceRows();
        } else if (parsed.succeededOnly) {
          workspaceRows = store.deleteSucceededWorkspaceRows();
        } else if (parsed.rowIds && parsed.rowIds.length > 0) {
          workspaceRows = store.deleteWorkspaceRows(parsed.rowIds);
        }
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, workspaceRows };
      });

      host.http.registerRoute('POST', '/rows/run', async (req) => {
        const parsed = WorkspaceRunRequestSchema.parse(req.body ?? {});
        const result = await runner.startWorkspaceRun(parsed);
        return { ok: true, ...result, runningWorkspace: runner.getWorkspaceRunState() };
      });

      host.http.registerRoute('POST', '/rows/pause', async () => {
        const runningWorkspace = runner.pauseWorkspaceRun();
        return { ok: true, runningWorkspace };
      });

      host.http.registerRoute('POST', '/rows/resume', async () => {
        const runningWorkspace = runner.resumeWorkspaceRun();
        return { ok: true, runningWorkspace };
      });

      host.http.registerRoute('POST', '/rows/stop', async () => {
        await runner.stopWorkspaceRun('用户停止工作台任务');
        return { ok: true, runningWorkspace: runner.getWorkspaceRunState() };
      });

      host.http.registerRoute('POST', '/sheets/inspect', async (req) => {
        const parsed = InspectSheetsRequestSchema.parse(req.body ?? {});
        const inspection = await inspectRegistrationSheet({
          host,
          spreadsheetUrlOrId: parsed.databaseUrl,
          sheetTab: parsed.sheetTab,
        });
        return { ok: true, ...inspection };
      });

      host.http.registerRoute('POST', '/rows/register-sheets', async (req) => {
        const parsed = RegisterSheetsRequestSchema.parse(req.body ?? {});
        const settings = store.getSettings();
        const allRows = store.listWorkspaceRows();
        const targetSet = parsed.rowIds && parsed.rowIds.length > 0 ? new Set(parsed.rowIds) : null;
        const targetRows = targetSet ? allRows.filter((r) => targetSet.has(r.rowId)) : allRows;
        const result = await registerWorkspaceRowsToSheet({
          host,
          databaseUrl: parsed.databaseUrl,
          settings,
          rows: targetRows,
          overrides: {
            sheetTab: parsed.sheetTab,
            idHeader: parsed.idHeader,
            lookupHeader: parsed.lookupHeader,
            transcriptHeader: parsed.transcriptHeader,
            translationHeader: parsed.translationHeader,
          },
        });
        const updates = Object.entries(result.registeredKeysByRowId).map(
          ([rowId, registeredKey]) => ({
            rowId,
            registeredKey,
          }),
        );
        const workspaceRows =
          updates.length > 0 ? store.upsertWorkspaceRows(updates) : store.listWorkspaceRows();
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true, ...result, workspaceRows };
      });

      host.http.registerRoute('POST', '/notebooks/ensure-ready', async (req) => {
        const parsed = EnsureNotebookReadyRequestSchema.parse(req.body ?? {});
        const profiles = await host.profiles.list().catch(() => []);
        const target = profiles.find((p) => p.id === parsed.profileId);
        if (!target || !target.online) {
          throw new Error('PROFILE_OFFLINE: 所选浏览器当前不在线，请先启动浏览器');
        }
        const nonCdp = Boolean(host.workers?.isSupported(parsed.profileId));
        const reservation = nonCdp
          ? { reservedIds: [] as string[], busyIds: [] as string[] }
          : await host.workboard.tryReserve([parsed.profileId]);
        if (!nonCdp && reservation.reservedIds.length === 0) {
          throw new Error('PROFILE_BUSY: 所选 Chrome 浏览器正在执行其他任务，请稍后重试');
        }
        try {
          const carrier = await ensureNotebookCarrierReady(
            parsed.profileId,
            parsed.notebookId,
            host.signal,
          );
          return { ok: carrier.status === 'ready', carrier };
        } finally {
          if (reservation.reservedIds.length > 0) {
            host.workboard.releaseReservation(reservation.reservedIds);
          }
        }
      });

      host.http.registerRoute('POST', '/notebooks/extract-sources', async (req) => {
        const parsed = NotebookActionRequestSchema.parse(req.body ?? {});
        const nonCdp = Boolean(host.workers?.isSupported(parsed.profileId));
        const reservation = nonCdp
          ? { reservedIds: [] as string[], busyIds: [] as string[] }
          : await host.workboard.tryReserve([parsed.profileId]);
        if (!nonCdp && reservation.reservedIds.length === 0) {
          throw new Error('PROFILE_BUSY: 所选 Chrome 浏览器当前被占用，无法提取来源');
        }
        try {
          const extracted = await driver.extractExistingSources({
            profileId: parsed.profileId,
            notebookId: parsed.notebookId,
            signal: host.signal,
          });
          const existingSourceIds = new Set(
            store
              .listWorkspaceRows()
              .map((r) => r.sourceId)
              .filter(Boolean),
          );
          const newItems = extracted
            .filter((item) => !existingSourceIds.has(item.sourceId))
            .map((item, idx) => ({
              rowId: `ext_${Date.now()}_${idx}_${item.sourceId.slice(0, 6)}`,
              displayId: item.title,
              url: buildNotebookUrl(parsed.notebookId),
              provider: 'existing' as const,
              sourceId: item.sourceId,
              notebookId: parsed.notebookId,
              profileId: parsed.profileId,
              transcript: item.transcript,
              phase: 'done' as const,
              translationPhase: 'pending' as const,
              locked: true,
            }));
          const workspaceRows =
            newItems.length > 0 ? store.upsertWorkspaceRows(newItems) : store.listWorkspaceRows();
          host.events.emit('notebooklm-transcriber-updated');
          return { ok: true, count: newItems.length, totalFound: extracted.length, workspaceRows };
        } finally {
          if (reservation.reservedIds.length > 0) {
            host.workboard.releaseReservation(reservation.reservedIds);
          }
        }
      });

      host.http.registerRoute('POST', '/notebooks/delete-sources', async (req) => {
        const parsed = DeleteSourcesBodySchema.parse(req.body ?? {});
        const nonCdp = Boolean(host.workers?.isSupported(parsed.profileId));
        const reservation = nonCdp
          ? { reservedIds: [] as string[], busyIds: [] as string[] }
          : await host.workboard.tryReserve([parsed.profileId]);
        if (!nonCdp && reservation.reservedIds.length === 0) {
          throw new Error('PROFILE_BUSY: 所选 Chrome 浏览器当前被占用，无法删除来源');
        }
        try {
          const deleted = await driver.deleteNotebookSources({
            profileId: parsed.profileId,
            notebookId: parsed.notebookId,
            sourceIds: parsed.sourceIds,
            ...(parsed.onlyFailed ? { onlyFailed: true } : {}),
            signal: host.signal,
          });
          host.events.emit('notebooklm-transcriber-updated');
          return { ok: true, deleted };
        } finally {
          if (reservation.reservedIds.length > 0) {
            host.workboard.releaseReservation(reservation.reservedIds);
          }
        }
      });

      host.http.registerRoute('POST', '/jobs/start', async (req) => {
        const parsed = StartTranscribeJobInputSchema.parse(req.body ?? {});
        const job = await runner.createAndStartJob(parsed);
        return { ok: true, job };
      });

      host.http.registerRoute('POST', '/jobs/pause', async (req) => {
        const { jobId } = JobActionSchema.parse(req.body ?? {});
        const job = runner.pauseJob(jobId);
        return { ok: Boolean(job), job };
      });

      host.http.registerRoute('POST', '/jobs/resume', async (req) => {
        const { jobId } = JobActionSchema.parse(req.body ?? {});
        const job = runner.resumeJob(jobId);
        return { ok: Boolean(job), job };
      });

      host.http.registerRoute('POST', '/jobs/stop', async (req) => {
        const { jobId } = JobActionSchema.parse(req.body ?? {});
        const job = await runner.stopJob(jobId);
        return { ok: Boolean(job), job };
      });

      host.http.registerRoute('POST', '/jobs/delete', async (req) => {
        const { jobId } = JobActionSchema.parse(req.body ?? {});
        await runner.stopJob(jobId, '用户删除任务');
        store.deleteJob(jobId);
        host.events.emit('notebooklm-transcriber-updated');
        return { ok: true };
      });

      let cleanupPromise: Promise<void> | null = null;
      const runCleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          cleanups.delete(runCleanup);
          cleanupPromise = (async () => {
            host.services?.unregisterDriver('notebooklm');
            host.services?.unregisterDriver('colab');
            await runner.stopAll('插件停用');
            await colab.stop();
            await driver.dispose();
          })();
        }
        return cleanupPromise;
      };
      cleanups.add(runCleanup);
      host.signal.addEventListener(
        'abort',
        () => {
          void runCleanup().catch(() => {});
        },
        { once: true },
      );
      if (host.signal.aborted) {
        await runCleanup();
      }
    },
    async deactivate() {
      const tasks = [...cleanups];
      cleanups.clear();
      await Promise.allSettled(tasks.map((fn) => fn()));
    },
  };
}

export default defineWorkbenchPlugin(createNotebookLmPlugin());
