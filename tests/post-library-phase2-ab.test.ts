import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PluginHostSdk,
  PluginSqliteDatabase,
  UnifiedPostRecord,
} from '../src/shared/plugin-sdk.js';
import { OcrCacheStore } from '../plugins/chrome-ocr-translate/server/cache-store.js';
import type {
  OcrTranslateProvider,
  ProviderOcrOutputItem,
} from '../plugins/chrome-ocr-translate/server/providers/provider.js';
import { OcrTranslateService } from '../plugins/chrome-ocr-translate/server/service.js';
import { evaluateCrawlCoverageSummary } from '../plugins/post-exporter/server/adapters/adapter.js';
import {
  createFbStreamAccumulator,
  evaluateDateWindowAndEarlyStop,
  type ParsedFbPost,
} from '../plugins/post-exporter/server/adapters/fb-packet-parser.js';
import { createFbProfileCandidateTracker } from '../plugins/post-exporter/server/adapters/fb-profile-candidate-tracker.js';
import { evaluateGenericDateWindow } from '../plugins/post-exporter/server/adapters/shared-helpers.js';
import { runEnrichmentPipeline } from '../plugins/post-exporter/server/enrichment-pipeline.js';
import { filterCandidatesByExplicitUpdateScope } from '../plugins/post-exporter/server/library-write-helpers.js';
import {
  buildPreviewPlanManifest,
  planSinglePageSubSheetWrite,
  serializeSubSheetSnapshotForPlan,
  type StrictSubSheetSnapshot,
} from '../plugins/post-exporter/server/library-write-planner.js';
import {
  parseAndValidateRealStagedPlan,
  verifyStagedPreviewPlanConsistency,
} from '../plugins/post-exporter/server/library-write-preview.js';
import { SinglePageUpdateOptionsSchema } from '../plugins/post-exporter/server/library-write-schema.js';
import { PostExporterStore } from '../plugins/post-exporter/server/store.js';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  parseDateEndMs,
  parseDateStartMs,
  resolveCrawlLimitPlan,
} from '../plugins/post-exporter/server/types.js';
import {
  partitionFacebookProfileCandidates,
  reconcileFacebookTargetOwner,
  resolveTrustedBoundFacebookOwnerId,
} from '../plugins/post-exporter/shared/fb-page-attribution.js';
import {
  buildContinueHistoryUpdateOptions,
  summarizePageProgressBreakdown,
} from '../plugins/post-exporter/shared/library-quick-import-shared.js';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // Ignore already-closed DB
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

function makeSyntheticPost(overrides: Partial<UnifiedPostRecord> = {}): UnifiedPostRecord {
  const id = overrides.postId ?? '100001';
  return {
    platform: 'facebook',
    postId: id,
    postUrl:
      overrides.postUrl ??
      `https://www.facebook.com/permalink.php?story_fbid=${id}&id=560000000001`,
    publishedAtIso: overrides.publishedAtIso ?? '2026-10-15T04:00:00.000Z',
    publishedAtEpochMs:
      overrides.publishedAtEpochMs !== undefined
        ? overrides.publishedAtEpochMs
        : Date.parse('2026-10-15T04:00:00.000Z'),
    imageUrls: overrides.imageUrls ?? ['https://example.invalid/img1.jpg'],
    hostedImageUrl: overrides.hostedImageUrl ?? '',
    likesCount: overrides.likesCount ?? 15,
    commentsCount: overrides.commentsCount ?? 2,
    sharesCount: overrides.sharesCount ?? 1,
    viewsCount: overrides.viewsCount ?? 100,
    contentText: overrides.contentText ?? 'Synthetic original text',
    contentTextTranslated: overrides.contentTextTranslated ?? '',
    ocrText: overrides.ocrText ?? '',
    ocrTextTranslated: overrides.ocrTextTranslated ?? '',
    audioText: overrides.audioText ?? '',
    audioTextTranslated: overrides.audioTextTranslated ?? '',
    postType: overrides.postType ?? '图文',
    originType: overrides.originType ?? '原创',
    editedStatus: overrides.editedStatus ?? '未编辑',
    authorId: overrides.authorId ?? '560000000001',
    authorName: overrides.authorName ?? 'Synthetic Page 56',
    sourceType: overrides.sourceType ?? 'profile',
    sourceUrl: overrides.sourceUrl ?? 'https://www.facebook.com/SyntheticPage56',
    rawPacketSource: overrides.rawPacketSource ?? 'fb_graphql',
    capturedAtMs: overrides.capturedAtMs ?? Date.parse('2026-12-22T08:00:00.000Z'),
    ...(overrides.attributionAuthorIds
      ? { attributionAuthorIds: overrides.attributionAuthorIds }
      : {}),
    ...(overrides.attributionUrls ? { attributionUrls: overrides.attributionUrls } : {}),
  };
}

