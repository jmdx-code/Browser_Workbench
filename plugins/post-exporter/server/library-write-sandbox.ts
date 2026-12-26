import fs from 'node:fs';
import path from 'node:path';
import {
  SheetsWriteAbortedBeforeSendError,
  isAbortedBeforeSendError,
  type PluginGoogleSheetsFacade,
} from '../../../src/shared/plugin-sdk.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import type { LibraryRequestMetricsTracker } from './library-sync.js';
import {
  SheetsQuotaAbortedError,
  getActivePreAcquiredWritePermit,
  runWithManagedSheetsQuotaCall,
  type AccountSheetsQuotaScheduler,
  type BatchSheetsMetricsCollector,
  type SheetsQuotaPermit,
  type SheetsQuotaWaitNotice,
} from './library-sheets-quota.js';
import {
  Stage2ASandboxConfigSchema,
  maskSpreadsheetId,
  type SinglePageUpdateOptions,
  type Stage2ASandboxConfig,
  type Stage2ASandboxStatus,
} from './library-write-schema.js';
import {
  ScopedTaskWriteGrantStore,
  type ScopedGrantAction,
  type ScopedGrantInspectSummary,
  type ScopedTaskWriteGrant,
} from './library-scoped-grant.js';

export const STAGE2A_SANDBOX_CONFIG_FILENAME = 'stage2a-sandbox.json';

export type SandboxDeniedCode =
  | 'SANDBOX_DISABLED'
  | 'SANDBOX_ACCOUNT_MISMATCH'
  | 'SANDBOX_MASTER_MISMATCH'
  | 'SANDBOX_SUBSHEET_NOT_ALLOWED'
  | 'SANDBOX_GID_INVALID'
  | 'SANDBOX_AUTO_CREATE_FORBIDDEN'
  | 'CONCURRENT_WRITE_LOCKED';

export class SandboxWriteDeniedError extends Error {
  readonly code: SandboxDeniedCode;

  constructor(code: SandboxDeniedCode, message: string) {
    super(message);
    this.name = 'SandboxWriteDeniedError';
    this.code = code;
  }
}

export interface SandboxTargetCheckInput {
  readonly accountScope: string;
  readonly directoryId?: string;
  readonly masterSpreadsheetId: string;
  readonly masterSheetGid: number | null;
  readonly targetKind: 'master' | 'subsheet';
  readonly targetSpreadsheetId: string;
  readonly targetSheetGid: number | null;
  readonly page?: Pick<
    LibraryPageRecord,
    'id' | 'platform' | 'pageUrl' | 'subSheetSpreadsheetId' | 'subSheetGid'
  > | null;
  readonly resolvedOwnerId?: string | null;
  readonly requiredAction?: ScopedGrantAction;
}

export interface SandboxLinkAuditEntry {
  readonly pageId: string;
  readonly pageName: string;
  readonly sheetRowNumber: number;
  readonly subSpreadsheetId: string;
  readonly subSheetGid: number | null;
  readonly allowed: boolean;
  readonly reason: string;
}

export interface SandboxLinkAuditReport {
  readonly totalPages: number;
  readonly linkedPages: number;
  readonly allowedPages: number;
  readonly rejectedPages: number;
  readonly rejectedEntries: readonly SandboxLinkAuditEntry[];
}

export class Stage2ASandboxGuard {
  private readonly configPath: string;
  private readonly scopedGrantStore: ScopedTaskWriteGrantStore;
  private overrideConfig: Stage2ASandboxConfig | null | undefined = undefined;
  private readonly activeLocks = new Map<
    string,
    { readonly ownerId: string; readonly batchId: string; readonly acquiredAtMs: number }
  >();

  constructor(dataDir: string, overrideConfig?: Stage2ASandboxConfig | null) {
    this.configPath = path.join(dataDir, STAGE2A_SANDBOX_CONFIG_FILENAME);
    this.scopedGrantStore = new ScopedTaskWriteGrantStore(dataDir);
    if (overrideConfig !== undefined) {
      this.overrideConfig = overrideConfig;
    }
  }

