import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ProductError } from '../domain/workspace.js';
import * as BS from '../shared/bluestacks.js';
import { aggregateDailyUsageOverview } from '../shared/daily-risk-limits.js';
import {
  BumperSettings,
  isLocalAvatar,
  type BumperComment,
  type BumperLog,
  type BumperScope,
  type BumperTarget,
} from '../shared/group-bumper.js';
import * as Q from './persistence/sqlite-query-helpers.js';
import {
  createDefaultSecretProtector,
  isEncryptedSecret,
  type SecretProtector,
} from './secret-protector.js';
import { ensurePostBumpRecordsSchema } from './post-bump-records-store.js';
import { saveRecordAvatar } from './record-avatar-store.js';
import { transaction } from './sqlite-transaction.js';
import {
  BumperLogInputSchema,
  ensureBumperCommentsSchema,
  listBumperCommentsFromDb,
  pickBumperCommentFromDb,
  queryBumperEligibilityCounts,
  recordBumpEntryInDb,
} from './stores/bumper-comments-helper.js';
import { ensureBumperEffectsSchema } from './group-bumper-store.js';
import {
  ensureTargetLibrarySchema,
  SqliteTargetLibraryRepository,
} from './target-library-store.js';
export function deterministicBluestacksId(instanceKey: string): string {
  const b = Uint8Array.from(
    createHash('sha256')
      .update('workbench-bluestacks-instance:' + instanceKey.trim())
      .digest()
      .subarray(0, 16),
  );
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
export interface DiscoveredInstanceRecord {
  instanceKey: string;
  displayName: string;
  adbPort: number;
  fbWidth: number;
  fbHeight: number;
  online: boolean;
  fbLiteInstalled: boolean | null;
  androidSdk?: number | null;
  fbLiteVersion?: string | null;
}
export interface BluestacksSavedSettings {
  installDir: string | null;
  confPath: string | null;
  apkPath: string | null;
  bumperSettings: BumperSettings;
  pageBumperSettings: BumperSettings;
  riskLimitSettings: BS.BluestacksRiskLimitSettings;
  inviterSettings: BS.BluestacksInviterSettings;
  posterSettings: BS.BluestacksPosterSettings;
}
const DEFAULT_BUMPER = BumperSettings.parse({
  searchMode: 'page_group_feed',
  maxConcurrentProfiles: 4,
});
function initBluestacksSchema(db: DatabaseSync): void {
  ensureTargetLibrarySchema(db);
  ensurePostBumpRecordsSchema(db);
  ensureBumperEffectsSchema(db);
  ensureBumperCommentsSchema(db);
  Q.ensureRecordAvatarSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bluestacks_folders( id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, sort_order INTEGER NOT NULL );
    CREATE TABLE IF NOT EXISTS bluestacks_instances( id TEXT PRIMARY KEY, instance_key TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, alias TEXT, folder_id TEXT REFERENCES bluestacks_folders(id) ON DELETE SET NULL, sort_order INTEGER NOT NULL DEFAULT 0, adb_port INTEGER NOT NULL DEFAULT 5555, fb_width INTEGER NOT NULL DEFAULT 900, fb_height INTEGER NOT NULL DEFAULT 1600, fb_lite_installed INTEGER, account_state TEXT NOT NULL DEFAULT 'unknown' CHECK(account_state IN ('unknown','logged-in','logged-out','missing-app','restricted','verification')), account_id TEXT NOT NULL DEFAULT '', account_name TEXT NOT NULL DEFAULT '', avatar_url TEXT, last_status TEXT, updated_at INTEGER NOT NULL, identity_type TEXT NOT NULL DEFAULT 'unknown', numeric_account_id TEXT NOT NULL DEFAULT '', managed_identities_json TEXT NOT NULL DEFAULT '[]', android_sdk INTEGER, fb_lite_version TEXT );
    CREATE INDEX IF NOT EXISTS idx_bluestacks_instances_folder_order ON bluestacks_instances(folder_id, sort_order, instance_key);
    CREATE TABLE IF NOT EXISTS bluestacks_settings( id INTEGER PRIMARY KEY CHECK(id=1), install_dir TEXT, conf_path TEXT, apk_path TEXT, bumper_settings TEXT NOT NULL DEFAULT '{}', page_bumper_settings TEXT NOT NULL DEFAULT '{}', risk_limit_settings TEXT NOT NULL DEFAULT '{}', inviter_settings TEXT NOT NULL DEFAULT '{}', poster_settings TEXT NOT NULL DEFAULT '{}' );
    CREATE TABLE IF NOT EXISTS bluestacks_daily_actions( ymd TEXT NOT NULL, instance_id TEXT NOT NULL, active_likes INTEGER NOT NULL DEFAULT 0, active_actions INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(ymd, instance_id) );
    CREATE TABLE IF NOT EXISTS bluestacks_login_accounts(
      instance_id TEXT PRIMARY KEY REFERENCES bluestacks_instances(id) ON DELETE CASCADE,
      account TEXT NOT NULL DEFAULT '',
      password_enc TEXT NOT NULL DEFAULT '',
      totp_secret_enc TEXT NOT NULL DEFAULT '',
      last_login_status TEXT NOT NULL DEFAULT 'idle' CHECK(last_login_status IN ('idle','running','succeeded','skipped','verification','restricted','failed','stopped')),
      last_login_error TEXT,
      last_logged_in_account TEXT NOT NULL DEFAULT '',
      last_attempt_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO bluestacks_settings(id, install_dir, conf_path, bumper_settings) VALUES(1, NULL, NULL, '{}');
  `);
  Q.ensureColumns(db, 'bluestacks_settings', [
    ['page_bumper_settings', "TEXT NOT NULL DEFAULT '{}'"],
    ['apk_path', 'TEXT'],
    ['risk_limit_settings', "TEXT NOT NULL DEFAULT '{}'"],
    ['inviter_settings', "TEXT NOT NULL DEFAULT '{}'"],
    ['poster_settings', "TEXT NOT NULL DEFAULT '{}'"],
  ]);
  Q.ensureColumns(db, 'bluestacks_daily_actions', [
    ['story_shares', 'INTEGER NOT NULL DEFAULT 0'],
    ['group_joins', 'INTEGER NOT NULL DEFAULT 0'],
  ]);
  const tableSqlRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bluestacks_instances'")
    .get();
  const tableSql = String(tableSqlRow?.sql ?? '');
  if (tableSql && !tableSql.includes("'restricted'")) {
    const cols = Q.tableColumns(db, 'bluestacks_instances');
    transaction(db, () => {
      db.exec(`
        CREATE TABLE bluestacks_instances_v2( id TEXT PRIMARY KEY, instance_key TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, alias TEXT, folder_id TEXT REFERENCES bluestacks_folders(id) ON DELETE SET NULL, sort_order INTEGER NOT NULL DEFAULT 0, adb_port INTEGER NOT NULL DEFAULT 5555, fb_width INTEGER NOT NULL DEFAULT 900, fb_height INTEGER NOT NULL DEFAULT 1600, fb_lite_installed INTEGER, account_state TEXT NOT NULL DEFAULT 'unknown' CHECK(account_state IN ('unknown','logged-in','logged-out','missing-app','restricted','verification')), account_id TEXT NOT NULL DEFAULT '', account_name TEXT NOT NULL DEFAULT '', avatar_url TEXT, last_status TEXT, updated_at INTEGER NOT NULL, identity_type TEXT NOT NULL DEFAULT 'unknown', numeric_account_id TEXT NOT NULL DEFAULT '', managed_identities_json TEXT NOT NULL DEFAULT '[]', android_sdk INTEGER, fb_lite_version TEXT );
        INSERT INTO bluestacks_instances_v2( id, instance_key, display_name, alias, folder_id, sort_order, adb_port, fb_width, fb_height, fb_lite_installed, account_state, account_id, account_name, avatar_url, last_status, updated_at, identity_type, numeric_account_id, managed_identities_json, android_sdk, fb_lite_version )
        SELECT id, instance_key, display_name, alias, folder_id, sort_order, adb_port, fb_width, fb_height, fb_lite_installed, account_state, account_id, account_name, avatar_url, last_status, updated_at, ${cols.has('identity_type') ? 'identity_type' : "'unknown'"}, ${cols.has('numeric_account_id') ? 'numeric_account_id' : "''"}, ${cols.has('managed_identities_json') ? 'managed_identities_json' : "'[]'"}, ${cols.has('android_sdk') ? 'android_sdk' : 'NULL'}, ${cols.has('fb_lite_version') ? 'fb_lite_version' : 'NULL'} FROM bluestacks_instances;
        DROP TABLE bluestacks_instances;
        ALTER TABLE bluestacks_instances_v2 RENAME TO bluestacks_instances;
        CREATE INDEX IF NOT EXISTS idx_bluestacks_instances_folder_order ON bluestacks_instances(folder_id, sort_order, instance_key);
      `);
    });
  } else {
    Q.ensureColumns(db, 'bluestacks_instances', [
      ['identity_type', "TEXT NOT NULL DEFAULT 'unknown'"],
      ['numeric_account_id', "TEXT NOT NULL DEFAULT ''"],
      ['managed_identities_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['android_sdk', 'INTEGER'],
      ['fb_lite_version', 'TEXT'],
    ]);
  }
  for (const r of Q.allRows(
    db,
    "SELECT id,display_name,instance_key,account_id,numeric_account_id FROM bluestacks_instances WHERE account_id LIKE '%(%)'",
  ))
    if (isCompositeRowAcc(Q.s(r.account_id), r))
      Q.run(
        db,
        'UPDATE bluestacks_instances SET account_id=? WHERE id=?',
        Q.s(r.numeric_account_id).trim(),
        Q.s(r.id),
      );
  for (const r of Q.allRows(
    db,
    "SELECT id,account_name FROM bluestacks_instances WHERE account_name <> ''",
  ))
    if (BS.isProfileMenuSubtitlePlaceholder(Q.s(r.account_name)))
      Q.run(db, "UPDATE bluestacks_instances SET account_name='' WHERE id=?", Q.s(r.id));
}
const isCompositeRowAcc = (raw: string, r: Record<string, unknown>) =>
  BS.isCompositePlaceholderBsAccountId(raw, Q.s(r.display_name), Q.s(r.instance_key));
function mapInstanceRow(r: Record<string, unknown>, online = false): BS.BluestacksInstance {
  const adbPort = Q.n(r.adb_port, 5555),
    rawSdk = Number(r.android_sdk),
    rawIds = Q.s(r.managed_identities_json).trim(),
    parsedIds = rawIds
      ? Q.parseWithFallback(
          () => z.array(BS.BluestacksManagedIdentitySchema).safeParse(JSON.parse(rawIds)),
          null,
        )
      : null,
    rawAccId = Q.s(r.account_id).trim(),
    rawAccName = Q.s(r.account_name).trim(),
    cleanAccName = BS.isProfileMenuSubtitlePlaceholder(rawAccName) ? '' : rawAccName,
    cleanAccId = isCompositeRowAcc(rawAccId, r) ? Q.s(r.numeric_account_id).trim() : rawAccId;
  const { managedIdentitiesJson: _m, ...base } = Q.camel(r);
  return BS.BluestacksInstanceSchema.parse({
    ...base,
    accountId: cleanAccId,
    accountName: cleanAccName,
    alias: Q.nonEmptyTrimmed(r.alias),
    folderId: Q.nonEmptyTrimmed(r.folder_id),
    adbPort,
    serial: `127.0.0.1:${adbPort}`,
    fbWidth: Q.n(r.fb_width, 900),
    fbHeight: Q.n(r.fb_height, 1600),
    online,
    fbLiteInstalled: r.fb_lite_installed === 1 ? true : r.fb_lite_installed === 0 ? false : null,
    accountState: BS.BluestacksAccountState.parse(Q.s(r.account_state, 'unknown')),
    avatarUrl: Q.nonEmptyTrimmed(r.avatar_url),
    lastStatus: Q.nonEmptyTrimmed(r.last_status),
    identityType: BS.BluestacksIdentityType.parse(Q.s(r.identity_type, 'unknown')),
    managedIdentities: parsedIds?.success ? parsedIds.data : [],
    androidSdk: Number.isFinite(rawSdk) && rawSdk > 0 ? Math.round(rawSdk) : null,
    fbLiteVersion: Q.nonEmptyTrimmed(r.fb_lite_version),
  });
}
function saveBluestacksJsonCol<T>(db: DatabaseSync, col: string, parsed: T): T {
  Q.run(db, `UPDATE bluestacks_settings SET ${col}=? WHERE id=1`, JSON.stringify(parsed));
  return parsed;
}
const stripUndefined = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
function mapLoginSummaryRow(r: Record<string, unknown>): BS.BluestacksLoginAccountSummary {
  const account = Q.s(r.account).trim();
  const parsedStatus = BS.BluestacksLoginAccountStatus.safeParse(Q.s(r.last_login_status, 'idle'));
  const rawLastAttempt = Number(r.last_attempt_at);
  return {
    instanceId: Q.s(r.instance_id),
    hasAccount: account.length > 0,
    maskedAccount: account ? BS.maskLoginAccountLabel(account) : '',
    hasPassword: Q.s(r.password_enc).trim().length > 0,
    hasTotp: Q.s(r.totp_secret_enc).trim().length > 0,
    lastLoginStatus: parsedStatus.success ? parsedStatus.data : 'idle',
    lastLoginError: Q.nonEmptyTrimmed(r.last_login_error),
    lastAttemptAt: Number.isFinite(rawLastAttempt) && rawLastAttempt > 0 ? rawLastAttempt : null,
    updatedAt: Q.n(r.updated_at, 0),
  };
}
function pruneOfflinePhantomInstances(
  db: DatabaseSync,
  onlineKeys: ReadonlyArray<string>,
  authoritativeNamedList = false,
): void {
  const onlineSet = new Set(onlineKeys);
  const allRows = Q.allRows(
    db,
    'SELECT id,instance_key,adb_port,alias,folder_id,fb_lite_installed,account_state,account_id,account_name,avatar_url,identity_type,numeric_account_id,managed_identities_json,android_sdk,fb_lite_version FROM bluestacks_instances',
  );
  const namedPorts = new Set<number>();
  const namedSuffixNums = new Set<number>();
  const byPort = new Map<number, Record<string, unknown>[]>();
  const bySuffix = new Map<number, Record<string, unknown>[]>();
  const bareMasters: Record<string, unknown>[] = [];
  for (const r of allRows) {
    const k = Q.s(r.instance_key);
    if (BS.isSyntheticIpPortInstanceKey(k)) continue;
    const p = Q.n(r.adb_port);
    if (p > 0) {
      namedPorts.add(p);
      const list = byPort.get(p) ?? [];
      list.push(r);
      byPort.set(p, list);
    }
    const m = /_(\d+)$/.exec(k);
    if (m?.[1]) {
      const suffixNum = Number(m[1]);
      if (Number.isInteger(suffixNum) && suffixNum >= 1) {
        namedSuffixNums.add(suffixNum);
        const list = bySuffix.get(suffixNum) ?? [];
        list.push(r);
        bySuffix.set(suffixNum, list);
      }
    } else bareMasters.push(r);
  }
  if (!authoritativeNamedList && namedPorts.size === 0 && namedSuffixNums.size === 0) return;
  const hasLoginStmt = db.prepare('SELECT 1 FROM bluestacks_login_accounts WHERE instance_id=?');
  const moveLoginStmt = db.prepare(
    'UPDATE bluestacks_login_accounts SET instance_id=? WHERE instance_id=?',
  );
  const updTargetStmt = db.prepare(
    'UPDATE bluestacks_instances SET alias=?, folder_id=?, fb_lite_installed=COALESCE(fb_lite_installed, ?), account_state=?, account_id=?, account_name=?, avatar_url=?, identity_type=?, numeric_account_id=?, managed_identities_json=?, android_sdk=COALESCE(android_sdk, ?), fb_lite_version=COALESCE(fb_lite_version, ?) WHERE id=?',
  );
  const delStmt = db.prepare(
    'DELETE FROM bluestacks_instances WHERE id=? AND NOT EXISTS (SELECT 1 FROM bluestacks_login_accounts WHERE instance_id=?)',
  );
  const cleanName = (raw: unknown): string => {
    const t = Q.s(raw).trim();
    return BS.isProfileMenuSubtitlePlaceholder(t) ? '' : t;
  };
  for (const s of allRows) {
    const k = Q.s(s.instance_key);
    if (!BS.isSyntheticIpPortInstanceKey(k) || onlineSet.has(k)) continue;
    const sId = Q.s(s.id);
    if (!sId) continue;
    const port = Q.n(s.adb_port);
    const derivedSuffix = port >= 5565 && (port - 5555) % 10 === 0 ? (port - 5555) / 10 : null;
    const suffixMatch = derivedSuffix !== null && namedSuffixNums.has(derivedSuffix);
    const portRows = byPort.get(port) ?? [];
    const suffixRows = derivedSuffix !== null ? (bySuffix.get(derivedSuffix) ?? []) : [];
    const target =
      portRows.length === 1
        ? portRows[0]
        : suffixRows.length === 1
          ? suffixRows[0]
          : port === 5555 && bareMasters.length === 1
            ? bareMasters[0]
            : undefined;
    const sAlias = Q.s(s.alias).trim();
    const sFolder = Q.nonEmptyTrimmed(s.folder_id);
    const sFbInst = s.fb_lite_installed === 1 ? 1 : s.fb_lite_installed === 0 ? 0 : null;
    const sSdk = Number(s.android_sdk);
    const sSdkVal = Number.isFinite(sSdk) && sSdk > 0 ? Math.round(sSdk) : null;
    const sVerVal = Q.nonEmptyTrimmed(s.fb_lite_version);
    const sName = cleanName(s.account_name);
    const sAccId = Q.s(s.account_id).trim();
    const sNumId = Q.s(s.numeric_account_id).trim();
    if (target) {
      const tId = Q.s(target.id);
      const tAlias = Q.s(target.alias).trim();
      const tFolder = Q.nonEmptyTrimmed(target.folder_id);
      const tAv = Q.nonEmptyTrimmed(target.avatar_url);
      const sAv = Q.nonEmptyTrimmed(s.avatar_url);
      const tState = Q.s(target.account_state, 'unknown');
      const tName = cleanName(target.account_name);
      const tAccId = Q.s(target.account_id).trim();
      const tNumId = Q.s(target.numeric_account_id).trim();
      const tEmptyAcct = tState === 'unknown' && !tName && !tAccId && !tNumId;
      const sState = Q.s(s.account_state, 'unknown');
      const nextAlias = tAlias || sAlias || null;
      const nextFolder = tFolder !== null ? tFolder : sFolder;
      const copyAcct = tEmptyAcct && sState !== 'unknown';
      const nextState = copyAcct ? sState : tState;
      const nextAccId = copyAcct ? sAccId : tAccId;
      const nextName = copyAcct ? sName : tName;
      const nextAv = copyAcct ? (tAv ?? sAv) : tAv;
      const nextIdType = copyAcct
        ? Q.s(s.identity_type, 'unknown')
        : Q.s(target.identity_type, 'unknown');
      const nextNumId = copyAcct ? sNumId : tNumId;
      const nextManaged = copyAcct
        ? Q.s(s.managed_identities_json, '[]')
        : Q.s(target.managed_identities_json, '[]');
      updTargetStmt.run(
        nextAlias,
        nextFolder,
        sFbInst,
        nextState,
        nextAccId,
        nextName,
        nextAv,
        nextIdType,
        nextNumId,
        nextManaged,
        sSdkVal,
        sVerVal,
        tId,
      );
      target.alias = nextAlias;
      target.folder_id = nextFolder;
      target.account_state = nextState;
      target.account_id = nextAccId;
      target.account_name = nextName;
      target.avatar_url = nextAv;
      target.identity_type = nextIdType;
      target.numeric_account_id = nextNumId;
      target.managed_identities_json = nextManaged;
      if (hasLoginStmt.get(sId) && !hasLoginStmt.get(tId)) {
        moveLoginStmt.run(tId, sId);
      }
      const canDropAlias = !sAlias || Boolean(nextAlias);
      const canDropFolder = sFolder === null || nextFolder !== null;
      if (!hasLoginStmt.get(sId) && canDropAlias && canDropFolder) {
        delStmt.run(sId, sId);
      }
      continue;
    }
    if (sAlias || sFolder !== null || sName || sAccId || sNumId || hasLoginStmt.get(sId)) continue;
    if (!authoritativeNamedList && !namedPorts.has(port) && !suffixMatch) continue;
    delStmt.run(sId, sId);
  }
}
export class SqliteBluestacksRepository {
  private readonly targetLibrary: SqliteTargetLibraryRepository;
  constructor(
    private readonly db: DatabaseSync,
    private readonly protector: SecretProtector = createDefaultSecretProtector(),
  ) {
    initBluestacksSchema(db);
    this.targetLibrary = new SqliteTargetLibraryRepository(db);
  }
  savedSettings(): BluestacksSavedSettings {
    const r = Q.getRow(
      this.db,
      'SELECT install_dir,conf_path,apk_path,bumper_settings,page_bumper_settings,risk_limit_settings,inviter_settings,poster_settings FROM bluestacks_settings WHERE id=1',
    );
    const parseBumper = (raw: unknown, extra: Record<string, unknown>, fb: BumperSettings) =>
      Q.parseWithFallback(() => BumperSettings.parse({ ...extra, ...Q.parseJsonObject(raw) }), fb);
    const unifiedBumper = parseBumper(
      r?.bumper_settings,
      { maxConcurrentProfiles: 4 },
      DEFAULT_BUMPER,
    );
    return {
      installDir: BS.normalizeLocalPathInput(Q.nonEmptyTrimmed(r?.install_dir)),
      confPath: BS.normalizeLocalPathInput(Q.nonEmptyTrimmed(r?.conf_path)),
      apkPath: BS.normalizeLocalPathInput(Q.nonEmptyTrimmed(r?.apk_path)),
      bumperSettings: unifiedBumper,
      pageBumperSettings: unifiedBumper,
      riskLimitSettings: Q.parseWithFallback(
        () => BS.BluestacksRiskLimitSettings.parse(Q.parseJsonObject(r?.risk_limit_settings)),
        BS.DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      ),
      inviterSettings: Q.parseWithFallback(
        () => BS.BluestacksInviterSettings.parse(Q.parseJsonObject(r?.inviter_settings)),
        BS.BluestacksInviterSettings.parse({}),
      ),
      posterSettings: Q.parseWithFallback(
        () => BS.BluestacksPosterSettings.parse(Q.parseJsonObject(r?.poster_settings)),
        BS.BluestacksPosterSettings.parse({}),
      ),
    };
  }
  saveRiskLimitSettings = (i: unknown) =>
    saveBluestacksJsonCol(this.db, 'risk_limit_settings', BS.BluestacksRiskLimitSettings.parse(i));
  saveBumperSettings = (i: unknown) => {
    const parsed = BumperSettings.parse(i);
    saveBluestacksJsonCol(this.db, 'bumper_settings', parsed);
    saveBluestacksJsonCol(this.db, 'page_bumper_settings', parsed);
    return parsed;
  };
  savePageBumperSettings = (i: unknown) => this.saveBumperSettings(i);
  saveInviterSettings = (i: unknown) =>
    saveBluestacksJsonCol(
      this.db,
      'inviter_settings',
      BS.BluestacksInviterSettings.parse({
        ...this.savedSettings().inviterSettings,
        ...stripUndefined(BS.BluestacksInviterSettingsPatch.parse(i)),
      }),
    );
  savePosterSettings = (i: unknown) =>
    saveBluestacksJsonCol(
      this.db,
      'poster_settings',
      BS.BluestacksPosterSettings.parse({
        ...this.savedSettings().posterSettings,
        ...stripUndefined(BS.BluestacksPosterSettingsPatch.parse(i)),
      }),
    );
  savePaths(input: unknown): BluestacksSavedSettings {
    const p = BS.UpdateBluestacksPathsInput.parse(input),
      c = this.savedSettings(),
      sql = 'UPDATE bluestacks_settings SET install_dir=?, conf_path=?, apk_path=? WHERE id=1';
    Q.run(
      this.db,
      sql,
      p.installDir !== undefined ? BS.normalizeLocalPathInput(p.installDir) : c.installDir,
      p.confPath !== undefined ? BS.normalizeLocalPathInput(p.confPath) : c.confPath,
      p.apkPath !== undefined ? BS.normalizeLocalPathInput(p.apkPath) : c.apkPath,
    );
    return this.savedSettings();
  }
  recordDailyActiveAction(
    instanceId: string,
    kind: 'like' | 'action' | 'story-share' | 'group-join' = 'like',
    delta = 1,
    now = Date.now(),
  ): void {
    const parsedId = z.uuid().parse(instanceId),
      inc = Math.max(0, Math.round(delta));
    if (inc <= 0) return;
    const ymd = Q.formatLocalYmd(new Date(now)),
      likesInc = kind === 'like' ? inc : 0,
      storySharesInc = kind === 'story-share' ? inc : 0,
      groupJoinsInc = kind === 'group-join' ? inc : 0;
    const sql =
      'INSERT INTO bluestacks_daily_actions(ymd, instance_id, active_likes, story_shares, group_joins, active_actions, updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(ymd, instance_id) DO UPDATE SET active_likes=active_likes+excluded.active_likes, story_shares=story_shares+excluded.story_shares, group_joins=group_joins+excluded.group_joins, active_actions=active_actions+excluded.active_actions, updated_at=excluded.updated_at';
    Q.run(this.db, sql, ymd, parsedId, likesInc, storySharesInc, groupJoinsInc, inc, now);
    if (Q.sqliteTableExists(this.db, 'account_daily_activity_stats')) {
      Q.ensureColumns(this.db, 'account_daily_activity_stats', [
        ['story_shares', 'INTEGER NOT NULL DEFAULT 0'],
        ['group_joins', 'INTEGER NOT NULL DEFAULT 0'],
      ]);
      const inst = this.getInstance(parsedId);
      const accountId = inst ? BS.resolveEffectiveBsAccountId(inst) : parsedId;
      Q.run(
        this.db,
        `INSERT INTO account_daily_activity_stats(ymd, carrier, profile_id, account_id, active_duration_ms, active_likes, active_friends, story_shares, group_joins, active_actions, last_active_at, updated_at)
         VALUES(?, 'bluestacks', ?, ?, 0, ?, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(ymd, carrier, profile_id) DO UPDATE SET
           account_id=CASE WHEN excluded.account_id<>'' THEN excluded.account_id ELSE account_daily_activity_stats.account_id END,
           active_likes=active_likes+excluded.active_likes,
           story_shares=story_shares+excluded.story_shares,
           group_joins=group_joins+excluded.group_joins,
           active_actions=active_actions+excluded.active_actions,
           last_active_at=MAX(COALESCE(last_active_at, 0), excluded.last_active_at),
           updated_at=excluded.updated_at`,
        ymd,
        parsedId,
        accountId,
        likesInc,
        storySharesInc,
        groupJoinsInc,
        inc,
        now,
        now,
      );
    }
  }
  dailyInstanceUsage(now = Date.now()): BS.BluestacksDailyUsageOverview {
    const dateYmd = Q.formatLocalYmd(new Date(now)),
      dayStartMs = Q.localDayStartMs(now),
      risk = this.savedSettings().riskLimitSettings,
      counts = new Map<string, BS.BluestacksRawDailyCounts>();
    const hasInviterLogs = Q.sqliteTableExists(this.db, 'group_inviter_logs');
    const hasPbStoryCol = Q.tableColumns(this.db, 'post_bump_records').has('story_shared');
    const pbStoryExpr = hasPbStoryCol ? 'CASE WHEN story_shared=1 THEN 1 ELSE 0 END' : '0';
    const batchedSql = `SELECT b.id AS instance_id, COALESCE(SUM(u.group_bumps),0) AS group_bumps, COALESCE(SUM(u.page_bumps),0) AS page_bumps, COALESCE(SUM(u.posts),0) AS posts, COALESCE(SUM(u.invites),0) AS invites, COALESCE(SUM(u.active_likes),0) AS active_likes, COALESCE(SUM(u.active_actions),0) AS active_actions, COALESCE(SUM(u.story_shares),0) AS story_shares, COALESCE(SUM(u.group_joins),0) AS group_joins FROM bluestacks_instances b LEFT JOIN (
      SELECT profile_id AS instance_id, CASE WHEN source_mode='page' THEN 0 ELSE 1 END AS group_bumps, CASE WHEN source_mode='page' THEN 1 ELSE 0 END AS page_bumps, 0 AS posts, 0 AS invites, 0 AS active_likes, 0 AS active_actions, 0 AS story_shares, 0 AS group_joins FROM group_bumper_effects WHERE applied_at>=?
      UNION ALL SELECT profile_id AS instance_id,0,0,CASE WHEN record_type='post' THEN 1 ELSE 0 END,0,0,0,${pbStoryExpr},0 FROM post_bump_records WHERE status='success' AND created_at>=? AND (record_type='post'${hasPbStoryCol ? ' OR story_shared=1' : ''})
      ${hasInviterLogs ? "UNION ALL SELECT profile_id AS instance_id,0,0,0,1,0,0,0,0 FROM group_inviter_logs WHERE invited_at>=? AND confirmation='CONFIRMED'" : ''}
      UNION ALL SELECT instance_id,0,0,0,0,active_likes,active_actions,story_shares,group_joins FROM bluestacks_daily_actions WHERE ymd=?
    ) u ON u.instance_id=b.id GROUP BY b.id`;
    const params = hasInviterLogs
      ? [dayStartMs, dayStartMs, dayStartMs, dateYmd]
      : [dayStartMs, dayStartMs, dateYmd];
    for (const r of Q.allRows(this.db, batchedSql, ...params)) {
      counts.set(Q.s(r.instance_id), {
        groupBumpsToday: Q.n(r.group_bumps),
        pageBumpsToday: Q.n(r.page_bumps),
        postsToday: Q.n(r.posts),
        invitesToday: Q.n(r.invites),
        activeLikesToday: Q.n(r.active_likes),
        activeActionsToday: Q.n(r.active_actions),
        storySharesToday: Q.n(r.story_shares),
        groupJoinsToday: Q.n(r.group_joins),
      });
    }
    const { perTarget, reachedLimitTargets, ...ovRest } = aggregateDailyUsageOverview(
      dateYmd,
      counts,
      risk,
      risk.perInstanceOverrides,
      '蓝蝶风控',
    );
    const perInstance: Record<string, BS.BluestacksDailyInstanceStats> = {};
    for (const [id, { targetId, ...rest }] of Object.entries(perTarget))
      perInstance[id] = { instanceId: targetId, ...rest };
    return { ...ovRest, reachedLimitInstances: reachedLimitTargets, perInstance };
  }
  folders = (): BS.BluestacksFolder[] =>
    Q.allRows(
      this.db,
      'SELECT id, name, sort_order FROM bluestacks_folders ORDER BY sort_order, id',
    ).map((r) => BS.BluestacksFolderSchema.parse(Q.camel(r)));
  createFolder(input: unknown): BS.BluestacksFolder {
    const { name } = BS.CreateBluestacksFolderInput.parse(input);
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM bluestacks_folders WHERE lower(name)=lower(?)').get(name))
        throw new ProductError('FOLDER_NAME_EXISTS', '同名分组已存在', 409);
      const sortOrder = Q.nextSortOrder(this.db, 'bluestacks_folders'),
        id = randomUUID();
      Q.run(
        this.db,
        'INSERT INTO bluestacks_folders(id, name, sort_order) VALUES(?,?,?)',
        id,
        name,
        sortOrder,
      );
      return { id, name, sortOrder };
    });
  }
  renameFolder(input: unknown): BS.BluestacksFolder {
    const { id, name } = BS.RenameBluestacksFolderInput.parse(input);
    return transaction(this.db, () => {
      const ex = Q.getRow(this.db, 'SELECT id, sort_order FROM bluestacks_folders WHERE id=?', id);
      if (!ex) throw new ProductError('FOLDER_NOT_FOUND', '分组不存在', 404);
      if (
        this.db
          .prepare('SELECT 1 FROM bluestacks_folders WHERE lower(name)=lower(?) AND id<>?')
          .get(name, id)
      )
        throw new ProductError('FOLDER_NAME_EXISTS', '同名分组已存在', 409);
      Q.run(this.db, 'UPDATE bluestacks_folders SET name=? WHERE id=?', name, id);
      return { id, name, sortOrder: Q.n(ex.sort_order) };
    });
  }
  deleteFolder(input: unknown): void {
    const { id } = BS.DeleteBluestacksFolderInput.parse(input);
    transaction(this.db, () => {
      Q.run(this.db, 'UPDATE bluestacks_instances SET folder_id=NULL WHERE folder_id=?', id);
      Q.run(this.db, 'DELETE FROM bluestacks_folders WHERE id=?', id);
    });
  }
  reorderFolders(input: unknown): void {
    const { ids } = BS.ReorderBluestacksFoldersInput.parse(input);
    transaction(this.db, () => {
      Q.assertCompleteIdOrder(
        ids,
        new Set(this.folders().map((f) => f.id)),
        'FOLDER_ORDER_INVALID',
        '分组列表已变化，请刷新',
      );
      const stmt = this.db.prepare('UPDATE bluestacks_folders SET sort_order=? WHERE id=?');
      ids.forEach((id, idx) => stmt.run(idx, id));
    });
  }
  listInstances(onlineKeys?: ReadonlyArray<string>): BS.BluestacksInstance[] {
    const onlineSet = new Set(onlineKeys ?? []);
    return Q.allRows(
      this.db,
      'SELECT * FROM bluestacks_instances ORDER BY sort_order, display_name, instance_key',
    ).map((r) => mapInstanceRow(r, onlineSet.has(Q.s(r.instance_key))));
  }
  getInstance(id: string): BS.BluestacksInstance | null {
    const row = Q.getRow(
      this.db,
      'SELECT * FROM bluestacks_instances WHERE id=?',
      z.uuid().parse(id),
    );
    return row ? mapInstanceRow(row, false) : null;
  }
  upsertDiscoveredInstances(
    items: ReadonlyArray<DiscoveredInstanceRecord>,
    options?: { prunePhantoms?: boolean; authoritativeNamedList?: boolean },
  ): BS.BluestacksInstance[] {
    const now = Date.now();
    const safePortVal = (raw: number, fallback: number) =>
      Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : fallback;
    const safeDimVal = (raw: number, fallback: number) =>
      Number.isInteger(raw) && raw >= 100 && raw <= 8000 ? raw : fallback;
    return transaction(this.db, () => {
      let nextOrder = Q.nextSortOrder(this.db, 'bluestacks_instances', 'folder_id IS NULL');
      const selectByKey = this.db.prepare(
          'SELECT * FROM bluestacks_instances WHERE instance_key=?',
        ),
        ins = this.db.prepare(
          'INSERT INTO bluestacks_instances(id,instance_key,display_name,sort_order,adb_port,fb_width,fb_height,fb_lite_installed,account_state,updated_at,android_sdk,fb_lite_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        ),
        upd = this.db.prepare(
          'UPDATE bluestacks_instances SET display_name=?, adb_port=?, fb_width=?, fb_height=?, fb_lite_installed=?, account_state=?, android_sdk=COALESCE(?, android_sdk), fb_lite_version=COALESCE(?, fb_lite_version), updated_at=? WHERE instance_key=?',
        );
      for (const item of items) {
        const key = item.instanceKey.trim();
        if (!key) continue;
        const ex = selectByKey.get(key),
          inst = item.fbLiteInstalled,
          instNum = inst === true ? 1 : inst === false ? 0 : null;
        if (!ex) {
          ins.run(
            deterministicBluestacksId(key),
            key,
            item.displayName.trim() || key,
            nextOrder++,
            safePortVal(item.adbPort, 5555),
            safeDimVal(item.fbWidth, 900),
            safeDimVal(item.fbHeight, 1600),
            instNum,
            inst === false ? 'missing-app' : 'unknown',
            now,
            item.androidSdk ?? null,
            item.fbLiteVersion ?? null,
          );
        } else {
          const prevInst =
              ex.fb_lite_installed === 1 ? true : ex.fb_lite_installed === 0 ? false : null,
            merged = inst !== null ? inst : prevInst,
            prevState = BS.BluestacksAccountState.parse(Q.s(ex.account_state, 'unknown')),
            nextState: BS.BluestacksAccountState =
              inst === false
                ? 'missing-app'
                : inst === true && prevState === 'missing-app'
                  ? 'unknown'
                  : prevState;
          upd.run(
            item.displayName.trim() || Q.s(ex.display_name),
            item.adbPort >= 1 && item.adbPort <= 65535 && Number.isInteger(item.adbPort)
              ? item.adbPort
              : safePortVal(Q.n(ex.adb_port), 5555),
            item.fbWidth >= 100 && item.fbWidth <= 8000 && Number.isInteger(item.fbWidth)
              ? item.fbWidth
              : safeDimVal(Q.n(ex.fb_width), 900),
            item.fbHeight >= 100 && item.fbHeight <= 8000 && Number.isInteger(item.fbHeight)
              ? item.fbHeight
              : safeDimVal(Q.n(ex.fb_height), 1600),
            merged === true ? 1 : merged === false ? 0 : null,
            nextState,
            item.androidSdk ?? null,
            item.fbLiteVersion ?? null,
            now,
            key,
          );
        }
      }
      const onlineKeys = items
        .filter((i) => i.online)
        .map((i) => i.instanceKey.trim())
        .filter(Boolean);
      if (options?.prunePhantoms !== false) {
        pruneOfflinePhantomInstances(this.db, onlineKeys, Boolean(options?.authoritativeNamedList));
      }
      return this.listInstances(onlineKeys);
    });
  }
  saveInspectionResult(input: {
    id: string;
    fbLiteInstalled: boolean;
    accountState: BS.BluestacksAccountState;
    accountId?: string;
    accountName?: string;
    avatarUrl?: string | null;
    fbWidth?: number;
    fbHeight?: number;
    identityType?: BS.BluestacksIdentityType;
    numericAccountId?: string;
    managedIdentities?: ReadonlyArray<BS.BluestacksManagedIdentity>;
    androidSdk?: number | null;
    fbLiteVersion?: string | null;
  }): BS.BluestacksInstance {
    const parsedId = z.uuid().parse(input.id),
      now = Date.now();
    return transaction(this.db, () => {
      const ex = Q.getRow(this.db, 'SELECT * FROM bluestacks_instances WHERE id=?', parsedId);
      if (!ex) throw new ProductError('INSTANCE_NOT_FOUND', '蓝蝶实例不存在', 404);
      const prevState = Q.s(ex.account_state, 'unknown');
      const cleared =
          input.accountState === 'logged-out' ||
          input.accountState === 'missing-app' ||
          input.accountState === 'unknown',
        keep = ['logged-in', 'restricted', 'verification'].includes(input.accountState);
      const prevAv = typeof ex.avatar_url === 'string' ? ex.avatar_url : null;
      const nextAv =
        cleared || input.avatarUrl === null
          ? null
          : input.avatarUrl && (isLocalAvatar(input.avatarUrl) || !isLocalAvatar(prevAv))
            ? input.avatarUrl
            : prevAv;
      const prevName = Q.s(ex.account_name),
        nextName = keep ? input.accountName?.trim() || prevName : '',
        inName = input.accountName?.trim();
      const nameCh = Boolean(inName && prevName && inName.toLowerCase() !== prevName.toLowerCase());
      const inNum = BS.isValidNumericBsAccountId(input.numericAccountId)
        ? input.numericAccountId.trim()
        : '';
      const nextNumId = cleared ? '' : inNum || (nameCh ? '' : Q.s(ex.numeric_account_id));
      const cleanAcc = (raw: string | undefined) =>
        raw && !isCompositeRowAcc(raw, ex) ? raw.trim() : '';
      const nextAccId = keep
        ? cleanAcc(input.accountId) || nextNumId || (nameCh ? '' : cleanAcc(Q.s(ex.account_id)))
        : '';
      const nextIdType: BS.BluestacksIdentityType = cleared
        ? 'unknown'
        : input.identityType && input.identityType !== 'unknown'
          ? input.identityType
          : BS.BluestacksIdentityType.parse(Q.s(ex.identity_type, 'unknown'));
      const nextManagedJson = cleared
        ? '[]'
        : input.managedIdentities !== undefined
          ? JSON.stringify(
              z.array(BS.BluestacksManagedIdentitySchema).parse(input.managedIdentities),
            )
          : Q.s(ex.managed_identities_json, '[]');
      Q.run(
        this.db,
        'UPDATE bluestacks_instances SET fb_lite_installed=?, account_state=?, account_id=?, account_name=?, avatar_url=?, identity_type=?, numeric_account_id=?, managed_identities_json=?, android_sdk=COALESCE(?, android_sdk), fb_lite_version=COALESCE(?, fb_lite_version), fb_width=COALESCE(?, fb_width), fb_height=COALESCE(?, fb_height), updated_at=? WHERE id=?',
        input.fbLiteInstalled ? 1 : 0,
        input.accountState,
        nextAccId,
        nextName,
        nextAv,
        nextIdType,
        nextNumId,
        nextManagedJson,
        input.androidSdk ?? null,
        input.fbLiteVersion ?? null,
        input.fbWidth ?? null,
        input.fbHeight ?? null,
        now,
        parsedId,
      );
      if (nextAv && isLocalAvatar(nextAv)) {
        if (nextAccId) saveRecordAvatar(this.db, 'account', nextAccId, nextAv, now);
        if (nextNumId && nextNumId !== nextAccId)
          saveRecordAvatar(this.db, 'account', nextNumId, nextAv, now);
      }
      if (input.accountState === 'logged-in' && Boolean(nextName)) {
        Q.run(
          this.db,
          `UPDATE bluestacks_login_accounts
             SET last_login_status='succeeded',
                 last_login_error=NULL,
                 last_logged_in_account=CASE WHEN last_logged_in_account='' THEN account ELSE last_logged_in_account END,
                 updated_at=?
           WHERE instance_id=?
             AND (
               last_login_status IN ('verification','restricted')
               OR (? <> 'logged-in' AND last_login_status='failed' AND last_login_error LIKE '%超时%')
             )`,
          now,
          parsedId,
          prevState,
        );
      }
      const updated = Q.getRow(this.db, 'SELECT * FROM bluestacks_instances WHERE id=?', parsedId);
      if (!updated) throw new ProductError('INSTANCE_NOT_FOUND', '蓝蝶实例不存在', 404);
      return mapInstanceRow(updated, true);
    });
  }
  saveObservedNumericAccountId(id: string, numericAccountId: string): BS.BluestacksInstance | null {
    if (!BS.isValidNumericBsAccountId(numericAccountId)) return null;
    const parsedId = z.uuid().parse(id);
    const cleanId = numericAccountId.trim();
    return transaction(this.db, () => {
      const row = Q.getRow(this.db, 'SELECT * FROM bluestacks_instances WHERE id=?', parsedId);
      if (!row) return null;
      const cur = mapInstanceRow(row, false);
      if (cur.numericAccountId === cleanId && cur.accountId === cleanId) return cur;
      Q.run(
        this.db,
        'UPDATE bluestacks_instances SET numeric_account_id=?, account_id=?, updated_at=? WHERE id=?',
        cleanId,
        cleanId,
        Date.now(),
        parsedId,
      );
      const updated = Q.getRow(this.db, 'SELECT * FROM bluestacks_instances WHERE id=?', parsedId);
      return updated ? mapInstanceRow(updated, false) : null;
    });
  }
  saveLastStatus = (id: string, status: string | null): void =>
    void Q.run(
      this.db,
      'UPDATE bluestacks_instances SET last_status=?, updated_at=? WHERE id=?',
      status?.slice(0, 300) ?? null,
      Date.now(),
      z.uuid().parse(id),
    );
  renameInstance(input: unknown): BS.BluestacksInstance {
    const { id, alias } = BS.RenameBluestacksInstanceInput.parse(input);
    Q.run(
      this.db,
      'UPDATE bluestacks_instances SET alias=?, updated_at=? WHERE id=?',
      alias?.trim() ? alias.trim() : null,
      Date.now(),
      id,
    );
    const row = this.getInstance(id);
    if (!row) throw new ProductError('INSTANCE_NOT_FOUND', '蓝蝶实例不存在', 404);
    return row;
  }
  reorderInstances(input: unknown): void {
    const { folderId, ids } = BS.ReorderBluestacksInstancesInput.parse(input);
    transaction(this.db, () => {
      if (folderId && !this.db.prepare('SELECT 1 FROM bluestacks_folders WHERE id=?').get(folderId))
        throw new ProductError('FOLDER_NOT_FOUND', '分组不存在', 404);
      const moved = [...new Set(ids)],
        sql = 'SELECT id FROM bluestacks_instances WHERE folder_id IS ? ORDER BY sort_order, id';
      const rest = Q.allRows(this.db, sql, folderId)
        .map((r) => Q.s(r.id))
        .filter((id) => !moved.includes(id));
      const stmt = this.db.prepare(
        'UPDATE bluestacks_instances SET folder_id=?, sort_order=? WHERE id=?',
      );
      [...moved, ...rest].forEach((id, idx) => stmt.run(folderId, idx, id));
    });
  }
  deleteInstances = (input: unknown): number =>
    Q.deleteByJsonIds(
      this.db,
      'bluestacks_instances',
      'id',
      BS.BluestacksInstanceIdsInput.parse(input).instanceIds,
    );
  eligibility(
    accountId: string,
    instanceId: string,
    postId: string,
    now = Date.now(),
    sourceMode: BumperScope = 'group',
  ) {
    const saved = this.savedSettings(),
      settings = saved.bumperSettings,
      { today, postCount, duplicate } = queryBumperEligibilityCounts(
        this.db,
        accountId,
        instanceId,
        postId,
        now,
        sourceMode,
      ),
      instUsage = this.dailyInstanceUsage(now).perInstance[instanceId],
      riskEval = instUsage
        ? BS.evaluateBluestacksRiskQuota(saved.riskLimitSettings, instanceId, instUsage, 'bump')
        : null;
    return {
      today,
      postCount,
      duplicate,
      riskLimitReason: riskEval?.reason ?? null,
      allowed:
        !duplicate && (riskEval ? riskEval.allowed : true) && postCount < settings.maxLikesPerPost,
    };
  }
  private consumeComment = () => this.savedSettings().bumperSettings.consumeCommentOnUse;
  recordBump(input: BumperLog, commentId?: string): boolean {
    const row = BumperLogInputSchema.parse(input);
    if (!row.liked && !row.commentText && !row.storyShared) return false;
    const mode: BumperScope = row.sourceMode ?? 'group';
    return recordBumpEntryInDb({
      db: this.db,
      targetLibrary: this.targetLibrary,
      row: { ...row, storyShared: Boolean(row.storyShared) },
      sourceMode: mode,
      carrier: 'bluestacks',
      commentId,
      consumeCommentOnUse: this.consumeComment(),
      isDuplicate: () =>
        this.eligibility(row.accountId, row.profileId, row.postId, row.bumpedAt, mode).duplicate,
    });
  }
  invitedFriendIdsForGroup = (groupId: string): Set<string> =>
    !Q.sqliteTableExists(this.db, 'group_inviter_logs')
      ? new Set()
      : new Set(
          Q.allRows(
            this.db,
            'SELECT friend_id FROM group_inviter_logs WHERE group_id=?',
            groupId,
          ).map((r) => Q.s(r.friend_id)),
        );
  targets = (kind: 'groups' | 'pages'): BumperTarget[] =>
    kind === 'groups' ? this.targetLibrary.listBumperGroups() : this.targetLibrary.listPages();
  comments = (_scope: BumperScope = 'group'): BumperComment[] =>
    listBumperCommentsFromDb(this.db, 'group', false);
  pickComment = (
    postId: string,
    random = Math.random(),
    excludeIds: ReadonlyArray<string> = [],
    _scope: BumperScope = 'group',
  ): BumperComment | null =>
    pickBumperCommentFromDb(
      this.db,
      postId,
      'group',
      this.consumeComment(),
      random,
      excludeIds,
      false,
    );
  todayCounts = (now = Date.now(), sourceMode: BumperScope = 'group'): Record<string, number> =>
    Object.fromEntries(
      Q.allRows(
        this.db,
        'SELECT profile_id, COUNT(*) n FROM group_bumper_effects WHERE applied_at>=? AND source_mode=? AND profile_id IN (SELECT id FROM bluestacks_instances) GROUP BY profile_id',
        Q.localDayStartMs(now),
        sourceMode,
      ).map((r) => [Q.s(r.profile_id), Q.n(r.n)]),
    );
  total = (sourceMode: BumperScope = 'group'): number =>
    Q.countSql(
      this.db,
      "SELECT COUNT(*) n FROM post_bump_records WHERE record_type=? AND status='success' AND carrier='bluestacks'",
      sourceMode === 'page' ? 'page_bump' : 'group_bump',
    );
  listLoginAccountSummaries(): Record<string, BS.BluestacksLoginAccountSummary> {
    const out: Record<string, BS.BluestacksLoginAccountSummary> = {};
    for (const r of Q.allRows(this.db, 'SELECT * FROM bluestacks_login_accounts')) {
      const s = mapLoginSummaryRow(r);
      if (s.instanceId) out[s.instanceId] = s;
    }
    return out;
  }
  listLoginAccountsEditable(): BS.BluestacksLoginAccountEditable[] {
    const rows = Q.allRows(this.db, 'SELECT * FROM bluestacks_login_accounts');
    if (!rows.length) return [];
    const pwEncList = rows.map((r) => Q.s(r.password_enc).trim());
    const totpEncList = rows.map((r) => Q.s(r.totp_secret_enc).trim());
    const hasEnc = pwEncList.some(isEncryptedSecret) || totpEncList.some(isEncryptedSecret);
    const pwDec = hasEnc ? this.protector.decryptBatch(pwEncList) : pwEncList;
    const totpDec = hasEnc ? this.protector.decryptBatch(totpEncList) : totpEncList;
    return rows.map((r, idx) => ({
      ...mapLoginSummaryRow(r),
      account: Q.s(r.account).trim(),
      password: pwDec[idx] ?? '',
      totpSecret: totpDec[idx] ?? '',
      lastLoggedInAccount: Q.s(r.last_logged_in_account).trim(),
    }));
  }
  upsertLoginAccounts(input: unknown): BS.BluestacksLoginAccountEditable[] {
    const parsed = BS.UpsertBluestacksLoginAccountsInput.parse(input);
    const now = Date.now();
    const normalized = parsed.items.map((it) => ({
      instanceId: it.instanceId,
      account: it.account.trim(),
      password: it.password,
      totpSecret: it.totpSecret?.trim() ? BS.normalizeTotpSecret(it.totpSecret) : '',
    }));
    const toKeep = normalized.filter((it) => it.account || it.password || it.totpSecret);
    const useEnc = this.protector.isAvailable();
    const encPasswords = useEnc
      ? this.protector.encryptBatch(toKeep.map((it) => it.password))
      : toKeep.map((it) => it.password);
    const encTotps = useEnc
      ? this.protector.encryptBatch(toKeep.map((it) => it.totpSecret))
      : toKeep.map((it) => it.totpSecret);
    transaction(this.db, () => {
      for (const it of normalized) {
        if (!it.account && !it.password && !it.totpSecret) {
          Q.run(
            this.db,
            'DELETE FROM bluestacks_login_accounts WHERE instance_id=?',
            it.instanceId,
          );
        }
      }
      toKeep.forEach((it, idx) => {
        const prev = Q.getRow(
          this.db,
          'SELECT account,last_login_status,last_login_error,last_logged_in_account,last_attempt_at FROM bluestacks_login_accounts WHERE instance_id=?',
          it.instanceId,
        );
        const sameAccount = Q.s(prev?.account).trim() === it.account;
        const nextStatus = sameAccount ? Q.s(prev?.last_login_status, 'idle') : 'idle';
        const nextError = sameAccount ? Q.nonEmptyTrimmed(prev?.last_login_error) : null;
        const lastLoggedIn = Q.s(prev?.last_logged_in_account).trim();
        const rawAttempt = Number(prev?.last_attempt_at);
        const lastAttempt =
          sameAccount && Number.isFinite(rawAttempt) && rawAttempt > 0 ? rawAttempt : null;
        Q.run(
          this.db,
          `INSERT INTO bluestacks_login_accounts(instance_id,account,password_enc,totp_secret_enc,last_login_status,last_login_error,last_logged_in_account,last_attempt_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(instance_id) DO UPDATE SET
             account=excluded.account,
             password_enc=excluded.password_enc,
             totp_secret_enc=excluded.totp_secret_enc,
             last_login_status=excluded.last_login_status,
             last_login_error=excluded.last_login_error,
             last_logged_in_account=excluded.last_logged_in_account,
             last_attempt_at=excluded.last_attempt_at,
             updated_at=excluded.updated_at`,
          it.instanceId,
          it.account,
          it.password ? (encPasswords[idx] ?? it.password) : '',
          it.totpSecret ? (encTotps[idx] ?? it.totpSecret) : '',
          nextStatus,
          nextError,
          lastLoggedIn,
          lastAttempt,
          now,
        );
      });
    });
    return this.listLoginAccountsEditable();
  }
  deleteLoginAccounts(input: unknown): number {
    const { instanceIds } = BS.DeleteBluestacksLoginAccountsInput.parse(input);
    const ids = [...new Set(instanceIds)];
    return Number(
      Q.run(
        this.db,
        `DELETE FROM bluestacks_login_accounts WHERE instance_id IN (${ids.map(() => '?').join(',')})`,
        ...ids,
      ).changes ?? 0,
    );
  }
  saveLoginAttemptResult(input: {
    instanceId: string;
    status: BS.BluestacksLoginAccountStatus;
    error?: string | null;
    loggedInAccount?: string | null;
    at?: number;
  }): void {
    const instanceId = z.uuid().parse(input.instanceId);
    const status = BS.BluestacksLoginAccountStatus.parse(input.status);
    const at =
      typeof input.at === 'number' && Number.isFinite(input.at) ? Math.round(input.at) : Date.now();
    const error = input.error ? input.error.trim().slice(0, 240) : null;
    const loggedInAccount = input.loggedInAccount?.trim() ?? '';
    Q.run(
      this.db,
      `INSERT INTO bluestacks_login_accounts(instance_id,account,password_enc,totp_secret_enc,last_login_status,last_login_error,last_logged_in_account,last_attempt_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(instance_id) DO UPDATE SET
         last_login_status=excluded.last_login_status,
         last_login_error=excluded.last_login_error,
         last_logged_in_account=CASE WHEN excluded.last_logged_in_account<>'' THEN excluded.last_logged_in_account ELSE bluestacks_login_accounts.last_logged_in_account END,
         last_attempt_at=excluded.last_attempt_at,
         updated_at=excluded.updated_at`,
      instanceId,
      loggedInAccount,
      '',
      '',
      status,
      error,
      loggedInAccount,
      at,
      at,
    );
  }
}
