import { randomUUID } from 'node:crypto';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import type { QuickImportProvisionStatus } from '../shared/library-quick-import-shared.js';
import type {
  ProvisionMasterCountStatus,
  ProvisionMasterLinkStatus,
  SubsheetProvisionRecord,
  SubsheetProvisionStorePort,
} from './library-auto-create-verify.js';
import { asInt, asNullableInt, asNullableStr, asStr } from './library-store-schema.js';

export const LIBRARY_SUBSHEET_PROVISIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_subsheet_provisions (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  master_spreadsheet_id TEXT NOT NULL,
  master_sheet_gid INTEGER NOT NULL DEFAULT 0,
  master_row_number INTEGER NOT NULL,
  master_sub_col_index INTEGER NOT NULL,
  page_url_snapshot TEXT NOT NULL,
  planned_title TEXT NOT NULL,
  plan_kind TEXT NOT NULL DEFAULT 'create_new',
  folder_id TEXT,
  template_id TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_spreadsheet_id TEXT,
  created_spreadsheet_url TEXT,
  created_sheet_gid INTEGER,
  created_sheet_title TEXT,
  master_link_status TEXT NOT NULL DEFAULT 'pending',
  master_count_status TEXT NOT NULL DEFAULT 'pending',
  expected_total_row_count INTEGER,
  plan_digest TEXT,
  bind_attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE(account_scope, directory_id, page_id, job_id)
);
CREATE INDEX IF NOT EXISTS idx_library_subsheet_prov_page
  ON library_subsheet_provisions(account_scope, directory_id, page_id, updated_at_ms DESC);
