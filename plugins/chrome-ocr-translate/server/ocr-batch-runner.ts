import type { BrowserServiceId, PluginErrorCode } from '../../../src/shared/plugin-sdk.js';
import type { OcrCacheStore } from './cache-store.js';
import { withMaterializedTempImages, type FetchedImage } from './image-fetcher.js';
import type { OcrTranslateProvider, ProviderOcrOutputItem } from './providers/provider.js';
import type { TranslateLensTabManager } from './service-readiness.js';
import type {
  OcrItemResult,
  OcrResultStatus,
  PluginBrowserSessionHandle,
  PluginHostSdk,
  PluginProfileSummary,
  ProviderId,
} from './types.js';
import { type LensWorkerClient, runMultiCarrierLensWorkerPool } from './worker-lens-client.js';
import {
  type TranslateWorkerClient,
  classifyPluginErrorCode,
  errorMessageOf,
} from './worker-translate-client.js';

export const LENS_CARRIER_CONSECUTIVE_FAILURE_LIMIT = 2;
export const LENS_SINGLE_IMAGE_TIMEOUT_MS = 60_000;
export const LENS_SESSION_GUARD_SLACK_MS = 45_000;

const FATAL_CARRIER_DETACH_RE =
  /KERNEL_DEBUGGER_DETACHED|DEBUGGER_DETACHED|TARGET_CLOSED|Target closed|Session closed|Connection closed|BRIDGE_DISCONNECTED|PROFILE_OFFLINE|Browser has been closed|Page closed|LENS_SINGLE_IMAGE_TIMEOUT|LENS_SESSION_TIMEOUT/i;

export function isFatalCarrierDetachError(errOrMsg: unknown): boolean {
  const msg = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg ?? '');
  return FATAL_CARRIER_DETACH_RE.test(msg);
}