function openTestPluginSqlite(dbPath: string): PluginSqliteDatabase {
  const db = new DatabaseSync(dbPath);
  openDbs.push(db);
  const toParams = (params: readonly unknown[]): SQLInputValue[] =>
    params.map((p) => (p === undefined ? null : (p as SQLInputValue)));
  return {
    exec: (sql: string) => {
      db.exec(sql);
    },
    prepare: (sql: string) => {
      const stmt = db.prepare(sql);
      return {
        run: (...args: unknown[]) => {
          const res = stmt.run(...toParams(args));
          return {
            changes: Number(res.changes ?? 0),
            lastInsertRowid: Number(res.lastInsertRowid ?? 0),
          };
        },
        get: (...args: unknown[]) =>
          stmt.get(...toParams(args)) as Record<string, unknown> | undefined,
        all: (...args: unknown[]) => stmt.all(...toParams(args)) as Record<string, unknown>[],
      };
    },
    transaction: <T>(fn: () => T) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => {
      db.close();
    },
  } as unknown as PluginSqliteDatabase;
}

function createEnrichMockHost(opts: {
  readonly readyServices: Record<string, string[]>;
  readonly onCapability: (capabilityId: string, payload: unknown) => Promise<unknown>;
}) {
  const capabilityCalls: Array<{ capabilityId: string; payload: unknown }> = [];
  const serviceQueries: string[] = [];
  const ac = new AbortController();
  const host = {
    signal: ac.signal,
    log: () => {},
    services: {
      getReadyProfileIds: async (serviceId: string) => {
        serviceQueries.push(serviceId);
        return opts.readyServices[serviceId] ?? [];
      },
    },
    capabilities: {
      list: () => [
        { id: 'chrome-ocr-translate:ocr-image' },
        { id: 'chrome-ocr-translate:translate-text' },
        { id: 'ai-studio-workbench:translate-batch' },
      ],
      invoke: async (capabilityId: string, payload: unknown) => {
        capabilityCalls.push({ capabilityId, payload });
        return await opts.onCapability(capabilityId, payload);
      },
    },
  } as unknown as PluginHostSdk;
  return { host, capabilityCalls, serviceQueries, abortController: ac };
}

