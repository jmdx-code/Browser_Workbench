import { z } from 'zod';
import {
  PluginTaskError,
  defineWorkbenchPlugin,
  type PluginErrorCode,
  type WorkbenchPluginModule,
} from '../../../src/shared/plugin-sdk.js';
import { AiStudioJobRunner } from './job-runner.js';
import { AiStudioStore } from './store.js';
import { AI_STUDIO_TAB_URL_RE, classifyStudioWorkerError } from './studio-driver.js';
import { DirectTranslateBatchRequestSchema } from './translate-batch.js';
import {
  ClassifierJobRequestSchema,
  DirectClassifyRequestSchema,
  DirectOrganizeRequestSchema,
  OrganizerJobRequestSchema,
  SharedStudioSettingsPatchSchema,
  TestPromptRequestSchema,
  type StudioOnlineSummary,
} from './types.js';

const JobActionSchema = z
  .object({
    jobId: z.string().trim().min(1),
  })
  .strict();

const DiscoverModelsSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
  })
  .strict();

interface CarrierHealthRecord {
  status: 'ready' | 'error';
  errorCode?: PluginErrorCode;
  lastError?: string;
  tabId: number;
  url: string;
  verified: boolean;
  updatedAtMs: number;
}

function createAiStudioPlugin(): WorkbenchPluginModule {
  const cleanups = new Set<() => Promise<void>>();
  return {
    async activate(host) {
      const db = host.storage.openSqlite('plugin.sqlite');
      const store = new AiStudioStore(db);
      store.markStaleRunningJobsStopped();

      const runner = new AiStudioJobRunner(host, store);
      const carrierHealthByProfile = new Map<string, CarrierHealthRecord>();

      let cleanupPromise: Promise<void> | null = null;
      const runCleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          cleanups.delete(runCleanup);
          host.services?.unregisterDriver('ai-studio');
          cleanupPromise = runner.dispose().catch(() => {});
        }
        return cleanupPromise;
      };
      cleanups.add(runCleanup);
      host.signal.addEventListener(
        'abort',
        () => {
          void runCleanup();
        },
        { once: true },
      );
      if (host.signal.aborted) {
        await runCleanup();
      }

      host.execution.setParticipant({
        isProfileRunning: (profileId) => runner.isProfileRunning(profileId),
        hasActiveExecution: () => runner.hasActiveExecution(),
        stopProfiles: (profileIds) => runner.stopProfiles(profileIds),
      });

      host.services?.registerDriver('ai-studio', {
        async ensureReady({ profileId, signal }) {
          const profiles = await host.profiles.list().catch(() => []);
          const target = profiles.find((p) => p.id === profileId);
          if (!target || !target.online) {
            return {
              ok: false,
              errorCode: 'BROWSER_OFFLINE',
              message: '浏览器未在线，请先启动浏览器',
            };
          }
          try {
            const res = await runner.ensureServiceReady(profileId, signal);
            if (res.ready) {
              carrierHealthByProfile.set(profileId, {
                status: 'ready',
                tabId: res.tabId,
                url: res.url,
                verified: true,
                updatedAtMs: Date.now(),
              });
              host.events.emit('ai-studio-updated');
              return {
                ok: true,
                ...(res.tabId > 0 ? { tabId: res.tabId } : {}),
                ...(res.url ? { url: res.url } : {}),
              };
            }
            const reason = res.reason || 'AI Studio 输入区尚未就绪，请检查服务条款或登录状态';
            carrierHealthByProfile.set(profileId, {
              status: 'error',
              errorCode: 'BUSINESS_ERROR',
              lastError: reason,
              tabId: res.tabId,
              url: res.url,
              verified: false,
              updatedAtMs: Date.now(),
            });
            host.events.emit('ai-studio-updated');
            return {
              ok: false,
              errorCode: 'BUSINESS_ERROR',
              message: reason,
              ...(res.tabId > 0 ? { tabId: res.tabId } : {}),
              ...(res.url ? { url: res.url } : {}),
            };
          } catch (err) {
            const classified = classifyStudioWorkerError(err);
            const errTabId =
              err instanceof PluginTaskError && typeof err.tabId === 'number' && err.tabId > 0
                ? err.tabId
                : undefined;
            const resolvedTabId = errTabId ?? carrierHealthByProfile.get(profileId)?.tabId ?? 0;
            carrierHealthByProfile.set(profileId, {
              status: 'error',
              errorCode: classified.code,
              lastError: classified.message,
              tabId: resolvedTabId,
              url: '',
              verified: false,
              updatedAtMs: Date.now(),
            });
            host.events.emit('ai-studio-updated');
            return {
              ok: false,
              errorCode: classified.code,
              message: classified.message,
              ...(resolvedTabId > 0 ? { tabId: resolvedTabId } : {}),
            };
          }
        },
        async disable({ profileId, tabId }) {
          carrierHealthByProfile.delete(profileId);
          if (tabId !== undefined && runner.isManagedTab(profileId, tabId)) {
            await host.browser.closeTab?.(profileId, tabId).catch(() => false);
            runner.forgetManagedTab(profileId, tabId);
          }
          host.events.emit('ai-studio-updated');
        },
        reconcile({ profileId, tabs }) {
          const cached = carrierHealthByProfile.get(profileId);
          const trackedTab =
            cached && cached.tabId > 0 ? tabs.find((t) => t.tabId === cached.tabId) : undefined;
          if (trackedTab) {
            const lowerUrl = trackedTab.url.toLowerCase();
            if (
              lowerUrl.includes('accounts.google.com') ||
              /\/(?:trynow|welcome)(?:[/?#]|$)/i.test(lowerUrl)
            ) {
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
                message: 'AI Studio 页面触发安全验证，请手动处理',
                tabId: trackedTab.tabId,
                url: trackedTab.url,
              };
            }
          }
          const studioTab =
            (cached && cached.tabId > 0
              ? tabs.find((t) => t.tabId === cached.tabId && AI_STUDIO_TAB_URL_RE.test(t.url))
              : undefined) ?? tabs.find((t) => AI_STUDIO_TAB_URL_RE.test(t.url));
          if (!studioTab) {
            const authTab = tabs.find((t) => {
              const lower = t.url.toLowerCase();
              if (!lower.includes('accounts.google.com')) return false;
              let decoded = lower;
              try {
                decoded = decodeURIComponent(lower);
              } catch {
                // Ignore malformed percent encodings
              }
              return decoded.includes('aistudio.google.com') || decoded.includes('ltmpl=aistudio');
            });
            if (authTab) {
              return {
                status: 'error',
                errorCode: 'LOGIN_REQUIRED',
                message: 'Google 登录已失效，请重新登录',
                tabId: authTab.tabId,
                url: authTab.url,
              };
            }
            return {
              status: 'error',
              errorCode: 'TAB_CLOSED',
              message: 'AI Studio 标签页已关闭',
            };
          }
          if (/\/(?:trynow|welcome)(?:[/?#]|$)/i.test(studioTab.url.toLowerCase())) {
            return {
              status: 'error',
              errorCode: 'LOGIN_REQUIRED',
              message: 'Google / AI Studio 尚未登录，请登录后重检',
              tabId: studioTab.tabId,
              url: studioTab.url,
            };
          }
          if (cached && cached.tabId === studioTab.tabId && cached.status === 'error') {
            return {
              status: 'error',
              errorCode: cached.errorCode ?? 'BUSINESS_ERROR',
              message: cached.lastError || 'AI Studio 服务未就绪，请重试',
              tabId: studioTab.tabId,
              url: studioTab.url,
            };
          }
          if (cached?.verified === true && cached.status === 'ready') {
            return {
              status: 'ready',
              tabId: studioTab.tabId,
              url: studioTab.url,
            };
          }
          return {
            status: 'error',
            errorCode: cached?.errorCode ?? 'BUSINESS_ERROR',
            message: cached?.lastError || 'AI Studio 状态尚未验证，请点击重检',
            tabId: studioTab.tabId,
            url: studioTab.url,
          };
        },
      });

      host.capabilities.register('ai-studio-workbench:organize', async (rawInput) => {
        if (
          rawInput &&
          typeof rawInput === 'object' &&
          'rows' in rawInput &&
          Array.isArray((rawInput as { rows?: unknown }).rows)
        ) {
          const parsed = DirectOrganizeRequestSchema.parse(rawInput);
          const result = await runner.runDirectOrganize(parsed);
          return { ok: true, mode: 'direct', ...result };
        }
        const parsed = OrganizerJobRequestSchema.parse(rawInput);
        const job = await runner.createAndStartOrganizeJob(parsed);
        return { ok: true, mode: 'sheet', job };
      });

      host.capabilities.register('ai-studio-workbench:classify', async (rawInput) => {
        if (
          rawInput &&
          typeof rawInput === 'object' &&
          'items' in rawInput &&
          Array.isArray((rawInput as { items?: unknown }).items)
        ) {
          const parsed = DirectClassifyRequestSchema.parse(rawInput);
          const result = await runner.runDirectClassify(parsed);
          return { ok: true, mode: 'direct', ...result };
        }
        const parsed = ClassifierJobRequestSchema.parse(rawInput);
        const job = await runner.createAndStartClassifyJob(parsed);
        return { ok: true, mode: 'sheet', job };
      });

      host.capabilities.register('ai-studio-workbench:discover-models', async (rawInput) => {
        const parsed = DiscoverModelsSchema.parse(rawInput ?? {});
        const discovered = await runner.discoverModels(parsed.profileId);
        return { ok: true, ...discovered };
      });

      host.capabilities.register('ai-studio-workbench:translate-batch', async (rawInput, ctx) => {
        const parsed = DirectTranslateBatchRequestSchema.parse(rawInput ?? {});
        return await runner.runDirectTranslateBatch(parsed, ctx.signal);
      });

      const RunVisionPromptSchema = z
        .object({
          prompt: z.string().trim().min(1).max(30_000),
          images: z
            .array(
              z
                .object({
                  base64: z.string().min(16),
                  mimeType: z.string().trim().min(1).max(60),
                  fileName: z.string().trim().min(1).max(120),
                  stampLabel: z.string().trim().max(48).optional(),
                })
                .strict(),
            )
            .min(1)
            .max(16),
          profileId: z.string().trim().min(1).optional(),
          modelId: z.string().trim().min(1).max(120).optional(),
          thinkingLevel: z.enum(['Minimal', 'Low', 'Medium', 'High']).optional(),
          timeoutMs: z.number().int().min(15_000).max(300_000).optional(),
        })
        .strict();

      host.capabilities.register('ai-studio-workbench:run-vision-prompt', async (rawInput, ctx) => {
        const parsed = RunVisionPromptSchema.parse(rawInput ?? {});
        return await runner.runDirectVisionPrompt(parsed, ctx.signal);
      });

      host.capabilities.register('ai-studio-workbench:list-models', async () => {
        const settings = store.getSettings();
        return {
          ok: true,
          defaultModelId: settings.studioModelId,
          models: store.listFreeCachedModels(),
        };
      });

      const buildRuntimeSnapshot = async (queryJobId?: string) => {
        const [profiles, sheetsStatus, readyServiceProfileIds] = await Promise.all([
          host.profiles.list().catch(() => []),
          host.googleSheets.status().catch(() => ({
            authorized: false,
            authorizedEmail: null,
            lastError: 'Google Sheets 状态读取失败',
          })),
          host.services?.getReadyProfileIds('ai-studio').catch(() => []) ?? Promise.resolve([]),
        ]);
        const emailMap = store.listProfileAccounts();
        const discoveredCarriers: Array<{
          profileId: string;
          displayName: string;
          tabId: number;
          tabUrl: string;
          tabTitle: string;
          googleEmail: string;
          online: true;
        }> = [];

        const onlineCapableProfiles = profiles.filter(
          (p) =>
            p.online &&
            (p.supportsTabWorkers ||
              p.supportsAgentBrowser ||
              Boolean(host.workers?.isSupported(p.id))),
        );
        if (host.browser.listTabs && onlineCapableProfiles.length > 0) {
          await Promise.all(
            onlineCapableProfiles.map(async (p) => {
              const tabs = (await host.browser.listTabs?.(p.id).catch(() => [])) ?? [];
              for (const tab of tabs) {
                const titleEmailMatch = tab.title.match(
                  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
                );
                if (titleEmailMatch?.[0] && !emailMap.has(p.id)) {
                  emailMap.set(p.id, titleEmailMatch[0]);
                  store.upsertProfileAccount(p.id, titleEmailMatch[0]);
                }
              }
              const studioTab = tabs.find((t) => AI_STUDIO_TAB_URL_RE.test(t.url));
              if (studioTab) {
                discoveredCarriers.push({
                  profileId: p.id,
                  displayName: p.displayName || p.alias || p.id.slice(0, 8),
                  tabId: studioTab.tabId,
                  tabUrl: studioTab.url,
                  tabTitle: studioTab.title || 'Google AI Studio',
                  googleEmail: emailMap.get(p.id) ?? '',
                  online: true,
                });
              }
            }),
          );
        }

        const onlineSummary: StudioOnlineSummary = {
          totalProfiles: profiles.length,
          onlineProfiles: profiles.filter((p) => p.online).length,
          tabWorkerCapableProfiles: onlineCapableProfiles.filter(
            (p) => p.supportsTabWorkers || Boolean(host.workers?.isSupported(p.id)),
          ).length,
          serviceReadyProfiles: readyServiceProfileIds.length,
        };
        const jobs = store.listJobs(30);
        const activeJobIds = runner.getActiveJobIds();
        const selectedJobId = queryJobId?.trim() || activeJobIds[0] || jobs[0]?.id;
        return {
          snapshot: {
            pluginId: host.pluginId,
            version: host.pluginVersion,
            settings: store.getSettings(),
            models: store.listFreeCachedModels(),
            profiles,
            onlineSummary,
            discoveredCarriers,
            accountEmails: Object.fromEntries(emailMap.entries()),
            sheetsStatus,
            runningState: {
              active: runner.hasActiveExecution(),
              activeJobIds,
              activeProfiles: runner.getActiveProfiles(),
            },
            jobs,
          },
          selectedJobId,
        };
      };

      host.http.registerRoute('GET', '/state', async (req) => {
        const { snapshot, selectedJobId } = await buildRuntimeSnapshot(req.query.jobId);
        return {
          pluginId: snapshot.pluginId,
          version: snapshot.version,
          settings: snapshot.settings,
          models: snapshot.models,
          profiles: snapshot.profiles,
          discoveredCarriers: snapshot.discoveredCarriers,
          accountEmails: snapshot.accountEmails,
          sheetsStatus: snapshot.sheetsStatus,
          jobs: snapshot.jobs,
          logs: store.listLogs(selectedJobId, 80),
        };
      });

      host.http.registerRoute('GET', '/runtime', async (req) => {
        const { snapshot, selectedJobId } = await buildRuntimeSnapshot(req.query.jobId);
        return {
          ...snapshot,
          rowStats: store.getRowStats(req.query.jobId?.trim() || undefined),
          logs: store.listLogs(selectedJobId, 50),
        };
      });

      host.http.registerRoute('GET', '/rows', (req) => {
        const parsedOffset = Number.parseInt(req.query.offset ?? '0', 10);
        const parsedLimit = Number.parseInt(req.query.limit ?? '100', 10);
        const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
        const limit =
          Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(500, parsedLimit) : 100;
        const jobId = req.query.jobId?.trim() || undefined;
        const rows = store.listJobRows({ jobId, offset, limit });
        const total = store.countJobRows(jobId);
        return { rows, total, offset, limit };
      });

      host.http.registerRoute('POST', '/settings', (req) => {
        const parsed = SharedStudioSettingsPatchSchema.safeParse(req.body);
        if (!parsed.success) {
          return {
            status: 400,
            body: {
              code: 'INVALID_SETTINGS_PATCH',
              error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          };
        }
        const settings = store.updateSettings(parsed.data);
        host.events.emit('ai-studio-updated');
        return { ok: true, settings };
      });

      host.http.registerRoute('POST', '/models/discover', async (req) => {
        const parsed = DiscoverModelsSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return {
            status: 400,
            body: { code: 'INVALID_DISCOVER_REQUEST', error: '参数无效' },
          };
        }
        try {
          const res = await runner.discoverModels(parsed.data.profileId);
          return { ok: true, ...res };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'DISCOVER_MODELS_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/jobs/organize', async (req) => {
        const parsed = OrganizerJobRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return {
            status: 400,
            body: {
              code: 'INVALID_ORGANIZE_JOB',
              error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          };
        }
        try {
          const job = await runner.createAndStartOrganizeJob(parsed.data);
          return { ok: true, job };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'CREATE_ORGANIZE_JOB_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/jobs/classify', async (req) => {
        const parsed = ClassifierJobRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return {
            status: 400,
            body: {
              code: 'INVALID_CLASSIFY_JOB',
              error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          };
        }
        try {
          const job = await runner.createAndStartClassifyJob(parsed.data);
          return { ok: true, job };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'CREATE_CLASSIFY_JOB_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/jobs/pause', (req) => {
        const parsed = JobActionSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
        }
        const job = runner.pauseJob(parsed.data.jobId);
        if (!job) return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定任务' } };
        return { ok: true, job };
      });

      host.http.registerRoute('POST', '/jobs/resume', async (req) => {
        const parsed = JobActionSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
        }
        const job = await runner.resumeJob(parsed.data.jobId);
        if (!job) return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定任务' } };
        return { ok: true, job };
      });

      host.http.registerRoute('POST', '/jobs/stop', async (req) => {
        const parsed = JobActionSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
        }
        const job = await runner.stopJob(parsed.data.jobId);
        if (!job) return { status: 404, body: { code: 'JOB_NOT_FOUND', error: '未找到指定任务' } };
        return { ok: true, job };
      });

      host.http.registerRoute('POST', '/jobs/delete', async (req) => {
        const parsed = JobActionSchema.safeParse(req.body);
        if (!parsed.success) {
          return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
        }
        await runner.stopJob(parsed.data.jobId, '任务已删除');
        const deleted = store.deleteJob(parsed.data.jobId);
        host.events.emit('ai-studio-updated');
        return { ok: true, deleted };
      });

      host.http.registerRoute('POST', '/test-prompt', async (req) => {
        const parsed = TestPromptRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return {
            status: 400,
            body: { code: 'INVALID_TEST_PROMPT', error: '参数无效' },
          };
        }
        try {
          const profileIds = parsed.data.profileId ? [parsed.data.profileId] : [];
          if (parsed.data.mode === 'classify') {
            const items = parsed.data.items ?? [
              { row: 2, text: 'Let us pray together tonight for peace and healing.' },
            ];
            const categories = parsed.data.categories ?? ['祷告代求', '赞美敬拜', '见证分享'];
            const examples = parsed.data.examples ?? [];
            const res = await runner.runDirectClassify({
              items,
              categories,
              examples,
              profileIds,
              studioModelId: parsed.data.studioModelId,
              thinkingLevel: parsed.data.thinkingLevel,
            });
            return { ok: true, mode: 'classify', ...res };
          }
          const rows = parsed.data.rows ?? [
            {
              rowNumber: 2,
              input: {
                postInfo: 'Arise and Shine! #Challenge43 Join us on Viber.',
                postInfoZh: '',
                ocr: '',
                ocrZh: '',
                audio: '',
                audioZh: '',
                postType: '图文',
              },
            },
          ];
          const res = await runner.runDirectOrganize({
            rows,
            profileIds,
            studioModelId: parsed.data.studioModelId,
            thinkingLevel: parsed.data.thinkingLevel,
          });
          return { ok: true, mode: 'organize', ...res };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'TEST_PROMPT_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });
    },

    async deactivate() {
      const tasks = [...cleanups];
      cleanups.clear();
      await Promise.allSettled(tasks.map((fn) => fn()));
    },
  };
}

export default defineWorkbenchPlugin(createAiStudioPlugin());
