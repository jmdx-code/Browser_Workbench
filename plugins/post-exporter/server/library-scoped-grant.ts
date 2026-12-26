import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PostPlatformSchema } from '../../../src/shared/plugin-sdk.js';
import { normalizeFacebookNumericId } from '../shared/fb-page-attribution.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import {
  maskSpreadsheetId,
  type SinglePageUpdateOptions,
  type Stage2ASandboxStatus,
} from './library-write-schema.js';

export const SCOPED_TASK_WRITE_GRANT_FILENAME = 'scoped-task-write-grant.json';

export const ScopedGrantActionSchema = z.enum([
  'append_subsheet_new_rows',
  'update_master_post_count',
  'fill_newly_added_blank_enrichment_cells',
]);
export type ScopedGrantAction = z.infer<typeof ScopedGrantActionSchema>;

export const ScopedGrantTargetSchema = z
  .object({
    pageId: z.string().trim().min(1).max(200),
    platform: PostPlatformSchema,
    expectedProfileUrl: z.string().trim().min(1).max(1000),
    expectedOwnerId: z.string().trim().min(1).max(120).nullable().optional(),
    subSpreadsheetId: z.string().trim().min(5).max(160),
    subSheetGid: z.number().int().min(0),
    label: z.string().trim().max(160).optional(),
    maxNewPosts: z.number().int().min(1).max(2000).optional(),
  })
  .strict();
export type ScopedGrantTarget = z.infer<typeof ScopedGrantTargetSchema>;

export const ScopedGrantFixedConditionSchema = z
  .object({
    dateFrom: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/),
    dateTo: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/),
    timeZone: z.string().trim().min(1).max(64).default('Asia/Shanghai'),
    minLikes: z.number().int().min(0).max(100_000_000).default(2),
    aiOnly: z.literal(true).default(true),
    historyBackfillOnly: z.literal(true).default(true),
  })
  .strict();
export type ScopedGrantFixedCondition = z.infer<typeof ScopedGrantFixedConditionSchema>;

export const ScopedTaskWriteGrantSchema = z
  .object({
    version: z.literal(1).default(1),
    grantId: z.string().trim().min(4).max(120),
    enabled: z.boolean().default(true),
    label: z.string().trim().min(1).max(120).default('限定范围补历史任务授权'),
    accountScope: z.string().trim().min(8).max(128),
    directoryId: z.string().trim().min(1).max(160),
    masterSpreadsheetId: z.string().trim().min(5).max(160),
    masterSheetGid: z.number().int().min(0),
    allowedTargets: z.array(ScopedGrantTargetSchema).min(1).max(50),
    allowedActions: z.array(ScopedGrantActionSchema).min(1).max(10),
    fixedCondition: ScopedGrantFixedConditionSchema,
    consumedPlanIds: z.array(z.string().trim().min(1).max(160)).default([]),
    allowedNewlyAddedPostIdsBySubSheet: z.record(z.string(), z.array(z.string())).default({}),
    autoWriteOnRestart: z.literal(false).default(false),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    revokedAtMs: z.number().int().nonnegative().nullable().default(null),
    updatedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ScopedTaskWriteGrant = z.infer<typeof ScopedTaskWriteGrantSchema>;

export interface ScopedGrantInspectSummary {
  readonly active: boolean;
  readonly grantId: string | null;
  readonly label: string | null;
  readonly directoryId: string | null;
  readonly masterSpreadsheetIdMasked: string | null;
  readonly masterSheetGid: number | null;
  readonly allowedPageIds: readonly string[];
  readonly allowedTargetCount: number;
  readonly allowedActions: readonly ScopedGrantAction[];
  readonly fixedCondition: ScopedGrantFixedCondition | null;
  readonly expiresAtMs: number | null;
  readonly revokedAtMs: number | null;
  readonly reason: string | null;
}

export function normalizeGrantProfileUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.|mbasic\.|web\.)/, '');
    const idParam = u.searchParams.get('id')?.trim() ?? '';
    if (
      host.endsWith('facebook.com') &&
      u.pathname.replace(/\/+$/, '').toLowerCase() === '/profile.php' &&
      /^\d{5,}$/.test(idParam)
    ) {
      return `facebook.com/profile.php?id=${idParam}`;
    }
    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    return `${host}${cleanPath}`;
  } catch {
    return trimmed
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
  }
}

