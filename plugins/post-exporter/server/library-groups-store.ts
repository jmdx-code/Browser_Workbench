import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import {
  clampQuickImportScopePrefs,
  formatLocalCalendarYmd,
  type PageCheckCoverageStatus,
  type PageCheckDisplayStatus,
  type PageCheckEvaluation,
  type PageCheckHistoryRecord,
  type WatchGroupMemberRecord,
  type WatchGroupMemberStatus,
  type WatchGroupRecord,
} from '../shared/library-quick-import-shared.js';
import { asInt, asNullableInt, asNullableStr, asPlatform, asStr } from './library-store-schema.js';
import type { PostLibraryStore } from './library-store.js';
import type { LibraryPageRecord } from './library-types.js';

export const LIBRARY_GROUPS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_watch_groups (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  name TEXT NOT NULL,
  recent_days INTEGER NOT NULL DEFAULT 7,
  max_count INTEGER NOT NULL DEFAULT 30,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_watch_groups_scope
  ON library_watch_groups(account_scope, directory_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_watch_group_members (
  group_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  snapshot_platform TEXT NOT NULL DEFAULT 'facebook',
  snapshot_page_name TEXT NOT NULL DEFAULT '',
  snapshot_canonical_page_key TEXT NOT NULL DEFAULT '',
  snapshot_sub_spreadsheet_id TEXT NOT NULL DEFAULT '',
  snapshot_sub_sheet_gid INTEGER,
  snapshot_sub_binding_signature TEXT NOT NULL DEFAULT '',
  snapshot_binding_generation INTEGER NOT NULL DEFAULT 0,
  added_at_ms INTEGER NOT NULL,
  PRIMARY KEY (group_id, page_id),
  FOREIGN KEY (group_id) REFERENCES library_watch_groups(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_library_watch_group_members_order
  ON library_watch_group_members(group_id, sort_order ASC, added_at_ms ASC);

CREATE TABLE IF NOT EXISTS library_page_check_history (
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  sub_binding_signature TEXT NOT NULL DEFAULT '',
  binding_generation INTEGER NOT NULL DEFAULT 0,
  last_checked_at_ms INTEGER NOT NULL,
  last_checked_local_ymd TEXT NOT NULL,
  coverage_status TEXT NOT NULL DEFAULT 'complete',
  checked_recent_days INTEGER NOT NULL DEFAULT 7,
  checked_max_count INTEGER NOT NULL DEFAULT 30,
  added_count INTEGER NOT NULL DEFAULT 0,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  last_group_job_id TEXT,
  last_batch_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, directory_id, page_id)
);

CREATE INDEX IF NOT EXISTS idx_library_page_check_history_dir
  ON library_page_check_history(account_scope, directory_id, last_checked_at_ms DESC);
`;

export interface PagePendingTodoInfo {
  readonly pageId: string;
  readonly reason: string;
  readonly jobId: string | null;
  readonly batchId: string | null;
}

export interface EvaluateCheckOptions {
  readonly nowMs: number;
  readonly timeZone?: string;
  readonly requestedRecentDays: number;
  readonly requestedMaxCount: number;
  readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parseCoverageStatus(raw: unknown): PageCheckCoverageStatus {
  const s = asStr(raw);
  if (s === 'complete' || s === 'truncated' || s === 'incomplete') return s;
  return 'incomplete';
}

function mapCheckHistoryRow(row: Record<string, unknown>): PageCheckHistoryRecord {
  return {
    accountScope: asStr(row.account_scope),
    directoryId: asStr(row.directory_id),
    pageId: asStr(row.page_id),
    subBindingSignature: asStr(row.sub_binding_signature),
    bindingGeneration: asInt(row.binding_generation, 0),
    lastCheckedAtMs: asInt(row.last_checked_at_ms, 0),
    lastCheckedLocalYmd: asStr(row.last_checked_local_ymd),
    coverageStatus: parseCoverageStatus(row.coverage_status),
    checkedRecentDays: asInt(row.checked_recent_days, 7),
    checkedMaxCount: asInt(row.checked_max_count, 30),
    addedCount: asInt(row.added_count, 0),
    candidateCount: asInt(row.candidate_count, 0),
    truncated: asInt(row.truncated, 0) === 1,
    lastGroupJobId: asNullableStr(row.last_group_job_id),
    lastBatchId: asNullableStr(row.last_batch_id),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

export function evaluatePageCheckStatus(
  page: LibraryPageRecord,
  history: PageCheckHistoryRecord | null,
  opts: EvaluateCheckOptions,
): PageCheckEvaluation {
  const pending = opts.pendingTodoByPageId?.get(page.id) ?? null;
  const todayYmd = formatLocalCalendarYmd(opts.nowMs, opts.timeZone);
  const bindingMatches =
    history !== null &&
    history.subBindingSignature === page.subBindingSignature &&
    history.bindingGeneration === page.bindingGeneration;
  const historyYmd =
    history !== null ? formatLocalCalendarYmd(history.lastCheckedAtMs, opts.timeZone) : null;
  const isToday = bindingMatches && history !== null && historyYmd === todayYmd;

  let hasGapWarning = false;
  let gapWarningText: string | null = null;
  if (history && bindingMatches && history.lastCheckedAtMs > 0) {
    const elapsedDays = Math.floor((opts.nowMs - history.lastCheckedAtMs) / DAY_MS);
    if (elapsedDays >= opts.requestedRecentDays) {
      hasGapWarning = true;
      gapWarningText = `距上次查新已 ${elapsedDays} 天（当前窗口近 ${opts.requestedRecentDays} 天），可能有窗口外缺口`;
    }
  }

  if (pending) {
    return {
      displayStatus: 'pending_todo',
      checkedTodayForScope: false,
      hasPendingTodo: true,
      pendingTodoReason: pending.reason,
      pendingTodoJobId: pending.jobId,
      pendingTodoBatchId: pending.batchId,
      hasGapWarning,
      gapWarningText,
      history: bindingMatches ? history : null,
    };
  }

  if (!history || !bindingMatches) {
    return {
      displayStatus: 'unknown',
      checkedTodayForScope: false,
      hasPendingTodo: false,
      pendingTodoReason: null,
      pendingTodoJobId: null,
      pendingTodoBatchId: null,
      hasGapWarning: false,
      gapWarningText: null,
      history: null,
    };
  }

  if (history.coverageStatus === 'truncated' || history.truncated) {
    return {
      displayStatus: 'truncated',
      checkedTodayForScope: false,
      hasPendingTodo: false,
      pendingTodoReason: null,
      pendingTodoJobId: null,
      pendingTodoBatchId: null,
      hasGapWarning,
      gapWarningText: gapWarningText ?? '上次查新达到数量上限，未覆盖完整范围',
      history,
    };
  }

  if (history.coverageStatus !== 'complete') {
    return {
      displayStatus: 'scope_unconfirmed',
      checkedTodayForScope: false,
      hasPendingTodo: false,
      pendingTodoReason: null,
      pendingTodoJobId: null,
      pendingTodoBatchId: null,
      hasGapWarning,
      gapWarningText,
      history,
    };
  }

  if (!isToday) {
    return {
      displayStatus: 'unchecked_today',
      checkedTodayForScope: false,
      hasPendingTodo: false,
      pendingTodoReason: null,
      pendingTodoJobId: null,
      pendingTodoBatchId: null,
      hasGapWarning,
      gapWarningText,
      history,
    };
  }

  const coversRequestedScope =
    history.checkedRecentDays >= opts.requestedRecentDays &&
    history.checkedMaxCount >= opts.requestedMaxCount;
  const displayStatus: PageCheckDisplayStatus = coversRequestedScope
    ? 'checked_today'
    : 'scope_unconfirmed';

  return {
    displayStatus,
    checkedTodayForScope: coversRequestedScope,
    hasPendingTodo: false,
    pendingTodoReason: null,
    pendingTodoJobId: null,
    pendingTodoBatchId: null,
    hasGapWarning,
    gapWarningText: coversRequestedScope
      ? gapWarningText
      : `今日仅查过近 ${history.checkedRecentDays} 天 / ${history.checkedMaxCount} 条，未覆盖当前范围`,
    history,
  };
}

export interface RecordPageCheckHistoryInput {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
  readonly bindingGeneration: number;
  readonly checkedAtMs: number;
  readonly checkedLocalYmd?: string | null;
  readonly timeZone?: string;
  readonly coverageStatus: PageCheckCoverageStatus;
  readonly checkedRecentDays: number;
  readonly checkedMaxCount: number;
  readonly addedCount: number;
  readonly candidateCount: number;
  readonly truncated: boolean;
  readonly lastGroupJobId?: string | null;
  readonly lastBatchId?: string | null;
}

/**
 * Monotonically upserts per-page check history: an older check timestamp (e.g., from crash
 * recovery or delayed reconcile of a prior job) NEVER overwrites a newer check record.
 */
export function upsertPageCheckHistoryMonotonic(
  db: PluginSqliteDatabase,
  input: RecordPageCheckHistoryInput,
): boolean {
  const existing = db
    .prepare(
      `SELECT last_checked_at_ms, coverage_status, checked_recent_days, checked_max_count, last_group_job_id
       FROM library_page_check_history
       WHERE account_scope = ? AND directory_id = ? AND page_id = ?`,
    )
    .get(input.accountScope, input.directoryId, input.pageId);
  if (existing) {
    const existingCheckedAtMs = asInt(existing.last_checked_at_ms, 0);
    if (input.checkedAtMs < existingCheckedAtMs) {
      return false;
    }
    if (
      input.checkedAtMs === existingCheckedAtMs &&
      asNullableStr(existing.last_group_job_id) !== (input.lastGroupJobId ?? null) &&
      asStr(existing.coverage_status) === 'complete' &&
      asInt(existing.checked_recent_days, 0) >= input.checkedRecentDays &&
      asInt(existing.checked_max_count, 0) >= input.checkedMaxCount
    ) {
      return false;
    }
  }
  const localYmd =
    input.checkedLocalYmd && input.checkedLocalYmd.trim()
      ? input.checkedLocalYmd.trim()
      : formatLocalCalendarYmd(input.checkedAtMs, input.timeZone);
  db.prepare(
    `INSERT INTO library_page_check_history (
       account_scope, directory_id, page_id,
       sub_binding_signature, binding_generation,
       last_checked_at_ms, last_checked_local_ymd,
       coverage_status, checked_recent_days, checked_max_count,
       added_count, candidate_count, truncated,
       last_group_job_id, last_batch_id, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_scope, directory_id, page_id) DO UPDATE SET
       sub_binding_signature = excluded.sub_binding_signature,
       binding_generation = excluded.binding_generation,
       last_checked_at_ms = excluded.last_checked_at_ms,
       last_checked_local_ymd = excluded.last_checked_local_ymd,
       coverage_status = excluded.coverage_status,
       checked_recent_days = excluded.checked_recent_days,
       checked_max_count = excluded.checked_max_count,
       added_count = excluded.added_count,
       candidate_count = excluded.candidate_count,
       truncated = excluded.truncated,
       last_group_job_id = excluded.last_group_job_id,
       last_batch_id = excluded.last_batch_id,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(
    input.accountScope,
    input.directoryId,
    input.pageId,
    input.subBindingSignature,
    input.bindingGeneration,
    input.checkedAtMs,
    localYmd,
    input.coverageStatus,
    input.checkedRecentDays,
    input.checkedMaxCount,
    input.addedCount,
    input.candidateCount,
    input.truncated ? 1 : 0,
    input.lastGroupJobId ?? null,
    input.lastBatchId ?? null,
    input.checkedAtMs,
  );
  return true;
}

/**
 * Updates watch-group member binding snapshots ONLY for members that were previously unlinked
 * (`snapshot_sub_spreadsheet_id = ''`) when Quick Import auto-creates and verifies their first
 * subsheet. Already-linked members (`A -> B` rebind) are NEVER touched, preserving strict rebind review!
 */
export function syncWatchGroupMembersAfterFirstAutoBind(
  db: PluginSqliteDatabase,
  input: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly pageId: string;
    readonly subSpreadsheetId: string;
    readonly subSheetGid: number;
    readonly subBindingSignature: string;
    readonly bindingGeneration: number;
  },
): number {
  const res = db
    .prepare(
      `UPDATE library_watch_group_members
       SET snapshot_sub_spreadsheet_id = ?,
           snapshot_sub_sheet_gid = ?,
           snapshot_sub_binding_signature = ?,
           snapshot_binding_generation = ?
       WHERE page_id = ?
         AND TRIM(COALESCE(snapshot_sub_spreadsheet_id, '')) = ''
         AND group_id IN (
           SELECT id FROM library_watch_groups
           WHERE account_scope = ? AND directory_id = ?
         )`,
    )
    .run(
      input.subSpreadsheetId,
      input.subSheetGid,
      input.subBindingSignature,
      input.bindingGeneration,
      input.pageId,
      input.accountScope,
      input.directoryId,
    );
  return Number(res.changes ?? 0);
}

export class PostLibraryGroupsStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(LIBRARY_GROUPS_SCHEMA_SQL);
  }

  getDb(): PluginSqliteDatabase {
    return this.db;
  }

  private normalizeName(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw Error('INVALID_GROUP_NAME: 常导组名称不能为空');
    }
    if (trimmed.length > 60) {
      throw Error('INVALID_GROUP_NAME: 常导组名称不能超过 60 个字符');
    }
    return trimmed;
  }

  private deduplicatePageIds(rawIds: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of rawIds) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  private assertGroupNameUnique(
    accountScope: string,
    directoryId: string,
    name: string,
    excludeGroupId?: string,
  ): void {
    const row = excludeGroupId
      ? this.db
          .prepare(
            `SELECT id FROM library_watch_groups
             WHERE account_scope = ? AND directory_id = ? AND lower(trim(name)) = lower(trim(?)) AND id != ?`,
          )
          .get(accountScope, directoryId, name, excludeGroupId)
      : this.db
          .prepare(
            `SELECT id FROM library_watch_groups
             WHERE account_scope = ? AND directory_id = ? AND lower(trim(name)) = lower(trim(?))`,
          )
          .get(accountScope, directoryId, name);
    if (row) {
      throw Error(`GROUP_NAME_DUPLICATE: 当前目录已存在同名常导组「${name}」`);
    }
  }

  private insertMembersSnapshot(
    groupId: string,
    pageIds: readonly string[],
    pagesById: ReadonlyMap<string, LibraryPageRecord>,
    nowMs: number,
  ): void {
    const stmt = this.db.prepare(
      `INSERT INTO library_watch_group_members (
         group_id, page_id, sort_order,
         snapshot_platform, snapshot_page_name, snapshot_canonical_page_key,
         snapshot_sub_spreadsheet_id, snapshot_sub_sheet_gid,
         snapshot_sub_binding_signature, snapshot_binding_generation, added_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let idx = 0;
    for (const pid of pageIds) {
      const page = pagesById.get(pid);
      if (!page) {
        throw Error(`PAGE_NOT_IN_DIRECTORY: 专页「${pid}」不属于当前目录或不存在`);
      }
      stmt.run(
        groupId,
        page.id,
        idx,
        page.platform,
        page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
        page.canonicalPageKey || page.pageUrl,
        page.subSheetSpreadsheetId,
        page.subSheetGid,
        page.subBindingSignature,
        page.bindingGeneration,
        nowMs,
      );
      idx += 1;
    }
  }

  createGroup(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly name: string;
    readonly pageIds: readonly string[];
    readonly recentDays?: number;
    readonly maxCount?: number;
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
  }): WatchGroupRecord {
    const now = params.nowMs ?? Date.now();
    const dir = params.libraryStore.getDirectory(params.accountScope, params.directoryId);
    if (!dir) {
      throw Error('DIRECTORY_NOT_FOUND: 目录不存在或不属于当前账号');
    }
    const name = this.normalizeName(params.name);
    this.assertGroupNameUnique(params.accountScope, params.directoryId, name);
    const prefs = clampQuickImportScopePrefs({
      ...(params.recentDays !== undefined ? { recentDays: params.recentDays } : {}),
      ...(params.maxCount !== undefined ? { maxCount: params.maxCount } : {}),
    });
    const dedupIds = this.deduplicatePageIds(params.pageIds);
    const pages = params.libraryStore.listPages({
      accountScope: params.accountScope,
      directoryId: params.directoryId,
    });
    const pagesById = new Map(pages.map((p) => [p.id, p]));
    const groupId = `wgrp_${now.toString(36)}_${randomUUID().slice(0, 8)}`;

    this.db.exec('SAVEPOINT sp_create_watch_group');
    try {
      this.db
        .prepare(
          `INSERT INTO library_watch_groups (
             id, account_scope, directory_id, name, recent_days, max_count, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          groupId,
          params.accountScope,
          params.directoryId,
          name,
          prefs.recentDays,
          prefs.maxCount,
          now,
          now,
        );
      this.insertMembersSnapshot(groupId, dedupIds, pagesById, now);
      this.db.exec('RELEASE SAVEPOINT sp_create_watch_group');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_create_watch_group');
        this.db.exec('RELEASE SAVEPOINT sp_create_watch_group');
      } catch {}
      throw err;
    }

    const created = this.getGroup({
      libraryStore: params.libraryStore,
      accountScope: params.accountScope,
      directoryId: params.directoryId,
      groupId,
      nowMs: now,
      ...(params.timeZone ? { timeZone: params.timeZone } : {}),
      ...(params.pendingTodoByPageId ? { pendingTodoByPageId: params.pendingTodoByPageId } : {}),
    });
    if (!created) throw Error('GROUP_CREATE_FAILED');
    return created;
  }

  updateGroup(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly groupId: string;
    readonly name?: string;
    readonly recentDays?: number;
    readonly maxCount?: number;
    readonly pageIds?: readonly string[];
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
  }): WatchGroupRecord {
    const now = params.nowMs ?? Date.now();
    const existingRow = this.db
      .prepare(
        `SELECT id, name, recent_days, max_count
         FROM library_watch_groups
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(params.groupId, params.accountScope, params.directoryId);
    if (!existingRow) {
      throw Error('GROUP_NOT_FOUND: 未找到该常导组或不属于当前目录');
    }

    const nextName =
      params.name !== undefined ? this.normalizeName(params.name) : asStr(existingRow.name);
    if (params.name !== undefined) {
      this.assertGroupNameUnique(params.accountScope, params.directoryId, nextName, params.groupId);
    }
    const nextPrefs = clampQuickImportScopePrefs({
      recentDays:
        params.recentDays !== undefined ? params.recentDays : asInt(existingRow.recent_days, 7),
      maxCount: params.maxCount !== undefined ? params.maxCount : asInt(existingRow.max_count, 30),
    });

    this.db.exec('SAVEPOINT sp_update_watch_group');
    try {
      this.db
        .prepare(
          `UPDATE library_watch_groups
           SET name = ?, recent_days = ?, max_count = ?, updated_at_ms = ?
           WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .run(
          nextName,
          nextPrefs.recentDays,
          nextPrefs.maxCount,
          now,
          params.groupId,
          params.accountScope,
          params.directoryId,
        );

      if (params.pageIds !== undefined) {
        const dedupIds = this.deduplicatePageIds(params.pageIds);
        const existingMembers = this.db
          .prepare(`SELECT * FROM library_watch_group_members WHERE group_id = ?`)
          .all(params.groupId);
        const existingByPageId = new Map(existingMembers.map((r) => [asStr(r.page_id), r]));
        const livePages = params.libraryStore.listPages({
          accountScope: params.accountScope,
          directoryId: params.directoryId,
        });
        const pagesById = new Map(livePages.map((p) => [p.id, p]));

        this.db
          .prepare(`DELETE FROM library_watch_group_members WHERE group_id = ?`)
          .run(params.groupId);
        const insertStmt = this.db.prepare(
          `INSERT INTO library_watch_group_members (
             group_id, page_id, sort_order,
             snapshot_platform, snapshot_page_name, snapshot_canonical_page_key,
             snapshot_sub_spreadsheet_id, snapshot_sub_sheet_gid,
             snapshot_sub_binding_signature, snapshot_binding_generation, added_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        let idx = 0;
        for (const pid of dedupIds) {
          const prev = existingByPageId.get(pid);
          if (prev) {
            // Preserve existing member snapshot so accidental edits do NOT silently accept a drifted binding!
            insertStmt.run(
              params.groupId,
              pid,
              idx,
              asStr(prev.snapshot_platform, 'facebook'),
              asStr(prev.snapshot_page_name),
              asStr(prev.snapshot_canonical_page_key),
              asStr(prev.snapshot_sub_spreadsheet_id),
              asNullableInt(prev.snapshot_sub_sheet_gid),
              asStr(prev.snapshot_sub_binding_signature),
              asInt(prev.snapshot_binding_generation, 0),
              asInt(prev.added_at_ms, now),
            );
          } else {
            const page = pagesById.get(pid);
            if (!page) {
              throw Error(`PAGE_NOT_IN_DIRECTORY: 专页「${pid}」不属于当前目录或不存在`);
            }
            insertStmt.run(
              params.groupId,
              page.id,
              idx,
              page.platform,
              page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
              page.canonicalPageKey || page.pageUrl,
              page.subSheetSpreadsheetId,
              page.subSheetGid,
              page.subBindingSignature,
              page.bindingGeneration,
              now,
            );
          }
          idx += 1;
        }
      }

      this.db.exec('RELEASE SAVEPOINT sp_update_watch_group');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK TO SAVEPOINT sp_update_watch_group');
        this.db.exec('RELEASE SAVEPOINT sp_update_watch_group');
      } catch {}
      throw err;
    }

    const updated = this.getGroup({
      libraryStore: params.libraryStore,
      accountScope: params.accountScope,
      directoryId: params.directoryId,
      groupId: params.groupId,
      nowMs: now,
      ...(params.timeZone ? { timeZone: params.timeZone } : {}),
      ...(params.pendingTodoByPageId ? { pendingTodoByPageId: params.pendingTodoByPageId } : {}),
    });
    if (!updated) throw Error('GROUP_UPDATE_FAILED');
    return updated;
  }

  /**
   * Explicitly re-accepts the current live page binding & source for a `rebound`/`source_changed` member.
   * Only triggered by explicit user confirmation — NEVER automatic.
   */
  rebindGroupMember(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly groupId: string;
    readonly pageId: string;
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
  }): WatchGroupRecord {
    const now = params.nowMs ?? Date.now();
    const grp = this.db
      .prepare(
        `SELECT id FROM library_watch_groups
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(params.groupId, params.accountScope, params.directoryId);
    if (!grp) {
      throw Error('GROUP_NOT_FOUND: 未找到该常导组');
    }
    const page = params.libraryStore.getPage(params.accountScope, params.pageId);
    if (!page || page.directoryId !== params.directoryId) {
      throw Error('PAGE_NOT_IN_DIRECTORY: 专页已不在当前目录，无法重新确认，请从组内移除');
    }
    const res = this.db
      .prepare(
        `UPDATE library_watch_group_members
         SET snapshot_platform = ?,
             snapshot_page_name = ?,
             snapshot_canonical_page_key = ?,
             snapshot_sub_spreadsheet_id = ?,
             snapshot_sub_sheet_gid = ?,
             snapshot_sub_binding_signature = ?,
             snapshot_binding_generation = ?
         WHERE group_id = ? AND page_id = ?`,
      )
      .run(
        page.platform,
        page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
        page.canonicalPageKey || page.pageUrl,
        page.subSheetSpreadsheetId,
        page.subSheetGid,
        page.subBindingSignature,
        page.bindingGeneration,
        params.groupId,
        params.pageId,
      );
    if (Number(res.changes ?? 0) === 0) {
      throw Error('GROUP_MEMBER_NOT_FOUND: 该专页不在指定常导组内');
    }
    this.db
      .prepare(`UPDATE library_watch_groups SET updated_at_ms = ? WHERE id = ?`)
      .run(now, params.groupId);

    const refreshed = this.getGroup({
      libraryStore: params.libraryStore,
      accountScope: params.accountScope,
      directoryId: params.directoryId,
      groupId: params.groupId,
      nowMs: now,
      ...(params.timeZone ? { timeZone: params.timeZone } : {}),
      ...(params.pendingTodoByPageId ? { pendingTodoByPageId: params.pendingTodoByPageId } : {}),
    });
    if (!refreshed) throw Error('GROUP_NOT_FOUND');
    return refreshed;
  }

  deleteGroup(accountScope: string, directoryId: string, groupId: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM library_watch_groups
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .run(groupId, accountScope, directoryId);
    return Number(res.changes ?? 0) > 0;
  }

  recordPageCheckHistory(input: RecordPageCheckHistoryInput): PageCheckHistoryRecord {
    upsertPageCheckHistoryMonotonic(this.db, input);
    const saved = this.getPageCheckHistory(input.accountScope, input.directoryId, input.pageId);
    if (!saved) throw Error('CHECK_HISTORY_UPSERT_FAILED');
    return saved;
  }

  getPageCheckHistory(
    accountScope: string,
    directoryId: string,
    pageId: string,
  ): PageCheckHistoryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_page_check_history
         WHERE account_scope = ? AND directory_id = ? AND page_id = ?`,
      )
      .get(accountScope, directoryId, pageId);
    return row ? mapCheckHistoryRow(row) : null;
  }

  listPageCheckHistory(
    accountScope: string,
    directoryId: string,
  ): ReadonlyMap<string, PageCheckHistoryRecord> {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_page_check_history
         WHERE account_scope = ? AND directory_id = ?`,
      )
      .all(accountScope, directoryId);
    const map = new Map<string, PageCheckHistoryRecord>();
    for (const r of rows) {
      const rec = mapCheckHistoryRow(r);
      map.set(rec.pageId, rec);
    }
    return map;
  }

  evaluateDirectoryPageChecks(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly requestedRecentDays: number;
    readonly requestedMaxCount: number;
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
  }): Record<string, PageCheckEvaluation> {
    const nowMs = params.nowMs ?? Date.now();
    const pages = params.libraryStore.listPages({
      accountScope: params.accountScope,
      directoryId: params.directoryId,
    });
    const histories = this.listPageCheckHistory(params.accountScope, params.directoryId);
    const out: Record<string, PageCheckEvaluation> = {};
    for (const page of pages) {
      out[page.id] = evaluatePageCheckStatus(page, histories.get(page.id) ?? null, {
        nowMs,
        ...(params.timeZone ? { timeZone: params.timeZone } : {}),
        requestedRecentDays: params.requestedRecentDays,
        requestedMaxCount: params.requestedMaxCount,
        ...(params.pendingTodoByPageId ? { pendingTodoByPageId: params.pendingTodoByPageId } : {}),
      });
    }
    return out;
  }

  private hydrateGroupRow(
    row: Record<string, unknown>,
    pagesById: ReadonlyMap<string, LibraryPageRecord>,
    histories: ReadonlyMap<string, PageCheckHistoryRecord>,
    nowMs: number,
    timeZone?: string,
    pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>,
    scopeOverride?: { readonly recentDays?: number; readonly maxCount?: number },
  ): WatchGroupRecord {
    const groupId = asStr(row.id);
    const recentDays = asInt(row.recent_days, 7);
    const maxCount = asInt(row.max_count, 30);
    const evalRecentDays = scopeOverride?.recentDays ?? recentDays;
    const evalMaxCount = scopeOverride?.maxCount ?? maxCount;
    const rawMembers = this.db
      .prepare(
        `SELECT * FROM library_watch_group_members
         WHERE group_id = ?
         ORDER BY sort_order ASC, added_at_ms ASC`,
      )
      .all(groupId);

    const members: WatchGroupMemberRecord[] = [];
    let validMemberCount = 0;
    let needsReviewCount = 0;
    let uncheckedTodayCount = 0;
    let pendingTodoCount = 0;

    for (const m of rawMembers) {
      const pageId = asStr(m.page_id);
      const snapshotPlatform = asPlatform(m.snapshot_platform);
      const snapshotPageName = asStr(m.snapshot_page_name);
      const snapshotCanonicalPageKey = asStr(m.snapshot_canonical_page_key);
      const snapshotSubSpreadsheetId = asStr(m.snapshot_sub_spreadsheet_id);
      const snapshotSubSheetGid = asNullableInt(m.snapshot_sub_sheet_gid);
      const snapshotSubBindingSignature = asStr(m.snapshot_sub_binding_signature);
      const snapshotBindingGeneration = asInt(m.snapshot_binding_generation, 0);
      const livePage = pagesById.get(pageId) ?? null;

      let status: WatchGroupMemberStatus = 'valid';
      let statusReason: string | null = null;

      if (!livePage) {
        status = 'removed';
        statusReason = '该专页已从当前目录移除，请从组内删除';
      } else if (!livePage.subSheetSpreadsheetId || livePage.subSheetGid === null) {
        status = 'unlinked';
        statusReason = '该专页未关联有效子表或缺少数字 gid';
      } else if (
        livePage.platform !== snapshotPlatform ||
        (snapshotCanonicalPageKey !== '' &&
          (livePage.canonicalPageKey || livePage.pageUrl) !== snapshotCanonicalPageKey)
      ) {
        status = 'source_changed';
        statusReason = '该专页平台或来源链接已变化，请核对后重新确认或移除';
      } else if (
        livePage.subBindingSignature !== snapshotSubBindingSignature ||
        livePage.bindingGeneration !== snapshotBindingGeneration
      ) {
        status = 'rebound';
        statusReason = '该专页子表已改绑或绑定代次已变化，请核对后重新确认或移除';
      }

      const checkEval = livePage
        ? evaluatePageCheckStatus(livePage, histories.get(livePage.id) ?? null, {
            nowMs,
            ...(timeZone ? { timeZone } : {}),
            requestedRecentDays: evalRecentDays,
            requestedMaxCount: evalMaxCount,
            ...(pendingTodoByPageId ? { pendingTodoByPageId } : {}),
          })
        : null;

      if (status === 'valid') {
        validMemberCount += 1;
        if (checkEval) {
          if (checkEval.hasPendingTodo || checkEval.displayStatus === 'truncated') {
            pendingTodoCount += 1;
          }
          if (!checkEval.checkedTodayForScope) {
            uncheckedTodayCount += 1;
          }
        } else {
          uncheckedTodayCount += 1;
        }
      } else {
        needsReviewCount += 1;
        pendingTodoCount += 1;
      }

      members.push({
        groupId,
        pageId,
        sortOrder: asInt(m.sort_order, 0),
        snapshotPlatform,
        snapshotPageName,
        snapshotCanonicalPageKey,
        snapshotSubSpreadsheetId,
        snapshotSubSheetGid,
        snapshotSubBindingSignature,
        snapshotBindingGeneration,
        status,
        statusReason,
        currentPageName: livePage ? livePage.pageName || livePage.pageNameZh : null,
        currentPlatform: livePage ? livePage.platform : null,
        currentSubBindingSignature: livePage ? livePage.subBindingSignature : null,
        currentBindingGeneration: livePage ? livePage.bindingGeneration : null,
        checkEval,
        addedAtMs: asInt(m.added_at_ms, 0),
      });
    }

    return {
      id: groupId,
      accountScope: asStr(row.account_scope),
      directoryId: asStr(row.directory_id),
      name: asStr(row.name),
      recentDays,
      maxCount,
      memberCount: members.length,
      validMemberCount,
      needsReviewCount,
      uncheckedTodayCount,
      pendingTodoCount,
      members,
      createdAtMs: asInt(row.created_at_ms, 0),
      updatedAtMs: asInt(row.updated_at_ms, 0),
    };
  }

  getGroup(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly groupId: string;
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
    readonly overrideRecentDays?: number;
    readonly overrideMaxCount?: number;
  }): WatchGroupRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_watch_groups
         WHERE id = ? AND account_scope = ? AND directory_id = ?`,
      )
      .get(params.groupId, params.accountScope, params.directoryId);
    if (!row) return null;
    const pages = params.libraryStore.listPages({
      accountScope: params.accountScope,
      directoryId: params.directoryId,
    });
    const pagesById = new Map(pages.map((p) => [p.id, p]));
    const histories = this.listPageCheckHistory(params.accountScope, params.directoryId);
    return this.hydrateGroupRow(
      row,
      pagesById,
      histories,
      params.nowMs ?? Date.now(),
      params.timeZone,
      params.pendingTodoByPageId,
      params.overrideRecentDays !== undefined || params.overrideMaxCount !== undefined
        ? {
            ...(params.overrideRecentDays !== undefined
              ? { recentDays: params.overrideRecentDays }
              : {}),
            ...(params.overrideMaxCount !== undefined ? { maxCount: params.overrideMaxCount } : {}),
          }
        : undefined,
    );
  }

  listGroups(params: {
    readonly libraryStore: PostLibraryStore;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly nowMs?: number;
    readonly timeZone?: string;
    readonly pendingTodoByPageId?: ReadonlyMap<string, PagePendingTodoInfo>;
    readonly overrideRecentDays?: number;
    readonly overrideMaxCount?: number;
  }): WatchGroupRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM library_watch_groups
         WHERE account_scope = ? AND directory_id = ?
         ORDER BY created_at_ms ASC, id ASC`,
      )
      .all(params.accountScope, params.directoryId);
    if (rows.length === 0) return [];
    const pages = params.libraryStore.listPages({
      accountScope: params.accountScope,
      directoryId: params.directoryId,
    });
    const pagesById = new Map(pages.map((p) => [p.id, p]));
    const histories = this.listPageCheckHistory(params.accountScope, params.directoryId);
    const nowMs = params.nowMs ?? Date.now();
    const scopeOverride =
      params.overrideRecentDays !== undefined || params.overrideMaxCount !== undefined
        ? {
            ...(params.overrideRecentDays !== undefined
              ? { recentDays: params.overrideRecentDays }
              : {}),
            ...(params.overrideMaxCount !== undefined ? { maxCount: params.overrideMaxCount } : {}),
          }
        : undefined;
    return rows.map((row) =>
      this.hydrateGroupRow(
        row,
        pagesById,
        histories,
        nowMs,
        params.timeZone,
        params.pendingTodoByPageId,
        scopeOverride,
      ),
    );
  }
}
