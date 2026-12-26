import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  BackfillPreviewRequestSchema,
  BackfillStartRequestSchema,
} from './library-backfill-schema.js';
import type { PostLibraryBackfillService } from './library-backfill-service.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import { SandboxWriteDeniedError, type Stage2ASandboxGuard } from './library-write-sandbox.js';
import {
  BatchControlRequestSchema,
  DismissWriteSummariesRequestSchema,
  PreviewSinglePageUpdateRequestSchema,
  QuarantineKeepLocalRequestSchema,
  QuarantineTruncateRequestSchema,
  ResumeBatchRequestSchema,
  StartSinglePageUpdateRequestSchema,
} from './library-write-schema.js';
import type { PostLibraryWriteService } from './library-write-service.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export type RequireAuthorizedScopeFn = (
  forceRefresh?: boolean,
) => Promise<
  | { readonly ok: true; readonly accountScope: string }
  | { readonly ok: false; readonly response: { readonly status: number; readonly body: unknown } }
>;

function mapWriteRouteError(err: unknown): { readonly status: number; readonly body: unknown } {
  if (err instanceof SandboxWriteDeniedError) {
    return {
      status: err.code === 'CONCURRENT_WRITE_LOCKED' ? 409 : 403,
      body: { ok: false, code: err.code, error: err.message },
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/NOT_FOUND/.test(msg)) {
    return { status: 404, body: { ok: false, code: 'NOT_FOUND', error: msg } };
  }
  const quarantineCodeMatch = msg.match(
    /^(QUARANTINE_ALREADY_RESOLVED_LOCAL|QUARANTINE_ALREADY_WRITTEN|QUARANTINE_WRITE_IN_PROGRESS|QUARANTINE_STATE_CONFLICT)\b/,
  );
  if (quarantineCodeMatch) {
    return {
      status: 409,
      body: { ok: false, code: quarantineCodeMatch[1], error: msg },
    };
  }
  if (/^(GROUP_OWNED_BATCH_FORBIDDEN|GROUP_OWNED_BATCH_MISMATCH)\b/.test(msg)) {
    const code = msg.startsWith('GROUP_OWNED_BATCH_MISMATCH')
      ? 'GROUP_OWNED_BATCH_MISMATCH'
      : 'GROUP_OWNED_BATCH_FORBIDDEN';
    return { status: 409, body: { ok: false, code, error: msg } };
  }
  if (/CONFLICT|CHANGED|FORMULA|DUPLICATE|REQUIRED|BLOCKED/.test(msg)) {
    return { status: 409, body: { ok: false, code: 'WRITE_CONFLICT', error: msg } };
  }
  return { status: 400, body: { ok: false, code: 'WRITE_ERROR', error: msg } };
}

export function registerLibraryWriteRoutes(params: {
  readonly host: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly writeStore: PostLibraryWriteStore;
  readonly sandbox: Stage2ASandboxGuard;
  readonly writeService: PostLibraryWriteService;
  readonly backfillService?: PostLibraryBackfillService;
  readonly metrics: LibraryRequestMetricsTracker;
  readonly requireAuthorizedScope: RequireAuthorizedScopeFn;
}): void {
  const {
    host,
    libraryStore,
    writeStore,
    sandbox,
    writeService,
    backfillService,
    metrics,
    requireAuthorizedScope,
  } = params;

  host.http.registerRoute('GET', '/library/write/status', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() || undefined;
    const dirs = libraryStore.listDirectories(guard.accountScope);
    const activeDir =
      (directoryId ? dirs.find((d) => d.id === directoryId) : undefined) ??
      dirs.find((d) => d.isActive) ??
      dirs[0] ??
      null;
    const sandboxStatus = sandbox.inspectDirectory(guard.accountScope, activeDir);
    const batches = writeStore.listBatches(guard.accountScope, activeDir?.id, { limit: 30 });
    const quarantine = writeStore.listQuarantine(guard.accountScope, {
      ...(activeDir ? { directoryId: activeDir.id } : {}),
    });
    const unsettledIntents = writeStore.listUnsettledIntents(guard.accountScope, activeDir?.id);

    return {
      ok: true,
      sandbox: sandboxStatus,
      scopedGrant: sandbox.inspectScopedGrant(guard.accountScope),
      batches,
      quarantine,
      unsettledIntentCount: unsettledIntents.length,
      metrics: metrics.snapshot(),
    };
  });

  host.http.registerRoute('GET', '/library/write/batches', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() || undefined;
    const includeDismissed = req.query.includeDismissed === '1';
    const batches = writeStore.listBatches(guard.accountScope, directoryId, {
      includeDismissed,
      limit: 40,
    });
    const quarantine = writeStore.listQuarantine(guard.accountScope, {
      ...(directoryId ? { directoryId } : {}),
    });
    return {
      ok: true,
      batches,
      quarantine,
      unsettledIntentCount: writeStore.listUnsettledIntents(guard.accountScope, directoryId).length,
    };
  });

  host.http.registerRoute('GET', '/library/write/batches/detail', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const batchId = req.query.batchId?.trim() ?? '';
    if (!batchId) {
      return { status: 400, body: { ok: false, code: 'MISSING_BATCH_ID', error: '缺少 batchId' } };
    }
    const batch = writeStore.getBatch(guard.accountScope, batchId);
    if (!batch) {
      return {
        status: 404,
        body: { ok: false, code: 'BATCH_NOT_FOUND', error: '未找到指定写入批次' },
      };
    }
    if (batch.mode === 'targeted_backfill' && backfillService) {
      const detail = backfillService.getBatchDetail(guard.accountScope, batchId);
      return { ok: true, ...detail };
    }
    return {
      ok: true,
      batch,
      intents: writeStore.listBatchIntents(guard.accountScope, batchId),
      quarantine: writeStore.listQuarantine(guard.accountScope, { batchId }),
    };
  });

  host.http.registerRoute('GET', '/library/write/backfill/detail', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const batchId = req.query.batchId?.trim() ?? '';
    if (!batchId) {
      return { status: 400, body: { ok: false, code: 'MISSING_BATCH_ID', error: '缺少 batchId' } };
    }
    if (!backfillService) {
      return {
        status: 503,
        body: { ok: false, code: 'BACKFILL_UNAVAILABLE', error: '精准回填服务未挂载' },
      };
    }
    try {
      const detail = backfillService.getBatchDetail(guard.accountScope, batchId);
      return { ok: true, ...detail };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/backfill/preview', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    if (!backfillService) {
      return {
        status: 503,
        body: { ok: false, code: 'BACKFILL_UNAVAILABLE', error: '精准回填服务未挂载' },
      };
    }
    const parsed = BackfillPreviewRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', error: '精准回填核对参数无效' },
      };
    }
    try {
      const result = await backfillService.previewTargetedBackfill({
        accountScope: guard.accountScope,
        pageId: parsed.data.pageId,
        mode: parsed.data.mode,
        selectedPostRowIds: parsed.data.selectedPostRowIds,
        rowSpec: parsed.data.rowSpec,
        fieldGroup: parsed.data.fieldGroup,
        ...(parsed.data.minLikesForAudio !== undefined
          ? { minLikesForAudio: parsed.data.minLikesForAudio }
          : {}),
        ...(parsed.data.serviceOptions ? { serviceOptions: parsed.data.serviceOptions } : {}),
      });
      return {
        ok: true,
        batch: result.batch,
        preview: result.preview,
        metrics: metrics.snapshot(),
      };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/backfill/start', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    if (!backfillService) {
      return {
        status: 503,
        body: { ok: false, code: 'BACKFILL_UNAVAILABLE', error: '精准回填服务未挂载' },
      };
    }
    const parsed = BackfillStartRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', error: '精准回填启动参数无效' },
      };
    }
    try {
      const batch = await backfillService.startTargetedBackfillAsync({
        accountScope: guard.accountScope,
        pageId: parsed.data.pageId,
        previewBatchId: parsed.data.previewBatchId,
        confirmSandboxTarget: parsed.data.confirmSandboxTarget,
        optionsFingerprint: parsed.data.optionsFingerprint,
      });
      return { ok: true, batch, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/preview', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = PreviewSinglePageUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '预览参数无效' } };
    }
    try {
      const result = await writeService.previewSinglePageUpdate({
        accountScope: guard.accountScope,
        pageId: parsed.data.pageId,
        ...(parsed.data.options ? { options: parsed.data.options } : {}),
        ...(parsed.data.preparePlan !== undefined ? { preparePlan: parsed.data.preparePlan } : {}),
      });
      return {
        ok: true,
        batch: result.batch,
        preview: result.preview,
        metrics: metrics.snapshot(),
      };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/start', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = StartSinglePageUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '更新参数无效' } };
    }
    try {
      const batch = await writeService.startSinglePageUpdateAsync({
        accountScope: guard.accountScope,
        pageId: parsed.data.pageId,
        confirmSandboxTarget: parsed.data.confirmSandboxTarget,
        previewBatchId: parsed.data.previewBatchId,
        ...(parsed.data.options ? { options: parsed.data.options } : {}),
      });
      return { ok: true, batch, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/pause', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = BatchControlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 batchId' } };
    }
    try {
      const targetBatch = writeStore.getBatch(guard.accountScope, parsed.data.batchId);
      const batch =
        targetBatch?.mode === 'targeted_backfill' && backfillService
          ? backfillService.pauseBatch(guard.accountScope, parsed.data.batchId)
          : writeService.pauseBatch(guard.accountScope, parsed.data.batchId);
      return { ok: true, batch };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/stop', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = BatchControlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 batchId' } };
    }
    try {
      const targetBatch = writeStore.getBatch(guard.accountScope, parsed.data.batchId);
      const batch =
        targetBatch?.mode === 'targeted_backfill' && backfillService
          ? backfillService.stopBatch(guard.accountScope, parsed.data.batchId)
          : writeService.stopBatch(guard.accountScope, parsed.data.batchId);
      return { ok: true, batch };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/reconcile', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = BatchControlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 batchId' } };
    }
    try {
      const targetBatch = writeStore.getBatch(guard.accountScope, parsed.data.batchId);
      const res =
        targetBatch?.mode === 'targeted_backfill' && backfillService
          ? await backfillService.reconcileBatch(guard.accountScope, parsed.data.batchId)
          : await writeService.reconcileBatch(guard.accountScope, parsed.data.batchId);
      return { ok: true, ...res, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/retry-master', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = BatchControlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 batchId' } };
    }
    try {
      const targetBatch = writeStore.getBatch(guard.accountScope, parsed.data.batchId);
      if (targetBatch?.mode === 'targeted_backfill') {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'BACKFILL_MASTER_FORBIDDEN',
            error: '精准回填不修改母表，禁止发起母表写回',
          },
        };
      }
      const batch = await writeService.retryMasterOnly(guard.accountScope, parsed.data.batchId);
      return { ok: true, batch, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/resume', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = ResumeBatchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '续跑参数无效' } };
    }
    try {
      const targetBatch = writeStore.getBatch(guard.accountScope, parsed.data.batchId);
      const batch =
        targetBatch?.mode === 'targeted_backfill' && backfillService
          ? await backfillService.resumeBatch({
              accountScope: guard.accountScope,
              batchId: parsed.data.batchId,
              confirmResume: parsed.data.confirmResume,
            })
          : await writeService.resumeRemainingChunks({
              accountScope: guard.accountScope,
              batchId: parsed.data.batchId,
              confirmResume: parsed.data.confirmResume,
            });
      return { ok: true, batch, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/acknowledge-failed', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = BatchControlRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 batchId' } };
    }
    try {
      const batch = writeService.acknowledgeFailedBatch(guard.accountScope, parsed.data.batchId);
      return { ok: true, batch };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/dismiss-summaries', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DismissWriteSummariesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 directoryId' },
      };
    }
    const dismissedCount = writeStore.dismissCompletedSummaries(
      guard.accountScope,
      parsed.data.directoryId,
    );
    host.events.emit('post-exporter-write-updated');
    return { ok: true, dismissedCount };
  });

  host.http.registerRoute('GET', '/library/write/quarantine', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() || undefined;
    const batchId = req.query.batchId?.trim() || undefined;
    const records = writeStore.listQuarantine(guard.accountScope, {
      ...(directoryId ? { directoryId } : {}),
      ...(batchId ? { batchId } : {}),
    });
    return { ok: true, records };
  });

  host.http.registerRoute('POST', '/library/write/quarantine/truncate-write', async (req) => {
    const guard = await requireAuthorizedScope(true);
    if (!guard.ok) return guard.response;
    const parsed = QuarantineTruncateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST', error: '参数无效' } };
    }
    try {
      const res = await writeService.executeTruncatedQuarantineWrite({
        accountScope: guard.accountScope,
        quarantineId: parsed.data.quarantineId,
        confirmed: parsed.data.confirmed,
      });
      return { ok: true, ...res, metrics: metrics.snapshot() };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/write/quarantine/keep-local', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuarantineKeepLocalRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', error: '缺少 quarantineId' },
      };
    }
    try {
      const record = writeService.keepQuarantineLocalOnly(
        guard.accountScope,
        parsed.data.quarantineId,
      );
      return { ok: true, record };
    } catch (err) {
      return mapWriteRouteError(err);
    }
  });

  host.http.registerRoute('GET', '/library/write/scoped-grant', async () => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    return {
      ok: true,
      scopedGrant: sandbox.inspectScopedGrant(guard.accountScope),
    };
  });

  host.http.registerRoute('POST', '/library/write/scoped-grant/revoke', async () => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const res = sandbox.getScopedGrantStore().revokeGrant();
    host.events.emit('post-exporter-write-updated');
    host.events.emit('post-exporter-library-updated');
    return {
      ok: true,
      ...res,
      scopedGrant: sandbox.inspectScopedGrant(guard.accountScope),
    };
  });
}
