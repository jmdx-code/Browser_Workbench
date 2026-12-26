import { createHash } from 'node:crypto';
import type {
  PluginHostSdk,
  PostPlatform,
  UnifiedPostRecord,
} from '../../../src/shared/plugin-sdk.js';
import {
  columnIndexToA1,
  parseSpreadsheetGid,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import type {
  QuickImportProvisionStatus,
  QuickImportSubsheetPlanKind,
} from '../shared/library-quick-import-shared.js';
import { extractColumnCellValue, formatHashPrefixedId } from './export-formatter.js';
import type { PostLibraryStore } from './library-store.js';
import { buildStableUniqueSourceRecordId } from './library-store-schema.js';
import { buildUpsertPostsFromStrictSnapshot } from './library-sync.js';
import type { LibraryDirectoryRecord, LibraryPageRecord } from './library-types.js';
import { isCellFormulaProtected, type StrictSubSheetSnapshot } from './library-write-planner.js';
import {
  MAX_SAFE_CELL_CHARS,
  exactPostIdentityKey,
  type PlannedOversizeCellItem,
} from './library-write-schema.js';
import {
  DIRECTORY_COLUMN_KEYWORDS,
  matchHeaderColumnIndex,
  sanitizeSheetTabTitle,
} from './sheet-matcher.js';
import type { ExportColumnKey } from './types.js';

export type ProvisionMasterLinkStatus = 'pending' | 'confirmed' | 'conflict';
export type ProvisionMasterCountStatus =
  'pending' | 'confirmed' | 'formula_skipped' | 'skipped_no_column' | 'conflict';

export interface SubsheetProvisionRecord {
  readonly id: string;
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
  readonly createdSpreadsheetId: string | null;
  readonly createdSpreadsheetUrl: string | null;
  readonly createdSheetGid: number | null;
  readonly createdSheetTitle: string | null;
  readonly masterLinkStatus: ProvisionMasterLinkStatus;
  readonly masterCountStatus: ProvisionMasterCountStatus;
  readonly expectedTotalRowCount: number | null;
  readonly planDigest: string | null;
  readonly bindAttemptCount: number;
  readonly lastError: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface SubsheetProvisionStorePort {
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
  }): SubsheetProvisionRecord;
  getProvisionForMember(
    accountScope: string,
    jobId: string,
    memberId: string,
  ): SubsheetProvisionRecord | null;
  findReusableProvisionForPage(
    accountScope: string,
    directoryId: string,
    pageId: string,
  ): SubsheetProvisionRecord | null;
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
  ): SubsheetProvisionRecord | null;
}

const PLATFORM_DISPLAY_LABEL: Readonly<Record<PostPlatform, string>> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  youtube: 'YouTube',
  tiktok: 'TikTok',
};

