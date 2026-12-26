import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { checkSessionVerificationGate } from '../plugins/chrome-ocr-translate/server/providers/google-translate-provider.js';
import { readPageJsonScripts } from '../plugins/post-exporter/server/adapters/shared-helpers.js';
import { claimDynamicBatch } from '../plugins/ai-studio-workbench/server/job-runner.js';
import { resolveJsRuntimeFlag } from '../plugins/notebooklm-transcriber/server/local-media-engine.js';
import {
  COLAB_MEDIA_DOWNLOAD_WORKER_PY,
  buildColabBootstrapBundle,
} from '../plugins/notebooklm-transcriber/server/colab-scripts.js';
import {
  TranslationReplyTracker,
  buildBatchTranslationPrompt,
  buildRegistrationReceiptHash,
  chunkSheetRecords,
  extractJsonArrayCandidates,
  extractSheetTargetKey,
  locateTranslationReply,
  mergeBatchTranslationPayload,
  sourceNamesMatch,
  stripSourceSuffix,
} from '../plugins/notebooklm-transcriber/server/translation-protocol.js';
import type { PluginBrowserSessionHandle } from '../src/shared/plugin-sdk.js';

function createDomSession(
  url: string,
  html: string,
): {
  session: PluginBrowserSessionHandle;
  contentCalls: { count: number };
} {
  const win = new Window({ url });
  win.document.write(html);
  const contentCalls = { count: 0 };

  const fakePage = {
    url: () => url,
    content: async () => {
      contentCalls.count += 1;
      throw Error('BUG-03 regression: session.page.content() must not be called');
    },
    evaluate: async <R, Arg = unknown>(fn: (arg: Arg) => R, arg?: Arg): Promise<R> => {
      const prevDoc = Reflect.get(globalThis, 'document');
      const prevWin = Reflect.get(globalThis, 'window');
      Reflect.set(globalThis, 'document', win.document);
      Reflect.set(globalThis, 'window', win);
      try {
        return fn(arg as Arg);
      } finally {
        Reflect.set(globalThis, 'document', prevDoc);
        Reflect.set(globalThis, 'window', prevWin);
      }
    },
  };

  const session = {
    page: fakePage,
    guard: () => {},
  } as unknown as PluginBrowserSessionHandle;

  return { session, contentCalls };
}

function decodeColabBundleSource(): string {
  const bundle = buildColabBootstrapBundle('sess-1', 'tok-1');
  const lines = bundle.code.split('\n');
  const b64Parts = lines
    .filter((line) => line.startsWith('_nlm_chunks.append('))
    .map((line) => JSON.parse(line.slice('_nlm_chunks.append('.length, -1)) as string);
  const compressed = Buffer.from(b64Parts.join(''), 'base64');
  return gunzipSync(compressed).toString('utf-8');
}

