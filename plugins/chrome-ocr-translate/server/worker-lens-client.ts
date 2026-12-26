import {
  type BrowserServiceId,
  PluginTaskError,
  type PluginErrorCode,
} from '../../../src/shared/plugin-sdk.js';
import { runDynamicCarrierPool } from '../../_shared/dynamic-carrier-pool.js';
import type { FetchedImage } from './image-fetcher.js';
import { LENS_SEARCH_GOOD_URL } from './providers/lens-fast-ocr-helper.js';
import type { ProviderOcrOutputItem } from './providers/provider.js';
import type { OcrResultStatus, PluginHostSdk, PluginProfileSummary, ProviderId } from './types.js';
import { classifyPluginErrorCode, errorMessageOf } from './worker-translate-client.js';

export const LENS_WORKER_KEY = 'chrome-ocr-translate--lens';
export const LENS_SERVICE_URL = LENS_SEARCH_GOOD_URL;
export const LENS_URL_PREFIXES = [
  'https://www.google.com/search?q=good',
  'https://www.google.com/search?vsrid=',
] as const;
export const LENS_MIN_EXTENSION_VERSION = '0.3.93';
export const LENS_WORKER_NO_HOST_PERMISSION_ERROR = 'LENS_WORKER_NO_HOST_PERMISSION';
export const LENS_RELOAD_REQUIRED_MESSAGE =
  '请重载扩展至 0.3.93（需 https://www.google.com/* 主机权限以启用 0-CDP Google Lens）';

const DEFAULT_POLL_INTERVAL_MS = 280;
const DEFAULT_POLL_TIMEOUT_MS = 18_000;
const DEFAULT_SETTLED_NO_TEXT_MS = 2_000;
const LENS_WORKER_CONSECUTIVE_FAILURE_LIMIT = 2;

export interface LensGatePayload {
  readonly status: 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';
  readonly reason: string;
}

interface LensCheckGateRpcResult {
  readonly ok: boolean;
  readonly url: string;
  readonly title?: string;
  readonly readyState?: string;
  readonly uploadEntryReady?: boolean;
  readonly resultsUiReady?: boolean;
  readonly hasCollapsibleResult?: boolean;
  readonly gate?: LensGatePayload;
}

interface LensPrepareUploadRpcResult {
  readonly ready: boolean;
  readonly selector: string | null;
  readonly collapsed: boolean;
  readonly gate?: LensGatePayload;
}

interface LensUploadImageRpcResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly selector?: string;
  readonly prevUrl: string;
  readonly prevVsrid: string;
  readonly prevDocId: string;
  readonly prevSeq: number;
  readonly startTs: number;
  readonly gate?: LensGatePayload;
}

interface LensReadResultRpcResult {
  readonly gate?: LensGatePayload;
  readonly currentUrl: string;
  readonly currentVsrid: string;
  readonly onUploadEntryPage: boolean;
  readonly ocrText: string;
  readonly source: string;
  readonly qfConfirmedEmpty: boolean;
  readonly hasNoTextBanner: boolean;
  readonly hasImageErrorBanner: boolean;
  readonly hasLensResultsUi: boolean;
  readonly hasCopyTextBtn: boolean;
}

