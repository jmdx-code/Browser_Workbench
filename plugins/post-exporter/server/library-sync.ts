import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  isAbortedBeforeSendError,
  type PluginHostSdk,
  type PostPlatform,
} from '../../../src/shared/plugin-sdk.js';
import {
  extractUrlFromSheetCell,
  looksLikeSecondaryHeaderRow,
  parseSpreadsheetGid,
  readSheetHeaderRows,
  readSparseColumns,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import {
  LibraryColumnMappingSchema,
  type LibraryColumnMapping,
  type LibraryDirectoryRecord,
  type LibraryPageRecord,
  type LibraryPreIndexStatus,
  type LibraryRequestEvent,
  type LibraryRequestMetrics,
  type LibrarySyncBindingGuard,
} from './library-types.js';
import {
  type PostLibraryStore,
  type UpsertDirectoryPageInput,
  type UpsertSubSheetPostInput,
} from './library-store.js';
import type { StrictSubSheetSnapshot } from './library-write-planner.js';
import {
  DIRECTORY_COLUMN_KEYWORDS,
  POST_FIELD_KEYWORDS,
  detectPlatformFromCellOrUrl,
  matchHeaderColumnIndex,
  parseSubSheetCellRef,
} from './sheet-matcher.js';

const EXTRA_DIR_KEYWORDS = {
  targetNameZhHeader: ['专页名字中文翻译', '中文翻译', '中文名', '中文名称', 'name_zh'],
  avatarHeader: ['专页头像', '头像', 'avatar', 'profile_pic', 'logo'],
  followersHeader: ['粉丝数', '粉丝', '关注数', '订阅数', 'followers', 'subscribers'],
  factionHeader: ['派别', '宗派', '分组', '分类', 'category', 'faction'],
  pageTypeHeader: ['类型', '专页类型', '账号类型', 'page_type', 'type'],
  ratingHeader: ['参考价值', '价值', '评级', '优先级', 'rating', 'priority'],
  notesHeader: ['备注', '说明', 'note', 'notes', 'remark'],
  collectorHeader: ['收集人', '负责人', '归属人', 'owner', 'collector'],
  reviewNotesHeader: ['审核备注', '审核', '复核备注', 'review'],
} as const;

const EXTRA_POST_KEYWORDS = {
  topicCategory: ['话题分类', '贴文话题分类', 'topic_category', '话题', '分类'],
  reviewNotes: ['审核备注', '备注', 'review_notes', 'remark'],
} as const;

const SHEET_ERROR_RE = /^#(?:REF!|N\/A|VALUE!|NAME\?|DIV\/0!|NUM!|ERROR!|NULL!)$/i;

export class LibraryRequestMetricsTracker {
  private readonly sessionStartedAtMs = Date.now();
  private sheetsReadRequests = 0;
  private sheetsWriteRequests = 0;
  private driveRequests = 0;
  private exportRequests = 0;
  private thumbUpstreamFetches = 0;
  private thumbCacheHits = 0;
  private readonly recentEvents: LibraryRequestEvent[] = [];

  record(
    kind: LibraryRequestEvent['kind'],
    target: string,
    durationMs: number,
    ok: boolean,
    note?: string,
  ): void {
    switch (kind) {
      case 'sheets_read':
        this.sheetsReadRequests += 1;
        break;
      case 'sheets_write':
        this.sheetsWriteRequests += 1;
        break;
      case 'drive':
        this.driveRequests += 1;
        break;
      case 'export':
        this.exportRequests += 1;
        break;
      case 'thumb_upstream':
        this.thumbUpstreamFetches += 1;
        break;
      case 'thumb_cache':
        this.thumbCacheHits += 1;
        break;
    }
    this.recentEvents.push({
      atMs: Date.now(),
      kind,
      target,
      durationMs: Math.round(durationMs),
      ok,
      ...(note ? { note } : {}),
    });
    if (this.recentEvents.length > 60) {
      this.recentEvents.splice(0, this.recentEvents.length - 60);
    }
  }

  async track<T>(
    kind: LibraryRequestEvent['kind'],
    target: string,
    fn: () => Promise<T>,
    note?: string,
  ): Promise<T> {
    const start = performance.now();
    try {
      const result = await fn();
      this.record(kind, target, performance.now() - start, true, note);
      return result;
    } catch (err) {
      if (!isAbortedBeforeSendError(err)) {
        const errNote = err instanceof Error ? err.message : String(err);
        this.record(kind, target, performance.now() - start, false, note ?? errNote);
      }
      throw err;
    }
  }

  snapshot(): LibraryRequestMetrics {
    return {
      sessionStartedAtMs: this.sessionStartedAtMs,
      sheetsReadRequests: this.sheetsReadRequests,
      sheetsWriteRequests: this.sheetsWriteRequests,
      driveRequests: this.driveRequests,
      exportRequests: this.exportRequests,
      thumbUpstreamFetches: this.thumbUpstreamFetches,
      thumbCacheHits: this.thumbCacheHits,
      recentEvents: [...this.recentEvents],
    };
  }
}

function createMeteredReadHost(
  host: PluginHostSdk,
  metrics: LibraryRequestMetricsTracker,
): PluginHostSdk {
  const gs = host.googleSheets;
  const origReadHeaderRow = gs.readHeaderRow;
  const origReadRanges = gs.readRanges;
  const meteredGs: PluginHostSdk['googleSheets'] = {
    ...gs,
    getSpreadsheetMeta: async (spreadsheetId) => {
      const t0 = performance.now();
      try {
        const res = await gs.getSpreadsheetMeta(spreadsheetId);
        metrics.record(
          'sheets_read',
          `meta:${spreadsheetId.slice(0, 8)}`,
          performance.now() - t0,
          true,
        );
        return res;
      } catch (err) {
        metrics.record(
          'sheets_read',
          `meta:${spreadsheetId.slice(0, 8)}`,
          performance.now() - t0,
          false,
          err instanceof Error ? err.message.slice(0, 60) : String(err).slice(0, 60),
        );
        throw err;
      }
    },
    ...(origReadHeaderRow
      ? {
          readHeaderRow: async (spreadsheetId, sheetName) => {
            const t0 = performance.now();
            try {
              const res = await origReadHeaderRow(spreadsheetId, sheetName);
              metrics.record(
                'sheets_read',
                `hdr:${spreadsheetId.slice(0, 8)}`,
                performance.now() - t0,
                true,
              );
              return res;
            } catch (err) {
              metrics.record(
                'sheets_read',
                `hdr:${spreadsheetId.slice(0, 8)}`,
                performance.now() - t0,
                false,
                err instanceof Error ? err.message.slice(0, 60) : String(err).slice(0, 60),
              );
              throw err;
            }
          },
        }
      : {}),
    ...(origReadRanges
      ? {
          readRanges: async (spreadsheetId, ranges, options) => {
            const t0 = performance.now();
            try {
              const res = await origReadRanges(spreadsheetId, ranges, options);
              metrics.record(
                'sheets_read',
                `batchGet:${spreadsheetId.slice(0, 8)}(${ranges.length})`,
                performance.now() - t0,
                true,
              );
              return res;
            } catch (err) {
              metrics.record(
                'sheets_read',
                `batchGet:${spreadsheetId.slice(0, 8)}(${ranges.length})`,
                performance.now() - t0,
                false,
                err instanceof Error ? err.message.slice(0, 60) : String(err).slice(0, 60),
              );
              throw err;
            }
          },
        }
      : {}),
    readSheetValues: async (spreadsheetId, sheetName) => {
      const t0 = performance.now();
      try {
        const res = await gs.readSheetValues(spreadsheetId, sheetName);
        metrics.record(
          'sheets_read',
          `values:${spreadsheetId.slice(0, 8)}`,
          performance.now() - t0,
          true,
        );
        return res;
      } catch (err) {
        metrics.record(
          'sheets_read',
          `values:${spreadsheetId.slice(0, 8)}`,
          performance.now() - t0,
          false,
          err instanceof Error ? err.message.slice(0, 60) : String(err).slice(0, 60),
        );
        throw err;
      }
    },
  };
  return {
    ...host,
    googleSheets: meteredGs,
  };
}

export function extractImageUrlFromSheetCell(formatted: string, formula?: string): string {
  const f = (formula ?? '').trim();
  if (f.startsWith('=')) {
    const imgMatch = /^=\s*IMAGE\s*\(\s*["']([^"']+)["']/i.exec(f);
    if (imgMatch?.[1] && /^https?:\/\//i.test(imgMatch[1].trim())) {
      return imgMatch[1].trim();
    }
  }
  const url = extractUrlFromSheetCell(formatted, formula);
  return /^https?:\/\//i.test(url) ? url : '';
}

export function parseHumanCount(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned || SHEET_ERROR_RE.test(cleaned) || cleaned === '-' || cleaned === '/') {
    return null;
  }
  const m = /^(\d+(?:\.\d+)?)\s*([KkMm万萬亿億])?$/.exec(cleaned);
  if (!m?.[1]) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = (m[2] ?? '').toLowerCase();
  const mult =
    unit === 'k'
      ? 1_000
      : unit === 'm'
        ? 1_000_000
        : unit === '万' || unit === '萬'
          ? 10_000
          : unit === '亿' || unit === '億'
            ? 100_000_000
            : 1;
  return Math.round(num * mult);
}

export function parsePublishedAtEpochMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || SHEET_ERROR_RE.test(trimmed)) return null;

  const ymdHm = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(
    trimmed,
  );
  if (ymdHm?.[1] && ymdHm[2] && ymdHm[3]) {
    const year = Number.parseInt(ymdHm[1], 10);
    const month = Number.parseInt(ymdHm[2], 10);
    const day = Number.parseInt(ymdHm[3], 10);
    const hour = ymdHm[4] ? Number.parseInt(ymdHm[4], 10) : 0;
    const minute = ymdHm[5] ? Number.parseInt(ymdHm[5], 10) : 0;
    const second = ymdHm[6] ? Number.parseInt(ymdHm[6], 10) : 0;
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const ms = Date.UTC(year, month - 1, day, hour, minute, second);
      return Number.isFinite(ms) ? ms : null;
    }
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > Date.UTC(2000, 0, 1) ? parsed : null;
}

