import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  createEmptyQuickImportMetrics,
  type QuickImportConfirmedResultRecord,
  type QuickImportJobMemberRecord,
  type QuickImportJobMode,
  type QuickImportJobRecord,
  type QuickImportJobStatus,
  type QuickImportJobSummary,
  type QuickImportMemberConflictItem,
  type QuickImportMemberMetrics,
  type QuickImportMemberStatus,
  type QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import { PostLibrarySubsheetProvisionStore } from './library-subsheet-provision-store.js';
import type { PagePendingTodoInfo } from './library-groups-store.js';
import {
  findOrphanExecutionChildBatch,
  isUnconfirmedPreviewMemberSuperseded,
  settleChildBatchIntoGroupMemberHelper,
} from './library-group-import-helpers.js';
import { asInt, asNullableInt, asNullableStr, asPlatform, asStr } from './library-store-schema.js';
import type { WriteBatchRecord } from './library-write-schema.js';
import type { PostLibraryWriteStore } from './library-write-store.js';

export const LIBRARY_GROUP_IMPORT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_quick_import_jobs (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  directory_name TEXT NOT NULL DEFAULT '',
  master_spreadsheet_id TEXT NOT NULL DEFAULT '',
  master_sheet_gid INTEGER NOT NULL DEFAULT 0,
  group_id TEXT,
  group_name_snapshot TEXT,
  mode TEXT NOT NULL DEFAULT 'manual_selection',
  status TEXT NOT NULL DEFAULT 'previewing',
  recent_days INTEGER NOT NULL DEFAULT 7,
  max_count INTEGER NOT NULL DEFAULT 30,
  translate_with_ai_only INTEGER NOT NULL DEFAULT 0,
  auto_create_unlinked INTEGER NOT NULL DEFAULT 1,
  options_fingerprint TEXT NOT NULL DEFAULT '',
  confirmed_at_ms INTEGER,
  pause_requested INTEGER NOT NULL DEFAULT 0,
  stop_requested_at_ms INTEGER,
  active_member_id TEXT,
  waiting_reason TEXT,
  last_error TEXT,
  summary_dismissed INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_library_qi_jobs_scope
  ON library_quick_import_jobs(account_scope, directory_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_quick_import_job_members (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'facebook',
  sort_order INTEGER NOT NULL DEFAULT 0,
  sub_spreadsheet_id TEXT NOT NULL DEFAULT '',
  sub_sheet_gid INTEGER,
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  binding_generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'previewing',
  block_code TEXT,
  block_reason TEXT,
  preview_batch_id TEXT,
  preview_expires_at_ms INTEGER,
  candidate_fetched_at_ms INTEGER,
  candidate_fetched_local_ymd TEXT,
  options_fingerprint TEXT,
  execution_batch_id TEXT,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  planned_append_count INTEGER NOT NULL DEFAULT 0,
  confirmed_append_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  planned_master_action TEXT,
  master_status TEXT,
  subsheet_status TEXT,
  waiting_reason TEXT,
  last_error TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (job_id) REFERENCES library_quick_import_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_library_qi_members_job
  ON library_quick_import_job_members(job_id, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_library_qi_members_page
  ON library_quick_import_job_members(page_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_quick_import_results (
  job_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  sub_binding_signature TEXT NOT NULL,
  post_id TEXT NOT NULL,
  source_record_id TEXT,
  execution_batch_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  confirmed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (job_id, page_id, sub_binding_signature, post_id),
  FOREIGN KEY (job_id) REFERENCES library_quick_import_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_library_qi_results_lookup
  ON library_quick_import_results(job_id, account_scope, directory_id, page_id, sub_binding_signature, post_id);
`;

function parsePreviewConflictsJson(raw: unknown): QuickImportMemberConflictItem[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: QuickImportMemberConflictItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      items.push({
        kind: asStr(rec.kind),
        postId: asStr(rec.postId),
        postUrl: asStr(rec.postUrl),
        sheetRowNumber: asNullableInt(rec.sheetRowNumber),
        message: asStr(rec.message),
      });
    }
    return items;
  } catch {
    return [];
  }
}

function parseMetricsJson(raw: unknown): QuickImportMemberMetrics {
  const base = createEmptyQuickImportMetrics();
  if (typeof raw !== 'string' || !raw.trim()) return base;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      previewReadRequests: asInt(parsed.previewReadRequests, 0),
      confirmReadRequests: asInt(parsed.confirmReadRequests, 0),
      confirmWriteRequests: asInt(parsed.confirmWriteRequests, 0),
      reconcileReadRequests: asInt(parsed.reconcileReadRequests, 0),
      quotaWaitCount: asInt(parsed.quotaWaitCount, 0),
      quotaWaitMs: asInt(parsed.quotaWaitMs, 0),
      candidateFetchCalls: asInt(parsed.candidateFetchCalls, 0),
      enrichCalls: asInt(parsed.enrichCalls, 0),
    };
  } catch {
    return base;
  }
}

function parseJobMode(raw: unknown): QuickImportJobMode {
  const s = asStr(raw);
  if (
    s === 'group_unchecked' ||
    s === 'group_all' ||
    s === 'manual_selection' ||
    s === 'single_page'
  ) {
    return s;
  }
  return 'manual_selection';
}

function parseJobStatus(raw: unknown): QuickImportJobStatus {
  const s = asStr(raw);
  if (
    s === 'previewing' ||
    s === 'previewed' ||
    s === 'running' ||
    s === 'paused' ||
    s === 'completed' ||
    s === 'partial' ||
    s === 'pending_review' ||
    s === 'stopped' ||
    s === 'failed'
  ) {
    return s;
  }
  return 'failed';
}

function parseMemberStatus(raw: unknown): QuickImportMemberStatus {
  const s = asStr(raw);
  if (
    s === 'blocked' ||
    s === 'previewing' ||
    s === 'previewed' ||
    s === 'queued' ||
    s === 'running' ||
    s === 'paused' ||
    s === 'completed' ||
    s === 'partial' ||
    s === 'pending_review' ||
    s === 'master_pending' ||
    s === 'expired' ||
    s === 'conflict' ||
    s === 'stopped' ||
    s === 'failed'
  ) {
    return s;
  }
  return 'failed';
}

export function mapBatchStatusToMemberStatus(batch: WriteBatchRecord): QuickImportMemberStatus {
  if (batch.status === 'completed') return 'completed';
  if (batch.status === 'running') return 'running';
  if (batch.status === 'paused') return 'paused';
  if (batch.status === 'stopped') return 'stopped';
  if (batch.status === 'pending_review') return 'pending_review';
  if (
    batch.subsheetStatus === 'confirmed' &&
    (batch.masterStatus === 'failed' ||
      batch.masterStatus === 'pending' ||
      batch.masterStatus === 'pending_review')
  ) {
    return batch.masterStatus === 'pending_review' ? 'pending_review' : 'master_pending';
  }
  if (batch.status === 'partial') {
    if (batch.telemetry.conflictCount > 0 || batch.telemetry.conflictChunks > 0) {
      return 'conflict';
    }
    return 'partial';
  }
  if (batch.telemetry.conflictCount > 0 || batch.telemetry.conflictChunks > 0) {
    return 'conflict';
  }
  return 'failed';
}

export function computeQuickImportJobSummary(
  members: readonly QuickImportJobMemberRecord[],
): QuickImportJobSummary {
  let blockedCount = 0;
  let executableCount = 0;
  let completedCount = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let conflictCount = 0;
  let expiredCount = 0;
  let truncatedCount = 0;
  let plannedAppendTotal = 0;
  let confirmedAppendTotal = 0;
  let duplicateTotal = 0;
  let earliestExpiresAtMs: number | null = null;
  let previewReadRequests = 0;
  let confirmReadRequests = 0;
  let confirmWriteRequests = 0;
  let reconcileReadRequests = 0;
  let quotaWaitCount = 0;
  let quotaWaitMs = 0;
  let candidateFetchCalls = 0;
  let enrichCalls = 0;

  for (const m of members) {
    if (m.status === 'blocked') {
      blockedCount += 1;
    } else {
      executableCount += 1;
    }
    if (m.status === 'completed') completedCount += 1;
    if (
      m.status === 'previewing' ||
      m.status === 'previewed' ||
      m.status === 'queued' ||
      m.status === 'running' ||
      m.status === 'paused' ||
      m.status === 'pending_review' ||
      m.status === 'master_pending' ||
      m.status === 'partial'
    ) {
      pendingCount += 1;
    }
    if (m.status === 'failed') failedCount += 1;
    if (m.status === 'conflict') conflictCount += 1;
    if (m.status === 'expired') expiredCount += 1;
    if (m.truncated) truncatedCount += 1;

    plannedAppendTotal += m.plannedAppendCount;
    confirmedAppendTotal += m.confirmedAppendCount;
    duplicateTotal += m.duplicateCount;
    if (m.previewExpiresAtMs !== null && m.status !== 'blocked') {
      earliestExpiresAtMs =
        earliestExpiresAtMs === null
          ? m.previewExpiresAtMs
          : Math.min(earliestExpiresAtMs, m.previewExpiresAtMs);
    }

    previewReadRequests += m.metrics.previewReadRequests;
    confirmReadRequests += m.metrics.confirmReadRequests;
    confirmWriteRequests += m.metrics.confirmWriteRequests;
    reconcileReadRequests += m.metrics.reconcileReadRequests;
    quotaWaitCount += m.metrics.quotaWaitCount;
    quotaWaitMs += m.metrics.quotaWaitMs;
    candidateFetchCalls += m.metrics.candidateFetchCalls;
    enrichCalls += m.metrics.enrichCalls;
  }

  return {
    totalMembers: members.length,
    blockedCount,
    executableCount,
    completedCount,
    pendingCount,
    failedCount,
    conflictCount,
    expiredCount,
    truncatedCount,
    plannedAppendTotal,
    confirmedAppendTotal,
    duplicateTotal,
    earliestExpiresAtMs,
    metrics: {
      previewReadRequests,
      confirmReadRequests,
      confirmWriteRequests,
      reconcileReadRequests,
      quotaWaitCount,
      quotaWaitMs,
      candidateFetchCalls,
      enrichCalls,
    },
  };
}

export class PostLibraryGroupImportStore {
  private readonly provisionStore: PostLibrarySubsheetProvisionStore;

  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(LIBRARY_GROUP_IMPORT_SCHEMA_SQL);
    this.ensureIncrementalColumns();
    this.provisionStore = new PostLibrarySubsheetProvisionStore(this.db);
  }

  getProvisionStore(): PostLibrarySubsheetProvisionStore {
    return this.provisionStore;
  }

  private ensureIncrementalColumns(): void {
    const jobCols = this.db.prepare('PRAGMA table_info(library_quick_import_jobs)').all();
    const jobColNames = new Set(jobCols.map((c) => asStr(c.name)));
    if (!jobColNames.has('translate_with_ai_only')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_jobs ADD COLUMN translate_with_ai_only INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!jobColNames.has('auto_create_unlinked')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_jobs ADD COLUMN auto_create_unlinked INTEGER NOT NULL DEFAULT 1',
      );
    }
    if (!jobColNames.has('scope_extra_json')) {
      this.db.exec('ALTER TABLE library_quick_import_jobs ADD COLUMN scope_extra_json TEXT');
    }
    const cols = this.db.prepare('PRAGMA table_info(library_quick_import_job_members)').all();
    const names = new Set(cols.map((c) => asStr(c.name)));
    if (!names.has('candidate_fetched_at_ms')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_job_members ADD COLUMN candidate_fetched_at_ms INTEGER',
      );
    }
    if (!names.has('candidate_fetched_local_ymd')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_job_members ADD COLUMN candidate_fetched_local_ymd TEXT',
      );
    }
    if (!names.has('preview_conflicts_json')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_job_members ADD COLUMN preview_conflicts_json TEXT',
      );
    }
    if (!names.has('subsheet_plan_kind')) {
      this.db.exec(
        "ALTER TABLE library_quick_import_job_members ADD COLUMN subsheet_plan_kind TEXT DEFAULT 'reuse_existing'",
      );
    }
    if (!names.has('planned_subsheet_title')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_job_members ADD COLUMN planned_subsheet_title TEXT',
      );
    }
    if (!names.has('planned_master_bind_cell')) {
      this.db.exec(
        'ALTER TABLE library_quick_import_job_members ADD COLUMN planned_master_bind_cell TEXT',
      );
    }
  }

  getDb(): PluginSqliteDatabase {
    return this.db;
  }

  private mapMemberRow(row: Record<string, unknown>): QuickImportJobMemberRecord {
    const rawPlanKind = asStr(row.subsheet_plan_kind);
    const subsheetPlanKind: QuickImportSubsheetPlanKind | undefined =
      rawPlanKind === 'reuse_existing' ||
      rawPlanKind === 'create_new' ||
      rawPlanKind === 'same_name_disambiguated' ||
      rawPlanKind === 'zero_new_no_create' ||
      rawPlanKind === 'blocked'
        ? rawPlanKind
        : undefined;
    return {
      id: asStr(row.id),
      jobId: asStr(row.job_id),
      pageId: asStr(row.page_id),
      pageName: asStr(row.page_name),
      platform: asPlatform(row.platform),
      sortOrder: asInt(row.sort_order, 0),
      subSpreadsheetId: asStr(row.sub_spreadsheet_id),
      subSheetGid: asNullableInt(row.sub_sheet_gid),
      subBindingSignature: asStr(row.sub_binding_signature),
      bindingGeneration: asInt(row.binding_generation, 0),
      status: parseMemberStatus(row.status),
      ...(subsheetPlanKind ? { subsheetPlanKind } : {}),
      plannedSubSheetTitle: asNullableStr(row.planned_subsheet_title),
      plannedMasterBindCell: asNullableStr(row.planned_master_bind_cell),
      blockCode: asNullableStr(row.block_code),
      blockReason: asNullableStr(row.block_reason),
      previewBatchId: asNullableStr(row.preview_batch_id),
      previewExpiresAtMs: asNullableInt(row.preview_expires_at_ms),
      candidateFetchedAtMs: asNullableInt(row.candidate_fetched_at_ms),
      candidateFetchedLocalYmd: asNullableStr(row.candidate_fetched_local_ymd),
      optionsFingerprint: asNullableStr(row.options_fingerprint),
      executionBatchId: asNullableStr(row.execution_batch_id),
      candidateCount: asInt(row.candidate_count, 0),
      duplicateCount: asInt(row.duplicate_count, 0),
      plannedAppendCount: asInt(row.planned_append_count, 0),
      confirmedAppendCount: asInt(row.confirmed_append_count, 0),
      skippedCount: asInt(row.skipped_count, 0),
      conflictCount: asInt(row.conflict_count, 0),
      previewConflicts: parsePreviewConflictsJson(row.preview_conflicts_json),
      truncated: asInt(row.truncated, 0) === 1,
      plannedMasterAction: asNullableStr(row.planned_master_action),
      masterStatus: asNullableStr(row.master_status),
      subsheetStatus: asNullableStr(row.subsheet_status),
      waitingReason: asNullableStr(row.waiting_reason),
      lastError: asNullableStr(row.last_error),
      metrics: parseMetricsJson(row.metrics_json),
      updatedAtMs: asInt(row.updated_at_ms, 0),
    };
  }

  private mapJobRow(
    row: Record<string, unknown>,
    members: readonly QuickImportJobMemberRecord[],
  ): QuickImportJobRecord {
    let extra: {
      dateFrom?: string | null;
      dateTo?: string | null;
      timeZone?: string | null;
      minLikes?: number;
      historyBackfillMode?: boolean;
      enrichOcr?: boolean;
      enrichAudio?: boolean;
      audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
      aiStudioModelId?: string;
      aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
      skipVideoCoverOcrWhenAudioEnabled?: boolean;
      autoTriggerBackfill?: boolean;
      backfillFieldGroup?: 'audio' | 'zh' | 'both' | 'ocr' | 'all';
      minLikesForAudio?: number;
    } = {};
    if (typeof row.scope_extra_json === 'string' && row.scope_extra_json.trim()) {
      try {
        extra = JSON.parse(row.scope_extra_json) as typeof extra;
      } catch {
        extra = {};
      }
    }
    return {
      id: asStr(row.id),
      accountScope: asStr(row.account_scope),
      directoryId: asStr(row.directory_id),
      directoryName: asStr(row.directory_name),
      masterSpreadsheetId: asStr(row.master_spreadsheet_id),
      masterSheetGid: asInt(row.master_sheet_gid, 0),
      groupId: asNullableStr(row.group_id),
      groupNameSnapshot: asNullableStr(row.group_name_snapshot),
      mode: parseJobMode(row.mode),
      status: parseJobStatus(row.status),
      recentDays: asInt(row.recent_days, 7),
      maxCount: asInt(row.max_count, 30),
      ...(extra.dateFrom ? { dateFrom: extra.dateFrom } : {}),
      ...(extra.dateTo ? { dateTo: extra.dateTo } : {}),
      ...(extra.timeZone ? { timeZone: extra.timeZone } : {}),
      ...(typeof extra.minLikes === 'number' ? { minLikes: extra.minLikes } : {}),
      ...(extra.historyBackfillMode ? { historyBackfillMode: true } : {}),
      translateWithAiOnly: asInt(row.translate_with_ai_only, 0) === 1,
      ...(extra.enrichOcr ? { enrichOcr: true } : {}),
      ...(extra.enrichAudio ? { enrichAudio: true } : {}),
      ...(extra.audioTranslationEngine
        ? { audioTranslationEngine: extra.audioTranslationEngine }
        : {}),
      ...(extra.aiStudioModelId ? { aiStudioModelId: extra.aiStudioModelId } : {}),
      ...(extra.aiStudioThinkingLevel
        ? { aiStudioThinkingLevel: extra.aiStudioThinkingLevel }
        : {}),
      ...(extra.skipVideoCoverOcrWhenAudioEnabled !== undefined
        ? { skipVideoCoverOcrWhenAudioEnabled: extra.skipVideoCoverOcrWhenAudioEnabled }
        : {}),
      ...(extra.autoTriggerBackfill ? { autoTriggerBackfill: true } : {}),
      ...(extra.backfillFieldGroup ? { backfillFieldGroup: extra.backfillFieldGroup } : {}),
      ...(typeof extra.minLikesForAudio === 'number' && extra.minLikesForAudio > 0
        ? { minLikesForAudio: extra.minLikesForAudio }
        : {}),
      autoCreateUnlinked: asInt(row.auto_create_unlinked, 1) === 1,
      optionsFingerprint: asStr(row.options_fingerprint),
      confirmedAtMs: asNullableInt(row.confirmed_at_ms),
      pauseRequested: asInt(row.pause_requested, 0) === 1,
      stopRequestedAtMs: asNullableInt(row.stop_requested_at_ms),
      activeMemberId: asNullableStr(row.active_member_id),
      waitingReason: asNullableStr(row.waiting_reason),
      lastError: asNullableStr(row.last_error),
      summaryDismissed: asInt(row.summary_dismissed, 0) === 1,
      summary: computeQuickImportJobSummary(members),
      members,
      createdAtMs: asInt(row.created_at_ms, 0),
      updatedAtMs: asInt(row.updated_at_ms, 0),
      finishedAtMs: asNullableInt(row.finished_at_ms),
    };
  }

  createJob(input: {
    readonly id?: string;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly directoryName: string;
    readonly masterSpreadsheetId: string;
    readonly masterSheetGid: number;
    readonly groupId?: string | null;
    readonly groupNameSnapshot?: string | null;
    readonly mode: QuickImportJobMode;
    readonly status: QuickImportJobStatus;
    readonly recentDays: number;
    readonly maxCount: number;
    readonly dateFrom?: string | null;
    readonly dateTo?: string | null;
    readonly timeZone?: string | null;
    readonly minLikes?: number;
    readonly historyBackfillMode?: boolean;
    readonly translateWithAiOnly?: boolean;
    readonly enrichOcr?: boolean;
    readonly enrichAudio?: boolean;
    readonly audioTranslationEngine?: 'ai-studio' | 'notebooklm' | 'google';
    readonly aiStudioModelId?: string;
    readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
    readonly skipVideoCoverOcrWhenAudioEnabled?: boolean;
    readonly autoTriggerBackfill?: boolean;
    readonly backfillFieldGroup?: 'audio' | 'zh' | 'both' | 'ocr' | 'all';
    readonly minLikesForAudio?: number;
    readonly autoCreateUnlinked?: boolean;
    readonly optionsFingerprint: string;
    readonly waitingReason?: string | null;
    readonly nowMs?: number;
    readonly members: ReadonlyArray<{
      readonly pageId: string;
      readonly pageName: string;
      readonly platform: QuickImportJobMemberRecord['platform'];
      readonly sortOrder: number;
      readonly subSpreadsheetId: string;
      readonly subSheetGid: number | null;
      readonly subBindingSignature: string;
      readonly bindingGeneration: number;
      readonly status: QuickImportMemberStatus;
      readonly subsheetPlanKind?: QuickImportSubsheetPlanKind;
      readonly plannedSubSheetTitle?: string | null;
      readonly plannedMasterBindCell?: string | null;
      readonly blockCode?: string | null;
      readonly blockReason?: string | null;
    }>;
  }): QuickImportJobRecord {
    const now = input.nowMs ?? Date.now();
    const jobId = input.id ?? `qimp_${now.toString(36)}_${randomUUID().slice(0, 8)}`;

    this.db.exec('SAVEPOINT sp_create_qi_job');
    try {
      const scopeExtraPayload: Record<string, unknown> = {};
      if (input.dateFrom) scopeExtraPayload.dateFrom = input.dateFrom;
      if (input.dateTo) scopeExtraPayload.dateTo = input.dateTo;
      if (input.timeZone) scopeExtraPayload.timeZone = input.timeZone;
      if (typeof input.minLikes === 'number' && input.minLikes > 0) {
        scopeExtraPayload.minLikes = input.minLikes;
      }
      if (input.historyBackfillMode) scopeExtraPayload.historyBackfillMode = true;
      if (input.enrichOcr) scopeExtraPayload.enrichOcr = true;
      if (input.enrichAudio) scopeExtraPayload.enrichAudio = true;
      if (input.audioTranslationEngine) {
        scopeExtraPayload.audioTranslationEngine = input.audioTranslationEngine;
      }
      if (input.aiStudioModelId?.trim()) {
        scopeExtraPayload.aiStudioModelId = input.aiStudioModelId.trim();
      }
      if (input.aiStudioThinkingLevel) {
        scopeExtraPayload.aiStudioThinkingLevel = input.aiStudioThinkingLevel;
      }
      if (input.skipVideoCoverOcrWhenAudioEnabled !== undefined) {
        scopeExtraPayload.skipVideoCoverOcrWhenAudioEnabled =
          input.skipVideoCoverOcrWhenAudioEnabled;
      }
      if (input.autoTriggerBackfill) {
        scopeExtraPayload.autoTriggerBackfill = true;
      }
      if (input.backfillFieldGroup) {
        scopeExtraPayload.backfillFieldGroup = input.backfillFieldGroup;
      }
      if (typeof input.minLikesForAudio === 'number' && input.minLikesForAudio > 0) {
        scopeExtraPayload.minLikesForAudio = Math.trunc(input.minLikesForAudio);
      }
      const scopeExtraJson =
        Object.keys(scopeExtraPayload).length > 0 ? JSON.stringify(scopeExtraPayload) : null;

      this.db
        .prepare(
          `INSERT INTO library_quick_import_jobs (
             id, account_scope, directory_id, directory_name,
             master_spreadsheet_id, master_sheet_gid,
             group_id, group_name_snapshot, mode, status,
             recent_days, max_count, translate_with_ai_only, auto_create_unlinked, scope_extra_json, options_fingerprint,
             confirmed_at_ms, pause_requested, stop_requested_at_ms,
             active_member_id, waiting_reason, last_error, summary_dismissed,
             created_at_ms, updated_at_ms, finished_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?, NULL, 0, ?, ?, NULL)`,
        )
        .run(
          jobId,
          input.accountScope,
          input.directoryId,
          input.directoryName,
          input.masterSpreadsheetId,
          input.masterSheetGid,
          input.groupId ?? null,
          input.groupNameSnapshot ?? null,
          input.mode,
          input.status,
          input.recentDays,
          input.maxCount,
          input.translateWithAiOnly ? 1 : 0,
          input.autoCreateUnlinked === false ? 0 : 1,
          scopeExtraJson,
          input.optionsFingerprint,
          input.waitingReason ?? null,
          now,
          now,
        );

      const stmt = this.db.prepare(
        `INSERT INTO library_quick_import_job_members (
           id, job_id, page_id, page_name, platform, sort_order,
           sub_spreadsheet_id, sub_sheet_gid, sub_binding_signature, binding_generation,
           status, subsheet_plan_kind, planned_subsheet_title, planned_master_bind_cell,
           block_code, block_reason,
           preview_batch_id, preview_expires_at_ms, options_fingerprint, execution_batch_id,
           candidate_count, duplicate_count, planned_append_count, confirmed_append_count,
           skipped_count, conflict_count, truncated,
           planned_master_action, master_status, subsheet_status,
           waiting_reason, last_error, metrics_json, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      );
      const emptyMetricsJson = JSON.stringify(createEmptyQuickImportMetrics());
      for (const m of input.members) {
        const memberId = `qmem_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
        stmt.run(
          memberId,
          jobId,
          m.pageId,
          m.pageName,
          m.platform,
          m.sortOrder,
          m.subSpreadsheetId,
          m.subSheetGid,
          m.subBindingSignature,
          m.bindingGeneration,
          m.status,
          m.subsheetPlanKind ?? (m.status === 'blocked' ? 'blocked' : 'reuse_existing'),
          m.plannedSubSheetTitle ?? null,
          m.plannedMasterBindCell ?? null,
          m.blockCode ?? null,
          m.blockReason ?? null,
          emptyMetricsJson,
          now,
        );
      }
      this.db.exec('RELEASE SAVEPOINT sp_create_qi_job');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_create_qi_job');
        this.db.exec('RELEASE SAVEPOINT sp_create_qi_job');
      } catch {}
      throw err;
    }

    const created = this.getJob(input.accountScope, jobId);
    if (!created) throw Error('QUICK_IMPORT_JOB_INSERT_FAILED');
    return created;
  }

  getJob(accountScope: string, jobId: string): QuickImportJobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM library_quick_import_jobs WHERE account_scope = ? AND id = ?`)
      .get(accountScope, jobId);
    if (!row) return null;
    const memberRows = this.db
      .prepare(
        `SELECT * FROM library_quick_import_job_members
         WHERE job_id = ?
         ORDER BY sort_order ASC, id ASC`,
      )
      .all(jobId);
    return this.mapJobRow(
      row,
      memberRows.map((m) => this.mapMemberRow(m)),
    );
  }

  listJobs(
    accountScope: string,
    directoryId?: string,
    options?: { readonly includeDismissed?: boolean; readonly limit?: number },
  ): QuickImportJobRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 30));
    const whereParts = ['account_scope = ?'];
    const params: unknown[] = [accountScope];
    if (directoryId) {
      whereParts.push('directory_id = ?');
      params.push(directoryId);
    }
    if (!options?.includeDismissed) {
      whereParts.push(
        "(summary_dismissed = 0 OR status IN ('previewing', 'previewed', 'running', 'paused', 'pending_review', 'partial'))",
      );
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM library_quick_import_jobs
         WHERE ${whereParts.join(' AND ')}
         ORDER BY created_at_ms DESC, id DESC
         LIMIT ?`,
      )
      .all(...params, limit);
    const out: QuickImportJobRecord[] = [];
    for (const row of rows) {
      const jobId = asStr(row.id);
      const memberRows = this.db
        .prepare(
          `SELECT * FROM library_quick_import_job_members
           WHERE job_id = ?
           ORDER BY sort_order ASC, id ASC`,
        )
        .all(jobId);
      out.push(
        this.mapJobRow(
          row,
          memberRows.map((m) => this.mapMemberRow(m)),
        ),
      );
    }
    return out;
  }

  updateJob(
    accountScope: string,
    jobId: string,
    patch: {
      readonly status?: QuickImportJobStatus;
      readonly confirmedAtMs?: number | null;
      readonly pauseRequested?: boolean;
      readonly stopRequestedAtMs?: number | null;
      readonly activeMemberId?: string | null;
      readonly waitingReason?: string | null;
      readonly lastError?: string | null;
      readonly summaryDismissed?: boolean;
      readonly finishedAtMs?: number | null;
      readonly nowMs?: number;
    },
  ): QuickImportJobRecord | null {
    const existing = this.getJob(accountScope, jobId);
    if (!existing) return null;
    const now = patch.nowMs ?? Date.now();
    const nextStop = existing.stopRequestedAtMs ?? patch.stopRequestedAtMs ?? null;
    this.db
      .prepare(
        `UPDATE library_quick_import_jobs
         SET status = ?,
             confirmed_at_ms = ?,
             pause_requested = ?,
             stop_requested_at_ms = ?,
             active_member_id = ?,
             waiting_reason = ?,
             last_error = ?,
             summary_dismissed = ?,
             updated_at_ms = ?,
             finished_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.confirmedAtMs !== undefined ? patch.confirmedAtMs : existing.confirmedAtMs,
        patch.pauseRequested !== undefined
          ? patch.pauseRequested
            ? 1
            : 0
          : existing.pauseRequested
            ? 1
            : 0,
        nextStop,
        patch.activeMemberId !== undefined ? patch.activeMemberId : existing.activeMemberId,
        patch.waitingReason !== undefined ? patch.waitingReason : existing.waitingReason,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.summaryDismissed !== undefined
          ? patch.summaryDismissed
            ? 1
            : 0
          : existing.summaryDismissed
            ? 1
            : 0,
        now,
        patch.finishedAtMs !== undefined ? patch.finishedAtMs : existing.finishedAtMs,
        accountScope,
        jobId,
      );
    return this.getJob(accountScope, jobId);
  }

  updateMember(
    memberId: string,
    patch: {
      readonly status?: QuickImportMemberStatus;
      readonly subsheetPlanKind?: QuickImportSubsheetPlanKind;
      readonly plannedSubSheetTitle?: string | null;
      readonly plannedMasterBindCell?: string | null;
      readonly blockCode?: string | null;
      readonly blockReason?: string | null;
      readonly previewBatchId?: string | null;
      readonly previewExpiresAtMs?: number | null;
      readonly candidateFetchedAtMs?: number | null;
      readonly candidateFetchedLocalYmd?: string | null;
      readonly optionsFingerprint?: string | null;
      readonly executionBatchId?: string | null;
      readonly candidateCount?: number;
      readonly duplicateCount?: number;
      readonly plannedAppendCount?: number;
      readonly confirmedAppendCount?: number;
      readonly skippedCount?: number;
      readonly conflictCount?: number;
      readonly previewConflicts?: readonly QuickImportMemberConflictItem[];
      readonly truncated?: boolean;
      readonly plannedMasterAction?: string | null;
      readonly masterStatus?: string | null;
      readonly subsheetStatus?: string | null;
      readonly waitingReason?: string | null;
      readonly lastError?: string | null;
      readonly metrics?: QuickImportMemberMetrics;
      readonly nowMs?: number;
    },
  ): QuickImportJobMemberRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM library_quick_import_job_members WHERE id = ?`)
      .get(memberId);
    if (!row) return null;
    const cur = this.mapMemberRow(row);
    const now = patch.nowMs ?? Date.now();
    this.db
      .prepare(
        `UPDATE library_quick_import_job_members
         SET status = ?,
             subsheet_plan_kind = ?,
             planned_subsheet_title = ?,
             planned_master_bind_cell = ?,
             block_code = ?,
             block_reason = ?,
             preview_batch_id = ?,
             preview_expires_at_ms = ?,
             candidate_fetched_at_ms = ?,
             candidate_fetched_local_ymd = ?,
             options_fingerprint = ?,
             execution_batch_id = ?,
             candidate_count = ?,
             duplicate_count = ?,
             planned_append_count = ?,
             confirmed_append_count = ?,
             skipped_count = ?,
             conflict_count = ?,
             preview_conflicts_json = ?,
             truncated = ?,
             planned_master_action = ?,
             master_status = ?,
             subsheet_status = ?,
             waiting_reason = ?,
             last_error = ?,
             metrics_json = ?,
             updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.subsheetPlanKind ?? cur.subsheetPlanKind ?? 'reuse_existing',
        patch.plannedSubSheetTitle !== undefined
          ? patch.plannedSubSheetTitle
          : (cur.plannedSubSheetTitle ?? null),
        patch.plannedMasterBindCell !== undefined
          ? patch.plannedMasterBindCell
          : (cur.plannedMasterBindCell ?? null),
        patch.blockCode !== undefined ? patch.blockCode : cur.blockCode,
        patch.blockReason !== undefined ? patch.blockReason : cur.blockReason,
        patch.previewBatchId !== undefined ? patch.previewBatchId : cur.previewBatchId,
        patch.previewExpiresAtMs !== undefined ? patch.previewExpiresAtMs : cur.previewExpiresAtMs,
        patch.candidateFetchedAtMs !== undefined
          ? patch.candidateFetchedAtMs
          : cur.candidateFetchedAtMs,
        patch.candidateFetchedLocalYmd !== undefined
          ? patch.candidateFetchedLocalYmd
          : cur.candidateFetchedLocalYmd,
        patch.optionsFingerprint !== undefined ? patch.optionsFingerprint : cur.optionsFingerprint,
        patch.executionBatchId !== undefined ? patch.executionBatchId : cur.executionBatchId,
        patch.candidateCount ?? cur.candidateCount,
        patch.duplicateCount ?? cur.duplicateCount,
        patch.plannedAppendCount ?? cur.plannedAppendCount,
        patch.confirmedAppendCount ?? cur.confirmedAppendCount,
        patch.skippedCount ?? cur.skippedCount,
        patch.conflictCount ?? cur.conflictCount,
        JSON.stringify(patch.previewConflicts ?? cur.previewConflicts ?? []),
        patch.truncated !== undefined ? (patch.truncated ? 1 : 0) : cur.truncated ? 1 : 0,
        patch.plannedMasterAction !== undefined
          ? patch.plannedMasterAction
          : cur.plannedMasterAction,
        patch.masterStatus !== undefined ? patch.masterStatus : cur.masterStatus,
        patch.subsheetStatus !== undefined ? patch.subsheetStatus : cur.subsheetStatus,
        patch.waitingReason !== undefined ? patch.waitingReason : cur.waitingReason,
        patch.lastError !== undefined ? patch.lastError : cur.lastError,
        JSON.stringify(patch.metrics ?? cur.metrics),
        now,
        memberId,
      );
    const refreshed = this.db
      .prepare(`SELECT * FROM library_quick_import_job_members WHERE id = ?`)
      .get(memberId);
    return refreshed ? this.mapMemberRow(refreshed) : null;
  }

  /**
   * Single-executor atomic confirm claim (D07): only ONE caller can transition a `previewed`
   * unconfirmed, non-stopped job with matching optionsFingerprint into `running`.
   * Optional synchronous `beforeClaim` runs inside the same `BEGIN IMMEDIATE` transaction so
   * local SQLite coverage checks and the conditional UPDATE cannot be interleaved by another window.
   */
  tryClaimJobForConfirm(
    accountScope: string,
    jobId: string,
    expectedOptionsFingerprint: string,
    nowMs = Date.now(),
    beforeClaim?: () => void,
  ): boolean {
    if (!beforeClaim) {
      const res = this.db
        .prepare(
          `UPDATE library_quick_import_jobs
           SET status = 'running',
               confirmed_at_ms = ?,
               pause_requested = 0,
               last_error = NULL,
               updated_at_ms = ?
           WHERE account_scope = ?
             AND id = ?
             AND status = 'previewed'
             AND confirmed_at_ms IS NULL
             AND stop_requested_at_ms IS NULL
             AND options_fingerprint = ?`,
        )
        .run(nowMs, nowMs, accountScope, jobId, expectedOptionsFingerprint);
      return Number(res.changes ?? 0) === 1;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      beforeClaim();
      const res = this.db
        .prepare(
          `UPDATE library_quick_import_jobs
           SET status = 'running',
               confirmed_at_ms = ?,
               pause_requested = 0,
               last_error = NULL,
               updated_at_ms = ?
           WHERE account_scope = ?
             AND id = ?
             AND status = 'previewed'
             AND confirmed_at_ms IS NULL
             AND stop_requested_at_ms IS NULL
             AND options_fingerprint = ?`,
        )
        .run(nowMs, nowMs, accountScope, jobId, expectedOptionsFingerprint);
      this.db.exec('COMMIT');
      return Number(res.changes ?? 0) === 1;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error when transaction already closed
      }
      throw err;
    }
  }

  /**
   * Single-executor atomic resume claim (D07 & D09 + Group A): strictly requires a previously
   * confirmed, non-stopped job with at least one resumable member.
   */
  tryClaimJobForResume(accountScope: string, jobId: string, nowMs = Date.now()): boolean {
    const res = this.db
      .prepare(
        `UPDATE library_quick_import_jobs
         SET status = 'running',
             pause_requested = 0,
             last_error = NULL,
             updated_at_ms = ?
         WHERE account_scope = ?
           AND id = ?
           AND confirmed_at_ms IS NOT NULL
           AND stop_requested_at_ms IS NULL
           AND status IN ('paused', 'partial', 'pending_review', 'failed')
           AND EXISTS (
             SELECT 1 FROM library_quick_import_job_members m
             WHERE m.job_id = library_quick_import_jobs.id
               AND m.status IN ('queued', 'paused', 'partial', 'master_pending')
           )`,
      )
      .run(nowMs, accountScope, jobId);
    return Number(res.changes ?? 0) === 1;
  }

  markJobStopRequested(accountScope: string, jobId: string, nowMs = Date.now()): void {
    this.db
      .prepare(
        `UPDATE library_quick_import_jobs
         SET stop_requested_at_ms = COALESCE(stop_requested_at_ms, ?),
             pause_requested = 0,
             updated_at_ms = ?
         WHERE account_scope = ? AND id = ?`,
      )
      .run(nowMs, nowMs, accountScope, jobId);
  }

  recordConfirmedResults(items: readonly QuickImportConfirmedResultRecord[]): number {
    if (items.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT INTO library_quick_import_results (
         job_id, member_id, account_scope, directory_id, page_id,
         sub_binding_signature, post_id, source_record_id,
         execution_batch_id, sort_order, confirmed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, page_id, sub_binding_signature, post_id) DO UPDATE SET
         source_record_id = COALESCE(excluded.source_record_id, library_quick_import_results.source_record_id),
         execution_batch_id = excluded.execution_batch_id,
         confirmed_at_ms = excluded.confirmed_at_ms`,
    );
    let inserted = 0;
    this.db.exec('SAVEPOINT sp_record_qi_results');
    try {
      for (const item of items) {
        stmt.run(
          item.jobId,
          item.memberId,
          item.accountScope,
          item.directoryId,
          item.pageId,
          item.subBindingSignature,
          item.postId,
          item.sourceRecordId,
          item.executionBatchId,
          item.sortOrder,
          item.confirmedAtMs,
        );
        inserted += 1;
      }
      this.db.exec('RELEASE SAVEPOINT sp_record_qi_results');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_record_qi_results');
        this.db.exec('RELEASE SAVEPOINT sp_record_qi_results');
      } catch {}
      throw err;
    }
    return inserted;
  }

  listConfirmedResults(accountScope: string, jobId: string): QuickImportConfirmedResultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_quick_import_results
         WHERE account_scope = ? AND job_id = ?
         ORDER BY sort_order ASC, confirmed_at_ms ASC`,
      )
      .all(accountScope, jobId);
    return rows.map((r) => ({
      jobId: asStr(r.job_id),
      memberId: asStr(r.member_id),
      accountScope: asStr(r.account_scope),
      directoryId: asStr(r.directory_id),
      pageId: asStr(r.page_id),
      subBindingSignature: asStr(r.sub_binding_signature),
      postId: asStr(r.post_id),
      sourceRecordId: asNullableStr(r.source_record_id),
      executionBatchId: asStr(r.execution_batch_id),
      sortOrder: asInt(r.sort_order, 0),
      confirmedAtMs: asInt(r.confirmed_at_ms, 0),
    }));
  }

  /**
   * Startup crash recovery (D10): relinks any orphaned child batches via `parent_group_job_id`
   * and converts interrupted jobs to `pending_review` / `stopped` without ever auto-resuming writes.
   */
  recoverInterruptedGroupJobs(
    writeStore: PostLibraryWriteStore,
    nowMs = Date.now(),
  ): { readonly jobsRecovered: number; readonly membersRelinked: number } {
    this.provisionStore.recoverInterruptedProvisions(nowMs);
    const activeRows = this.db
      .prepare(
        `SELECT id, account_scope, status, stop_requested_at_ms
         FROM library_quick_import_jobs
         WHERE status IN ('previewing', 'running', 'paused')`,
      )
      .all();

    let jobsRecovered = 0;
    let membersRelinked = 0;

    for (const row of activeRows) {
      const jobId = asStr(row.id);
      const accountScope = asStr(row.account_scope);
      const status = parseJobStatus(row.status);
      const stopRequestedAtMs = asNullableInt(row.stop_requested_at_ms);
      const job = this.getJob(accountScope, jobId);
      if (!job) continue;

      if (status === 'previewing') {
        for (const m of job.members) {
          if (m.status === 'previewing') {
            this.updateMember(m.id, {
              status: 'stopped',
              waitingReason: null,
              lastError: '预览因进程重启中断，未产生任何写入',
              nowMs,
            });
          }
        }
        this.updateJob(accountScope, jobId, {
          status: 'stopped',
          activeMemberId: null,
          waitingReason: null,
          lastError: '预览因进程重启中断，未产生任何写入，请重新生成计划',
          finishedAtMs: nowMs,
          nowMs,
        });
        jobsRecovered += 1;
        continue;
      }

      const childBatches = writeStore.listChildBatchesByGroupJob(accountScope, jobId);

      let hasUnsettledMember = false;
      for (const m of job.members) {
        if (m.status === 'blocked' || m.status === 'expired') continue;
        let childBatch: WriteBatchRecord | null =
          m.executionBatchId && m.executionBatchId !== m.previewBatchId
            ? writeStore.getBatch(accountScope, m.executionBatchId)
            : null;
        if (childBatch && childBatch.status === 'previewed') {
          childBatch = null;
        }
        if (!childBatch && m.status !== 'completed') {
          const orphan = findOrphanExecutionChildBatch(childBatches, m);
          if (orphan) {
            childBatch = orphan;
            membersRelinked += 1;
          }
        }
        if (childBatch) {
          const mapped = mapBatchStatusToMemberStatus(childBatch);
          if (
            mapped === 'pending_review' ||
            mapped === 'master_pending' ||
            mapped === 'running' ||
            mapped === 'partial'
          ) {
            hasUnsettledMember = true;
          }
          settleChildBatchIntoGroupMemberHelper({
            groupImportStore: this,
            mapBatchStatus: mapBatchStatusToMemberStatus,
            accountScope,
            job,
            member: m,
            batch: childBatch,
            nowMs,
            waitingReasonOverride:
              mapped === 'pending_review'
                ? '进程重启已恢复父子关联，请先只读核对'
                : mapped === 'master_pending'
                  ? '子表已确认，仅母表待重试'
                  : null,
          });
        } else if (m.status === 'running') {
          hasUnsettledMember = true;
          this.updateMember(m.id, {
            status: 'pending_review',
            waitingReason: '上次执行中断，请核对后再决定是否续跑',
            lastError: '上次执行未完成即中断',
            nowMs,
          });
        }
      }

      if (stopRequestedAtMs !== null && !hasUnsettledMember) {
        this.updateJob(accountScope, jobId, {
          status: 'stopped',
          activeMemberId: null,
          waitingReason: null,
          finishedAtMs: nowMs,
          nowMs,
        });
        jobsRecovered += 1;
        continue;
      }

      if (status === 'paused' && !hasUnsettledMember) {
        this.updateJob(accountScope, jobId, {
          activeMemberId: null,
          waitingReason: '任务已暂停（重启后保持暂停，不自动续写）',
          nowMs,
        });
        continue;
      }

      const refreshedAfterRecovery = this.getJob(accountScope, jobId);
      const execMembers = refreshedAfterRecovery
        ? refreshedAfterRecovery.members.filter((m) => m.status !== 'blocked')
        : [];
      const allExecCompleted =
        execMembers.length > 0 && execMembers.every((m) => m.status === 'completed');

      if (!hasUnsettledMember && allExecCompleted) {
        this.updateJob(accountScope, jobId, {
          status: 'completed',
          activeMemberId: null,
          pauseRequested: false,
          waitingReason: null,
          lastError: null,
          finishedAtMs: nowMs,
          nowMs,
        });
        jobsRecovered += 1;
        continue;
      }

      this.updateJob(accountScope, jobId, {
        status: 'pending_review',
        activeMemberId: null,
        pauseRequested: false,
        waitingReason: '进程重启后已停止自动续写，请先只读核对再决定是否继续',
        lastError: job.lastError ?? '上次导新任务未完成即中断，已保留恢复依据',
        nowMs,
      });
      jobsRecovered += 1;
    }

    return { jobsRecovered, membersRelinked };
  }

  /**
   * Returns pages with active pending todos (unconfirmed plans, paused/pending_review/master_pending
   * /conflict/partial members) so D1.5 never hides them behind "today already checked".
   *
   * Group B rules (per-member, strictly for unconfirmed never-dispatched previews):
   * 1. Real execution/recovery todos (`pending_review`, `master_pending`, `conflict`, `partial`,
   *    `paused`/`queued` on paused/pending_review jobs) ALWAYS remain active and take precedence.
   * 2. Expired unconfirmed previews (`nowMs > previewExpiresAtMs`) are no longer confirmable todos.
   * 3. An unconfirmed, never-dispatched preview member is superseded on that specific page ONLY when
   *    the same account + directory + stable page + current binding has a strictly newer (`lastCheckedAtMs
   *    > previewCandidateMs`), complete, non-truncated check history covering at least the preview's
   *    effective scope (`checkedRecentDays >= job.recentDays && checkedMaxCount >= job.maxCount`).
   *    Other uncovered members of the same preview job keep their todo/unchecked status intact.
   */
  getPendingTodosByPage(
    accountScope: string,
    directoryId: string,
    opts?: {
      readonly nowMs?: number;
      readonly pagesById?: ReadonlyMap<
        string,
        { readonly subBindingSignature: string; readonly bindingGeneration: number }
      >;
      readonly checkHistoryByPageId?: ReadonlyMap<
        string,
        {
          readonly subBindingSignature: string;
          readonly bindingGeneration: number;
          readonly lastCheckedAtMs: number;
          readonly coverageStatus: string;
          readonly checkedRecentDays: number;
          readonly checkedMaxCount: number;
          readonly truncated: boolean;
        }
      >;
    },
  ): Map<string, PagePendingTodoInfo> {
    const out = new Map<string, PagePendingTodoInfo>();
    const previewCandidates = new Map<string, PagePendingTodoInfo>();
    const jobs = this.listJobs(accountScope, directoryId, {
      includeDismissed: false,
      limit: 50,
    });
    for (const job of jobs) {
      if (job.status === 'completed') continue;
      for (const m of job.members) {
        if (m.status === 'pending_review') {
          if (!out.has(m.pageId)) {
            out.set(m.pageId, {
              pageId: m.pageId,
              reason: '有写入结果待核对',
              jobId: job.id,
              batchId: m.executionBatchId,
            });
          }
          continue;
        }
        if (m.status === 'master_pending') {
          if (job.status !== 'stopped' && !out.has(m.pageId)) {
            out.set(m.pageId, {
              pageId: m.pageId,
              reason: '子表已落表，仅母表待结算',
              jobId: job.id,
              batchId: m.executionBatchId,
            });
          }
          continue;
        }
        if (m.status === 'conflict' || m.status === 'partial') {
          if (!out.has(m.pageId)) {
            out.set(m.pageId, {
              pageId: m.pageId,
              reason: m.lastError ?? '存在写表冲突或部分未完成，需核对重查',
              jobId: job.id,
              batchId: m.executionBatchId,
            });
          }
          continue;
        }
        if (m.status === 'paused' || m.status === 'queued') {
          if ((job.status === 'paused' || job.status === 'pending_review') && !out.has(m.pageId)) {
            out.set(m.pageId, {
              pageId: m.pageId,
              reason: '组任务已暂停，待继续处理',
              jobId: job.id,
              batchId: m.executionBatchId,
            });
          }
          continue;
        }
        // Unconfirmed, never-dispatched preview member
        if (
          m.status === 'previewed' &&
          job.status === 'previewed' &&
          job.confirmedAtMs === null &&
          job.stopRequestedAtMs === null &&
          !m.executionBatchId
        ) {
          if (out.has(m.pageId) || previewCandidates.has(m.pageId)) continue;
          // Expired preview is no longer a confirmable pending todo
          if (
            opts?.nowMs !== undefined &&
            m.previewExpiresAtMs !== null &&
            opts.nowMs > m.previewExpiresAtMs
          ) {
            continue;
          }
          const page = opts?.pagesById?.get(m.pageId) ?? null;
          // If page binding drifted since this preview was generated, this old preview cannot be confirmed
          if (
            page &&
            m.subBindingSignature &&
            (m.subBindingSignature !== page.subBindingSignature ||
              m.bindingGeneration !== page.bindingGeneration)
          ) {
            continue;
          }
          const history = opts?.checkHistoryByPageId?.get(m.pageId) ?? null;
          if (
            isUnconfirmedPreviewMemberSuperseded({
              jobCreatedAtMs: job.createdAtMs,
              jobRecentDays: job.recentDays,
              jobMaxCount: job.maxCount,
              member: m,
              page,
              history,
            })
          ) {
            continue;
          }
          previewCandidates.set(m.pageId, {
            pageId: m.pageId,
            reason: `有待确认的导新计划（预计新增 ${m.plannedAppendCount} 条）`,
            jobId: job.id,
            batchId: m.previewBatchId,
          });
        }
      }
    }
    for (const [pageId, info] of previewCandidates.entries()) {
      if (!out.has(pageId)) out.set(pageId, info);
    }
    return out;
  }

  /**
   * Dismisses completed/stopped/zero-pending failed job summaries without deleting any inventory,
   * confirmed result provenance, or unresolved recovery records (D3).
   */
  dismissCompletedSummaries(accountScope: string, directoryId: string, nowMs = Date.now()): number {
    const jobs = this.listJobs(accountScope, directoryId, {
      includeDismissed: false,
      limit: 200,
    });
    let dismissed = 0;
    for (const job of jobs) {
      if (job.status !== 'completed' && job.status !== 'stopped' && job.status !== 'failed') {
        continue;
      }
      const hasUnresolved = job.members.some(
        (m) =>
          m.status === 'pending_review' ||
          m.status === 'master_pending' ||
          m.status === 'running' ||
          m.status === 'paused' ||
          m.status === 'partial',
      );
      if (hasUnresolved) continue;
      this.updateJob(accountScope, job.id, { summaryDismissed: true, nowMs });
      dismissed += 1;
    }
    return dismissed;
  }

  findMirrorPostRowId(
    accountScope: string,
    directoryId: string,
    pageId: string,
    subBindingSignature: string,
    postId: string,
  ): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM library_posts
         WHERE account_scope = ? AND directory_id = ? AND page_id = ?
           AND sub_binding_signature = ? AND post_id = ?
         LIMIT 1`,
      )
      .get(accountScope, directoryId, pageId, subBindingSignature, postId);
    return typeof row?.id === 'string' && row.id ? row.id : null;
  }
}
