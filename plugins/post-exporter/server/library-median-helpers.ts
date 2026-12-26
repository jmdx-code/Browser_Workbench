import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';

export const MIN_MEDIAN_SAMPLE_COUNT = 3;

export function computeSortedMedian(values: readonly number[]): number | null {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

export function computeViralMultiplier(
  likesCount: number | null,
  pageMedianLikes: number | null | undefined,
  pageMedianSampleCount: number | undefined,
): number | null {
  const sampleCount =
    typeof pageMedianSampleCount === 'number' && Number.isFinite(pageMedianSampleCount)
      ? Math.trunc(pageMedianSampleCount)
      : 0;
  if (
    sampleCount < MIN_MEDIAN_SAMPLE_COUNT ||
    typeof pageMedianLikes !== 'number' ||
    !Number.isFinite(pageMedianLikes) ||
    pageMedianLikes <= 0 ||
    typeof likesCount !== 'number' ||
    !Number.isFinite(likesCount)
  ) {
    return null;
  }
  return Number((likesCount / pageMedianLikes).toFixed(2));
}

export function computePageMedianFromSamples(
  samples: ReadonlyArray<{ readonly isDuplicateRow: boolean; readonly likesCount: number | null }>,
): { readonly medianLikes: number | null; readonly sampleCount: number } {
  const likesValues: number[] = [];
  for (const s of samples) {
    if (!s.isDuplicateRow && typeof s.likesCount === 'number' && Number.isFinite(s.likesCount)) {
      likesValues.push(s.likesCount);
    }
  }
  return {
    medianLikes: computeSortedMedian(likesValues),
    sampleCount: likesValues.length,
  };
}

export function recomputeAndPersistPageMedian(
  db: PluginSqliteDatabase,
  accountScope: string,
  pageId: string,
): { readonly medianLikes: number | null; readonly sampleCount: number } {
  const rows = db
    .prepare(
      `SELECT likes_count
       FROM library_posts
       WHERE account_scope = ? AND page_id = ? AND is_duplicate_row = 0 AND likes_count IS NOT NULL`,
    )
    .all(accountScope, pageId);
  const values: number[] = [];
  for (const row of rows) {
    const raw = row.likes_count;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      values.push(raw);
    }
  }
  const medianLikes = computeSortedMedian(values);
  const sampleCount = values.length;
  db.prepare(
    `UPDATE library_pages
     SET median_likes = ?, median_likes_sample_count = ?
     WHERE account_scope = ? AND id = ?`,
  ).run(medianLikes, sampleCount, accountScope, pageId);
  return { medianLikes, sampleCount };
}

export function ensureMissingPageMediansForScope(
  db: PluginSqliteDatabase,
  accountScope: string,
  directoryId?: string,
  pageId?: string,
): number {
  const clauses = [
    'pg.account_scope = ?',
    'pg.median_likes IS NULL',
    'pg.median_likes_sample_count = 0',
    'EXISTS (SELECT 1 FROM library_posts p WHERE p.account_scope = pg.account_scope AND p.page_id = pg.id AND p.is_duplicate_row = 0 AND p.likes_count IS NOT NULL)',
  ];
  const args: unknown[] = [accountScope];
  if (directoryId) {
    clauses.push('pg.directory_id = ?');
    args.push(directoryId);
  }
  if (pageId) {
    clauses.push('pg.id = ?');
    args.push(pageId);
  }
  const stalePages = db
    .prepare(`SELECT pg.id FROM library_pages pg WHERE ${clauses.join(' AND ')}`)
    .all(...args);
  let updated = 0;
  for (const r of stalePages) {
    const pid = typeof r.id === 'string' ? r.id : '';
    if (!pid) continue;
    recomputeAndPersistPageMedian(db, accountScope, pid);
    updated += 1;
  }
  return updated;
}
