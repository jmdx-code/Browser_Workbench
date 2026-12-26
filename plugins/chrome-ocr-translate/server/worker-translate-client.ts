import type { PluginErrorCode } from '../../../src/shared/plugin-sdk.js';
import type { FetchedImage } from './image-fetcher.js';
import {
  detectVerificationGate,
  parseBatchexecuteMkEwbcsIndexed,
  parseBatchexecuteWqWdpb,
} from './providers/google-translate-provider.js';
import type { ProviderOcrOutputItem, ProviderTextOutputItem } from './providers/provider.js';
import type { PluginHostSdk } from './types.js';

export const TRANSLATE_WORKER_KEY = 'chrome-ocr-translate--translate';
export const TRANSLATE_SERVICE_URL = 'https://translate.google.com/';
export const TRANSLATE_URL_PREFIXES = ['https://translate.google.com/'] as const;
const SERVER_BATCH_CHUNK_SIZE = 20;

interface WorkerBatchRpcResult {
  readonly ok: boolean;
  readonly status: number;
  readonly rawText: string;
  readonly rawTexts?: readonly string[];
}

interface WorkerGateCheckResult {
  readonly ok: boolean;
  readonly url: string;
  readonly title?: string;
  readonly readyState?: string;
  readonly at?: string;
}

export function classifyPluginErrorCode(err: unknown): PluginErrorCode {
  if (err && typeof err === 'object' && 'code' in err) {
    const raw = String((err as { code?: unknown }).code ?? '')
      .trim()
      .toUpperCase();
    if (
      raw === 'BROWSER_OFFLINE' ||
      raw === 'CAPABILITY_MISSING' ||
      raw === 'LOGIN_REQUIRED' ||
      raw === 'VERIFICATION_REQUIRED' ||
      raw === 'QUOTA_FULL' ||
      raw === 'TAB_CLOSED' ||
      raw === 'WORKER_TIMEOUT' ||
      raw === 'TRANSPORT_ERROR'
    ) {
      return raw;
    }
  }
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toUpperCase();
  if (msg.includes('VERIFICATION_REQUIRED') || msg.includes('/SORRY/INDEX')) {
    return 'VERIFICATION_REQUIRED';
  }
  if (msg.includes('LOGIN_REQUIRED')) return 'LOGIN_REQUIRED';
  if (msg.includes('TAB_CLOSED') || msg.includes('TAB_NOT_FOUND')) return 'TAB_CLOSED';
  if (msg.includes('CAPABILITY_MISSING')) return 'CAPABILITY_MISSING';
  if (msg.includes('BROWSER_OFFLINE') || msg.includes('PEER_OFFLINE')) return 'BROWSER_OFFLINE';
  if (msg.includes('TIMEOUT') || msg.includes('TIMED OUT')) return 'WORKER_TIMEOUT';
  if (msg.includes('TRANSPORT') || msg.includes('ABORT')) return 'TRANSPORT_ERROR';
  return 'BUSINESS_ERROR';
}

export function errorMessageOf(err: unknown, fallback = 'UNKNOWN_ERROR'): string {
  return err instanceof Error ? err.message : String(err ?? fallback);
}

export class TranslateWorkerClient {
  private readonly managedTabs = new Map<string, number>();
  private readonly ownedTabKeys = new Set<string>();
  private readonly lastTabMeta = new Map<string, { tabId: number; url: string }>();

  constructor(private readonly host: PluginHostSdk) {}

  isOwnedTab(profileId: string, tabId: number): boolean {
    return (
      this.ownedTabKeys.has(`${profileId}::${tabId}`) || this.managedTabs.get(profileId) === tabId
    );
  }

  getTrackedTab(profileId: string): { tabId: number; url: string } | undefined {
    const tabId = this.managedTabs.get(profileId);
    const meta = this.lastTabMeta.get(profileId);
    if (tabId !== undefined) {
      return { tabId, url: meta?.tabId === tabId ? meta.url : TRANSLATE_SERVICE_URL };
    }
    return meta;
  }

