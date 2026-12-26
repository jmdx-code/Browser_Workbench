import type {
  BrowserServiceId,
  BrowserServiceMatrixBrowser,
  BrowserServiceMatrixSnapshot,
} from '../../../src/shared/plugin-sdk.js';
import type { AudioTranslationEngine, PlatformId, TextTranslationEngine } from './types.js';

export type PreflightEntryKind =
  | 'legacy-quick'
  | 'legacy-directory'
  | 'legacy-backfill'
  | 'library-single-update'
  | 'library-quick-import'
  | 'library-backfill-2b'
  | 'library-instant-crawl';

export type PreflightGapSeverity = 'required' | 'optional' | 'ready';

export interface PreflightServiceGap {
  readonly serviceId: BrowserServiceId;
  readonly label: string;
  readonly severity: PreflightGapSeverity;
  readonly configuredSeverity: 'required' | 'optional';
  readonly readyCount: number;
  readonly onlineEnabledCount: number;
  readonly consequence: string;
  readonly reason: string;
}

export interface ServicePreflightInput {
  readonly entryKind: PreflightEntryKind;
  readonly title?: string;
  readonly subtitle?: string;
  readonly platforms?: readonly PlatformId[];
  readonly skipPlatforms?: boolean;
  readonly ocrEnabled?: boolean;
  readonly ocrRequired?: boolean;
  readonly translateEnabled?: boolean;
  readonly textTranslationEngine?: TextTranslationEngine;
  readonly translationRequired?: boolean;
  readonly audioEnabled?: boolean;
  readonly audioTranslateEnabled?: boolean;
  readonly audioTranslationEngine?: AudioTranslationEngine;
  readonly audioRequired?: boolean;
  readonly audioProvider?: string;
  readonly translationProvider?: string;
  readonly ocrProvider?: string;
  readonly audioActive?: boolean;
  readonly translationActive?: boolean;
  readonly ocrActive?: boolean;
  readonly backfillHasNonAudioFields?: boolean;
  readonly backfillFieldKeys?: readonly string[];
  readonly snapshot?: BrowserServiceMatrixSnapshot | null;
}

export interface ServicePreflightResult {
  readonly ok: boolean;
  readonly hasBlockingGaps: boolean;
  readonly hasOptionalGaps: boolean;
  readonly items: readonly PreflightServiceGap[];
  readonly missingRequired: readonly PreflightServiceGap[];
  readonly missingOptional: readonly PreflightServiceGap[];
  readonly neededServices: readonly BrowserServiceId[];
  readonly snapshot: BrowserServiceMatrixSnapshot;
}

export interface PreflightModalLaunchContext {
  readonly input: ServicePreflightInput;
  readonly result: ServicePreflightResult;
  readonly title: string;
  readonly subtitle: string;
  readonly servicesNeeded: readonly BrowserServiceId[];
  readonly onConfirm: () => void | Promise<void>;
}

export interface RunWithServicePreflightOptions extends Omit<ServicePreflightInput, 'snapshot'> {
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onOpenPreflight: (context: PreflightModalLaunchContext) => void;
  readonly onProceed: () => void | Promise<void>;
}

export interface RunWithServicePreflightOutcome {
  readonly proceeded: boolean;
  readonly intercepted: boolean;
  readonly result: ServicePreflightResult | null;
}

interface PlannedServiceCheck {
  readonly serviceId: BrowserServiceId;
  readonly label: string;
  configuredSeverity: 'required' | 'optional';
  readonly reasons: string[];
  readonly consequences: string[];
}

const EMPTY_SNAPSHOT: BrowserServiceMatrixSnapshot = {
  browsers: [],
  updatedAtMs: 0,
};

const PLATFORM_LABELS: Readonly<Record<PlatformId, string>> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  youtube: 'YouTube',
  tiktok: 'TikTok',
};

const ENTRY_TITLES: Readonly<Record<PreflightEntryKind, string>> = {
  'legacy-quick': '即时采集 · 启动前服务体检',
  'legacy-directory': '目录批量采集 · 启动前服务体检',
  'legacy-backfill': '贴文精准回填 · 启动前服务体检',
  'library-single-update': '单页更新 / 导新 · 启动前服务体检',
  'library-quick-import': '常导组批量导新 · 启动前服务体检',
  'library-backfill-2b': '行级补齐 2B · 启动前服务体检',
  'library-instant-crawl': '即时采链接 · 启动前服务体检',
};

function isSimChannel(provider?: string): boolean {
  return typeof provider === 'string' && provider.trim().startsWith('sim_');
}