async function runWithAbortableTimeout<T>(
  promiseFactory: () => Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : Error(String(signal.reason ?? 'ABORTED'));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const racePromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Error(`${timeoutCode}: 单次 Lens OCR 超过 ${timeoutMs}ms，已熔断该载体防止批次挂死`));
    }, timeoutMs);
    if (signal) {
      onAbort = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : Error(String(signal.reason ?? 'ABORTED')),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  // Ensure any late rejection from the underlying promise never triggers unhandledRejection
  const workPromise = promiseFactory();
  workPromise.catch(() => {});
  try {
    return await Promise.race([workPromise, racePromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface ExecutionSlot {
  readonly mode: 'worker' | 'legacy';
  readonly profileId: string;
  readonly holderId?: string;
  readonly generation?: number;
  readonly controller: AbortController;
  readonly touchProgress?: () => void;
  readonly markDetached?: () => void;
  readonly release: (reason?: string) => void;
}

export interface UncachedOcrEntry {
  readonly index: number;
  readonly fetched: FetchedImage;
}

export interface OcrWorkingEntry {
  usedProvider: ProviderId;
  output: ProviderOcrOutputItem | undefined;
}

export interface OcrBatchRunnerDeps {
  readonly host: PluginHostSdk;
  readonly cacheStore: OcrCacheStore;
  readonly providers: Readonly<Record<ProviderId, OcrTranslateProvider>>;
  readonly workerClient: TranslateWorkerClient;
  readonly lensWorkerClient?: LensWorkerClient;
  readonly tabManager: TranslateLensTabManager;
  readonly findWorkerTranslateProfile: (preferredProfileId?: string) => Promise<string | null>;
  readonly reserveLegacyLensSlots?: (
    preferredIds: readonly string[],
    maxSlots: number,
    callerSignal?: AbortSignal,
  ) => Promise<ExecutionSlot[]>;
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
  readonly translateOcrTextsViaLegacyOrWorker: (input: {
    readonly session?: PluginBrowserSessionHandle;
    readonly fallbackProfileId: string;
    readonly working: OcrWorkingEntry[];
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly bypassCache: boolean;
    readonly defaultProviderId: ProviderId;
    readonly strictLensOnly?: boolean;
    readonly allowTranslateFallback?: boolean;
    readonly skipTranslation?: boolean;
    readonly signal: AbortSignal;
  }) => Promise<boolean>;
}

export interface RunOcrBatchInput {
  readonly slots: readonly ExecutionSlot[];
  readonly uncached: readonly UncachedOcrEntry[];
  readonly providerId: ProviderId;
  readonly effectiveProviderId: ProviderId;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly bypassCache: boolean;
  readonly strictLensOnly: boolean;
  readonly autoFallbackToTranslate: boolean;
  readonly skipTranslation?: boolean;
  readonly callerSignal?: AbortSignal;
  readonly preferredProfileId?: string;
  readonly perImageTimeoutMs?: number;
  readonly sessionGuardSlackMs?: number;
}

export interface RunOcrBatchOutcome {
  readonly working: OcrWorkingEntry[];
  readonly cacheMutated: boolean;
}

async function runWorkerTranslateOcrFallback(
  deps: OcrBatchRunnerDeps,
  params: {
    readonly fallbackIndices: readonly number[];
    readonly uncached: readonly UncachedOcrEntry[];
    readonly working: OcrWorkingEntry[];
    readonly preferredProfileId?: string;
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly signal: AbortSignal;
  },
): Promise<void> {
  const { fallbackIndices, uncached, working, preferredProfileId, sourceLang, targetLang, signal } =
    params;
  if (fallbackIndices.length === 0 || signal.aborted) return;

  const workerProfile = await deps.findWorkerTranslateProfile(preferredProfileId);
  if (!workerProfile) return;

  const fallbackFetched = fallbackIndices
    .map((idx) => uncached[idx]?.fetched)
    .filter((item): item is FetchedImage => Boolean(item));
  if (fallbackFetched.length === 0) return;

  const workerRes = await deps.workerClient.ocrImages({
    profileId: workerProfile,
    items: fallbackFetched,
    sourceLang,
    targetLang,
    signal,
  });
  deps.syncWorkerBatchOutcome(workerProfile, 'google-translate', workerRes.outputs, workerRes);

  for (let j = 0; j < fallbackIndices.length; j += 1) {
    const targetIdx = fallbackIndices[j];
    const fbOut = workerRes.outputs[j];
    if (targetIdx === undefined || !fbOut) continue;
    if (fbOut.status === 'VERIFICATION_REQUIRED' || fbOut.status === 'OK') {
      working[targetIdx] = {
        usedProvider: 'google-translate',
        output: fbOut,
      };
    }
  }
}

async function runCdpTranslateOcrFallback(
  deps: OcrBatchRunnerDeps,
  params: {
    readonly failedIndices: readonly number[];
    readonly uncached: readonly UncachedOcrEntry[];
    readonly working: OcrWorkingEntry[];
    readonly preferredProfileId: string;
    readonly sourceLang: string;
    readonly targetLang: string;
    readonly signal: AbortSignal;
  },
): Promise<void> {
  const { failedIndices, uncached, working, preferredProfileId, sourceLang, targetLang, signal } =
    params;
  if (failedIndices.length === 0 || signal.aborted) return;

  const online = await deps.host.profiles
    .list({ onlineOnly: true })
    .catch((): PluginProfileSummary[] => []);
  const fallbackProfile =
    online.find((p) => p.id === preferredProfileId && p.online && p.supportsAgentBrowser) ??
    online.find((p) => p.online && p.supportsAgentBrowser && p.readyForTasks) ??
    online.find((p) => p.online && p.supportsAgentBrowser);
  if (!fallbackProfile) return;

  const resv = await deps.host.workboard.tryReserve([fallbackProfile.id]);
  if (!resv.reservedIds.includes(fallbackProfile.id)) return;

  try {
    const failedFetched = failedIndices
      .map((idx) => uncached[idx]?.fetched)
      .filter((item): item is FetchedImage => Boolean(item));
    const cdpOutputs = await withMaterializedTempImages(
      deps.host.dataDir,
      failedFetched,
      async (materialized, tempPaths) => {
        return await deps.tabManager.withSession(
          {
            profileId: fallbackProfile.id,
            providerId: 'google-translate',
            files: tempPaths,
            signal,
            purpose: 'chrome-ocr-translate:ocr-image-fallback',
          },
          async (fallbackSession) => {
            const outputs = await deps.providers['google-translate'].ocrImages({
              session: fallbackSession,
              items: materialized,
              sourceLang,
              targetLang,
            });
            deps.syncWorkerBatchOutcome(fallbackProfile.id, 'google-translate', outputs, {
              tabId: fallbackSession.tabId,
              url: fallbackSession.page.url(),
            });
            return outputs;
          },
        );
      },
    );
    for (let j = 0; j < failedIndices.length; j += 1) {
      const targetIdx = failedIndices[j];
      const cdpOut = cdpOutputs[j];
      if (targetIdx === undefined || !cdpOut) continue;
      if (cdpOut.status === 'VERIFICATION_REQUIRED' || cdpOut.status === 'OK') {
        working[targetIdx] = {
          usedProvider: 'google-translate',
          output: cdpOut,
        };
      }
    }
  } finally {
    deps.host.workboard.releaseReservation([fallbackProfile.id]);
  }
}

function isConfirmedNoTextOutput(out: ProviderOcrOutputItem | undefined): boolean {
  return Boolean(out && out.status === 'OK' && out.outcomeKind === 'NO_TEXT');
}

function collectFailedWorkingIndices(working: readonly OcrWorkingEntry[]): number[] {
  const indices: number[] = [];
  for (let idx = 0; idx < working.length; idx += 1) {
    const out = working[idx]?.output;
    if (isConfirmedNoTextOutput(out)) continue;
    if (!out || out.status === 'FAILED' || (!out.ocrText.trim() && !out.translatedText.trim())) {
      indices.push(idx);
    }
  }
  return indices;
}

async function runMultiCarrierLensPullQueue(
  deps: OcrBatchRunnerDeps,
  input: RunOcrBatchInput,
): Promise<RunOcrBatchOutcome> {
  const { slots, uncached, sourceLang, targetLang, bypassCache, strictLensOnly } = input;
  const provider = deps.providers['google-lens'];
  const working: OcrWorkingEntry[] = uncached.map(() => ({
    usedProvider: 'google-lens' as ProviderId,
    output: undefined,
  }));
  const queue: number[] = uncached.map((_, idx) => idx);
  const requeuedOnce = new Set<number>();
  let activeWorkers = slots.length;
  let cacheMutated = false;

  const batchSignal = input.callerSignal
    ? AbortSignal.any([deps.host.signal, input.callerSignal])
    : deps.host.signal;

  const perImageTimeoutMs = Math.max(
    50,
    Math.trunc(input.perImageTimeoutMs ?? LENS_SINGLE_IMAGE_TIMEOUT_MS),
  );
  const sessionGuardSlackMs = Math.max(
    50,
    Math.trunc(input.sessionGuardSlackMs ?? LENS_SESSION_GUARD_SLACK_MS),
  );
  const maxSlotSessionMs = sessionGuardSlackMs + Math.max(1, uncached.length) * perImageTimeoutMs;

  await withMaterializedTempImages(
    deps.host.dataDir,
    uncached.map((u) => u.fetched),
    async (materialized, tempPaths) => {
      await Promise.allSettled(
        slots.map(async (slot) => {
          let currentWorkIdx: number | undefined;
          let carrierConsecutiveFailed = 0;
          try {
            await runWithAbortableTimeout(
              () =>
                deps.tabManager.withSession(
                  {
                    profileId: slot.profileId,
                    providerId: 'google-lens',
                    files: tempPaths,
                    signal: slot.controller.signal,
                    purpose: 'chrome-ocr-translate:ocr-image',
                  },
                  async (session) => {
                    while (!slot.controller.signal.aborted) {
                      const workIdx = queue.shift();
                      if (workIdx === undefined) break;
                      currentWorkIdx = workIdx;
                      const item = materialized[workIdx];
                      if (!item) {
                        currentWorkIdx = undefined;
                        continue;
                      }
                      const outputs = await runWithAbortableTimeout(
                        () =>
                          provider.ocrImages({
                            session,
                            items: [item],
                            sourceLang,
                            targetLang,
                            ...(input.skipTranslation !== undefined
                              ? { skipTranslation: input.skipTranslation }
                              : {}),
                            onTrace: (event, data) => {
                              deps.host.log('INFO', event, { profileId: slot.profileId, data });
                            },
                          }),
                        perImageTimeoutMs,
                        'LENS_SINGLE_IMAGE_TIMEOUT',
                        slot.controller.signal,
                      );
                      const firstOut = outputs[0];
                      if (
                        firstOut?.status === 'FAILED' &&
                        isFatalCarrierDetachError(firstOut.error)
                      ) {
                        throw Error(firstOut.error || 'KERNEL_DEBUGGER_DETACHED');
                      }
                      working[workIdx] = {
                        usedProvider: 'google-lens',
                        output: firstOut,
                      };
                      currentWorkIdx = undefined;
                      slot.touchProgress?.();
                      deps.syncWorkerBatchOutcome(slot.profileId, 'google-lens', outputs, {
                        tabId: session.tabId,
                        url: session.page.url(),
                      });
                      if (firstOut?.status === 'VERIFICATION_REQUIRED') {
                        break;
                      }
                      if (firstOut?.status === 'OK') {
                        // Both TEXT_FOUND and confirmed NO_TEXT reset fault counter; NO_TEXT never trips circuit breaker.
                        carrierConsecutiveFailed = 0;
                      } else {
                        carrierConsecutiveFailed += 1;
                        if (
                          carrierConsecutiveFailed >= LENS_CARRIER_CONSECUTIVE_FAILURE_LIMIT &&
                          queue.length > 0
                        ) {
                          deps.host.log('WARN', 'OCR_CARRIER_CIRCUIT_OPEN', {
                            profileId: slot.profileId,
                            data: {
                              consecutiveFailed: carrierConsecutiveFailed,
                              remainingQueue: queue.length,
                            },
                          });
                          break;
                        }
                      }
                    }
                  },
                ),
              maxSlotSessionMs,
              'LENS_SESSION_TIMEOUT',
              slot.controller.signal,
            );
          } catch (err) {
            const code = classifyPluginErrorCode(err);
            const msg = errorMessageOf(err, 'OCR_SESSION_FAILED');
            const fatalDetach = isFatalCarrierDetachError(err);
            if (fatalDetach) {
              slot.markDetached?.();
              if (!slot.controller.signal.aborted) {
                slot.controller.abort(err);
              }
              deps.host.log('WARN', 'OCR_CARRIER_CIRCUIT_OPEN', {
                profileId: slot.profileId,
                reason: msg,
                data: {
                  fatalDetach: true,
                  remainingQueue: queue.length,
                },
              });
            }
            if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED' || fatalDetach) {
              deps.syncServiceStatus({
                profileId: slot.profileId,
                serviceId: 'google-lens',
                status: 'error',
                errorCode:
                  code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED'
                    ? code
                    : 'BUSINESS_ERROR',
                message: msg,
              });
            }
            deps.host.log('WARN', 'OCR_CARRIER_FAILED', {
              profileId: slot.profileId,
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
        }),
      );
      // If all carriers tripped before draining queue, mark remaining uncached items cleanly FAILED
      for (let idx = 0; idx < working.length; idx += 1) {
        if (!working[idx]?.output) {
          const entry = uncached[idx];
          if (entry) {
            working[idx] = {
              usedProvider: 'google-lens',
              output: {
                source: entry.fetched.source,
                status: 'FAILED',
                ocrText: '',
                translatedText: '',
                detectedLang: '',
                error: 'OCR_ALL_CARRIERS_EXHAUSTED: 所有 Lens 载体均超时或断连熔断',
              },
            };
          }
        }
      }
    },
  );

  // Release Lens carrier reservations before any fallback translate calls
  for (const slot of slots) {
    slot.release();
  }

  const anyBlocked = working.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
  if (
    !anyBlocked &&
    !input.skipTranslation &&
    input.autoFallbackToTranslate &&
    !batchSignal.aborted
  ) {
    const failedIndices = collectFailedWorkingIndices(working);
    if (failedIndices.length > 0) {
      await runWorkerTranslateOcrFallback(deps, {
        fallbackIndices: failedIndices,
        uncached,
        working,
        preferredProfileId: slots[0]?.profileId,
        sourceLang,
        targetLang,
        signal: batchSignal,
      }).catch(() => {});

      const stillBlocked = working.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
      const stillFailed = stillBlocked ? [] : collectFailedWorkingIndices(working);
      if (stillFailed.length > 0 && slots[0]) {
        await runCdpTranslateOcrFallback(deps, {
          failedIndices: stillFailed,
          uncached,
          working,
          preferredProfileId: slots[0].profileId,
          sourceLang,
          targetLang,
          signal: batchSignal,
        }).catch(() => {});
      }
    }
  }

  if (!batchSignal.aborted && slots[0] && !input.skipTranslation) {
    const transCached = await deps.translateOcrTextsViaLegacyOrWorker({
      fallbackProfileId: slots[0].profileId,
      working,
      sourceLang,
      targetLang,
      bypassCache,
      defaultProviderId: 'google-lens',
      strictLensOnly,
      allowTranslateFallback: input.autoFallbackToTranslate,
      signal: batchSignal,
    });
    if (transCached) cacheMutated = true;
  }

  return { working, cacheMutated };
}

async function runMultiCarrierTranslateWorkerPool(
  deps: OcrBatchRunnerDeps,
  input: RunOcrBatchInput,
): Promise<RunOcrBatchOutcome> {
  const { slots, uncached, sourceLang, targetLang, bypassCache, strictLensOnly } = input;
  const working: OcrWorkingEntry[] = uncached.map(() => ({
    usedProvider: 'google-translate' as ProviderId,
    output: undefined,
  }));
  const queue: number[] = uncached.map((_, idx) => idx);
  const batchSignal = input.callerSignal
    ? AbortSignal.any([deps.host.signal, input.callerSignal])
    : deps.host.signal;

  await Promise.allSettled(
    slots.map(async (slot) => {
      while (!slot.controller.signal.aborted) {
        const workIdx = queue.shift();
        if (workIdx === undefined) break;
        const entry = uncached[workIdx];
        if (!entry) continue;
        try {
          const workerOcr = await deps.workerClient.ocrImages({
            profileId: slot.profileId,
            items: [entry.fetched],
            sourceLang,
            targetLang,
            signal: slot.controller.signal,
          });
          const out = workerOcr.outputs[0];
          working[workIdx] = { usedProvider: 'google-translate', output: out };
          deps.syncWorkerBatchOutcome(
            slot.profileId,
            'google-translate',
            workerOcr.outputs,
            workerOcr,
          );
          if (out?.status === 'VERIFICATION_REQUIRED') {
            break;
          }
        } catch (err) {
          const code = classifyPluginErrorCode(err);
          const msg = errorMessageOf(err, 'WORKER_OCR_FAILED');
          if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED') {
            const meta = deps.workerClient.getTrackedTab(slot.profileId);
            deps.syncServiceStatus({
              profileId: slot.profileId,
              serviceId: 'google-translate',
              status: 'error',
              errorCode: code,
              message: msg,
              ...(meta ? { tabId: meta.tabId, url: meta.url } : {}),
            });
          }
          working[workIdx] = {
            usedProvider: 'google-translate',
            output: {
              source: entry.fetched.source,
              status: code === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'FAILED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            },
          };
          if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED') {
            break;
          }
        }
      }
    }),
  );

  let cacheMutated = false;
  const workerBlocked = working.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
  if (!workerBlocked && !batchSignal.aborted && slots[0]) {
    const failedIndices = collectFailedWorkingIndices(working);
    if (failedIndices.length > 0) {
      await runCdpTranslateOcrFallback(deps, {
        failedIndices,
        uncached,
        working,
        preferredProfileId: slots[0].profileId,
        sourceLang,
        targetLang,
        signal: batchSignal,
      }).catch(() => {});
    }
    if (!input.skipTranslation) {
      const transCached = await deps.translateOcrTextsViaLegacyOrWorker({
        fallbackProfileId: slots[0].profileId,
        working,
        sourceLang,
        targetLang,
        bypassCache,
        defaultProviderId: 'google-translate',
        strictLensOnly,
        signal: batchSignal,
      });
      if (transCached) cacheMutated = true;
    }
  }

  return { working, cacheMutated };
}

export async function executeOcrBatchWithSlots(
  deps: OcrBatchRunnerDeps,
  input: RunOcrBatchInput,
): Promise<RunOcrBatchOutcome> {
  const {
    slots,
    uncached,
    effectiveProviderId,
    sourceLang,
    targetLang,
    bypassCache,
    strictLensOnly,
    autoFallbackToTranslate,
  } = input;

  if (
    effectiveProviderId === 'google-lens' &&
    deps.lensWorkerClient &&
    slots.length > 0 &&
    slots.every((s) => s.mode === 'worker')
  ) {
    const lensWorkerClient = deps.lensWorkerClient;
    return await runMultiCarrierLensWorkerPool(
      {
        host: deps.host,
        lensWorkerClient,
        ...(deps.reserveLegacyLensSlots
          ? { reserveLegacyLensSlots: deps.reserveLegacyLensSlots }
          : {}),
        syncWorkerBatchOutcome: deps.syncWorkerBatchOutcome,
        syncServiceStatus: deps.syncServiceStatus,
        runWithTimeout: runWithAbortableTimeout,
        isFatalDetachError: isFatalCarrierDetachError,
        runLegacyLensPullQueue: (overrideSlots, overrideUncached) =>
          runMultiCarrierLensPullQueue(deps, {
            ...input,
            slots: overrideSlots as ExecutionSlot[],
            uncached: overrideUncached,
          }),
        runTranslateFallbacks: async ({
          working: resolvedWorking,
          fallbackProfileId,
          batchSignal,
        }) => {
          let mutated = false;
          if (autoFallbackToTranslate) {
            const failedIndices = collectFailedWorkingIndices(resolvedWorking);
            if (failedIndices.length > 0) {
              await runWorkerTranslateOcrFallback(deps, {
                fallbackIndices: failedIndices,
                uncached,
                working: resolvedWorking,
                preferredProfileId: fallbackProfileId,
                sourceLang,
                targetLang,
                signal: batchSignal,
              }).catch(() => {});
              const stillBlocked = resolvedWorking.some(
                (w) => w.output?.status === 'VERIFICATION_REQUIRED',
              );
              const stillFailed = stillBlocked ? [] : collectFailedWorkingIndices(resolvedWorking);
              if (stillFailed.length > 0 && fallbackProfileId) {
                await runCdpTranslateOcrFallback(deps, {
                  failedIndices: stillFailed,
                  uncached,
                  working: resolvedWorking,
                  preferredProfileId: fallbackProfileId,
                  sourceLang,
                  targetLang,
                  signal: batchSignal,
                }).catch(() => {});
              }
            }
          }
          if (fallbackProfileId) {
            const transCached = await deps.translateOcrTextsViaLegacyOrWorker({
              fallbackProfileId,
              working: resolvedWorking,
              sourceLang,
              targetLang,
              bypassCache,
              defaultProviderId: 'google-lens',
              strictLensOnly,
              allowTranslateFallback: autoFallbackToTranslate,
              signal: batchSignal,
            });
            if (transCached) mutated = true;
          }
          return mutated;
        },
      },
      {
        slots,
        uncached,
        ...(input.preferredProfileId ? { preferredProfileId: input.preferredProfileId } : {}),
        ...(input.skipTranslation !== undefined ? { skipTranslation: input.skipTranslation } : {}),
        ...(input.callerSignal ? { callerSignal: input.callerSignal } : {}),
        ...(input.perImageTimeoutMs !== undefined
          ? { perImageTimeoutMs: input.perImageTimeoutMs }
          : {}),
      },
    );
  }
  if (
    (slots.length > 1 || input.skipTranslation === true) &&
    effectiveProviderId === 'google-lens'
  ) {
    return await runMultiCarrierLensPullQueue(deps, input);
  }
  if (
    slots.length > 1 &&
    effectiveProviderId === 'google-translate' &&
    slots.every((s) => s.mode === 'worker')
  ) {
    return await runMultiCarrierTranslateWorkerPool(deps, input);
  }

  const slot = slots[0];
  if (!slot) {
    return { working: [], cacheMutated: false };
  }
  const batchSignal = input.callerSignal
    ? AbortSignal.any([deps.host.signal, input.callerSignal])
    : deps.host.signal;

  let cacheMutated = false;
  const provider = deps.providers[effectiveProviderId];

  if (slot.mode === 'worker' && effectiveProviderId === 'google-translate') {
    const workerOcr = await deps.workerClient.ocrImages({
      profileId: slot.profileId,
      items: uncached.map((u) => u.fetched),
      sourceLang,
      targetLang,
      signal: slot.controller.signal,
    });
    const working: OcrWorkingEntry[] = uncached.map((_, idx) => ({
      usedProvider: 'google-translate' as ProviderId,
      output: workerOcr.outputs[idx],
    }));
    deps.syncWorkerBatchOutcome(slot.profileId, 'google-translate', workerOcr.outputs, workerOcr);

    const workerBlocked = working.some((w) => w.output?.status === 'VERIFICATION_REQUIRED');
    const workerFailedIndices = workerBlocked ? [] : collectFailedWorkingIndices(working);
    if (workerFailedIndices.length > 0) {
      await runCdpTranslateOcrFallback(deps, {
        failedIndices: workerFailedIndices,
        uncached,
        working,
        preferredProfileId: slot.profileId,
        sourceLang,
        targetLang,
        signal: slot.controller.signal,
      });
    }
    if (!input.skipTranslation) {
      const transCached = await deps.translateOcrTextsViaLegacyOrWorker({
        fallbackProfileId: slot.profileId,
        working,
        sourceLang,
        targetLang,
        bypassCache,
        defaultProviderId: effectiveProviderId,
        strictLensOnly,
        signal: slot.controller.signal,
      });
      if (transCached) cacheMutated = true;
    }
    return { working, cacheMutated };
  }

  const working = await withMaterializedTempImages(
    deps.host.dataDir,
    uncached.map((u) => u.fetched),
    async (materialized, tempPaths) => {
      const localWorking: OcrWorkingEntry[] = materialized.map(() => ({
        usedProvider: effectiveProviderId,
        output: undefined,
      }));
      let sessionClosedCleanly = false;

      const perImageTimeoutMs = Math.max(
        50,
        Math.trunc(input.perImageTimeoutMs ?? LENS_SINGLE_IMAGE_TIMEOUT_MS),
      );
      const sessionGuardSlackMs = Math.max(
        50,
        Math.trunc(input.sessionGuardSlackMs ?? LENS_SESSION_GUARD_SLACK_MS),
      );
      const singleSessionTimeoutMs =
        sessionGuardSlackMs + Math.max(1, materialized.length) * perImageTimeoutMs;

      try {
        await runWithAbortableTimeout(
          () =>
            deps.tabManager.withSession(
              {
                profileId: slot.profileId,
                providerId: effectiveProviderId,
                files: tempPaths,
                signal: slot.controller.signal,
                purpose: 'chrome-ocr-translate:ocr-image',
              },
              async (session) => {
                const primaryOutputs: ProviderOcrOutputItem[] = [];
                if (effectiveProviderId === 'google-lens') {
                  for (let idx = 0; idx < materialized.length; idx += 1) {
                    const item = materialized[idx];
                    if (!item) continue;
                    const singleOut = await runWithAbortableTimeout(
                      () =>
                        provider.ocrImages({
                          session,
                          items: [item],
                          sourceLang,
                          targetLang,
                          ...(input.skipTranslation !== undefined
                            ? { skipTranslation: input.skipTranslation }
                            : {}),
                          onTrace: (event, data) => {
                            deps.host.log('INFO', event, { profileId: slot.profileId, data });
                          },
                        }),
                      perImageTimeoutMs,
                      'LENS_SINGLE_IMAGE_TIMEOUT',
                      slot.controller.signal,
                    );
                    const first = singleOut[0];
                    if (first?.status === 'FAILED' && isFatalCarrierDetachError(first.error)) {
                      throw Error(first.error || 'KERNEL_DEBUGGER_DETACHED');
                    }
                    if (first) {
                      primaryOutputs.push(first);
                      localWorking[idx] = {
                        usedProvider: effectiveProviderId,
                        output: first,
                      };
                    }
                    slot.touchProgress?.();
                    if (first?.status === 'VERIFICATION_REQUIRED') break;
                  }
                } else {
                  const batchOuts = await runWithAbortableTimeout(
                    () =>
                      provider.ocrImages({
                        session,
                        items: materialized,
                        sourceLang,
                        targetLang,
                        ...(input.skipTranslation !== undefined
                          ? { skipTranslation: input.skipTranslation }
                          : {}),
                        onTrace: (event, data) => {
                          deps.host.log('INFO', event, { profileId: slot.profileId, data });
                        },
                      }),
                    singleSessionTimeoutMs,
                    'LENS_SESSION_TIMEOUT',
                    slot.controller.signal,
                  );
                  for (let idx = 0; idx < materialized.length; idx += 1) {
                    const out = batchOuts[idx];
                    if (out) primaryOutputs.push(out);
                    localWorking[idx] = {
                      usedProvider: effectiveProviderId,
                      output: out,
                    };
                  }
                }

                deps.syncWorkerBatchOutcome(slot.profileId, effectiveProviderId, primaryOutputs, {
                  tabId: session.tabId,
                  url: session.page.url(),
                });

                const primaryBlocked = localWorking.some(
                  (w) => w.output?.status === 'VERIFICATION_REQUIRED',
                );
                if (!primaryBlocked && !input.skipTranslation && autoFallbackToTranslate) {
                  const fallbackIndices = collectFailedWorkingIndices(localWorking);
                  if (fallbackIndices.length > 0) {
                    await runWorkerTranslateOcrFallback(deps, {
                      fallbackIndices,
                      uncached,
                      working: localWorking,
                      preferredProfileId: slot.profileId,
                      sourceLang,
                      targetLang,
                      signal: slot.controller.signal,
                    }).catch(() => {});

                    const workerFallbackBlocked = localWorking.some(
                      (w) => w.output?.status === 'VERIFICATION_REQUIRED',
                    );
                    const cdpFallbackIndices = workerFallbackBlocked
                      ? []
                      : fallbackIndices.filter((idx) => {
                          const out = localWorking[idx]?.output;
                          return (
                            !out ||
                            out.status === 'FAILED' ||
                            (!out.ocrText.trim() && !out.translatedText.trim())
                          );
                        });

                    if (cdpFallbackIndices.length > 0) {
                      const fallbackItems = cdpFallbackIndices
                        .map((idx) => materialized[idx])
                        .filter((item): item is (typeof materialized)[number] => Boolean(item));
                      try {
                        const cdpOutputs = await deps.providers['google-translate'].ocrImages({
                          session,
                          items: fallbackItems,
                          sourceLang,
                          targetLang,
                        });
                        for (let j = 0; j < cdpFallbackIndices.length; j += 1) {
                          const targetIdx = cdpFallbackIndices[j];
                          const fbOut = cdpOutputs[j];
                          if (targetIdx === undefined || !fbOut) continue;
                          if (fbOut.status === 'VERIFICATION_REQUIRED' || fbOut.status === 'OK') {
                            localWorking[targetIdx] = {
                              usedProvider: 'google-translate',
                              output: fbOut,
                            };
                          }
                        }
                      } finally {
                        if (effectiveProviderId === 'google-lens' && session.reusedExistingTab) {
                          await session.page
                            .goto(provider.buildInitialOcrUrl(sourceLang, targetLang), {
                              waitUntil: 'domcontentloaded',
                              timeout: 15_000,
                            })
                            .catch(() => {});
                        }
                      }
                    }
                  }
                }

                if (!input.skipTranslation) {
                  const transCached = await deps.translateOcrTextsViaLegacyOrWorker({
                    session,
                    fallbackProfileId: slot.profileId,
                    working: localWorking,
                    sourceLang,
                    targetLang,
                    bypassCache,
                    defaultProviderId: effectiveProviderId,
                    strictLensOnly,
                    allowTranslateFallback: autoFallbackToTranslate,
                    signal: slot.controller.signal,
                  });
                  if (transCached) cacheMutated = true;
                }
                sessionClosedCleanly = true;
              },
            ),
          singleSessionTimeoutMs,
          'LENS_SESSION_TIMEOUT',
          slot.controller.signal,
        );
      } catch (err) {
        const code = classifyPluginErrorCode(err);
        const msg = errorMessageOf(err, 'OCR_SESSION_FAILED');
        const fatalDetach = isFatalCarrierDetachError(err);
        if (fatalDetach) {
          slot.markDetached?.();
          if (!slot.controller.signal.aborted) {
            slot.controller.abort(err);
          }
          deps.host.log('WARN', 'OCR_CARRIER_CIRCUIT_OPEN', {
            profileId: slot.profileId,
            reason: msg,
            data: { fatalDetach: true },
          });
        }
        if (code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED' || fatalDetach) {
          deps.syncServiceStatus({
            profileId: slot.profileId,
            serviceId: effectiveProviderId,
            status: 'error',
            errorCode:
              code === 'VERIFICATION_REQUIRED' || code === 'LOGIN_REQUIRED'
                ? code
                : 'BUSINESS_ERROR',
            message: msg,
          });
        }
        deps.host.log('WARN', 'OCR_CARRIER_FAILED', {
          profileId: slot.profileId,
          reason: msg,
        });
        for (let idx = 0; idx < materialized.length; idx += 1) {
          if (!localWorking[idx]?.output) {
            const entry = uncached[idx];
            if (entry) {
              localWorking[idx] = {
                usedProvider: effectiveProviderId,
                output: {
                  source: entry.fetched.source,
                  status: code === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'FAILED',
                  ocrText: '',
                  translatedText: '',
                  detectedLang: '',
                  error: msg,
                },
              };
            }
          }
        }
      }

      if (!sessionClosedCleanly) {
        slot.release();
        const primaryBlocked = localWorking.some(
          (w) => w.output?.status === 'VERIFICATION_REQUIRED',
        );
        if (
          !primaryBlocked &&
          !input.skipTranslation &&
          autoFallbackToTranslate &&
          !batchSignal.aborted
        ) {
          const fallbackIndices = collectFailedWorkingIndices(localWorking);
          if (fallbackIndices.length > 0) {
            await runWorkerTranslateOcrFallback(deps, {
              fallbackIndices,
              uncached,
              working: localWorking,
              preferredProfileId: slot.profileId,
              sourceLang,
              targetLang,
              signal: batchSignal,
            }).catch(() => {});

            const stillBlocked = localWorking.some(
              (w) => w.output?.status === 'VERIFICATION_REQUIRED',
            );
            const stillFailed = stillBlocked ? [] : collectFailedWorkingIndices(localWorking);
            if (stillFailed.length > 0) {
              await runCdpTranslateOcrFallback(deps, {
                failedIndices: stillFailed,
                uncached,
                working: localWorking,
                preferredProfileId: slot.profileId,
                sourceLang,
                targetLang,
                signal: batchSignal,
              }).catch(() => {});
            }
          }
          const transCached = await deps
            .translateOcrTextsViaLegacyOrWorker({
              fallbackProfileId: slot.profileId,
              working: localWorking,
              sourceLang,
              targetLang,
              bypassCache,
              defaultProviderId: effectiveProviderId,
              strictLensOnly,
              allowTranslateFallback: autoFallbackToTranslate,
              signal: batchSignal,
            })
            .catch(() => false);
          if (transCached) cacheMutated = true;
        }
      }

      return localWorking;
    },
  );

  return { working, cacheMutated };
}

export function commitOcrOutputsToResults(params: {
  readonly cacheStore: OcrCacheStore;
  readonly uncached: readonly UncachedOcrEntry[];
  readonly resolvedOutputs: readonly OcrWorkingEntry[];
  readonly results: Array<OcrItemResult | null>;
  readonly providerId: ProviderId;
  readonly effectiveProviderId: ProviderId;
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly cacheTargetLang?: string;
  readonly strictLensOnly: boolean;
  readonly skipTranslation?: boolean;
}): boolean {
  const {
    cacheStore,
    uncached,
    resolvedOutputs,
    results,
    providerId,
    effectiveProviderId,
    sourceLang,
    targetLang,
    cacheTargetLang = targetLang,
    strictLensOnly,
    skipTranslation = false,
  } = params;
  let cacheMutated = false;

  for (let idx = 0; idx < uncached.length; idx += 1) {
    const entry = uncached[idx];
    if (!entry) continue;
    const resolved = resolvedOutputs[idx];
    const output = resolved?.output;
    const usedProvider = resolved?.usedProvider ?? effectiveProviderId;
    if (!output) {
      results[entry.index] = {
        source: entry.fetched.source,
        status: 'FAILED',
        ocrText: '',
        translatedText: '',
        detectedLang: '',
        provider: usedProvider,
        targetLang,
        contentHash: entry.fetched.contentHash,
        cached: false,
        error: 'OCR 执行未返回对应条目结果',
      };
      continue;
    }
    const finalTranslatedText = skipTranslation ? '' : output.translatedText;
    if (output.status === 'OK') {
      cacheStore.put({
        kind: 'ocr',
        contentHash: entry.fetched.contentHash,
        sourceLang,
        targetLang: cacheTargetLang,
        provider: usedProvider,
        sourcePreview: entry.fetched.sourcePreview,
        ocrText: output.ocrText,
        translatedText: finalTranslatedText,
        detectedLang: output.detectedLang,
      });
      if (usedProvider !== providerId && !strictLensOnly && !skipTranslation) {
        cacheStore.put({
          kind: 'ocr',
          contentHash: entry.fetched.contentHash,
          sourceLang,
          targetLang: cacheTargetLang,
          provider: providerId,
          sourcePreview: entry.fetched.sourcePreview,
          ocrText: output.ocrText,
          translatedText: finalTranslatedText,
          detectedLang: output.detectedLang,
        });
      }
      cacheMutated = true;
    }
    const derivedOutcomeKind =
      output.outcomeKind ??
      (output.status === 'VERIFICATION_REQUIRED'
        ? 'VERIFICATION_REQUIRED'
        : output.status === 'OK'
          ? output.ocrText.trim() || finalTranslatedText.trim()
            ? 'TEXT_FOUND'
            : 'NO_TEXT'
          : 'ENGINE_ERROR');
    results[entry.index] = {
      source: entry.fetched.source,
      status: output.status,
      outcomeKind: derivedOutcomeKind,
      ocrText: output.ocrText,
      translatedText: finalTranslatedText,
      detectedLang: output.detectedLang,
      provider: usedProvider,
      targetLang,
      contentHash: entry.fetched.contentHash,
      cached: false,
      ...(output.error ? { error: output.error } : {}),
    };
  }
  return cacheMutated;
}