  getScopedGrantStore(): ScopedTaskWriteGrantStore {
    return this.scopedGrantStore;
  }

  getActiveScopedGrant(nowMs = Date.now()): ScopedTaskWriteGrant | null {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return null;
    return this.scopedGrantStore.getActiveGrant(nowMs).grant;
  }

  inspectScopedGrant(accountScope: string | null, nowMs = Date.now()): ScopedGrantInspectSummary {
    return this.scopedGrantStore.inspectSummary(accountScope, nowMs);
  }

  hasWriteAuthorityEnabled(nowMs = Date.now()): boolean {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return true;
    return this.scopedGrantStore.getActiveGrant(nowMs).grant !== null;
  }

  assertOptionsAllowedForActiveGrant(
    options: Pick<
      SinglePageUpdateOptions,
      'dateFrom' | 'dateTo' | 'timeZone' | 'minLikes' | 'duplicatePolicy' | 'enrich'
    > & { readonly historyBackfillMode?: boolean },
    nowMs = Date.now(),
  ): void {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return;
    const res = this.scopedGrantStore.validateOptionsAgainstGrant(options, nowMs);
    if (!res.ok) {
      throw new SandboxWriteDeniedError('SANDBOX_SUBSHEET_NOT_ALLOWED', res.reason);
    }
  }