function countServiceNodes(
  snapshot: BrowserServiceMatrixSnapshot,
  serviceId: BrowserServiceId,
): { readonly readyCount: number; readonly onlineEnabledCount: number } {
  const key = String(serviceId);
  let readyCount = 0;
  let onlineEnabledCount = 0;
  for (const b of snapshot.browsers) {
    if (!b.online) continue;
    const entry = b.services[key];
    if (entry?.enabled) onlineEnabledCount += 1;
    if (entry?.status === 'ready') readyCount += 1;
  }
  return { readyCount, onlineEnabledCount };
}

function upsertPlannedCheck(
  map: Map<string, PlannedServiceCheck>,
  serviceId: BrowserServiceId,
  label: string,
  severity: 'required' | 'optional',
  reason: string,
  consequence: string,
): void {
  const key = String(serviceId);
  const existing = map.get(key);
  if (existing) {
    if (severity === 'required') {
      existing.configuredSeverity = 'required';
    }
    if (reason && !existing.reasons.includes(reason)) {
      existing.reasons.push(reason);
    }
    if (consequence && !existing.consequences.includes(consequence)) {
      existing.consequences.push(consequence);
    }
    return;
  }
  map.set(key, {
    serviceId,
    label,
    configuredSeverity: severity,
    reasons: [reason],
    consequences: [consequence],
  });
}

function resolveBackfillInference(input: ServicePreflightInput): {
  readonly needPlatforms: boolean;
  readonly ocrEnabled: boolean;
  readonly translateEnabled: boolean;
  readonly audioEnabled: boolean;
} {
  const keys = input.backfillFieldKeys;
  if (!Array.isArray(keys) || keys.length === 0) {
    const isPureAudio = input.backfillHasNonAudioFields === false;
    return {
      needPlatforms: !isPureAudio,
      ocrEnabled: Boolean(input.ocrEnabled),
      translateEnabled: Boolean(input.translateEnabled),
      audioEnabled: Boolean(input.audioEnabled),
    };
  }
  const hasAudioKey = keys.some((k) => k === 'audioText' || k === 'audioTextTranslated');
  const hasNonAudioKey = keys.some((k) => k !== 'audioText' && k !== 'audioTextTranslated');
  const hasOcrKey = keys.some((k) => k === 'ocrText' || k === 'ocrTextTranslated');
  const hasTransKey = keys.some((k) => k === 'contentTextTranslated' || k === 'ocrTextTranslated');
  const needPlatforms =
    input.backfillHasNonAudioFields !== undefined
      ? input.backfillHasNonAudioFields
      : hasNonAudioKey;

  return {
    needPlatforms,
    ocrEnabled: input.ocrEnabled ?? hasOcrKey,
    translateEnabled: input.translateEnabled ?? hasTransKey,
    audioEnabled: input.audioEnabled ?? hasAudioKey,
  };
}

