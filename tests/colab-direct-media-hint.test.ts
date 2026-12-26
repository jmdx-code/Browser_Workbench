import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserServiceId,
  PluginHostSdk,
  PluginTabWorkerFacade,
} from '../src/shared/plugin-sdk.js';
import {
  ColabController,
  isColabTransportError,
} from '../plugins/notebooklm-transcriber/server/colab-controller.js';
import { COLAB_MEDIA_DOWNLOAD_WORKER_PY } from '../plugins/notebooklm-transcriber/server/colab-worker-script.js';
import {
  classifyPermanentMediaFailure,
  isValidDirectMediaHintUrl,
  runDynamicColabWorkerJoiner,
  runDynamicNotebookCarrierPool,
  sanitizeDirectMediaHintUrl,
  shouldSkipDirectHintFallback,
} from '../plugins/notebooklm-transcriber/server/direct-stream-helpers.js';
import type { NotebookDriver } from '../plugins/notebooklm-transcriber/server/notebook-driver.js';
import {
  type NotebookSessionOps,
  runTaskBatchWithOps,
} from '../plugins/notebooklm-transcriber/server/session-batch-ops.js';
import type { NotebookLmStore } from '../plugins/notebooklm-transcriber/server/store.js';
import {
  DEFAULT_MAX_AUDIO_DURATION_SEC as NLM_DEFAULT_MAX_AUDIO_SEC,
  DirectTranscribeBatchItemSchema,
  DirectTranscribeCapabilityInputSchema,
  TranscriptTaskItemSchema,
} from '../plugins/notebooklm-transcriber/server/types.js';
import {
  DEFAULT_MAX_AUDIO_DURATION_SEC as EXPORTER_DEFAULT_MAX_AUDIO_SEC,
  ExportEnrichOptionsSchema,
} from '../plugins/post-exporter/server/types.js';

