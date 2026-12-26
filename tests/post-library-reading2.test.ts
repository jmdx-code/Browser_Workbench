import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import {
  PostLibraryStore,
  computeAccountScopeHash,
  type UpsertSubSheetPostInput,
} from '../plugins/post-exporter/server/library-store.js';
import { LIBRARY_SCHEMA_SQL } from '../plugins/post-exporter/server/library-store-schema.js';
import {
  LibraryColumnMappingSchema,
  type LibraryPageRecord,
} from '../plugins/post-exporter/server/library-types.js';
import { CollectionAssetStore } from '../plugins/post-exporter/server/library-collections-assets.js';
import {
  CollectionStoreError,
  PostCollectionsStore,
} from '../plugins/post-exporter/server/library-collections-store.js';
import { computeContentSha256 } from '../plugins/post-exporter/server/library-collections-schema.js';
import { LibraryThumbProxy } from '../plugins/post-exporter/server/library-thumb-proxy.js';
import { LibraryRequestMetricsTracker } from '../plugins/post-exporter/server/library-sync.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';

// Minimal valid 1x1 PNG (67 bytes, synthetic test image owned by test suite)
const TEST_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makePostInput(
  overrides: Partial<UpsertSubSheetPostInput> & {
    readonly sheetRowNumber: number;
    readonly postId: string;
  },
): UpsertSubSheetPostInput {
  const zh = overrides.contentTextZh ?? '';
  return {
    sheetRowNumber: overrides.sheetRowNumber,
    platform: overrides.platform ?? 'youtube',
    postId: overrides.postId,
    canonicalPostKey: `pid:${overrides.platform ?? 'youtube'}:${overrides.postId}`,
    postUrl: overrides.postUrl ?? `https://example.com/p/${overrides.postId}`,
    publishedAtText: overrides.publishedAtText ?? '2026-12-10',
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : new Date(2026, 11, 10, 12, 0, 0, 0).getTime(),
    imageUrl: overrides.imageUrl ?? '',
    likesCount: overrides.likesCount !== undefined ? overrides.likesCount : 120,
    commentsCount: overrides.commentsCount !== undefined ? overrides.commentsCount : 15,
    sharesCount: overrides.sharesCount ?? null,
    viewsCount: overrides.viewsCount ?? null,
    contentText: overrides.contentText ?? '',
    contentTextZh: zh,
    ocrText: overrides.ocrText ?? '',
    ocrTextZh: overrides.ocrTextZh ?? '',
    audioText: overrides.audioText ?? '',
    audioTextZh: overrides.audioTextZh ?? '',
    postType: overrides.postType ?? 'video',
    originType: overrides.originType ?? '',
    editedStatus: overrides.editedStatus ?? '',
    authorId: overrides.authorId ?? '',
    topicCategory: overrides.topicCategory ?? '',
    reviewNotes: overrides.reviewNotes ?? '',
    audioState: overrides.audioState ?? (overrides.audioTextZh ? 'ready' : 'missing'),
    hasZhCopy: overrides.hasZhCopy !== undefined ? overrides.hasZhCopy : zh.trim().length > 0,
    rowFingerprint:
      overrides.rowFingerprint ?? `fp_${overrides.postId}_${overrides.sheetRowNumber}`,
  };
}

function seedDirectoryAndPage(
  store: PostLibraryStore,
  accountScope: string,
  opts?: { readonly dirName?: string; readonly spreadsheetId?: string; readonly subId?: string },
) {
  const dir = store.upsertDirectory({
    accountScope,
    name: opts?.dirName ?? '测试母表',
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${opts?.spreadsheetId ?? 'sheet_main'}/edit`,
    spreadsheetId: opts?.spreadsheetId ?? 'sheet_main',
    sheetGid: 0,
    sheetName: '目录',
    columnMapping: LibraryColumnMappingSchema.parse({}),
    setActive: true,
  });
  const subId = opts?.subId ?? 'sub_alpha';
  store.replaceDirectoryPages({
    accountScope,
    directoryId: dir.id,
    sheetName: '目录',
    sheetGid: 0,
    columnMapping: LibraryColumnMappingSchema.parse({}),
    syncedAtMs: Date.now(),
    pages: [
      {
        sheetRowNumber: 2,
        platform: 'youtube',
        pageName: '山野日记',
        pageNameZh: '山野日记',
        pageUrl: 'https://youtube.com/@mountain',
        canonicalPageKey: 'youtube:mountain',
        avatarUrl: '',
        followersRaw: '12万',
        followersCount: 120000,
        faction: '',
        pageType: 'KOL',
        subSheetUrl: `https://docs.google.com/spreadsheets/d/${subId}/edit#gid=0`,
        subSheetSpreadsheetId: subId,
        subSheetGid: 0,
        subSheetTitle: '贴文库',
        subBindingSignature: `${subId}:gid:0`,
        rating: '',
        notes: '',
        collector: '',
        masterLastExportDate: '',
        masterPostCount: null,
        masterPostCountRaw: '',
        reviewNotes: '',
      },
    ],
  });
  const pages = store.listPages({ accountScope, directoryId: dir.id });
  const page = pages[0];
  if (!page) throw Error('Expected seeded page');
  return { dir, page };
}

function seedPosts(
  store: PostLibraryStore,
  page: LibraryPageRecord,
  posts: readonly UpsertSubSheetPostInput[],
) {
  const res = store.replacePagePosts({
    guard: {
      accountScope: page.accountScope,
      directoryId: page.directoryId,
      pageId: page.id,
      subSheetSpreadsheetId: page.subSheetSpreadsheetId,
      subSheetGid: page.subSheetGid,
      subBindingSignature: page.subBindingSignature,
      bindingGeneration: page.bindingGeneration,
    },
    subSpreadsheetId: page.subSheetSpreadsheetId,
    subSheetGid: page.subSheetGid,
    subSheetTitle: page.subSheetTitle,
    posts,
    syncedAtMs: Date.now(),
  });
  expect(res.committed).toBe(true);
  return store
    .getAllPostsForPage(page.accountScope, page.id)
    .slice()
    .sort((a, b) => a.sheetRowNumber - b.sheetRowNumber);
}

