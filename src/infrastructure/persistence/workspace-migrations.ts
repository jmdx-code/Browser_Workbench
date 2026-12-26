import { backup, type DatabaseSync } from 'node:sqlite';
import { ProductError } from '../../domain/workspace.js';
import { BluestacksRiskLimitSettings } from '../../shared/bluestacks.js';
import { DailyRiskLimitSettingsSchema } from '../../shared/daily-risk-limits.js';
import { applyBaselineSchemaV62 } from './baseline-schema-v62.js';
import {
  ensureColumns,
  parseJsonObject,
  parseWithFallback,
  sqliteTableExists,
  tableColumns,
} from './sqlite-query-helpers.js';
import {
  backfillPostBumpRecordsMigration,
  ensurePostBumpRecordsSchema,
} from '../post-bump-records-store.js';
import { backfillActivityStatsV63, ensureActivityStatsSchema } from '../activity-stats-store.js';
import { formatReadableErrorReason } from '../../shared/automation-errors.js';
export const workspaceSchemaVersion = 67;
const LEGACY_REBUILD_BEFORE_VERSION = 59;
const LEGACY_SINGLETON_TABLES: readonly string[] = [
  'workspace_preferences',
  'scheduler_settings',
  'data_cleanup_settings',
  'material_usage_policy',
  'group_inviter_settings',
  'group_bumper_settings',
  'page_bumper_settings',
  'group_poster_settings',
  'auto_scheduler_settings',
  'google_sheets_config',
  'bluestacks_settings',
  'browser_risk_limit_settings',
];
const LEGACY_DATA_TABLES: readonly string[] = [
  'groups',
  'profile_metadata',
  'profile_launch_bindings',
  'profile_account_cache',
  'bluestacks_folders',
  'bluestacks_instances',
  'bluestacks_daily_actions',
  'account_daily_activity_stats',
  'combinations',
  'combination_versions',
  'resource_table_heads',
  'resource_table_versions',
  'target_list_folders',
  'shared_facebook_groups',
  'group_bumper_pages',
  'group_bumper_comments',
  'group_poster_materials',
  'group_poster_tasks',
  'auto_scheduler_schedules',
  'google_sheet_links',
  'sheet_image_cache',
  'sheet_schedule_items',
  'sheet_record_posts',
  'group_inviter_logs',
  'group_poster_usage',
  'group_bumper_effects',
  'post_bump_records',
  'record_avatar_cache',
  'task_account_likes',
];
const quotedIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;
function schemaTableExists(db: DatabaseSync, schema: 'main' | 'legacy', table: string): boolean {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name=? LIMIT 1`)
      .get(table),
  );
}
function schemaTableColumns(db: DatabaseSync, schema: 'main' | 'legacy', table: string): string[] {
  return db
    .prepare(`PRAGMA ${schema}.table_info(${quotedIdent(table)})`)
    .all()
    .map((c) => String(c.name));
}
function commonQuotedColumns(db: DatabaseSync, table: string): string | null {
  if (!schemaTableExists(db, 'legacy', table) || !schemaTableExists(db, 'main', table)) return null;
  const legacySet = new Set(schemaTableColumns(db, 'legacy', table));
  const common = schemaTableColumns(db, 'main', table).filter((col) => legacySet.has(col));
  return common.length ? common.map(quotedIdent).join(',') : null;
}
function runInSavepoint(db: DatabaseSync, name: string, work: () => boolean): void {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const keep = work();
    if (!keep) db.exec(`ROLLBACK TO ${name}`);
  } catch {
    db.exec(`ROLLBACK TO ${name}`);
  } finally {
    db.exec(`RELEASE ${name}`);
  }
}
function migrateAttachedLegacyTables(db: DatabaseSync): void {
  for (const table of LEGACY_SINGLETON_TABLES) {
    const colsSql = commonQuotedColumns(db, table);
    if (!colsSql) continue;
    const qt = quotedIdent(table);
    runInSavepoint(db, 'sp_copy', () => {
      db.exec(`DELETE FROM main.${qt}`);
      const res = db
        .prepare(`INSERT OR IGNORE INTO main.${qt}(${colsSql}) SELECT ${colsSql} FROM legacy.${qt}`)
        .run();
      return Number(res.changes ?? 0) > 0;
    });
  }
  for (const table of LEGACY_DATA_TABLES) {
    const colsSql = commonQuotedColumns(db, table);
    if (!colsSql) continue;
    const qt = quotedIdent(table);
    runInSavepoint(db, 'sp_copy', () => {
      db.exec(`INSERT OR IGNORE INTO main.${qt}(${colsSql}) SELECT ${colsSql} FROM legacy.${qt}`);
      return true;
    });
  }
  migrateAttachedLegacyLogs(db);
  db.exec(`
    UPDATE main.profile_metadata SET group_id = NULL WHERE group_id IS NOT NULL AND group_id NOT IN (SELECT id FROM main.groups);
    UPDATE main.bluestacks_instances SET folder_id = NULL WHERE folder_id IS NOT NULL AND folder_id NOT IN (SELECT id FROM main.bluestacks_folders);
    DELETE FROM main.combination_versions WHERE combination_id NOT IN (SELECT id FROM main.combinations);
    DELETE FROM main.resource_table_heads WHERE combination_id NOT IN (SELECT id FROM main.combinations);
    DELETE FROM main.resource_table_versions WHERE combination_id NOT IN (SELECT id FROM main.combinations);
  `);
}
function migrateAttachedLegacyLogs(db: DatabaseSync): void {
  const bsNameExpr = `(SELECT COALESCE(NULLIF(TRIM(bs.account_name), ''), NULLIF(TRIM(bs.alias), ''), NULLIF(TRIM(bs.display_name), '')) FROM main.bluestacks_instances bs WHERE bs.id = t.profile_id LIMIT 1)`;
  const cacheNameExpr = `(SELECT NULLIF(TRIM(pac.account_name), '') FROM main.profile_account_cache pac WHERE pac.profile_id = t.profile_id LIMIT 1)`;
  const fallbackNameFor = (acctIdExpr: string) =>
    `COALESCE(${cacheNameExpr}, ${bsNameExpr}, NULLIF(TRIM(${acctIdExpr}), ''), '')`;
  const carrierExpr = `CASE WHEN EXISTS(SELECT 1 FROM main.bluestacks_instances bs WHERE bs.id = t.profile_id) THEN 'bluestacks' ELSE 'browser' END`;
  const pbCols =
    'id, record_type, carrier, status, profile_id, account_id, account_name, group_id, group_name, page_id, page_name, post_id, post_url, liked, comment_text, story_shared, caption_preview, error_reason, source_log_id, created_at';
  if (schemaTableExists(db, 'legacy', 'group_poster_logs')) {
    const pCols = new Set(schemaTableColumns(db, 'legacy', 'group_poster_logs'));
    if (
      pCols.has('id') &&
      pCols.has('profile_id') &&
      pCols.has('group_id') &&
      pCols.has('posted_at')
    ) {
      if (pCols.has('material_id')) {
        runInSavepoint(db, 'sp_legacy_poster_usage', () => {
          db.exec(
            'INSERT OR IGNORE INTO main.group_poster_usage(log_id, profile_id, group_id, material_id, posted_at) SELECT id, profile_id, group_id, material_id, posted_at FROM legacy.group_poster_logs',
          );
          return true;
        });
      }
      runInSavepoint(db, 'sp_legacy_poster_records', () => {
        const acctId = pCols.has('account_id') ? "COALESCE(t.account_id,'')" : "''";
        const fbName = fallbackNameFor(acctId);
        const acctName = pCols.has('account_name')
          ? `COALESCE(NULLIF(TRIM(t.account_name), ''), ${fbName})`
          : fbName;
        const pageId = pCols.has('identity_type')
          ? `CASE WHEN t.identity_type='page' THEN ${acctId} ELSE '' END`
          : "''";
        const pageName = pCols.has('identity_type')
          ? `CASE WHEN t.identity_type='page' THEN ${acctName} ELSE '' END`
          : "''";
        const gName = pCols.has('group_name') ? "COALESCE(t.group_name,'')" : "''";
        const postId = pCols.has('post_id') ? "COALESCE(t.post_id,'')" : "''";
        const postUrl = pCols.has('post_url') ? "COALESCE(t.post_url,'')" : "''";
        const caption = pCols.has('caption_preview') ? "COALESCE(t.caption_preview,'')" : "''";
        db.exec(
          `INSERT OR IGNORE INTO main.post_bump_records(${pbCols}) SELECT 'pbp:'||t.id, 'post', ${carrierExpr}, 'success', t.profile_id, ${acctId}, ${acctName}, COALESCE(t.group_id,''), ${gName}, ${pageId}, ${pageName}, ${postId}, ${postUrl}, 0, NULL, 0, ${caption}, '', t.id, t.posted_at FROM legacy.group_poster_logs t`,
        );
        return true;
      });
    }
  }
  if (schemaTableExists(db, 'legacy', 'group_bumper_logs')) {
    const bCols = new Set(schemaTableColumns(db, 'legacy', 'group_bumper_logs'));
    if (bCols.has('id') && bCols.has('profile_id') && bCols.has('bumped_at')) {
      const groupId = bCols.has('group_id') ? "COALESCE(t.group_id,'')" : "''";
      const pageId = bCols.has('page_id') ? "COALESCE(t.page_id,'')" : "''";
      const postId = bCols.has('post_id') ? "COALESCE(t.post_id,'')" : "''";
      const srcMode = bCols.has('source_mode')
        ? `COALESCE(t.source_mode, CASE WHEN ${groupId}='-' THEN 'page' ELSE 'group' END)`
        : `CASE WHEN ${groupId}='-' THEN 'page' ELSE 'group' END`;
      const acctId = bCols.has('account_id') ? "COALESCE(t.account_id,'')" : "''";
      const liked = bCols.has('liked') ? 'COALESCE(t.liked, 0)' : '0';
      const cmtText = bCols.has('comment_text') ? 't.comment_text' : 'NULL';
      const story = bCols.has('story_shared') ? 'COALESCE(t.story_shared, 0)' : '0';
      runInSavepoint(db, 'sp_legacy_bumper_effects', () => {
        db.exec(
          `INSERT OR IGNORE INTO main.group_bumper_effects(log_id, profile_id, account_id, group_id, page_id, post_id, source_mode, liked, commented, comment_digest, applied_at, story_shared) SELECT t.id, t.profile_id, ${acctId}, ${groupId}, ${pageId}, ${postId}, ${srcMode}, ${liked}, ${cmtText} IS NOT NULL, NULL, t.bumped_at, ${story} FROM legacy.group_bumper_logs t`,
        );
        return true;
      });
      runInSavepoint(db, 'sp_legacy_bumper_records', () => {
        const recType = `CASE WHEN (${srcMode})='page' OR ${groupId}='-' THEN 'page_bump' ELSE 'group_bump' END`;
        const cleanGId = `CASE WHEN ${groupId}='-' THEN '' ELSE ${groupId} END`;
        const gName = bCols.has('group_name') ? "COALESCE(t.group_name,'')" : "''";
        const cleanGName = `CASE WHEN ${groupId}='-' THEN '' ELSE ${gName} END`;
        const pName = bCols.has('page_name') ? "COALESCE(t.page_name,'')" : "''";
        const postUrl = bCols.has('post_url') ? "COALESCE(t.post_url,'')" : "''";
        db.exec(
          `INSERT OR IGNORE INTO main.post_bump_records(${pbCols}) SELECT 'pbb:'||t.id, ${recType}, ${carrierExpr}, 'success', t.profile_id, ${acctId}, ${fallbackNameFor(acctId)}, ${cleanGId}, ${cleanGName}, ${pageId}, ${pName}, ${postId}, ${postUrl}, ${liked}, ${cmtText}, ${story}, '', '', t.id, t.bumped_at FROM legacy.group_bumper_logs t`,
        );
        return true;
      });
    }
  }
}
function rebuildLegacyWorkspaceDbToV62(db: DatabaseSync, backupFile: string | null): void {
  db.exec('PRAGMA foreign_keys=OFF');
  let attached = false;
  if (backupFile) {
    db.exec(`ATTACH DATABASE '${backupFile.replace(/'/g, "''")}' AS legacy`);
    attached = true;
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const objects = db
        .prepare(
          "SELECT type, name FROM main.sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('trigger','view','table') ORDER BY CASE type WHEN 'trigger' THEN 0 WHEN 'view' THEN 1 ELSE 2 END",
        )
        .all() as Array<{ type: string; name: string }>;
      for (const obj of objects) {
        const kind = obj.type === 'trigger' ? 'TRIGGER' : obj.type === 'view' ? 'VIEW' : 'TABLE';
        db.exec(`DROP ${kind} IF EXISTS main.${quotedIdent(obj.name)}`);
      }
      applyBaselineSchemaV62(db);
      ensureActivityStatsSchema(db);
      if (attached) migrateAttachedLegacyTables(db);
      backfillActivityStatsV63(db);
      cleanupW2LegacyArtifactsV64(db);
      migrateDefaultsV65(db);
      if (db.prepare('PRAGMA main.foreign_key_check').all().length)
        throw Error('V65_LEGACY_REBUILD_FOREIGN_KEY_FAILED');
      db.exec(`PRAGMA main.user_version=${workspaceSchemaVersion}; COMMIT`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    if (attached) {
      try {
        db.exec('DETACH DATABASE legacy');
      } catch {}
    }
    db.exec('PRAGMA foreign_keys=ON');
  }
}
const ZOMBIE_TASK_TABLES_SQL = `
  DROP TRIGGER IF EXISTS retain_settlement_notice; DROP TRIGGER IF EXISTS immutable_settlement_notice;
  DROP TRIGGER IF EXISTS retain_browse_intent; DROP TRIGGER IF EXISTS immutable_browse_intent;
  DROP TRIGGER IF EXISTS retain_task_control_receipt; DROP TRIGGER IF EXISTS immutable_task_control_receipt;
  DROP TRIGGER IF EXISTS retain_task_control_binding; DROP TRIGGER IF EXISTS immutable_task_control_binding;
  DROP TRIGGER IF EXISTS retain_task_tab_proof; DROP TRIGGER IF EXISTS immutable_task_tab_proof;
  DROP INDEX IF EXISTS task_tab_state_job; DROP INDEX IF EXISTS task_control_bindings_job;
  DROP TABLE IF EXISTS task_settlement_delivery; DROP TABLE IF EXISTS task_settlement_notices;
  DROP TABLE IF EXISTS task_control_receipts; DROP TABLE IF EXISTS task_control_bindings;
  DROP TABLE IF EXISTS task_tab_state; DROP TABLE IF EXISTS task_tab_ownership; DROP TABLE IF EXISTS task_browse_intents;
`;
function ensureLegacyUpgradeColumns(db: DatabaseSync): void {
  ensureColumns(db, 'workspace_preferences', [
    ['combination_colors', "TEXT NOT NULL DEFAULT '{}'"],
  ]);
  ensureColumns(db, 'combinations', [['deleted_at', 'INTEGER DEFAULT NULL']]);
  ensureColumns(db, 'google_sheet_links', [['daily_schedule_limit', 'INTEGER DEFAULT 0']]);
  ensureColumns(db, 'task_plans', [['close_browser_on_finish', 'INTEGER NOT NULL DEFAULT 0']]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_account_cache(profile_id TEXT PRIMARY KEY, account_state TEXT NOT NULL DEFAULT 'unknown', account_id TEXT, account_name TEXT, avatar_url TEXT, avatar_updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS record_account_avatar ON profile_account_cache(account_id);
    CREATE TABLE IF NOT EXISTS profile_launch_bindings(profile_id TEXT PRIMARY KEY, browser_kind TEXT NOT NULL, executable_path TEXT NOT NULL, user_data_dir TEXT NOT NULL, profile_directory TEXT NOT NULL, browser_name TEXT NOT NULL, window_name TEXT NOT NULL, verified_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS group_poster_usage(log_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, group_id TEXT NOT NULL, material_id TEXT NOT NULL, posted_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS group_poster_usage_lookup ON group_poster_usage(group_id, material_id); CREATE INDEX IF NOT EXISTS group_poster_usage_day ON group_poster_usage(profile_id, posted_at);
    CREATE TABLE IF NOT EXISTS group_bumper_effects(log_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL, group_id TEXT NOT NULL, page_id TEXT NOT NULL, post_id TEXT NOT NULL, source_mode TEXT NOT NULL DEFAULT 'group', liked INTEGER NOT NULL DEFAULT 0, commented INTEGER NOT NULL DEFAULT 0, comment_digest TEXT, applied_at INTEGER NOT NULL, story_shared INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS group_bumper_effects_post ON group_bumper_effects(post_id); CREATE INDEX IF NOT EXISTS group_bumper_effects_day ON group_bumper_effects(account_id, source_mode, applied_at); CREATE INDEX IF NOT EXISTS group_bumper_effects_week ON group_bumper_effects(source_mode, applied_at);
  `);
  ensureColumns(db, 'group_bumper_effects', [['story_shared', 'INTEGER NOT NULL DEFAULT 0']]);
}
function retireLegacyLogTables(db: DatabaseSync): void {
  if (sqliteTableExists(db, 'group_poster_logs'))
    db.exec(
      'INSERT OR IGNORE INTO group_poster_usage(log_id, profile_id, group_id, material_id, posted_at) SELECT id, profile_id, group_id, material_id, posted_at FROM group_poster_logs;',
    );
  if (sqliteTableExists(db, 'group_bumper_logs')) {
    const cols = tableColumns(db, 'group_bumper_logs');
    const src = cols.has('source_mode')
      ? "COALESCE(source_mode, CASE WHEN group_id='-' THEN 'page' ELSE 'group' END)"
      : "CASE WHEN group_id='-' THEN 'page' ELSE 'group' END";
    const story = cols.has('story_shared') ? 'COALESCE(story_shared, 0)' : '0';
    db.exec(
      `INSERT OR IGNORE INTO group_bumper_effects(log_id, profile_id, account_id, group_id, page_id, post_id, source_mode, liked, commented, comment_digest, applied_at, story_shared) SELECT id, profile_id, account_id, group_id, page_id, post_id, ${src}, liked, comment_text IS NOT NULL, NULL, bumped_at, ${story} FROM group_bumper_logs;`,
    );
  }
  backfillPostBumpRecordsMigration(db);
  db.exec(`
    DROP TRIGGER IF EXISTS bumper_effect_insert; DROP TRIGGER IF EXISTS bumper_effect_update; DROP TRIGGER IF EXISTS poster_usage_insert;
    DROP TABLE IF EXISTS group_poster_logs; DROP TABLE IF EXISTS group_bumper_logs;
  `);
}
export function cleanupW2LegacyArtifactsV64(db: DatabaseSync): void {
  const now = Date.now();
  const isLeakedExpr = (col: string) =>
    `(json_valid(${col}) AND (` +
    `json_extract(${col}, '$.name') LIKE '单项测试：%' OR ` +
    `json_extract(${col}, '$.name') LIKE '单项测试:%' OR ` +
    `json_extract(${col}, '$.name') LIKE '单项测试 · %' OR ` +
    `json_extract(${col}, '$.name') = '排班快捷' OR ` +
    `json_extract(${col}, '$.name') LIKE '排班 · %' OR ` +
    `json_extract(${col}, '$.note') LIKE '单项测试工作台：%'` +
    `))`;
  if (sqliteTableExists(db, 'combinations') && sqliteTableExists(db, 'combination_versions')) {
    const leakedRows = db
      .prepare(
        `SELECT DISTINCT combination_id AS id FROM combination_versions WHERE ${isLeakedExpr('body')}
         UNION
         SELECT id FROM combinations WHERE draft IS NOT NULL AND ${isLeakedExpr('draft')}`,
      )
      .all() as Array<{ id: string }>;
    if (leakedRows.length > 0) {
      const delUnusedVersions = db.prepare(
        `DELETE FROM combination_versions
         WHERE combination_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM task_plans p
             WHERE p.combination_id = combination_versions.combination_id
               AND p.version = combination_versions.version
           )`,
      );
      const canHardDeleteCombo = db.prepare(
        `SELECT 1 FROM combinations c
         WHERE c.id = ?
           AND NOT EXISTS (SELECT 1 FROM combination_versions cv WHERE cv.combination_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM resource_table_heads rth WHERE rth.combination_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM resource_table_versions rtv WHERE rtv.combination_id = c.id)
         LIMIT 1`,
      );
      const hardDeleteCombo = db.prepare('DELETE FROM combinations WHERE id = ?');
      const softDeleteCombo = db.prepare(
        'UPDATE combinations SET deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ?',
      );
      for (const { id } of leakedRows) {
        delUnusedVersions.run(id);
        if (canHardDeleteCombo.get(id)) hardDeleteCombo.run(id);
        else softDeleteCombo.run(now, now, id);
      }
    }
    db.exec(`
      DELETE FROM combination_versions WHERE combination_id NOT IN (SELECT id FROM combinations);
      DELETE FROM resource_table_heads WHERE combination_id NOT IN (SELECT id FROM combinations);
    `);
  }
  if (sqliteTableExists(db, 'task_steps') && sqliteTableExists(db, 'task_plans')) {
    const zombies = db
      .prepare(
        `SELECT s.id, s.status, json_extract(s.spec, '$.type') AS step_type,
                COALESCE(NULLIF(p.reason, ''), CASE WHEN p.state = 'FAILED' THEN 'TASK_FAILED' ELSE 'USER_STOP' END) AS plan_reason,
                p.updated_at AS plan_updated_at
         FROM task_steps s
         JOIN task_plans p ON p.id = s.job_id
         WHERE p.state IN ('FAILED', 'STOPPED', 'COMPLETED')
           AND s.status IN ('ACTIVE', 'PENDING')`,
      )
      .all() as Array<{
      id: string;
      status: string;
      step_type: string | null;
      plan_reason: string;
      plan_updated_at: number | null;
    }>;
    if (zombies.length > 0) {
      const upd = db.prepare('UPDATE task_steps SET status = ?, outcome = ? WHERE id = ?');
      for (const z of zombies) {
        const endedAt = Math.max(0, Math.floor(Number(z.plan_updated_at) || now));
        if (z.status === 'ACTIVE') {
          const isPost = z.step_type === 'post';
          const outcome = JSON.stringify({
            version: 1,
            kind: 'FAILED',
            reason: String(z.plan_reason || 'USER_STOP').slice(0, 200),
            endedAt,
            submissionPhase: isPost ? 'UNKNOWN' : 'NOT_APPLICABLE',
            businessResult: isPost ? 'UNKNOWN' : 'NOT_APPLICABLE',
          });
          upd.run('FAILED', outcome, z.id);
        } else {
          const outcome = JSON.stringify({
            version: 1,
            kind: 'SKIPPED',
            reason: 'FEATURE_UNAVAILABLE',
            endedAt,
          });
          upd.run('SKIPPED', outcome, z.id);
        }
      }
    }
  }
}
const V65_RISK_LIMIT_GLOBALS = {
  dailyMaxTotalActions: 200,
  dailyMaxBumps: 50,
  dailyMaxPosts: 50,
  dailyMaxInvites: 300,
  dailyMaxActiveLikes: 50,
  dailyMaxStoryShares: 5,
} as const;
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const upgradeShareToStoryProb = (
  obj: Record<string, unknown>,
): { next: Record<string, unknown>; changed: boolean } => {
  const cur = obj.shareToStoryProbability;
  return cur === undefined || cur === null || cur === 0
    ? { next: { ...obj, shareToStoryProbability: 10 }, changed: true }
    : { next: obj, changed: false };
};
export function migrateDefaultsV65(db: DatabaseSync): void {
  if (sqliteTableExists(db, 'browser_risk_limit_settings')) {
    const row = db.prepare('SELECT body FROM browser_risk_limit_settings WHERE id = 1').get() as
      { body?: unknown } | undefined;
    if (row) {
      const merged: Record<string, unknown> = {
        ...parseJsonObject(row.body),
        ...V65_RISK_LIMIT_GLOBALS,
      };
      const next = parseWithFallback<Record<string, unknown>>(
        () => DailyRiskLimitSettingsSchema.parse(merged),
        merged,
      );
      db.prepare('UPDATE browser_risk_limit_settings SET body = ? WHERE id = 1').run(
        JSON.stringify(next),
      );
    }
  }
  if (sqliteTableExists(db, 'bluestacks_settings')) {
    ensureColumns(db, 'bluestacks_settings', [
      ['inviter_settings', "TEXT NOT NULL DEFAULT '{}'"],
      ['poster_settings', "TEXT NOT NULL DEFAULT '{}'"],
    ]);
    const row = db
      .prepare(
        'SELECT bumper_settings, page_bumper_settings, risk_limit_settings FROM bluestacks_settings WHERE id = 1',
      )
      .get() as
      | {
          bumper_settings?: unknown;
          page_bumper_settings?: unknown;
          risk_limit_settings?: unknown;
        }
      | undefined;
    if (row) {
      const mergedRisk: Record<string, unknown> = {
        ...parseJsonObject(row.risk_limit_settings),
        ...V65_RISK_LIMIT_GLOBALS,
      };
      const nextRisk = parseWithFallback<Record<string, unknown>>(
        () => BluestacksRiskLimitSettings.parse(mergedRisk),
        mergedRisk,
      );
      const nextBumper = upgradeShareToStoryProb(parseJsonObject(row.bumper_settings)).next;
      const nextPageBumper = upgradeShareToStoryProb(
        parseJsonObject(row.page_bumper_settings),
      ).next;
      db.prepare(
        'UPDATE bluestacks_settings SET bumper_settings = ?, page_bumper_settings = ?, risk_limit_settings = ? WHERE id = 1',
      ).run(JSON.stringify(nextBumper), JSON.stringify(nextPageBumper), JSON.stringify(nextRisk));
    }
  }
  if (sqliteTableExists(db, 'group_inviter_settings')) {
    db.prepare('UPDATE group_inviter_settings SET invites_per_group = 50 WHERE id = 1').run();
  }
  const upgradeSingletonBumper = (
    table: 'group_bumper_settings' | 'page_bumper_settings',
    col: string,
  ) => {
    if (!sqliteTableExists(db, table)) return;
    const row = db.prepare(`SELECT ${col} FROM ${table} WHERE id = 1`).get() as
      Record<string, unknown> | undefined;
    if (!row) return;
    const { next, changed } = upgradeShareToStoryProb(parseJsonObject(row[col]));
    if (changed)
      db.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = 1`).run(JSON.stringify(next));
  };
  upgradeSingletonBumper('group_bumper_settings', 'body');
  upgradeSingletonBumper('page_bumper_settings', 'value');
  if (sqliteTableExists(db, 'google_sheet_links')) {
    const rows = db
      .prepare("SELECT id, config_json FROM google_sheet_links WHERE kind = 'post_records'")
      .all() as Array<{ id?: unknown; config_json?: unknown }>;
    const upd = db.prepare('UPDATE google_sheet_links SET config_json = ? WHERE id = ?');
    for (const r of rows) {
      const id = typeof r.id === 'string' ? r.id : '';
      if (!id) continue;
      const cfg = parseJsonObject(r.config_json);
      const rawBumper = isPlainRecord(cfg.bumperSettings) ? cfg.bumperSettings : {};
      const bumperUp = upgradeShareToStoryProb(rawBumper);
      let changed = !isPlainRecord(cfg.bumperSettings) || bumperUp.changed;
      const nextCfg: Record<string, unknown> = { ...cfg, bumperSettings: bumperUp.next };
      if (isPlainRecord(cfg.pageBumperSettings)) {
        const pageUp = upgradeShareToStoryProb(cfg.pageBumperSettings);
        if (pageUp.changed) {
          nextCfg.pageBumperSettings = pageUp.next;
          changed = true;
        }
      }
      if (changed) upd.run(JSON.stringify(nextCfg), id);
    }
  }
}
export async function initializeOrMigrateWorkspaceDb(
  db: DatabaseSync,
  file: string,
  existed: boolean,
  onProgress?: (completed: number, total: number) => void,
): Promise<number> {
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof version !== 'number' || version > workspaceSchemaVersion)
    throw new ProductError('DATABASE_VERSION_TOO_NEW', '数据库版本不兼容，已停止打开', 409);
  let backupFile: string | null = null;
  if (existed && version < workspaceSchemaVersion) {
    onProgress?.(0, 0);
    backupFile = `${file}.before-v${workspaceSchemaVersion}-${Date.now()}.sqlite`;
    await backup(db, backupFile);
  }
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch {}
  if (version > 0 && version < LEGACY_REBUILD_BEFORE_VERSION) {
    rebuildLegacyWorkspaceDbToV62(db, backupFile);
    return version;
  }
  if (version === 0 || version < workspaceSchemaVersion) {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    try {
      if (version === 0) {
        applyBaselineSchemaV62(db);
        ensureActivityStatsSchema(db);
        migrateDefaultsV65(db);
        unifyBumperConfigsAndCommentsV67(db);
        if (db.prepare('PRAGMA foreign_key_check').all().length)
          throw Error('BASELINE_SCHEMA_FOREIGN_KEY_FAILED');
      } else {
        ensurePostBumpRecordsSchema(db);
        ensureLegacyUpgradeColumns(db);
        if (version < 61) db.exec(ZOMBIE_TASK_TABLES_SQL);
        if (version < 62) retireLegacyLogTables(db);
        if (version < 63) backfillActivityStatsV63(db);
        else ensureActivityStatsSchema(db);
        if (version < 64) cleanupW2LegacyArtifactsV64(db);
        if (version < 65) migrateDefaultsV65(db);
        if (version < 66) deduplicatePostBumpRecordsV66(db);
        if (version < 67) unifyBumperConfigsAndCommentsV67(db);
        if (db.prepare('PRAGMA foreign_key_check').all().length)
          throw Error('V67_UPGRADE_FOREIGN_KEY_FAILED');
      }
      db.exec(`PRAGMA user_version=${workspaceSchemaVersion}; COMMIT`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      db.exec('PRAGMA foreign_keys=ON');
    }
  }
  return version;
}

type V66PostBumpSuccessRow = {
  id: string;
  carrier: string;
  profile_id: string;
  account_id: string;
  group_id: string;
  group_name: string;
  page_id: string;
  page_name: string;
  post_id: string;
  post_url: string;
  created_at: number;
};

type V66PostBumpFailedRow = {
  id: string;
  record_type: string;
  carrier: string;
  profile_id: string;
  group_id: string;
  error_reason: string;
  created_at: number;
};

const isRealPostIdV66 = (raw: string): boolean => {
  const t = raw.trim();
  if (!t || t === 'pending_approval' || t.startsWith('pending-')) return false;
  return /^(?:\d{1,30}|pfbid[A-Za-z0-9]+)$/i.test(t);
};

export function deduplicatePostBumpRecordsV66(db: DatabaseSync): void {
  if (!sqliteTableExists(db, 'post_bump_records')) return;

  const errorRows = db
    .prepare("SELECT id, error_reason FROM post_bump_records WHERE error_reason <> ''")
    .all() as Array<{ id?: unknown; error_reason?: unknown }>;
  const updErrStmt = db.prepare('UPDATE post_bump_records SET error_reason = ? WHERE id = ?');
  for (const row of errorRows) {
    const id = typeof row.id === 'string' ? row.id : '';
    const raw = typeof row.error_reason === 'string' ? row.error_reason : '';
    if (!id || !raw) continue;
    const cleaned = formatReadableErrorReason(raw, 120);
    if (cleaned !== raw) updErrStmt.run(cleaned, id);
  }

  const authRows = db
    .prepare(
      "SELECT id, carrier, profile_id, account_id, group_id, group_name, page_id, page_name, post_id, post_url, created_at FROM post_bump_records WHERE record_type='post' AND status='success' AND source_log_id IS NOT NULL ORDER BY created_at ASC, id ASC",
    )
    .all() as V66PostBumpSuccessRow[];
  const orphanRows = db
    .prepare(
      "SELECT id, carrier, profile_id, account_id, group_id, group_name, page_id, page_name, post_id, post_url, created_at FROM post_bump_records WHERE record_type='post' AND status='success' AND source_log_id IS NULL ORDER BY created_at ASC, id ASC",
    )
    .all() as V66PostBumpSuccessRow[];

  const updAuthStmt = db.prepare(
    'UPDATE post_bump_records SET page_id=?, page_name=?, group_name=?, post_url=? WHERE id=?',
  );
  const delStmt = db.prepare('DELETE FROM post_bump_records WHERE id=?');

  for (const o of orphanRows) {
    let bestP: V66PostBumpSuccessRow | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const p of authRows) {
      if (p.carrier !== o.carrier || p.profile_id !== o.profile_id) continue;
      const delta = Math.abs(p.created_at - o.created_at);
      if (delta > 2000) continue;
      const targetMatches =
        p.group_id === o.group_id ||
        (o.group_id === '' &&
          (p.group_id === '' ||
            (p.account_id !== '' && p.group_id === p.account_id) ||
            (o.page_id !== '' && p.group_id === o.page_id)));
      if (!targetMatches) continue;
      if (
        isRealPostIdV66(p.post_id) &&
        isRealPostIdV66(o.post_id) &&
        p.post_id.trim() !== o.post_id.trim()
      ) {
        continue;
      }
      if (delta < bestDelta) {
        bestDelta = delta;
        bestP = p;
      }
    }
    if (!bestP) continue;
    let changed = false;
    if (!bestP.page_id.trim() && o.page_id.trim()) {
      bestP.page_id = o.page_id.trim();
      changed = true;
    }
    if (!bestP.page_name.trim() && o.page_name.trim()) {
      bestP.page_name = o.page_name.trim();
      changed = true;
    }
    if (!bestP.group_name.trim() && o.group_name.trim()) {
      bestP.group_name = o.group_name.trim();
      changed = true;
    }
    if (
      (!bestP.post_url.trim() || /\/share\/1/i.test(bestP.post_url)) &&
      o.post_url.trim() &&
      !/\/share\/1/i.test(o.post_url)
    ) {
      bestP.post_url = o.post_url.trim();
      changed = true;
    }
    if (changed) {
      updAuthStmt.run(bestP.page_id, bestP.page_name, bestP.group_name, bestP.post_url, bestP.id);
    }
    delStmt.run(o.id);
  }

  const failedRows = db
    .prepare(
      "SELECT id, record_type, carrier, profile_id, group_id, error_reason, created_at FROM post_bump_records WHERE status='failed' ORDER BY created_at ASC, id ASC",
    )
    .all() as V66PostBumpFailedRow[];
  const groups = new Map<string, V66PostBumpFailedRow[]>();
  for (const r of failedRows) {
    const key = `${r.record_type}\0${r.carrier}\0${r.profile_id}\0${r.error_reason}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(r);
    else groups.set(key, [r]);
  }
  for (const bucket of groups.values()) {
    const clusters: V66PostBumpFailedRow[][] = [];
    for (const row of bucket) {
      const last = clusters[clusters.length - 1];
      const anchor = last?.[0];
      if (last && anchor && Math.abs(row.created_at - anchor.created_at) <= 2000) {
        last.push(row);
      } else {
        clusters.push([row]);
      }
    }
    for (const cluster of clusters) {
      if (cluster.length <= 1) continue;
      const sorted = [...cluster].sort((a, b) => {
        const aGroup = a.group_id.trim() ? 0 : 1;
        const bGroup = b.group_id.trim() ? 0 : 1;
        if (aGroup !== bGroup) return aGroup - bGroup;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const keeper = sorted[0];
      if (!keeper) continue;
      for (const item of sorted.slice(1)) {
        delStmt.run(item.id);
      }
    }
  }
}

function stripDailyMaxBumpKey(obj: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  if (!('dailyMaxLikesPerAccount' in obj)) return { next: obj, changed: false };
  const next = { ...obj };
  delete next.dailyMaxLikesPerAccount;
  return { next, changed: true };
}

export function unifyBumperConfigsAndCommentsV67(db: DatabaseSync): void {
  if (sqliteTableExists(db, 'group_bumper_comments')) {
    const existingGroupTexts = new Set(
      (
        db
          .prepare("SELECT comment_text FROM group_bumper_comments WHERE scope = 'group'")
          .all() as Array<{ comment_text?: unknown }>
      )
        .map((r) => (typeof r.comment_text === 'string' ? r.comment_text : ''))
        .filter(Boolean),
    );
    const pageRows = db
      .prepare(
        "SELECT id, comment_text FROM group_bumper_comments WHERE scope = 'page' ORDER BY created_at ASC, id ASC",
      )
      .all() as Array<{ id?: unknown; comment_text?: unknown }>;
    const moveStmt = db.prepare("UPDATE group_bumper_comments SET scope = 'group' WHERE id = ?");
    const delStmt = db.prepare('DELETE FROM group_bumper_comments WHERE id = ?');
    for (const row of pageRows) {
      const id = typeof row.id === 'string' ? row.id : '';
      const text = typeof row.comment_text === 'string' ? row.comment_text : '';
      if (!id) continue;
      if (text && !existingGroupTexts.has(text)) {
        moveStmt.run(id);
        existingGroupTexts.add(text);
      } else {
        delStmt.run(id);
      }
    }
  }

  let unifiedBrowserBodyJson: string | null = null;
  if (sqliteTableExists(db, 'group_bumper_settings')) {
    const row = db.prepare('SELECT body FROM group_bumper_settings WHERE id = 1').get() as
      { body?: unknown } | undefined;
    if (row) {
      const { next, changed } = stripDailyMaxBumpKey(parseJsonObject(row.body));
      unifiedBrowserBodyJson = JSON.stringify(next);
      if (changed) {
        db.prepare('UPDATE group_bumper_settings SET body = ? WHERE id = 1').run(
          unifiedBrowserBodyJson,
        );
      }
    }
  }
  if (sqliteTableExists(db, 'page_bumper_settings') && unifiedBrowserBodyJson) {
    db.prepare('UPDATE page_bumper_settings SET value = ?, updated_at = ? WHERE id = 1').run(
      unifiedBrowserBodyJson,
      Date.now(),
    );
  }

  if (sqliteTableExists(db, 'bluestacks_settings')) {
    const row = db
      .prepare('SELECT bumper_settings, page_bumper_settings FROM bluestacks_settings WHERE id = 1')
      .get() as { bumper_settings?: unknown; page_bumper_settings?: unknown } | undefined;
    if (row) {
      const { next } = stripDailyMaxBumpKey(parseJsonObject(row.bumper_settings));
      const unifiedBsJson = JSON.stringify(next);
      if (
        unifiedBsJson !== String(row.bumper_settings ?? '') ||
        unifiedBsJson !== String(row.page_bumper_settings ?? '')
      ) {
        db.prepare(
          'UPDATE bluestacks_settings SET bumper_settings = ?, page_bumper_settings = ? WHERE id = 1',
        ).run(unifiedBsJson, unifiedBsJson);
      }
    }
  }

  if (sqliteTableExists(db, 'google_sheet_links')) {
    const rows = db
      .prepare("SELECT id, config_json FROM google_sheet_links WHERE kind = 'post_records'")
      .all() as Array<{ id?: unknown; config_json?: unknown }>;
    const updStmt = db.prepare('UPDATE google_sheet_links SET config_json = ? WHERE id = ?');
    for (const r of rows) {
      const id = typeof r.id === 'string' ? r.id : '';
      if (!id) continue;
      const cfg = parseJsonObject(r.config_json);
      let changed = false;
      const nextCfg: Record<string, unknown> = { ...cfg };

      if (isPlainRecord(cfg.bumperSettings)) {
        const cleaned = stripDailyMaxBumpKey(cfg.bumperSettings);
        if (cleaned.changed) {
          nextCfg.bumperSettings = cleaned.next;
          changed = true;
        }
      }

      const useSep = cfg.useSeparatePageComments === true;
      if (useSep && Array.isArray(cfg.pageCommentPool)) {
        const basePool = Array.isArray(cfg.commentPool)
          ? cfg.commentPool.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : [];
        const seen = new Set(basePool);
        for (const raw of cfg.pageCommentPool) {
          if (typeof raw !== 'string') continue;
          const trimmed = raw.trim();
          if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            basePool.push(trimmed);
          }
        }
        nextCfg.commentPool = basePool;
        changed = true;
      }

      for (const legacyKey of [
        'pageBumperSettings',
        'useSeparatePageComments',
        'pageCommentPool',
      ] as const) {
        if (legacyKey in nextCfg) {
          delete nextCfg[legacyKey];
          changed = true;
        }
      }

      if (changed) {
        updStmt.run(JSON.stringify(nextCfg), id);
      }
    }
  }
}
