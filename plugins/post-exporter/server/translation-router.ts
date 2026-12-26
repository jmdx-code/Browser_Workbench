import { z } from 'zod';
import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';

const TranslateItemResultSchema = z.object({
  sourceText: z.string().optional(),
  status: z.string(),
  translatedText: z.string().default(''),
  error: z.string().optional(),
});

const TranslateResponseSchema = z.object({
  status: z.string(),
  results: z.array(TranslateItemResultSchema).default([]),
  error: z.string().optional(),
});

const GOOGLE_LANG_ALIAS_MAP: Readonly<Record<string, string>> = {
  简体中文: 'zh-CN',
  中文: 'zh-CN',
  '中文(简体)': 'zh-CN',
  '中文（简体）': 'zh-CN',
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  zh_cn: 'zh-CN',
  'zh-hans': 'zh-CN',
  繁体中文: 'zh-TW',
  繁體中文: 'zh-TW',
  'zh-tw': 'zh-TW',
  zh_tw: 'zh-TW',
  'zh-hant': 'zh-TW',
  english: 'en',
  英文: 'en',
  英语: 'en',
  en: 'en',
  my: 'my',
  burmese: 'my',
  myanmar: 'my',
  缅甸语: 'my',
  ja: 'ja',
  ko: 'ko',
  th: 'th',
  vi: 'vi',
  id: 'id',
  ms: 'ms',
};

const MAX_GOOGLE_CHUNK_CHARS = 3_800;
const GOOGLE_BATCH_LIMIT = 40;
const AI_STUDIO_BATCH_LIMIT = 40;

export function mapTargetLangForGoogle(targetLang: string): string {
  const trimmed = targetLang.trim();
  if (!trimmed) return 'zh-CN';
  const hit = GOOGLE_LANG_ALIAS_MAP[trimmed.toLowerCase()];
  if (hit) return hit;
  if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/i.test(trimmed)) return trimmed;
  return 'zh-CN';
}

/**
 * Sanitizes mixed-quote / control-character patterns (notably Burmese titles written with
 * mismatched opening `"` and closing `''` before `|`) exclusively for the copy sent to
 * Google Translate, without mutating the post's original `contentText` / `audioText`.
 */
export function sanitizeTextForGoogleTranslate(rawText: string): string {
  if (!rawText) return '';
  let text = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\uFEFF/g, '')
    // Strip C0 control chars except \t and \n; preserve Myanmar ZWNJ/ZWJ (\u200C/\u200D)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

  // Replace doubled ASCII apostrophes/backticks (e.g. `"စွန့်ကြဲ...''`) with balanced double quotes
  text = text.replace(/''/g, '"').replace(/``/g, '"');

  // Balance lines that begin with an unmatched leading double quote before a pipe/separator
  const lines = text.split('\n').map((line) => {
    const doubleQuotes = (line.match(/"/g) ?? []).length;
    if (doubleQuotes % 2 === 1 && /^\s*"[^"]+(?:\||$)/.test(line)) {
      const pipeIdx = line.indexOf('|');
      if (pipeIdx > 1) {
        const beforePipe = line.slice(0, pipeIdx).trimEnd();
        const afterPipe = line.slice(pipeIdx);
        return `${beforePipe}" ${afterPipe.trimStart()}`;
      }
      return line.replace(/^(\s*)"/, '$1');
    }
    return line;
  });

  return lines.join('\n');
}

function splitLongTextIntoChunks(
  text: string,
  maxChars = MAX_GOOGLE_CHUNK_CHARS,
): { chunks: string[]; joiners: string[] } {
  if (text.length <= maxChars) {
    return { chunks: [text], joiners: [] };
  }
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  const joiners: string[] = [];
  let current = '';
  let pendingSep = '';

  const flushCurrent = (): void => {
    if (current) {
      chunks.push(current);
      joiners.push(pendingSep);
      current = '';
      pendingSep = '';
    }
  };

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx] ?? '';
    const sepAfter = pIdx < paragraphs.length - 1 ? '\n\n' : '';
    if (para.length <= maxChars) {
      if (!current) {
        current = para;
        pendingSep = sepAfter;
      } else if (current.length + pendingSep.length + para.length <= maxChars) {
        current = `${current}${pendingSep}${para}`;
        pendingSep = sepAfter;
      } else {
        flushCurrent();
        current = para;
        pendingSep = sepAfter;
      }
      continue;
    }

    flushCurrent();
    let cursor = 0;
    while (cursor < para.length) {
      const end = Math.min(para.length, cursor + maxChars);
      let cut = end;
      if (end < para.length) {
        const slice = para.slice(cursor, end);
        const lastBreak = Math.max(
          slice.lastIndexOf('\n'),
          slice.lastIndexOf('。'),
          slice.lastIndexOf('. '),
          slice.lastIndexOf(' '),
        );
        if (lastBreak >= Math.floor(maxChars * 0.5)) {
          cut = cursor + lastBreak + 1;
        }
      }
      const piece = para.slice(cursor, cut).trim();
      if (piece) {
        chunks.push(piece);
        joiners.push(cut < para.length ? '\n' : sepAfter);
      }
      cursor = cut;
    }
  }
  if (current) {
    chunks.push(current);
  }
  if (joiners.length >= chunks.length) {
    joiners.length = Math.max(0, chunks.length - 1);
  }
  return { chunks, joiners };
}

