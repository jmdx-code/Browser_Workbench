import { z } from 'zod';
import {
  defineWorkbenchPlugin,
  type WorkbenchPluginModule,
} from '../../../src/shared/plugin-sdk.js';
import { buildClassifierPlan, inspectPostSheetForClassifier } from './preflight.js';
import { FrameClassifierRunner } from './runner.js';
import { FrameClassifierStore } from './store.js';
import { FrameClassifierConfigPatchSchema } from './types.js';
import { isAllowedFreeVisionModel, loadCatalogFromSheet } from './vision-prompt.js';

const InspectPostSchema = z.object({ postSheetUrl: z.string().trim().min(1).max(1000) }).strict();
const InspectCatalogSchema = z
  .object({
    catalogSheetUrl: z.string().trim().min(1).max(1000),
    catalogRange: z.string().trim().min(1).max(40),
    catalogRuleRange: z.string().trim().max(40).optional(),
  })
  .strict();
const StartSchema = z.object({ onlyFailed: z.boolean().optional() }).strict();

function createFrameClassifierPlugin(): WorkbenchPluginModule {
  const cleanups = new Set<() => Promise<void>>();
  return {
    async activate(host) {
      const db = host.storage.openSqlite('plugin.sqlite');
      const store = new FrameClassifierStore(db);
      store.markStaleRunStopped();
      const runner = new FrameClassifierRunner(host, store);

      let cleanupPromise: Promise<void> | null = null;
      const runCleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          cleanups.delete(runCleanup);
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

      host.execution.setParticipant({
        isProfileRunning: (pid) => runner.isProfileRunning(pid),
        hasActiveExecution: () => runner.hasActiveExecution(),
        stopProfiles: (pids) => runner.stopProfiles(pids),
      });

      host.http.registerRoute('GET', '/state', async () => {
        const [sheetsStatus, readyAiStudioIds, models] = await Promise.all([
          host.googleSheets.status().catch(() => ({
            authorized: false,
            authorizedEmail: null,
            lastError: '读取 Google Sheets 状态失败',
          })),
          host.services?.getReadyProfileIds('ai-studio').catch(() => [] as string[]) ??
            Promise.resolve([] as string[]),
          runner.listAvailableModels(),
        ]);
        return {
          pluginId: host.pluginId,
          version: host.pluginVersion,
          config: store.getConfig(),
          run: runner.getSnapshot(),
          models,
          sheetsStatus,
          readyAiStudioCount: readyAiStudioIds.length,
        };
      });

      host.http.registerRoute('POST', '/config', (req) => {
        const parsed = FrameClassifierConfigPatchSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return {
            status: 400,
            body: {
              code: 'INVALID_CONFIG',
              error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            },
          };
        }
        const config = store.updateConfig(parsed.data);
        host.events.emit('updated');
        return { ok: true, config };
      });

      host.http.registerRoute('POST', '/models/discover', async () => {
        try {
          const res = (await host.capabilities.invoke(
            'ai-studio-workbench:discover-models',
            {},
            host.signal,
          )) as { models?: Array<{ id: string; label: string; paid: boolean }> };
          const filtered = (res.models ?? []).filter((m) => isAllowedFreeVisionModel(m));
          return { ok: true, models: filtered };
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

      host.http.registerRoute('POST', '/inspect-post-sheet', async (req) => {
        const parsed = InspectPostSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return { status: 400, body: { code: 'INVALID_URL', error: '请填写有效的贴文表格链接' } };
        }
        try {
          const sheet = await inspectPostSheetForClassifier(host, parsed.data.postSheetUrl);
          return { ok: true, sheet };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'INSPECT_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/inspect-catalog', async (req) => {
        const parsed = InspectCatalogSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return {
            status: 400,
            body: { code: 'INVALID_CATALOG', error: '请填写分类表链接与范围' },
          };
        }
        try {
          const catalog = await loadCatalogFromSheet(
            host,
            parsed.data.catalogSheetUrl,
            parsed.data.catalogRange,
            parsed.data.catalogRuleRange ?? '',
          );
          return { ok: true, catalog };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'CATALOG_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/preflight', async () => {
        try {
          const models = await runner.listAvailableModels();
          const plan = await buildClassifierPlan(host, store.getConfig(), store, models);
          return { ok: true, report: plan.report };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'PREFLIGHT_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });

      host.http.registerRoute('POST', '/run/start', async (req) => {
        const parsed = StartSchema.safeParse(req.body ?? {});
        try {
          const run = await runner.start(Boolean(parsed.success && parsed.data.onlyFailed));
          return { ok: true, run };
        } catch (err) {
          return {
            status: 400,
            body: { code: 'START_FAILED', error: err instanceof Error ? err.message : String(err) },
          };
        }
      });

      host.http.registerRoute('POST', '/run/pause', () => ({ ok: true, run: runner.pause() }));
      host.http.registerRoute('POST', '/run/resume', async () => {
        try {
          return { ok: true, run: await runner.resume() };
        } catch (err) {
          return {
            status: 400,
            body: {
              code: 'RESUME_FAILED',
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      });
      host.http.registerRoute('POST', '/run/retry-failed', async () => {
        try {
          return { ok: true, run: await runner.start(true) };
        } catch (err) {
          return {
            status: 400,
            body: { code: 'RETRY_FAILED', error: err instanceof Error ? err.message : String(err) },
          };
        }
      });
      host.http.registerRoute('POST', '/run/stop', async () => ({
        ok: true,
        run: await runner.stop(),
      }));
    },
    async deactivate() {
      const tasks = [...cleanups];
      cleanups.clear();
      await Promise.allSettled(tasks.map((fn) => fn()));
    },
  };
}

export default defineWorkbenchPlugin(createFrameClassifierPlugin());