export function normalizeCanonicalPageKey(
  platform: PostPlatform,
  pageUrl: string,
  fallbackName: string,
): string {
  const raw = pageUrl.trim();
  if (raw) {
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      const host = u.hostname.toLowerCase().replace(/^(?:www|m|web|mobile)\./, '');
      const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
      const idParam = u.searchParams.get('id')?.trim();
      return `${platform}:${host}${cleanPath}${idParam ? `?id=${idParam}` : ''}`;
    } catch {
      return `${platform}:${raw.toLowerCase().replace(/\/+$/, '')}`;
    }
  }
  const cleanName = fallbackName.trim().toLowerCase();
  return cleanName ? `${platform}:name:${cleanName}` : '';
}

export function detectFullDirectoryColumnMapping(
  headers: readonly string[],
  overrides?: Partial<LibraryColumnMapping>,
): LibraryColumnMapping {
  const pick = (preferred: string | undefined, keywords: readonly string[]): string => {
    const idx = matchHeaderColumnIndex(headers, preferred, keywords);
    return idx >= 0 ? (headers[idx] ?? '') : '';
  };
  return LibraryColumnMappingSchema.parse({
    targetUrlHeader: pick(overrides?.targetUrlHeader, DIRECTORY_COLUMN_KEYWORDS.targetUrlHeader),
    targetNameHeader: pick(overrides?.targetNameHeader, DIRECTORY_COLUMN_KEYWORDS.targetNameHeader),
    targetNameZhHeader: pick(overrides?.targetNameZhHeader, EXTRA_DIR_KEYWORDS.targetNameZhHeader),
    platformHeader: pick(overrides?.platformHeader, DIRECTORY_COLUMN_KEYWORDS.platformHeader),
    avatarHeader: pick(overrides?.avatarHeader, EXTRA_DIR_KEYWORDS.avatarHeader),
    followersHeader: pick(overrides?.followersHeader, EXTRA_DIR_KEYWORDS.followersHeader),
    factionHeader: pick(overrides?.factionHeader, EXTRA_DIR_KEYWORDS.factionHeader),
    pageTypeHeader: pick(overrides?.pageTypeHeader, EXTRA_DIR_KEYWORDS.pageTypeHeader),
    subSheetLinkHeader: pick(
      overrides?.subSheetLinkHeader,
      DIRECTORY_COLUMN_KEYWORDS.subSheetLinkHeader,
    ),
    ratingHeader: pick(overrides?.ratingHeader, EXTRA_DIR_KEYWORDS.ratingHeader),
    notesHeader: pick(overrides?.notesHeader, EXTRA_DIR_KEYWORDS.notesHeader),
    collectorHeader: pick(overrides?.collectorHeader, EXTRA_DIR_KEYWORDS.collectorHeader),
    lastExportDateHeader: pick(
      overrides?.lastExportDateHeader,
      DIRECTORY_COLUMN_KEYWORDS.lastExportDateHeader,
    ),
    postCountHeader: pick(overrides?.postCountHeader, DIRECTORY_COLUMN_KEYWORDS.postCountHeader),
    reviewNotesHeader: pick(overrides?.reviewNotesHeader, EXTRA_DIR_KEYWORDS.reviewNotesHeader),
  });
}