function buildPlannedChecks(input: ServicePreflightInput): PlannedServiceCheck[] {
  const checks = new Map<string, PlannedServiceCheck>();

  if (input.entryKind === 'library-backfill-2b') {
    const audioActive = input.audioActive ?? Boolean(input.audioProvider);
    if (
      audioActive &&
      input.audioProvider === 'prod_colab_notebooklm' &&
      !isSimChannel(input.audioProvider)
    ) {
      upsertPlannedCheck(
        checks,
        'colab',
        'Colab 音频抽提',
        'required',
        '2B 补齐已选择 prod_colab_notebooklm 实机音频通道，需至少 1 个在线就绪 Colab 节点。',
        '未就绪将无法执行云端音频转录。',
      );
      upsertPlannedCheck(
        checks,
        'notebooklm',
        'NotebookLM 音频转译',
        'required',
        '2B 补齐已选择 prod_colab_notebooklm 实机音频通道，需至少 1 个在线就绪 NotebookLM 节点。',
        '未就绪将无法生成音频转录与译文。',
      );
    }

    const ocrActive = input.ocrActive ?? Boolean(input.ocrProvider);
    if (ocrActive && input.ocrProvider === 'prod_google_lens' && !isSimChannel(input.ocrProvider)) {
      upsertPlannedCheck(
        checks,
        'google-lens',
        'Lens 图片 OCR',
        'required',
        '2B 补齐已选择 prod_google_lens 实机 OCR 通道，需至少 1 个在线就绪 Lens 节点。',
        '未就绪将无法执行图片文字识别。',
      );
    }

    const transActive = input.translationActive ?? Boolean(input.translationProvider);
    if (
      transActive &&
      input.translationProvider === 'prod_ai_studio' &&
      !isSimChannel(input.translationProvider)
    ) {
      upsertPlannedCheck(
        checks,
        'ai-studio',
        'AI Studio 翻译',
        'required',
        '2B 补齐已选择 prod_ai_studio 实机翻译通道，需至少 1 个在线就绪 AI Studio 节点。',
        '未就绪将无法生成中文译文。',
      );
    }

    return [...checks.values()];
  }

  const backfillInferred =
    input.entryKind === 'legacy-backfill'
      ? resolveBackfillInference(input)
      : {
          needPlatforms: true,
          ocrEnabled: Boolean(input.ocrEnabled),
          translateEnabled: Boolean(input.translateEnabled),
          audioEnabled: Boolean(input.audioEnabled),
        };

  const shouldCheckPlatforms = !input.skipPlatforms && backfillInferred.needPlatforms;
  if (shouldCheckPlatforms) {
    const uniquePlatforms = [...new Set(input.platforms ?? [])];
    for (const plat of uniquePlatforms) {
      const platLabel = PLATFORM_LABELS[plat] ?? plat;
      upsertPlannedCheck(
        checks,
        plat,
        `${platLabel} 平台采集`,
        'required',
        `未开启将无法抓取 ${platLabel} 贴文数据，必须至少勾选并就绪 1 个在线载体。`,
        `缺少 ${platLabel} 采集载体将阻塞任务启动。`,
      );
    }
  }

  if (backfillInferred.ocrEnabled) {
    upsertPlannedCheck(
      checks,
      'google-lens',
      'Lens 图片 OCR',
      input.ocrRequired ? 'required' : 'optional',
      '已开启图片 OCR，需在载体矩阵就绪至少 1 个 Google Lens 节点。',
      '未就绪将跳过图片 OCR 识别（OCR 字段留空）。',
    );
  }

  if (backfillInferred.translateEnabled) {
    const textEngine: TextTranslationEngine = input.textTranslationEngine ?? 'ai-studio';
    if (textEngine === 'ai-studio') {
      upsertPlannedCheck(
        checks,
        'ai-studio',
        'AI Studio 正文翻译',
        input.translationRequired ? 'required' : 'optional',
        '当前正文翻译引擎为 AI Studio（已严格禁用 Google 翻译回退）。',
        '未就绪将跳过外文翻译并保留译文空白待补。',
      );
    } else if (textEngine === 'google') {
      upsertPlannedCheck(
        checks,
        'google-translate',
        'Google 翻译',
        input.translationRequired ? 'required' : 'optional',
        '当前正文翻译引擎为 Google 翻译，需就绪至少 1 个 Google 翻译节点。',
        '未就绪将跳过正文翻译。',
      );
    }
  }

  if (backfillInferred.audioEnabled) {
    const audioSev: 'required' | 'optional' = input.audioRequired ? 'required' : 'optional';
    upsertPlannedCheck(
      checks,
      'colab',
      'Colab 音频处理',
      audioSev,
      '已开启视频音频转录，需与 NotebookLM 同时就绪至少 1 个在线 Colab 节点。',
      '未就绪时视频音频转录与翻译将默认留空。',
    );
    upsertPlannedCheck(
      checks,
      'notebooklm',
      'NotebookLM 音频转译',
      audioSev,
      '已开启视频音频转录，需就绪至少 1 个在线 NotebookLM 节点。',
      '未就绪时视频音频转录与翻译将默认留空。',
    );

    if (input.audioTranslateEnabled !== false && input.audioTranslationEngine) {
      if (input.audioTranslationEngine === 'ai-studio') {
        upsertPlannedCheck(
          checks,
          'ai-studio',
          'AI Studio 音频翻译',
          audioSev,
          '音频翻译引擎已选择 AI Studio（禁用 Google 翻译回退）。',
          '未就绪时音频中文译文将留空待补。',
        );
      } else if (input.audioTranslationEngine === 'google') {
        upsertPlannedCheck(
          checks,
          'google-translate',
          'Google 音频翻译',
          audioSev,
          '音频翻译引擎已选择 Google 翻译，需就绪至少 1 个 Google 翻译节点。',
          '未就绪时音频中文译文将留空待补。',
        );
      }
    }
  }

  return [...checks.values()];
}

function finalizePreflightResult(
  gaps: readonly PreflightServiceGap[],
  snapshot: BrowserServiceMatrixSnapshot,
): ServicePreflightResult {
  const missingRequired = gaps.filter((g) => g.severity === 'required');
  const missingOptional = gaps.filter((g) => g.severity === 'optional');
  return {
    ok: missingRequired.length === 0 && missingOptional.length === 0,
    hasBlockingGaps: missingRequired.length > 0,
    hasOptionalGaps: missingOptional.length > 0,
    items: gaps,
    missingRequired,
    missingOptional,
    neededServices: gaps.map((g) => g.serviceId),
    snapshot,
  };
}

