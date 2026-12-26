import { z } from 'zod';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import {
  DEFAULT_QUICK_IMPORT_MAX_COUNT,
  DEFAULT_QUICK_IMPORT_RECENT_DAYS,
} from '../shared/library-quick-import-shared.js';
import {
  buildPendingTodosByPageHelper,
  QuickImportPlanSupersededError,
} from './library-group-import-helpers.js';
import type { PostLibraryGroupImportService } from './library-group-import-service.js';
import type { PostLibraryGroupImportStore } from './library-group-import-store.js';
import type { PostLibraryGroupsStore } from './library-groups-store.js';
import type { PostLibraryStore } from './library-store.js';
import { SandboxWriteDeniedError } from './library-write-sandbox.js';

const CreateGroupBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
    name: z.string().trim().min(1).max(60),
    pageIds: z.array(z.string().trim().min(1).max(200)).max(2000),
    recentDays: z.number().int().min(1).max(3650).optional(),
    maxCount: z.number().int().min(1).max(2000).optional(),
    translateWithAiOnly: z.boolean().optional(),
    autoCreateUnlinked: z.boolean().optional(),
  })
  .strict();

const UpdateGroupBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
    groupId: z.string().trim().min(1).max(160),
    name: z.string().trim().min(1).max(60).optional(),
    pageIds: z.array(z.string().trim().min(1).max(200)).max(2000).optional(),
    recentDays: z.number().int().min(1).max(3650).optional(),
    maxCount: z.number().int().min(1).max(2000).optional(),
    translateWithAiOnly: z.boolean().optional(),
    autoCreateUnlinked: z.boolean().optional(),
  })
  .strict();

const RebindGroupMemberBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
    groupId: z.string().trim().min(1).max(160),
    pageId: z.string().trim().min(1).max(200),
  })
  .strict();

const DeleteGroupBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
    groupId: z.string().trim().min(1).max(160),
  })
  .strict();

const QuickImportPreviewBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
    mode: z.enum(['group_unchecked', 'group_all', 'manual_selection', 'single_page']),
    groupId: z.string().trim().min(1).max(160).optional(),
    pageIds: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
    recentDays: z.number().int().min(1).max(3650).optional(),
    dateFrom: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    dateTo: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    timeZone: z.string().trim().min(1).max(64).optional(),
    minLikes: z.number().int().min(0).max(100_000_000).optional(),
    historyBackfillMode: z.boolean().optional(),
    maxCount: z.number().int().min(1).max(2000).optional(),
    translateWithAiOnly: z.boolean().optional(),
    enrichOcr: z.boolean().optional(),
    enrichAudio: z.boolean().optional(),
    audioTranslationEngine: z.enum(['ai-studio', 'notebooklm', 'google']).optional(),
    aiStudioModelId: z.string().trim().min(1).max(160).optional(),
    aiStudioThinkingLevel: z.enum(['Minimal', 'Low', 'Medium', 'High']).optional(),
    skipVideoCoverOcrWhenAudioEnabled: z.boolean().optional(),
    autoTriggerBackfill: z.boolean().optional(),
    backfillFieldGroup: z.enum(['audio', 'zh', 'both', 'ocr', 'all']).optional(),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).optional(),
    autoCreateUnlinked: z.boolean().optional(),
  })
  .strict();

const QuickImportConfirmBodySchema = z
  .object({
    jobId: z.string().trim().min(1).max(160),
    confirmSandboxTarget: z.boolean().default(false),
    optionsFingerprint: z.string().trim().min(1).max(200).optional(),
    expectedPageIds: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  })
  .strict();

const QuickImportJobActionBodySchema = z
  .object({
    jobId: z.string().trim().min(1).max(160),
  })
  .strict();

const QuickImportStopBodySchema = z
  .object({
    jobId: z.string().trim().min(1).max(160),
    onlyIfUnconfirmed: z.boolean().optional(),
  })
  .strict();