function joinChunks(parts: readonly string[], joiners: readonly string[]): string {
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    out += parts[i] ?? '';
    if (i < parts.length - 1) {
      out += joiners[i] ?? '\n';
    }
  }
  return out;
}

export interface TranslationRouterInput {
  readonly host: PluginHostSdk;
  readonly texts: readonly string[];
  readonly itemLabels?: readonly string[];
  readonly targetLang: string;
  readonly engine: 'google' | 'ai-studio' | 'ai-only';
  readonly disallowGoogleFallback?: boolean;
  readonly aiStudioModelId?: string;
  readonly aiStudioThinkingLevel?: 'Minimal' | 'Low' | 'Medium' | 'High';
  readonly context: 'post' | 'audio' | 'ocr';
  readonly fallbackProfileId?: string;
  readonly availableCaps: ReadonlySet<string>;
  readonly shouldProbeCap: boolean;
  readonly signal: AbortSignal;
  /** Optional pre-commit guard: if source or target cell was manually edited mid-flight, return false to abort commit for that item. */
  readonly verifySourceUnchanged?: (origIdx: number, originalSourceText: string) => boolean;
}

export interface TranslationRouterResult {
  readonly translations: string[];
  readonly warnings: string[];
  readonly engineUsed: 'google' | 'ai-studio' | 'none';
  readonly ranAny: boolean;
}

