import { ZodError } from 'zod';
import {
  defineWorkbenchPlugin,
  type PluginHttpResponse,
  type WorkbenchPluginModule,
} from '../../../src/shared/plugin-sdk.js';
import { OcrCacheStore } from './cache-store.js';
import { registerOcrTranslateServiceDrivers } from './service-drivers.js';
import {
  OcrTranslateService,
  normalizeOcrCapabilityInput,
  normalizeTranslateCapabilityInput,
} from './service.js';
import {
  CacheKindSchema,
  ClearCacheRequestSchema,
  OcrImageRequestSchema,
  TranslateTextRequestSchema,
} from './types.js';

function badRequest(err: unknown): PluginHttpResponse {
  const message =
    err instanceof ZodError
      ? err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
      : err instanceof Error
        ? err.message
        : String(err ?? 'INVALID_REQUEST');
  return {
    status: 400,
    body: {
      code: 'INVALID_REQUEST',
      error: message,
    },
  };
}

function createOcrTranslatePlugin(): WorkbenchPluginModule {
  const cleanups = new Set<() => Promise<void>>();

  return {
    activate(host) {
      const cacheStore = new OcrCacheStore(host);
      const service = new OcrTranslateService({ host, cacheStore });
      const drivers = registerOcrTranslateServiceDrivers({
        host,
        service,
        workerClient: service.getWorkerClient(),
      });

      host.execution.setParticipant({
        isProfileRunning: (profileId) => service.isProfileRunning(profileId),
        hasActiveExecution: () => service.hasActiveExecution(),
        stopProfiles: (profileIds) => service.stopProfiles(profileIds),
      });

      host.capabilities.register('chrome-ocr-translate:ocr-image', async (input, ctx) => {
        const parsed = normalizeOcrCapabilityInput(input);
        return await service.ocrImages(parsed, ctx.signal);
      });

      host.capabilities.register('chrome-ocr-translate:translate-text', async (input, ctx) => {
        const parsed = normalizeTranslateCapabilityInput(input);
        return await service.translateTexts(parsed, ctx.signal);
      });

      host.http.registerRoute('GET', '/state', async () => {
        return await service.getState();
      });

      host.http.registerRoute('GET', '/history', (req) => {
        const kindParsed = req.query.kind ? CacheKindSchema.safeParse(req.query.kind) : null;
        if (kindParsed && !kindParsed.success) {
          return badRequest(kindParsed.error);
        }
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const offset = req.query.offset ? Number(req.query.offset) : 0;
        return service.listHistory({
          ...(kindParsed?.success ? { kind: kindParsed.data } : {}),
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(offset) ? { offset } : {}),
        });
      });

      host.http.registerRoute('POST', '/ocr', async (req) => {
        const parsed = OcrImageRequestSchema.safeParse(req.body);
        if (!parsed.success) return badRequest(parsed.error);
        return await service.ocrImages(parsed.data);
      });

      host.http.registerRoute('POST', '/translate', async (req) => {
        const parsed = TranslateTextRequestSchema.safeParse(req.body);
        if (!parsed.success) return badRequest(parsed.error);
        return await service.translateTexts(parsed.data);
      });

      host.http.registerRoute('POST', '/cache/clear', (req) => {
        const parsed = ClearCacheRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) return badRequest(parsed.error);
        const res = service.clearCache(parsed.data.kind);
        return { ok: true, ...res };
      });

      host.http.registerRoute('POST', '/settings', (req) => {
        try {
          const settings = service.saveSettings(req.body ?? {});
          return { ok: true, settings };
        } catch (err) {
          return badRequest(err);
        }
      });

      let cleanupPromise: Promise<void> | null = null;
      const runCleanup = (): Promise<void> => {
        if (!cleanupPromise) {
          cleanups.delete(runCleanup);
          cleanupPromise = (async () => {
            drivers.unregister();
            try {
              await service.dispose();
            } finally {
              cacheStore.close();
            }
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
    },

    async deactivate() {
      const tasks = [...cleanups];
      cleanups.clear();
      await Promise.allSettled(tasks.map((fn) => fn()));
    },
  };
}

export default defineWorkbenchPlugin(createOcrTranslatePlugin());