  consumeScopedGrantPlanOnce(planId: string, nowMs = Date.now()): void {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return;
    const active = this.scopedGrantStore.getActiveGrant(nowMs).grant;
    if (!active) return;
    const res = this.scopedGrantStore.consumePlanIdOnce(planId, nowMs);
    if (!res.ok) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_SUBSHEET_NOT_ALLOWED',
        res.reason ?? 'SCOPED_GRANT_PLAN_ALREADY_CONSUMED',
      );
    }
  }

  recordScopedGrantNewlyAddedPostIds(
    spreadsheetId: string,
    sheetGid: number,
    postIds: readonly string[],
    nowMs = Date.now(),
  ): void {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return;
    this.scopedGrantStore.recordConfirmedNewlyAddedPostIds(spreadsheetId, sheetGid, postIds, nowMs);
  }

  isPostIdAllowedForBackfillUnderGrant(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    nowMs = Date.now(),
  ): boolean {
    const cfg = this.loadConfig();
    if (cfg && cfg.enabled) return true;
    return this.scopedGrantStore.isPostIdAllowedForNewlyAddedEnrichment(
      spreadsheetId,
      sheetGid,
      postId,
      nowMs,
    );
  }

  getConfigPath(): string {
    return this.configPath;
  }

  setOverrideConfig(config: Stage2ASandboxConfig | null | undefined): void {
    this.overrideConfig = config;
  }

  loadConfig(): Stage2ASandboxConfig | null {
    if (this.overrideConfig !== undefined) {
      return this.overrideConfig;
    }
    try {
      if (!fs.existsSync(this.configPath)) {
        return null;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = Stage2ASandboxConfigSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        return null;
      }
      return parsed.data;
    } catch {
      return null;
    }
  }

  inspectDirectory(
    accountScope: string | null,
    directory:
      | (Pick<LibraryDirectoryRecord, 'spreadsheetId' | 'sheetGid'> & {
          readonly id?: string;
        })
      | null,
  ): Stage2ASandboxStatus {
    const cfg = this.loadConfig();
    if (!cfg || !cfg.enabled) {
      const grantStatus = this.scopedGrantStore.inspectDirectoryStatus(
        accountScope,
        directory
          ? {
              id: directory.id ?? '',
              spreadsheetId: directory.spreadsheetId,
              sheetGid: directory.sheetGid,
            }
          : null,
      );
      if (grantStatus) return grantStatus;
      return {
        enabled: false,
        activeDirectoryWritable: false,
        badgeLabel: '阶段 1 · 只读库',
        reason: '未启用阶段 2A 本地测试副本配置，所有目录保持只读',
        allowedSubSheetsCount: 0,
        masterSpreadsheetIdMasked: null,
        masterSheetGid: null,
      };
    }

    if (!accountScope || accountScope !== cfg.allowedAccountScope) {
      return {
        enabled: true,
        activeDirectoryWritable: false,
        badgeLabel: '阶段 1 · 只读库',
        reason: '当前 Google 授权账号与测试副本白名单账号不一致，已拒绝写入',
        allowedSubSheetsCount: cfg.allowedSubSheets.length,
        masterSpreadsheetIdMasked: maskSpreadsheetId(cfg.masterSpreadsheetId),
        masterSheetGid: cfg.masterSheetGid,
      };
    }

    if (
      !directory ||
      directory.spreadsheetId !== cfg.masterSpreadsheetId ||
      directory.sheetGid === null ||
      directory.sheetGid !== cfg.masterSheetGid
    ) {
      return {
        enabled: true,
        activeDirectoryWritable: false,
        badgeLabel: '阶段 1 · 只读库',
        reason: '当前目录非授权测试副本（生产目录强制保持只读）',
        allowedSubSheetsCount: cfg.allowedSubSheets.length,
        masterSpreadsheetIdMasked: maskSpreadsheetId(cfg.masterSpreadsheetId),
        masterSheetGid: cfg.masterSheetGid,
      };
    }

    return {
      enabled: true,
      activeDirectoryWritable: true,
      badgeLabel: cfg.label || '测试副本',
      reason: null,
      allowedSubSheetsCount: cfg.allowedSubSheets.length,
      masterSpreadsheetIdMasked: maskSpreadsheetId(cfg.masterSpreadsheetId),
      masterSheetGid: cfg.masterSheetGid,
    };
  }

  assertWriteTargetAllowed(input: SandboxTargetCheckInput): Stage2ASandboxConfig {
    const cfg = this.loadConfig();
    if (!cfg || !cfg.enabled) {
      const grantCheck = this.scopedGrantStore.validateWriteTarget(input);
      if (grantCheck.ok) {
        return {
          version: 1,
          enabled: true,
          allowedAccountScope: grantCheck.grant.accountScope,
          allowedAccountEmailMasked: '',
          masterSpreadsheetId: grantCheck.grant.masterSpreadsheetId,
          masterSheetGid: grantCheck.grant.masterSheetGid,
          allowedSubSheets: grantCheck.grant.allowedTargets.map((t) => ({
            spreadsheetId: t.subSpreadsheetId,
            sheetGid: t.subSheetGid,
            ...(t.label ? { label: t.label } : {}),
          })),
          allowAutoCreateSubSheet: false,
          label: grantCheck.grant.label,
        };
      }
      throw new SandboxWriteDeniedError(grantCheck.denial.code, grantCheck.denial.message);
    }

    if (!input.accountScope || input.accountScope !== cfg.allowedAccountScope) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_ACCOUNT_MISMATCH',
        '当前授权账号与测试副本允许账号不一致，已拒绝所有云端写入',
      );
    }

    if (
      input.masterSheetGid === null ||
      !Number.isInteger(input.masterSheetGid) ||
      input.masterSheetGid < 0
    ) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_GID_INVALID',
        '测试母表缺少有效数字 gid，拒绝模糊回退写入',
      );
    }

    if (
      input.masterSpreadsheetId !== cfg.masterSpreadsheetId ||
      input.masterSheetGid !== cfg.masterSheetGid
    ) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_MASTER_MISMATCH',
        `母表目标未在测试副本白名单中（拒绝写入生产表或未放行目录：${maskSpreadsheetId(input.masterSpreadsheetId)}#gid=${input.masterSheetGid}）`,
      );
    }

    if (
      input.targetSheetGid === null ||
      !Number.isInteger(input.targetSheetGid) ||
      input.targetSheetGid < 0
    ) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_GID_INVALID',
        '目标工作表缺少有效数字 gid，禁止自动回退到首表或同名表',
      );
    }

    if (input.targetKind === 'master') {
      if (
        input.targetSpreadsheetId !== cfg.masterSpreadsheetId ||
        input.targetSheetGid !== cfg.masterSheetGid
      ) {
        throw new SandboxWriteDeniedError(
          'SANDBOX_MASTER_MISMATCH',
          '母表写入目标与放行测试母表不一致，已阻止写回',
        );
      }
      return cfg;
    }

    const matchedSub = cfg.allowedSubSheets.find(
      (entry) =>
        entry.spreadsheetId === input.targetSpreadsheetId &&
        entry.sheetGid === input.targetSheetGid,
    );
    if (!matchedSub) {
      throw new SandboxWriteDeniedError(
        'SANDBOX_SUBSHEET_NOT_ALLOWED',
        `子表目标未在测试副本白名单中（${maskSpreadsheetId(input.targetSpreadsheetId)}#gid=${input.targetSheetGid}），已拦截写入以防误写生产子表`,
      );
    }

    return cfg;
  }

  /**
   * Checks whether batch auto-create of new sub-sheets is explicitly authorized for this master sheet.
   * Always returns `{ allowed: false }` when sandbox is disabled or `allowAutoCreateSubSheet` is not true.
   */
  isAutoCreateSubSheetAllowed(input: {
    readonly accountScope: string;
    readonly masterSpreadsheetId: string;
    readonly masterSheetGid: number | null;
  }): {
    readonly allowed: boolean;
    readonly folderId: string | null;
    readonly templateId: string | null;
    readonly reason: string | null;
  } {
    const cfg = this.loadConfig();
    if (!cfg || !cfg.enabled) {
      return {
        allowed: false,
        folderId: null,
        templateId: null,
        reason: '当前为只读环境，未启用写入与自动建表许可',
      };
    }
    if (!input.accountScope || input.accountScope !== cfg.allowedAccountScope) {
      return {
        allowed: false,
        folderId: null,
        templateId: null,
        reason: '当前授权账号与白名单账号不一致，禁止自动建表',
      };
    }
    if (
      input.masterSheetGid === null ||
      input.masterSpreadsheetId !== cfg.masterSpreadsheetId ||
      input.masterSheetGid !== cfg.masterSheetGid
    ) {
      return {
        allowed: false,
        folderId: null,
        templateId: null,
        reason: '当前目录未在放行白名单内，禁止自动建表',
      };
    }
    if (!cfg.allowAutoCreateSubSheet) {
      return {
        allowed: false,
        folderId: null,
        templateId: null,
        reason: '该专页未关联有效子表或缺少数字 gid（当前沙盒未开启自动建表）',
      };
    }
    return {
      allowed: true,
      folderId: cfg.subSheetFolderId ?? null,
      templateId: cfg.subSheetTemplateId ?? null,
      reason: null,
    };
  }

  /**
   * Registers a formally created sub-sheet into the current sandbox allowlist so subsequent
   * Stage 2A RAW append and readback guards treat it identically to an existing allowed sub-sheet.
   */
  registerAutoCreatedSubSheet(entry: {
    readonly spreadsheetId: string;
    readonly sheetGid: number;
    readonly label?: string;
  }): void {
    const cfg = this.loadConfig();
    if (!cfg || !cfg.enabled || !cfg.allowAutoCreateSubSheet) return;
    const exists = cfg.allowedSubSheets.some(
      (s) => s.spreadsheetId === entry.spreadsheetId && s.sheetGid === entry.sheetGid,
    );
    if (exists) return;
    const nextCfg: Stage2ASandboxConfig = {
      ...cfg,
      allowedSubSheets: [
        ...cfg.allowedSubSheets,
        {
          spreadsheetId: entry.spreadsheetId,
          sheetGid: entry.sheetGid,
          ...(entry.label ? { label: entry.label.slice(0, 120) } : {}),
        },
      ],
      updatedAtMs: Date.now(),
    };
    if (this.overrideConfig !== undefined) {
      this.overrideConfig = nextCfg;
      return;
    }
    try {
      fs.writeFileSync(this.configPath, JSON.stringify(nextCfg, null, 2), 'utf8');
    } catch {
      this.overrideConfig = nextCfg;
    }
  }

  /**
   * Audits EVERY linked page in a sandbox directory to prove no link still points to production.
   */
  auditDirectoryLinks(
    accountScope: string,
    directory: Pick<LibraryDirectoryRecord, 'spreadsheetId' | 'sheetGid'>,
    pages: readonly Pick<
      LibraryPageRecord,
      'id' | 'pageName' | 'sheetRowNumber' | 'subSheetSpreadsheetId' | 'subSheetGid'
    >[],
  ): SandboxLinkAuditReport {
    const linked = pages.filter((p) => p.subSheetSpreadsheetId.trim().length > 0);
    const rejectedEntries: SandboxLinkAuditEntry[] = [];
    let allowedPages = 0;
    for (const p of linked) {
      try {
        this.assertWriteTargetAllowed({
          accountScope,
          masterSpreadsheetId: directory.spreadsheetId,
          masterSheetGid: directory.sheetGid,
          targetKind: 'subsheet',
          targetSpreadsheetId: p.subSheetSpreadsheetId,
          targetSheetGid: p.subSheetGid,
        });
        allowedPages += 1;
      } catch (err) {
        rejectedEntries.push({
          pageId: p.id,
          pageName: p.pageName,
          sheetRowNumber: p.sheetRowNumber,
          subSpreadsheetId: p.subSheetSpreadsheetId,
          subSheetGid: p.subSheetGid,
          allowed: false,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      totalPages: pages.length,
      linkedPages: linked.length,
      allowedPages,
      rejectedPages: rejectedEntries.length,
      rejectedEntries,
    };
  }

  tryAcquireLocks(
    lockKeys: readonly string[],
    ownerId: string,
    batchId?: string,
  ): { ok: true } | { ok: false; lockedKey: string; holderBatchId: string; holderOwnerId: string } {
    const uniqueKeys = [...new Set(lockKeys.filter((k) => k.trim().length > 0))];
    for (const key of uniqueKeys) {
      const existing = this.activeLocks.get(key);
      if (existing) {
        return {
          ok: false,
          lockedKey: key,
          holderBatchId: existing.batchId,
          holderOwnerId: existing.ownerId,
        };
      }
    }
    const now = Date.now();
    const resolvedBatchId = batchId ?? ownerId;
    for (const key of uniqueKeys) {
      this.activeLocks.set(key, { ownerId, batchId: resolvedBatchId, acquiredAtMs: now });
    }
    return { ok: true };
  }

  releaseLocksForOwner(ownerId: string): void {
    for (const [key, holder] of this.activeLocks.entries()) {
      if (holder.ownerId === ownerId) {
        this.activeLocks.delete(key);
      }
    }
  }

  releaseLocksForBatch(batchId: string): void {
    for (const [key, holder] of this.activeLocks.entries()) {
      if (holder.batchId === batchId || holder.ownerId === batchId) {
        this.activeLocks.delete(key);
      }
    }
  }

  /**
   * Defense-in-depth wrapper: re-checks sandbox allowlist right before EVERY actual remote write call
   * and forbids any auto-create tab/spreadsheet call in Stage 2A.
   */
  createGuardedSheetsFacade(params: {
    readonly rawSheets: PluginGoogleSheetsFacade;
    readonly accountScope: string;
    readonly directoryId?: string;
    readonly masterSpreadsheetId: string;
    readonly masterSheetGid: number;
    readonly expectedTargetKind: 'master' | 'subsheet';
    readonly expectedSpreadsheetId: string;
    readonly expectedSheetGid: number;
    readonly expectedSheetTitle: string;
    readonly page?: Pick<
      LibraryPageRecord,
      'id' | 'platform' | 'pageUrl' | 'subSheetSpreadsheetId' | 'subSheetGid'
    > | null;
    readonly resolvedOwnerId?: string | null;
    readonly requiredAction?: ScopedGrantAction;
    readonly metrics?: LibraryRequestMetricsTracker;
    readonly collector?: BatchSheetsMetricsCollector;
    readonly quota?: AccountSheetsQuotaScheduler;
    readonly signal?: AbortSignal | null;
    readonly onQuotaWait?: (notice: SheetsQuotaWaitNotice) => void;
    readonly onWriteCall?: () => void;
    readonly verifyBeforeWrite?: () => Promise<void>;
  }): PluginGoogleSheetsFacade {
    const {
      rawSheets,
      accountScope,
      directoryId,
      masterSpreadsheetId,
      masterSheetGid,
      expectedTargetKind,
      expectedSpreadsheetId,
      expectedSheetGid,
      expectedSheetTitle,
      page,
      resolvedOwnerId,
      requiredAction,
      metrics,
      collector,
      quota,
      signal,
      onQuotaWait,
      onWriteCall,
      verifyBeforeWrite,
    } = params;

    const verifyExactCallTarget = (spreadsheetId: string, sheetName: string) => {
      if (spreadsheetId !== expectedSpreadsheetId) {
        throw new SandboxWriteDeniedError(
          expectedTargetKind === 'master'
            ? 'SANDBOX_MASTER_MISMATCH'
            : 'SANDBOX_SUBSHEET_NOT_ALLOWED',
          `实际写调用文件 ID 与预期目标不符（预期 ${maskSpreadsheetId(expectedSpreadsheetId)}，实际 ${maskSpreadsheetId(spreadsheetId)}）`,
        );
      }
      if (sheetName !== expectedSheetTitle) {
        throw new SandboxWriteDeniedError(
          'SANDBOX_GID_INVALID',
          `实际写调用页签名称与 gid=${expectedSheetGid} 核对名称不符（预期「${expectedSheetTitle}」，实际「${sheetName}」）`,
        );
      }
      this.assertWriteTargetAllowed({
        accountScope,
        ...(directoryId ? { directoryId } : {}),
        masterSpreadsheetId,
        masterSheetGid,
        targetKind: expectedTargetKind,
        targetSpreadsheetId: spreadsheetId,
        targetSheetGid: expectedSheetGid,
        ...(page !== undefined ? { page } : {}),
        ...(resolvedOwnerId !== undefined ? { resolvedOwnerId } : {}),
        ...(requiredAction ? { requiredAction } : {}),
      });
    };

    const recordRead = async <T>(
      target: string,
      estimatedCalls: number,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const execute = () => {
        const run = () => (metrics ? metrics.track('sheets_read', target, fn) : fn());
        return collector ? collector.trackHostCall('read', estimatedCalls, run) : run();
      };
      return runWithManagedSheetsQuotaCall({
        accountScope,
        kind: 'read',
        priority: 'high',
        ...(quota ? { quota } : {}),
        ...(collector ? { collector } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(onQuotaWait ? { onQuotaWait } : {}),
        fn: execute,
      });
    };
    const recordWrite = async <T>(
      spreadsheetId: string,
      sheetName: string,
      target: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const handleWait = (notice: SheetsQuotaWaitNotice): void => {
        collector?.recordQuotaWait(notice.waitMs);
        onQuotaWait?.(notice);
      };
      let activePermit: SheetsQuotaPermit | null = null;
      if (quota) {
        const carried = getActivePreAcquiredWritePermit();
        if (
          carried &&
          !carried.consumed &&
          carried.accountScope === accountScope &&
          carried.kind === 'write'
        ) {
          activePermit = carried;
        } else {
          activePermit = await quota.acquire({
            accountScope,
            kind: 'write',
            priority: 'high',
            signal: signal ?? null,
            onWait: handleWait,
          });
        }
      }
      // Always re-verify live allowlist + OAuth AFTER any quota wait and immediately BEFORE HTTP write!
      verifyExactCallTarget(spreadsheetId, sheetName);
      if (signal?.aborted) {
        throw new SheetsWriteAbortedBeforeSendError();
      }
      if (verifyBeforeWrite) await verifyBeforeWrite();
      // Final synchronous stop check AFTER verifyBeforeWrite and BEFORE calling the write SDK (Cases 06-08)!
      if (signal?.aborted) {
        throw new SheetsWriteAbortedBeforeSendError();
      }
      const execute = () => {
        const run = () => {
          if (signal?.aborted) {
            throw new SheetsWriteAbortedBeforeSendError();
          }
          return metrics ? metrics.track('sheets_write', target, fn) : fn();
        };
        return collector ? collector.trackHostCall('write', 1, run) : run();
      };
      let writeCounted = false;
      try {
        const res = await runWithManagedSheetsQuotaCall({
          accountScope,
          kind: 'write',
          priority: 'high',
          ...(quota ? { quota } : {}),
          ...(collector ? { collector } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(onQuotaWait ? { onQuotaWait } : {}),
          preAcquiredPermit: activePermit,
          fn: execute,
        });
        onWriteCall?.();
        writeCounted = true;
        return res;
      } catch (err) {
        if (
          !writeCounted &&
          !isAbortedBeforeSendError(err) &&
          !(err instanceof SheetsQuotaAbortedError)
        ) {
          onWriteCall?.();
        }
        throw err;
      }
    };

    return {
      status: () => rawSheets.status(),
      parseSpreadsheetId: (raw) => rawSheets.parseSpreadsheetId(raw),
      ...(rawSheets.parseDriveFolderId
        ? { parseDriveFolderId: (raw: string) => rawSheets.parseDriveFolderId?.(raw) ?? '' }
        : {}),
      getSpreadsheetMeta: (id) =>
        recordRead(`meta:${id}`, 1, () => rawSheets.getSpreadsheetMeta(id)),
      readSheetValues: (id, name) =>
        recordRead(`values:${id}/${name}`, 2, () => rawSheets.readSheetValues(id, name)),
      ...(rawSheets.readHeaderRow
        ? {
            readHeaderRow: (id: string, name: string) =>
              recordRead(`header:${id}/${name}`, 1, () =>
                rawSheets.readHeaderRow ? rawSheets.readHeaderRow(id, name) : Promise.resolve([]),
              ),
          }
        : {}),
      ...(rawSheets.readColumnValues
        ? {
            readColumnValues: (id: string, name: string, colIndex: number) =>
              recordRead(`col:${id}/${name}#${colIndex}`, 1, () =>
                rawSheets.readColumnValues
                  ? rawSheets.readColumnValues(id, name, colIndex)
                  : Promise.resolve([]),
              ),
          }
        : {}),
      ...(rawSheets.readRanges
        ? {
            readRanges: (id, ranges, options) => {
              if (ranges.length === 0) return Promise.resolve([]);
              return recordRead(`batchGet:${id}(${ranges.length})`, 1, () =>
                rawSheets.readRanges
                  ? rawSheets.readRanges(id, ranges, options)
                  : Promise.resolve([]),
              );
            },
          }
        : {}),
      ensureSheetTab: async () => {
        throw new SandboxWriteDeniedError(
          'SANDBOX_AUTO_CREATE_FORBIDDEN',
          '阶段 2A 禁止缺失目标时自动创建工作表，请先核对测试副本 gid',
        );
      },
      createSpreadsheet: async () => {
        throw new SandboxWriteDeniedError(
          'SANDBOX_AUTO_CREATE_FORBIDDEN',
          '阶段 2A 禁止自动创建新表格，仅允许写入已放行测试副本',
        );
      },
      batchUpdateCells: async (spreadsheetId, sheetName, updates, options) => {
        verifyExactCallTarget(spreadsheetId, sheetName);
        return recordWrite(
          spreadsheetId,
          sheetName,
          `batchUpdate:${spreadsheetId}/${sheetName}(${updates.length})`,
          () =>
            rawSheets.batchUpdateCells(spreadsheetId, sheetName, updates, {
              ...options,
              singleAttempt: true,
            }),
        );
      },
      appendRows: async (spreadsheetId, sheetName, rows, options) => {
        verifyExactCallTarget(spreadsheetId, sheetName);
        return recordWrite(
          spreadsheetId,
          sheetName,
          `appendRows:${spreadsheetId}/${sheetName}(${rows.length})`,
          () =>
            rawSheets.appendRows(spreadsheetId, sheetName, rows, {
              ...options,
              singleAttempt: true,
            }),
        );
      },
    };
  }
}
