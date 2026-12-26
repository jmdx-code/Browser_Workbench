import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginHostSdk, PluginSqliteDatabase } from '../src/shared/plugin-sdk.js';
import {
  AiStudioJobRunner,
  type StudioDriverAdapter,
} from '../plugins/ai-studio-workbench/server/job-runner.js';
import {
  StudioCooldownRegistry,
  isAllowedFreeChatStudioModel,
  resolveCleanRecoveryUrlForStuckModelPage,
  selectSafeFreeChatModelId,
} from '../plugins/ai-studio-workbench/server/model-and-cooldown-guard.js';
import { AiStudioStore } from '../plugins/ai-studio-workbench/server/store.js';
import {
  reassembleTranslatedSegments,
  segmentTextSafely,
} from '../plugins/ai-studio-workbench/server/text-segmenter.js';
import { buildTranslateBatchPrompt } from '../plugins/ai-studio-workbench/server/translate-batch.js';
import { OcrCacheStore } from '../plugins/chrome-ocr-translate/server/cache-store.js';
import type {
  OcrTranslateProvider,
  ProviderOcrOutputItem,
} from '../plugins/chrome-ocr-translate/server/providers/provider.js';
import { OcrTranslateService } from '../plugins/chrome-ocr-translate/server/service.js';
import { SlotLeaseTracker } from '../plugins/chrome-ocr-translate/server/slot-lease-tracker.js';
import { translateBatchWithRouter } from '../plugins/post-exporter/server/translation-router.js';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // Ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