export function makeGrantSubSheetKey(spreadsheetId: string, sheetGid: number): string {
  return `${spreadsheetId.trim()}::${sheetGid}`;
}

export type ScopedGrantDenyReason = {
  readonly code:
    | 'SANDBOX_DISABLED'
    | 'SANDBOX_ACCOUNT_MISMATCH'
    | 'SANDBOX_MASTER_MISMATCH'
    | 'SANDBOX_SUBSHEET_NOT_ALLOWED'
    | 'SANDBOX_GID_INVALID'
    | 'SANDBOX_AUTO_CREATE_FORBIDDEN';
  readonly message: string;
};

export class ScopedTaskWriteGrantStore {
  private readonly filePath: string;
  private overrideGrant: ScopedTaskWriteGrant | null | undefined = undefined;

  constructor(dataDir: string, overrideGrant?: ScopedTaskWriteGrant | null) {
    this.filePath = path.join(dataDir, SCOPED_TASK_WRITE_GRANT_FILENAME);
    if (overrideGrant !== undefined) {
      this.overrideGrant = overrideGrant;
    }
  }

  getFilePath(): string {
    return this.filePath;
  }

  setOverrideGrant(grant: ScopedTaskWriteGrant | null | undefined): void {
    this.overrideGrant = grant;
  }