function classifyAudioState(params: {
  readonly audioText: string;
  readonly audioTextZh: string;
  readonly postType: string;
  readonly postUrl: string;
}): 'ready' | 'missing' | 'not_applicable' | 'unknown' {
  const hasAudio =
    (params.audioText.trim().length > 0 && params.audioText.trim() !== '/') ||
    (params.audioTextZh.trim().length > 0 && params.audioTextZh.trim() !== '/');
  if (hasAudio) return 'ready';

  const pt = params.postType.trim().toLowerCase();
  const url = params.postUrl.trim().toLowerCase();
  if (
    pt.includes('视频') ||
    pt.includes('video') ||
    pt.includes('reel') ||
    pt.includes('shorts') ||
    pt.includes('直播') ||
    /\/(?:reel|reels|shorts|videos?|watch)\b/i.test(url) ||
    url.includes('youtu.be/') ||
    url.includes('tiktok.com/')
  ) {
    return 'missing';
  }
  if (
    pt.includes('图文') ||
    pt.includes('图片') ||
    pt.includes('纯文本') ||
    pt.includes('文本') ||
    pt.includes('链接') ||
    pt.includes('photo') ||
    pt.includes('image') ||
    pt.includes('text')
  ) {
    return 'not_applicable';
  }
  return 'unknown';
}

function isNonEmptyMeaningfulText(val: string): boolean {
  const t = val.trim();
  return t.length > 0 && t !== '/' && t !== '-' && !SHEET_ERROR_RE.test(t);
}

function looksLikeDirectoryHintRow(params: {
  readonly rowNumber: number;
  readonly pageUrl: string;
  readonly pageName: string;
  readonly subSheetUrl: string;
  readonly platformRaw: string;
  readonly followersRaw: string;
}): boolean {
  if (params.rowNumber !== 2) return false;
  const hasRealUrl =
    /^https?:\/\//i.test(params.pageUrl) || /^https?:\/\//i.test(params.subSheetUrl);
  if (hasRealUrl) return false;
  if (
    !params.platformRaw.trim() &&
    !params.pageName.trim() &&
    (params.followersRaw.trim().length > 0 || !params.pageUrl.trim())
  ) {
    return true;
  }
  if (
    /收集|示例|填写|说明|范例/.test(`${params.pageName} ${params.followersRaw} ${params.pageUrl}`)
  ) {
    return true;
  }
  return false;
}

/**
 * Pure mapper converting a freshly verified `StrictSubSheetSnapshot` into `UpsertSubSheetPostInput[]`
 * so both `PostLibrarySyncService.applyVerifiedSubSheetSnapshot` and auto-created sub-sheet
 * settlement share 100% identical field/ID/fingerprint projection logic with zero extra GET calls.
 */
export function buildUpsertPostsFromStrictSnapshot(
  page: Pick<LibraryPageRecord, 'platform'>,
  snapshot: StrictSubSheetSnapshot,
): UpsertSubSheetPostInput[] {
  const col = (key: Parameters<StrictSubSheetSnapshot['columnsByKey']['get']>[0]): number =>
    snapshot.columnsByKey.get(key)?.colIndex ?? -1;
  const cols = {
    postId: col('postId'),
    postUrl: col('postUrl'),
    publishedAt: col('publishedAt'),
    imageUrl: col('imageUrl'),
    likes: col('likesCount'),
    comments: col('commentsCount'),
    shares: col('sharesCount'),
    views: col('viewsCount'),
    content: col('contentText'),
    contentZh: col('contentTextTranslated'),
    ocr: col('ocrText'),
    ocrZh: col('ocrTextTranslated'),
    audio: col('audioText'),
    audioZh: col('audioTextTranslated'),
    postType: col('postType'),
    originType: col('originType'),
    editedStatus: col('editedStatus'),
    authorId: col('authorId'),
    topicCategory: snapshot.extraMirrorCols.topicCategory,
    reviewNotes: snapshot.extraMirrorCols.reviewNotes,
  };

  const rowNumbers = [...snapshot.rowsByNumber.keys()].sort((a, b) => a - b);
  const posts: UpsertSubSheetPostInput[] = [];
  for (const rowNum of rowNumbers) {
    const rowSnap = snapshot.rowsByNumber.get(rowNum);
    if (!rowSnap) continue;
    const getFmt = (idx: number) =>
      idx >= 0 ? (rowSnap.cellsByCol.get(idx)?.formatted ?? '') : '';
    const getForm = (idx: number) => (idx >= 0 ? (rowSnap.cellsByCol.get(idx)?.formula ?? '') : '');

    const postId = cols.postId >= 0 ? getFmt(cols.postId).trim() : '';
    const postUrl = rowSnap.postUrl.trim();
    const contentText = getFmt(cols.content).trim();
    const contentTextZh = getFmt(cols.contentZh).trim();
    const imageUrl =
      cols.imageUrl >= 0
        ? extractImageUrlFromSheetCell(getFmt(cols.imageUrl), getForm(cols.imageUrl))
        : '';

    if (!postId && !postUrl && !contentText && !contentTextZh && !imageUrl) {
      continue;
    }

    const publishedAtText = getFmt(cols.publishedAt).trim();
    const publishedAtEpochMs = parsePublishedAtEpochMs(publishedAtText);
    const likesCount = cols.likes >= 0 ? parseHumanCount(getFmt(cols.likes)) : null;
    const commentsCount = cols.comments >= 0 ? parseHumanCount(getFmt(cols.comments)) : null;
    const sharesCount = cols.shares >= 0 ? parseHumanCount(getFmt(cols.shares)) : null;
    const viewsCount = cols.views >= 0 ? parseHumanCount(getFmt(cols.views)) : null;
    const ocrText = getFmt(cols.ocr).trim();
    const ocrTextZh = getFmt(cols.ocrZh).trim();
    const audioText = getFmt(cols.audio).trim();
    const audioTextZh = getFmt(cols.audioZh).trim();
    const postType = getFmt(cols.postType).trim();
    const originType = getFmt(cols.originType).trim();
    const editedStatus = getFmt(cols.editedStatus).trim();
    const authorId = getFmt(cols.authorId).trim();
    const topicCategory = getFmt(cols.topicCategory).trim();
    const reviewNotes = getFmt(cols.reviewNotes).trim();

    const platform = detectPlatformFromCellOrUrl('', postUrl, page.platform);
    const canonicalPostKey = postId
      ? `pid:${platform}:${postId}`
      : postUrl
        ? `url:${platform}:${postUrl.replace(/\/+$/, '')}`
        : `row:${rowNum}`;
    const hasZhCopy =
      isNonEmptyMeaningfulText(contentTextZh) ||
      isNonEmptyMeaningfulText(ocrTextZh) ||
      isNonEmptyMeaningfulText(audioTextZh);
    const audioState = classifyAudioState({ audioText, audioTextZh, postType, postUrl });
    const rowFingerprint = createHash('sha1')
      .update(
        `${postId}\u0000${postUrl}\u0000${publishedAtText}\u0000${contentTextZh.slice(0, 120)}\u0000${audioTextZh.slice(0, 120)}`,
      )
      .digest('hex')
      .slice(0, 16);

    posts.push({
      sheetRowNumber: rowNum,
      platform,
      postId,
      canonicalPostKey,
      postUrl,
      publishedAtText,
      publishedAtEpochMs,
      imageUrl,
      likesCount,
      commentsCount,
      sharesCount,
      viewsCount,
      contentText,
      contentTextZh,
      ocrText,
      ocrTextZh,
      audioText,
      audioTextZh,
      postType,
      originType,
      editedStatus,
      authorId,
      topicCategory,
      reviewNotes,
      audioState,
      hasZhCopy,
      rowFingerprint,
    });
  }
  return posts;
}