const FAKE_PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Phase 2 Module C.1 & C.2: OCR slot lease isolation and NO_TEXT vs circuit breaker', () => {
  it('C.1: holder-scoped lease release ignores late callbacks from old generations and recovers cleanly from debugger detach / cancel', async () => {
    let now = 1_000_000;
    const tracker = new SlotLeaseTracker(() => now);
    const releasedEvents: string[] = [];

    const c1 = new AbortController();
    const l1 = tracker.acquire({
      profileId: 'p1',
      mode: 'legacy',
      taskLabel: 'ocr-batch https://secret.example/token=123',
      controller: c1,
      onRelease: (r) => releasedEvents.push(`g1:${r}`),
    });
    expect(l1.generation).toBe(1);
    expect(l1.taskLabel).not.toContain('https://');
    expect(tracker.diagnoseProfileBusy('p1').kind).toBe('occupied_local');

    // Debugger detach marks terminating/detached, then releases generation 1
    tracker.markTerminating('p1', l1.holderId, l1.generation, 'detached');
    expect(tracker.diagnoseProfileBusy('p1').kind).toBe('terminating');
    expect(tracker.release('p1', l1.holderId, l1.generation, 'debugger_detached')).toBe(true);
    expect(tracker.diagnoseProfileBusy('p1').kind).toBe('available');

    // Generation 2 takes over on p1; a late release callback from generation 1 MUST NOT release generation 2!
    now += 500;
    const c2 = new AbortController();
    const l2 = tracker.acquire({
      profileId: 'p1',
      mode: 'legacy',
      taskLabel: 'ocr-batch-2',
      controller: c2,
      onRelease: (r) => releasedEvents.push(`g2:${r}`),
    });
    expect(l2.generation).toBe(2);
    expect(tracker.release('p1', l1.holderId, l1.generation, 'late_callback')).toBe(false);
    expect(tracker.isProfileRunning('p1')).toBe(true);
    expect(tracker.diagnoseProfileBusy('p1').activeLeases[0]?.generation).toBe(2);

    // Sibling profile p2 is completely unaffected when p1 aborts
    const c3 = new AbortController();
    const l3 = tracker.acquire({
      profileId: 'p2',
      mode: 'legacy',
      taskLabel: 'sibling-service',
      controller: c3,
    });
    tracker.abortProfile('p1', 'USER_STOPPED');
    expect(c2.signal.aborted).toBe(true);
    expect(c3.signal.aborted).toBe(false);
    tracker.release('p1', l2.holderId, l2.generation, 'stopped');
    tracker.release('p2', l3.holderId, l3.generation, 'completed');
    expect(tracker.hasAnyActive()).toBe(false);
    expect(releasedEvents).toEqual(['g1:debugger_detached', 'g2:stopped']);

    // Service-level test: debugger detach releases workboard reservation cleanly so subsequent call succeeds
    const dir = makeTempDir('wb-c1-detach-');
    const sqlite = openTestPluginSqlite(path.join(dir, 'ocr.sqlite'));
    const cacheStore = new OcrCacheStore({
      storage: { openSqlite: () => sqlite } as unknown as PluginHostSdk['storage'],
    });
    const reserved = new Set<string>();
    let callNum = 0;
    const lensProvider: OcrTranslateProvider = {
      id: 'google-lens',
      name: 'Google Lens',
      supportsTextTranslate: false,
      buildInitialOcrUrl: () => 'https://lens.google.com/',
      buildInitialTextUrl: () => 'https://lens.google.com/',
      ocrImages: async (input) => {
        callNum += 1;
        if (callNum === 1) {
          throw Error('KERNEL_DEBUGGER_DETACHED: Target closed');
        }
        return input.items.map<ProviderOcrOutputItem>((it) => ({
          source: it.source,
          status: 'OK',
          outcomeKind: 'TEXT_FOUND',
          ocrText: 'Recovered OCR text',
          translatedText: '',
          detectedLang: 'en',
        }));
      },
      translateTexts: async () => [],
    };

    const ac = new AbortController();
    const host = {
      dataDir: dir,
      signal: ac.signal,
      log: () => {},
      events: { emit: () => {} },
      profiles: {
        list: async () => [
          { id: 'p1', name: 'P1', online: true, supportsAgentBrowser: true, readyForTasks: true },
        ],
      },
      services: {
        getReadyProfileIds: async () => ['p1'],
        reportStatus: () => {},
      },
      workboard: {
        getBrowserConcurrency: () => 1,
        tryReserve: async (ids: string[]) => {
          const out: string[] = [];
          for (const id of ids) {
            if (!reserved.has(id)) {
              reserved.add(id);
              out.push(id);
            }
          }
          return { reservedIds: out };
        },
        releaseReservation: (ids: string[]) => {
          for (const id of ids) reserved.delete(id);
        },
        sortTargetsOnlineFirst: (ids: string[]) => [...ids],
      },
      browser: {
        listTabs: async () => [],
        withSession: async (_opts: unknown, fn: (s: unknown) => Promise<unknown>) =>
          fn({
            tabId: 7,
            reusedExistingTab: false,
            page: { url: () => 'https://lens.google.com/' },
            guard: () => {},
          }),
      },
    } as unknown as PluginHostSdk;

    const service = new OcrTranslateService({
      host,
      cacheStore,
      providers: {
        'google-lens': lensProvider,
        'google-translate': {
          ...lensProvider,
          id: 'google-translate',
          supportsTextTranslate: true,
        },
      },
      fetchImpl: async () =>
        new Response(FAKE_PNG_1X1, { status: 200, headers: { 'content-type': 'image/png' } }),
    });

    const r1 = await service.ocrImages({
      images: ['https://example.invalid/detach1.png'],
      provider: 'google-lens',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(r1.status).toBe('FAILED');
    expect(reserved.size).toBe(0);
    expect(service.isProfileRunning('p1')).toBe(false);

    // Second call on same profile immediately succeeds because generation 1 released cleanly
    const r2 = await service.ocrImages({
      images: ['https://example.invalid/detach2.png'],
      provider: 'google-lens',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(r2.status).toBe('OK');
    expect(r2.results[0]?.ocrText).toBe('Recovered OCR text');
    expect(reserved.size).toBe(0);

    // External reservation is diagnosed as occupied_external without stealing
    reserved.add('p1');
    const rBusy = await service.ocrImages({
      images: ['https://example.invalid/busy.png'],
      provider: 'google-lens',
      profileId: 'p1',
      bypassCache: true,
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(rBusy.status).toBe('FAILED');
    expect(rBusy.error).toContain('occupied_external');
    expect(reserved.has('p1')).toBe(true);
    await service.dispose();
  });

  it('C.2: 5 consecutive NO_TEXT images + 1 TEXT_FOUND image run in ONE batch without tripping circuit breaker; real faults & verification still trip/abort', async () => {
    const dir = makeTempDir('wb-c2-notext-');
    const sqlite = openTestPluginSqlite(path.join(dir, 'ocr.sqlite'));
    const cacheStore = new OcrCacheStore({
      storage: { openSqlite: () => sqlite } as unknown as PluginHostSdk['storage'],
    });
    let gtFallbackCalls = 0;
    const seenSources: string[] = [];

    const lensProvider: OcrTranslateProvider = {
      id: 'google-lens',
      name: 'Google Lens',
      supportsTextTranslate: false,
      buildInitialOcrUrl: () => 'https://lens.google.com/',
      buildInitialTextUrl: () => 'https://lens.google.com/',
      ocrImages: async (input) => {
        return input.items.map<ProviderOcrOutputItem>((it) => {
          seenSources.push(it.source);
          if (it.source.includes('verify')) {
            return {
              source: it.source,
              status: 'VERIFICATION_REQUIRED',
              outcomeKind: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: 'CAPTCHA',
            };
          }
          if (it.source.includes('fault')) {
            return {
              source: it.source,
              status: 'FAILED',
              outcomeKind: 'PARSE_FAILED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: 'PARSE_FAILED',
            };
          }
          if (it.source.includes('has_text')) {
            return {
              source: it.source,
              status: 'OK',
              outcomeKind: 'TEXT_FOUND',
              ocrText: 'Image 6 Banner Text',
              translatedText: '',
              detectedLang: 'en',
            };
          }
          return {
            source: it.source,
            status: 'OK',
            outcomeKind: 'NO_TEXT',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
          };
        });
      },
      translateTexts: async () => [],
    };
    const gtProvider: OcrTranslateProvider = {
      ...lensProvider,
      id: 'google-translate',
      supportsTextTranslate: true,
      ocrImages: async () => {
        gtFallbackCalls += 1;
        return [];
      },
    };

    const ac = new AbortController();
    const host = {
      dataDir: dir,
      signal: ac.signal,
      log: () => {},
      events: { emit: () => {} },
      profiles: {
        list: async () => [
          { id: 'p1', name: 'P1', online: true, supportsAgentBrowser: true, readyForTasks: true },
          { id: 'p2', name: 'P2', online: true, supportsAgentBrowser: true, readyForTasks: true },
        ],
      },
      services: {
        getReadyProfileIds: async (sid: string) => (sid === 'google-lens' ? ['p1', 'p2'] : []),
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
        withSession: async (_opts: unknown, fn: (s: unknown) => Promise<unknown>) =>
          fn({
            tabId: 9,
            reusedExistingTab: false,
            page: { url: () => 'https://lens.google.com/' },
            guard: () => {},
          }),
      },
    } as unknown as PluginHostSdk;

    let imgCounter = 0;
    const service = new OcrTranslateService({
      host,
      cacheStore,
      providers: { 'google-lens': lensProvider, 'google-translate': gtProvider },
      fetchImpl: async () => {
        imgCounter += 1;
        // Distinct bytes per URL so cache hash is unique
        const buf = Buffer.concat([FAKE_PNG_1X1, Buffer.from(`img_${imgCounter}`)]);
        return new Response(buf, { status: 200, headers: { 'content-type': 'image/png' } });
      },
    });

    // 1. 5 consecutive NO_TEXT + 1 TEXT_FOUND in ONE normal batch -> all 6 complete, #6 matches original image!
    const sixImages = [
      'https://example.invalid/notext_1.png',
      'https://example.invalid/notext_2.png',
      'https://example.invalid/notext_3.png',
      'https://example.invalid/notext_4.png',
      'https://example.invalid/notext_5.png',
      'https://example.invalid/has_text_6.png',
    ];
    const resSix = await service.ocrImages({
      images: sixImages,
      provider: 'google-lens',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(resSix.status).toBe('OK');
    expect(resSix.results).toHaveLength(6);
    for (let i = 0; i < 5; i += 1) {
      expect(resSix.results[i]?.status).toBe('OK');
      expect(resSix.results[i]?.outcomeKind).toBe('NO_TEXT');
      expect(resSix.results[i]?.ocrText).toBe('');
    }
    expect(resSix.results[5]?.source).toBe('https://example.invalid/has_text_6.png');
    expect(resSix.results[5]?.outcomeKind).toBe('TEXT_FOUND');
    expect(resSix.results[5]?.ocrText).toBe('Image 6 Banner Text');
    expect(gtFallbackCalls).toBe(0);

    // 2. Real faults still trip circuit breaker on single carrier (p1)
    seenSources.length = 0;
    const faultRes = await service.ocrImages({
      images: [
        'https://example.invalid/fault_1.png',
        'https://example.invalid/fault_2.png',
        'https://example.invalid/fault_3.png',
      ],
      provider: 'google-lens',
      profileId: 'p1',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(faultRes.status).toBe('FAILED');
    // 2 consecutive faults tripped breaker, so fault_3 was not sent to Lens
    expect(seenSources).toHaveLength(2);

    // 3. VERIFICATION_REQUIRED immediately aborts without running remaining images
    seenSources.length = 0;
    const verifyRes = await service.ocrImages({
      images: [
        'https://example.invalid/verify_1.png',
        'https://example.invalid/has_text_after_verify.png',
      ],
      provider: 'google-lens',
      profileId: 'p1',
      strictLensOnly: true,
      fallbackToTranslateOnFailure: false,
      skipTranslation: true,
    });
    expect(verifyRes.status).toBe('VERIFICATION_REQUIRED');
    expect(seenSources).toEqual(['https://example.invalid/verify_1.png']);
    await service.dispose();
  });
});

describe('Phase 2 Module C.3 & C.4: Audio <=5800 safe segmentation, free chat model guard & scoped cooldown', () => {
  it('C.3: segments 5799/5800/5801/12119 chars + no-newline URL/Emoji/Myanmar text safely without bisecting graphemes or URLs', () => {
    const p5799 = segmentTextSafely({ text: 'a'.repeat(5_799), field: 'audio' });
    expect(p5799.segments).toHaveLength(1);

    const p5800 = segmentTextSafely({ text: 'b'.repeat(5_800), field: 'audio' });
    expect(p5800.segments).toHaveLength(1);

    const p5801 = segmentTextSafely({ text: 'c'.repeat(5_801), field: 'audio' });
    expect(p5801.segments).toHaveLength(2);
    expect(p5801.segments.every((s) => s.text.length <= 5_800)).toBe(true);

    const p12119 = segmentTextSafely({ text: 'd'.repeat(12_119), field: 'audio' });
    expect(p12119.segments.length).toBeGreaterThanOrEqual(3);
    expect(p12119.segments.every((s) => s.text.length <= 5_800)).toBe(true);

    // No-newline ultra-long text with URL, Emoji ZWJ, and Myanmar combining graphemes right across the 5800 boundary
    const testUrl = 'https://example.invalid/video/1234567890?ref=myanmar_clip';
    const emojiZwj = '👨‍👩‍👧‍👦';
    const myanmarCluster = 'မြန်မာဘာသာစကား';
    const noNewline = 'x'.repeat(5_775) + testUrl + emojiZwj + myanmarCluster.repeat(100);
    const planComplex = segmentTextSafely({ text: noNewline, field: 'audio' });
    expect(planComplex.segments.length).toBeGreaterThanOrEqual(2);
    // URL must appear intact inside ONE segment (never bisected!)
    expect(planComplex.segments.some((s) => s.text.includes(testUrl))).toBe(true);
    // Emoji ZWJ must appear intact inside ONE segment (never split surrogate/ZWJ!)
    expect(planComplex.segments.some((s) => s.text.includes(emojiZwj))).toBe(true);
    // Rejoined text equals original verbatim
    const rejoined = planComplex.segments.map((s) => s.text + s.joinerAfter).join('');
    expect(rejoined).toBe(noNewline);

    // Partial segment failure MUST NOT commit partial translation
    const partial = reassembleTranslatedSegments(
      planComplex.segments,
      new Map([[0, '第一段译文']]),
    );
    expect(partial.complete).toBe(false);
    expect(partial.joinedText).toBe('');
    expect(partial.missingSegmentIndices).toContain(1);

    // Unified prompt supports post / audio / ocr
    expect(buildTranslateBatchPrompt([{ idx: 0, text: 'hi' }], 'zh-CN', 'audio')).toContain('音频');
    expect(buildTranslateBatchPrompt([{ idx: 0, text: 'hi' }], 'zh-CN', 'ocr')).toContain('OCR');
    expect(buildTranslateBatchPrompt([{ idx: 0, text: 'hi' }], 'zh-CN', 'post')).toContain(
      '贴文正文',
    );
  });

  it('C.3 & C.4: AiStudioJobRunner enforces <=5800 audio budget, retries ONLY missing segment, blocks paid/non-chat models, respects scoped cooldown without rotating accounts, and aborts mid-flight manual edits', async () => {
    // 1. Model guard rejects paid & non-chat models (including gemini-decision-1)
    expect(isAllowedFreeChatStudioModel({ id: 'gemini-decision-1', paid: false })).toBe(false);
    expect(isAllowedFreeChatStudioModel({ id: 'gemini-2.5-pro', paid: true })).toBe(false);
    expect(isAllowedFreeChatStudioModel({ id: 'gemini-2.5-flash-image', paid: false })).toBe(false);
    expect(isAllowedFreeChatStudioModel({ id: 'gemini-3.8-flash', paid: false })).toBe(true);

    const rejectedModel = selectSafeFreeChatModelId({
      requestedModelId: 'gemini-decision-1',
      configuredDefaultModelId: 'gemini-3.8-flash',
    });
    expect(rejectedModel.ok).toBe(false);

    // Stuck ?model=... page recovery URL
    expect(
      resolveCleanRecoveryUrlForStuckModelPage(
        'https://aistudio.google.com/prompts/new_chat?model=gemini-decision-1',
      ),
    ).toBe('https://aistudio.google.com/prompts/new_chat');

    // 2. Scoped cooldown registry: respects limit, routes to authorized alternate if set, resumes on expiry
    let clock = 10_000;
    const cd = new StudioCooldownRegistry(() => clock);
    cd.recordCooldown({
      profileId: 'p1',
      modelId: 'gemini-3.8-flash',
      durationMs: 30_000,
      reason: '429 Too Many Requests',
    });
    const waitDecision = cd.evaluateBeforeDispatch({
      profileId: 'p1',
      modelId: 'gemini-3.8-flash',
    });
    expect(waitDecision.action).toBe('wait_cooldown');
    expect(waitDecision.waitMs).toBe(30_000);

    const altDecision = cd.evaluateBeforeDispatch({
      profileId: 'p1',
      modelId: 'gemini-3.8-flash',
      authorizedAlternateServiceId: 'notebooklm',
    });
    expect(altDecision.action).toBe('use_alternate_service');
    expect(altDecision.alternateServiceId).toBe('notebooklm');

    clock += 31_000;
    expect(cd.evaluateBeforeDispatch({ profileId: 'p1', modelId: 'gemini-3.8-flash' }).action).toBe(
      'proceed',
    );

    // 3. Full AiStudioJobRunner integration: 12,119-char audio segmented <=5800 per prompt, out-of-order response, missing segment retried ONCE, rate-limit does NOT rotate to p2!
    const dir = makeTempDir('wb-c34-runner-');
    const sqlite = openTestPluginSqlite(path.join(dir, 'ais.sqlite'));
    const store = new AiStudioStore(sqlite);
    store.updateSettings({ studioModelId: 'gemini-3.8-flash' });
    store.saveCachedModels([
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
      { id: 'gemini-decision-1', label: 'Decision', paid: false },
    ]);

    const seenPromptCharLengths: number[] = [];
    const seenRequestedIndicesPerCall: number[][] = [];
    const usedProfilesOnRateLimit: string[] = [];
    let simulateMissingOnce = true;
    let simulateRateLimit = false;

    const driver: StudioDriverAdapter = {
      discoverModels: async () => ({ currentModelId: 'gemini-3.8-flash', models: [] }),
      runPrompt: async (_session, input) => {
        const jsonMarker = '待翻译数组：\n';
        const markerIdx = input.prompt.indexOf(jsonMarker);
        const arrText = markerIdx >= 0 ? input.prompt.slice(markerIdx + jsonMarker.length) : '[]';
        const items = JSON.parse(arrText) as Array<{ idx: number; text: string }>;
        const totalInputChars = items.reduce((sum, it) => sum + it.text.length, 0);
        seenPromptCharLengths.push(totalInputChars);
        seenRequestedIndicesPerCall.push(items.map((it) => it.idx));

        if (simulateRateLimit) {
          throw Error('HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded');
        }
        // Return out-of-order, and drop one segment on first multi-segment call to verify partial retry
        let toReturn = [...items].reverse();
        if (simulateMissingOnce && toReturn.length > 0 && toReturn.some((it) => it.idx === 1)) {
          simulateMissingOnce = false;
          toReturn = toReturn.filter((it) => it.idx !== 1);
        }
        const resp = toReturn.map((it) => ({
          idx: it.idx,
          translated: `中文段落_${it.idx}_长度${it.text.length}`,
        }));
        return { ok: true, text: JSON.stringify(resp), error: '', elapsedMs: 10 };
      },
    };

    const ac = new AbortController();
    const runnerHost = {
      dataDir: dir,
      signal: ac.signal,
      log: () => {},
      events: { emit: () => {} },
      profiles: {
        list: async () => [
          { id: 'p1', name: 'P1', online: true, supportsAgentBrowser: true, readyForTasks: true },
          { id: 'p2', name: 'P2', online: true, supportsAgentBrowser: true, readyForTasks: true },
        ],
      },
      services: {
        getReadyProfileIds: async () => ['p1', 'p2'],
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
        withSession: async (opts: { profileId: string }, fn: (s: unknown) => Promise<unknown>) => {
          if (simulateRateLimit) usedProfilesOnRateLimit.push(opts.profileId);
          return fn({
            tabId: 10,
            reusedExistingTab: true,
            page: { url: () => 'https://aistudio.google.com/prompts/new_chat' },
            guard: () => {},
          });
        },
      },
    } as unknown as PluginHostSdk;

    let runnerClock = 50_000;
    const runner = new AiStudioJobRunner(runnerHost, store, driver, () => runnerClock);

    // Reject non-chat model immediately with 0 browser calls
    const badModelRes = await runner.runDirectTranslateBatch({
      texts: ['hello world'],
      targetLang: 'zh-CN',
      context: 'audio',
      profileIds: ['p1'],
      studioModelId: 'gemini-decision-1',
    });
    expect(badModelRes.status).toBe('FAILED');
    expect(badModelRes.error).toContain('MODEL_NOT_ALLOWED');
    expect(seenPromptCharLengths).toHaveLength(0);

    // 12,119-char audio -> segmented <= 5,800 chars each, missing segment 1 retried cleanly, reassembled in exact order
    const longAudio = `${'Sentence one in Burmese audio transcript. '.repeat(288)}${'Z'.repeat(23)}`;
    expect(longAudio.length).toBe(12_119);
    const audioRes = await runner.runDirectTranslateBatch({
      texts: [longAudio],
      targetLang: 'zh-CN',
      context: 'audio',
      profileIds: ['p1'],
    });
    expect(audioRes.status).toBe('OK');
    expect(seenPromptCharLengths.every((len) => len <= 5_800)).toBe(true);
    expect(audioRes.results[0]?.status).toBe('OK');
    expect(audioRes.results[0]?.translatedText).toContain('中文段落_0_');
    expect(audioRes.results[0]?.translatedText).toContain('中文段落_1_');
    expect(audioRes.results[0]?.translatedText).toContain('中文段落_2_');
    // Confirm idx 1 was retried alone (not re-translating already succeeded idx 0/2)
    expect(seenRequestedIndicesPerCall.some((arr) => arr.length === 1 && arr[0] === 1)).toBe(true);

    // Rate-limit on p1 records cooldown and does NOT requeue to p2 to bypass rate limit
    simulateRateLimit = true;
    const rlRes = await runner.runDirectTranslateBatch({
      texts: ['First audio clip'],
      targetLang: 'zh-CN',
      context: 'audio',
      profileIds: ['p1', 'p2'],
    });
    expect(rlRes.status).toBe('QUOTA_EXCEEDED');
    expect(usedProfilesOnRateLimit).toEqual(['p1']);
    expect(runner.getCooldownRegistry().getActiveCooldown('p1', 'gemini-3.8-flash')).not.toBeNull();

    // Advance clock past cooldown -> recovers cleanly
    runnerClock += 65_000;
    simulateRateLimit = false;
    const recoveredRes = await runner.runDirectTranslateBatch({
      texts: ['First audio clip'],
      targetLang: 'zh-CN',
      context: 'audio',
      profileIds: ['p1'],
    });
    expect(recoveredRes.status).toBe('OK');

    // Mid-flight manual edit guard in translation-router stops write for modified item only
    let editedIdx0 = false;
    const routerHost = {
      signal: ac.signal,
      services: { getReadyProfileIds: async () => ['p1'] },
      capabilities: {
        invoke: async () => {
          editedIdx0 = true; // Simulate human editing row 0 while translation was in flight
          return {
            status: 'OK',
            results: [
              { status: 'OK', translatedText: '已翻译0' },
              { status: 'OK', translatedText: '已翻译1' },
            ],
          };
        },
      },
    } as unknown as PluginHostSdk;

    const routerRes = await translateBatchWithRouter({
      host: routerHost,
      texts: ['Source A', 'Source B'],
      targetLang: 'zh-CN',
      engine: 'ai-only',
      disallowGoogleFallback: true,
      context: 'audio',
      availableCaps: new Set(['ai-studio-workbench:translate-batch']),
      shouldProbeCap: true,
      signal: ac.signal,
      verifySourceUnchanged: (idx) => !(idx === 0 && editedIdx0),
    });
    expect(routerRes.translations[0]).toBe('');
    expect(routerRes.translations[1]).toBe('已翻译1');
    expect(routerRes.warnings.some((w) => w.includes('人工修改'))).toBe(true);
    await runner.dispose();
  });
});
