import { z } from 'zod';
import {
  defineWorkbenchPlugin,
  type WorkbenchPluginModule,
} from '../../../src/shared/plugin-sdk.js';
import { buildFramesPlan, inspectSheetForFrames } from './preflight.js';
import { ColabFramesRunner } from './runner.js';
import { ColabFramesStore } from './store.js';
import { ColabFramesConfigPatchSchema } from './types.js';

const InspectSchema = z.object({ spreadsheetUrl: z.string().trim().min(1).max(1000) }).strict();
const StartSchema = z.object({ onlyFailed: z.boolean().optional() }).strict();

function createColabVideoFramesPlugin(): WorkbenchPluginModule {
  const cleanups = new Set<() => Promise<void>>();
  return {
    async activate(host) {
      const db = host.storage.openSqlite('plugin.sqlite');
      const store = new ColabFramesStore(db);
      store.markStaleRunStopped();
      const runner = new ColabFramesRunner(host, store);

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
        const [sheetsStatus, imageHostStatus, readyColabIds] = await Promise.all([
          host.googleSheets.status().catch(() => ({
            authorized: false,
            authorizedEmail: null,
            lastError: '读取 Google Sheets 状态失败',
          })),
          host.imageHost.getStatus?.().catch(() => null) ?? Promise.resolve(null),
          host.services?.getReadyProfileIds('colab').catch(() => [] as string[]) ??
            Promise.resolve([] as string[]),
        ]);
        return {
          pluginId: host.pluginId,
          version: host.pluginVersion,
          config: store.getConfig(),
          run: runner.getSnapshot(),
          sheetsStatus,
          imageHostStatus: imageHostStatus ?? {
            preferredHost: 'auto',
            hasGyazoToken: false,
            gyazoTokenCount: 0,
          },
          readyColabCount: readyColabIds.length,
        };
      });

      host.http.registerRoute('POST', '/config', (req) => {
        const parsed = ColabFramesConfigPatchSchema.safeParse(req.body ?? {});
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

      host.http.registerRoute('POST', '/inspect-sheet', async (req) => {
        const parsed = InspectSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return { status: 400, body: { code: 'INVALID_URL', error: '请填写有效的表格链接' } };
        }
        try {
          const info = await inspectSheetForFrames(host, parsed.data.spreadsheetUrl);
          return { ok: true, sheet: info };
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

      host.http.registerRoute('POST', '/preflight', async () => {
        try {
          const plan = await buildFramesPlan(host, store.getConfig(), store);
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

export default defineWorkbenchPlugin(createColabVideoFramesPlugin());