  forgetTab(profileId: string, tabId?: number): void {
    const tracked = this.managedTabs.get(profileId);
    if (tabId === undefined || tracked === tabId) {
      this.managedTabs.delete(profileId);
    }
    if (tabId !== undefined) {
      this.ownedTabKeys.delete(`${profileId}::${tabId}`);
      if (this.lastTabMeta.get(profileId)?.tabId === tabId) {
        this.lastTabMeta.delete(profileId);
      }
    } else {
      this.lastTabMeta.delete(profileId);
    }
  }

  async dispose(): Promise<void> {
    const closeTab = this.host.browser.closeTab;
    const toClose = new Map<string, Set<number>>();
    for (const [profileId, tabId] of this.managedTabs.entries()) {
      if (this.ownedTabKeys.has(`${profileId}::${tabId}`)) {
        const set = toClose.get(profileId) ?? new Set<number>();
        set.add(tabId);
        toClose.set(profileId, set);
      }
    }
    for (const key of this.ownedTabKeys) {
      const sep = key.lastIndexOf('::');
      if (sep <= 0) continue;
      const profileId = key.slice(0, sep);
      const tabId = Number(key.slice(sep + 2));
      if (Number.isFinite(tabId) && tabId > 0) {
        const set = toClose.get(profileId) ?? new Set<number>();
        set.add(tabId);
        toClose.set(profileId, set);
      }
    }
    this.managedTabs.clear();
    this.ownedTabKeys.clear();
    this.lastTabMeta.clear();

    if (!closeTab || toClose.size === 0) return;
    await Promise.allSettled(
      [...toClose.entries()].flatMap(([profileId, tabIds]) =>
        [...tabIds].map((tabId) => closeTab(profileId, tabId).catch(() => false)),
      ),
    );
  }

  async ensureWorker(profileId: string, signal: AbortSignal, options?: { active?: boolean }) {
    const workers = this.host.workers;
    if (!workers) {
      throw new Error('CAPABILITY_MISSING: TabWorker 服务不可用');
    }

    const tabs = (await this.host.browser.listTabs?.(profileId).catch(() => [])) ?? [];
    const trackedId = this.managedTabs.get(profileId);
    if (
      trackedId !== undefined &&
      tabs.length > 0 &&
      !tabs.some((tab) => tab.tabId === trackedId)
    ) {
      this.forgetTab(profileId, trackedId);
    }

    const runEnsure = async (tabId?: number) => {
      const handle = await workers.ensure({
        profileId,
        workerKey: TRANSLATE_WORKER_KEY,
        ...(tabId !== undefined ? { tabId } : {}),
        url: TRANSLATE_SERVICE_URL,
        matchUrlPrefix: TRANSLATE_SERVICE_URL,
        matchUrlPrefixes: [...TRANSLATE_URL_PREFIXES],
        reuseExisting: true,
        openIfMissing: true,
        active: Boolean(options?.active),
        preventDiscard: true,
        allowAutoLaunch: false,
        loadTimeoutMs: 25_000,
        signal,
      });
      if (handle.tabId > 0) {
        this.managedTabs.set(profileId, handle.tabId);
        this.lastTabMeta.set(profileId, { tabId: handle.tabId, url: handle.url });
        if (handle.created) {
          this.ownedTabKeys.add(`${profileId}::${handle.tabId}`);
        }
      }
      return handle;
    };

    const validTrackedId = this.managedTabs.get(profileId);
    if (validTrackedId !== undefined) {
      try {
        return await runEnsure(validTrackedId);
      } catch (err) {
        const code = classifyPluginErrorCode(err);
        if (code !== 'TAB_CLOSED' || signal.aborted) {
          throw err;
        }
        this.forgetTab(profileId, validTrackedId);
      }
    }
    return await runEnsure(undefined);
  }