const QuickImportResumeBodySchema = z
  .object({
    jobId: z.string().trim().min(1).max(160),
    confirmResume: z.boolean().default(false),
  })
  .strict();

const QuickImportDismissBodySchema = z
  .object({
    directoryId: z.string().trim().min(1).max(160),
  })
  .strict();

function mapRouteError(err: unknown): {
  readonly status: number;
  readonly body: Record<string, unknown>;
} {
  if (err instanceof SandboxWriteDeniedError) {
    return { status: 403, body: { code: err.code, error: err.message } };
  }
  if (err instanceof QuickImportPlanSupersededError) {
    return {
      status: 409,
      body: {
        code: err.details.code,
        error: err.message,
        supersededPageIds: err.details.supersededPageIds,
        supersededPageNames: err.details.supersededPageNames,
        remainingPageIds: err.details.remainingPageIds,
        remainingPageNames: err.details.remainingPageNames,
        allCovered: err.details.allCovered,
      },
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  const colonIdx = msg.indexOf(':');
  const code = colonIdx > 0 ? msg.slice(0, colonIdx).trim() : 'QUICK_IMPORT_ERROR';
  const status =
    code.includes('SANDBOX') || code.includes('FORBIDDEN') || code.includes('ACCOUNT')
      ? 403
      : code.includes('NOT_FOUND')
        ? 404
        : code.includes('CONFLICT') ||
            code.includes('CLAIMED') ||
            code.includes('STOPPED') ||
            code.includes('CHANGED') ||
            code.includes('MISMATCH') ||
            code.includes('DUPLICATE') ||
            code.includes('EXPIRED') ||
            code.includes('ACTIVE_EXECUTOR') ||
            code.includes('NOT_ALLOWED') ||
            code.includes('NOT_CONFIRMED') ||
            code.includes('ALREADY_CONFIRMED') ||
            code.includes('SUPERSEDED') ||
            code.includes('NOTHING_TO_RESUME')
          ? 409
          : 400;
  return { status, body: { code, error: msg } };
}

export function registerLibraryGroupImportRoutes(deps: {
  readonly host: PluginHostSdk;
  readonly libraryStore: PostLibraryStore;
  readonly groupsStore: PostLibraryGroupsStore;
  readonly groupImportStore: PostLibraryGroupImportStore;
  readonly groupImportService: PostLibraryGroupImportService;
  readonly requireAuthorizedScope: () => Promise<
    | { readonly ok: true; readonly accountScope: string }
    | { readonly ok: false; readonly response: { readonly status: number; readonly body: unknown } }
  >;
  readonly nowProvider?: () => number;
  readonly timeZoneProvider?: () => string | undefined;
}): void {
  const {
    host,
    libraryStore,
    groupsStore,
    groupImportStore,
    groupImportService,
    requireAuthorizedScope,
  } = deps;
  const now = () => (deps.nowProvider ? deps.nowProvider() : Date.now());
  const timeZone = () => (deps.timeZoneProvider ? deps.timeZoneProvider() : undefined);

  host.http.registerRoute('GET', '/library/groups', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() ?? '';
    if (!directoryId) {
      return { status: 400, body: { code: 'MISSING_DIRECTORY_ID', error: '缺少 directoryId' } };
    }
    const recentDaysRaw = Number.parseInt(
      req.query.recentDays ?? String(DEFAULT_QUICK_IMPORT_RECENT_DAYS),
      10,
    );
    const maxCountRaw = Number.parseInt(
      req.query.maxCount ?? String(DEFAULT_QUICK_IMPORT_MAX_COUNT),
      10,
    );
    const nowMs = now();
    const tz = timeZone();
    const pendingTodoByPageId = buildPendingTodosByPageHelper({
      libraryStore,
      groupsStore,
      groupImportStore,
      accountScope: guard.accountScope,
      directoryId,
      nowMs,
    });
    const hasExplicitRecentDays = req.query.recentDays !== undefined && req.query.recentDays !== '';
    const hasExplicitMaxCount = req.query.maxCount !== undefined && req.query.maxCount !== '';
    const groups = groupsStore.listGroups({
      libraryStore,
      accountScope: guard.accountScope,
      directoryId,
      nowMs,
      ...(tz ? { timeZone: tz } : {}),
      pendingTodoByPageId,
      ...(hasExplicitRecentDays && Number.isFinite(recentDaysRaw)
        ? { overrideRecentDays: recentDaysRaw }
        : {}),
      ...(hasExplicitMaxCount && Number.isFinite(maxCountRaw)
        ? { overrideMaxCount: maxCountRaw }
        : {}),
    });
    const checkByPageId = groupsStore.evaluateDirectoryPageChecks({
      libraryStore,
      accountScope: guard.accountScope,
      directoryId,
      requestedRecentDays: Number.isFinite(recentDaysRaw)
        ? recentDaysRaw
        : DEFAULT_QUICK_IMPORT_RECENT_DAYS,
      requestedMaxCount: Number.isFinite(maxCountRaw)
        ? maxCountRaw
        : DEFAULT_QUICK_IMPORT_MAX_COUNT,
      nowMs,
      ...(tz ? { timeZone: tz } : {}),
      pendingTodoByPageId,
    });
    return { ok: true, groups, checkByPageId };
  });

  host.http.registerRoute('POST', '/library/groups', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = CreateGroupBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_GROUP_REQUEST',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const tz = timeZone();
      const nowMs = now();
      const pendingTodoByPageId = buildPendingTodosByPageHelper({
        libraryStore,
        groupsStore,
        groupImportStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        nowMs,
      });
      const group = groupsStore.createGroup({
        libraryStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        name: parsed.data.name,
        pageIds: parsed.data.pageIds,
        ...(parsed.data.recentDays !== undefined ? { recentDays: parsed.data.recentDays } : {}),
        ...(parsed.data.maxCount !== undefined ? { maxCount: parsed.data.maxCount } : {}),
        nowMs: now(),
        ...(tz ? { timeZone: tz } : {}),
        pendingTodoByPageId,
      });
      host.events.emit('post-exporter-library-updated');
      return { ok: true, group };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/groups/update', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = UpdateGroupBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_GROUP_UPDATE_REQUEST',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const tz = timeZone();
      const nowMs = now();
      const pendingTodoByPageId = buildPendingTodosByPageHelper({
        libraryStore,
        groupsStore,
        groupImportStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        nowMs,
      });
      const group = groupsStore.updateGroup({
        libraryStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        groupId: parsed.data.groupId,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.pageIds !== undefined ? { pageIds: parsed.data.pageIds } : {}),
        ...(parsed.data.recentDays !== undefined ? { recentDays: parsed.data.recentDays } : {}),
        ...(parsed.data.maxCount !== undefined ? { maxCount: parsed.data.maxCount } : {}),
        nowMs: now(),
        ...(tz ? { timeZone: tz } : {}),
        pendingTodoByPageId,
      });
      host.events.emit('post-exporter-library-updated');
      return { ok: true, group };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/groups/rebind-member', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = RebindGroupMemberBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_REBIND_REQUEST', error: '参数无效' } };
    }
    try {
      const tz = timeZone();
      const nowMs = now();
      const pendingTodoByPageId = buildPendingTodosByPageHelper({
        libraryStore,
        groupsStore,
        groupImportStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        nowMs,
      });
      const group = groupsStore.rebindGroupMember({
        libraryStore,
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        groupId: parsed.data.groupId,
        pageId: parsed.data.pageId,
        nowMs: now(),
        ...(tz ? { timeZone: tz } : {}),
        pendingTodoByPageId,
      });
      host.events.emit('post-exporter-library-updated');
      return { ok: true, group };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/groups/delete', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = DeleteGroupBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_DELETE_GROUP_REQUEST', error: '参数无效' } };
    }
    const deleted = groupsStore.deleteGroup(
      guard.accountScope,
      parsed.data.directoryId,
      parsed.data.groupId,
    );
    host.events.emit('post-exporter-library-updated');
    return { ok: true, deleted };
  });

  host.http.registerRoute('GET', '/library/quick-import/jobs', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const directoryId = req.query.directoryId?.trim() || undefined;
    const includeDismissed =
      req.query.includeDismissed === '1' || req.query.includeDismissed === 'true';
    const limitRaw = Number.parseInt(req.query.limit ?? '30', 10);
    const jobs = groupImportStore.listJobs(guard.accountScope, directoryId, {
      includeDismissed,
      limit: Number.isFinite(limitRaw) ? limitRaw : 30,
    });
    return { ok: true, jobs, serverNowMs: now() };
  });

  host.http.registerRoute('GET', '/library/quick-import/job', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const jobId = req.query.jobId?.trim() ?? '';
    if (!jobId) {
      return { status: 400, body: { code: 'MISSING_JOB_ID', error: '缺少 jobId' } };
    }
    const job = groupImportStore.getJob(guard.accountScope, jobId);
    if (!job) {
      return { status: 404, body: { code: 'GROUP_JOB_NOT_FOUND', error: '未找到指定导新任务' } };
    }
    return { ok: true, job, serverNowMs: now() };
  });

  host.http.registerRoute('POST', '/library/quick-import/preview', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportPreviewBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_QUICK_IMPORT_PREVIEW',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    if (
      (parsed.data.dateFrom && !parsed.data.dateTo) ||
      (!parsed.data.dateFrom && parsed.data.dateTo) ||
      (parsed.data.dateFrom && parsed.data.dateTo && parsed.data.dateFrom > parsed.data.dateTo)
    ) {
      return {
        status: 400,
        body: {
          code: 'INVALID_DATE_RANGE',
          error: '固定日期窗必须同时提供有效的起始日期与截止日期，且起始日期不能晚于截止日期',
        },
      };
    }
    try {
      const job = await groupImportService.previewGroupImport({
        accountScope: guard.accountScope,
        directoryId: parsed.data.directoryId,
        mode: parsed.data.mode,
        ...(parsed.data.groupId ? { groupId: parsed.data.groupId } : {}),
        ...(parsed.data.pageIds ? { pageIds: parsed.data.pageIds } : {}),
        ...(parsed.data.recentDays !== undefined ? { recentDays: parsed.data.recentDays } : {}),
        ...(parsed.data.dateFrom ? { dateFrom: parsed.data.dateFrom } : {}),
        ...(parsed.data.dateTo ? { dateTo: parsed.data.dateTo } : {}),
        ...(parsed.data.timeZone ? { timeZone: parsed.data.timeZone } : {}),
        ...(parsed.data.minLikes !== undefined ? { minLikes: parsed.data.minLikes } : {}),
        ...(parsed.data.historyBackfillMode !== undefined
          ? { historyBackfillMode: parsed.data.historyBackfillMode }
          : {}),
        ...(parsed.data.maxCount !== undefined ? { maxCount: parsed.data.maxCount } : {}),
        ...(parsed.data.translateWithAiOnly !== undefined
          ? { translateWithAiOnly: parsed.data.translateWithAiOnly }
          : {}),
        ...(parsed.data.enrichOcr !== undefined ? { enrichOcr: parsed.data.enrichOcr } : {}),
        ...(parsed.data.enrichAudio !== undefined ? { enrichAudio: parsed.data.enrichAudio } : {}),
        ...(parsed.data.audioTranslationEngine !== undefined
          ? { audioTranslationEngine: parsed.data.audioTranslationEngine }
          : {}),
        ...(parsed.data.aiStudioModelId !== undefined
          ? { aiStudioModelId: parsed.data.aiStudioModelId }
          : {}),
        ...(parsed.data.aiStudioThinkingLevel !== undefined
          ? { aiStudioThinkingLevel: parsed.data.aiStudioThinkingLevel }
          : {}),
        ...(parsed.data.skipVideoCoverOcrWhenAudioEnabled !== undefined
          ? { skipVideoCoverOcrWhenAudioEnabled: parsed.data.skipVideoCoverOcrWhenAudioEnabled }
          : {}),
        ...(parsed.data.autoTriggerBackfill !== undefined
          ? { autoTriggerBackfill: parsed.data.autoTriggerBackfill }
          : {}),
        ...(parsed.data.backfillFieldGroup !== undefined
          ? { backfillFieldGroup: parsed.data.backfillFieldGroup }
          : {}),
        ...(parsed.data.minLikesForAudio !== undefined
          ? { minLikesForAudio: parsed.data.minLikesForAudio }
          : {}),
        ...(parsed.data.autoCreateUnlinked !== undefined
          ? { autoCreateUnlinked: parsed.data.autoCreateUnlinked }
          : {}),
      });
      return { ok: true, job, serverNowMs: now() };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/confirm', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportConfirmBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          code: 'INVALID_QUICK_IMPORT_CONFIRM',
          error: parsed.error.issues.map((i) => i.message).join('; '),
        },
      };
    }
    try {
      const job = await groupImportService.confirmGroupImport({
        accountScope: guard.accountScope,
        jobId: parsed.data.jobId,
        confirmSandboxTarget: parsed.data.confirmSandboxTarget,
        ...(parsed.data.optionsFingerprint
          ? { optionsFingerprint: parsed.data.optionsFingerprint }
          : {}),
        ...(parsed.data.expectedPageIds ? { expectedPageIds: parsed.data.expectedPageIds } : {}),
      });
      return { ok: true, job, serverNowMs: now() };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/pause', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportJobActionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { code: 'INVALID_QUICK_IMPORT_ACTION', error: '缺少有效 jobId' },
      };
    }
    try {
      const job = groupImportService.pauseGroupJob(guard.accountScope, parsed.data.jobId);
      return { ok: true, job };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/stop', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportStopBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { code: 'INVALID_QUICK_IMPORT_ACTION', error: '缺少有效 jobId' },
      };
    }
    try {
      const job = groupImportService.stopGroupJob(
        guard.accountScope,
        parsed.data.jobId,
        parsed.data.onlyIfUnconfirmed ? { onlyIfUnconfirmed: true } : undefined,
      );
      return { ok: true, job, serverNowMs: now() };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/reconcile', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportJobActionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        body: { code: 'INVALID_QUICK_IMPORT_ACTION', error: '缺少有效 jobId' },
      };
    }
    try {
      const job = await groupImportService.reconcileGroupJob(guard.accountScope, parsed.data.jobId);
      return { ok: true, job };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/resume', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportResumeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_QUICK_IMPORT_RESUME', error: '参数无效' } };
    }
    try {
      const job = await groupImportService.resumeGroupJob({
        accountScope: guard.accountScope,
        jobId: parsed.data.jobId,
        confirmResume: parsed.data.confirmResume,
      });
      return { ok: true, job };
    } catch (err) {
      return mapRouteError(err);
    }
  });

  host.http.registerRoute('POST', '/library/quick-import/dismiss', async (req) => {
    const guard = await requireAuthorizedScope();
    if (!guard.ok) return guard.response;
    const parsed = QuickImportDismissBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, body: { code: 'INVALID_QUICK_IMPORT_DISMISS', error: '参数无效' } };
    }
    const dismissed = groupImportStore.dismissCompletedSummaries(
      guard.accountScope,
      parsed.data.directoryId,
      now(),
    );
    host.events.emit('post-exporter-write-updated');
    return { ok: true, dismissed };
  });
}