function createMinimalHost(workers?: PluginTabWorkerFacade): {
  readonly host: PluginHostSdk;
  readonly setReadyProfiles: (serviceId: BrowserServiceId, profileIds: string[]) => void;
  readonly onGetReadyCalls: (serviceId: BrowserServiceId, hook: () => void) => void;
} {
  const readyByService = new Map<BrowserServiceId, string[]>();
  const hooksByService = new Map<BrowserServiceId, () => void>();
  const ac = new AbortController();

  const host: PluginHostSdk = {
    pluginId: 'notebooklm-transcriber',
    pluginVersion: '1.0.0',
    dataDir: tmpdir(),
    signal: ac.signal,
    storage: {
      openSqlite: () =>
        ({}) as PluginHostSdk['storage'] extends { openSqlite(): infer R } ? R : never,
    },
    profiles: { list: async () => [] },
    workboard: {} as PluginHostSdk['workboard'],
    browser: {
      withSession: async () => {
        throw new Error('NOT_USED');
      },
    },
    googleSheets: {} as PluginHostSdk['googleSheets'],
    imageHost: {} as PluginHostSdk['imageHost'],
    capabilities: { register: () => {}, invoke: async () => null, list: () => [] },
    http: { registerRoute: () => {} },
    events: { emit: () => {} },
    execution: { setParticipant: () => {} },
    log: () => {},
    ...(workers ? { workers } : {}),
    services: {
      registerDriver: () => {},
      unregisterDriver: () => {},
      getSnapshot: async () => ({ browsers: [], updatedAtMs: Date.now() }),
      getReadyProfileIds: async (serviceId) => {
        hooksByService.get(serviceId)?.();
        return [...(readyByService.get(serviceId) ?? [])];
      },
      reportStatus: () => {},
      toggle: async (input) => ({
        profileId: input.profileId,
        serviceId: input.serviceId,
        enabled: input.enabled,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
      recheck: async (input) => ({
        profileId: input.profileId,
        serviceId: input.serviceId,
        enabled: true,
        status: 'idle',
        updatedAtMs: Date.now(),
      }),
    },
  };

  return {
    host,
    setReadyProfiles: (serviceId, profileIds) => {
      readyByService.set(serviceId, [...profileIds]);
    },
    onGetReadyCalls: (serviceId, hook) => {
      hooksByService.set(serviceId, hook);
    },
  };
}

describe('direct-stream-helpers & types', () => {
  it('validates allowlisted FB CDN hint URLs and rejects SSRF / private / insecure URLs', () => {
    expect(sanitizeDirectMediaHintUrl('https://video.xx.fbcdn.net/v/stream.mp4?efg=1')).toBe(
      'https://video.xx.fbcdn.net/v/stream.mp4?efg=1',
    );
    expect(isValidDirectMediaHintUrl('https://scontent.facebook.com/v/a.mp4')).toBe(true);
    expect(isValidDirectMediaHintUrl('https://cdn.fbsbx.com/v/b.mp4')).toBe(true);

    expect(sanitizeDirectMediaHintUrl('http://video.xx.fbcdn.net/v/insecure.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://localhost/media.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://127.0.0.1/media.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://10.0.0.5/media.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://169.254.169.254/latest/meta-data')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://192.168.1.2/media.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://172.16.0.10/media.mp4')).toBeUndefined();
    expect(sanitizeDirectMediaHintUrl('https://fbcdn.net.attacker.com/x.mp4')).toBeUndefined();
    expect(
      sanitizeDirectMediaHintUrl(`https://video.fbcdn.net/${'x'.repeat(2040)}.mp4`),
    ).toBeUndefined();
  });

  it('classifies permanent failures accurately and leaves transient/gate errors non-permanent', () => {
    expect(classifyPermanentMediaFailure('HTTP Error 404: Video unavailable')).toBe('dead_link');
    expect(classifyPermanentMediaFailure('This video has been removed or is private')).toBe(
      'dead_link',
    );
    expect(classifyPermanentMediaFailure('NO_AUDIO_TRACK: 媒体文件不包含音轨')).toBe(
      'no_audio_track',
    );

    expect(classifyPermanentMediaFailure('HTTP Error 429: Too Many Requests')).toBeNull();
    expect(classifyPermanentMediaFailure('ETIMEDOUT connection reset by peer')).toBeNull();
    expect(classifyPermanentMediaFailure('VERIFICATION_REQUIRED: checkpoint')).toBeNull();

    expect(shouldSkipDirectHintFallback('VERIFICATION_REQUIRED: checkpoint')).toBe(true);
    expect(shouldSkipDirectHintFallback('ABORTED')).toBe(true);
    expect(shouldSkipDirectHintFallback('NO_AUDIO_TRACK: no audio stream')).toBe(false);
    expect(shouldSkipDirectHintFallback('HTTP Error 403: URL signature expired')).toBe(false);
  });

  it('enforces DEFAULT_MAX_AUDIO_DURATION_SEC = 900 across schemas', () => {
    expect(NLM_DEFAULT_MAX_AUDIO_SEC).toBe(900);
    expect(EXPORTER_DEFAULT_MAX_AUDIO_SEC).toBe(900);

    const parsedTask = TranscriptTaskItemSchema.parse({
      id: 'item-1',
      postUrl: 'https://www.facebook.com/p/videos/123/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/hint.mp4',
    });
    expect(parsedTask.mediaHintUrl).toBe('https://video.xx.fbcdn.net/v/hint.mp4');

    const parsedBatch = DirectTranscribeBatchItemSchema.parse({
      postUrl: 'https://www.facebook.com/p/videos/123/',
      mediaUrl: 'https://www.facebook.com/p/videos/123/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/hint.mp4',
    });
    expect(parsedBatch.mediaHintUrl).toBe('https://video.xx.fbcdn.net/v/hint.mp4');

    const parsedCap = DirectTranscribeCapabilityInputSchema.parse({
      items: [parsedBatch],
      maxAudioDurationSec: NLM_DEFAULT_MAX_AUDIO_SEC,
    });
    expect(parsedCap.maxAudioDurationSec).toBe(900);
    expect(
      ExportEnrichOptionsSchema.parse({ maxAudioDurationSec: EXPORTER_DEFAULT_MAX_AUDIO_SEC })
        .maxAudioDurationSec,
    ).toBe(900);
    expect(ExportEnrichOptionsSchema.safeParse({ maxAudioDurationSec: 10 }).success).toBe(false);
    expect(
      DirectTranscribeCapabilityInputSchema.safeParse({
        items: [parsedBatch],
        maxAudioDurationSec: 10,
      }).success,
    ).toBe(false);
  });
});

describe('ColabController mediaHintUrl -> mediaUrl fallback & session-batch-ops forwarding', () => {
  it('forwards mediaHintUrl first on prepareDownloadViaNode & uploadMediaViaNode and falls back to mediaUrl on non-abort failure', async () => {
    const submittedPayloads: Array<{ action: string; payload: Record<string, unknown> }> = [];
    let pollCounter = 0;
    let shouldFailFirstHint = true;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => ({
        profileId: opts.profileId,
        tabId: 77,
        windowId: 1,
        url: opts.url ?? 'https://colab.research.google.com/',
        title: 'Colab',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T = unknown>(method: string) => {
          if (method === 'bootstrap') {
            return { ok: true, email: 'colab@example.com', totalColdStartMs: 1 } as T;
          }
          if (method === 'health') {
            return {
              ok: true,
              supportedActions: [
                'prepare_download',
                'upload_prepared',
                'fetch_and_upload',
                'extract_video_frames',
              ],
              script_version: '2.0.2',
            } as T;
          }
          return {} as T;
        },
      }),
      call: async <T = unknown>(opts: { method: string; params?: unknown }): Promise<T> => {
        const p = (opts.params ?? {}) as Record<string, unknown>;
        if (opts.method === 'submitJob') {
          const action = String(p['action'] ?? '');
          const payload = (p['payload'] ?? {}) as Record<string, unknown>;
          submittedPayloads.push({ action, payload });
          pollCounter += 1;
          return { ok: true, jobId: `job-${pollCounter}` } as T;
        }
        if (opts.method === 'pollJob') {
          const last = submittedPayloads[submittedPayloads.length - 1];
          if (shouldFailFirstHint && last?.payload['mediaHintUrl']) {
            shouldFailFirstHint = false;
            return {
              ok: true,
              status: 'error',
              code: 'COLAB_MEDIA_DOWNLOAD_FAILED',
              error: 'HTTP Error 403: URL signature expired',
            } as T;
          }
          if (last?.action === 'prepare_download') {
            return {
              ok: true,
              status: 'done',
              result: {
                task_id: 'task-ok-1',
                file_name: 'audio.m4a',
                mime_type: 'audio/mp4',
                size: 4096,
              },
            } as T;
          }
          return {
            ok: true,
            status: 'done',
            result: { ok: true, bytes: 2048, mime: 'audio/mp4' },
          } as T;
        }
        return {} as T;
      },
    };

    const { host } = createMinimalHost(workers);
    const controller = new ColabController(host, { rateLimitCooldownMs: 0 });
    await controller.start({ profileId: 'p-colab' });

    const prep = await controller.prepareDownloadViaNode('p-colab', {
      mediaUrl: 'https://www.facebook.com/page/videos/999/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/expired_hint.mp4',
      transcodeMode: 'audio-only',
      maxDurationSec: 900,
    });
    expect(prep.taskId).toBe('task-ok-1');
    expect(submittedPayloads).toHaveLength(2);
    expect(submittedPayloads[0]?.payload['mediaUrl']).toBe(
      'https://video.xx.fbcdn.net/v/expired_hint.mp4',
    );
    expect(submittedPayloads[0]?.payload['mediaHintUrl']).toBe(
      'https://video.xx.fbcdn.net/v/expired_hint.mp4',
    );
    expect(submittedPayloads[0]?.payload['maxDurationSec']).toBe(900);
    // Second fallback attempt must use canonical post URL without stale hint
    expect(submittedPayloads[1]?.payload['mediaUrl']).toBe(
      'https://www.facebook.com/page/videos/999/',
    );
    expect(submittedPayloads[1]?.payload['mediaHintUrl']).toBeUndefined();

    // Direct uploadMediaViaNode succeeds cleanly on first hint attempt
    const uploadRes = await controller.uploadMediaViaNode('p-colab', {
      mediaUrl: 'https://www.facebook.com/page/videos/1000/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/fresh_hint.mp4',
      uploadUrl: 'https://notebooklm.google.com/upload',
      transcodeMode: 'audio-only',
      maxDurationSec: 900,
    });
    expect(uploadRes.ok).toBe(true);
    expect(submittedPayloads[2]?.action).toBe('fetch_and_upload');
    expect(submittedPayloads[2]?.payload['mediaHintUrl']).toBe(
      'https://video.xx.fbcdn.net/v/fresh_hint.mp4',
    );
  });

  it('keeps Colab node ready on DIRECT_HINT_HTTP_404 / 503 / ETIMEDOUT and completes yt-dlp fallback without COLAB_NOT_READY', async () => {
    expect(isColabTransportError('DIRECT_HINT_FAILED: DIRECT_HINT_HTTP_404')).toBe(false);
    expect(isColabTransportError('DIRECT_HINT_HTTP_503')).toBe(false);
    expect(isColabTransportError('DIRECT_HINT_FAILED: <urlopen error ETIMEDOUT>')).toBe(false);
    expect(isColabTransportError('DEAD_LINK: HTTP Error 404')).toBe(false);
    expect(isColabTransportError('NO_AUDIO_TRACK: no audio')).toBe(false);
    expect(isColabTransportError('HTTP_404')).toBe(true);
    expect(isColabTransportError('fetch failed')).toBe(true);

    const hintErrors = [
      'DIRECT_HINT_FAILED: DIRECT_HINT_HTTP_404',
      'DIRECT_HINT_FAILED: DIRECT_HINT_HTTP_503',
    ];
    const submittedPayloads: Array<{ action: string; payload: Record<string, unknown> }> = [];
    let pollCounter = 0;

    const workers: PluginTabWorkerFacade = {
      isSupported: () => true,
      getActiveWorkers: () => [],
      ensure: async (opts) => ({
        profileId: opts.profileId,
        tabId: 88,
        windowId: 1,
        url: opts.url ?? 'https://colab.research.google.com/',
        title: 'Colab',
        workerKey: opts.workerKey,
        workerVersion: '1.0.0',
        reused: false,
        created: true,
        close: async () => true,
        call: async <T = unknown>(method: string) => {
          if (method === 'bootstrap') {
            return { ok: true, email: 'colab@example.com', totalColdStartMs: 1 } as T;
          }
          if (method === 'health') {
            return {
              ok: true,
              supportedActions: ['prepare_download', 'upload_prepared', 'fetch_and_upload'],
              script_version: '2.0.2',
            } as T;
          }
          return {} as T;
        },
      }),
      call: async <T = unknown>(opts: { method: string; params?: unknown }): Promise<T> => {
        const p = (opts.params ?? {}) as Record<string, unknown>;
        if (opts.method === 'submitJob') {
          const action = String(p['action'] ?? '');
          const payload = (p['payload'] ?? {}) as Record<string, unknown>;
          submittedPayloads.push({ action, payload });
          pollCounter += 1;
          return { ok: true, jobId: `job-hint-${pollCounter}` } as T;
        }
        if (opts.method === 'pollJob') {
          const last = submittedPayloads[submittedPayloads.length - 1];
          if (last?.payload['mediaHintUrl'] && hintErrors.length > 0) {
            const errMsg = hintErrors.shift() as string;
            return {
              ok: true,
              status: 'error',
              code: 'DIRECT_HINT_FAILED',
              error: errMsg,
            } as T;
          }
          if (last?.action === 'prepare_download') {
            return {
              ok: true,
              status: 'done',
              result: {
                task_id: 'task-fallback-ok',
                file_name: 'audio.mp3',
                mime_type: 'audio/mpeg',
                size: 2048,
              },
            } as T;
          }
          return {
            ok: true,
            status: 'done',
            result: { ok: true, bytes: 1024, mime: 'audio/mpeg' },
          } as T;
        }
        return {} as T;
      },
    };

    const { host } = createMinimalHost(workers);
    const controller = new ColabController(host, { rateLimitCooldownMs: 0 });
    await controller.start({ profileId: 'p-colab-404' });

    const prep = await controller.prepareDownloadViaNode('p-colab-404', {
      mediaUrl: 'https://www.facebook.com/page/videos/4041/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/dead_404.mp4',
      transcodeMode: 'audio-only',
      maxDurationSec: 900,
    });
    expect(prep.taskId).toBe('task-fallback-ok');
    expect(controller.getNode('p-colab-404')?.status).toBe('ready');

    const up = await controller.uploadMediaViaNode('p-colab-404', {
      mediaUrl: 'https://www.facebook.com/page/videos/5031/',
      mediaHintUrl: 'https://video.xx.fbcdn.net/v/err_503.mp4',
      uploadUrl: 'https://notebooklm.google.com/upload',
      transcodeMode: 'audio-only',
      maxDurationSec: 900,
    });
    expect(up.ok).toBe(true);
    expect(controller.getNode('p-colab-404')?.status).toBe('ready');
    expect(submittedPayloads).toHaveLength(4);
  });

  it('runTaskBatchWithOps forwards mediaHintUrl and DEFAULT_MAX_AUDIO_DURATION_SEC = 900 to uploadMedia', async () => {
    const capturedUploadCalls: Array<{
      mediaUrl: string;
      mediaHintUrl?: string;
      maxAudioDurationSec?: number;
    }> = [];

    const { host } = createMinimalHost();
    const fakeStore = {
      recordTranscriptResult: vi.fn(),
      updateRowStatus: vi.fn(),
    } as unknown as NotebookLmStore;
    const fakeDriver = {} as NotebookDriver;

    const sessionOps: NotebookSessionOps = {
      getSourceSummary: async () => ({ totalSources: 0, sourceIds: [] }),
      pollSources: async () => [{ sourceId: 'src-1', title: 't', ready: true, failed: false }],
      prepareUploadSession: async () => ({
        uploadUrl: 'https://notebooklm.google.com/upload/1',
        sourceId: 'src-1',
        context: {
          atToken: 'at',
          bl: 'bl',
          fsid: '1',
          authUser: '0',
          hl: 'en',
          sourceCount: 0,
        },
      }),
      waitForTranscript: async () => 'Mock transcript output',
      getTranscript: async () => 'Mock transcript output',
      translateBatch: async () => ({ translations: new Map(), errors: new Map() }),
      deleteSource: async () => {},
    };

    const res = await runTaskBatchWithOps({
      host,
      store: fakeStore,
      driver: fakeDriver,
      uploadMedia: async (p) => {
        capturedUploadCalls.push({
          mediaUrl: p.mediaUrl,
          ...(p.mediaHintUrl !== undefined ? { mediaHintUrl: p.mediaHintUrl } : {}),
          ...(p.maxAudioDurationSec !== undefined
            ? { maxAudioDurationSec: p.maxAudioDurationSec }
            : {}),
        });
        return { sourceId: 'src-1', engineUsed: 'colab', backendLabel: 'colab:p1' };
      },
      profileId: 'p1',
      sessionNotebookId: 'nb-1',
      sessionOps,
      items: [
        {
          id: 'row-1',
          postUrl: 'https://www.facebook.com/page/videos/555/',
          videoUrl: 'https://www.facebook.com/page/videos/555/',
          mediaHintUrl: 'https://video.xx.fbcdn.net/v/batch_hint.mp4',
          authorName: '',
          fileName: '',
          notebookId: '',
        },
      ],
      downloadEngine: 'colab',
      transcodeMode: 'audio-only',
      enableTranslation: false,
      targetLang: 'zh-CN',
      autoDeleteSource: false,
      sourcePollTimeoutMs: 5_000,
      maxSourcesPerNotebook: 50,
      maxAudioDurationSec: NLM_DEFAULT_MAX_AUDIO_SEC,
      customPrompt: '',
      writeToSheet: false,
      signal: new AbortController().signal,
    });

    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.status).toBe('completed');
    expect(capturedUploadCalls).toEqual([
      {
        mediaUrl: 'https://www.facebook.com/page/videos/555/',
        mediaHintUrl: 'https://video.xx.fbcdn.net/v/batch_hint.mp4',
        maxAudioDurationSec: 900,
      },
    ]);
  });
});

describe('runDynamicNotebookCarrierPool & runDynamicColabWorkerJoiner hot-join', () => {
  it('hot-joins newly ready NotebookLM & Colab carriers mid-batch', async () => {
    const { host, setReadyProfiles, onGetReadyCalls } = createMinimalHost();
    setReadyProfiles('notebooklm', ['nb-p1']);
    const ac = new AbortController();
    const workQueue = ['job-1', 'job-2', 'job-3'];
    const processedByProfile: Array<{ profileId: string; jobId: string }> = [];
    const joinedNotifications: string[] = [];

    const poolPromise = runDynamicNotebookCarrierPool({
      host,
      signal: ac.signal,
      hasRemainingWork: () => workQueue.length > 0,
      getMaxConcurrency: () => 4,
      initialProfileIds: ['nb-p1'],
      onCarrierJoined: (pid) => {
        joinedNotifications.push(pid);
      },
      runWorker: async (pid) => {
        while (workQueue.length > 0) {
          const item = workQueue.shift();
          if (!item) break;
          processedByProfile.push({ profileId: pid, jobId: item });
          if (pid === 'nb-p1' && item === 'job-1') {
            setReadyProfiles('notebooklm', ['nb-p1', 'nb-p2']);
            // Hold nb-p1 across one 2s poll tick so the pool hot-joins nb-p2 mid-batch
            await new Promise((r) => setTimeout(r, 2_200));
          }
        }
      },
    });

    const poolRes = await poolPromise;
    expect(workQueue).toHaveLength(0);
    expect(poolRes.joinedProfileIds).toContain('nb-p1');
    expect(poolRes.joinedProfileIds).toContain('nb-p2');
    expect(joinedNotifications).toContain('nb-p2');
    expect(processedByProfile.length).toBe(3);

    // Colab dynamic worker joiner ignores initialColabIds and spawns download worker for hot-joined carrier
    const colabQueue = ['dl-1', 'dl-2'];
    let hotColabDownloads = 0;
    let colabPollCount = 0;
    setReadyProfiles('colab', ['colab-init']);
    onGetReadyCalls('colab', () => {
      colabPollCount += 1;
      if (colabPollCount >= 2) {
        setReadyProfiles('colab', ['colab-init', 'colab-hot']);
      }
    });
    const colabAc = new AbortController();
    await runDynamicColabWorkerJoiner({
      host,
      signal: colabAc.signal,
      initialColabIds: ['colab-init'],
      hasRemainingWork: () => colabQueue.length > 0,
      slotsPerCarrier: 1,
      runDownloadWorker: async () => {
        while (colabQueue.length > 0) {
          const item = colabQueue.shift();
          if (!item) break;
          hotColabDownloads += 1;
        }
      },
    });

    expect(colabQueue).toHaveLength(0);
    expect(hotColabDownloads).toBe(2);
  });
});

describe('COLAB_MEDIA_DOWNLOAD_WORKER_PY syntax & direct-hint/trim invariants', () => {
  it('contains SSRF guard, direct hint fast-path, 900s audio trim cap, and compiles cleanly if python is installed', () => {
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('def _is_safe_fb_cdn_hint_url(');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('def _download_direct_media_hint(');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('def _trim_audio_to_max_duration(');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('fbcdn.net');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('16000');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('64k');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('media_hint_url');
    expect(COLAB_MEDIA_DOWNLOAD_WORKER_PY).toContain('max_duration_sec');

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'wb-colab-py-'));
    try {
      const pyPath = path.join(tmpDir, 'colab_worker.py');
      const testPyPath = path.join(tmpDir, 'test_colab_worker.py');
      writeFileSync(pyPath, COLAB_MEDIA_DOWNLOAD_WORKER_PY, 'utf8');
      writeFileSync(
        testPyPath,
        [
          'import importlib.util, os, sys, tempfile, urllib.error',
          'from unittest import mock',
          'spec = importlib.util.spec_from_file_location("colab_worker", sys.argv[1])',
          'mod = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(mod)',
          '# 1. Empty userinfo / @ netloc rejection',
          'assert mod._is_safe_fb_cdn_hint_url("https://video.xx.fbcdn.net/v/ok.mp4") is True',
          'assert mod._is_safe_fb_cdn_hint_url("https://:@video.xx.fbcdn.net/v/bad.mp4") is False',
          'assert mod._is_safe_fb_cdn_hint_url("https://@video.xx.fbcdn.net/v/bad.mp4") is False',
          'assert mod._is_direct_fb_cdn_stream_url("https://:@video.xx.fbcdn.net/v/bad.mp4") is False',
          'assert mod._is_direct_fb_cdn_stream_url("https://@video.xx.fbcdn.net/v/bad.mp4") is False',
          '# 2. Real _download_direct_media_hint failure (401/403/404/410/timeout/empty) falls back cleanly to yt-dlp',
          'with tempfile.TemporaryDirectory() as work_dir:',
          '    empty_resp = mock.MagicMock()',
          '    empty_resp.headers = {"Content-Type": "video/mp4"}',
          '    empty_resp.read = mock.MagicMock(return_value=b"")',
          '    empty_ctx = mock.MagicMock()',
          '    empty_ctx.__enter__ = lambda s: empty_resp',
          '    empty_ctx.__exit__ = lambda s, *a: False',
          '    urlopen_cases = [',
          '        urllib.error.HTTPError("https://video.xx.fbcdn.net/v/1.mp4", 401, "Unauthorized", {}, None),',
          '        urllib.error.HTTPError("https://video.xx.fbcdn.net/v/1.mp4", 403, "Forbidden", {}, None),',
          '        urllib.error.HTTPError("https://video.xx.fbcdn.net/v/1.mp4", 404, "Not Found", {}, None),',
          '        urllib.error.HTTPError("https://video.xx.fbcdn.net/v/1.mp4", 410, "Gone", {}, None),',
          '        TimeoutError("timed out"),',
          '        empty_ctx,',
          '    ]',
          '    for case in urlopen_cases:',
          '        def fake_single_pass(url, opts, **kw):',
          '            out_p = opts["outtmpl"].replace("%(ext)s", "mp3")',
          '            with open(out_p, "wb") as fp:',
          '                fp.write(b"ID3" + b"\\x00" * 128)',
          '            return {"ok": True, "data": {"file": out_p, "duration": 15.0}}',
          '        urlopen_kw = {"side_effect": case} if isinstance(case, BaseException) else {"return_value": case}',
          '        with mock.patch.object(mod.shutil, "which", return_value=None), \\',
          '             mock.patch.object(mod.urllib.request, "urlopen", **urlopen_kw) as m_open, \\',
          '             mock.patch.object(mod, "_start_ytdlp_init_once"), \\',
          '             mock.patch.object(mod.importlib.util, "find_spec", return_value=object()), \\',
          '             mock.patch.object(mod, "_run_ytdlp_single_pass", side_effect=fake_single_pass), \\',
          '             mock.patch.object(mod, "_probe_audio_stream", return_value="audio/mpeg"):',
          '            mod._ytdlp_ready_event.set()',
          '            p, mime, sz = mod.download_media_file(',
          '                "https://www.facebook.com/reel/123",',
          '                "audio-only",',
          '                work_dir,',
          '                max_duration_sec=900,',
          '                media_hint_url="https://video.xx.fbcdn.net/v/123.mp4",',
          '            )',
          '            assert m_open.called',
          '            assert mime == "audio/mpeg" and sz > 0',
          '# 3. _trim_audio_to_max_duration enforces 900s 16kHz mono 64k mp3 truncation when over limit',
          'with tempfile.TemporaryDirectory() as trim_dir:',
          '    src_mp3 = os.path.join(trim_dir, "long.mp3")',
          '    with open(src_mp3, "wb") as fp:',
          '        fp.write(b"ID3" + b"\\x00" * 64)',
          '    captured_cmds = []',
          '    def fake_run(cmd, **kw):',
          '        captured_cmds.append(cmd)',
          '        with open(cmd[-1], "wb") as fp:',
          '            fp.write(b"ID3" + b"\\x00" * 32)',
          '        r = mock.MagicMock()',
          '        r.returncode = 0',
          '        return r',
          '    with mock.patch.object(mod, "_probe_media_duration", return_value=1800.0), \\',
          '         mock.patch.object(mod.shutil, "which", return_value="/usr/bin/ffmpeg"), \\',
          '         mock.patch.object(mod.subprocess, "run", side_effect=fake_run):',
          '        out_trimmed = mod._trim_audio_to_max_duration(src_mp3, trim_dir, 900)',
          '        assert os.path.isfile(out_trimmed)',
          '        assert len(captured_cmds) == 1',
          '        cmd = captured_cmds[0]',
          '        assert "-t" in cmd and cmd[cmd.index("-t") + 1] == "900"',
          '        assert "16000" in cmd and "64k" in cmd and "-vn" in cmd',
          'print("PY_M2_DIRECT_HINT_AND_TRIM_OK")',
        ].join('\n'),
        'utf8',
      );
      const candidates =
        process.platform === 'win32'
          ? [
              ['python', [testPyPath, pyPath]],
              ['py', ['-3', testPyPath, pyPath]],
            ]
          : [
              ['python3', [testPyPath, pyPath]],
              ['python', [testPyPath, pyPath]],
            ];
      for (const [cmd, args] of candidates) {
        try {
          const out = execFileSync(cmd as string, args as string[], {
            encoding: 'utf8',
            stdio: 'pipe',
            timeout: 15_000,
          });
          expect(out).toContain('PY_M2_DIRECT_HINT_AND_TRIM_OK');
          break;
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'ENOENT') continue;
          throw err;
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