  private async callWithHeal<T>(
    profileId: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    signal: AbortSignal,
    options?: { active?: boolean },
  ): Promise<{ tabId: number; url: string; result: T }> {
    let handle = await this.ensureWorker(profileId, signal, options);
    try {
      const result = await handle.call<T>(method, params, { timeoutMs, signal });
      return { tabId: handle.tabId, url: handle.url, result };
    } catch (err) {
      const code = classifyPluginErrorCode(err);
      if (code === 'TAB_CLOSED' && !signal.aborted) {
        this.forgetTab(profileId, handle.tabId);
        handle = await this.ensureWorker(profileId, signal, options);
        const result = await handle.call<T>(method, params, { timeoutMs, signal });
        return { tabId: handle.tabId, url: handle.url, result };
      }
      throw err;
    }
  }

  async checkReady(
    profileId: string,
    signal: AbortSignal,
    options?: { active?: boolean },
  ): Promise<{
    ok: boolean;
    tabId?: number;
    url?: string;
    errorCode?: PluginErrorCode;
    message?: string;
  }> {
    try {
      const { tabId, url, result } = await this.callWithHeal<WorkerGateCheckResult>(
        profileId,
        'checkGate',
        {},
        15_000,
        signal,
        { active: options?.active ?? true },
      );
      const resolvedUrl = result.url || url || TRANSLATE_SERVICE_URL;
      if (tabId > 0) {
        this.lastTabMeta.set(profileId, { tabId, url: resolvedUrl });
      }
      return {
        ok: true,
        ...(tabId > 0 ? { tabId } : {}),
        url: resolvedUrl,
      };
    } catch (err) {
      const meta = this.getTrackedTab(profileId);
      return {
        ok: false,
        ...(meta ? { tabId: meta.tabId, url: meta.url } : {}),
        errorCode: classifyPluginErrorCode(err),
        message: errorMessageOf(err, 'Google 翻译就绪检测失败'),
      };
    }
  }