export class PostLibrarySyncService {
  private readonly inFlightDir = new Map<string, Promise<LibraryDirectoryRecord>>();
  private readonly inFlightPage = new Map<string, Promise<LibraryPageRecord>>();
  private batchAbortController: AbortController | null = null;
  private preIndexStatus: LibraryPreIndexStatus = {
    running: false,
    directoryId: null,
    totalTargetPages: 0,
    processedPages: 0,
    succeededPages: 0,
    failedPages: 0,
    currentPageName: null,
    lastError: null,
    updatedAtMs: 0,
  };

  constructor(
    private readonly rawHost: PluginHostSdk,
    private readonly store: PostLibraryStore,
    private readonly metrics: LibraryRequestMetricsTracker,
  ) {}

  private get meteredHost(): PluginHostSdk {
    return createMeteredReadHost(this.rawHost, this.metrics);
  }

  getPreIndexStatus(): LibraryPreIndexStatus {
    return { ...this.preIndexStatus };
  }

  stopBatchIndexPages(): LibraryPreIndexStatus {
    if (this.batchAbortController) {
      this.batchAbortController.abort('USER_CANCELLED');
      this.batchAbortController = null;
    }
    this.preIndexStatus = {
      ...this.preIndexStatus,
      running: false,
      currentPageName: null,
      updatedAtMs: Date.now(),
    };
    this.rawHost.events.emit('post-exporter-library-updated');
    return this.getPreIndexStatus();
  }

  async connectAndOptionallySyncDirectory(params: {
    readonly accountScope: string;
    readonly name?: string;
    readonly spreadsheetUrlOrId: string;
    readonly sheetName?: string;
    readonly columnMapping?: Partial<LibraryColumnMapping>;
    readonly syncNow: boolean;
  }): Promise<LibraryDirectoryRecord> {
    const host = this.meteredHost;
    const explicitGid = parseSpreadsheetGid(params.spreadsheetUrlOrId);
    const resolved = await resolveSheetTabMeta({
      host,
      spreadsheetUrlOrId: params.spreadsheetUrlOrId,
      ...(explicitGid !== null
        ? { gid: explicitGid, priority: 'gid-first' as const, strictGid: true }
        : {}),
      ...(params.sheetName ? { preferredTabName: params.sheetName } : {}),
    });
    if (explicitGid !== null && resolved.sheetId !== explicitGid) {
      throw Error(`目录工作表 gid=${explicitGid} 不存在，请核对链接并重新绑定`);
    }
    if (resolved.sheetId < 0) {
      throw Error('未找到有效的目录工作表，请检查表格链接或工作表名称');
    }

    const headerProbe = await readSheetHeaderRows(
      host,
      resolved.spreadsheetId,
      resolved.sheetTitle,
    );
    const detectedMapping = detectFullDirectoryColumnMapping(
      headerProbe.headers,
      params.columnMapping,
    );

    const saved = this.store.upsertDirectory({
      accountScope: params.accountScope,
      name: params.name?.trim() || `${resolved.spreadsheetTitle} · ${resolved.sheetTitle}`,
      spreadsheetUrl: params.spreadsheetUrlOrId.trim(),
      spreadsheetId: resolved.spreadsheetId,
      sheetGid: resolved.sheetId,
      sheetName: resolved.sheetTitle,
      columnMapping: detectedMapping,
      setActive: true,
    });

    if (!params.syncNow) {
      this.rawHost.events.emit('post-exporter-library-updated');
      return saved;
    }
    return this.syncDirectory(params.accountScope, saved.id);
  }

  async syncDirectory(accountScope: string, directoryId: string): Promise<LibraryDirectoryRecord> {
    const key = `${accountScope}:${directoryId}`;
    const existing = this.inFlightDir.get(key);
    if (existing) return existing;

    const promise = this.syncDirectoryImpl(accountScope, directoryId).finally(() => {
      this.inFlightDir.delete(key);
    });
    this.inFlightDir.set(key, promise);
    return promise;
  }