export interface LensWorkerClientOptions {
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly settledNoTextMs?: number;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error(String(signal.reason ?? 'ABORTED')),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error(String(signal?.reason ?? 'ABORTED')),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function compareSemverTuple(a: string, b: string): number | null {
  const ma = /^(\d+)\.(\d+)\.(\d+)/.exec(a.trim());
  const mb = /^(\d+)\.(\d+)\.(\d+)/.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function readOptionalProfileExtensionVersion(profile: PluginProfileSummary): string | null {
  const rec = profile as unknown as { extensionVersion?: unknown };
  return typeof rec.extensionVersion === 'string' && rec.extensionVersion.trim()
    ? rec.extensionVersion.trim()
    : null;
}

export function isExtensionVersionSupportedForLensWorker(profile: PluginProfileSummary): boolean {
  const ver = readOptionalProfileExtensionVersion(profile);
  if (!ver) return true;
  const cmp = compareSemverTuple(ver, LENS_MIN_EXTENSION_VERSION);
  return cmp === null || cmp >= 0;
}

export function isMissingGoogleHostPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (!msg) return false;
  const lower = msg.toLowerCase();
  if (lower.includes('login_required') || lower.includes('accounts.google.com')) {
    return false;
  }
  return /TAB_REDIRECTED_NO_HOST_PERMISSION|LENS_WORKER_NO_HOST_PERMISSION|Cannot access contents of (?:url|the page)|Extension manifest must request permission to access|missing.*host.*permission/i.test(
    msg,
  );
}

function isTransientMidNavigationError(err: unknown): boolean {
  if (isMissingGoogleHostPermissionError(err)) return false;
  const code = classifyPluginErrorCode(err);
  if (
    code === 'TAB_CLOSED' ||
    code === 'BROWSER_OFFLINE' ||
    code === 'CAPABILITY_MISSING' ||
    code === 'LOGIN_REQUIRED' ||
    code === 'VERIFICATION_REQUIRED'
  ) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Cannot find context|Execution context was destroyed|Frame with ID .* was removed|TAB_WORKER_NOT_REGISTERED|Inspected target navigated/i.test(
    msg,
  );
}

export class LensWorkerClient {
  private readonly managedTabs = new Map<string, number>();
  private readonly ownedTabKeys = new Set<string>();
  private readonly lastTabMeta = new Map<string, { tabId: number; url: string }>();
  private readonly ineligibleProfiles = new Set<string>();
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly settledNoTextMs: number;

