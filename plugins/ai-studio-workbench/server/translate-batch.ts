import { z } from 'zod';
import { cleanCell, parseModelJsonArray } from './prompt-engine.js';
import { ThinkingLevelSchema } from './types.js';

export const DirectTranslateBatchContextSchema = z.enum(['post', 'audio', 'ocr']);
export type DirectTranslateBatchContext = z.infer<typeof DirectTranslateBatchContextSchema>;

export const DirectTranslateBatchRequestSchema = z
  .object({
    texts: z.array(z.string().max(100_000)).min(1).max(100),
    targetLang: z.string().trim().min(2).max(32).default('zh-CN'),
    context: DirectTranslateBatchContextSchema.default('post'),
    profileIds: z.array(z.string().trim().min(1)).default([]),
    studioModelId: z.string().trim().min(1).max(120).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
  })
  .strict();

export type DirectTranslateBatchRequest = z.infer<typeof DirectTranslateBatchRequestSchema>;

export interface DirectTranslateBatchItemResult {
  readonly status: 'OK' | 'FAILED' | 'VERIFICATION_REQUIRED';
  readonly translatedText: string;
  readonly error?: string;
}

export interface DirectTranslateBatchResponse {
  readonly status: 'OK' | 'FAILED' | 'VERIFICATION_REQUIRED' | 'QUOTA_EXCEEDED';
  readonly modelId: string;
  readonly results: DirectTranslateBatchItemResult[];
  readonly error?: string;
  readonly actualThinkingLevel?: string;
  readonly thinkingFallbackUsed?: boolean;
}

const TARGET_LANG_DISPLAY_MAP: Readonly<Record<string, string>> = {
  'zh-cn': '简体中文',
  zh: '简体中文',
  'zh-hans': '简体中文',
  'zh-tw': '繁体中文',
  'zh-hant': '繁体中文',
  en: 'English',
  ja: '日语',
  ko: '韩语',
  my: '缅甸语',
  th: '泰语',
  vi: '越南语',
  id: '印度尼西亚语',
  ms: '马来语',
};

export function resolveTranslateTargetLangLabel(targetLang: string): string {
  const trimmed = targetLang.trim();
  if (!trimmed) return '简体中文';
  return TARGET_LANG_DISPLAY_MAP[trimmed.toLowerCase()] ?? trimmed;
}

export function buildTranslateBatchPrompt(
  items: ReadonlyArray<{ readonly idx: number; readonly text: string }>,
  targetLang: string,
  context: DirectTranslateBatchContext,
): string {
  const langLabel = resolveTranslateTargetLangLabel(targetLang);
  const domainHint =
    context === 'audio'
      ? '视频/音频语音转录文本（请保留原话完整意思与段落换行，不要总结或删减）'
      : context === 'ocr'
        ? '图片 OCR 提取文字（请忠实自然翻译图内文字与标语，保留专有名词、数字、链接与分行，不要臆造未出现内容）'
        : '社交媒体贴文正文（请忠实自然翻译，保留段落换行与原意，不要总结或增删信息）';

  return `你是一名专业的多语种翻译专家。请将下方 JSON 数组中每一项的 text 忠实翻译为「${langLabel}」。
文本类型：${domainHint}。

严格遵守以下规则：
1. 每条输入必须且只能返回一条对应结果，idx 必须原样复制，不得遗漏、重复、修改 idx，严禁将多条输入合并到同一条 translated 中。
2. 保留原文中的全部链接（URL）原样不变，不要删改、截断或混入其他条目的链接。
3. 保留原文的段落与换行结构（JSON 字符串内必须使用转义字符 \\n，严禁输出未转义的裸换行、制表符或其他控制字符）；字段值内部如需英文双引号必须转义为 \\" 或改用中文引号“”。
4. 若原文已经是目标语言，也请保留干净准确的目标语言文本。
5. 仅输出一个严格合法的 JSON 数组，禁止输出 Markdown 代码块、解释、前言或结语。

输出格式示例：
[{"idx":0,"translated":"第一条译文"},{"idx":1,"translated":"第二条译文"}]

待翻译数组：
${JSON.stringify(items)}`;
}

