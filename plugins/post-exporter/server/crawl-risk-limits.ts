import type { PluginSqliteDatabase, PostPlatform } from '../../../src/shared/plugin-sdk.js';
import { DEFAULT_BUSINESS_TIMEZONE, formatBusinessCalendarYmd } from './types.js';

export const DEFAULT_DAILY_MAX_PAGES = 120;
export const DEFAULT_DAILY_MAX_POSTS = 3000;
export const EMPTY_200_BREAKER_THRESHOLD = 2;
export const EMPTY_200_COOLDOWN_MS = 180_000;
export const DEFAULT_SAFE_PAGES_PER_ROUND = 25;

export const CRAWL_RISK_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS crawl_risk_ledger (
  profile_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  local_ymd TEXT NOT NULL,
  pages_crawled INTEGER NOT NULL DEFAULT 0,
  posts_captured INTEGER NOT NULL DEFAULT 0,
  consecutive_empty_200 INTEGER NOT NULL DEFAULT 0,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  last_throttle_reason TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, platform, local_ymd)
);
`;

export interface CrawlRiskLimitConfig {
  readonly dailyMaxPages?: number;
  readonly dailyMaxPosts?: number;
  readonly empty200Threshold?: number;
  readonly empty200CooldownMs?: number;
  readonly safePagesPerRound?: number;
  readonly timeZone?: string;
}

export interface ResolvedCrawlRiskLimitConfig {
  readonly dailyMaxPages: number;
  readonly dailyMaxPosts: number;
  readonly empty200Threshold: number;
  readonly empty200CooldownMs: number;
  readonly safePagesPerRound: number;
  readonly timeZone: string;
}

export interface CrawlRiskLedgerEntry {
  readonly profileId: string;
  readonly platform: PostPlatform;
  readonly localYmd: string;
  readonly pagesCrawled: number;
  readonly postsCaptured: number;
  readonly consecutiveEmpty200: number;
  readonly cooldownUntilMs: number;
  readonly lastThrottleReason: string | null;
  readonly updatedAtMs: number;
}

export type CarrierSkipReason = 'EMPTY_200_COOLDOWN' | 'DAILY_PAGES_LIMIT' | 'DAILY_POSTS_LIMIT';

export interface CarrierEligibilityResult {
  readonly allowed: boolean;
  readonly reason?: CarrierSkipReason;
  readonly message?: string;
  readonly cooldownRemainingMs: number;
  readonly remainingPages: number;
  readonly remainingPosts: number;
  readonly entry: CrawlRiskLedgerEntry | null;
}

export function resolveCrawlRiskLimitConfig(
  config?: CrawlRiskLimitConfig,
): ResolvedCrawlRiskLimitConfig {
  return {
    dailyMaxPages: Math.max(1, Math.trunc(config?.dailyMaxPages ?? DEFAULT_DAILY_MAX_PAGES)),
    dailyMaxPosts: Math.max(1, Math.trunc(config?.dailyMaxPosts ?? DEFAULT_DAILY_MAX_POSTS)),
    empty200Threshold: Math.max(
      1,
      Math.trunc(config?.empty200Threshold ?? EMPTY_200_BREAKER_THRESHOLD),
    ),
    empty200CooldownMs: Math.max(
      1_000,
      Math.trunc(config?.empty200CooldownMs ?? EMPTY_200_COOLDOWN_MS),
    ),
    safePagesPerRound: Math.max(
      1,
      Math.trunc(config?.safePagesPerRound ?? DEFAULT_SAFE_PAGES_PER_ROUND),
    ),
    timeZone: config?.timeZone?.trim() || DEFAULT_BUSINESS_TIMEZONE,
  };
}

export function resolveRiskLedgerLocalYmd(
  nowMs = Date.now(),
  timeZone = DEFAULT_BUSINESS_TIMEZONE,
): string {
  return formatBusinessCalendarYmd(nowMs, timeZone);
}

export function isRiskGateStopSignal(codeOrMessage: string): boolean {
  const upper = codeOrMessage.toUpperCase();
  return (
    upper.includes('VERIFICATION_REQUIRED') ||
    upper.includes('LOGIN_REQUIRED') ||
    upper.includes('FB_RATE_LIMITED') ||
    upper.includes('CRAWL_THROTTLED')
  );
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v : null;
}

function asNonNegInt(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : fallback;
}

function asPlatform(v: unknown): PostPlatform {
  return v === 'instagram' || v === 'youtube' || v === 'tiktok' ? v : 'facebook';
}

function mapLedgerRow(row: Record<string, unknown>): CrawlRiskLedgerEntry {
  return {
    profileId: asStr(row.profile_id),
    platform: asPlatform(row.platform),
    localYmd: asStr(row.local_ymd),
    pagesCrawled: asNonNegInt(row.pages_crawled, 0),
    postsCaptured: asNonNegInt(row.posts_captured, 0),
    consecutiveEmpty200: asNonNegInt(row.consecutive_empty_200, 0),
    cooldownUntilMs: asNonNegInt(row.cooldown_until_ms, 0),
    lastThrottleReason: asNullableStr(row.last_throttle_reason),
    updatedAtMs: asNonNegInt(row.updated_at_ms, 0),
  };
}

export function ensureCrawlRiskLedgerSchema(db: PluginSqliteDatabase): void {
  db.exec(CRAWL_RISK_LEDGER_SCHEMA_SQL);
}

export class CrawlRiskLedgerStore {
  private readonly limits: ResolvedCrawlRiskLimitConfig;

  constructor(
    private readonly db: PluginSqliteDatabase,
    config?: CrawlRiskLimitConfig,
  ) {
    this.limits = resolveCrawlRiskLimitConfig(config);
    ensureCrawlRiskLedgerSchema(this.db);
  }

  getLimits(): ResolvedCrawlRiskLimitConfig {
    return this.limits;
  }

  getEntry(
    profileId: string,
    platform: PostPlatform,
    nowMs = Date.now(),
  ): CrawlRiskLedgerEntry | null {
    const localYmd = resolveRiskLedgerLocalYmd(nowMs, this.limits.timeZone);
    const row = this.db
      .prepare(
        `SELECT profile_id, platform, local_ymd, pages_crawled, posts_captured,
                consecutive_empty_200, cooldown_until_ms, last_throttle_reason, updated_at_ms
         FROM crawl_risk_ledger
         WHERE profile_id = ? AND platform = ? AND local_ymd = ?`,
      )
      .get(profileId, platform, localYmd);
    return row ? mapLedgerRow(row) : null;
  }

  canUseCarrier(
    profileId: string,
    platform: PostPlatform,
    nowMs = Date.now(),
  ): CarrierEligibilityResult {
    const entry = this.getEntry(profileId, platform, nowMs);
    if (!entry) {
      return {
        allowed: true,
        cooldownRemainingMs: 0,
        remainingPages: this.limits.dailyMaxPages,
        remainingPosts: this.limits.dailyMaxPosts,
        entry: null,
      };
    }

    const cooldownRemainingMs = Math.max(0, entry.cooldownUntilMs - nowMs);
    const remainingPages = Math.max(0, this.limits.dailyMaxPages - entry.pagesCrawled);
    const remainingPosts = Math.max(0, this.limits.dailyMaxPosts - entry.postsCaptured);

    if (cooldownRemainingMs > 0) {
      const waitSec = Math.max(1, Math.ceil(cooldownRemainingMs / 1000));
      return {
        allowed: false,
        reason: 'EMPTY_200_COOLDOWN',
        message: `载体 ${profileId} 触发软限流冷却中（剩余 ${waitSec}s）`,
        cooldownRemainingMs,
        remainingPages,
        remainingPosts,
        entry,
      };
    }

    if (entry.pagesCrawled >= this.limits.dailyMaxPages) {
      return {
        allowed: false,
        reason: 'DAILY_PAGES_LIMIT',
        message: `载体 ${profileId} 今日 ${platform} 页数已达软上限 (${entry.pagesCrawled}/${this.limits.dailyMaxPages})`,
        cooldownRemainingMs: 0,
        remainingPages: 0,
        remainingPosts,
        entry,
      };
    }

    if (entry.postsCaptured >= this.limits.dailyMaxPosts) {
      return {
        allowed: false,
        reason: 'DAILY_POSTS_LIMIT',
        message: `载体 ${profileId} 今日 ${platform} 贴文数已达软上限 (${entry.postsCaptured}/${this.limits.dailyMaxPosts})`,
        cooldownRemainingMs: 0,
        remainingPages,
        remainingPosts: 0,
        entry,
      };
    }

    return {
      allowed: true,
      cooldownRemainingMs: 0,
      remainingPages,
      remainingPosts,
      entry,
    };
  }

  filterEligibleCarriers(
    profileIds: readonly string[],
    platform: PostPlatform,
    nowMs = Date.now(),
  ): {
    readonly eligible: string[];
    readonly skipped: ReadonlyArray<{
      readonly profileId: string;
      readonly reason: CarrierSkipReason;
      readonly message: string;
      readonly cooldownRemainingMs: number;
    }>;
  } {
    const eligible: string[] = [];
    const skipped: Array<{
      readonly profileId: string;
      readonly reason: CarrierSkipReason;
      readonly message: string;
      readonly cooldownRemainingMs: number;
    }> = [];
    for (const profileId of profileIds) {
      const check = this.canUseCarrier(profileId, platform, nowMs);
      if (check.allowed) {
        eligible.push(profileId);
      } else if (check.reason) {
        skipped.push({
          profileId,
          reason: check.reason,
          message: check.message ?? check.reason,
          cooldownRemainingMs: check.cooldownRemainingMs,
        });
      }
    }
    return { eligible, skipped };
  }

  recordPageResult(input: {
    readonly profileId: string;
    readonly platform: PostPlatform;
    readonly pagesDelta?: number;
    readonly postsCapturedDelta: number;
    readonly isEmpty200?: boolean;
    readonly throttleReason?: string | null;
    readonly nowMs?: number;
  }): CrawlRiskLedgerEntry {
    const nowMs = input.nowMs ?? Date.now();
    const localYmd = resolveRiskLedgerLocalYmd(nowMs, this.limits.timeZone);
    const pagesDelta = Math.max(0, Math.trunc(input.pagesDelta ?? 1));
    const postsDelta = Math.max(0, Math.trunc(input.postsCapturedDelta));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(
          `SELECT profile_id, platform, local_ymd, pages_crawled, posts_captured,
                  consecutive_empty_200, cooldown_until_ms, last_throttle_reason, updated_at_ms
           FROM crawl_risk_ledger
           WHERE profile_id = ? AND platform = ? AND local_ymd = ?`,
        )
        .get(input.profileId, input.platform, localYmd);
      const prev = existingRow ? mapLedgerRow(existingRow) : null;

      const nextPages = (prev?.pagesCrawled ?? 0) + pagesDelta;
      const nextPosts = (prev?.postsCaptured ?? 0) + postsDelta;

      let nextEmpty200 = prev?.consecutiveEmpty200 ?? 0;
      let nextCooldownUntilMs = prev?.cooldownUntilMs ?? 0;
      let nextReason = prev?.lastThrottleReason ?? null;

      if (postsDelta >= 1) {
        nextEmpty200 = 0;
        nextCooldownUntilMs = 0;
        nextReason = null;
      } else if (input.isEmpty200 === true) {
        nextEmpty200 += 1;
        if (nextEmpty200 >= this.limits.empty200Threshold) {
          nextCooldownUntilMs = Math.max(
            nextCooldownUntilMs,
            nowMs + this.limits.empty200CooldownMs,
          );
          nextReason = input.throttleReason ?? 'CONSECUTIVE_EMPTY_200_THROTTLE';
        }
      }

      this.db
        .prepare(
          `INSERT INTO crawl_risk_ledger (
            profile_id, platform, local_ymd, pages_crawled, posts_captured,
            consecutive_empty_200, cooldown_until_ms, last_throttle_reason, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(profile_id, platform, local_ymd) DO UPDATE SET
            pages_crawled = excluded.pages_crawled,
            posts_captured = excluded.posts_captured,
            consecutive_empty_200 = excluded.consecutive_empty_200,
            cooldown_until_ms = excluded.cooldown_until_ms,
            last_throttle_reason = excluded.last_throttle_reason,
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          input.profileId,
          input.platform,
          localYmd,
          nextPages,
          nextPosts,
          nextEmpty200,
          nextCooldownUntilMs,
          nextReason,
          nowMs,
        );

      this.db.exec('COMMIT');
      return {
        profileId: input.profileId,
        platform: input.platform,
        localYmd,
        pagesCrawled: nextPages,
        postsCaptured: nextPosts,
        consecutiveEmpty200: nextEmpty200,
        cooldownUntilMs: nextCooldownUntilMs,
        lastThrottleReason: nextReason,
        updatedAtMs: nowMs,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  recordRateLimitOrThrottle(input: {
    readonly profileId: string;
    readonly platform: PostPlatform;
    readonly reason: string;
    readonly cooldownMs?: number;
    readonly nowMs?: number;
  }): CrawlRiskLedgerEntry {
    const nowMs = input.nowMs ?? Date.now();
    const localYmd = resolveRiskLedgerLocalYmd(nowMs, this.limits.timeZone);
    const targetCooldown =
      nowMs + Math.max(1_000, Math.trunc(input.cooldownMs ?? this.limits.empty200CooldownMs));
    const existing = this.getEntry(input.profileId, input.platform, nowMs);
    const nextCooldownUntilMs = Math.max(existing?.cooldownUntilMs ?? 0, targetCooldown);
    const nextPages = existing?.pagesCrawled ?? 0;
    const nextPosts = existing?.postsCaptured ?? 0;
    const nextEmpty200 = existing?.consecutiveEmpty200 ?? 0;

    this.db
      .prepare(
        `INSERT INTO crawl_risk_ledger (
          profile_id, platform, local_ymd, pages_crawled, posts_captured,
          consecutive_empty_200, cooldown_until_ms, last_throttle_reason, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, platform, local_ymd) DO UPDATE SET
          cooldown_until_ms = MAX(crawl_risk_ledger.cooldown_until_ms, excluded.cooldown_until_ms),
          last_throttle_reason = excluded.last_throttle_reason,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        input.profileId,
        input.platform,
        localYmd,
        nextPages,
        nextPosts,
        nextEmpty200,
        nextCooldownUntilMs,
        input.reason,
        nowMs,
      );

    return {
      profileId: input.profileId,
      platform: input.platform,
      localYmd,
      pagesCrawled: nextPages,
      postsCaptured: nextPosts,
      consecutiveEmpty200: nextEmpty200,
      cooldownUntilMs: nextCooldownUntilMs,
      lastThrottleReason: input.reason,
      updatedAtMs: nowMs,
    };
  }

  resetCarrierCooldown(profileId: string, platform: PostPlatform, nowMs = Date.now()): void {
    const localYmd = resolveRiskLedgerLocalYmd(nowMs, this.limits.timeZone);
    this.db
      .prepare(
        `UPDATE crawl_risk_ledger
         SET consecutive_empty_200 = 0, cooldown_until_ms = 0, last_throttle_reason = NULL, updated_at_ms = ?
         WHERE profile_id = ? AND platform = ? AND local_ymd = ?`,
      )
      .run(nowMs, profileId, platform, localYmd);
  }
}

export function createCrawlRiskLedgerStore(
  db: PluginSqliteDatabase,
  config?: CrawlRiskLimitConfig,
): CrawlRiskLedgerStore {
  return new CrawlRiskLedgerStore(db, config);
}