  async translateTexts(input: {
    readonly profileId: string;
    readonly texts: readonly string[];
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly tabId: number;
    readonly url: string;
    readonly outputs: ProviderTextOutputItem[];
  }> {
    const { profileId, texts, sourceLang, targetLang, signal } = input;
    const outputs: ProviderTextOutputItem[] = [];
    let lastTabId = this.managedTabs.get(profileId) ?? 0;
    let lastUrl = TRANSLATE_SERVICE_URL;

    for (let start = 0; start < texts.length; start += SERVER_BATCH_CHUNK_SIZE) {
      const chunk = texts.slice(start, start + SERVER_BATCH_CHUNK_SIZE);
      const timeoutMs = Math.min(120_000, Math.max(20_000, chunk.length * 3_000));
      try {
        const { tabId, url, result } = await this.callWithHeal<WorkerBatchRpcResult>(
          profileId,
          'translateBatch',
          { texts: chunk, sourceLang, targetLang },
          timeoutMs,
          signal,
        );
        lastTabId = tabId;
        lastUrl = url || lastUrl;

        const combinedRaw = [result.rawText, ...(result.rawTexts ?? [])].filter(Boolean).join('\n');
        const gate = detectVerificationGate(lastUrl, combinedRaw);
        if (gate.blocked) {
          const msg = gate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = start; j < texts.length; j += 1) {
            const rem = texts[j];
            if (rem === undefined) continue;
            outputs.push({
              sourceText: rem,
              status: 'VERIFICATION_REQUIRED',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        const parsedList =
          Array.isArray(result.rawTexts) && result.rawTexts.length > 1
            ? result.rawTexts.flatMap((part) => parseBatchexecuteMkEwbcsIndexed(part, chunk.length))
            : parseBatchexecuteMkEwbcsIndexed(result.rawText ?? '', chunk.length);

        for (let idx = 0; idx < chunk.length; idx += 1) {
          const sourceText = chunk[idx];
          if (sourceText === undefined) continue;
          const parsed = parsedList[idx] ?? null;
          if (parsed && (parsed.translatedText.length > 0 || !sourceText.trim())) {
            outputs.push({
              sourceText,
              status: 'OK',
              translatedText: parsed.translatedText,
              detectedLang: parsed.detectedLang,
            });
          } else {
            outputs.push({
              sourceText,
              status: 'FAILED',
              translatedText: '',
              detectedLang: '',
              error: result.ok
                ? '文本翻译 MkEWBc 未返回有效译文'
                : `Google 翻译请求失败 (HTTP_${result.status})`,
            });
          }
        }
      } catch (err) {
        const code = classifyPluginErrorCode(err);
        const msg = errorMessageOf(err, 'WORKER_TRANSLATE_FAILED');
        const tracked = this.getTrackedTab(profileId);
        lastTabId = tracked?.tabId ?? lastTabId;
        lastUrl = tracked?.url ?? lastUrl;
        if (code === 'VERIFICATION_REQUIRED') {
          for (let j = start; j < texts.length; j += 1) {
            const rem = texts[j];
            if (rem === undefined) continue;
            outputs.push({
              sourceText: rem,
              status: 'VERIFICATION_REQUIRED',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }
        throw err;
      }
    }

    return { tabId: lastTabId, url: lastUrl, outputs };
  }

  async ocrImages(input: {
    readonly profileId: string;
    readonly items: readonly FetchedImage[];
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly tabId: number;
    readonly url: string;
    readonly outputs: ProviderOcrOutputItem[];
  }> {
    const { profileId, items, sourceLang, targetLang, signal } = input;
    const outputs: ProviderOcrOutputItem[] = [];
    let lastTabId = this.managedTabs.get(profileId) ?? 0;
    let lastUrl = TRANSLATE_SERVICE_URL;

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      if (signal.aborted) {
        throw new Error(String(signal.reason ?? 'CALLER_ABORTED'));
      }

      const imageBase64 = Buffer.from(item.bytes).toString('base64');
      try {
        const { tabId, url, result } = await this.callWithHeal<WorkerBatchRpcResult>(
          profileId,
          'ocrImageBase64',
          {
            imageBase64,
            mimeType: item.format.mime,
            sourceLang,
            targetLang,
          },
          30_000,
          signal,
        );
        lastTabId = tabId;
        lastUrl = url || lastUrl;

        const gate = detectVerificationGate(lastUrl, result.rawText ?? '');
        if (gate.blocked) {
          const msg = gate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            outputs.push({
              source: rem.source,
              status: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        const parsed = parseBatchexecuteWqWdpb(result.rawText ?? '');
        if (parsed && (parsed.ocrText.trim() || parsed.translatedText.trim())) {
          outputs.push({
            source: item.source,
            status: 'OK',
            ocrText: parsed.ocrText,
            translatedText: parsed.translatedText,
            detectedLang: sourceLang === 'auto' ? '' : sourceLang,
          });
        } else {
          outputs.push({
            source: item.source,
            status: 'FAILED',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
            error: result.ok
              ? 'Google 翻译 WqWDPb 未返回有效 OCR 文本'
              : `Google 翻译 WqWDPb 请求失败 (HTTP_${result.status})`,
          });
        }
      } catch (err) {
        const code = classifyPluginErrorCode(err);
        const msg = errorMessageOf(err, 'WORKER_OCR_FAILED');
        const tracked = this.getTrackedTab(profileId);
        lastTabId = tracked?.tabId ?? lastTabId;
        lastUrl = tracked?.url ?? lastUrl;
        if (code === 'VERIFICATION_REQUIRED') {
          for (let j = idx; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            outputs.push({
              source: rem.source,
              status: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }
        throw err;
      }
    }

    return { tabId: lastTabId, url: lastUrl, outputs };
  }
}