  private async syncDirectoryImpl(
    accountScope: string,
    directoryId: string,
  ): Promise<LibraryDirectoryRecord> {
    const dir = this.store.getDirectory(accountScope, directoryId);
    if (!dir) {
      throw Error('DIRECTORY_NOT_FOUND');
    }

    const host = this.meteredHost;
    try {
      const expectedDirGid =
        dir.sheetGid !== null ? dir.sheetGid : parseSpreadsheetGid(dir.spreadsheetUrl);
      const resolved = await resolveSheetTabMeta({
        host,
        spreadsheetUrlOrId: dir.spreadsheetUrl,
        gid: expectedDirGid,
        preferredTabName: dir.sheetName,
        priority: expectedDirGid !== null ? 'gid-first' : 'name-first',
        ...(expectedDirGid !== null ? { strictGid: true } : {}),
      });
      if (resolved.spreadsheetId !== dir.spreadsheetId) {
        throw Error(
          `目录文件 ID 与已绑定目标不一致（预期 ${dir.spreadsheetId}，实际 ${resolved.spreadsheetId}），已保留上次成功快照，请重新绑定`,
        );
      }
      if (expectedDirGid !== null && resolved.sheetId !== expectedDirGid) {
        throw Error(
          `目录工作表 gid=${expectedDirGid} 不存在或已被删除，已保留上次成功快照，请重新绑定`,
        );
      }
      if (resolved.sheetId < 0) {
        throw Error('未找到有效的目录工作表，已保留上次成功快照，请重新绑定');
      }

      const headerProbe = await readSheetHeaderRows(
        host,
        resolved.spreadsheetId,
        resolved.sheetTitle,
      );
      const headers = headerProbe.headers;
      if (headers.every((h) => h.trim().length === 0)) {
        throw Error(`目录表「${resolved.sheetTitle}」第 1 行表头为空`);
      }

      const mapping = detectFullDirectoryColumnMapping(headers, dir.columnMapping);
      const colIdx = {
        targetUrl: matchHeaderColumnIndex(
          headers,
          mapping.targetUrlHeader,
          DIRECTORY_COLUMN_KEYWORDS.targetUrlHeader,
        ),
        targetName: matchHeaderColumnIndex(
          headers,
          mapping.targetNameHeader,
          DIRECTORY_COLUMN_KEYWORDS.targetNameHeader,
        ),
        targetNameZh: matchHeaderColumnIndex(
          headers,
          mapping.targetNameZhHeader,
          EXTRA_DIR_KEYWORDS.targetNameZhHeader,
        ),
        platform: matchHeaderColumnIndex(
          headers,
          mapping.platformHeader,
          DIRECTORY_COLUMN_KEYWORDS.platformHeader,
        ),
        avatar: matchHeaderColumnIndex(
          headers,
          mapping.avatarHeader,
          EXTRA_DIR_KEYWORDS.avatarHeader,
        ),
        followers: matchHeaderColumnIndex(
          headers,
          mapping.followersHeader,
          EXTRA_DIR_KEYWORDS.followersHeader,
        ),
        faction: matchHeaderColumnIndex(
          headers,
          mapping.factionHeader,
          EXTRA_DIR_KEYWORDS.factionHeader,
        ),
        pageType: matchHeaderColumnIndex(
          headers,
          mapping.pageTypeHeader,
          EXTRA_DIR_KEYWORDS.pageTypeHeader,
        ),
        subSheet: matchHeaderColumnIndex(
          headers,
          mapping.subSheetLinkHeader,
          DIRECTORY_COLUMN_KEYWORDS.subSheetLinkHeader,
        ),
        rating: matchHeaderColumnIndex(
          headers,
          mapping.ratingHeader,
          EXTRA_DIR_KEYWORDS.ratingHeader,
        ),
        notes: matchHeaderColumnIndex(headers, mapping.notesHeader, EXTRA_DIR_KEYWORDS.notesHeader),
        collector: matchHeaderColumnIndex(
          headers,
          mapping.collectorHeader,
          EXTRA_DIR_KEYWORDS.collectorHeader,
        ),
        lastDate: matchHeaderColumnIndex(
          headers,
          mapping.lastExportDateHeader,
          DIRECTORY_COLUMN_KEYWORDS.lastExportDateHeader,
        ),
        postCount: matchHeaderColumnIndex(
          headers,
          mapping.postCountHeader,
          DIRECTORY_COLUMN_KEYWORDS.postCountHeader,
        ),
        reviewNotes: matchHeaderColumnIndex(
          headers,
          mapping.reviewNotesHeader,
          EXTRA_DIR_KEYWORDS.reviewNotesHeader,
        ),
      };

      if (colIdx.targetUrl < 0 && colIdx.targetName < 0 && colIdx.subSheet < 0) {
        throw Error(
          `目录表「${resolved.sheetTitle}」未识别到专页链接、专页名字或子表列，请检查表头`,
        );
      }

      const neededCols = Object.values(colIdx).filter((c) => c >= 0);
      const formulaCols = [colIdx.targetUrl, colIdx.avatar, colIdx.subSheet].filter((c) => c >= 0);
      const hasSecondary = headerProbe.secondaryHeaders.length > 0;
      const dataStartRow = hasSecondary ? 3 : 2;

      const sparse = await readSparseColumns({
        host,
        spreadsheetId: resolved.spreadsheetId,
        sheetTitle: resolved.sheetTitle,
        columns: neededCols,
        formulaColumns: formulaCols,
        startRow: dataStartRow,
        maxSheetRowCount: resolved.rowCount,
        maxSheetColumnCount: resolved.columnCount,
      });

      const pages: UpsertDirectoryPageInput[] = [];
      for (let rowNum = dataStartRow; rowNum <= sparse.lastRow; rowNum += 1) {
        const pageUrl = colIdx.targetUrl >= 0 ? sparse.getUrl(rowNum, colIdx.targetUrl).trim() : '';
        const pageName =
          colIdx.targetName >= 0 ? sparse.getFormatted(rowNum, colIdx.targetName).trim() : '';
        const pageNameZh =
          colIdx.targetNameZh >= 0 ? sparse.getFormatted(rowNum, colIdx.targetNameZh).trim() : '';
        const platformRaw =
          colIdx.platform >= 0 ? sparse.getFormatted(rowNum, colIdx.platform).trim() : '';
        const subSheetRaw =
          colIdx.subSheet >= 0 ? sparse.getUrl(rowNum, colIdx.subSheet).trim() : '';
        const followersRaw =
          colIdx.followers >= 0 ? sparse.getFormatted(rowNum, colIdx.followers).trim() : '';

        if (!pageUrl && !pageName && !pageNameZh && !subSheetRaw) {
          continue;
        }
        if (
          looksLikeDirectoryHintRow({
            rowNumber: rowNum,
            pageUrl,
            pageName,
            subSheetUrl: subSheetRaw,
            platformRaw,
            followersRaw,
          })
        ) {
          continue;
        }

        const avatarUrl =
          colIdx.avatar >= 0
            ? extractImageUrlFromSheetCell(
                sparse.getFormatted(rowNum, colIdx.avatar),
                sparse.getFormula(rowNum, colIdx.avatar),
              )
            : '';

        const platform = detectPlatformFromCellOrUrl(
          platformRaw,
          pageUrl || subSheetRaw,
          'facebook',
        );
        const canonicalPageKey = normalizeCanonicalPageKey(
          platform,
          pageUrl,
          pageName || pageNameZh,
        );

        let subSpreadsheetId = '';
        let subGid: number | null = null;
        let subTitle = '';
        if (subSheetRaw) {
          try {
            const parsedSub = parseSubSheetCellRef({
              cellValue: subSheetRaw,
              defaultSpreadsheetId: resolved.spreadsheetId,
              fallbackTabName: pageName || `row_${rowNum}`,
              extractSpreadsheetId: (val) => host.googleSheets.parseSpreadsheetId(val),
            });
            subSpreadsheetId = parsedSub.spreadsheetId;
            subGid = parsedSub.gid;
            subTitle = /^https?:\/\//i.test(subSheetRaw) ? '' : (parsedSub.sheetNameHint ?? '');
          } catch {
            // Non-URL / unparseable sub-sheet text; keep raw text but mark unlinked
          }
        }

        const subBindingSignature = subSpreadsheetId
          ? `${subSpreadsheetId}:${subGid !== null ? `gid=${subGid}` : `name=${subTitle.toLowerCase()}`}`
          : '';

        const masterPostCountRaw =
          colIdx.postCount >= 0 ? sparse.getFormatted(rowNum, colIdx.postCount).trim() : '';
        const masterLastDateRaw =
          colIdx.lastDate >= 0 ? sparse.getFormatted(rowNum, colIdx.lastDate).trim() : '';

        pages.push({
          sheetRowNumber: rowNum,
          platform,
          pageName,
          pageNameZh,
          pageUrl,
          canonicalPageKey,
          avatarUrl,
          followersRaw: SHEET_ERROR_RE.test(followersRaw) ? '' : followersRaw,
          followersCount: parseHumanCount(followersRaw),
          faction: colIdx.faction >= 0 ? sparse.getFormatted(rowNum, colIdx.faction).trim() : '',
          pageType: colIdx.pageType >= 0 ? sparse.getFormatted(rowNum, colIdx.pageType).trim() : '',
          subSheetUrl: /^https?:\/\//i.test(subSheetRaw) ? subSheetRaw : '',
          subSheetSpreadsheetId: subSpreadsheetId,
          subSheetGid: subGid,
          subSheetTitle: subTitle,
          subBindingSignature,
          rating: colIdx.rating >= 0 ? sparse.getFormatted(rowNum, colIdx.rating).trim() : '',
          notes: colIdx.notes >= 0 ? sparse.getFormatted(rowNum, colIdx.notes).trim() : '',
          collector:
            colIdx.collector >= 0 ? sparse.getFormatted(rowNum, colIdx.collector).trim() : '',
          masterLastExportDate: SHEET_ERROR_RE.test(masterLastDateRaw) ? '' : masterLastDateRaw,
          masterPostCount: parseHumanCount(masterPostCountRaw),
          masterPostCountRaw: SHEET_ERROR_RE.test(masterPostCountRaw)
            ? '公式异常'
            : masterPostCountRaw,
          reviewNotes:
            colIdx.reviewNotes >= 0 ? sparse.getFormatted(rowNum, colIdx.reviewNotes).trim() : '',
        });
      }

      this.store.replaceDirectoryPages({
        accountScope,
        directoryId,
        spreadsheetId: resolved.spreadsheetId,
        sheetGid: resolved.sheetId,
        sheetName: resolved.sheetTitle,
        columnMapping: mapping,
        pages,
        syncedAtMs: Date.now(),
      });

      this.rawHost.events.emit('post-exporter-library-updated');
      const refreshed = this.store.getDirectory(accountScope, directoryId);
      if (!refreshed) throw Error('DIRECTORY_NOT_FOUND');
      return refreshed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.markDirectorySyncFailure(accountScope, directoryId, msg);
      this.rawHost.events.emit('post-exporter-library-updated');
      throw err;
    }
  }