describe('Reading Phase 2: C01-C12 server & disk SQLite regressions', () => {
  it('C01: lossless legacy DB upgrade (active/unresolved/detached_rebind/notes/timestamps), double-reopen idempotency, and rollback compatibility', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c01-'));
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('legacy-user@example.com');
    const opened: DatabaseSync[] = [];
    try {
      // Phase 1 legacy DB BEFORE Reading 2 tables exist
      const raw1 = new DatabaseSync(dbPath);
      opened.push(raw1);
      const db1 = raw1 as unknown as PluginSqliteDatabase;
      db1.exec(LIBRARY_SCHEMA_SQL);
      const legacyStore = new PostLibraryStore(db1);
      const { dir: libDir, page } = seedDirectoryAndPage(legacyStore, scope);
      const posts = seedPosts(legacyStore, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_ACTIVE', contentTextZh: '有效旧收藏正文' }),
      ]);
      const activePost = posts[0];
      expect(activePost).toBeDefined();

      // Drop Reading 2 tables to simulate genuine pre-R2 database with all 3 legacy bookmark states
      raw1.exec(`
        DROP TABLE IF EXISTS library_collection_folder_items;
        DROP TABLE IF EXISTS library_collection_folders;
        DROP TABLE IF EXISTS library_collection_items;
        DROP TABLE IF EXISTS library_collection_assets;
        DROP TABLE IF EXISTS library_collection_snapshots;
      `);
      raw1
        .prepare(
          `INSERT INTO library_bookmarks (
             account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
             resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope,
          libDir.id,
          activePost?.id ?? '',
          page.id,
          page.subBindingSignature,
          'pid:youtube:P_ACTIVE',
          2,
          'P_ACTIVE 有效旧收藏',
          'active',
          '老备注-active',
          1_700_000_001_000,
        );
      raw1
        .prepare(
          `INSERT INTO library_bookmarks (
             account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
             resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope,
          libDir.id,
          'legacy_unres_row_9',
          page.id,
          page.subBindingSignature,
          'pid:youtube:P_GONE',
          9,
          'P_GONE 旧失联记录',
          'unresolved',
          '',
          1_700_000_002_000,
        );
      raw1
        .prepare(
          `INSERT INTO library_bookmarks (
             account_scope, directory_id, post_row_id, page_id, sub_binding_signature,
             resolved_identity_key, last_known_row_number, snapshot_label, status, note, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope,
          libDir.id,
          'legacy_rebind_row_15',
          page.id,
          'old_sub:gid:0',
          'pid:youtube:P_REBIND',
          15,
          'P_REBIND 改绑记录',
          'detached_rebind',
          '老备注-改绑',
          1_700_000_003_000,
        );
      raw1.close();

      // Open 1: upgrade automatically
      const raw2 = new DatabaseSync(dbPath);
      opened.push(raw2);
      const store2 = new PostLibraryStore(raw2 as unknown as PluginSqliteDatabase, {
        dataDir: dir,
      });
      const col2 = store2.getCollectionsStore();
      const q2 = col2.queryItems({ accountScope: scope, directoryId: libDir.id, itemType: 'post' });
      expect(q2.total).toBe(3);
      expect(q2.counts.post).toBe(3);
      expect(q2.counts.unresolvedPost).toBe(2);

      const bySource = new Map(q2.items.map((it) => [it.sourceRecordId, it]));
      const mActive = bySource.get(activePost?.id ?? '');
      const mUnres = bySource.get('legacy_unres_row_9');
      const mRebind = bySource.get('legacy_rebind_row_15');
      expect(mActive?.originKind).toBe('legacy_no_snapshot');
      expect(mActive?.collectedAtMs).toBe(1_700_000_001_000);
      expect(mActive?.note).toBe('老备注-active');
      expect(mUnres?.sourceStatus).toBe('needs_check');
      expect(mUnres?.collectedAtMs).toBe(1_700_000_002_000);
      expect(mUnres?.note).toBe('');
      expect(mRebind?.sourceStatus).toBe('needs_check');
      expect(mRebind?.note).toBe('老备注-改绑');

      // Verify zero fabricated historical snapshots
      const detailActive = col2.getItemDetail(scope, mActive?.id ?? '');
      expect(detailActive?.originKind).toBe('legacy_no_snapshot');
      expect(detailActive?.postSnapshot).toBeNull();
      expect(detailActive?.snapshotFullText).toBeNull();
      const detailRebind = col2.getItemDetail(scope, mRebind?.id ?? '');
      expect(detailRebind?.canLocateInLibrary).toBe(false);
      raw2.close();

      // Open 2: idempotency check (re-running constructor produces 0 duplicates)
      const raw3 = new DatabaseSync(dbPath);
      opened.push(raw3);
      const store3 = new PostLibraryStore(raw3 as unknown as PluginSqliteDatabase, {
        dataDir: dir,
      });
      expect(
        store3.getCollectionsStore().queryItems({
          accountScope: scope,
          directoryId: libDir.id,
          itemType: 'post',
        }).total,
      ).toBe(3);
      // Rollback simulation: legacy table library_bookmarks STILL holds all 3 rows intact
      const legacyCount = raw3.prepare('SELECT COUNT(*) AS c FROM library_bookmarks').get() as {
        c: number;
      };
      expect(legacyCount.c).toBe(3);
      raw3.close();
    } finally {
      for (const db of opened) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C02: whole-post + 2 copy clips + 1 visual coexist; unbookmarking whole-post keeps clips & visuals; duplicate calls idempotent', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c02-'));
    const scope = computeAccountScopeHash('coexist@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const store = new PostLibraryStore(raw as unknown as PluginSqliteDatabase, { dataDir: dir });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope);
      const [post] = seedPosts(store, page, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_COEXIST',
          imageUrl: 'https://cdn.example.com/img1.png',
          contentTextZh: '第一句开场钩子。第二句核心转折。第三句行动召唤。',
        }),
      ]);
      expect(post).toBeDefined();
      const postId = post?.id ?? '';

      // 1) Legacy bookmark toggle ON
      const bm1 = store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: libDir.id,
        postRowId: postId,
        bookmarked: true,
      });
      expect(bm1.ok).toBe(true);
      // Repeat toggle ON is idempotent (0 duplicates)
      store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: libDir.id,
        postRowId: postId,
        bookmarked: true,
      });

      // 2) Two copy clips from the same post
      const clip1 = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: postId,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: 0,
        endOffset: 8,
        selectedText: '第一句开场钩子。',
      });
      const clip2 = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: postId,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: 8,
        endOffset: 16,
        selectedText: '第二句核心转折。',
      });
      // Duplicate double-click on clip1
      const clip1Dup = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: postId,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: 0,
        endOffset: 8,
        selectedText: '第一句开场钩子。',
      });
      expect(clip1Dup.alreadyExisted).toBe(true);
      expect(clip1Dup.item.id).toBe(clip1.item.id);
      expect(clip2.alreadyExisted).toBe(false);

      // 3) Visual item
      const vis = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: postId,
      });
      expect(vis.alreadyExisted).toBe(false);

      const sum1 = col.getSummary({ accountScope: scope, directoryId: libDir.id });
      expect(sum1.counts).toMatchObject({ post: 1, copy: 2, visual: 1 });
      const liveQ1 = store.queryPosts({ accountScope: scope, directoryId: libDir.id });
      expect(liveQ1.facets.bookmarked).toBe(1);
      expect(liveQ1.posts[0]?.bookmarked).toBe(true);

      // 4) Unbookmark whole-post: MUST NOT delete copy clips or visual!
      store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: libDir.id,
        postRowId: postId,
        bookmarked: false,
      });
      const sum2 = col.getSummary({ accountScope: scope, directoryId: libDir.id });
      expect(sum2.counts).toMatchObject({ post: 0, copy: 2, visual: 1 });
      const liveQ2 = store.queryPosts({ accountScope: scope, directoryId: libDir.id });
      expect(liveQ2.facets.bookmarked).toBe(0);
      expect(liveQ2.posts[0]?.bookmarked).toBe(false);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C03 & C04: exact duplicate-sentence 2nd offset, 6500-char tail, 409 version change, re-translation diff, row insert, duplicate ID & rebind protection', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c0304-'));
    const scope = computeAccountScopeHash('c04@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const store = new PostLibraryStore(raw as unknown as PluginSqliteDatabase, { dataDir: dir });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope);

      const dupSentence = '不要害怕改变。';
      const tailPayload = `${'前段铺垫内容。'.repeat(920)}结尾金句🙏🏻မင်္ဂလာပါ`;
      expect(tailPayload.length).toBeGreaterThan(6400);

      const fullDup = `引言：${dupSentence}\n中间过渡\n再次强调：${dupSentence}`;
      const secondStart = fullDup.lastIndexOf(dupSentence);
      const secondEnd = secondStart + dupSentence.length;

      const [pDup, pTail] = seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_DUP', contentTextZh: fullDup }),
        makePostInput({ sheetRowNumber: 3, postId: 'P_TAIL', contentTextZh: tailPayload }),
      ]);
      const pDupId = pDup?.id ?? '';
      const pTailId = pTail?.id ?? '';

      // 2nd occurrence exact offset
      const cSecond = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: pDupId,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: secondStart,
        endOffset: secondEnd,
        selectedText: dupSentence,
        expectedContentHash: computeContentSha256(fullDup),
      });
      expect(cSecond.item.startOffset).toBe(secondStart);
      expect(cSecond.item.endOffset).toBe(secondEnd);

      // 6500-char tail slice with Emoji + Burmese
      const tailSlice = '结尾金句🙏🏻မင်္ဂလာပါ';
      const tailStart = tailPayload.indexOf(tailSlice);
      const cTail = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: pTailId,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: tailStart,
        endOffset: tailStart + tailSlice.length,
        selectedText: tailSlice,
      });
      const tailDetail = col.getItemDetail(scope, cTail.item.id);
      expect(tailDetail?.snapshotFullText?.slice(tailStart, tailStart + tailSlice.length)).toBe(
        tailSlice,
      );

      // C04-a: 409 SOURCE_VERSION_CHANGED when expectedContentHash mismatches
      expect(() =>
        col.saveCopyClip({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: pDupId,
          sourceField: 'content_zh',
          isFullField: false,
          startOffset: secondStart,
          endOffset: secondEnd,
          selectedText: dupSentence,
          expectedContentHash: 'stale_hash_0000',
        }),
      ).toThrowError(CollectionStoreError);

      // C04-b: Re-translation + row insert (P_DUP moves from row 2 -> row 5 with new Chinese translation)
      seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_NEW_1', contentTextZh: '新插入贴文' }),
        makePostInput({
          sheetRowNumber: 5,
          postId: 'P_DUP',
          contentTextZh: '这是全新重译后的版本，完全不含旧词。',
        }),
        makePostInput({ sheetRowNumber: 6, postId: 'P_TAIL', contentTextZh: tailPayload }),
      ]);
      // Old sentence is STILL searchable in snapshot, while live re-translation does NOT hijack snapshot search!
      const searchOld = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: '不要害怕改变',
      });
      expect(searchOld.total).toBe(1);
      expect(searchOld.items[0]?.id).toBe(cSecond.item.id);
      expect(searchOld.items[0]?.sourceChanged).toBe(true);

      const searchNewShouldNotHitOld = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: '全新重译后的版本',
      });
      expect(searchNewShouldNotHitOld.total).toBe(0);

      const diffDetail = col.getItemDetail(scope, cSecond.item.id);
      expect(diffDetail?.sourceChanged).toBe(true);
      expect(diffDetail?.currentLiveRowNumber).toBe(5);
      expect(diffDetail?.canLocateInLibrary).toBe(true);
      expect(diffDetail?.canLocateExactTextInCurrent).toBe(false);
      expect(diffDetail?.currentFieldText).toContain('全新重译');

      // C04-c: Duplicate exact ID in same page -> MUST disable wrong jump (`needs_check`)
      seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_DUP', contentTextZh: '重复1' }),
        makePostInput({ sheetRowNumber: 3, postId: 'P_DUP', contentTextZh: '重复2' }),
      ]);
      const ambigDetail = col.getItemDetail(scope, cSecond.item.id);
      expect(ambigDetail?.sourceStatus).toBe('needs_check');
      expect(ambigDetail?.canLocateInLibrary).toBe(false);

      // C04-d: Deleted post (P_TAIL removed) -> unavailable, old snapshot still readable
      const goneDetail = col.getItemDetail(scope, cTail.item.id);
      expect(goneDetail?.sourceStatus).toBe('unavailable');
      expect(goneDetail?.canLocateInLibrary).toBe(false);
      expect(goneDetail?.snapshotFullText).toBe(tailPayload);

      // C04-e: Page rebound to different sub-sheet -> needs_check, jump disabled
      store.replaceDirectoryPages({
        accountScope: scope,
        directoryId: libDir.id,
        sheetName: '目录',
        sheetGid: 0,
        columnMapping: LibraryColumnMappingSchema.parse({}),
        syncedAtMs: Date.now(),
        pages: [
          {
            sheetRowNumber: 2,
            platform: 'youtube',
            pageName: '山野日记',
            pageNameZh: '山野日记',
            pageUrl: 'https://youtube.com/@mountain',
            canonicalPageKey: 'youtube:mountain',
            avatarUrl: '',
            followersRaw: '12万',
            followersCount: 120000,
            faction: '',
            pageType: 'KOL',
            subSheetUrl: 'https://docs.google.com/spreadsheets/d/sub_rebound_new/edit#gid=9',
            subSheetSpreadsheetId: 'sub_rebound_new',
            subSheetGid: 9,
            subSheetTitle: '新贴文库',
            subBindingSignature: 'sub_rebound_new:gid:9',
            rating: '',
            notes: '',
            collector: '',
            masterLastExportDate: '',
            masterPostCount: null,
            masterPostCountRaw: '',
            reviewNotes: '',
          },
        ],
      });
      const rebindDetail = col.getItemDetail(scope, cSecond.item.id);
      expect(rebindDetail?.sourceStatus).toBe('needs_check');
      expect(rebindDetail?.canLocateInLibrary).toBe(false);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C05 & C06: multi-folder lifecycle, immutable collected_at_ms, cross-midnight calendar dates, same-ms tie-break, 60/61 pagination & literal %/_ search', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c0506-'));
    const scope = computeAccountScopeHash('c0506@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const store = new PostLibraryStore(raw as unknown as PluginSqliteDatabase, { dataDir: dir });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope);

      const postInputs: UpsertSubSheetPostInput[] = [];
      for (let i = 1; i <= 65; i += 1) {
        postInputs.push(
          makePostInput({
            sheetRowNumber: i + 1,
            postId: `P_${String(i).padStart(3, '0')}`,
            publishedAtText: '2025-01-01',
            publishedAtEpochMs: new Date(2025, 0, 1, 10, 0, 0, 0).getTime(),
            contentTextZh:
              i === 1 ? '包含 100% 增长与 under_score 标识的文案' : `样本第 ${i} 条正文内容`,
          }),
        );
      }
      const posts = seedPosts(store, page, postInputs);

      // Save 65 clips with controlled collectedAtMs (cross-midnight + same-ms ties)
      const day1Late = new Date(2026, 11, 14, 23, 59, 59, 999).getTime();
      const day2Early = new Date(2026, 11, 15, 0, 0, 0, 0).getTime();
      const createdIds: string[] = [];
      for (let i = 0; i < posts.length; i += 1) {
        const p = posts[i];
        if (!p) continue;
        const ts = i < 2 ? day1Late : i < 5 ? day2Early : day2Early + i * 1000;
        const saved = col.saveCopyClip({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p.id,
          sourceField: 'content_zh',
          isFullField: true,
          collectedAtMs: ts,
        });
        createdIds.push(saved.item.id);
      }

      // C05: Folders create, duplicate reject (409), rename, assign to 3 folders, remove 1, delete folder keeps items!
      const f1 = col.createFolder(scope, libDir.id, '开场钩子');
      const f2 = col.createFolder(scope, libDir.id, '转折金句');
      const f3 = col.createFolder(scope, libDir.id, '结尾引导');
      expect(() => col.createFolder(scope, libDir.id, ' 开场钩子 ')).toThrowError(
        CollectionStoreError,
      );
      col.renameFolder(scope, libDir.id, f3.id, '行动召唤');

      const targetId = createdIds[0] ?? '';
      const beforeCollectedAt = col.getItemSummaryById(scope, targetId)?.collectedAtMs;
      col.updateItemNote(scope, targetId, '我的珍贵笔记');
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: f1.id,
        itemId: targetId,
        member: true,
      });
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: f2.id,
        itemId: targetId,
        member: true,
      });
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: f3.id,
        itemId: targetId,
        member: true,
      });
      // Idempotent duplicate membership
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: f1.id,
        itemId: targetId,
        member: true,
      });
      // Remove from f2
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: f2.id,
        itemId: targetId,
        member: false,
      });
      expect(col.getItemSummaryById(scope, targetId)?.folderIds).toEqual([f1.id, f3.id]);
      // Delete f1 -> item and its note & f3 membership MUST survive, collectedAtMs immutable!
      col.deleteFolder(scope, libDir.id, f1.id);
      const afterFolderDel = col.getItemSummaryById(scope, targetId);
      expect(afterFolderDel?.folderIds).toEqual([f3.id]);
      expect(afterFolderDel?.note).toBe('我的珍贵笔记');
      expect(afterFolderDel?.collectedAtMs).toBe(beforeCollectedAt);

      // C06: Calendar range filters by collected_at_ms (NOT publishedAt 2025-01-01!), inclusive boundary
      const day1Only = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        dateFromYmd: '2026-12-14',
        dateToYmd: '2026-12-14',
      });
      expect(day1Only.total).toBe(2);
      // Same-ms tie-break is deterministic (id ASC)
      expect((day1Only.items[0]?.id ?? '') < (day1Only.items[1]?.id ?? '')).toBe(true);

      // C06: 60/61 pagination boundary (0 drops, 0 duplicates across 65 items)
      const p1 = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        offset: 0,
        limit: 60,
      });
      const p2 = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        offset: 60,
        limit: 60,
      });
      expect(p1.items.length).toBe(60);
      expect(p2.items.length).toBe(5);
      const unionIds = new Set([...p1.items, ...p2.items].map((i) => i.id));
      expect(unionIds.size).toBe(65);

      // C06: Literal `%` and `_` search (never wildcard!)
      const pct = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: '100%',
      });
      expect(pct.total).toBe(1);
      expect(pct.items[0]?.id).toBe(targetId);

      const under = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: 'under_score',
      });
      expect(under.total).toBe(1);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C07 & C08: clear tasks & delete directory archives collections without re-attaching; local_copy rights/corrupt/atomic-fail/refcount & 0 remote fetches', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c0708-'));
    const scope = computeAccountScopeHash('c0708@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const db = raw as unknown as PluginSqliteDatabase;
      const exporterStore = new PostExporterStore(db);
      const assetStore = new CollectionAssetStore(db, dir);
      const store = new PostLibraryStore(db, { assetStore });
      const col = store.getCollectionsStore();
      const metrics = new LibraryRequestMetricsTracker();
      const thumbProxy = new LibraryThumbProxy(dir, metrics);

      const { dir: libDir, page } = seedDirectoryAndPage(store, scope, { dirName: '同名目录A' });
      const [p1, p2] = seedPosts(store, page, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_IMG_1',
          imageUrl: 'https://cdn.example.com/shared-1.png',
          contentTextZh: '目录删除后仍应保留并可搜到的金句',
        }),
        makePostInput({
          sheetRowNumber: 3,
          postId: 'P_IMG_2',
          imageUrl: 'https://cdn.example.com/shared-2.png',
          contentTextZh: '第二张共享图片贴文',
        }),
      ]);
      const p1Id = p1?.id ?? '';
      const p2Id = p2?.id ?? '';

      // C08-1: Unauthorized local_copy rejected
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          saveLocalCopy: true,
          rightsConfirmed: false,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toThrowError(CollectionStoreError);

      // C08-2: Corrupted bytes rejected
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: Buffer.from('not-an-image-at-all'),
        }),
      ).rejects.toThrowError(CollectionStoreError);

      // C08-3: Atomic write failure keeps source_ref cleanly with 0 half-written files
      const failingAssets = new CollectionAssetStore(db, dir, {
        writeAtomic: async () => {
          throw Error('ENOSPC_SIMULATED');
        },
      });
      const failCol = new PostCollectionsStore(db, failingAssets);
      const failRes = await failCol.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        saveLocalCopy: true,
        rightsConfirmed: true,
        localCachedBytes: TEST_PNG_BYTES,
      });
      expect(failRes.item.visualStorageKind).toBe('source_ref');
      expect(failRes.localCopySaved).toBe(false);
      expect(failRes.localCopyError).toContain('ENOSPC_SIMULATED');

      // C08-4: Successful local_copy on TWO items sharing identical PNG bytes -> refcount GC
      const ok1 = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        saveLocalCopy: true,
        rightsConfirmed: true,
        localCachedBytes: TEST_PNG_BYTES,
      });
      const ok2 = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p2Id,
        saveLocalCopy: true,
        rightsConfirmed: true,
        localCachedBytes: TEST_PNG_BYTES,
      });
      expect(ok1.localCopySaved).toBe(true);
      expect(ok2.localCopySaved).toBe(true);
      expect(ok1.item.assetId).toBe(ok2.item.assetId);
      expect(ok1.item.assetId).toBeTruthy();

      // Verify 0 remote image requests via thumbProxy.readCachedOnly
      const cachedCheck = await thumbProxy.readCachedOnly(
        scope,
        'https://cdn.example.com/shared-1.png',
      );
      expect(cachedCheck).toBeNull();
      expect(metrics.snapshot().thumbUpstreamFetches).toBe(0);

      // Delete 1st visual item -> shared asset MUST STILL exist & be readable for 2nd item!
      const del1 = await col.deleteItem(scope, ok1.item.id);
      expect(del1.assetGcRemoved).toBe(false);
      const assetStillThere = await assetStore.readAssetBytes(scope, ok2.item.assetId ?? '');
      expect(assetStillThere?.bytes.byteLength).toBe(TEST_PNG_BYTES.byteLength);

      // Save a copy clip too
      const clipSaved = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        sourceField: 'content_zh',
        isFullField: true,
      });

      // C07: Delete legacy tasks -> collections unaffected
      raw
        .prepare(
          `INSERT INTO export_jobs (
             id, platform, mode, urls_json, max_count, profile_ids_json, enrich_json, preset_id, status,
             total_targets, completed_targets, written_targets, skipped_targets, failed_targets,
             extracted_posts, enriched_posts, appended_posts, updated_posts, skipped_posts,
             warning_count, created_at_ms, updated_at_ms
           ) VALUES ('job_c07_1', 'youtube', 'single', '[]', 10, '[]', '{}', 'standard_17', 'completed',
             1, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 1000, 1000)`,
        )
        .run();
      exporterStore.deleteJob('job_c07_1');
      expect(col.getSummary({ accountScope: scope, directoryId: libDir.id }).counts.copy).toBe(1);

      // C07: Delete directory -> archives collections, NEVER deletes them!
      expect(store.deleteDirectory(scope, libDir.id)).toBe(true);

      // Re-add a brand-new directory with the EXACT SAME NAME -> MUST NOT auto-reattach archived items!
      const newSameNameDir = store.upsertDirectory({
        accountScope: scope,
        name: '同名目录A',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_brand_new/edit',
        spreadsheetId: 'sheet_brand_new',
        sheetGid: 0,
        sheetName: '目录',
        columnMapping: LibraryColumnMappingSchema.parse({}),
        setActive: true,
      });
      const newDirSummary = col.getSummary({ accountScope: scope, directoryId: newSameNameDir.id });
      expect(newDirSummary.counts.copy).toBe(0);
      expect(newDirSummary.counts.visual).toBe(0);
      expect(newDirSummary.counts.archivedTotal).toBe(2);
      expect(newDirSummary.archivedDirectories[0]?.directoryName).toBe('同名目录A');

      // Archived clip is still searchable & readable; archived visual local_copy is still readable!
      const archSearch = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        directoryArchived: true,
        itemType: 'copy',
        search: '目录删除后仍应保留',
      });
      expect(archSearch.total).toBe(1);
      expect(archSearch.items[0]?.id).toBe(clipSaved.item.id);
      const archVisDetail = col.getItemDetail(scope, ok2.item.id);
      expect(archVisDetail?.assetAvailable).toBe(true);
      expect(archVisDetail?.canLocateInLibrary).toBe(false);

      // Deleting the 2nd (last) visual item -> NOW refcount hits 0 and asset file is GC'd!
      const del2 = await col.deleteItem(scope, ok2.item.id);
      expect(del2.assetGcRemoved).toBe(true);
      const assetsDir = path.join(dir, 'collection-assets', scope.replace(/[^a-zA-Z0-9_-]/g, '_'));
      const remainingFiles = readdirSync(assetsDir).filter((f) => !f.endsWith('.tmp'));
      expect(remainingFiles.length).toBe(0);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C09: strict multi-accountScope and multi-dataDir isolation', () => {
    const dirA = mkdtempSync(path.join(tmpdir(), 'wb-r2-c09a-'));
    const dirB = mkdtempSync(path.join(tmpdir(), 'wb-r2-c09b-'));
    const scopeA = computeAccountScopeHash('alice@example.com');
    const scopeB = computeAccountScopeHash('bob@example.com');
    const rawA = new DatabaseSync(path.join(dirA, 'plugin.sqlite'));
    const rawB = new DatabaseSync(path.join(dirB, 'plugin.sqlite'));
    try {
      const storeA = new PostLibraryStore(rawA as unknown as PluginSqliteDatabase, {
        dataDir: dirA,
      });
      const storeB = new PostLibraryStore(rawB as unknown as PluginSqliteDatabase, {
        dataDir: dirB,
      });
      const { dir: dA, page: pA } = seedDirectoryAndPage(storeA, scopeA);
      const [postA] = seedPosts(storeA, pA, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'SHARED_ID',
          contentTextZh: '仅限账号A的隐私金句',
        }),
      ]);
      const savedA = storeA.getCollectionsStore().saveCopyClip({
        accountScope: scopeA,
        directoryId: dA.id,
        sourceRecordId: postA?.id ?? '',
        sourceField: 'content_zh',
        isFullField: true,
      });
      // Cross-scope read/write inside same DB is rejected
      expect(storeA.getCollectionsStore().getItemDetail(scopeB, savedA.item.id)).toBeNull();
      expect(() =>
        storeA.getCollectionsStore().updateItemNote(scopeB, savedA.item.id, 'hack'),
      ).toThrowError(CollectionStoreError);
      // Separate dataDir reading the same spreadsheetId has 0 items
      const { dir: dB } = seedDirectoryAndPage(storeB, scopeA);
      expect(
        storeB.getCollectionsStore().getSummary({ accountScope: scopeA, directoryId: dB.id }).counts
          .copy,
      ).toBe(0);
    } finally {
      rawA.close();
      rawB.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('C11 & C12: 1,000 synthetic long texts bounded full-text reads (<= 60 rows per .all()), query timing & DB size audit', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-c11-'));
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('bench@example.com');
    const raw = new DatabaseSync(dbPath);
    try {
      let maxFullTextRowsPerAll = 0;
      const instrumentedDb: PluginSqliteDatabase = {
        exec: (sql: string) => raw.exec(sql),
        prepare: (sql: string) => {
          const stmt = raw.prepare(sql);
          const touchesFullText = /snap_full_text|library_collection_snapshots|full_text/i.test(
            sql,
          );
          return {
            run: (...args: unknown[]) => stmt.run(...(args as never[])) as { changes?: number },
            get: (...args: unknown[]) =>
              stmt.get(...(args as never[])) as Record<string, unknown> | undefined,
            all: (...args: unknown[]) => {
              const rows = stmt.all(...(args as never[])) as Record<string, unknown>[];
              if (touchesFullText && rows.length > maxFullTextRowsPerAll) {
                maxFullTextRowsPerAll = rows.length;
              }
              return rows;
            },
          };
        },
      };

      const store = new PostLibraryStore(instrumentedDb, { dataDir: dir });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope);

      const postInputs: UpsertSubSheetPostInput[] = [];
      for (let i = 1; i <= 1000; i += 1) {
        const body =
          i === 888
            ? `${'普通合成测试文本段。'.repeat(180)}独特靶标词_R2_BENCH_888`
            : `${'普通合成测试文本段。'.repeat(180)}编号_${i}`;
        postInputs.push(
          makePostInput({
            sheetRowNumber: i + 1,
            postId: `BENCH_${i}`,
            contentTextZh: body,
          }),
        );
      }
      const posts = seedPosts(store, page, postInputs);
      raw.exec('BEGIN');
      for (let i = 0; i < posts.length; i += 1) {
        const p = posts[i];
        if (!p) continue;
        col.saveCopyClip({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p.id,
          sourceField: 'content_zh',
          isFullField: true,
          collectedAtMs: 1_750_000_000_000 + i * 1000,
        });
      }
      raw.exec('COMMIT');

      const coldStart = performance.now();
      const coldRes = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: '独特靶标词_R2_BENCH_888',
      });
      const coldMs = performance.now() - coldStart;

      const warmStart = performance.now();
      const warmRes = col.queryItems({
        accountScope: scope,
        directoryId: libDir.id,
        itemType: 'copy',
        search: '独特靶标词_R2_BENCH_888',
      });
      const warmMs = performance.now() - warmStart;

      expect(coldRes.total).toBe(1);
      expect(warmRes.total).toBe(1);
      expect(maxFullTextRowsPerAll).toBeLessThanOrEqual(60);
      expect(coldMs).toBeLessThan(3000);
      expect(warmMs).toBeLessThan(3000);
      const dbSizeBytes = statSync(dbPath).size;
      expect(dbSizeBytes).toBeGreaterThan(0);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Patch1 Group A (Cases 02/03): cross-directory bookmark add & batch cancel strictly rejected; same-dir unresolved cancel preserved', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-p1-a-'));
    const scope = computeAccountScopeHash('p1a@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const db = raw as unknown as PluginSqliteDatabase;
      const store = new PostLibraryStore(db, { dataDir: dir });
      const col = store.getCollectionsStore();
      const { dir: dirA, page: pageA } = seedDirectoryAndPage(store, scope, {
        dirName: '目录A',
        spreadsheetId: 'sheet_p1_a',
        subSpreadsheetId: 'sub_p1_a',
      });
      const { dir: dirB } = seedDirectoryAndPage(store, scope, {
        dirName: '目录B',
        spreadsheetId: 'sheet_p1_b',
        subSpreadsheetId: 'sub_p1_b',
      });
      const [postA] = seedPosts(store, pageA, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_DIR_A_1',
          contentTextZh: '属于目录A的原始整贴文案',
        }),
      ]);
      const postAId = postA?.id ?? '';

      // Case 02: adding A's post under directory B MUST fail with DIRECTORY_MISMATCH
      const badAdd = store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: dirB.id,
        postRowId: postAId,
        bookmarked: true,
      });
      expect(badAdd.ok).toBe(false);
      expect(badAdd.reason).toBe('DIRECTORY_MISMATCH');
      expect(col.getSummary({ accountScope: scope, directoryId: dirB.id }).counts.post).toBe(0);

      // Legit add in A + note + 2 folders
      const okAdd = store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: dirA.id,
        postRowId: postAId,
        bookmarked: true,
      });
      expect(okAdd.ok).toBe(true);
      const itemA = col.queryItems({ accountScope: scope, directoryId: dirA.id, itemType: 'post' })
        .items[0];
      expect(itemA).toBeTruthy();
      const origCollectedAt = itemA?.collectedAtMs ?? 0;
      const f1 = col.createFolder(scope, dirA.id, '钩子库');
      const f2 = col.createFolder(scope, dirA.id, '爆款样本');
      col.updateItemNote(scope, itemA?.id ?? '', 'A目录珍贵备注');
      col.setFolderMembership({
        accountScope: scope,
        directoryId: dirA.id,
        folderId: f1.id,
        itemId: itemA?.id ?? '',
        member: true,
      });
      col.setFolderMembership({
        accountScope: scope,
        directoryId: dirA.id,
        folderId: f2.id,
        itemId: itemA?.id ?? '',
        member: true,
      });

      // Case 03: single & batch cancel from directory B MUST NOT delete A's bookmark, item, note, or folders!
      const badCancel = store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: dirB.id,
        postRowId: postAId,
        bookmarked: false,
      });
      expect(badCancel.ok).toBe(false);
      expect(badCancel.reason).toBe('DIRECTORY_MISMATCH');

      const badBatch = store.batchSetBookmarkDetailed({
        accountScope: scope,
        directoryId: dirB.id,
        postRowIds: [postAId],
        bookmarked: false,
      });
      expect(badBatch.affected).toBe(0);
      expect(badBatch.skippedIds).toContain(postAId);

      const intact = col.getItemDetail(scope, itemA?.id ?? '');
      expect(intact?.note).toBe('A目录珍贵备注');
      expect(intact?.folderIds.length).toBe(2);
      expect(intact?.collectedAtMs).toBe(origCollectedAt);

      // Whole-post re-translation snapshot search & live diff (Group C daily management)
      seedPosts(store, pageA, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_DIR_A_1',
          contentTextZh: '目录A重译后的新版本文案',
        }),
      ]);
      const oldSnapHits = col.queryItems({
        accountScope: scope,
        directoryId: dirA.id,
        itemType: 'post',
        search: '属于目录A的原始整贴',
      });
      expect(oldSnapHits.total).toBe(1);
      const diffDetail = col.getItemDetail(scope, itemA?.id ?? '');
      expect(diffDetail?.sourceChanged).toBe(true);
      expect(diffDetail?.currentFieldText).toBe('目录A重译后的新版本文案');

      // Same-directory cancel of unresolved bookmark (after post deleted from mirror) STILL works
      seedPosts(store, pageA, []);
      const okCancelUnresolved = store.setBookmarkDetailed({
        accountScope: scope,
        directoryId: dirA.id,
        postRowId: postAId,
        bookmarked: false,
      });
      expect(okCancelUnresolved.ok).toBe(true);
      expect(col.getSummary({ accountScope: scope, directoryId: dirA.id }).counts.post).toBe(0);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Patch1 Group B & C (Cases 04/06/07/08/09/10/11 + concurrency): snapshot GC, cover A->B isolation, strict image integrity, atomic re-verify & 0-active-dir archive', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-p1-bc-'));
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('p1bc@example.com');
    const raw = new DatabaseSync(dbPath);
    try {
      const db = raw as unknown as PluginSqliteDatabase;
      const assetStore = new CollectionAssetStore(db, dir);
      const store = new PostLibraryStore(db, { assetStore });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope, { dirName: '唯一目录' });
      const urlA = 'https://cdn.example.com/cover-a.png';
      const urlB = 'https://cdn.example.com/cover-b.png';
      const [p1, p2] = seedPosts(store, page, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_VIS_1',
          imageUrl: urlA,
          contentTextZh: '第一句重复内容；第二句重复内容。',
        }),
        makePostInput({
          sheetRowNumber: 3,
          postId: 'P_VIS_2',
          imageUrl: urlA,
          contentTextZh: '第二张并发测试贴文',
        }),
      ]);
      const p1Id = p1?.id ?? '';
      const p2Id = p2?.id ?? '';

      // Case 04: shared snapshot GC after last referencing clip deleted
      const c1 = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: 0,
        endOffset: 7,
        selectedText: '第一句重复内容',
      });
      const c2 = col.saveCopyClip({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        sourceField: 'content_zh',
        isFullField: false,
        startOffset: 8,
        endOffset: 15,
        selectedText: '第二句重复内容',
      });
      expect(
        (
          raw.prepare('SELECT COUNT(*) AS c FROM library_collection_snapshots').get() as {
            c: number;
          }
        ).c,
      ).toBe(1);
      await col.deleteItem(scope, c1.item.id);
      expect(
        (
          raw.prepare('SELECT COUNT(*) AS c FROM library_collection_snapshots').get() as {
            c: number;
          }
        ).c,
      ).toBe(1);
      await col.deleteItem(scope, c2.item.id);
      expect(
        (
          raw.prepare('SELECT COUNT(*) AS c FROM library_collection_snapshots').get() as {
            c: number;
          }
        ).c,
      ).toBe(0);

      // Case 09: truncated PNG/JPEG/GIF/WebP headers rejected!
      const badPayloads = [
        Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
        ]),
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]),
        Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00', 'binary'),
        Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 \x10\x00\x00\x00', 'binary'),
      ];
      for (const bad of badPayloads) {
        await expect(
          col.saveVisualItem({
            accountScope: scope,
            directoryId: libDir.id,
            sourceRecordId: p1Id,
            saveLocalCopy: true,
            rightsConfirmed: true,
            localCachedBytes: bad,
          }),
        ).rejects.toThrowError(CollectionStoreError);
      }

      // Case 06: source_ref visual binds to urlA, NEVER impersonates urlB after cover changes A -> B
      const vRef = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        saveLocalCopy: false,
        rightsConfirmed: false,
        expectedVisualUrl: urlA,
      });
      seedPosts(store, page, [
        makePostInput({
          sheetRowNumber: 2,
          postId: 'P_VIS_1',
          imageUrl: urlB,
          contentTextZh: '第一句重复内容；第二句重复内容。',
        }),
        makePostInput({
          sheetRowNumber: 3,
          postId: 'P_VIS_2',
          imageUrl: urlA,
          contentTextZh: '第二张并发测试贴文',
        }),
      ]);
      expect(col.resolveVisualUrlForItem(scope, vRef.item.id)).toBe(urlA);
      const vDetail = col.getItemDetail(scope, vRef.item.id);
      expect(vDetail?.visualSourceChanged).toBe(true);

      // Case 07: expectedVisualUrl mismatch rejected with VISUAL_VERSION_CHANGED (no A-bytes bound to B!)
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          saveLocalCopy: true,
          rightsConfirmed: true,
          expectedVisualUrl: urlA,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'VISUAL_VERSION_CHANGED' });

      // Dual-window concurrency: simultaneous local_copy saves on same PNG bytes stay refcount-clean
      const [sim1, sim2] = await Promise.all([
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p2Id,
          saveLocalCopy: true,
          rightsConfirmed: true,
          expectedVisualUrl: urlA,
          localCachedBytes: TEST_PNG_BYTES,
        }),
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p2Id,
          saveLocalCopy: true,
          rightsConfirmed: true,
          expectedVisualUrl: urlA,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ]);
      expect(sim1.localCopySaved).toBe(true);
      expect(sim2.localCopySaved).toBe(true);
      expect(sim1.item.id).toBe(sim2.item.id);
      expect(sim1.item.assetId).toBe(sim2.item.assetId);

      // Delete sim1 so TEST_PNG_BYTES is GC'd, then verify Case 08 mid-write directory deletion triggers writeAtomic & rolls back cleanly!
      const delSim = await col.deleteItem(scope, sim1.item.id);
      expect(delSim.assetGcRemoved).toBe(true);

      // Case 08: deleting directory while storeVerifiedBytes is writing rolls back cleanly (0 orphans!)
      const delayedAssets = new CollectionAssetStore(db, dir, {
        writeAtomic: async () => {
          store.deleteDirectory(scope, libDir.id);
        },
      });
      const raceCol = new PostCollectionsStore(db, delayedAssets);
      await expect(
        raceCol.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          saveLocalCopy: true,
          rightsConfirmed: true,
          expectedVisualUrl: urlB,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'DIRECTORY_REMOVED_DURING_SAVE' });
      const activeOrphans = (
        raw
          .prepare(
            'SELECT COUNT(*) AS c FROM library_collection_items WHERE directory_archived = 0',
          )
          .get() as { c: number }
      ).c;
      expect(activeOrphans).toBe(0);

      // Case 11: after deleting the ONLY directory, summary with empty directoryId STILL exposes archived dir across reopen!
      raw.close();
      const reopened = new DatabaseSync(dbPath);
      try {
        const reopenedStore = new PostLibraryStore(reopened as unknown as PluginSqliteDatabase, {
          dataDir: dir,
        });
        const zeroDirSummary = reopenedStore
          .getCollectionsStore()
          .getSummary({ accountScope: scope, directoryId: '' });
        expect(zeroDirSummary.archivedDirectories.length).toBe(1);
        expect(zeroDirSummary.counts.archivedTotal).toBeGreaterThanOrEqual(1);
      } finally {
        reopened.close();
      }
    } finally {
      try {
        raw.close();
      } catch {
        // already closed above
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WrapUp Group A (Cases 01/02/03 + recreate + pre-commit delete): upgradeItemId binds exact item & cover, rejects A->B swap/delete/recreate without recreating or leaking assets', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-wrap-a-'));
    const scope = computeAccountScopeHash('wrapa@example.com');
    const raw = new DatabaseSync(path.join(dir, 'plugin.sqlite'));
    try {
      const db = raw as unknown as PluginSqliteDatabase;
      const assetStore = new CollectionAssetStore(db, dir);
      const store = new PostLibraryStore(db, { assetStore });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope, { dirName: '收尾目录A' });
      const urlA = 'https://cdn.example.com/wrap-a.png';
      const urlB = 'https://cdn.example.com/wrap-b.png';
      const [p1] = seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_WRAP_A', imageUrl: urlA }),
      ]);
      const p1Id = p1?.id ?? '';

      // Seed initial source_ref visual with folder & note
      const orig = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        saveLocalCopy: false,
        rightsConfirmed: false,
        collectedAtMs: 1_761_000_000_000,
        note: '保留原始备注',
      });
      const folder = col.createFolder(scope, libDir.id, '参考画面');
      col.setFolderMembership({
        accountScope: scope,
        directoryId: libDir.id,
        folderId: folder.id,
        itemId: orig.item.id,
        member: true,
      });

      // Pre-request cover swap A -> B: resolveUpgradeVisualTarget & saveVisualItem reject BEFORE cache read / insert
      seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_WRAP_A', imageUrl: urlB }),
      ]);
      expect(() =>
        col.resolveUpgradeVisualTarget({
          accountScope: scope,
          directoryId: libDir.id,
          upgradeItemId: orig.item.id,
          sourceRecordId: p1Id,
          expectedVisualIdentity: orig.item.visualIdentity,
          expectedCollectedAtMs: orig.item.collectedAtMs,
        }),
      ).toThrowError(CollectionStoreError);
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          upgradeItemId: orig.item.id,
          expectedVisualIdentity: orig.item.visualIdentity,
          expectedCollectedAtMs: orig.item.collectedAtMs,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'VISUAL_VERSION_CHANGED' });
      expect(
        (
          raw
            .prepare("SELECT COUNT(*) AS c FROM library_collection_items WHERE item_type='visual'")
            .get() as { c: number }
        ).c,
      ).toBe(1);

      // Restore cover A -> normal upgrade preserves id, collectedAtMs, note & folderIds
      seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_WRAP_A', imageUrl: urlA }),
      ]);
      const upgraded = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        upgradeItemId: orig.item.id,
        expectedVisualIdentity: orig.item.visualIdentity,
        expectedCollectedAtMs: orig.item.collectedAtMs,
        saveLocalCopy: true,
        rightsConfirmed: true,
        localCachedBytes: TEST_PNG_BYTES,
      });
      expect(upgraded.localCopySaved).toBe(true);
      expect(upgraded.item.id).toBe(orig.item.id);
      expect(upgraded.item.collectedAtMs).toBe(1_761_000_000_000);
      expect(upgraded.item.note).toBe('保留原始备注');
      expect(upgraded.item.folderIds).toEqual([folder.id]);

      // Delete A -> stale upgrade attempt MUST fail with COLLECTION_ITEM_DELETED (0 rows recreated!)
      await col.deleteItem(scope, orig.item.id);
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          upgradeItemId: orig.item.id,
          expectedVisualIdentity: orig.item.visualIdentity,
          expectedCollectedAtMs: orig.item.collectedAtMs,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'COLLECTION_ITEM_DELETED' });
      expect(
        (
          raw
            .prepare("SELECT COUNT(*) AS c FROM library_collection_items WHERE item_type='visual'")
            .get() as { c: number }
        ).c,
      ).toBe(0);

      // Recreate same dedup key with newer collectedAtMs -> old confirmation MUST fail with COLLECTION_ITEM_REPLACED!
      const recreated = await col.saveVisualItem({
        accountScope: scope,
        directoryId: libDir.id,
        sourceRecordId: p1Id,
        saveLocalCopy: false,
        rightsConfirmed: false,
        collectedAtMs: 1_761_000_999_000,
      });
      expect(recreated.item.id).toBe(orig.item.id);
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          upgradeItemId: orig.item.id,
          expectedVisualIdentity: orig.item.visualIdentity,
          expectedCollectedAtMs: orig.item.collectedAtMs,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'COLLECTION_ITEM_REPLACED' });

      // Pre-commit delete during file write -> fails with COLLECTION_ITEM_DELETED & GCs unused asset file!
      const raceAssets = new CollectionAssetStore(db, dir, {
        writeAtomic: async () => {
          raw.prepare('DELETE FROM library_collection_items WHERE id = ?').run(recreated.item.id);
        },
      });
      const raceCol = new PostCollectionsStore(db, raceAssets);
      await expect(
        raceCol.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          upgradeItemId: recreated.item.id,
          expectedVisualIdentity: recreated.item.visualIdentity,
          expectedCollectedAtMs: recreated.item.collectedAtMs,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'COLLECTION_ITEM_DELETED' });
      expect(
        (raw.prepare('SELECT COUNT(*) AS c FROM library_collection_assets').get() as { c: number })
          .c,
      ).toBe(0);
    } finally {
      raw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WrapUp Group B (Cases 04/05 + dual-window concurrency): per-asset mutex preserves shared file across save/delete/failure-cleanup interleavings & DB reopen', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-r2-wrap-b-'));
    const dbPath = path.join(dir, 'plugin.sqlite');
    const scope = computeAccountScopeHash('wrapb@example.com');
    const raw = new DatabaseSync(dbPath);
    try {
      const db = raw as unknown as PluginSqliteDatabase;
      const assetStore = new CollectionAssetStore(db, dir);
      const store = new PostLibraryStore(db, { assetStore });
      const col = store.getCollectionsStore();
      const { dir: libDir, page } = seedDirectoryAndPage(store, scope, { dirName: '并发目录B' });
      const urlA = 'https://cdn.example.com/same-a.png';
      const urlB = 'https://cdn.example.com/same-b.png';
      const urlC = 'https://cdn.example.com/same-c.png';
      const [p1, p2] = seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_CONC_1', imageUrl: urlA }),
        makePostInput({ sheetRowNumber: 3, postId: 'P_CONC_2', imageUrl: urlB }),
      ]);
      const p1Id = p1?.id ?? '';
      const p2Id = p2?.id ?? '';

      // 1. Two windows simultaneously first-saving same PNG bytes on two posts
      const [firstA, firstB] = await Promise.all([
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          expectedVisualUrl: urlA,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p2Id,
          expectedVisualUrl: urlB,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ]);
      expect(firstA.localCopySaved).toBe(true);
      expect(firstB.localCopySaved).toBe(true);
      expect(firstA.item.assetId).toBe(firstB.item.assetId);

      // 2. Delete A first -> B still holds the shared asset
      await col.deleteItem(scope, firstA.item.id);
      expect(
        (await assetStore.readAssetBytes(scope, firstB.item.assetId ?? ''))?.bytes.byteLength,
      ).toBe(TEST_PNG_BYTES.byteLength);

      // 3. Interleave delete(B) (last reference!) with save(C, same PNG): both directions MUST leave C readable!
      seedPosts(store, page, [
        makePostInput({ sheetRowNumber: 2, postId: 'P_CONC_1', imageUrl: urlC }),
        makePostInput({ sheetRowNumber: 3, postId: 'P_CONC_2', imageUrl: urlB }),
      ]);
      const [delFirst, saveSecond] = await Promise.all([
        col.deleteItem(scope, firstB.item.id),
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p1Id,
          expectedVisualUrl: urlC,
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ]);
      expect(delFirst.deleted).toBe(true);
      expect(saveSecond.localCopySaved).toBe(true);
      const savedAssetId = saveSecond.item.assetId ?? '';
      expect(savedAssetId).toBeTruthy();

      // 4. Failed save cleanup on another post using same PNG MUST NOT remove C's shared asset!
      await expect(
        col.saveVisualItem({
          accountScope: scope,
          directoryId: libDir.id,
          sourceRecordId: p2Id,
          expectedVisualUrl: 'https://cdn.example.com/stale-mismatch.png',
          saveLocalCopy: true,
          rightsConfirmed: true,
          localCachedBytes: TEST_PNG_BYTES,
        }),
      ).rejects.toMatchObject({ code: 'VISUAL_VERSION_CHANGED' });

      // 5. Reopen SQLite from disk -> asset row = 1, file bytes identical to TEST_PNG_BYTES!
      raw.close();
      const reopened = new DatabaseSync(dbPath);
      try {
        const reopenedAssets = new CollectionAssetStore(
          reopened as unknown as PluginSqliteDatabase,
          dir,
        );
        const reopenedCol = new PostCollectionsStore(
          reopened as unknown as PluginSqliteDatabase,
          reopenedAssets,
        );
        expect(
          (
            reopened.prepare('SELECT COUNT(*) AS c FROM library_collection_assets').get() as {
              c: number;
            }
          ).c,
        ).toBe(1);
        const readBack = await reopenedAssets.readAssetBytes(scope, savedAssetId);
        expect(readBack).not.toBeNull();
        expect(Buffer.from(readBack?.bytes ?? []).equals(TEST_PNG_BYTES)).toBe(true);

        // 6. Deleting the LAST real reference finally GCs both asset row & disk file!
        const delLast = await reopenedCol.deleteItem(scope, saveSecond.item.id);
        expect(delLast.assetGcRemoved).toBe(true);
        expect(
          (
            reopened.prepare('SELECT COUNT(*) AS c FROM library_collection_assets').get() as {
              c: number;
            }
          ).c,
        ).toBe(0);
        expect(await reopenedAssets.readAssetBytes(scope, savedAssetId)).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      try {
        raw.close();
      } catch {
        // closed above
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