export interface TranslateBatchValidationOptions {
  readonly sourceByIndex?: ReadonlyMap<number, string>;
  readonly targetLang?: string;
}

export interface TranslateBatchInvalidItem {
  readonly idx: number;
  readonly reason: string;
}

export interface ParsedTranslateBatchResult {
  readonly translations: Map<number, string>;
  readonly missingIndices: number[];
  readonly duplicateIndices: number[];
  readonly unexpectedIndices: number[];
  readonly invalidItems: TranslateBatchInvalidItem[];
}

const URL_EXTRACT_RE = /https?:\/\/[^\s"'<>]+/gi;
const URL_TRAIL_PUNCT_RE = /[.,!?;:)\]}'"，。！？；：）】》]+$/u;
const MYANMAR_CHAR_RE = /[\u1000-\u109F\uAA60-\uAA7F]/g;
const HAN_CHAR_RE = /\p{Script=Han}/gu;
const LATIN_WORD_RE = /[A-Za-z]{2,}/g;

function extractNormalizedUrls(text: string): string[] {
  const matches = text.match(URL_EXTRACT_RE) ?? [];
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(URL_TRAIL_PUNCT_RE, '').trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function isChineseTargetLang(targetLang: string | undefined): boolean {
  if (!targetLang) return false;
  const norm = targetLang.trim().toLowerCase();
  return norm === 'zh' || norm.startsWith('zh-') || norm.includes('中文');
}

function stripNonProseTokens(text: string): string {
  return text
    .replace(URL_EXTRACT_RE, ' ')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/@[^\s@]+/g, ' ')
    .replace(/[0-9_.,!?;:'"()[\]{}<>/\\|~`^$%*+=\-@#&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateTranslatedEntry(params: {
  readonly idx: number;
  readonly sourceText: string;
  readonly translated: string;
  readonly targetLang: string | undefined;
  readonly otherItemExclusiveUrls: ReadonlySet<string>;
}): string | null {
  const { sourceText, translated, targetLang, otherItemExclusiveUrls } = params;

  if (!translated.trim()) return 'EMPTY_TRANSLATION';
  if (translated.length > 49_000) return 'TRANSLATION_OVERSIZE';
  if (/^=/.test(translated) && !/^=/.test(sourceText.trim())) {
    return 'FORMULA_PREFIX_INJECTED';
  }
  if (
    (/"idx"\s*:\s*\d+/.test(translated) || /"translated"\s*:/.test(translated)) &&
    !(/"idx"\s*:\s*\d+/.test(sourceText) || /"translated"\s*:/.test(sourceText))
  ) {
    return 'JSON_BATCH_ARTIFACT_LEAK';
  }

  const srcUrls = extractNormalizedUrls(sourceText);
  const srcUrlSet = new Set(srcUrls);
  const trUrls = extractNormalizedUrls(translated);

  for (const u of trUrls) {
    if (otherItemExclusiveUrls.has(u) && !srcUrlSet.has(u)) {
      return 'CROSS_ITEM_URL_MERGED';
    }
    if (!srcUrlSet.has(u)) {
      const matchedPrefix = srcUrls.some((su) => su.startsWith(u) || u.startsWith(su));
      if (!matchedPrefix) {
        return 'UNEXPECTED_URL_HALLUCINATED';
      }
    }
  }
  for (const su of srcUrls) {
    if (!translated.includes(su)) {
      return 'SOURCE_URL_DROPPED';
    }
  }

  const proseSource = stripNonProseTokens(sourceText);
  if (isChineseTargetLang(targetLang) && proseSource.length > 0) {
    const srcMyanmarCount = (proseSource.match(MYANMAR_CHAR_RE) ?? []).length;
    const srcLatinWords = proseSource.match(LATIN_WORD_RE) ?? [];
    const srcLatinLetters = srcLatinWords.reduce((sum, w) => sum + w.length, 0);
    const trHanCount = (translated.match(HAN_CHAR_RE) ?? []).length;
    const trMyanmarCount = (translated.match(MYANMAR_CHAR_RE) ?? []).length;

    if (srcMyanmarCount >= 4 && trHanCount === 0) {
      return 'TARGET_LANG_MISSING_HAN';
    }
    if (
      srcMyanmarCount === 0 &&
      srcLatinWords.length >= 4 &&
      srcLatinLetters >= 18 &&
      trHanCount === 0
    ) {
      return 'TARGET_LANG_MISSING_HAN';
    }
    if (trMyanmarCount >= 16 && trMyanmarCount > trHanCount) {
      return 'UNTRANSLATED_MYANMAR_REMAINING';
    }
  }

  const srcNonEmptyLines = sourceText.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const trNonEmptyLines = translated.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  if (
    srcNonEmptyLines >= 4 &&
    proseSource.length >= 160 &&
    trNonEmptyLines === 1 &&
    translated.length < Math.floor(proseSource.length * 0.15)
  ) {
    return 'PARAGRAPH_COLLAPSED_OR_TRUNCATED';
  }

  return null;
}

export function parseTranslateBatchJson(
  responseText: string,
  expectedIndices: readonly number[],
  options?: TranslateBatchValidationOptions,
): ParsedTranslateBatchResult {
  const parsed = parseModelJsonArray(responseText);
  const expected = new Set(expectedIndices);
  const seen = new Set<number>();
  const duplicateSet = new Set<number>();
  const unexpectedIndices: number[] = [];
  const rawByIdx = new Map<number, string>();
  const invalidItems: TranslateBatchInvalidItem[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const idx = Number(rec.idx ?? rec.index ?? rec.row);
    if (!Number.isInteger(idx)) continue;
    if (!expected.has(idx)) {
      unexpectedIndices.push(idx);
      continue;
    }
    if (seen.has(idx)) {
      duplicateSet.add(idx);
      rawByIdx.delete(idx);
      continue;
    }
    seen.add(idx);
    const translated = cleanCell(
      rec.translated ?? rec.translation ?? rec.translatedText ?? rec.text ?? rec['zh-ch'] ?? rec.zh,
    );
    if (translated) {
      rawByIdx.set(idx, translated);
    } else {
      invalidItems.push({ idx, reason: 'EMPTY_TRANSLATION' });
    }
  }

  const duplicateIndices = expectedIndices.filter((i) => duplicateSet.has(i));
  for (const dupIdx of duplicateIndices) {
    invalidItems.push({ idx: dupIdx, reason: 'DUPLICATE_IDX' });
  }

  const translations = new Map<number, string>();
  const sourceByIndex = options?.sourceByIndex;

  if (sourceByIndex && sourceByIndex.size > 0) {
    const urlsByIdx = new Map<number, Set<string>>();
    for (const i of expectedIndices) {
      const s = sourceByIndex.get(i) ?? '';
      urlsByIdx.set(i, new Set(extractNormalizedUrls(s)));
    }

    for (const [idx, translated] of rawByIdx.entries()) {
      const sourceText = sourceByIndex.get(idx) ?? '';
      const ownUrls = urlsByIdx.get(idx) ?? new Set<string>();
      const otherExclusive = new Set<string>();
      for (const [otherIdx, otherSet] of urlsByIdx.entries()) {
        if (otherIdx === idx) continue;
        for (const u of otherSet) {
          if (!ownUrls.has(u)) otherExclusive.add(u);
        }
      }
      const errReason = validateTranslatedEntry({
        idx,
        sourceText,
        translated,
        targetLang: options.targetLang,
        otherItemExclusiveUrls: otherExclusive,
      });
      if (errReason) {
        invalidItems.push({ idx, reason: errReason });
        continue;
      }
      translations.set(idx, translated);
    }
  } else {
    for (const [idx, translated] of rawByIdx.entries()) {
      translations.set(idx, translated);
    }
  }

  return {
    translations,
    missingIndices: expectedIndices.filter((i) => !translations.has(i)),
    duplicateIndices,
    unexpectedIndices,
    invalidItems,
  };
}