  async syncPageSubSheet(accountScope: string, pageId: string): Promise<LibraryPageRecord> {
    const page = this.store.getPage(accountScope, pageId);
    if (!page) {
      throw Error('PAGE_NOT_FOUND');
    }
    if (!page.subSheetSpreadsheetId) {
      throw Error('该专页尚未绑定有效子表链接');
    }
    const guard: LibrarySyncBindingGuard = {
      accountScope,
      directoryId: page.directoryId,
      pageId: page.id,
      subSheetSpreadsheetId: page.subSheetSpreadsheetId,
      subSheetGid: page.subSheetGid,
      subBindingSignature: page.subBindingSignature,
      bindingGeneration: page.bindingGeneration,
    };
    const key = `${accountScope}:${pageId}:${guard.bindingGeneration}:${guard.subBindingSignature}`;
    const existing = this.inFlightPage.get(key);
    if (existing) return existing;

    const promise = this.syncPageSubSheetImpl(page, guard).finally(() => {
      this.inFlightPage.delete(key);
    });
    this.inFlightPage.set(key, promise);
    return promise;
  }

  private async syncPageSubSheetImpl(
    page: LibraryPageRecord,
    guard: LibrarySyncBindingGuard,
  ): Promise<LibraryPageRecord> {
    const host = this.meteredHost;
    try {
      const expectedSubGid =
        guard.subSheetGid !== null ? guard.subSheetGid : parseSpreadsheetGid(page.subSheetUrl);
      const resolved = await resolveSheetTabMeta({
        host,
        spreadsheetUrlOrId: page.subSheetUrl || page.subSheetSpreadsheetId,
        gid: expectedSubGid,
        preferredTabName: page.subSheetTitle || '贴文库',
        priority: expectedSubGid !== null ? 'gid-first' : 'name-first',
        ...(expectedSubGid !== null ? { strictGid: true } : {}),
      });
      if (resolved.spreadsheetId !== guard.subSheetSpreadsheetId) {
        throw Error(
          `子表文件 ID 与已绑定目标不一致（预期 ${guard.subSheetSpreadsheetId}，实际 ${resolved.spreadsheetId}），已保留上次成功快照，请重新绑定`,
        );
      }
      if (expectedSubGid !== null && resolved.sheetId !== expectedSubGid) {
        throw Error(
          `子表工作表 gid=${expectedSubGid} 不存在或已被删除，已保留上次成功快照，请核对链接并重新绑定`,
        );
      }
      if (resolved.sheetId < 0) {
        throw Error('未找到有效的子表工作表，已保留上次成功快照，请重新绑定');
      }

      const headerProbe = await readSheetHeaderRows(
        host,
        resolved.spreadsheetId,
        resolved.sheetTitle,
      );
      const rawRow1 = headerProbe.headers;
      const rawRow2 = headerProbe.secondaryHeaders ?? [];
      const combinedHeaders = rawRow1.map((h1, i) => {
        const clean1 = h1.trim();
        const clean2 = (rawRow2[i] ?? '').trim();
        return clean1 || clean2;
      });
      if (combinedHeaders.every((h) => h.length === 0)) {
        throw Error(`子表「${resolved.sheetTitle}」第 1 行表头为空`);
      }

      const matchCol = (keywords: readonly string[], excludeTranslated = false): number => {
        const filterRow = (row: readonly string[]) =>
          excludeTranslated ? row.map((h) => (/翻译|translated|_zh/i.test(h) ? '' : h)) : row;
        const idx1 = matchHeaderColumnIndex(filterRow(rawRow1), undefined, keywords);
        if (idx1 >= 0) return idx1;
        if (rawRow2.length > 0) {
          const idx2 = matchHeaderColumnIndex(filterRow(rawRow2), undefined, keywords);
          if (idx2 >= 0) return idx2;
        }
        return -1;
      };

      const cols = {
        postId: matchCol(POST_FIELD_KEYWORDS.postId),
        postUrl: matchCol(POST_FIELD_KEYWORDS.postUrl),
        publishedAt: matchCol(POST_FIELD_KEYWORDS.publishedAt),
        imageUrl: matchCol(POST_FIELD_KEYWORDS.imageUrl),
        likes: matchCol(POST_FIELD_KEYWORDS.likesCount),
        comments: matchCol(POST_FIELD_KEYWORDS.commentsCount),
        shares: matchCol(POST_FIELD_KEYWORDS.sharesCount),
        views: matchCol(POST_FIELD_KEYWORDS.viewsCount),
        content: matchCol(POST_FIELD_KEYWORDS.contentText, true),
        contentZh: matchCol(POST_FIELD_KEYWORDS.contentTextTranslated),
        ocr: matchCol(POST_FIELD_KEYWORDS.ocrText, true),
        ocrZh: matchCol(POST_FIELD_KEYWORDS.ocrTextTranslated),
        audio: matchCol(POST_FIELD_KEYWORDS.audioText, true),
        audioZh: matchCol(POST_FIELD_KEYWORDS.audioTextTranslated),
        postType: matchCol(POST_FIELD_KEYWORDS.postType),
        originType: matchCol(POST_FIELD_KEYWORDS.originType),
        editedStatus: matchCol(POST_FIELD_KEYWORDS.editedStatus),
        authorId: matchCol(POST_FIELD_KEYWORDS.authorId),
        topicCategory: matchCol(EXTRA_POST_KEYWORDS.topicCategory),
        reviewNotes: matchCol(EXTRA_POST_KEYWORDS.reviewNotes),
      };

      if (cols.postId < 0 && cols.postUrl < 0 && cols.content < 0 && cols.contentZh < 0) {
        throw Error(`子表「${resolved.sheetTitle}」未匹配到贴文 ID、贴文链接或正文列`);
      }

      const neededCols = Object.values(cols).filter((c) => c >= 0);
      const formulaCols = [cols.postUrl, cols.imageUrl].filter((c) => c >= 0);
      const hasSecondary = rawRow2.length > 0 && looksLikeSecondaryHeaderRow(rawRow1, rawRow2);
      const dataStartRow = hasSecondary ? 3 : 2;

      const sparse = await readSparseColumns({
        host,
        spreadsheetId: resolved.spreadsheetId,
        sheetTitle: resolved.sheetTitle,
        columns: neededCols,
        formulaColumns: formulaCols,
        startRow: dataStartRow,
        maxSheetRowCount: resolved.rowCount,
        maxSheetColumnCount: resolved.columnCount,
      });

      const posts: UpsertSubSheetPostInput[] = [];
      for (let rowNum = dataStartRow; rowNum <= sparse.lastRow; rowNum += 1) {
        const postId = cols.postId >= 0 ? sparse.getFormatted(rowNum, cols.postId).trim() : '';
        const postUrl = cols.postUrl >= 0 ? sparse.getUrl(rowNum, cols.postUrl).trim() : '';
        const contentText =
          cols.content >= 0 ? sparse.getFormatted(rowNum, cols.content).trim() : '';
        const contentTextZh =
          cols.contentZh >= 0 ? sparse.getFormatted(rowNum, cols.contentZh).trim() : '';
        const imageUrl =
          cols.imageUrl >= 0
            ? extractImageUrlFromSheetCell(
                sparse.getFormatted(rowNum, cols.imageUrl),
                sparse.getFormula(rowNum, cols.imageUrl),
              )
            : '';

        if (!postId && !postUrl && !contentText && !contentTextZh && !imageUrl) {
          continue;
        }

        const publishedAtText =
          cols.publishedAt >= 0 ? sparse.getFormatted(rowNum, cols.publishedAt).trim() : '';
        const publishedAtEpochMs = parsePublishedAtEpochMs(publishedAtText);
        const likesCount =
          cols.likes >= 0 ? parseHumanCount(sparse.getFormatted(rowNum, cols.likes)) : null;
        const commentsCount =
          cols.comments >= 0 ? parseHumanCount(sparse.getFormatted(rowNum, cols.comments)) : null;
        const sharesCount =
          cols.shares >= 0 ? parseHumanCount(sparse.getFormatted(rowNum, cols.shares)) : null;
        const viewsCount =
          cols.views >= 0 ? parseHumanCount(sparse.getFormatted(rowNum, cols.views)) : null;
        const ocrText = cols.ocr >= 0 ? sparse.getFormatted(rowNum, cols.ocr).trim() : '';
        const ocrTextZh = cols.ocrZh >= 0 ? sparse.getFormatted(rowNum, cols.ocrZh).trim() : '';
        const audioText = cols.audio >= 0 ? sparse.getFormatted(rowNum, cols.audio).trim() : '';
        const audioTextZh =
          cols.audioZh >= 0 ? sparse.getFormatted(rowNum, cols.audioZh).trim() : '';
        const postType =
          cols.postType >= 0 ? sparse.getFormatted(rowNum, cols.postType).trim() : '';
        const originType =
          cols.originType >= 0 ? sparse.getFormatted(rowNum, cols.originType).trim() : '';
        const editedStatus =
          cols.editedStatus >= 0 ? sparse.getFormatted(rowNum, cols.editedStatus).trim() : '';
        const authorId =
          cols.authorId >= 0 ? sparse.getFormatted(rowNum, cols.authorId).trim() : '';
        const topicCategory =
          cols.topicCategory >= 0 ? sparse.getFormatted(rowNum, cols.topicCategory).trim() : '';
        const reviewNotes =
          cols.reviewNotes >= 0 ? sparse.getFormatted(rowNum, cols.reviewNotes).trim() : '';

        const platform = detectPlatformFromCellOrUrl('', postUrl, page.platform);
        // Strictly preserve exact case, leading zeros, and `#` prefix in postId & canonical key
        const canonicalPostKey = postId
          ? `pid:${platform}:${postId}`
          : postUrl
            ? `url:${platform}:${postUrl.replace(/\/+$/, '')}`
            : `row:${rowNum}`;

        const hasZhCopy =
          isNonEmptyMeaningfulText(contentTextZh) ||
          isNonEmptyMeaningfulText(ocrTextZh) ||
          isNonEmptyMeaningfulText(audioTextZh);

        const audioState = classifyAudioState({
          audioText,
          audioTextZh,
          postType,
          postUrl,
        });

        const rowFingerprint = createHash('sha1')
          .update(
            `${postId}\u0000${postUrl}\u0000${publishedAtText}\u0000${contentTextZh.slice(0, 120)}\u0000${audioTextZh.slice(0, 120)}`,
          )
          .digest('hex')
          .slice(0, 16);

        posts.push({
          sheetRowNumber: rowNum,
          platform,
          postId,
          canonicalPostKey,
          postUrl,
          publishedAtText,
          publishedAtEpochMs,
          imageUrl,
          likesCount,
          commentsCount,
          sharesCount,
          viewsCount,
          contentText,
          contentTextZh,
          ocrText,
          ocrTextZh,
          audioText,
          audioTextZh,
          postType,
          originType,
          editedStatus,
          authorId,
          topicCategory,
          reviewNotes,
          audioState,
          hasZhCopy,
          rowFingerprint,
        });
      }

      const replaceRes = this.store.replacePagePosts({
        guard,
        subSpreadsheetId: resolved.spreadsheetId,
        subSheetGid: resolved.sheetId >= 0 ? resolved.sheetId : null,
        subSheetTitle: resolved.sheetTitle,
        posts,
        syncedAtMs: Date.now(),
      });

      if (!replaceRes.committed || !replaceRes.page) {
        if (replaceRes.reason === 'SHEET_GID_MISMATCH') {
          throw Error(
            '子表实际工作表 gid 与已绑定目标不一致或缺失，已保留上次成功快照，请核对并重新绑定',
          );
        }
        throw Error('STALE_SUBSHEET_SYNC_DISCARDED');
      }

      this.rawHost.events.emit('post-exporter-library-updated');
      return replaceRes.page;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'STALE_SUBSHEET_SYNC_DISCARDED') {
        throw err;
      }
      const marked = this.store.markPageSubSyncFailureIfBindingMatches(guard, msg);
      if (marked) {
        this.rawHost.events.emit('post-exporter-library-updated');
      }
      throw err;
    }
  }

  /**
   * Projects a freshly verified, field-complete `StrictSubSheetSnapshot` directly into the local
   * SQLite mirror with ZERO redundant Google Sheets GET requests.
   * Respects the exact same binding guard (`accountScope` + `bindingGeneration` + strict `gid`).
   */
  applyVerifiedSubSheetSnapshot(params: {
    readonly page: LibraryPageRecord;
    readonly guard: LibrarySyncBindingGuard;
    readonly snapshot: StrictSubSheetSnapshot;
    readonly nowMs?: number;
  }): LibraryPageRecord {
    const { page, guard, snapshot } = params;
    if (snapshot.spreadsheetId !== guard.subSheetSpreadsheetId) {
      throw Error(
        `子表文件 ID 与已绑定目标不一致（预期 ${guard.subSheetSpreadsheetId}，实际 ${snapshot.spreadsheetId}）`,
      );
    }
    if (guard.subSheetGid !== null && snapshot.sheetGid !== guard.subSheetGid) {
      throw Error(`子表工作表 gid=${guard.subSheetGid} 不一致（实际 ${snapshot.sheetGid}）`);
    }

    const posts = buildUpsertPostsFromStrictSnapshot(page, snapshot);

    const replaceRes = this.store.replacePagePosts({
      guard,
      subSpreadsheetId: snapshot.spreadsheetId,
      subSheetGid: snapshot.sheetGid >= 0 ? snapshot.sheetGid : null,
      subSheetTitle: snapshot.sheetTitle,
      posts,
      syncedAtMs: params.nowMs ?? Date.now(),
    });
    if (!replaceRes.committed || !replaceRes.page) {
      throw Error(
        replaceRes.reason === 'SHEET_GID_MISMATCH'
          ? '子表实际工作表 gid 与已绑定目标不一致或缺失'
          : 'STALE_SUBSHEET_SYNC_DISCARDED',
      );
    }
    this.rawHost.events.emit('post-exporter-library-updated');
    return replaceRes.page;
  }

  startBatchIndexPages(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly maxPages?: number;
  }): LibraryPreIndexStatus {
    if (this.preIndexStatus.running) {
      return this.getPreIndexStatus();
    }
    const candidates = this.store
      .listPages({
        accountScope: params.accountScope,
        directoryId: params.directoryId,
        statusFilter: 'linked',
      })
      .filter((p) => p.subIndexedState !== 'indexed')
      .slice(0, Math.max(1, Math.min(200, params.maxPages ?? 30)));

    if (candidates.length === 0) {
      this.preIndexStatus = {
        running: false,
        directoryId: params.directoryId,
        totalTargetPages: 0,
        processedPages: 0,
        succeededPages: 0,
        failedPages: 0,
        currentPageName: null,
        lastError: null,
        updatedAtMs: Date.now(),
      };
      return this.getPreIndexStatus();
    }

    const ctrl = new AbortController();
    this.batchAbortController = ctrl;
    this.preIndexStatus = {
      running: true,
      directoryId: params.directoryId,
      totalTargetPages: candidates.length,
      processedPages: 0,
      succeededPages: 0,
      failedPages: 0,
      currentPageName: candidates[0]?.pageName || candidates[0]?.pageNameZh || null,
      lastError: null,
      updatedAtMs: Date.now(),
    };
    this.rawHost.events.emit('post-exporter-preindex-updated');

    void (async () => {
      for (const page of candidates) {
        if (ctrl.signal.aborted || this.rawHost.signal.aborted) break;
        this.preIndexStatus = {
          ...this.preIndexStatus,
          currentPageName: page.pageName || page.pageNameZh || `行 ${page.sheetRowNumber}`,
          updatedAtMs: Date.now(),
        };
        this.rawHost.events.emit('post-exporter-preindex-updated');

        try {
          await this.syncPageSubSheet(params.accountScope, page.id);
          this.preIndexStatus = {
            ...this.preIndexStatus,
            processedPages: this.preIndexStatus.processedPages + 1,
            succeededPages: this.preIndexStatus.succeededPages + 1,
            updatedAtMs: Date.now(),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== 'STALE_SUBSHEET_SYNC_DISCARDED') {
            this.preIndexStatus = {
              ...this.preIndexStatus,
              processedPages: this.preIndexStatus.processedPages + 1,
              failedPages: this.preIndexStatus.failedPages + 1,
              lastError: msg,
              updatedAtMs: Date.now(),
            };
          }
        }
        this.rawHost.events.emit('post-exporter-preindex-updated');

        if (!ctrl.signal.aborted && !this.rawHost.signal.aborted) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 450);
            ctrl.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
        }
      }
      this.batchAbortController = null;
      this.preIndexStatus = {
        ...this.preIndexStatus,
        running: false,
        currentPageName: null,
        updatedAtMs: Date.now(),
      };
      this.rawHost.events.emit('post-exporter-library-updated');
    })();

    return this.getPreIndexStatus();
  }
}