describe('Phase 2 Module A: strict AI-only OCR/translation isolation & FB attribution', () => {
  it('A.2/A.3: blocks Google Translate completely when Lens or AI is missing, untrusted translatedText arrives, or AI fails; positive control writes AI OCR translation', async () => {
    // 1. No Lens available -> 0 provider calls, 0 google-translate queries
    const noLens = createEnrichMockHost({
      readyServices: { 'google-lens': [], 'google-translate': ['p_gt'], 'ai-studio': ['p_ai'] },
      onCapability: async () => ({ status: 'OK', items: [] }),
    });
    const post1 = makeSyntheticPost({
      postId: '101',
      contentText: '',
      ocrTextTranslated: '保留已有译文',
    });
    const noLensRes = await runEnrichmentPipeline({
      host: noLens.host,
      posts: [post1],
      options: {
        rehostImages: false,
        translateText: false,
        ocrImages: true,
        translateOcr: true,
        transcribeAudio: false,
        targetLang: 'zh-CN',
        textTranslationEngine: 'ai-studio',
        disallowGoogleFallback: true,
      },
      signal: noLens.abortController.signal,
    });
    expect(noLens.serviceQueries).not.toContain('google-translate');
    expect(noLens.capabilityCalls).toHaveLength(0);
    expect(noLensRes.posts[0]?.ocrTextTranslated).toBe('保留已有译文');
    expect(noLensRes.warnings.some((w) => w.includes('Google Lens'))).toBe(true);

    // 2. Lens ready + translateOcr=true + untrusted translatedText returned by OCR -> discarded; AI Studio translates via context='ocr'
    const positiveCalls: Array<{ capabilityId: string; payload: unknown }> = [];
    const lensAndAi = createEnrichMockHost({
      readyServices: {
        'google-lens': ['p_lens'],
        'google-translate': ['p_gt'],
        'ai-studio': ['p_ai'],
      },
      onCapability: async (capabilityId, payload) => {
        positiveCalls.push({ capabilityId, payload });
        if (capabilityId === 'chrome-ocr-translate:ocr-image') {
          const req = payload as Record<string, unknown>;
          expect(req.provider).toBe('google-lens');
          expect(req.strictLensOnly).toBe(true);
          expect(req.fallbackToTranslateOnFailure).toBe(false);
          expect(req.skipTranslation).toBe(true);
          return {
            status: 'OK',
            results: [
              {
                status: 'OK',
                ocrText: 'Burmese poster text',
                translatedText: 'UNTRUSTED_GOOGLE_TRANSLATE_LEAK',
              },
            ],
          };
        }
        if (capabilityId === 'ai-studio-workbench:translate-batch') {
          const req = payload as Record<string, unknown>;
          expect(req.context).toBe('ocr');
          return {
            status: 'OK',
            modelId: 'gemini-3.8-flash',
            results: [{ status: 'OK', translatedText: 'AI 翻译后的图片文案' }],
          };
        }
        throw Error(`Unexpected capability call: ${capabilityId}`);
      },
    });
    const post2 = makeSyntheticPost({ postId: '102', contentText: '' });
    const posRes = await runEnrichmentPipeline({
      host: lensAndAi.host,
      posts: [post2],
      options: {
        rehostImages: false,
        translateText: false,
        ocrImages: true,
        translateOcr: true,
        transcribeAudio: false,
        targetLang: 'zh-CN',
        textTranslationEngine: 'ai-studio',
        disallowGoogleFallback: true,
      },
      signal: lensAndAi.abortController.signal,
    });
    expect(lensAndAi.serviceQueries).not.toContain('google-translate');
    expect(positiveCalls.map((c) => c.capabilityId)).toEqual([
      'chrome-ocr-translate:ocr-image',
      'ai-studio-workbench:translate-batch',
    ]);
    expect(posRes.posts[0]?.ocrText).toBe('Burmese poster text');
    expect(posRes.posts[0]?.ocrTextTranslated).toBe('AI 翻译后的图片文案');

    // 3. AI unavailable/fails during OCR translation -> keeps OCR original text, never writes untrusted leak or calls Google Translate
    const aiFail = createEnrichMockHost({
      readyServices: { 'google-lens': ['p_lens'], 'google-translate': ['p_gt'], 'ai-studio': [] },
      onCapability: async (capabilityId) => {
        if (capabilityId === 'chrome-ocr-translate:ocr-image') {
          return {
            status: 'OK',
            results: [
              {
                status: 'OK',
                ocrText: 'Original poster text',
                translatedText: 'UNTRUSTED_LEAK',
              },
            ],
          };
        }
        throw Error(`Must not call ${capabilityId}`);
      },
    });
    const post3 = makeSyntheticPost({
      postId: '103',
      contentText: '',
      ocrTextTranslated: '已有旧图译',
    });
    const aiFailRes = await runEnrichmentPipeline({
      host: aiFail.host,
      posts: [post3],
      options: {
        rehostImages: false,
        translateText: false,
        ocrImages: true,
        translateOcr: true,
        transcribeAudio: false,
        targetLang: 'zh-CN',
        textTranslationEngine: 'ai-studio',
        disallowGoogleFallback: true,
      },
      signal: aiFail.abortController.signal,
    });
    expect(aiFail.serviceQueries).not.toContain('google-translate');
    expect(aiFail.capabilityCalls.map((c) => c.capabilityId)).toEqual([
      'chrome-ocr-translate:ocr-image',
    ]);
    expect(aiFailRes.posts[0]?.ocrText).toBe('Original poster text');
    expect(aiFailRes.posts[0]?.ocrTextTranslated).toBe('已有旧图译');
  });

  it('A.2/A.3: OcrTranslateService isolates skipTranslation cache and blocks all Google Translate fallbacks', async () => {
    const dir = makeTempDir('wb-ocr-iso-');
    const sqlite = openTestPluginSqlite(path.join(dir, 'ocr.sqlite'));
    const cacheStore = new OcrCacheStore({
      storage: {
        openSqlite: () => sqlite,
      } as unknown as PluginHostSdk['storage'],
    });
    let gtOcrCalls = 0;
    let gtTextCalls = 0;
    let lensCalls = 0;

    const fakeLensProvider: OcrTranslateProvider = {
      id: 'google-lens',
      name: 'Google Lens',
      supportsTextTranslate: false,
      buildInitialOcrUrl: () => 'https://lens.google.com/',
      buildInitialTextUrl: () => 'https://lens.google.com/',
      ocrImages: async (input) => {
        lensCalls += 1;
        return input.items.map<ProviderOcrOutputItem>((it) => ({
          source: it.source,
          status: 'OK',
          ocrText: 'Synthetic Lens OCR',
          translatedText: 'LEAKED_TRANSLATION',
          detectedLang: 'my',
        }));
      },
      translateTexts: async () => [],
    };
    const fakeGtProvider: OcrTranslateProvider = {
      id: 'google-translate',
      name: 'Google Translate',
      supportsTextTranslate: true,
      buildInitialOcrUrl: () => 'https://translate.google.com/',
      buildInitialTextUrl: () => 'https://translate.google.com/',
      ocrImages: async () => {
        gtOcrCalls += 1;
        return [];
      },
      translateTexts: async () => {
        gtTextCalls += 1;
        return [];
      },
    };

    const ac = new AbortController();
    const fakeHost = {
      dataDir: dir,
      signal: ac.signal,
      log: () => {},
      events: { emit: () => {} },
      profiles: {
        list: async () => [
          {
            id: 'p1',
            name: 'P1',
            online: true,
            supportsAgentBrowser: true,
            readyForTasks: true,
          },
        ],
      },
      services: {
        getReadyProfileIds: async (sid: string) => (sid === 'google-lens' ? ['p1'] : ['p1']),
        reportStatus: () => {},
      },
      workboard: {
        getBrowserConcurrency: () => 2,
        tryReserve: async (ids: string[]) => ({ reservedIds: [...ids] }),
        releaseReservation: () => {},
        sortTargetsOnlineFirst: (ids: string[]) => [...ids],
      },
      browser: {
        listTabs: async () => [],
        withSession: async (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => {
          return await fn({
            tabId: 11,
            reusedExistingTab: false,
            page: { url: () => 'https://lens.google.com/' },
            guard: () => {},
          });
        },
      },
    } as unknown as PluginHostSdk;

    const fakePng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const service = new OcrTranslateService({
      host: fakeHost,
      cacheStore,
      providers: {
        'google-lens': fakeLensProvider,
        'google-translate': fakeGtProvider,
      },
      fetchImpl: async () =>
        new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png' } }),
    });

    // Seed a poisoned google-translate cache entry for targetLang='zh-CN'
    const crypto = await import('node:crypto');
    const hash = crypto.createHash('sha256').update(fakePng).digest('hex');
    cacheStore.put({
      kind: 'ocr',
      provider: 'google-translate',
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      contentHash: hash,
      sourcePreview: 'https://example.invalid/a.png',
      ocrText: 'Old GT OCR',
      translatedText: 'Old GT ZH',
      detectedLang: 'my',
    });

    const res1 = await service.ocrImages({
      images: ['https://example.invalid/a.png'],
      provider: 'google-lens',
      targetLang: 'zh-CN',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(res1.status).toBe('OK');
    expect(lensCalls).toBe(1);
    expect(gtOcrCalls).toBe(0);
    expect(gtTextCalls).toBe(0);
    expect(res1.results[0]?.ocrText).toBe('Synthetic Lens OCR');
    expect(res1.results[0]?.translatedText).toBe('');

    // Second call hits the isolated __ocr_only__ cache and still returns empty translatedText
    const res2 = await service.ocrImages({
      images: ['https://example.invalid/a.png'],
      provider: 'google-lens',
      targetLang: 'zh-CN',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(res2.results[0]?.cached).toBe(true);
    expect(res2.results[0]?.translatedText).toBe('');
    expect(lensCalls).toBe(1);
    expect(gtOcrCalls).toBe(0);
    expect(gtTextCalls).toBe(0);
    await service.dispose();
    sqlite.close();
  });

  it('A.4: resolves vanity NPE owner (separating delegate_page.id), filters 13 external Reels, detects entity/binding conflict, and preserves resolvedTargetOwnerId across stagedPlan', () => {
    // 1. Vanity NPE page: rec.id (primary) + delegate_page.id must NOT collapse to null!
    const acc = createFbStreamAccumulator('https://www.facebook.com/SyntheticVanity56', 'profile');
    acc.ingestSsrScriptText(
      JSON.stringify({
        user: {
          id: '6155000000056',
          vanity: 'SyntheticVanity56',
          delegate_page: { id: '2999000000056' },
        },
      }),
    );
    expect(acc.getResolvedTargetOwnerId()).toBe('6155000000056');
    expect(acc.getTargetOwnerResolutionStatus()).toBe('resolved');

    // 2. 17 target posts + 13 external Reels -> exactly 17 accepted, 13 conflicts
    const targetPosts = Array.from({ length: 17 }, (_, i) =>
      makeSyntheticPost({
        postId: `5600${i + 1}`,
        authorId: '6155000000056',
        postUrl: `https://www.facebook.com/permalink.php?story_fbid=5600${i + 1}&id=6155000000056`,
      }),
    );
    const externalReels = Array.from({ length: 13 }, (_, i) =>
      makeSyntheticPost({
        postId: `9900${i + 1}`,
        postType: '视频',
        authorId: `77770000${i + 1}`,
        postUrl: `https://www.facebook.com/reel/9900${i + 1}/`,
      }),
    );
    const part = partitionFacebookProfileCandidates(
      [...targetPosts, ...externalReels],
      'https://www.facebook.com/SyntheticVanity56',
      acc.getResolvedTargetOwnerId(),
    );
    expect(part.accepted).toHaveLength(17);
    expect(part.attributionConflicts).toHaveLength(13);

    // 3. Trusted binding reconciliation detects conflict vs entity without guessing from incoming posts
    const trusted = resolveTrustedBoundFacebookOwnerId([
      { authorId: '6155000000056' },
      { authorId: '6155000000056' },
    ]);
    expect(trusted?.ownerId).toBe('6155000000056');
    const conflictRec = reconcileFacebookTargetOwner({
      targetPageUrl: 'https://www.facebook.com/SyntheticVanity56',
      resolvedTargetOwnerId: '6155999999999',
      trustedBoundOwnerId: trusted?.ownerId ?? null,
    });
    expect(conflictRec.status).toBe('conflict');

    const unresolvedRec = reconcileFacebookTargetOwner({
      targetPageUrl: 'https://www.facebook.com/SyntheticVanity56',
      resolvedTargetOwnerId: null,
      trustedBoundOwnerId: null,
    });
    expect(unresolvedRec.status).toBe('unresolved');
    expect(unresolvedRec.ownerId).toBeNull();

    // 4. Staged preview plan preserves resolvedTargetOwnerId and invalidates stale confirmation when attribution changes
    const cols = [
      { colIndex: 0, key: 'postId' as const, header: '贴文ID' },
      { colIndex: 1, key: 'postUrl' as const, header: '贴文链接' },
      { colIndex: 2, key: 'authorId' as const, header: '作者ID' },
    ];
    const emptySnapshot: StrictSubSheetSnapshot = {
      spreadsheetId: 'sheet_syn_56',
      sheetGid: 0,
      sheetTitle: '贴文库',
      rowCount: 100,
      columnCount: 17,
      dataStartRow: 2,
      lastPopulatedRow: 1,
      headers: cols.map((c) => c.header),
      headerSignature: 'hdr_sig_v1',
      columnsByKey: new Map(cols.map((c) => [c.key, c])),
      ambiguousColumnKeys: new Set(),
      orderedColumns: cols,
      extraMirrorCols: { topicCategory: -1, reviewNotes: -1 },
      maxColIndex: 2,
      rowsByNumber: new Map(),
      uniqueRowByExactId: new Map(),
      exactIdCounts: new Map(),
      rowsByNormUrl: new Map(),
      uniqueExactPostCount: 0,
    };
    const candidates = [targetPosts[0]!, externalReels[0]!];
    const originalPlan = planSinglePageSubSheetWrite({
      snapshot: emptySnapshot,
      incomingPosts: candidates,
      duplicatePolicy: 'skip',
      accountScope: 'acc_test',
      pageId: 'pg_56',
      subBindingSignature: 'sig_56',
      targetPageUrl: 'https://www.facebook.com/SyntheticVanity56',
      resolvedTargetOwnerId: '6155000000056',
    });
    expect(originalPlan.plannedAppends).toHaveLength(1);
    expect(originalPlan.conflicts).toHaveLength(1);

    const stagedJson = JSON.stringify({
      kind: 'real_write_plan',
      planVersion: 1,
      previewHeaderSignature: 'hdr_sig_v1',
      previewSnapshotFingerprint: 'a'.repeat(64),
      candidatePosts: candidates,
      resolvedTargetOwnerId: '6155000000056',
      alreadyEnriched: true,
      previewSubSheetState: serializeSubSheetSnapshotForPlan({
        snapshot: emptySnapshot,
        duplicatePolicy: 'skip',
        candidatePosts: candidates,
        platform: 'facebook',
      }),
    });
    const parsedStaged = parseAndValidateRealStagedPlan(stagedJson);
    expect(parsedStaged.resolvedTargetOwnerId).toBe('6155000000056');

    const manifest = buildPreviewPlanManifest(originalPlan);
    const options = SinglePageUpdateOptionsSchema.parse({ duplicatePolicy: 'skip' });
    const fakePage = {
      id: 'pg_56',
      pageName: 'Synthetic 56',
      platform: 'facebook' as const,
      pageUrl: 'https://www.facebook.com/SyntheticVanity56',
      subBindingSignature: 'sig_56',
    } as Parameters<typeof verifyStagedPreviewPlanConsistency>[0]['page'];
    const fakeBatch = {
      pageName: 'Synthetic 56',
      preview: {
        newAppendCount: originalPlan.plannedAppends.length,
        updateCellCount: originalPlan.plannedUpdates.length,
        conflictCount: originalPlan.conflicts.length,
        planManifest: manifest,
      },
    } as Parameters<typeof verifyStagedPreviewPlanConsistency>[0]['previewBatch'];

    const okCheck = verifyStagedPreviewPlanConsistency({
      previewBatch: fakeBatch,
      stagedPlan: parsedStaged,
      page: fakePage,
      options,
      accountScope: 'acc_test',
    });
    expect(okCheck.ok).toBe(true);

    // If owner attribution shifts (e.g. different resolvedTargetOwnerId), stale confirmation MUST be invalidated
    const driftedCheck = verifyStagedPreviewPlanConsistency({
      previewBatch: fakeBatch,
      stagedPlan: { ...parsedStaged, resolvedTargetOwnerId: '9999999999999' },
      page: fakePage,
      options,
      accountScope: 'acc_test',
    });
    expect(driftedCheck.ok).toBe(false);
  });
});

describe('Phase 2 Module B: Shanghai date window, checkpoint resume (500+ posts), and separated progress', () => {
  it('B.1/B.2: preserves date_range across reload, respects Asia/Shanghai inclusive ms boundaries, ignores single pinned old post, rejects missing dates', () => {
    const plan1 = resolveCrawlLimitPlan({
      dateFrom: '2026-06-25',
      dateTo: '2026-12-22',
      maxCount: 500,
      timeZone: DEFAULT_BUSINESS_TIMEZONE,
    });
    expect(plan1.limitMode).toBe('date_range');
    expect(plan1.dateFrom).toBe('2026-06-25');
    expect(plan1.dateTo).toBe('2026-12-22');
    expect(plan1.dateFromMs).toBe(Date.parse('2026-06-25T00:00:00.000+08:00'));
    expect(plan1.dateToMs).toBe(Date.parse('2026-12-22T23:59:59.999+08:00'));

    // Round-trip re-parse across next day MUST NOT lose dates or slide window!
    const serialized = JSON.parse(JSON.stringify(plan1)) as typeof plan1;
    const plan2 = resolveCrawlLimitPlan({
      limitMode: serialized.limitMode,
      recentDays: serialized.recentDays ?? undefined,
      maxCount: serialized.maxCount,
      dateFrom: serialized.dateFrom,
      dateTo: serialized.dateTo,
      timeZone: serialized.timeZone,
      nowMs: Date.parse('2026-12-25T10:00:00.000+08:00'),
    });
    expect(plan2.limitMode).toBe('date_range');
    expect(plan2.dateFrom).toBe('2026-06-25');
    expect(plan2.dateTo).toBe('2026-12-22');
    expect(plan2.dateFromMs).toBe(plan1.dateFromMs);
    expect(plan2.dateToMs).toBe(plan1.dateToMs);

    // Exact millisecond boundaries & missing date & single pinned old post
    const startMs = parseDateStartMs('2026-06-25', 'Asia/Shanghai')!;
    const endMs = parseDateEndMs('2026-12-22', 'Asia/Shanghai')!;
    const batch: ParsedFbPost[] = [
      {
        ...makeSyntheticPost({
          postId: 'pinned_old',
          publishedAtEpochMs: startMs - 86_400_000 * 30,
        }),
        isPinned: true,
        aliasIds: [],
      },
      {
        ...makeSyntheticPost({ postId: 'after_end_1ms', publishedAtEpochMs: endMs + 1 }),
        isPinned: false,
        aliasIds: [],
      },
      {
        ...makeSyntheticPost({ postId: 'at_end_exact', publishedAtEpochMs: endMs }),
        isPinned: false,
        aliasIds: [],
      },
      {
        ...makeSyntheticPost({
          postId: 'missing_date',
          publishedAtEpochMs: null,
          publishedAtIso: '',
        }),
        isPinned: false,
        aliasIds: [],
      },
      {
        ...makeSyntheticPost({ postId: 'at_start_exact', publishedAtEpochMs: startMs }),
        isPinned: false,
        aliasIds: [],
      },
      {
        ...makeSyntheticPost({ postId: 'before_start_1ms', publishedAtEpochMs: startMs - 1 }),
        isPinned: false,
        aliasIds: [],
      },
    ];
    const evalRes = evaluateDateWindowAndEarlyStop(batch, startMs, endMs);
    expect(evalRes.accepted.map((p) => p.postId)).toEqual(['at_end_exact', 'at_start_exact']);
    expect(evalRes.shouldStopEarly).toBe(false);
    expect(evalRes.state.consecutiveOlderNonPinned).toBe(1);

    // Generic date window also rejects missing date without resetting consecutive older counter
    const genRes = evaluateGenericDateWindow(
      [
        { publishedAtEpochMs: startMs - 10, isPinned: false },
        { publishedAtEpochMs: startMs - 20, isPinned: false },
        { publishedAtEpochMs: null, isPinned: false },
        { publishedAtEpochMs: startMs - 30, isPinned: false },
        { publishedAtEpochMs: startMs - 40, isPinned: false },
        { publishedAtEpochMs: startMs - 50, isPinned: false },
      ],
      startMs,
      endMs,
    );
    expect(genRes.accepted).toHaveLength(0);
    expect(genRes.shouldStopEarly).toBe(true);

    // Write-pre explicit filter enforces date bounds & minLikes identically
    const filtered = filterCandidatesByExplicitUpdateScope(
      [
        makeSyntheticPost({ postId: 'ok1', publishedAtEpochMs: startMs, likesCount: 5 }),
        makeSyntheticPost({ postId: 'low_likes', publishedAtEpochMs: startMs, likesCount: 1 }),
        makeSyntheticPost({ postId: 'too_old', publishedAtEpochMs: startMs - 1, likesCount: 99 }),
        makeSyntheticPost({
          postId: 'no_ts',
          publishedAtEpochMs: null,
          publishedAtIso: '',
          likesCount: 99,
        }),
      ],
      { dateFrom: '2026-06-25', dateTo: '2026-12-22', timeZone: 'Asia/Shanghai', minLikes: 2 },
    );
    expect(filtered.map((p) => p.postId)).toEqual(['ok1']);
  });

  it('B.3/B.4: resumes 520-post history across disk SQLite restart with 0 missed/0 duplicates and separates progress/actions', () => {
    const dir = makeTempDir('wb-resume-520-');
    const startMs = parseDateStartMs('2026-06-25', 'Asia/Shanghai')!;
    const endMs = parseDateEndMs('2026-12-22', 'Asia/Shanghai')!;

    // Synthesize 520 target posts ordered newest -> oldest across 2026-06-25..2026-12-22
    const stepMs = Math.floor((endMs - startMs) / 525);
    const fullUniverse: UnifiedPostRecord[] = Array.from({ length: 520 }, (_, i) => {
      const ts = endMs - i * stepMs;
      return makeSyntheticPost({
        postId: `hist_${String(i + 1).padStart(4, '0')}`,
        publishedAtEpochMs: ts,
        publishedAtIso: new Date(ts).toISOString(),
        likesCount: 10 + (i % 50),
      });
    });

    // Round 1: truncated at maxCount=200 -> persists checkpoint to disk SQLite
    const dbPath = path.join(dir, 'post-exporter.sqlite');
    const sqlite1 = openTestPluginSqlite(dbPath);
    const store1 = new PostExporterStore(sqlite1);
    const round1Posts = fullUniverse.slice(0, 200);
    const cov1 = evaluateCrawlCoverageSummary({
      stopReason: 'max_count_cap',
      posts: round1Posts,
      requestedDateFromMs: startMs,
      requestedDateToMs: endMs,
      timeZone: 'Asia/Shanghai',
    });
    expect(cov1.coverageStatus).toBe('truncated');
    expect(cov1.pendingDateGapFromIso).toBe('2026-06-25');
    expect(cov1.continueRangeHint?.dateFrom).toBe('2026-06-25');
    expect(cov1.continueRangeHint?.dateTo).toBeTruthy();

    store1.saveItemCheckpoint({
      itemId: 'cp_pg_54',
      jobId: 'job_hist_54',
      platform: 'facebook',
      targetUrl: 'https://www.facebook.com/SyntheticPage54',
      round: 40,
      status: 'recoverable',
      resolvedTargetOwnerId: '560000000001',
      posts: round1Posts,
      attributionConflicts: [],
      lastError: null,
      pageId: 'pg_54',
      directoryId: 'dir_test',
      accountScope: 'acc_test',
      stopReason: cov1.stopReason,
      earliestPublishedAtIso: cov1.earliestFoundPublishedAtIso,
      requestedDateFromIso: cov1.requestedDateFromIso,
      pendingGapFromIso: cov1.pendingDateGapFromIso,
      pendingGapToIso: cov1.pendingDateGapToIso,
    });
    sqlite1.close();

    // Simulate process restart: open fresh disk SQLite store and continue via explicit range with bounded overlap
    const sqlite2 = openTestPluginSqlite(dbPath);
    const store2 = new PostExporterStore(sqlite2);
    const loaded = store2.getItemCheckpoint('cp_pg_54');
    expect(loaded).not.toBeNull();
    expect(loaded?.posts).toHaveLength(200);
    expect(loaded?.pendingGapFromIso).toBe('2026-06-25');
    expect(loaded?.pendingGapToIso).toBeTruthy();

    const continueOpts = buildContinueHistoryUpdateOptions({
      dateFrom: loaded!.pendingGapFromIso!,
      dateTo: loaded!.pendingGapToIso!,
      maxCount: 200,
      translateWithAiOnly: true,
    });
    expect(continueOpts.recentDays).toBeNull();
    expect(continueOpts.dateFrom).toBe('2026-06-25');
    expect(continueOpts.enrich.disallowGoogleFallback).toBe(true);

    // Deduplicate across Rounds 1, 2, 3 (with overlapping boundary day) by exact postId
    const dedupedById = new Map<string, UnifiedPostRecord>();
    for (const p of loaded!.posts) dedupedById.set(p.postId, p);

    // Round 2: overlap 10 posts + next 200 posts -> still truncated
    const r2Window = filterCandidatesByExplicitUpdateScope(
      fullUniverse.slice(190, 400),
      continueOpts,
    );
    for (const p of r2Window) dedupedById.set(p.postId, p);
    const cov2 = evaluateCrawlCoverageSummary({
      stopReason: 'max_count_cap',
      posts: r2Window,
      requestedDateFromMs: startMs,
      requestedDateToMs: endMs,
      timeZone: 'Asia/Shanghai',
    });
    expect(cov2.coverageStatus).toBe('truncated');

    // Round 3: remaining posts through date_boundary -> complete!
    const r3Opts = buildContinueHistoryUpdateOptions({
      dateFrom: cov2.pendingDateGapFromIso!,
      dateTo: cov2.pendingDateGapToIso!,
      maxCount: 200,
    });
    const r3Window = filterCandidatesByExplicitUpdateScope(fullUniverse.slice(390), r3Opts);
    for (const p of r3Window) dedupedById.set(p.postId, p);
    const cov3 = evaluateCrawlCoverageSummary({
      stopReason: 'date_boundary',
      posts: r3Window,
      requestedDateFromMs: startMs,
      requestedDateToMs: endMs,
      timeZone: 'Asia/Shanghai',
    });
    expect(cov3.coverageStatus).toBe('complete');
    expect(dedupedById.size).toBe(520);
    sqlite2.close();

    // Progress breakdown strictly separates 本次新增 / 今日查新 / 历史覆盖 / 待补增强
    const breakdownTruncated = summarizePageProgressBreakdown({
      newlyAddedCount: 200,
      checkedTodayForScope: true,
      coverageStatus: 'truncated',
      stopReason: 'max_count_cap',
      earliestFoundPublishedAtIso: cov1.earliestFoundPublishedAtIso,
      requestedDateFromIso: '2026-06-25',
      pendingDateGapFromIso: cov1.pendingDateGapFromIso,
      pendingDateGapToIso: cov1.pendingDateGapToIso,
      missingTextTranslationCount: 12,
      missingOcrCount: 4,
      missingAudioCount: 2,
    });
    expect(breakdownTruncated.actions.canViewNewlyAdded).toBe(true);
    expect(breakdownTruncated.actions.canContinueHistory).toBe(true);
    expect(breakdownTruncated.actions.canBackfillMissingTranslation).toBe(true);
    expect(breakdownTruncated.historyCoverage.status).toBe('truncated');

    // Tracker cross-round Reel upgrade + date window check
    const tracker = createFbProfileCandidateTracker({
      dateFromMs: startMs,
      dateToMs: endMs,
      maxCount: 5,
      onlyReels: false,
    });
    const r1 = tracker.absorbSnapshot([
      {
        recordKey: 'reel:1',
        post: {
          ...makeSyntheticPost({ postId: 'vid_1', publishedAtEpochMs: endMs }),
          isPinned: false,
          aliasIds: [],
        },
      },
    ]);
    expect(r1.acceptedCount).toBe(1);
    const r2 = tracker.absorbSnapshot([
      {
        recordKey: 'reel:1',
        post: {
          ...makeSyntheticPost({ postId: 'outer_1', publishedAtEpochMs: endMs }),
          isPinned: false,
          aliasIds: [],
        },
      },
    ]);
    expect(r2.acceptedCount).toBe(1);
    expect(
      tracker.snapshotLatest([
        {
          recordKey: 'reel:1',
          post: {
            ...makeSyntheticPost({ postId: 'outer_1', publishedAtEpochMs: endMs }),
            isPinned: false,
            aliasIds: [],
          },
        },
      ])[0]?.postId,
    ).toBe('outer_1');
  });
});