async function runGoogleTranslateForIndices(params: {
  readonly host: PluginHostSdk;
  readonly texts: readonly string[];
  readonly indices: readonly number[];
  readonly itemLabels?: readonly string[];
  readonly targetLang: string;
  readonly fallbackProfileId?: string;
  readonly availableCaps: ReadonlySet<string>;
  readonly shouldProbeCap: boolean;
  readonly signal: AbortSignal;
  readonly labelPrefix: string;
  readonly out: string[];
  readonly warnings: string[];
}): Promise<boolean> {
  const {
    host,
    texts,
    indices,
    itemLabels,
    targetLang,
    fallbackProfileId,
    availableCaps,
    shouldProbeCap,
    signal,
    labelPrefix,
    out,
    warnings,
  } = params;
  if (indices.length === 0 || signal.aborted) return false;

  if (shouldProbeCap && !availableCaps.has('chrome-ocr-translate:translate-text')) {
    warnings.push(`未挂载「Chrome OCR & 翻译」插件，${labelPrefix}翻译已自动回退保留原文`);
    return false;
  }

  const readyTranslateIds =
    (await host.services?.getReadyProfileIds('google-translate').catch((): string[] => [])) ?? [];
  // Pin single profile when exactly 1 is ready; omit when >=2 ready so chrome-ocr-translate balances across all ready profiles
  const selectedProfileId =
    readyTranslateIds.length === 1
      ? readyTranslateIds[0]
      : readyTranslateIds.length === 0
        ? fallbackProfileId
        : undefined;

  const googleTargetLang = mapTargetLangForGoogle(targetLang);

  // Flatten chunked sanitized inputs while keeping mapping back to original indices
  interface ChunkSlot {
    readonly origIdx: number;
    readonly text: string;
  }
  const chunkMeta = new Map<number, { joiners: string[]; parts: string[]; count: number }>();
  const flatSlots: ChunkSlot[] = [];

  for (const origIdx of indices) {
    const raw = texts[origIdx] ?? '';
    const sanitized = sanitizeTextForGoogleTranslate(raw);
    if (!sanitized.trim()) continue;
    const { chunks, joiners } = splitLongTextIntoChunks(sanitized);
    chunkMeta.set(origIdx, { joiners, parts: new Array<string>(chunks.length).fill(''), count: 0 });
    for (const chunk of chunks) {
      flatSlots.push({ origIdx, text: chunk });
    }
  }

  if (flatSlots.length === 0) return false;

  // Map flat index -> (origIdx, partIdx)
  const flatPartIndex: number[] = [];
  const perOrigCursor = new Map<number, number>();
  for (const slot of flatSlots) {
    const c = perOrigCursor.get(slot.origIdx) ?? 0;
    flatPartIndex.push(c);
    perOrigCursor.set(slot.origIdx, c + 1);
  }

  try {
    for (let offset = 0; offset < flatSlots.length; offset += GOOGLE_BATCH_LIMIT) {
      if (signal.aborted) break;
      const slice = flatSlots.slice(offset, offset + GOOGLE_BATCH_LIMIT);
      const rawResp = await host.capabilities.invoke(
        'chrome-ocr-translate:translate-text',
        {
          texts: slice.map((s) => s.text),
          sourceLang: 'auto',
          targetLang: googleTargetLang,
          ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
        },
        signal,
      );
      const parsed = TranslateResponseSchema.safeParse(rawResp);
      if (!parsed.success) {
        warnings.push(`${labelPrefix}翻译能力返回格式异常，已保留原文`);
        return true;
      }
      if (parsed.data.status === 'VERIFICATION_REQUIRED') {
        warnings.push(
          `${labelPrefix}翻译触发安全验证(${parsed.data.error ?? 'VERIFICATION_REQUIRED'})，已降级保留原文`,
        );
        return true;
      }
      if (parsed.data.status !== 'OK' && parsed.data.results.length === 0) {
        warnings.push(
          `${labelPrefix}翻译能力返回失败(${parsed.data.error ?? parsed.data.status})，已保留原文`,
        );
        return true;
      }

      for (let j = 0; j < slice.length; j += 1) {
        const slot = slice[j];
        const item = parsed.data.results[j];
        const partIdx = flatPartIndex[offset + j] ?? 0;
        if (!slot || !item) continue;
        const meta = chunkMeta.get(slot.origIdx);
        if (!meta) continue;
        if (item.status === 'OK' && item.translatedText.trim()) {
          meta.parts[partIdx] = item.translatedText;
          meta.count += 1;
        } else if (item.error) {
          const itemLabel = itemLabels?.[slot.origIdx] ?? `#${slot.origIdx + 1}`;
          warnings.push(`贴文 ${itemLabel} ${labelPrefix}翻译失败: ${item.error}`);
        }
      }
    }

    for (const [origIdx, meta] of chunkMeta.entries()) {
      if (meta.parts.some((p) => p.trim().length > 0)) {
        out[origIdx] = joinChunks(meta.parts, meta.joiners).trim();
      }
    }
  } catch (err) {
    warnings.push(
      `调用${labelPrefix}文本翻译能力失败（已保留原文）: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return true;
}

export async function translateBatchWithRouter(
  input: TranslationRouterInput,
): Promise<TranslationRouterResult> {
  const {
    host,
    texts,
    itemLabels,
    targetLang,
    engine,
    disallowGoogleFallback = false,
    context,
    fallbackProfileId,
    availableCaps,
    shouldProbeCap,
    signal,
    verifySourceUnchanged,
  } = input;
  const strictAiOnly = disallowGoogleFallback || engine === 'ai-only';
  const labelPrefix = context === 'audio' ? '音频' : context === 'ocr' ? '图片文字' : '正文';
  const out = texts.map(() => '');
  const warnings: string[] = [];

  if (texts.length === 0 || signal.aborted) {
    return { translations: out, warnings, engineUsed: 'none', ranAny: false };
  }

  const allIndices = texts.map((_, i) => i);

  if (engine === 'ai-studio' || engine === 'ai-only' || strictAiOnly) {
    if (engine === 'google' && strictAiOnly) {
      warnings.push(
        `已禁用 Google 翻译及自动回退：当前任务仅允许 AI 翻译，${labelPrefix}翻译已留空待补`,
      );
      return { translations: out, warnings, engineUsed: 'none', ranAny: false };
    }

    const capAvailable =
      !shouldProbeCap || availableCaps.has('ai-studio-workbench:translate-batch');
    if (!capAvailable) {
      if (strictAiOnly) {
        warnings.push(
          `已禁用 Google 翻译回退：未挂载「AI Studio 文案工作台」插件，${labelPrefix}翻译已留空待补`,
        );
        return { translations: out, warnings, engineUsed: 'none', ranAny: false };
      }
      warnings.push(
        `未挂载「AI Studio 文案工作台」插件，${labelPrefix}翻译已自动回退至 Google 翻译`,
      );
      const ranFallback = await runGoogleTranslateForIndices({
        host,
        texts,
        indices: allIndices,
        itemLabels,
        targetLang,
        fallbackProfileId,
        availableCaps,
        shouldProbeCap,
        signal,
        labelPrefix,
        out,
        warnings,
      });
      return {
        translations: out,
        warnings,
        engineUsed: ranFallback ? 'google' : 'none',
        ranAny: ranFallback,
      };
    }

    const readyAiStudioIds = host.services
      ? await host.services.getReadyProfileIds('ai-studio').catch((): string[] => [])
      : null;

    if (readyAiStudioIds !== null && readyAiStudioIds.length === 0) {
      if (strictAiOnly) {
        warnings.push(
          `已禁用 Google 翻译回退：未就绪 AI Studio 载体，${labelPrefix}翻译已留空待补`,
        );
        return { translations: out, warnings, engineUsed: 'none', ranAny: false };
      }
      warnings.push(`未就绪 AI Studio 载体，${labelPrefix}翻译已自动回退至 Google 翻译`);
      const ranFallback = await runGoogleTranslateForIndices({
        host,
        texts,
        indices: allIndices,
        itemLabels,
        targetLang,
        fallbackProfileId,
        availableCaps,
        shouldProbeCap,
        signal,
        labelPrefix,
        out,
        warnings,
      });
      return {
        translations: out,
        warnings,
        engineUsed: ranFallback ? 'google' : 'none',
        ranAny: ranFallback,
      };
    }

    let aiSucceeded = 0;
    let aiFailureReason = '';
    const AI_DEDUP_BATCH_LIMIT = strictAiOnly
      ? Math.min(15, AI_STUDIO_BATCH_LIMIT)
      : AI_STUDIO_BATCH_LIMIT;
    // Deduplicate identical non-empty source texts BEFORE invoking AI Studio and map back by
    // exact sourceText identity (never blindly by array position when lengths mismatch!).
    const uniqueTextGroups: Array<{
      readonly key: string;
      readonly text: string;
      readonly indices: number[];
    }> = [];
    const uniqueKeyToGroup = new Map<
      string,
      { readonly key: string; readonly text: string; readonly indices: number[] }
    >();
    for (let i = 0; i < texts.length; i += 1) {
      const raw = texts[i] ?? '';
      const key = raw.trim();
      if (!key) continue;
      const existing = uniqueKeyToGroup.get(key);
      if (existing) {
        existing.indices.push(i);
      } else {
        const entry = { key, text: raw, indices: [i] };
        uniqueKeyToGroup.set(key, entry);
        uniqueTextGroups.push(entry);
      }
    }

    try {
      for (let offset = 0; offset < uniqueTextGroups.length; offset += AI_DEDUP_BATCH_LIMIT) {
        if (signal.aborted) break;
        const sliceGroups = uniqueTextGroups.slice(offset, offset + AI_DEDUP_BATCH_LIMIT);
        const sliceTexts = sliceGroups.map((g) => g.text);
        const rawResp = await host.capabilities.invoke(
          'ai-studio-workbench:translate-batch',
          {
            texts: sliceTexts,
            targetLang,
            context,
            ...(readyAiStudioIds && readyAiStudioIds.length > 0
              ? { profileIds: readyAiStudioIds }
              : {}),
            ...(input.aiStudioModelId?.trim()
              ? { studioModelId: input.aiStudioModelId.trim() }
              : {}),
            ...(input.aiStudioThinkingLevel ? { thinkingLevel: input.aiStudioThinkingLevel } : {}),
          },
          signal,
        );
        const parsed = TranslateResponseSchema.safeParse(rawResp);
        if (!parsed.success) {
          if (!aiFailureReason) aiFailureReason = '返回格式异常';
          continue;
        }
        if (parsed.data.status !== 'OK' && parsed.data.error && !aiFailureReason) {
          aiFailureReason = parsed.data.error;
        }
        const results = parsed.data.results;
        const hasSourceTextKeys = results.some(
          (r) => typeof r.sourceText === 'string' && r.sourceText.trim().length > 0,
        );
        const bySourceKey = new Map<string, (typeof results)[number]>();
        if (hasSourceTextKeys) {
          for (const item of results) {
            const k = item.sourceText?.trim();
            if (k && !bySourceKey.has(k)) {
              bySourceKey.set(k, item);
            }
          }
        }

        for (let i = 0; i < sliceGroups.length; i += 1) {
          const group = sliceGroups[i];
          if (!group) continue;
          const item = hasSourceTextKeys
            ? bySourceKey.get(group.key)
            : results.length === sliceGroups.length
              ? results[i]
              : undefined;
          if (item && item.status === 'OK' && item.translatedText.trim()) {
            const zh = item.translatedText.trim();
            for (const origIdx of group.indices) {
              if (verifySourceUnchanged && !verifySourceUnchanged(origIdx, group.text)) {
                warnings.push(
                  `贴文 ${itemLabels?.[origIdx] ?? `#${origIdx + 1}`} ${labelPrefix}原文或目标格在翻译途中已被人工修改，已停止写入该条译文`,
                );
                continue;
              }
              out[origIdx] = zh;
              aiSucceeded += 1;
            }
          } else if (item?.error && !aiFailureReason) {
            aiFailureReason = item.error;
          }
        }
      }
    } catch (err) {
      aiFailureReason = err instanceof Error ? err.message : String(err);
    }

    const missingIndices: number[] = [];
    for (let i = 0; i < texts.length; i += 1) {
      if ((texts[i] ?? '').trim() && !out[i]?.trim()) {
        missingIndices.push(i);
      }
    }

    if (missingIndices.length === 0) {
      return { translations: out, warnings, engineUsed: 'ai-studio', ranAny: true };
    }

    const reasonHint = aiFailureReason ? `（${aiFailureReason}）` : '';
    if (strictAiOnly) {
      warnings.push(
        `已禁用 Google 翻译回退：AI Studio ${labelPrefix}翻译未覆盖 ${missingIndices.length}/${texts.length} 条${reasonHint}，未译项已留空待补`,
      );
      return {
        translations: out,
        warnings,
        engineUsed: aiSucceeded > 0 ? 'ai-studio' : 'none',
        ranAny: aiSucceeded > 0,
      };
    }
    warnings.push(
      `AI Studio ${labelPrefix}翻译未覆盖 ${missingIndices.length}/${texts.length} 条${reasonHint}，已自动回退至 Google 翻译补齐`,
    );
    const ranFallback = await runGoogleTranslateForIndices({
      host,
      texts,
      indices: missingIndices,
      itemLabels,
      targetLang,
      fallbackProfileId,
      availableCaps,
      shouldProbeCap,
      signal,
      labelPrefix,
      out,
      warnings,
    });
    return {
      translations: out,
      warnings,
      engineUsed: aiSucceeded > 0 ? 'ai-studio' : ranFallback ? 'google' : 'none',
      ranAny: aiSucceeded > 0 || ranFallback,
    };
  }

  const ranGoogle = await runGoogleTranslateForIndices({
    host,
    texts,
    indices: allIndices,
    itemLabels,
    targetLang,
    fallbackProfileId,
    availableCaps,
    shouldProbeCap,
    signal,
    labelPrefix,
    out,
    warnings,
  });
  return {
    translations: out,
    warnings,
    engineUsed: ranGoogle ? 'google' : 'none',
    ranAny: ranGoogle,
  };
}