  loadRawGrant(): ScopedTaskWriteGrant | null {
    if (this.overrideGrant !== undefined) {
      return this.overrideGrant;
    }
    try {
      if (!fs.existsSync(this.filePath)) return null;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = ScopedTaskWriteGrantSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  private persistGrant(next: ScopedTaskWriteGrant): void {
    if (this.overrideGrant !== undefined) {
      this.overrideGrant = next;
      return;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  installGrant(input: unknown): ScopedTaskWriteGrant {
    const parsed = ScopedTaskWriteGrantSchema.parse(input);
    if (parsed.fixedCondition.dateFrom > parsed.fixedCondition.dateTo) {
      throw Error('SCOPED_GRANT_INVALID_DATE_RANGE: 授权起止日期无效');
    }
    this.persistGrant(parsed);
    return parsed;
  }

  revokeGrant(nowMs = Date.now()): { readonly revoked: boolean; readonly grantId: string | null } {
    const current = this.loadRawGrant();
    if (!current) return { revoked: false, grantId: null };
    const next: ScopedTaskWriteGrant = {
      ...current,
      enabled: false,
      revokedAtMs: current.revokedAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };
    this.persistGrant(next);
    return { revoked: true, grantId: current.grantId };
  }

  getActiveGrant(nowMs = Date.now()): {
    readonly grant: ScopedTaskWriteGrant | null;
    readonly reason: string | null;
  } {
    const g = this.loadRawGrant();
    if (!g) return { grant: null, reason: null };
    if (!g.enabled || g.revokedAtMs !== null) {
      return { grant: null, reason: '本次任务级写授权已撤销，已恢复只读保护' };
    }
    if (nowMs > g.expiresAtMs) {
      return { grant: null, reason: '本次任务级写授权已过期，已恢复只读保护' };
    }
    return { grant: g, reason: null };
  }

  inspectSummary(accountScope: string | null, nowMs = Date.now()): ScopedGrantInspectSummary {
    const raw = this.loadRawGrant();
    if (!raw) {
      return {
        active: false,
        grantId: null,
        label: null,
        directoryId: null,
        masterSpreadsheetIdMasked: null,
        masterSheetGid: null,
        allowedPageIds: [],
        allowedTargetCount: 0,
        allowedActions: [],
        fixedCondition: null,
        expiresAtMs: null,
        revokedAtMs: null,
        reason: null,
      };
    }
    const { grant, reason } = this.getActiveGrant(nowMs);
    const scopeMatched = Boolean(grant && accountScope && grant.accountScope === accountScope);
    return {
      active: Boolean(grant && scopeMatched),
      grantId: raw.grantId,
      label: raw.label,
      directoryId: raw.directoryId,
      masterSpreadsheetIdMasked: maskSpreadsheetId(raw.masterSpreadsheetId),
      masterSheetGid: raw.masterSheetGid,
      allowedPageIds: raw.allowedTargets.map((t) => t.pageId),
      allowedTargetCount: raw.allowedTargets.length,
      allowedActions: raw.allowedActions,
      fixedCondition: raw.fixedCondition,
      expiresAtMs: raw.expiresAtMs,
      revokedAtMs: raw.revokedAtMs,
      reason:
        reason ?? (!scopeMatched && grant ? '当前 Google 授权账号与任务授权绑定账号不一致' : null),
    };
  }

  inspectDirectoryStatus(
    accountScope: string | null,
    directory: Pick<LibraryDirectoryRecord, 'id' | 'spreadsheetId' | 'sheetGid'> | null,
    nowMs = Date.now(),
  ): Stage2ASandboxStatus | null {
    const { grant } = this.getActiveGrant(nowMs);
    if (!grant) return null;
    if (!accountScope || accountScope !== grant.accountScope) {
      return {
        enabled: true,
        activeDirectoryWritable: false,
        badgeLabel: '阶段 1 · 只读库',
        reason: '当前 Google 授权账号与本次限定任务授权账号不一致，已拒绝写入',
        allowedSubSheetsCount: grant.allowedTargets.length,
        masterSpreadsheetIdMasked: maskSpreadsheetId(grant.masterSpreadsheetId),
        masterSheetGid: grant.masterSheetGid,
      };
    }
    if (
      !directory ||
      (directory.id && directory.id !== grant.directoryId) ||
      directory.spreadsheetId !== grant.masterSpreadsheetId ||
      directory.sheetGid === null ||
      directory.sheetGid !== grant.masterSheetGid
    ) {
      return {
        enabled: true,
        activeDirectoryWritable: false,
        badgeLabel: '阶段 1 · 只读库',
        reason: '当前目录不在本次限定任务授权范围内（保持只读）',
        allowedSubSheetsCount: grant.allowedTargets.length,
        masterSpreadsheetIdMasked: maskSpreadsheetId(grant.masterSpreadsheetId),
        masterSheetGid: grant.masterSheetGid,
      };
    }
    return {
      enabled: true,
      activeDirectoryWritable: true,
      badgeLabel: grant.label,
      reason: null,
      allowedSubSheetsCount: grant.allowedTargets.length,
      masterSpreadsheetIdMasked: maskSpreadsheetId(grant.masterSpreadsheetId),
      masterSheetGid: grant.masterSheetGid,
    };
  }

  validateWriteTarget(
    input: {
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
    },
    nowMs = Date.now(),
  ):
    | {
        readonly ok: true;
        readonly grant: ScopedTaskWriteGrant;
        readonly target?: ScopedGrantTarget;
      }
    | { readonly ok: false; readonly denial: ScopedGrantDenyReason } {
    const { grant, reason } = this.getActiveGrant(nowMs);
    if (!grant) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_DISABLED',
          message:
            reason ?? '阶段 2A 写入默认关闭：未启用测试副本白名单或限定任务写授权，已拦截写入',
        },
      };
    }
    if (!input.accountScope || input.accountScope !== grant.accountScope) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_ACCOUNT_MISMATCH',
          message: '当前授权账号与本次限定任务授权绑定账号不一致，已拒绝所有云端写入',
        },
      };
    }
    if (input.directoryId && input.directoryId !== grant.directoryId) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_MASTER_MISMATCH',
          message: '当前目录 ID 与本次限定任务授权目录不一致，已阻止写入',
        },
      };
    }
    if (
      input.masterSheetGid === null ||
      !Number.isInteger(input.masterSheetGid) ||
      input.masterSheetGid < 0
    ) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_GID_INVALID',
          message: '母表缺少有效数字 gid，拒绝模糊回退写入',
        },
      };
    }
    if (
      input.masterSpreadsheetId !== grant.masterSpreadsheetId ||
      input.masterSheetGid !== grant.masterSheetGid
    ) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_MASTER_MISMATCH',
          message: `母表目标不在本次限定任务授权范围内（${maskSpreadsheetId(input.masterSpreadsheetId)}#gid=${input.masterSheetGid}）`,
        },
      };
    }
    if (
      input.targetSheetGid === null ||
      !Number.isInteger(input.targetSheetGid) ||
      input.targetSheetGid < 0
    ) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_GID_INVALID',
          message: '目标工作表缺少有效数字 gid，拒绝写入',
        },
      };
    }
    if (input.requiredAction && !grant.allowedActions.includes(input.requiredAction)) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_AUTO_CREATE_FORBIDDEN',
          message: `本次限定任务授权不允许执行动作：${input.requiredAction}`,
        },
      };
    }

    if (input.targetKind === 'master') {
      if (
        input.targetSpreadsheetId !== grant.masterSpreadsheetId ||
        input.targetSheetGid !== grant.masterSheetGid
      ) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_MASTER_MISMATCH',
            message: '母表写入目标与本次限定任务授权母表不一致，已阻止写回',
          },
        };
      }
      if (!grant.allowedActions.includes('update_master_post_count')) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_MASTER_MISMATCH',
            message: '本次限定任务授权未开放母表库存计数更新',
          },
        };
      }
      return { ok: true, grant };
    }

    const matchedBySub = grant.allowedTargets.find(
      (t) =>
        t.subSpreadsheetId === input.targetSpreadsheetId && t.subSheetGid === input.targetSheetGid,
    );
    if (!matchedBySub) {
      return {
        ok: false,
        denial: {
          code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
          message: `子表目标不在本次限定任务授权名单内（${maskSpreadsheetId(input.targetSpreadsheetId)}#gid=${input.targetSheetGid}），已拦截`,
        },
      };
    }

    if (input.page) {
      const matchedByPage = grant.allowedTargets.find((t) => t.pageId === input.page?.id);
      if (!matchedByPage) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
            message: `专页「${input.page.id}」不在本次限定任务授权名单内（禁止跨页/第四页写入）`,
          },
        };
      }
      if (
        matchedByPage.subSpreadsheetId !== input.targetSpreadsheetId ||
        matchedByPage.subSheetGid !== input.targetSheetGid
      ) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
            message: `专页「${input.page.id}」的子表绑定已被调换或改绑，与任务授权不符，已阻止写入`,
          },
        };
      }
      if (matchedByPage.platform !== input.page.platform) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
            message: `专页平台不匹配（授权 ${matchedByPage.platform}，实际 ${input.page.platform}），已阻止同名异平台写入`,
          },
        };
      }
      const expectedUrl = normalizeGrantProfileUrl(matchedByPage.expectedProfileUrl);
      const actualUrl = normalizeGrantProfileUrl(input.page.pageUrl);
      if (expectedUrl && actualUrl && expectedUrl !== actualUrl) {
        return {
          ok: false,
          denial: {
            code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
            message:
              '专页主页链接已变化（检测到移行或同名异页），与本次限定任务授权不符，已阻止写入',
          },
        };
      }
      if (matchedByPage.expectedOwnerId && input.resolvedOwnerId) {
        const expOwner = normalizeFacebookNumericId(matchedByPage.expectedOwnerId);
        const actOwner = normalizeFacebookNumericId(input.resolvedOwnerId);
        if (expOwner && actOwner && expOwner !== actOwner) {
          return {
            ok: false,
            denial: {
              code: 'SANDBOX_SUBSHEET_NOT_ALLOWED',
              message: `专页数字身份不匹配（授权 ${expOwner}，实际 ${actOwner}），已阻止写入`,
            },
          };
        }
      }
    }

    return { ok: true, grant, target: matchedBySub };
  }

  /**
   * Enforces that execution options under an active scoped grant can ONLY narrow (never expand)
   * the authorized fixed date range, minimum likes, append-only duplicate policy, and strict AI-only mode.
   */
  validateOptionsAgainstGrant(
    options: Pick<
      SinglePageUpdateOptions,
      'dateFrom' | 'dateTo' | 'timeZone' | 'minLikes' | 'duplicatePolicy' | 'enrich'
    > & { readonly historyBackfillMode?: boolean },
    nowMs = Date.now(),
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const { grant } = this.getActiveGrant(nowMs);
    if (!grant) return { ok: true };
    const fixed = grant.fixedCondition;
    const df = options.dateFrom?.trim() ?? '';
    const dt = options.dateTo?.trim() ?? '';
    if (!df || !dt) {
      return {
        ok: false,
        reason: `SCOPED_GRANT_CONDITION_MISMATCH: 本次任务授权仅允许固定日期窗（${fixed.dateFrom} 至 ${fixed.dateTo}），禁止退化为近 N 天`,
      };
    }
    if (df < fixed.dateFrom || dt > fixed.dateTo || df > dt) {
      return {
        ok: false,
        reason: `SCOPED_GRANT_SCOPE_EXPANDED: 请求日期窗（${df} 至 ${dt}）超出任务授权范围（${fixed.dateFrom} 至 ${fixed.dateTo}），范围只准缩小不准扩大`,
      };
    }
    if (options.minLikes < fixed.minLikes) {
      return {
        ok: false,
        reason: `SCOPED_GRANT_SCOPE_EXPANDED: 最低点赞 ${options.minLikes} 低于任务授权下限 ${fixed.minLikes}`,
      };
    }
    if (options.duplicatePolicy !== 'skip') {
      return {
        ok: false,
        reason: 'SCOPED_GRANT_ACTION_FORBIDDEN: 本次任务授权仅允许追加新行（skip），禁止修改旧行',
      };
    }
    if (options.enrich?.autoEnrich) {
      if (options.enrich.disallowGoogleFallback !== true) {
        return {
          ok: false,
          reason: 'SCOPED_GRANT_AI_ONLY_REQUIRED: 本次任务授权强制禁止谷歌翻译回退',
        };
      }
      if (options.enrich.translateText && options.enrich.textTranslationEngine === 'google') {
        return {
          ok: false,
          reason: 'SCOPED_GRANT_AI_ONLY_REQUIRED: 本次任务授权仅允许使用授权免费 AI 翻译引擎',
        };
      }
    }
    return { ok: true };
  }

  /**
   * One-time plan consumption guard: prevents replaying an already-consumed planId under the grant.
   */
  consumePlanIdOnce(
    planId: string,
    nowMs = Date.now(),
  ): { readonly ok: boolean; readonly reason: string | null } {
    const { grant, reason } = this.getActiveGrant(nowMs);
    if (!grant) return { ok: false, reason: reason ?? '任务授权未激活' };
    const clean = planId.trim();
    if (!clean) return { ok: false, reason: '缺少计划标识' };
    if (grant.consumedPlanIds.includes(clean)) {
      return {
        ok: false,
        reason: 'SCOPED_GRANT_PLAN_ALREADY_CONSUMED: 该确认计划已一次性消费，禁止重复提交',
      };
    }
    this.persistGrant({
      ...grant,
      consumedPlanIds: [...grant.consumedPlanIds, clean],
      updatedAtMs: nowMs,
    });
    return { ok: true, reason: null };
  }

  recordConfirmedNewlyAddedPostIds(
    spreadsheetId: string,
    sheetGid: number,
    postIds: readonly string[],
    nowMs = Date.now(),
  ): void {
    const { grant } = this.getActiveGrant(nowMs);
    if (!grant || postIds.length === 0) return;
    const key = makeGrantSubSheetKey(spreadsheetId, sheetGid);
    const prev = grant.allowedNewlyAddedPostIdsBySubSheet[key] ?? [];
    const merged = [...new Set([...prev, ...postIds.map((p) => p.trim()).filter(Boolean)])];
    this.persistGrant({
      ...grant,
      allowedNewlyAddedPostIdsBySubSheet: {
        ...grant.allowedNewlyAddedPostIdsBySubSheet,
        [key]: merged,
      },
      updatedAtMs: nowMs,
    });
  }

  isPostIdAllowedForNewlyAddedEnrichment(
    spreadsheetId: string,
    sheetGid: number,
    postId: string,
    nowMs = Date.now(),
  ): boolean {
    const { grant } = this.getActiveGrant(nowMs);
    if (!grant) return true;
    if (!grant.allowedActions.includes('fill_newly_added_blank_enrichment_cells')) {
      return false;
    }
    const key = makeGrantSubSheetKey(spreadsheetId, sheetGid);
    const allowed = grant.allowedNewlyAddedPostIdsBySubSheet[key] ?? [];
    return allowed.includes(postId.trim());
  }
}