describe('v0.1.300 plugin & reference architecture fixes', () => {
  it('BUG-03: checkSessionVerificationGate uses lightweight DOM evaluate without page.content()', async () => {
    const clean = createDomSession(
      'https://translate.google.com/?sl=auto&tl=zh-CN&op=images',
      '<html><head><title>Google Translate</title></head><body><div>Translate image</div></body></html>',
    );
    const cleanRes = await checkSessionVerificationGate(clean.session);
    expect(cleanRes.blocked).toBe(false);
    expect(clean.contentCalls.count).toBe(0);

    const gated = createDomSession(
      'https://lens.google.com/v3/upload',
      '<html><head><title>Sorry...</title></head><body><form id="captcha-form" action="/sorry/index"></form><div>Unusual traffic</div></body></html>',
    );
    const gatedRes = await checkSessionVerificationGate(gated.session);
    expect(gatedRes.blocked).toBe(true);
    expect(gated.contentCalls.count).toBe(0);
  });

  it('BUG-09: readPageJsonScripts filters SSR scripts inside page evaluate', async () => {
    const { session } = createDomSession(
      'https://www.facebook.com/reel/123',
      `<html><body>
        <script type="application/json">{"noise":"huge irrelevant blob"}</script>
        <script type="application/json">{"story":{"id":"s1","video_id":"v1","actors":[{"name":"Page"}]}}</script>
        <script type="application/json">{"empty":{}}</script>
      </body></html>`,
    );
    const filtered = await readPageJsonScripts(session, 'script[type="application/json"]', [
      'video_id',
      'creation_story',
    ]);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toContain('"video_id":"v1"');

    const all = await readPageJsonScripts(session, 'script[type="application/json"]');
    expect(all).toHaveLength(3);
  });

  it('BUG-04 & BUG-05: local yt-dlp runtime flag resolves node/deno and Colab bundle uses 2-phase isolated worker', () => {
    const runtimeFlag = resolveJsRuntimeFlag();
    if (runtimeFlag !== null) {
      expect(runtimeFlag).toMatch(/^(node|deno):/);
    }

    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('--js-runtimes');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('ffprobe');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('MAX_MEDIA_BYTES = 200 * 1024 * 1024');

    const fullSource = decodeColabBundleSource();
    expect(fullSource).toContain('if __name__ == "__main__":');
    expect(fullSource).toContain('output.register_callback("nlm_rpc"');
    expect(fullSource).toContain('ThreadPoolExecutor');
    expect(fullSource).toContain('_ensure_ytdlp_bg');
    expect(fullSource).not.toContain('pip install -q gradio');
    expect(fullSource).toContain('prepare_download');
    expect(fullSource).toContain('upload_prepared');
    expect(fullSource).toContain('discard_prepared');

    const bundle = buildColabBootstrapBundle('sess-1', 'tok-1');
    const pythonCmd = ['python', 'python3'].find((bin) => {
      try {
        execFileSync(bin, ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });
    if (pythonCmd) {
      for (const pySrc of [bundle.code, fullSource]) {
        const out = execFileSync(
          pythonCmd,
          [
            '-c',
            'import sys, ast; ast.parse(sys.stdin.buffer.read().decode("utf-8")); print("PY_AST_OK")',
          ],
          { input: pySrc, encoding: 'utf-8', env: { ...process.env, PYTHONUTF8: '1' } },
        );
        expect(out.trim()).toBe('PY_AST_OK');
      }
    }
  });

  it('BUG-06 & N1-N5: NotebookLM translation protocol handles suffixes, markdown escapes, markers, stability, and duplicates', () => {
    expect(stripSourceSuffix('sermon_01.mp4?dl=1')).toBe('sermon_01');
    expect(sourceNamesMatch('clip_a.mp4', 'CLIP_A')).toBe(true);

    const prompt = buildBatchTranslationPrompt({
      marker: 'mk_99',
      targetLang: '简体中文',
      items: [{ rowId: 'r1', sourceId: 's1', sourceName: 'clip_a.mp4' }],
    });
    expect(prompt).toContain('[NLM:mk_99]');
    expect(prompt).toContain('clip_a.mp4');

    const escapedReply = '```json\n[{"source\\_name":"clip_a","zh":"第一段译文"}]\n```';
    const candidates = extractJsonArrayCandidates(escapedReply);
    expect(candidates).toHaveLength(1);

    const merged = mergeBatchTranslationPayload(candidates[0]?.value ?? [], [
      { rowId: 'r1', sourceId: 's1', sourceName: 'clip_a.mp4' },
      { rowId: 'r2', sourceId: 's2', sourceName: 'clip_b.mp4' },
    ]);
    expect(merged.translated).toHaveLength(1);
    expect(merged.translated[0]?.item.rowId).toBe('r1');
    expect(merged.translated[0]?.translation).toBe('第一段译文');
    expect(merged.missing.map((m) => m.rowId)).toEqual(['r2']);

    // Duplicate same-name ambiguity must fail safely instead of cross-contaminating
    const dupMerged = mergeBatchTranslationPayload(
      [{ source_name: 'same_name', zh: '译文' }],
      [
        { rowId: 'r1', sourceId: 's1', sourceName: 'same_name.mp4' },
        { rowId: 'r2', sourceId: 's2', sourceName: 'same_name.mp3' },
      ],
    );
    expect(dupMerged.translated).toHaveLength(0);
    expect(dupMerged.missing).toHaveLength(2);

    const located = locateTranslationReply(
      [
        { role: 'user', text: 'older prompt' },
        { role: 'assistant', text: 'older reply', complete: true },
        { role: 'user', text: 'please translate [NLM:mk_99]' },
        { role: 'assistant', text: escapedReply, complete: true },
      ],
      'mk_99',
    );
    expect(located.accepted).toBe(true);
    expect(located.ambiguous).toBe(false);

    const tracker = new TranslationReplyTracker();
    expect(tracker.inspect(escapedReply, true, false, 1000).state).toBe('generating');
    expect(tracker.inspect(escapedReply, false, false, 2000).state).toBe('checking');
    expect(tracker.inspect(escapedReply, false, false, 5000).state).toBe('checking');
    expect(tracker.inspect(escapedReply, false, true, 5000).state).toBe('done');

    const trackerUncertain = new TranslationReplyTracker();
    trackerUncertain.inspect('partial text', false, false, 1000);
    expect(trackerUncertain.inspect('partial text', false, false, 23_000).state).toBe('uncertain');
  });

  it('N4: Sheets canonical target key, receipt hash stability, and 200-row chunking', () => {
    expect(
      extractSheetTargetKey(
        'https://docs.google.com/spreadsheets/d/abc123/edit?usp=sharing#gid=77',
      ),
    ).toBe('abc123:77');
    const hashA = buildRegistrationReceiptHash({
      databaseUrl: 'https://docs.google.com/spreadsheets/d/abc123/edit?gid=0#gid=0',
      spreadsheetId: 'abc123',
      sheetTitle: '工作表1',
      row: { displayId: 'v1', transcript: 'hello', translation: '你好' },
    });
    const hashB = buildRegistrationReceiptHash({
      databaseUrl: 'https://docs.google.com/spreadsheets/d/abc123/edit?usp=sharing&gid=0',
      spreadsheetId: 'abc123',
      sheetTitle: '工作表1',
      row: { displayId: 'v1', transcript: 'hello', translation: '你好' },
    });
    expect(hashA).toBe(hashB);

    const chunks = chunkSheetRecords(
      Array.from({ length: 450 }, (_, i) => ({ id: i, text: 'x'.repeat(100) })),
      200,
      1_500_000,
    );
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);
  });

  it('A1: AI Studio claimDynamicBatch respects live maxCount/maxChars and requeues boundary overflow', () => {
    const queue = [
      { id: 1, len: 40 },
      { id: 2, len: 50 },
      { id: 3, len: 30 },
    ];
    const pool = {
      claimNext: () => queue.shift(),
      requeue: (item: { id: number; len: number }, front = false) => {
        if (front) queue.unshift(item);
        else queue.push(item);
      },
    };
    const first = claimDynamicBatch(pool, 5, 70, (x) => x.len);
    expect(first.map((x) => x.id)).toEqual([1]);
    expect(queue.map((x) => x.id)).toEqual([2, 3]);
  });

  it('BUG-10: notebooklm-transcriber App calls all React hooks before early if (!state) return', () => {
    const appPath = path.resolve(process.cwd(), 'plugins/notebooklm-transcriber/ui/app.tsx');
    const source = fs.readFileSync(appPath, 'utf8');
    const appIdx = source.indexOf('export const App');
    expect(appIdx).toBeGreaterThan(-1);
    const guardIdx = source.indexOf('if (!state)', appIdx);
    expect(guardIdx).toBeGreaterThan(appIdx);
    const afterEarlyReturn = source.slice(guardIdx);
    expect(afterEarlyReturn).not.toMatch(/\buse(State|Effect|Memo|Callback|Ref)\s*[<(]/);
  });
});