  constructor(
    private readonly host: PluginHostSdk,
    options?: LensWorkerClientOptions,
  ) {
    this.pollIntervalMs = Math.max(
      50,
      Math.trunc(options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.pollTimeoutMs = Math.max(
      500,
      Math.trunc(options?.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS),
    );
    this.settledNoTextMs = Math.max(
      200,
      Math.trunc(options?.settledNoTextMs ?? DEFAULT_SETTLED_NO_TEXT_MS),
    );
  }

  isIneligible(profileId: string): boolean {
    return this.ineligibleProfiles.has(profileId);
  }

  markIneligible(profileId: string): void {
    this.ineligibleProfiles.add(profileId);
  }

  clearIneligible(profileId: string): void {
    this.ineligibleProfiles.delete(profileId);
  }

  isProfileEligible(profile: PluginProfileSummary): boolean {
    return Boolean(
      profile.online &&
      this.host.workers?.isSupported(profile.id) &&
      !this.ineligibleProfiles.has(profile.id) &&
      isExtensionVersionSupportedForLensWorker(profile),
    );
  }

  isOwnedTab(profileId: string, tabId: number): boolean {
    return (
      this.ownedTabKeys.has(`${profileId}::${tabId}`) || this.managedTabs.get(profileId) === tabId
    );
  }

  getTrackedTab(profileId: string): { tabId: number; url: string } | undefined {
    const tabId = this.managedTabs.get(profileId);
    const meta = this.lastTabMeta.get(profileId);
    if (tabId !== undefined) {
      return { tabId, url: meta?.tabId === tabId ? meta.url : LENS_SERVICE_URL };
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

  private wrapPermissionError(profileId: string, err: unknown): PluginTaskError {
    this.markIneligible(profileId);
    this.forgetTab(profileId);
    return new PluginTaskError(
      'CAPABILITY_MISSING',
      `${LENS_WORKER_NO_HOST_PERMISSION_ERROR}: ${LENS_RELOAD_REQUIRED_MESSAGE}`,
      { retryable: false, profileId, cause: err },
    );
  }

  async ensureWorker(
    profileId: string,
    signal: AbortSignal,
    options?: { active?: boolean; navigateUrl?: string; reuseExisting?: boolean },
  ) {
    const workers = this.host.workers;
    if (!workers) {
      throw new PluginTaskError('CAPABILITY_MISSING', 'CAPABILITY_MISSING: TabWorker 服务不可用', {
        retryable: false,
        profileId,
      });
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
      try {
        const handle = await workers.ensure({
          profileId,
          workerKey: LENS_WORKER_KEY,
          ...(tabId !== undefined ? { tabId } : {}),
          ...(options?.navigateUrl ? { navigateUrl: options.navigateUrl } : {}),
          url: LENS_SERVICE_URL,
          matchUrlPrefix: LENS_SERVICE_URL,
          matchUrlPrefixes: [...LENS_URL_PREFIXES],
          reuseExisting: options?.reuseExisting ?? true,
          openIfMissing: true,
          active: Boolean(options?.active),
          injectEarly: true,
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
      } catch (err) {
        if (isMissingGoogleHostPermissionError(err)) {
          throw this.wrapPermissionError(profileId, err);
        }
        throw err;
      }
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
      if (isMissingGoogleHostPermissionError(err)) {
        throw this.wrapPermissionError(profileId, err);
      }
      const code = classifyPluginErrorCode(err);
      if (code === 'TAB_CLOSED' && !signal.aborted) {
        this.forgetTab(profileId, handle.tabId);
        handle = await this.ensureWorker(profileId, signal, options);
        try {
          const result = await handle.call<T>(method, params, { timeoutMs, signal });
          return { tabId: handle.tabId, url: handle.url, result };
        } catch (retryErr) {
          if (isMissingGoogleHostPermissionError(retryErr)) {
            throw this.wrapPermissionError(profileId, retryErr);
          }
          throw retryErr;
        }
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
      const { tabId, url, result } = await this.callWithHeal<LensCheckGateRpcResult>(
        profileId,
        'checkGate',
        {},
        15_000,
        signal,
        { active: Boolean(options?.active) },
      );
      const resolvedUrl = result.url || url || LENS_SERVICE_URL;
      if (tabId > 0) {
        this.lastTabMeta.set(profileId, { tabId, url: resolvedUrl });
      }
      if (result.gate) {
        return {
          ok: false,
          ...(tabId > 0 ? { tabId } : {}),
          url: resolvedUrl,
          errorCode: result.gate.status,
          message: result.gate.reason,
        };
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
        message: errorMessageOf(err, 'Google Lens 就绪检测失败'),
      };
    }
  }

  async ocrImages(input: {
    readonly profileId: string;
    readonly items: readonly FetchedImage[];
    readonly skipTranslation?: boolean;
    readonly signal: AbortSignal;
    readonly onTrace?: (event: string, data?: Record<string, unknown>) => void;
  }): Promise<{
    readonly tabId: number;
    readonly url: string;
    readonly outputs: ProviderOcrOutputItem[];
  }> {
    const { profileId, items, signal, onTrace } = input;
    const outputs: ProviderOcrOutputItem[] = [];
    let lastTabId = this.managedTabs.get(profileId) ?? 0;
    let lastUrl = LENS_SERVICE_URL;
    let consecutiveFailed = 0;

    const pushGateRemaining = (startIdx: number, gate: LensGatePayload) => {
      if (gate.status === 'LOGIN_REQUIRED') {
        throw new PluginTaskError('LOGIN_REQUIRED', gate.reason, {
          retryable: false,
          profileId,
          ...(lastTabId > 0 ? { tabId: lastTabId } : {}),
        });
      }
      for (let j = startIdx; j < items.length; j += 1) {
        const rem = items[j];
        if (!rem) continue;
        outputs.push({
          source: rem.source,
          status: 'VERIFICATION_REQUIRED',
          outcomeKind: 'VERIFICATION_REQUIRED',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: gate.reason,
        });
      }
    };

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      if (signal.aborted) {
        throw new Error(String(signal.reason ?? 'CALLER_ABORTED'));
      }

      let prepCall = await this.callWithHeal<LensPrepareUploadRpcResult>(
        profileId,
        'prepareUploadEntry',
        {},
        10_000,
        signal,
      );
      lastTabId = prepCall.tabId;
      lastUrl = prepCall.url || lastUrl;

      if (prepCall.result.gate) {
        pushGateRemaining(idx, prepCall.result.gate);
        break;
      }

      if (!prepCall.result.ready) {
        await this.ensureWorker(profileId, signal, { navigateUrl: LENS_SERVICE_URL });
        prepCall = await this.callWithHeal<LensPrepareUploadRpcResult>(
          profileId,
          'prepareUploadEntry',
          {},
          10_000,
          signal,
        );
        lastTabId = prepCall.tabId;
        lastUrl = prepCall.url || lastUrl;
        if (prepCall.result.gate) {
          pushGateRemaining(idx, prepCall.result.gate);
          break;
        }
      }

      if (!prepCall.result.ready) {
        consecutiveFailed += 1;
        outputs.push({
          source: item.source,
          status: 'FAILED',
          outcomeKind: 'NOT_READY',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: 'Google Lens 页面未渲染 input[name="encoded_image"] 上传入口',
        });
        if (consecutiveFailed >= LENS_WORKER_CONSECUTIVE_FAILURE_LIMIT && idx + 1 < items.length) {
          for (let j = idx + 1; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            outputs.push({
              source: rem.source,
              status: 'FAILED',
              outcomeKind: 'ENGINE_ERROR',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: 'Google Lens TabWorker 连续失败已熔断',
            });
          }
          break;
        }
        continue;
      }

      const imageBase64 = Buffer.from(item.bytes).toString('base64');
      const fileName = `lens-upload${item.format.ext || '.jpg'}`;
      const uploadCall = await this.callWithHeal<LensUploadImageRpcResult>(
        profileId,
        'uploadImageBytes',
        {
          imageBase64,
          mimeType: item.format.mime,
          fileName,
        },
        15_000,
        signal,
      );
      lastTabId = uploadCall.tabId;
      lastUrl = uploadCall.url || lastUrl;

      if (uploadCall.result.gate) {
        pushGateRemaining(idx, uploadCall.result.gate);
        break;
      }
      if (!uploadCall.result.ok) {
        consecutiveFailed += 1;
        outputs.push({
          source: item.source,
          status: 'FAILED',
          outcomeKind: 'NOT_READY',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: uploadCall.result.error || 'Google Lens 上传图片失败',
        });
        continue;
      }

      const baseline = {
        prevVsrid: uploadCall.result.prevVsrid,
        prevDocId: uploadCall.result.prevDocId,
        prevSeq: uploadCall.result.prevSeq,
        startTs: uploadCall.result.startTs,
      };

      const deadline = Date.now() + this.pollTimeoutMs;
      let extracted = '';
      let captureSource = 'none';
      let qfConfirmedEmpty = false;
      let fastBlankExit = false;
      let imageErrorBanner = false;
      let gateTriggered: LensGatePayload | null = null;
      let resultsUiFirstSeenAt: number | null = null;
      let lastProbe: LensReadResultRpcResult | null = null;

      await sleepAbortable(Math.min(240, this.pollIntervalMs), signal);

      while (Date.now() < deadline) {
        let pollRes: LensReadResultRpcResult | null = null;
        try {
          const called = await this.callWithHeal<LensReadResultRpcResult>(
            profileId,
            'readLensResult',
            baseline,
            8_000,
            signal,
          );
          lastTabId = called.tabId;
          lastUrl = called.result.currentUrl || called.url || lastUrl;
          this.lastTabMeta.set(profileId, { tabId: lastTabId, url: lastUrl });
          pollRes = called.result;
          lastProbe = pollRes;
        } catch (err) {
          if (!isTransientMidNavigationError(err) || signal.aborted) {
            throw err;
          }
        }

        if (pollRes) {
          if (pollRes.gate) {
            gateTriggered = pollRes.gate;
            break;
          }
          if (pollRes.hasImageErrorBanner) {
            imageErrorBanner = true;
            break;
          }
          if (pollRes.qfConfirmedEmpty) {
            qfConfirmedEmpty = true;
            captureSource = pollRes.source;
            onTrace?.('LENS_WORKER_QF_EMPTY_FAST_EXIT', {
              vsrid: pollRes.currentVsrid,
              source: pollRes.source,
            });
            break;
          }
          if (pollRes.hasNoTextBanner && !pollRes.onUploadEntryPage) {
            fastBlankExit = true;
            onTrace?.('LENS_WORKER_BANNER_NO_TEXT_FAST_EXIT', { url: pollRes.currentUrl });
            break;
          }
          if (pollRes.ocrText.trim()) {
            extracted = pollRes.ocrText.trim();
            captureSource = pollRes.source;
            onTrace?.('LENS_WORKER_OCR_FOUND', {
              source: captureSource,
              length: extracted.length,
              vsrid: pollRes.currentVsrid,
            });
            break;
          }
          if (pollRes.hasLensResultsUi && !pollRes.onUploadEntryPage) {
            if (resultsUiFirstSeenAt === null) {
              resultsUiFirstSeenAt = Date.now();
            }
            const settledMs = Date.now() - resultsUiFirstSeenAt;
            if (!pollRes.hasCopyTextBtn && settledMs >= this.settledNoTextMs) {
              fastBlankExit = true;
              onTrace?.('LENS_WORKER_SETTLED_NO_TEXT', {
                url: pollRes.currentUrl,
                settledMs,
              });
              break;
            }
          }
        }

        const remMs = deadline - Date.now();
        if (remMs <= 0) break;
        await sleepAbortable(Math.min(this.pollIntervalMs, remMs), signal);
      }

      if (gateTriggered) {
        pushGateRemaining(idx, gateTriggered);
        break;
      }

      if (qfConfirmedEmpty || fastBlankExit) {
        consecutiveFailed = 0;
        outputs.push({
          source: item.source,
          status: 'OK',
          outcomeKind: 'NO_TEXT',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
        });
        continue;
      }

      if (extracted) {
        consecutiveFailed = 0;
        outputs.push({
          source: item.source,
          status: 'OK',
          outcomeKind: 'TEXT_FOUND',
          ocrText: extracted,
          translatedText: '',
          detectedLang: '',
        });
        continue;
      }

      if (
        lastProbe &&
        !imageErrorBanner &&
        !lastProbe.onUploadEntryPage &&
        (lastProbe.hasNoTextBanner || lastProbe.hasLensResultsUi)
      ) {
        consecutiveFailed = 0;
        outputs.push({
          source: item.source,
          status: 'OK',
          outcomeKind: 'NO_TEXT',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
        });
        continue;
      }

      consecutiveFailed += 1;
      const failKind = imageErrorBanner
        ? 'IMAGE_LOAD_FAILED'
        : lastProbe?.onUploadEntryPage
          ? 'NOT_READY'
          : 'PARSE_FAILED';
      outputs.push({
        source: item.source,
        status: 'FAILED',
        outcomeKind: failKind,
        ocrText: '',
        translatedText: '',
        detectedLang: '',
        error:
          failKind === 'IMAGE_LOAD_FAILED'
            ? 'Google Lens 图片加载失败'
            : 'Google Lens 未能提取到可用文本结果',
      });
      if (consecutiveFailed >= LENS_WORKER_CONSECUTIVE_FAILURE_LIMIT && idx + 1 < items.length) {
        for (let j = idx + 1; j < items.length; j += 1) {
          const rem = items[j];
          if (!rem) continue;
          outputs.push({
            source: rem.source,
            status: 'FAILED',
            outcomeKind: 'ENGINE_ERROR',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
            error: 'Google Lens TabWorker 连续失败已熔断',
          });
        }
        break;
      }
    }

    return { tabId: lastTabId, url: lastUrl, outputs };
  }
}

export interface LensWorkerPoolSlot {
  readonly mode: 'worker' | 'legacy';
  readonly profileId: string;
  readonly holderId?: string;
  readonly generation?: number;
  readonly controller: AbortController;
  readonly touchProgress?: () => void;
  readonly markDetached?: () => void;
  readonly release: (reason?: string) => void;
}

export interface LensWorkerPoolUncachedEntry {
  readonly index: number;
  readonly fetched: FetchedImage;
}

export interface LensWorkerPoolWorkingEntry {
  usedProvider: ProviderId;
  output: ProviderOcrOutputItem | undefined;
}

export interface RunLensWorkerPoolDeps {
  readonly host: PluginHostSdk;
  readonly lensWorkerClient: LensWorkerClient;
  readonly reserveLegacyLensSlots?: (
    preferredIds: readonly string[],
    maxSlots: number,
    callerSignal?: AbortSignal,
  ) => Promise<LensWorkerPoolSlot[]>;
  readonly syncWorkerBatchOutcome: (
    profileId: string,
    serviceId: BrowserServiceId,
    outputs: ReadonlyArray<{ readonly status: OcrResultStatus; readonly error?: string }>,
    meta: { readonly tabId?: number; readonly url?: string },
  ) => void;
  readonly syncServiceStatus: (event: {
    readonly profileId: string;
    readonly serviceId: BrowserServiceId;
    readonly status: 'ready' | 'error';
    readonly errorCode?: PluginErrorCode;
    readonly message?: string;
    readonly tabId?: number;
    readonly url?: string;
  }) => void;
  readonly runLegacyLensPullQueue: (
    overrideSlots: readonly LensWorkerPoolSlot[],
    overrideUncached: readonly LensWorkerPoolUncachedEntry[],
  ) => Promise<{ working: LensWorkerPoolWorkingEntry[]; cacheMutated: boolean }>;
  readonly runTranslateFallbacks: (params: {
    readonly working: LensWorkerPoolWorkingEntry[];
    readonly fallbackProfileId?: string;
    readonly batchSignal: AbortSignal;
  }) => Promise<boolean>;
  readonly runWithTimeout: <T>(
    promiseFactory: () => Promise<T>,
    timeoutMs: number,
    timeoutCode: string,
    signal?: AbortSignal,
  ) => Promise<T>;
  readonly isFatalDetachError: (errOrMsg: unknown) => boolean;
}

export interface RunLensWorkerPoolInput {
  readonly slots: readonly LensWorkerPoolSlot[];
  readonly uncached: readonly LensWorkerPoolUncachedEntry[];
  readonly preferredProfileId?: string;
  readonly skipTranslation?: boolean;
  readonly callerSignal?: AbortSignal;
  readonly perImageTimeoutMs?: number;
}

export async function runMultiCarrierLensWorkerPool(
  deps: RunLensWorkerPoolDeps,
  input: RunLensWorkerPoolInput,
): Promise<{ readonly working: LensWorkerPoolWorkingEntry[]; readonly cacheMutated: boolean }> {
  const { lensWorkerClient } = deps;
  const { slots, uncached } = input;
  const working: Array<LensWorkerPoolWorkingEntry | undefined> = uncached.map(() => undefined);
  const queue: number[] = uncached.map((_, idx) => idx);
  const requeuedOnce = new Set<number>();
  const excludedProfileIds = new Set<string>();
  const noPermissionProfiles: string[] = [];
  const slotByProfile = new Map<string, LensWorkerPoolSlot>();
  for (const slot of slots) {
    slotByProfile.set(slot.profileId, slot);
  }
  const initialProfileSet = new Set(slots.map((s) => s.profileId));
  let cacheMutated = false;
  let poolAbortedOnGate = false;
  let activeWorkers = 0;

  const batchSignal = input.callerSignal
    ? AbortSignal.any([deps.host.signal, input.callerSignal])
    : deps.host.signal;

  const perImageTimeoutMs = Math.max(50, Math.trunc(input.perImageTimeoutMs ?? 60_000));
  const initialServiceReady =
    (await deps.host.services?.getReadyProfileIds('google-lens').catch(() => [])) ?? [];
  const startedWithoutServiceReady = initialServiceReady.length === 0;

  await runDynamicCarrierPool({
    serviceId: 'google-lens',
    host: deps.host,
    hasRemainingWork: () => queue.length > 0 && !batchSignal.aborted && !poolAbortedOnGate,
    getMaxConcurrency: () =>
      Math.max(1, Math.max(slots.length, deps.host.workboard.getBrowserConcurrency())),
    signal: batchSignal,
    initialProfileIds: slots.map((s) => s.profileId),
    excludedProfileIds,
    ...(input.preferredProfileId ? { fixedProfileIds: [input.preferredProfileId] } : {}),
    pollIntervalMs: 2_000,
    onCarrierJoined: (profileId, activeCount) => {
      if (!initialProfileSet.has(profileId)) {
        deps.host.log('INFO', 'OCR_CARRIER_HOT_JOINED', {
          profileId,
          data: { activeCount, remainingQueue: queue.length },
        });
      }
    },
    runWorker: async (profileId, ctx) => {
      const slot = slotByProfile.get(profileId);
      if (!initialProfileSet.has(profileId)) {
        if (
          !deps.host.workers?.isSupported(profileId) ||
          lensWorkerClient.isIneligible(profileId)
        ) {
          excludedProfileIds.add(profileId);
          return;
        }
        const onlineProfiles = await deps.host.profiles
          .list({ onlineOnly: true })
          .catch((): PluginProfileSummary[] => []);
        const found = onlineProfiles.find((p) => p.id === profileId);
        if (found && !lensWorkerClient.isProfileEligible(found)) {
          excludedProfileIds.add(profileId);
          if (!isExtensionVersionSupportedForLensWorker(found)) {
            lensWorkerClient.markIneligible(profileId);
            noPermissionProfiles.push(profileId);
          }
          return;
        }
      }

      const workerSignal = slot
        ? AbortSignal.any([ctx.signal, slot.controller.signal])
        : ctx.signal;
      let currentWorkIdx: number | undefined;
      let carrierConsecutiveFailed = 0;
      activeWorkers += 1;
      try {
        while (
          !workerSignal.aborted &&
          !poolAbortedOnGate &&
          !excludedProfileIds.has(profileId) &&
          (ctx.isStillReady() || (startedWithoutServiceReady && initialProfileSet.has(profileId)))
        ) {
          const workIdx = queue.shift();
          if (workIdx === undefined) break;
          currentWorkIdx = workIdx;
          const entry = uncached[workIdx];
          if (!entry) {
            currentWorkIdx = undefined;
            continue;
          }
          const workerRes = await deps.runWithTimeout(
            () =>
              lensWorkerClient.ocrImages({
                profileId,
                items: [entry.fetched],
                skipTranslation: input.skipTranslation ?? true,
                signal: workerSignal,
                onTrace: (event, data) => {
                  deps.host.log('INFO', event, { profileId, data });
                },
              }),
            perImageTimeoutMs,
            'LENS_SINGLE_IMAGE_TIMEOUT',
            workerSignal,
          );
          const firstOut = workerRes.outputs[0];
          working[workIdx] = {
            usedProvider: 'google-lens',
            output: firstOut,
          };
          currentWorkIdx = undefined;
          slot?.touchProgress?.();
          deps.syncWorkerBatchOutcome(profileId, 'google-lens', workerRes.outputs, {
            tabId: workerRes.tabId,
            url: workerRes.url,
          });
          if (firstOut?.status === 'VERIFICATION_REQUIRED') {
            poolAbortedOnGate = true;
            excludedProfileIds.add(profileId);
            break;
          }
          if (firstOut?.status === 'OK') {
            carrierConsecutiveFailed = 0;
          } else {
            carrierConsecutiveFailed += 1;
            if (
              carrierConsecutiveFailed >= LENS_WORKER_CONSECUTIVE_FAILURE_LIMIT &&
              queue.length > 0
            ) {
              excludedProfileIds.add(profileId);
              deps.host.log('WARN', 'OCR_CARRIER_CIRCUIT_OPEN', {
                profileId,
                data: {
                  consecutiveFailed: carrierConsecutiveFailed,
                  remainingQueue: queue.length,
                },
              });
              break;
            }
          }
        }
      } catch (err) {
        if (isMissingGoogleHostPermissionError(err)) {
          lensWorkerClient.markIneligible(profileId);
          excludedProfileIds.add(profileId);
          noPermissionProfiles.push(profileId);
          if (currentWorkIdx !== undefined && !working[currentWorkIdx]?.output) {
            queue.unshift(currentWorkIdx);
            currentWorkIdx = undefined;
          }
          deps.host.log('WARN', 'LENS_WORKER_NO_HOST_PERMISSION', {
            profileId,
            reason: LENS_RELOAD_REQUIRED_MESSAGE,
          });
          return;
        }
        const code = classifyPluginErrorCode(err);
        const msg = errorMessageOf(err, 'LENS_WORKER_FAILED');
        const fatalDetach = deps.isFatalDetachError(err);
        if (fatalDetach) {
          excludedProfileIds.add(profileId);
          slot?.markDetached?.();
          if (slot && !slot.controller.signal.aborted) {
            slot.controller.abort(err);
          }
        }
        if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED' || fatalDetach) {
          excludedProfileIds.add(profileId);
          if (code === 'VERIFICATION_REQUIRED') poolAbortedOnGate = true;
          const meta = lensWorkerClient.getTrackedTab(profileId);
          deps.syncServiceStatus({
            profileId,
            serviceId: 'google-lens',
            status: 'error',
            errorCode:
              code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED'
                ? code
                : 'BUSINESS_ERROR',
            message: msg,
            ...(meta ? { tabId: meta.tabId, url: meta.url } : {}),
          });
        }
        deps.host.log('WARN', 'OCR_CARRIER_FAILED', {
          profileId,
          reason: msg,
        });
        if (currentWorkIdx !== undefined && !working[currentWorkIdx]?.output) {
          if (code === 'VERIFICATION_REQUIRED') {
            const entry = uncached[currentWorkIdx];
            if (entry) {
              working[currentWorkIdx] = {
                usedProvider: 'google-lens',
                output: {
                  source: entry.fetched.source,
                  status: 'VERIFICATION_REQUIRED',
                  ocrText: '',
                  translatedText: '',
                  detectedLang: '',
                  error: msg,
                },
              };
            }
          } else if (
            activeWorkers > 1 &&
            !requeuedOnce.has(currentWorkIdx) &&
            !batchSignal.aborted
          ) {
            requeuedOnce.add(currentWorkIdx);
            queue.push(currentWorkIdx);
          } else {
            const entry = uncached[currentWorkIdx];
            if (entry) {
              working[currentWorkIdx] = {
                usedProvider: 'google-lens',
                output: {
                  source: entry.fetched.source,
                  status: 'FAILED',
                  ocrText: '',
                  translatedText: '',
                  detectedLang: '',
                  error: msg,
                },
              };
            }
          }
        }
      } finally {
        activeWorkers = Math.max(0, activeWorkers - 1);
      }
    },
  });

  for (const slot of slots) {
    slot.release();
  }

  const remainingIndices: number[] = [];
  for (let idx = 0; idx < uncached.length; idx += 1) {
    if (!working[idx]?.output) {
      remainingIndices.push(idx);
    }
  }

  const blockedEntry = working.find((w) => w?.output?.status === 'VERIFICATION_REQUIRED');

  if (
    !blockedEntry &&
    remainingIndices.length > 0 &&
    noPermissionProfiles.length > 0 &&
    !batchSignal.aborted
  ) {
    const legacySlots = deps.reserveLegacyLensSlots
      ? await deps.reserveLegacyLensSlots(
          noPermissionProfiles,
          Math.max(1, Math.min(slots.length, remainingIndices.length)),
          input.callerSignal,
        )
      : [];
    if (legacySlots.length > 0) {
      const subsetUncached = remainingIndices
        .map((idx) => uncached[idx])
        .filter((item): item is LensWorkerPoolUncachedEntry => Boolean(item));
      try {
        const legacyOutcome = await deps.runLegacyLensPullQueue(legacySlots, subsetUncached);
        if (legacyOutcome.cacheMutated) cacheMutated = true;
        for (let j = 0; j < remainingIndices.length; j += 1) {
          const targetIdx = remainingIndices[j];
          const resEntry = legacyOutcome.working[j];
          if (targetIdx !== undefined && resEntry) {
            working[targetIdx] = resEntry;
          }
        }
      } finally {
        for (const ls of legacySlots) ls.release();
      }
    }
  }

  const finalBlockedEntry = working.find((w) => w?.output?.status === 'VERIFICATION_REQUIRED');

  const resolvedWorking: LensWorkerPoolWorkingEntry[] = uncached.map((entry, idx) => {
    const existing = working[idx];
    if (existing?.output) return existing;
    if (finalBlockedEntry) {
      return {
        usedProvider: 'google-lens',
        output: {
          source: entry.fetched.source,
          status: 'VERIFICATION_REQUIRED',
          outcomeKind: 'VERIFICATION_REQUIRED',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: finalBlockedEntry.output?.error || 'VERIFICATION_REQUIRED',
        },
      };
    }
    return {
      usedProvider: 'google-lens',
      output: {
        source: entry.fetched.source,
        status: 'FAILED',
        ocrText: '',
        translatedText: '',
        detectedLang: '',
        error:
          noPermissionProfiles.length > 0
            ? LENS_RELOAD_REQUIRED_MESSAGE
            : 'OCR_ALL_CARRIERS_EXHAUSTED: 所有 Lens 载体均超时或断连熔断',
      },
    };
  });

  const anyBlocked = resolvedWorking.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
  if (!anyBlocked && !input.skipTranslation && !batchSignal.aborted) {
    const fallbackMutated = await deps.runTranslateFallbacks({
      working: resolvedWorking,
      fallbackProfileId: slots[0]?.profileId,
      batchSignal,
    });
    if (fallbackMutated) cacheMutated = true;
  }

  return { working: resolvedWorking, cacheMutated };
}