export function evaluateServicePreflight(input: ServicePreflightInput): ServicePreflightResult {
  const snapshot = input.snapshot ?? EMPTY_SNAPSHOT;
  const planned = buildPlannedChecks(input);
  const items: PreflightServiceGap[] = planned.map((chk) => {
    const { readyCount, onlineEnabledCount } = countServiceNodes(snapshot, chk.serviceId);
    const severity: PreflightGapSeverity = readyCount > 0 ? 'ready' : chk.configuredSeverity;
    return {
      serviceId: chk.serviceId,
      label: chk.label,
      severity,
      configuredSeverity: chk.configuredSeverity,
      readyCount,
      onlineEnabledCount,
      consequence: chk.consequences.join(' '),
      reason: chk.reasons.join(' '),
    };
  });
  return finalizePreflightResult(items, snapshot);
}

export function evaluatePreflightItemsAgainstSnapshot(
  items: readonly PreflightServiceGap[],
  snapshot: BrowserServiceMatrixSnapshot,
): ServicePreflightResult {
  const updated: PreflightServiceGap[] = items.map((item) => {
    const { readyCount, onlineEnabledCount } = countServiceNodes(snapshot, item.serviceId);
    const severity: PreflightGapSeverity = readyCount > 0 ? 'ready' : item.configuredSeverity;
    return {
      ...item,
      severity,
      readyCount,
      onlineEnabledCount,
    };
  });
  return finalizePreflightResult(updated, snapshot);
}

function isValidMatrixSnapshot(data: unknown): data is {
  readonly browsers: readonly BrowserServiceMatrixBrowser[];
  readonly updatedAtMs?: number;
} {
  if (!data || typeof data !== 'object') return false;
  const obj = data as { browsers?: unknown };
  return Array.isArray(obj.browsers);
}

export async function tryFetchServiceSnapshot(): Promise<BrowserServiceMatrixSnapshot | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch('/api/plugins/_services/state', { credentials: 'same-origin' });
    if (!res || !res.ok) return null;
    const data: unknown = await res.json();
    if (!isValidMatrixSnapshot(data)) return null;
    return {
      browsers: data.browsers,
      updatedAtMs: typeof data.updatedAtMs === 'number' ? data.updatedAtMs : Date.now(),
    };
  } catch {
    // Happy-DOM isolation guard: unmocked network failure lets caller proceed cleanly
    return null;
  }
}

export function resolvePreflightTitle(entryKind: PreflightEntryKind, customTitle?: string): string {
  return customTitle?.trim() || ENTRY_TITLES[entryKind];
}

export async function runWithServicePreflight(
  options: RunWithServicePreflightOptions,
): Promise<RunWithServicePreflightOutcome> {
  const { serviceSnapshot, onOpenPreflight, onProceed, ...rest } = options;

  // Fast path: if this invocation has zero service checks (e.g. 2B sim_* channels), proceed directly
  const dryPlanned = buildPlannedChecks({ ...rest, snapshot: serviceSnapshot ?? EMPTY_SNAPSHOT });
  if (dryPlanned.length === 0) {
    await onProceed();
    return {
      proceeded: true,
      intercepted: false,
      result: finalizePreflightResult([], serviceSnapshot ?? EMPTY_SNAPSHOT),
    };
  }

  let resolvedSnapshot: BrowserServiceMatrixSnapshot | null =
    serviceSnapshot && Array.isArray(serviceSnapshot.browsers) ? serviceSnapshot : null;

  if (!resolvedSnapshot) {
    resolvedSnapshot = await tryFetchServiceSnapshot();
  }

  // Happy-DOM isolation guard (SPEC.md §3.5): when no snapshot and fetch rejected/unavailable, pass through
  if (!resolvedSnapshot) {
    await onProceed();
    return { proceeded: true, intercepted: false, result: null };
  }

  const inputWithSnapshot: ServicePreflightInput = { ...rest, snapshot: resolvedSnapshot };
  const result = evaluateServicePreflight(inputWithSnapshot);

  if (result.ok) {
    await onProceed();
    return { proceeded: true, intercepted: false, result };
  }

  const title = resolvePreflightTitle(options.entryKind, options.title);
  const subtitle =
    options.subtitle?.trim() || '请直接在下方矩阵勾选并就绪所需浏览器载体，或显式确认跳过可选项。';

  onOpenPreflight({
    input: inputWithSnapshot,
    result,
    title,
    subtitle,
    servicesNeeded: result.neededServices,
    onConfirm: onProceed,
  });

  return { proceeded: false, intercepted: true, result };
}