export function normalizeTitleKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeUrlForRowMatch(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase().replace(/^(?:www|m|web|mobile)\./, '');
    const path = u.pathname.replace(/\/+$/, '').toLowerCase();
    const id = u.searchParams.get('id')?.trim();
    return `${host}${path}${id ? `?id=${id}` : ''}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Formats a post ID for a newly created standard 17-column sub-sheet:
 * - Already `#`-prefixed IDs keep exact case/zeros/prefix unchanged (`#p56_1` -> `#p56_1`).
 * - Pure-numeric bare scraped IDs (`>= 6` digits, e.g. Facebook/IG/TT numeric IDs) get `#`
 *   prefix (`1885649242620321` -> `#1885649242620321`) to match standard 17-col sheets and
 *   prevent Google Sheets 16-digit float corruption.
 */
export function formatPostIdForStandardSubSheet(rawPostId: string): string {
  const trimmed = rawPostId.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#')) return trimmed;
  if (/^\d{6,}$/.test(trimmed)) return formatHashPrefixedId(trimmed);
  return trimmed;
}

/**
 * Computes the exact cell string that `executeAutoCreateSubSheetForPage` writes for a column,
 * shared between the writer AND the full-field readback verifier so both agree 100%.
 */
export function buildPlannedCellValueForStandardSubSheet(
  post: UnifiedPostRecord,
  key: ExportColumnKey,
): string {
  if (key === 'postId') {
    return formatPostIdForStandardSubSheet(post.postId);
  }
  return extractColumnCellValue(post, key);
}

/**
 * Computes a collision-free sub-sheet title for an unlinked page.
 * NEVER reuses another row's or another platform's existing file by filename (e.g., Row 115 IG
 * "Susanna Min" -> Row 56 FB becomes "Susanna Min · Facebook").
 */
export function resolveAutoCreateSubSheetTitle(params: {
  readonly page: Pick<
    LibraryPageRecord,
    'id' | 'pageName' | 'pageNameZh' | 'platform' | 'sheetRowNumber'
  >;
  readonly allDirectoryPages: readonly Pick<
    LibraryPageRecord,
    'id' | 'pageName' | 'pageNameZh' | 'platform' | 'sheetRowNumber' | 'subSheetTitle'
  >[];
  readonly reservedTitlesInBatch?: ReadonlySet<string>;
  readonly existingFolderTitles?: readonly string[];
}): {
  readonly title: string;
  readonly planKind: 'create_new' | 'same_name_disambiguated';
  readonly collisionReason: string | null;
} {
  const { page, allDirectoryPages, reservedTitlesInBatch, existingFolderTitles } = params;
  const rawBase = (page.pageName || page.pageNameZh || `row_${page.sheetRowNumber}`).trim();
  const baseTitle = sanitizeSheetTabTitle(rawBase) || `row_${page.sheetRowNumber}`;
  const baseKey = normalizeTitleKey(baseTitle);

  const occupiedKeys = new Set<string>();
  const otherPlatformCollision: string[] = [];
  const samePlatformCollision: string[] = [];

  for (const other of allDirectoryPages) {
    if (other.id === page.id) continue;
    const otherNames = [other.pageName, other.pageNameZh, other.subSheetTitle]
      .map((n) => sanitizeSheetTabTitle(n.trim()))
      .filter(Boolean);
    for (const n of otherNames) {
      const k = normalizeTitleKey(n);
      occupiedKeys.add(k);
      if (k === baseKey) {
        if (other.platform !== page.platform) {
          otherPlatformCollision.push(
            `第 ${other.sheetRowNumber} 行(${PLATFORM_DISPLAY_LABEL[other.platform]})`,
          );
        } else {
          samePlatformCollision.push(`第 ${other.sheetRowNumber} 行`);
        }
      }
    }
  }
  for (const folderName of existingFolderTitles ?? []) {
    const k = normalizeTitleKey(sanitizeSheetTabTitle(folderName));
    if (k) occupiedKeys.add(k);
  }
  for (const reserved of reservedTitlesInBatch ?? []) {
    const k = normalizeTitleKey(reserved);
    if (k) occupiedKeys.add(k);
  }

  if (!occupiedKeys.has(baseKey)) {
    return { title: baseTitle, planKind: 'create_new', collisionReason: null };
  }

  const platLabel = PLATFORM_DISPLAY_LABEL[page.platform];
  const withPlatform = sanitizeSheetTabTitle(`${baseTitle} · ${platLabel}`);
  if (!occupiedKeys.has(normalizeTitleKey(withPlatform))) {
    const reason =
      otherPlatformCollision.length > 0
        ? `目录/文件夹存在跨平台同名（${otherPlatformCollision.join('、')}），已自动区分命名为「${withPlatform}」，绝不复用他表`
        : `目标文件夹或目录存在同名文件，已自动区分命名为「${withPlatform}」，绝不复用他表`;
    return {
      title: withPlatform,
      planKind: 'same_name_disambiguated',
      collisionReason: reason,
    };
  }

  const withRow = sanitizeSheetTabTitle(`${baseTitle} · ${platLabel} · 行${page.sheetRowNumber}`);
  const reason =
    samePlatformCollision.length > 0
      ? `同平台存在同名专页（${samePlatformCollision.join('、')}），已自动区分命名为「${withRow}」，绝不复用他表`
      : `目标位置存在同名冲突，已自动区分命名为「${withRow}」，绝不复用他表`;
  return {
    title: withRow,
    planKind: 'same_name_disambiguated',
    collisionReason: reason,
  };
}

export interface MasterAutoBindPrecheckResult {
  readonly ok: boolean;
  readonly reasonCode:
    | null
    | 'MASTER_GID_MISMATCH'
    | 'MASTER_SUBSHEET_COL_MISSING'
    | 'MASTER_ROW_SHIFTED'
    | 'MASTER_SUBSHEET_ALREADY_FILLED'
    | 'MASTER_SUBSHEET_FORMULA_PROTECTED'
    | 'MASTER_SUBSHEET_GID_MISMATCH'
    | 'MASTER_ALREADY_BOUND_SAME_TARGET'
    | 'MASTER_TARGET_OCCUPIED_BY_OTHER_ROW';
  readonly reason: string | null;
  readonly masterSheetTitle: string;
  readonly masterRowCount: number;
  readonly masterColCount: number;
  readonly subColIndex: number;
  readonly postCountColIndex: number;
  readonly bindCellA1: string | null;
  readonly countCellA1: string | null;
  readonly liveSubUrl: string;
  readonly liveSubGid: number | null;
  readonly liveCountFormatted: string;
  readonly liveCountFormula: string;
}

/**
 * Strictly verifies the live master sheet row before creating, binding, or reading back a sub-sheet:
 * - Exact master gid verification (`strictGid=true`)
 * - Exact page URL match at `masterRowNumber` (detects row inserts/reorders)
 * - Sub-sheet cell MUST be empty AND have NO formula (even formulas evaluating to `""` are rejected)
 * - Reads live `postCount` formatted + FORMULA value in the SAME batchGet so manual edits (e.g. `777`)
 *   and formulas are detected without silent overwrite
 * - When `expectedCreatedSpreadsheetId` is provided:
 *   - Verifies exact `#gid=` match against `expectedCreatedSheetGid` (rejects `gid=999` vs `gid=0`!)
 *   - Returns `MASTER_ALREADY_BOUND_SAME_TARGET` only when BOTH spreadsheetId AND exact gid match
 *   - Verifies NO OTHER row in master already points to `expectedCreatedSpreadsheetId`.
 */
export async function verifyMasterCellSafeForAutoBind(params: {
  readonly readHost: PluginHostSdk;
  readonly directory: LibraryDirectoryRecord;
  readonly masterSheetGid: number;
  readonly page: Pick<LibraryPageRecord, 'sheetRowNumber' | 'pageUrl' | 'pageName'>;
  readonly expectedCreatedSpreadsheetId?: string | null;
  readonly expectedCreatedSheetGid?: number | null;
}): Promise<MasterAutoBindPrecheckResult> {
  const {
    readHost,
    directory,
    masterSheetGid,
    page,
    expectedCreatedSpreadsheetId,
    expectedCreatedSheetGid,
  } = params;

  const resolved = await resolveSheetTabMeta({
    host: readHost,
    spreadsheetUrlOrId: directory.spreadsheetId,
    gid: masterSheetGid,
    priority: 'gid-first',
    strictGid: true,
  });
  if (resolved.spreadsheetId !== directory.spreadsheetId || resolved.sheetId !== masterSheetGid) {
    return {
      ok: false,
      reasonCode: 'MASTER_GID_MISMATCH',
      reason: `母表工作表 gid=${masterSheetGid} 核对不一致，已拒绝建表或回填`,
      masterSheetTitle: resolved.sheetTitle,
      masterRowCount: resolved.rowCount,
      masterColCount: resolved.columnCount,
      subColIndex: -1,
      postCountColIndex: -1,
      bindCellA1: null,
      countCellA1: null,
      liveSubUrl: '',
      liveSubGid: null,
      liveCountFormatted: '',
      liveCountFormula: '',
    };
  }

  const headerProbe = await readSheetHeaderRows(
    readHost,
    resolved.spreadsheetId,
    resolved.sheetTitle,
  );
  const headers = headerProbe.headers;
  const urlCol = matchHeaderColumnIndex(
    headers,
    directory.columnMapping.targetUrlHeader,
    DIRECTORY_COLUMN_KEYWORDS.targetUrlHeader,
  );
  const subCol = matchHeaderColumnIndex(
    headers,
    directory.columnMapping.subSheetLinkHeader,
    DIRECTORY_COLUMN_KEYWORDS.subSheetLinkHeader,
  );
  const countCol = matchHeaderColumnIndex(
    headers,
    directory.columnMapping.postCountHeader,
    DIRECTORY_COLUMN_KEYWORDS.postCountHeader,
  );
  if (subCol < 0 || urlCol < 0) {
    return {
      ok: false,
      reasonCode: 'MASTER_SUBSHEET_COL_MISSING',
      reason: '母表缺少可识别的「专页链接」或「子表链接」列，无法安全自动建表回填',
      masterSheetTitle: resolved.sheetTitle,
      masterRowCount: resolved.rowCount,
      masterColCount: resolved.columnCount,
      subColIndex: subCol,
      postCountColIndex: countCol,
      bindCellA1: null,
      countCellA1: null,
      liveSubUrl: '',
      liveSubGid: null,
      liveCountFormatted: '',
      liveCountFormula: '',
    };
  }

  const bindCellA1 = `${columnIndexToA1(subCol)}${page.sheetRowNumber}`;
  const countCellA1 = countCol >= 0 ? `${columnIndexToA1(countCol)}${page.sheetRowNumber}` : null;
  const colsToRead = [urlCol, subCol, ...(countCol >= 0 ? [countCol] : [])];
  const rowSparse = await readSparseColumns({
    host: readHost,
    spreadsheetId: resolved.spreadsheetId,
    sheetTitle: resolved.sheetTitle,
    columns: colsToRead,
    formulaColumns: colsToRead,
    startRow: page.sheetRowNumber,
    endRow: page.sheetRowNumber,
    maxSheetRowCount: resolved.rowCount,
    maxSheetColumnCount: resolved.columnCount,
  });

  const liveUrl = rowSparse.getUrl(page.sheetRowNumber, urlCol).trim();
  const liveSubFormatted = rowSparse.getFormatted(page.sheetRowNumber, subCol).trim();
  const liveSubFormula = rowSparse.getFormula(page.sheetRowNumber, subCol).trim();
  const liveSubUrl = rowSparse.getUrl(page.sheetRowNumber, subCol).trim();
  const liveSubGid = liveSubUrl ? parseSpreadsheetGid(liveSubUrl) : null;
  const liveCountFormatted =
    countCol >= 0 ? rowSparse.getFormatted(page.sheetRowNumber, countCol).trim() : '';
  const liveCountFormula =
    countCol >= 0 ? rowSparse.getFormula(page.sheetRowNumber, countCol).trim() : '';

  const baseInfo = {
    masterSheetTitle: resolved.sheetTitle,
    masterRowCount: resolved.rowCount,
    masterColCount: resolved.columnCount,
    subColIndex: subCol,
    postCountColIndex: countCol,
    bindCellA1,
    countCellA1,
    liveSubUrl,
    liveSubGid,
    liveCountFormatted,
    liveCountFormula,
  };

  const expectedNormUrl = normalizeUrlForRowMatch(page.pageUrl);
  const liveNormUrl = normalizeUrlForRowMatch(liveUrl);
  if (!expectedNormUrl || !liveNormUrl || liveNormUrl !== expectedNormUrl) {
    return {
      ...baseInfo,
      ok: false,
      reasonCode: 'MASTER_ROW_SHIFTED',
      reason: `母表第 ${page.sheetRowNumber} 行专页链接已变化或发生插行重排（当前与目标不一致），已停止建表/回填以防错绑`,
    };
  }

  if (expectedCreatedSpreadsheetId) {
    let parsedLiveId = '';
    if (liveSubUrl) {
      try {
        parsedLiveId = readHost.googleSheets.parseSpreadsheetId(liveSubUrl);
      } catch {
        parsedLiveId = '';
      }
    }
    if (parsedLiveId === expectedCreatedSpreadsheetId) {
      // Strictly reject formula cells even if they somehow evaluate to the same spreadsheet URL
      if (liveSubFormula.startsWith('=')) {
        return {
          ...baseInfo,
          ok: false,
          reasonCode: 'MASTER_SUBSHEET_FORMULA_PROTECTED',
          reason: `母表单元格 ${bindCellA1} 包含公式，拒绝按自动绑定结算`,
        };
      }
      // Strictly verify exact gid (catches gid=0 rewritten to gid=999 or missing gid!)
      if (
        expectedCreatedSheetGid !== undefined &&
        expectedCreatedSheetGid !== null &&
        liveSubGid !== expectedCreatedSheetGid
      ) {
        return {
          ...baseInfo,
          ok: false,
          reasonCode: 'MASTER_SUBSHEET_GID_MISMATCH',
          reason: `母表 ${bindCellA1} 指向同文件但页签 gid 不一致（预期 gid=${expectedCreatedSheetGid}，实际 ${liveSubGid === null ? '缺省' : `gid=${liveSubGid}`}），拒绝本机误绑定`,
        };
      }
      return {
        ...baseInfo,
        ok: true,
        reasonCode: 'MASTER_ALREADY_BOUND_SAME_TARGET',
        reason: null,
      };
    }
  }

  // Strictly reject ANY formula cell — INCLUDING formulas that currently evaluate to ""!
  if (liveSubFormula.startsWith('=')) {
    return {
      ...baseInfo,
      ok: false,
      reasonCode: 'MASTER_SUBSHEET_FORMULA_PROTECTED',
      reason: `母表单元格 ${bindCellA1} 包含公式（即使当前显示为空），禁止覆盖，已阻断自动建表回填`,
    };
  }

  if (liveSubFormatted.length > 0 || liveSubUrl.length > 0) {
    return {
      ...baseInfo,
      ok: false,
      reasonCode: 'MASTER_SUBSHEET_ALREADY_FILLED',
      reason: `母表单元格 ${bindCellA1} 已有内容（可能已被手工填写或其他窗口绑定），已停止建表/回填`,
    };
  }

  // When binding an already-created spreadsheet, verify no other row in master already points to it.
  if (expectedCreatedSpreadsheetId) {
    const allSubCol = await readSparseColumns({
      host: readHost,
      spreadsheetId: resolved.spreadsheetId,
      sheetTitle: resolved.sheetTitle,
      columns: [subCol],
      formulaColumns: [subCol],
      startRow: 2,
      maxSheetRowCount: resolved.rowCount,
      maxSheetColumnCount: resolved.columnCount,
    });
    for (let r = 2; r <= allSubCol.lastRow; r += 1) {
      if (r === page.sheetRowNumber) continue;
      const cellUrl = allSubCol.getUrl(r, subCol).trim();
      if (!cellUrl) continue;
      try {
        if (readHost.googleSheets.parseSpreadsheetId(cellUrl) === expectedCreatedSpreadsheetId) {
          return {
            ...baseInfo,
            ok: false,
            reasonCode: 'MASTER_TARGET_OCCUPIED_BY_OTHER_ROW',
            reason: `新建子表已被母表第 ${r} 行占用，禁止重复绑定到第 ${page.sheetRowNumber} 行`,
          };
        }
      } catch {
        // Ignore unparseable links in unrelated rows
      }
    }
  }

  return {
    ...baseInfo,
    ok: true,
    reasonCode: null,
    reason: null,
  };
}

export interface MasterCountCheckResult {
  readonly status:
    | 'skip_no_column'
    | 'formula_protected'
    | 'already_matches'
    | 'safe_to_write'
    | 'manual_conflict';
  readonly reason: string | null;
}

/**
 * Evaluates whether the master `postCount` cell is safe to update with `expectedRealCount`.
 * - NEVER overwrites formula cells (`=COUNTA(...)`, etc.).
 * - NEVER overwrites non-empty manual edits (e.g. `777`) that differ from expected baseline (`""` / `"0"`)
 *   and from `expectedRealCount` -> returns `manual_conflict` so manual edits are strictly preserved!
 */
export function evaluateMasterPostCountCell(params: {
  readonly postCountColIndex: number;
  readonly countCellA1: string | null;
  readonly liveCountFormatted: string;
  readonly liveCountFormula: string;
  readonly expectedRealCount: number;
  readonly baselineCountFormatted?: string | null;
}): MasterCountCheckResult {
  const {
    postCountColIndex,
    countCellA1,
    liveCountFormatted,
    liveCountFormula,
    expectedRealCount,
    baselineCountFormatted,
  } = params;
  if (postCountColIndex < 0) {
    return { status: 'skip_no_column', reason: null };
  }
  const formula = liveCountFormula.trim();
  if (formula.startsWith('=')) {
    return {
      status: 'formula_protected',
      reason: `母表计数格 ${countCellA1 ?? ''} 包含公式，已保留原公式不覆盖`,
    };
  }
  const live = liveCountFormatted.trim();
  const targetStr = String(expectedRealCount);
  if (live === targetStr) {
    return { status: 'already_matches', reason: null };
  }
  const baseline = (baselineCountFormatted ?? '').trim();
  const isEmptyOrZeroBaseline =
    live === '' || (baseline === '' && live === '0') || (baseline !== '' && live === baseline);
  if (isEmptyOrZeroBaseline) {
    return { status: 'safe_to_write', reason: null };
  }
  return {
    status: 'manual_conflict',
    reason: `母表计数格 ${countCellA1 ?? ''} 已被人工修改为「${live}」（预期基线「${baseline || '空'}」，实测库存 ${targetStr}），已保留人工值并标记冲突待核对`,
  };
}

export interface SubSheetCellMismatch {
  readonly rowNumber: number;
  readonly cellA1: string;
  readonly postId: string;
  readonly columnKey: ExportColumnKey;
  readonly columnHeader: string;
  readonly expectedValue: string;
  readonly actualFormatted: string;
  readonly actualFormula: string;
  readonly reason: string;
}

export interface SubSheetUnexpectedRow {
  readonly rowNumber: number;
  readonly postId: string;
  readonly postUrl: string;
}

export interface SubSheetReadbackVerificationResult {
  readonly ok: boolean;
  readonly matchedPostIds: readonly string[];
  readonly missingPosts: readonly UnifiedPostRecord[];
  readonly duplicatePostIds: readonly string[];
  readonly cellMismatches: readonly SubSheetCellMismatch[];
  readonly unexpectedRows: readonly SubSheetUnexpectedRow[];
  readonly actualSubSheetRowCount: number;
  readonly errorSummary: string | null;
}

/**
 * Full-field + formula + unexpected-row verifier for a newly created sub-sheet snapshot:
 * - Rejects duplicate exact IDs (`exactIdCounts > 1`).
 * - Compares EVERY planned column (`formatted` + `formula`) for every planned post present in
 *   the snapshot so manual edits to body text, translation, authorId, postUrl, etc. are NEVER
 *   silently treated as confirmed!
 * - Detects unexpected external rows (not belonging to this batch's `plannedPosts`) and reports
 *   the real `actualSubSheetRowCount`, ensuring external rows are NEVER counted as batch-added
 *   and never cause under-reporting stock (e.g. reporting `1` when real stock is `2`).
 */
export function verifySubSheetSnapshotAgainstPlannedPosts(params: {
  readonly snapshot: StrictSubSheetSnapshot;
  readonly platform: PostPlatform;
  readonly plannedPosts: readonly UnifiedPostRecord[];
  readonly requireAllPresent: boolean;
}): SubSheetReadbackVerificationResult {
  const { snapshot, platform, plannedPosts, requireAllPresent } = params;
  const matchedPostIds: string[] = [];
  const missingPosts: UnifiedPostRecord[] = [];
  const duplicatePostIds: string[] = [];
  const cellMismatches: SubSheetCellMismatch[] = [];
  const plannedRowNumbers = new Set<number>();

  for (const post of plannedPosts) {
    const formattedId = formatPostIdForStandardSubSheet(post.postId);
    const exactKey = exactPostIdentityKey(platform, formattedId);
    if (!exactKey) {
      cellMismatches.push({
        rowNumber: 0,
        cellA1: 'A?',
        postId: post.postId,
        columnKey: 'postId',
        columnHeader: '贴文ID',
        expectedValue: formattedId,
        actualFormatted: '',
        actualFormula: '',
        reason: '计划贴文缺少有效精确贴文 ID',
      });
      continue;
    }

    const freq = snapshot.exactIdCounts.get(exactKey) ?? 0;
    if (freq > 1) {
      duplicatePostIds.push(formattedId);
      continue;
    }

    const liveRow = snapshot.uniqueRowByExactId.get(exactKey);
    if (!liveRow) {
      missingPosts.push(post);
      continue;
    }

    plannedRowNumbers.add(liveRow.rowNumber);
    let rowOk = true;
    for (const col of snapshot.orderedColumns) {
      const rawExpected = buildPlannedCellValueForStandardSubSheet(post, col.key);
      // Oversize cells intentionally reserve an empty slot and go to quarantine
      const expected = rawExpected.length > MAX_SAFE_CELL_CHARS ? '' : rawExpected;
      const liveCell = liveRow.cellsByCol.get(col.colIndex) ?? { formatted: '', formula: '' };
      const cellA1 = `${columnIndexToA1(col.colIndex)}${liveRow.rowNumber}`;

      if (isCellFormulaProtected(liveCell)) {
        rowOk = false;
        cellMismatches.push({
          rowNumber: liveRow.rowNumber,
          cellA1,
          postId: formattedId,
          columnKey: col.key,
          columnHeader: col.header,
          expectedValue: expected,
          actualFormatted: liveCell.formatted,
          actualFormula: liveCell.formula,
          reason: `子表单元格 ${cellA1}（${col.header}）包含非预期公式，拒绝按本批写入确认`,
        });
        continue;
      }

      if (liveCell.formatted !== expected) {
        rowOk = false;
        cellMismatches.push({
          rowNumber: liveRow.rowNumber,
          cellA1,
          postId: formattedId,
          columnKey: col.key,
          columnHeader: col.header,
          expectedValue: expected,
          actualFormatted: liveCell.formatted,
          actualFormula: liveCell.formula,
          reason: `子表单元格 ${cellA1}（${col.header}）内容与计划不一致（可能已被人工修改），保留现有值并阻断母表绑定`,
        });
      }
    }

    if (rowOk) {
      matchedPostIds.push(formattedId);
    }
  }

  const unexpectedRows: SubSheetUnexpectedRow[] = [];
  for (const [rowNum, rowSnap] of snapshot.rowsByNumber.entries()) {
    if (!plannedRowNumbers.has(rowNum)) {
      unexpectedRows.push({
        rowNumber: rowNum,
        postId: rowSnap.postId,
        postUrl: rowSnap.postUrl,
      });
    }
  }

  const reasons: string[] = [];
  if (duplicatePostIds.length > 0) {
    reasons.push(`子表存在重复贴文 ID（${duplicatePostIds.slice(0, 3).join('、')}）`);
  }
  if (cellMismatches.length > 0) {
    const preview = cellMismatches
      .slice(0, 3)
      .map((m) => `${m.cellA1}(${m.columnHeader})`)
      .join('、');
    reasons.push(
      `子表字段回读不一致（共 ${cellMismatches.length} 格：${preview}），已保留人工值并阻断绑定`,
    );
  }
  if (unexpectedRows.length > 0) {
    reasons.push(
      `新建子表检测到 ${unexpectedRows.length} 行计划外外部贴文（实际总库存 ${snapshot.rowsByNumber.size} 条，本批计划 ${plannedPosts.length} 条），禁止误报库存或计入本批新增`,
    );
  }
  if (requireAllPresent && missingPosts.length > 0) {
    reasons.push(`写后回读仍有 ${missingPosts.length} 条计划贴文未确认落表`);
  }

  const ok =
    duplicatePostIds.length === 0 &&
    cellMismatches.length === 0 &&
    unexpectedRows.length === 0 &&
    (!requireAllPresent || missingPosts.length === 0);

  return {
    ok,
    matchedPostIds,
    missingPosts,
    duplicatePostIds,
    cellMismatches,
    unexpectedRows,
    actualSubSheetRowCount: snapshot.rowsByNumber.size,
    errorSummary: reasons.length > 0 ? reasons.join('；') : null,
  };
}

/**
 * Builds RAW append row arrays AND explicit oversize quarantine items (NEVER silently drops
 * oversize fields without returning them for quarantine!).
 */
export function buildAutoCreateAppendRowsWithQuarantine(params: {
  readonly snapshot: StrictSubSheetSnapshot;
  readonly posts: readonly UnifiedPostRecord[];
  readonly accountScope: string;
  readonly pageId: string;
  readonly subBindingSignature: string;
}): {
  readonly rows: string[][];
  readonly oversizeCells: readonly PlannedOversizeCellItem[];
} {
  const { snapshot, posts, accountScope, pageId, subBindingSignature } = params;
  const rows: string[][] = [];
  const oversizeCells: PlannedOversizeCellItem[] = [];

  for (const post of posts) {
    const exactId = formatPostIdForStandardSubSheet(post.postId);
    const sourceRecordId = buildStableUniqueSourceRecordId({
      accountScope,
      pageId,
      subBindingSignature,
      platform: post.platform,
      exactPostId: exactId,
    });
    const row = new Array<string>(snapshot.maxColIndex + 1).fill('');
    for (const col of snapshot.orderedColumns) {
      const val = buildPlannedCellValueForStandardSubSheet(post, col.key);
      if (val.length > MAX_SAFE_CELL_CHARS) {
        row[col.colIndex] = '';
        oversizeCells.push({
          postId: exactId,
          sourceRecordId,
          sheetRowNumber: null,
          columnKey: col.key,
          columnHeader: col.header,
          colIndex: col.colIndex,
          operationKind: 'append',
          fullValue: val,
          charLength: val.length,
          baselineFormatted: '',
          baselineFormula: '',
        });
      } else {
        row[col.colIndex] = val;
      }
    }
    rows.push(row);
  }
  return { rows, oversizeCells };
}

export interface StagedAutoCreatePlanPayload {
  readonly kind: 'auto_create_plan';
  readonly planVersion: 1;
  readonly plannedTitle: string;
  readonly planKind: 'create_new' | 'same_name_disambiguated';
  readonly bindCellA1: string;
  readonly candidatePosts: readonly UnifiedPostRecord[];
  readonly resolvedTargetOwnerId?: string | null;
  readonly accountScope?: string;
  readonly directoryId?: string;
  readonly masterSpreadsheetId?: string;
  readonly masterSheetGid?: number;
  readonly masterRowNumber?: number;
  readonly masterSubColIndex?: number;
  readonly masterPostCountColIndex?: number;
  readonly masterCountBaseline?: string;
  readonly folderId?: string | null;
  readonly templateId?: string | null;
  readonly bindingGeneration?: number;
  readonly planDigest?: string;
}

export function computeStagedAutoCreatePlanDigest(input: {
  readonly accountScope: string;
  readonly directoryId: string;
  readonly masterSpreadsheetId: string;
  readonly masterSheetGid: number;
  readonly masterRowNumber: number;
  readonly masterSubColIndex: number;
  readonly masterPostCountColIndex: number;
  readonly bindingGeneration: number;
  readonly folderId: string | null;
  readonly templateId: string | null;
  readonly plannedTitle: string;
  readonly planKind: 'create_new' | 'same_name_disambiguated';
  readonly candidatePosts: readonly UnifiedPostRecord[];
  readonly resolvedTargetOwnerId: string | null;
}): string {
  const canonicalPosts = input.candidatePosts.map((p) => ({
    id: formatPostIdForStandardSubSheet(p.postId),
    url: p.postUrl.trim(),
    authorId: p.authorId.trim(),
    content: p.contentText,
    zh: p.contentTextTranslated,
    publishedAtEpochMs: p.publishedAtEpochMs,
    likes: p.likesCount,
    comments: p.commentsCount,
    shares: p.sharesCount,
  }));
  return createHash('sha256')
    .update(
      JSON.stringify({
        accountScope: input.accountScope,
        directoryId: input.directoryId,
        masterSpreadsheetId: input.masterSpreadsheetId,
        masterSheetGid: input.masterSheetGid,
        masterRowNumber: input.masterRowNumber,
        masterSubColIndex: input.masterSubColIndex,
        masterPostCountColIndex: input.masterPostCountColIndex,
        bindingGeneration: input.bindingGeneration,
        folderId: input.folderId,
        templateId: input.templateId,
        plannedTitle: input.plannedTitle,
        planKind: input.planKind,
        resolvedTargetOwnerId: input.resolvedTargetOwnerId,
        posts: canonicalPosts,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

export function parseStagedAutoCreatePlan(raw: string | null): StagedAutoCreatePlanPayload | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.kind !== 'auto_create_plan' ||
      parsed.planVersion !== 1 ||
      typeof parsed.plannedTitle !== 'string' ||
      !Array.isArray(parsed.candidatePosts)
    ) {
      return null;
    }
    return {
      kind: 'auto_create_plan',
      planVersion: 1,
      plannedTitle: parsed.plannedTitle,
      planKind:
        parsed.planKind === 'same_name_disambiguated' ? 'same_name_disambiguated' : 'create_new',
      bindCellA1: typeof parsed.bindCellA1 === 'string' ? parsed.bindCellA1 : '',
      candidatePosts: parsed.candidatePosts as UnifiedPostRecord[],
      resolvedTargetOwnerId:
        typeof parsed.resolvedTargetOwnerId === 'string' ? parsed.resolvedTargetOwnerId : null,
      ...(typeof parsed.accountScope === 'string' ? { accountScope: parsed.accountScope } : {}),
      ...(typeof parsed.directoryId === 'string' ? { directoryId: parsed.directoryId } : {}),
      ...(typeof parsed.masterSpreadsheetId === 'string'
        ? { masterSpreadsheetId: parsed.masterSpreadsheetId }
        : {}),
      ...(typeof parsed.masterSheetGid === 'number'
        ? { masterSheetGid: parsed.masterSheetGid }
        : {}),
      ...(typeof parsed.masterRowNumber === 'number'
        ? { masterRowNumber: parsed.masterRowNumber }
        : {}),
      ...(typeof parsed.masterSubColIndex === 'number'
        ? { masterSubColIndex: parsed.masterSubColIndex }
        : {}),
      ...(typeof parsed.masterPostCountColIndex === 'number'
        ? { masterPostCountColIndex: parsed.masterPostCountColIndex }
        : {}),
      ...(typeof parsed.masterCountBaseline === 'string'
        ? { masterCountBaseline: parsed.masterCountBaseline }
        : {}),
      ...(parsed.folderId === null || typeof parsed.folderId === 'string'
        ? { folderId: parsed.folderId }
        : {}),
      ...(parsed.templateId === null || typeof parsed.templateId === 'string'
        ? { templateId: parsed.templateId }
        : {}),
      ...(typeof parsed.bindingGeneration === 'number'
        ? { bindingGeneration: parsed.bindingGeneration }
        : {}),
      ...(typeof parsed.planDigest === 'string' ? { planDigest: parsed.planDigest } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a frozen `StagedAutoCreatePlanPayload` against current live context BEFORE execution
 * (detects account drift, directory/row/bindingGeneration drift, folder/template drift, or tampered
 * candidate IDs/fields such as same-count ID swaps or zero-shrink!).
 */
export function verifyFrozenAutoCreatePlan(params: {
  readonly staged: StagedAutoCreatePlanPayload;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly masterSpreadsheetId: string;
  readonly masterSheetGid: number;
  readonly page: Pick<
    LibraryPageRecord,
    'sheetRowNumber' | 'bindingGeneration' | 'subSheetSpreadsheetId'
  >;
  readonly expectedFolderId: string | null;
  readonly expectedTemplateId: string | null;
  readonly expectedPlannedAppendCount?: number | null;
}): { readonly ok: boolean; readonly reason: string | null } {
  const {
    staged,
    accountScope,
    directoryId,
    masterSpreadsheetId,
    masterSheetGid,
    page,
    expectedFolderId,
    expectedTemplateId,
    expectedPlannedAppendCount,
  } = params;

  if (page.subSheetSpreadsheetId.trim().length > 0) {
    return {
      ok: false,
      reason: 'BINDING_STALE_REBOUND: 专页在预览后已被绑定到其他子表，请重新预览',
    };
  }
  if (staged.accountScope && staged.accountScope !== accountScope) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 当前授权账号与预览冻结账号不一致，请重新预览',
    };
  }
  if (staged.directoryId && staged.directoryId !== directoryId) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 目录与预览冻结目录不一致，请重新预览',
    };
  }
  if (staged.masterSpreadsheetId && staged.masterSpreadsheetId !== masterSpreadsheetId) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 母表文件 ID 与预览冻结不一致，请重新预览',
    };
  }
  if (staged.masterSheetGid !== undefined && staged.masterSheetGid !== masterSheetGid) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 母表页签 gid 与预览冻结不一致，请重新预览',
    };
  }
  if (staged.masterRowNumber !== undefined && staged.masterRowNumber !== page.sheetRowNumber) {
    return {
      ok: false,
      reason: `PREVIEW_PLAN_CHANGED: 专页母表行号已从第 ${staged.masterRowNumber} 行变更为第 ${page.sheetRowNumber} 行，请重新预览`,
    };
  }
  if (
    staged.bindingGeneration !== undefined &&
    staged.bindingGeneration !== page.bindingGeneration
  ) {
    return {
      ok: false,
      reason: 'BINDING_STALE_REBOUND: 专页绑定代次在预览后已变化（含 A→B→A），请重新预览',
    };
  }
  if (staged.folderId !== undefined && staged.folderId !== expectedFolderId) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 自动建表目标文件夹与预览冻结不一致，请重新预览',
    };
  }
  if (staged.templateId !== undefined && staged.templateId !== expectedTemplateId) {
    return {
      ok: false,
      reason: 'PREVIEW_PLAN_CHANGED: 自动建表模板与预览冻结不一致，请重新预览',
    };
  }
  if (
    expectedPlannedAppendCount !== undefined &&
    expectedPlannedAppendCount !== null &&
    staged.candidatePosts.length !== expectedPlannedAppendCount
  ) {
    return {
      ok: false,
      reason: `PREVIEW_PLAN_CHANGED: 冻结计划贴文数（${staged.candidatePosts.length}）与确认展示数（${expectedPlannedAppendCount}）不一致，请重新预览`,
    };
  }
  if (
    staged.planDigest &&
    staged.accountScope &&
    staged.directoryId &&
    staged.masterSpreadsheetId &&
    staged.masterSheetGid !== undefined &&
    staged.masterRowNumber !== undefined &&
    staged.masterSubColIndex !== undefined &&
    staged.masterPostCountColIndex !== undefined &&
    staged.bindingGeneration !== undefined
  ) {
    const recomputed = computeStagedAutoCreatePlanDigest({
      accountScope: staged.accountScope,
      directoryId: staged.directoryId,
      masterSpreadsheetId: staged.masterSpreadsheetId,
      masterSheetGid: staged.masterSheetGid,
      masterRowNumber: staged.masterRowNumber,
      masterSubColIndex: staged.masterSubColIndex,
      masterPostCountColIndex: staged.masterPostCountColIndex,
      bindingGeneration: staged.bindingGeneration,
      folderId: staged.folderId ?? null,
      templateId: staged.templateId ?? null,
      plannedTitle: staged.plannedTitle,
      planKind: staged.planKind,
      candidatePosts: staged.candidatePosts,
      resolvedTargetOwnerId: staged.resolvedTargetOwnerId ?? null,
    });
    if (recomputed !== staged.planDigest) {
      return {
        ok: false,
        reason:
          'PREVIEW_PLAN_CHANGED: 冻结候选计划摘要已变更（可能发生同数量换 ID 或字段漂移），请重新预览',
      };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Projects freshly verified sub-sheet rows directly into local `library_posts` after
 * `bindPageSubSheetConfirmed`, ensuring "查看本次新增" works immediately and across restarts
 * with ZERO extra Sheets GET requests.
 */
export function projectConfirmedSubSheetPostsToLibrary(params: {
  readonly libraryStore: PostLibraryStore;
  readonly boundPage: LibraryPageRecord;
  readonly snapshot: StrictSubSheetSnapshot;
  readonly syncedAtMs: number;
}): LibraryPageRecord {
  const { libraryStore, boundPage, snapshot, syncedAtMs } = params;
  const posts = buildUpsertPostsFromStrictSnapshot(boundPage, snapshot);
  const replaceRes = libraryStore.replacePagePosts({
    guard: {
      accountScope: boundPage.accountScope,
      directoryId: boundPage.directoryId,
      pageId: boundPage.id,
      subSheetSpreadsheetId: boundPage.subSheetSpreadsheetId,
      subSheetGid: boundPage.subSheetGid,
      subBindingSignature: boundPage.subBindingSignature,
      bindingGeneration: boundPage.bindingGeneration,
    },
    subSpreadsheetId: snapshot.spreadsheetId,
    subSheetGid: snapshot.sheetGid >= 0 ? snapshot.sheetGid : null,
    subSheetTitle: snapshot.sheetTitle,
    posts,
    syncedAtMs,
  });
  return replaceRes.committed && replaceRes.page ? replaceRes.page : boundPage;
}

export function classifyMemberSubsheetPlanKind(params: {
  readonly isUnlinked: boolean;
  readonly isBlocked: boolean;
  readonly plannedAppendCount: number;
  readonly disambiguated: boolean;
}): QuickImportSubsheetPlanKind {
  if (params.isBlocked) return 'blocked';
  if (!params.isUnlinked) {
    return params.plannedAppendCount > 0 ? 'reuse_existing' : 'zero_new_no_create';
  }
  if (params.plannedAppendCount <= 0) return 'zero_new_no_create';
  return params.disambiguated ? 'same_name_disambiguated' : 'create_new';
}

export function computeProvisionFingerprint(
  pageId: string,
  masterRowNumber: number,
  plannedTitle: string,
): string {
  return createHash('sha1')
    .update(`${pageId}\0${masterRowNumber}\0${plannedTitle}`)
    .digest('hex')
    .slice(0, 12);
}