`;

function parseMasterLinkStatus(raw: unknown): ProvisionMasterLinkStatus {
  const s = asStr(raw);
  return s === 'confirmed' || s === 'conflict' ? s : 'pending';
}

function parseMasterCountStatus(raw: unknown): ProvisionMasterCountStatus {
  const s = asStr(raw);
  return s === 'confirmed' ||
    s === 'formula_skipped' ||
    s === 'skipped_no_column' ||
    s === 'conflict'
    ? s
    : 'pending';
}

function parseProvisionStatus(raw: unknown): QuickImportProvisionStatus {
  const s = asStr(raw);
  if (
    s === 'planned' ||
    s === 'creating' ||
    s === 'created_unbound' ||
    s === 'create_unknown' ||
    s === 'appended_unbound' ||
    s === 'binding_unknown' ||
    s === 'bound_confirmed' ||
    s === 'conflict' ||
    s === 'stopped' ||
    s === 'failed'
  ) {
    return s;
  }
  return 'failed';
}

export class PostLibrarySubsheetProvisionStore implements SubsheetProvisionStorePort {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(LIBRARY_SUBSHEET_PROVISIONS_SCHEMA_SQL);
    this.ensureSchemaMigrations();
  }

  private ensureSchemaMigrations(): void {
    const cols = new Set(
      this.db
        .prepare('PRAGMA table_info(library_subsheet_provisions)')
        .all()
        .map((r) => asStr(r.name)),
    );
    if (!cols.has('master_link_status')) {
      this.db.exec(
        "ALTER TABLE library_subsheet_provisions ADD COLUMN master_link_status TEXT NOT NULL DEFAULT 'pending'",
      );
    }
    if (!cols.has('master_count_status')) {
      this.db.exec(
        "ALTER TABLE library_subsheet_provisions ADD COLUMN master_count_status TEXT NOT NULL DEFAULT 'pending'",
      );
    }
    if (!cols.has('expected_total_row_count')) {
      this.db.exec(
        'ALTER TABLE library_subsheet_provisions ADD COLUMN expected_total_row_count INTEGER',
      );
    }
    if (!cols.has('plan_digest')) {
      this.db.exec('ALTER TABLE library_subsheet_provisions ADD COLUMN plan_digest TEXT');
    }
  }

  private mapRow(row: Record<string, unknown>): SubsheetProvisionRecord {
    return {
      id: asStr(row.id),
      accountScope: asStr(row.account_scope),
      directoryId: asStr(row.directory_id),
      jobId: asStr(row.job_id),
      memberId: asStr(row.member_id),
      pageId: asStr(row.page_id),
      masterSpreadsheetId: asStr(row.master_spreadsheet_id),
      masterSheetGid: asInt(row.master_sheet_gid, 0),
      masterRowNumber: asInt(row.master_row_number, 2),
      masterSubColIndex: asInt(row.master_sub_col_index, 0),
      pageUrlSnapshot: asStr(row.page_url_snapshot),
      plannedTitle: asStr(row.planned_title),
      planKind:
        asStr(row.plan_kind) === 'same_name_disambiguated'
          ? 'same_name_disambiguated'
          : 'create_new',
      folderId: asNullableStr(row.folder_id),
      templateId: asNullableStr(row.template_id),
      status: parseProvisionStatus(row.status),
      createdSpreadsheetId: asNullableStr(row.created_spreadsheet_id),
      createdSpreadsheetUrl: asNullableStr(row.created_spreadsheet_url),
      createdSheetGid: asNullableInt(row.created_sheet_gid),
      createdSheetTitle: asNullableStr(row.created_sheet_title),
      masterLinkStatus: parseMasterLinkStatus(row.master_link_status),
      masterCountStatus: parseMasterCountStatus(row.master_count_status),
      expectedTotalRowCount: asNullableInt(row.expected_total_row_count),
      planDigest: asNullableStr(row.plan_digest),
      bindAttemptCount: asInt(row.bind_attempt_count, 0),
      lastError: asNullableStr(row.last_error),
      createdAtMs: asInt(row.created_at_ms, 0),
      updatedAtMs: asInt(row.updated_at_ms, 0),
    };
  }

  /**
   * Startup crash recovery:
   * - Any provision interrupted mid-create (`creating`) transitions to `create_unknown` so restart
   *   NEVER infers success by filename and NEVER creates a duplicate file.
   * - Provisions with known `created_spreadsheet_id` (`created_unbound`, `appended_unbound`,
   *   `binding_unknown`) keep their exact file ID & URL so restart only reconciles/retries binding.
   */
  recoverInterruptedProvisions(nowMs = Date.now()): number {
    const res = this.db
      .prepare(
        `UPDATE library_subsheet_provisions
         SET status = 'create_unknown',
             last_error = COALESCE(last_error, '进程在建表期间重启，结果未知，禁止自动重建，请核对云端文件'),
             updated_at_ms = ?
         WHERE status = 'creating'`,
      )
      .run(nowMs);
    return Number(res.changes);
  }

  upsertProvision(input: {
    readonly id?: string;
    readonly accountScope: string;
    readonly directoryId: string;
    readonly jobId: string;
    readonly memberId: string;
    readonly pageId: string;
    readonly masterSpreadsheetId: string;
    readonly masterSheetGid: number;
    readonly masterRowNumber: number;
    readonly masterSubColIndex: number;
    readonly pageUrlSnapshot: string;
    readonly plannedTitle: string;
    readonly planKind: 'create_new' | 'same_name_disambiguated';
    readonly folderId: string | null;
    readonly templateId: string | null;
    readonly status: QuickImportProvisionStatus;
    readonly createdSpreadsheetId?: string | null;
    readonly createdSpreadsheetUrl?: string | null;
    readonly createdSheetGid?: number | null;
    readonly createdSheetTitle?: string | null;
    readonly masterLinkStatus?: ProvisionMasterLinkStatus;
    readonly masterCountStatus?: ProvisionMasterCountStatus;
    readonly expectedTotalRowCount?: number | null;
    readonly planDigest?: string | null;
    readonly bindAttemptCount?: number;
    readonly lastError?: string | null;
    readonly nowMs?: number;
  }): SubsheetProvisionRecord {
    const now = input.nowMs ?? Date.now();
    const existing = this.getProvisionForMember(input.accountScope, input.jobId, input.memberId);
    const id = existing?.id ?? input.id ?? `prov_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO library_subsheet_provisions (
          id, account_scope, directory_id, job_id, member_id, page_id,
          master_spreadsheet_id, master_sheet_gid, master_row_number, master_sub_col_index,
          page_url_snapshot, planned_title, plan_kind, folder_id, template_id, status,
          created_spreadsheet_id, created_spreadsheet_url, created_sheet_gid, created_sheet_title,
          master_link_status, master_count_status, expected_total_row_count, plan_digest,
          bind_attempt_count, last_error, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_scope, directory_id, page_id, job_id) DO UPDATE SET
          member_id = excluded.member_id,
          master_row_number = excluded.master_row_number,
          master_sub_col_index = excluded.master_sub_col_index,
          planned_title = excluded.planned_title,
          plan_kind = excluded.plan_kind,
          status = excluded.status,
          created_spreadsheet_id = COALESCE(excluded.created_spreadsheet_id, library_subsheet_provisions.created_spreadsheet_id),
          created_spreadsheet_url = COALESCE(excluded.created_spreadsheet_url, library_subsheet_provisions.created_spreadsheet_url),
          created_sheet_gid = COALESCE(excluded.created_sheet_gid, library_subsheet_provisions.created_sheet_gid),
          created_sheet_title = COALESCE(excluded.created_sheet_title, library_subsheet_provisions.created_sheet_title),
          master_link_status = excluded.master_link_status,
          master_count_status = excluded.master_count_status,
          expected_total_row_count = COALESCE(excluded.expected_total_row_count, library_subsheet_provisions.expected_total_row_count),
          plan_digest = COALESCE(excluded.plan_digest, library_subsheet_provisions.plan_digest),
          bind_attempt_count = excluded.bind_attempt_count,
          last_error = excluded.last_error,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        id,
        input.accountScope,
        input.directoryId,
        input.jobId,
        input.memberId,
        input.pageId,
        input.masterSpreadsheetId,
        input.masterSheetGid,
        input.masterRowNumber,
        input.masterSubColIndex,
        input.pageUrlSnapshot,
        input.plannedTitle,
        input.planKind,
        input.folderId,
        input.templateId,
        input.status,
        input.createdSpreadsheetId ?? null,
        input.createdSpreadsheetUrl ?? null,
        input.createdSheetGid ?? null,
        input.createdSheetTitle ?? null,
        input.masterLinkStatus ?? existing?.masterLinkStatus ?? 'pending',
        input.masterCountStatus ?? existing?.masterCountStatus ?? 'pending',
        input.expectedTotalRowCount ?? existing?.expectedTotalRowCount ?? null,
        input.planDigest ?? existing?.planDigest ?? null,
        input.bindAttemptCount ?? 0,
        input.lastError ?? null,
        existing?.createdAtMs ?? now,
        now,
      );
    const saved = this.getProvisionById(id);
    if (!saved) throw Error('PROVISION_UPSERT_FAILED');
    return saved;
  }

  getProvisionById(id: string): SubsheetProvisionRecord | null {
    const row = this.db.prepare('SELECT * FROM library_subsheet_provisions WHERE id = ?').get(id);
    return row ? this.mapRow(row) : null;
  }

  getProvisionForMember(
    accountScope: string,
    jobId: string,
    memberId: string,
  ): SubsheetProvisionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_subsheet_provisions
         WHERE account_scope = ? AND job_id = ? AND member_id = ?
         LIMIT 1`,
      )
      .get(accountScope, jobId, memberId);
    return row ? this.mapRow(row) : null;
  }

  findReusableProvisionForPage(
    accountScope: string,
    directoryId: string,
    pageId: string,
  ): SubsheetProvisionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_subsheet_provisions
         WHERE account_scope = ? AND directory_id = ? AND page_id = ?
           AND status IN ('creating', 'create_unknown', 'created_unbound', 'appended_unbound', 'binding_unknown')
         ORDER BY updated_at_ms DESC
         LIMIT 1`,
      )
      .get(accountScope, directoryId, pageId);
    return row ? this.mapRow(row) : null;
  }

  updateProvision(
    provisionId: string,
    patch: {
      readonly status?: QuickImportProvisionStatus;
      readonly createdSpreadsheetId?: string | null;
      readonly createdSpreadsheetUrl?: string | null;
      readonly createdSheetGid?: number | null;
      readonly createdSheetTitle?: string | null;
      readonly masterLinkStatus?: ProvisionMasterLinkStatus;
      readonly masterCountStatus?: ProvisionMasterCountStatus;
      readonly expectedTotalRowCount?: number | null;
      readonly planDigest?: string | null;
      readonly bindAttemptCount?: number;
      readonly lastError?: string | null;
      readonly nowMs?: number;
    },
  ): SubsheetProvisionRecord | null {
    const existing = this.getProvisionById(provisionId);
    if (!existing) return null;
    const now = patch.nowMs ?? Date.now();
    this.db
      .prepare(
        `UPDATE library_subsheet_provisions
         SET status = ?,
             created_spreadsheet_id = ?,
             created_spreadsheet_url = ?,
             created_sheet_gid = ?,
             created_sheet_title = ?,
             master_link_status = ?,
             master_count_status = ?,
             expected_total_row_count = ?,
             plan_digest = ?,
             bind_attempt_count = ?,
             last_error = ?,
             updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.createdSpreadsheetId !== undefined
          ? patch.createdSpreadsheetId
          : existing.createdSpreadsheetId,
        patch.createdSpreadsheetUrl !== undefined
          ? patch.createdSpreadsheetUrl
          : existing.createdSpreadsheetUrl,
        patch.createdSheetGid !== undefined ? patch.createdSheetGid : existing.createdSheetGid,
        patch.createdSheetTitle !== undefined
          ? patch.createdSheetTitle
          : existing.createdSheetTitle,
        patch.masterLinkStatus ?? existing.masterLinkStatus,
        patch.masterCountStatus ?? existing.masterCountStatus,
        patch.expectedTotalRowCount !== undefined
          ? patch.expectedTotalRowCount
          : existing.expectedTotalRowCount,
        patch.planDigest !== undefined ? patch.planDigest : existing.planDigest,
        patch.bindAttemptCount !== undefined ? patch.bindAttemptCount : existing.bindAttemptCount,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        now,
        provisionId,
      );
    return this.getProvisionById(provisionId);
  }
}
