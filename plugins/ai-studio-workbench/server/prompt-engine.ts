import type { ClassificationExample, ClassificationItem, PromptRow, RowInput } from './types.js';

export interface ModelRowResult {
  readonly rowNumber: number;
  readonly my: string;
  readonly zh: string;
}

export interface ClassificationResult {
  readonly rowNumber: number;
  readonly category: string;
}

export interface OrganizerColumns {
  readonly postInfo: number;
  readonly postInfoZh: number;
  readonly ocr: number;
  readonly ocrZh: number;
  readonly audio: number;
  readonly audioZh: number;
  readonly postType: number;
  readonly content: number;
  readonly contentZh: number;
}

const ORGANIZER_HEADER_ALIASES: ReadonlyArray<{
  readonly key: keyof OrganizerColumns;
  readonly primary: string;
  readonly aliases: readonly string[];
}> = [
  { key: 'postInfo', primary: 'post_info', aliases: ['post_info', '贴文信息'] },
  { key: 'postInfoZh', primary: 'post_info_zh', aliases: ['post_info_zh', '贴文信息翻译'] },
  { key: 'ocr', primary: 'pic_content', aliases: ['pic_content', '贴文ocr'] },
  {
    key: 'ocrZh',
    primary: 'pic_content_zh',
    aliases: ['pic_content_zh', '贴文ocr文本翻译', '贴文ocr翻译'],
  },
  { key: 'audio', primary: 'audio_content', aliases: ['audio_content', '贴文音频文本'] },
  {
    key: 'audioZh',
    primary: 'audio_content_zh',
    aliases: ['audio_content_zh', '贴文音频文本翻译', '贴文音频翻译'],
  },
  { key: 'postType', primary: 'post_type', aliases: ['post_type', '贴文类型'] },
  {
    key: 'content',
    primary: 'content',
    aliases: ['content', '整理外语文案', '外语文案', '整理原文'],
  },
  {
    key: 'contentZh',
    primary: 'content_zh',
    aliases: ['content_zh', '整理中文文案', '中文文案', '整理译文'],
  },
];

export function cleanCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

export function resolveOrganizerColumns(headerRow: readonly string[]): OrganizerColumns {
  const normalized = headerRow.map((val) =>
    cleanCell(val)
      .replace(/^\uFEFF/, '')
      .toLowerCase(),
  );
  const missing: string[] = [];
  const duplicated: string[] = [];
  const resolved: Partial<Record<keyof OrganizerColumns, number>> = {};

  for (const def of ORGANIZER_HEADER_ALIASES) {
    const aliasSet = new Set(def.aliases.map((a) => a.toLowerCase()));
    const matches: number[] = [];
    for (let i = 0; i < normalized.length; i++) {
      const h = normalized[i] ?? '';
      if (aliasSet.has(h)) matches.push(i);
    }
    if (matches.length === 0) missing.push(def.primary);
    else if (matches.length > 1) duplicated.push(def.primary);
    else resolved[def.key] = matches[0];
  }

  if (missing.length > 0 || duplicated.length > 0) {
    const problems = [
      missing.length > 0 ? `缺少列标签：${missing.join('、')}` : '',
      duplicated.length > 0 ? `列标签重复：${duplicated.join('、')}` : '',
    ].filter(Boolean);
    throw Error(`工作表第 1 行表头无效；${problems.join('；')}`);
  }

  const out: OrganizerColumns = {
    postInfo: resolved.postInfo ?? 0,
    postInfoZh: resolved.postInfoZh ?? 0,
    ocr: resolved.ocr ?? 0,
    ocrZh: resolved.ocrZh ?? 0,
    audio: resolved.audio ?? 0,
    audioZh: resolved.audioZh ?? 0,
    postType: resolved.postType ?? 0,
    content: resolved.content ?? 0,
    contentZh: resolved.contentZh ?? 0,
  };
  return out;
}

export function rowToOrganizerInput(row: readonly string[], columns: OrganizerColumns): RowInput {
  return {
    postInfo: cleanCell(row[columns.postInfo]),
    postInfoZh: cleanCell(row[columns.postInfoZh]),
    ocr: cleanCell(row[columns.ocr]),
    ocrZh: cleanCell(row[columns.ocrZh]),
    audio: cleanCell(row[columns.audio]),
    audioZh: cleanCell(row[columns.audioZh]),
    postType: cleanCell(row[columns.postType]),
  };
}

export function rowHasOrganizerOutput(row: readonly string[], columns: OrganizerColumns): boolean {
  const outputs = [cleanCell(row[columns.content]), cleanCell(row[columns.contentZh])].filter(
    Boolean,
  );
  if (outputs.length === 0) return false;
  return !outputs.every((val) => /^处理失败\s*[：:]/.test(val));
}

export function rowHasOrganizerInput(input: RowInput): boolean {
  return Boolean(
    input.postInfo ||
    input.postInfoZh ||
    input.ocr ||
    input.ocrZh ||
    input.audio ||
    input.audioZh ||
    input.postType,
  );
}

export function buildOrganizerBatchPrompt(rows: readonly PromptRow[]): string {
  const input = rows.map(({ rowNumber, input: row }) => ({
    row: rowNumber,
    贴文类型: row.postType,
    贴文信息_原文: row.postInfo,
    贴文信息_中文翻译: row.postInfoZh,
    贴文OCR_原文: row.ocr,
    贴文OCR_中文翻译: row.ocrZh,
    贴文音频文本_原文: row.audio,
    贴文音频文本_中文翻译: row.audioZh,
  }));

  return `你是一名社交媒体贴文文案整理人员。下面会提供一个 JSON 数组，每个元素代表 Google 表格中的一行，包含贴文信息、贴文 OCR、贴文音频文本，以及它们已有的中文翻译。请你先识别目标外语是什么语言，然后再严格按照规则和贴文文案提取出干净无其他信息的外语和简体中文文案。

输入字段对应关系：
- row：Google 表格中的真实行号，也是输出结果的唯一匹配标识。
- 贴文类型：用于判断视频、短视频、图文贴、合成图或彩贴等处理优先级。
- 贴文信息_原文 / 贴文信息_中文翻译：贴文发布时附带的正文及其已有中文翻译。
- 贴文OCR_原文 / 贴文OCR_中文翻译：从图片画面识别出的文字及其已有中文翻译。
- 贴文音频文本_原文 / 贴文音频文本_中文翻译：从视频或音频识别出的说话内容及其已有中文翻译。

请把数组中的每一行当作完全独立的任务处理，禁止把不同行的内容混合。严格遵守以下规则：

1. 信息中有大量的标签、AI声明、水印署名信息、表情符号，这些都是没用的信息请删除。只保留可直接使用的正文文案。
2. 优先参考原始外语，不要改写、润色或概括外语正文；可以补充原语言需要的标点，也可以删除正文开头或结尾的 AI 声明、水印和署名。
3. 简体中文必须以最终保留的外语正文为准：已有翻译准确、自然时可以保留；翻译错误、缺失或与外语不一致时，应结合上下文重新翻译。
4. 贴文信息、OCR、音频文本可能重复、不重复或为空。必须根据贴文类型按照以下优先级选择最终文案：
   - 视频、短视频：音频文本 > OCR > 贴文信息。
   - 图文贴：必须优先使用 OCR。即使 OCR 含有乱码、字母、特殊符号或语意不连贯，只要含有可识别的外语文字片段，就视为有效；清理后完全为空时，才使用贴文信息。
   - 合成图、彩贴：贴文信息 > OCR。
   不要因为较低优先级的内容更完整或更通顺而改变优先级。
5. 每个输入元素都必须返回一个结果。输出中的 row 必须原样复制输入的 row，不得遗漏、重复、修改或自行增加行号，结果顺序必须与输入顺序一致。
6. my 填写清理后的原始外语文案，zh-ch 填写对应的简体中文文案。字段值必须是 JSON 字符串；需要换行时使用 JSON 转义字符 \\n。字段值内部如果需要英文双引号，必须转义成 \\"，不能直接输出裸英文双引号；也可以改用目标语言的弯引号，例如 “阿门”。
7. 如果该行所有原始信息都为空，或确实没有可提取的正文，该行返回空字符串，但仍必须保留该 row，比如：{"row":3,"my":"","zh-ch":""}。
8. 最终只能输出一个严格合法的 JSON 数组，不要输出 Markdown、代码块、解释、前言、结语或数组以外的任何字符。

输出格式示例：
[{"row":3,"my":"原始外语文案","zh-ch":"简体中文文案"},{"row":4,"my":"","zh-ch":""}]

输入数组：
${JSON.stringify(input)}`;
}

function looksLikeClosingQuote(source: string, quoteIndex: number): boolean {
  let cursor = quoteIndex + 1;
  while (cursor < source.length && /\s/.test(source[cursor] ?? '')) cursor += 1;
  if (cursor >= source.length) return true;

  const next = source[cursor];
  if (next === ':' || next === '}' || next === ']') return true;
  if (next !== ',') return false;

  cursor += 1;
  while (cursor < source.length && /\s/.test(source[cursor] ?? '')) cursor += 1;
  if (cursor >= source.length) return true;
  if (source[cursor] === '{' || source[cursor] === ']') return true;
  if (source[cursor] !== '"') return false;

  cursor += 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === '"') {
      cursor += 1;
      while (cursor < source.length && /\s/.test(source[cursor] ?? '')) cursor += 1;
      return source[cursor] === ':';
    }
    cursor += 1;
  }
  return false;
}

export function repairBareQuotesInJsonStrings(source: string): string {
  let repaired = '';
  let insideString = false;

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? '';
    if (!insideString) {
      repaired += ch;
      if (ch === '"') insideString = true;
      continue;
    }

    if (ch === '\\') {
      repaired += ch;
      if (index + 1 < source.length) {
        repaired += source[index + 1] ?? '';
        index += 1;
      }
      continue;
    }

    if (ch !== '"') {
      repaired += ch;
      continue;
    }

    if (looksLikeClosingQuote(source, index)) {
      repaired += ch;
      insideString = false;
    } else {
      repaired += '\\"';
    }
  }

  return repaired;
}

export function escapeControlCharsInJsonStrings(source: string): string {
  let out = '';
  let insideString = false;

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? '';
    if (!insideString) {
      out += ch;
      if (ch === '"') insideString = true;
      continue;
    }

    if (ch === '\\') {
      out += ch;
      if (index + 1 < source.length) {
        out += source[index + 1] ?? '';
        index += 1;
      }
      continue;
    }

    if (ch === '"') {
      out += ch;
      insideString = false;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (code === 0x0a) out += '\\n';
      else if (code === 0x0d) out += '\\r';
      else if (code === 0x09) out += '\\t';
      else if (code === 0x08) out += '\\b';
      else if (code === 0x0c) out += '\\f';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }

    out += ch;
  }

  return out;
}

export function repairInvalidBackslashEscapesInJsonStrings(source: string): string {
  let out = '';
  let insideString = false;

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? '';
    if (!insideString) {
      out += ch;
      if (ch === '"') insideString = true;
      continue;
    }

    if (ch === '"') {
      out += ch;
      insideString = false;
      continue;
    }

    if (ch === '\\') {
      const next = source[index + 1] ?? '';
      const validSimple =
        next === '"' ||
        next === '\\' ||
        next === '/' ||
        next === 'b' ||
        next === 'f' ||
        next === 'n' ||
        next === 'r' ||
        next === 't';
      const validUnicode =
        next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(index + 2, index + 6));
      if (validSimple) {
        out += `\\${next}`;
        index += 1;
      } else if (validUnicode) {
        out += source.slice(index, index + 6);
        index += 5;
      } else if (next) {
        out += `\\\\${next}`;
        index += 1;
      } else {
        out += '\\\\';
      }
      continue;
    }

    out += ch;
  }

  return out;
}

export function parseModelJson(candidate: string): unknown {
  try {
    return JSON.parse(candidate) as unknown;
  } catch (initialError) {
    const controlFixed = escapeControlCharsInJsonStrings(candidate);
    const quoteAndControlFixed = escapeControlCharsInJsonStrings(
      repairBareQuotesInJsonStrings(candidate),
    );
    const fullFixed = repairInvalidBackslashEscapesInJsonStrings(quoteAndControlFixed);
    const attempts = [controlFixed, quoteAndControlFixed, fullFixed].filter(
      (attempt, idx, arr) => attempt !== candidate && arr.indexOf(attempt) === idx,
    );

    if (attempts.length === 0) {
      throw Error(
        `模型返回 JSON 格式错误：${initialError instanceof Error ? initialError.message : String(initialError)}`,
      );
    }

    let lastRepairError: unknown = initialError;
    for (const attempt of attempts) {
      try {
        return JSON.parse(attempt) as unknown;
      } catch (repairError) {
        lastRepairError = repairError;
      }
    }

    throw Error(
      `模型返回 JSON 格式错误，自动修复后仍无法解析：${lastRepairError instanceof Error ? lastRepairError.message : String(lastRepairError)}`,
    );
  }
}

export function parseModelJsonArray(responseText: string): unknown[] {
  const stripped = responseText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  const start = stripped.indexOf('[');
  const end = stripped.lastIndexOf(']');
  if (start < 0 || end < start) {
    throw Error(`模型返回中没有 JSON 数组：${stripped.slice(0, 240)}`);
  }

  const parsed = parseModelJson(stripped.slice(start, end + 1));
  if (!Array.isArray(parsed)) {
    throw Error('模型返回的 JSON 不是数组');
  }
  return parsed;
}

export function parseOrganizerBatchJson(
  responseText: string,
  expectedRows: readonly number[],
): { results: ModelRowResult[]; missingRows: number[] } {
  const parsed = parseModelJsonArray(responseText);
  const expected = new Set(expectedRows);
  const seen = new Set<number>();
  const results: ModelRowResult[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rowNumber = Number(rec.row);
    if (!Number.isInteger(rowNumber) || !expected.has(rowNumber)) continue;
    if (seen.has(rowNumber)) continue;
    seen.add(rowNumber);
    results.push({
      rowNumber,
      my: cleanCell(rec.my),
      zh: cleanCell(rec['zh-ch'] ?? rec.zh_ch ?? rec.zh),
    });
  }

  return {
    results,
    missingRows: expectedRows.filter((r) => !seen.has(r)),
  };
}

export function loadCategoryData(rows: readonly (readonly string[])[]): {
  categories: string[];
  examples: ClassificationExample[];
} {
  const categories: string[] = [];
  const examples: ClassificationExample[] = [];
  const incompleteRows: number[] = [];

  const body = rows.slice(1);
  for (let i = 0; i < body.length; i++) {
    const row = body[i] ?? [];
    const rowNumber = i + 2;
    const category = cleanCell(row[0]);
    const exampleText = cleanCell(row[1]);
    const exampleCategory = cleanCell(row[2]);

    if (category && !categories.includes(category)) {
      categories.push(category);
    }
    if (exampleText || exampleCategory) {
      if (!exampleText || !exampleCategory) incompleteRows.push(rowNumber);
      else examples.push({ text: exampleText, category: exampleCategory });
    }
  }

  if (categories.length === 0) {
    throw Error('分类表 A2:A 没有任何可用分类');
  }
  if (incompleteRows.length > 0) {
    throw Error(
      `分类表 B/C 列的示例必须同时填写文案和分类；不完整的行：${incompleteRows.join('、')}`,
    );
  }

  const allowed = new Set(categories);
  const invalidSet = new Set<string>();
  for (const ex of examples) {
    if (!allowed.has(ex.category)) invalidSet.add(ex.category);
  }
  if (invalidSet.size > 0) {
    throw Error(`分类表 C 列含有不在 A 列目录中的分类：${[...invalidSet].sort().join('、')}`);
  }

  return { categories, examples };
}

export function buildClassificationPrompt(
  items: readonly ClassificationItem[],
  categories: readonly string[],
  examples: readonly ClassificationExample[],
): string {
  return `你是一个只能使用指定分类目录的文案分类器。请为每条文案选择最合适的现有分类。

【最高优先级硬性限制】
下面的“分类目录”是唯一合法答案来源，也是一个封闭集合。
- category 必须直接从分类目录数组中选择并逐字复制，禁止自行生成分类名称。
- 绝对不能创建目录外分类，也不能改写、缩写、扩写、组合、拆分、翻译或纠正目录中的分类名称。
- 即使你认为目录外的名称更准确，也禁止使用；只能选择目录中语义最接近的一项。

分类目录：
${JSON.stringify(categories)}

已标注示例：
${JSON.stringify(examples)}

待分类文案：
${JSON.stringify(items)}

执行规则：
1. 参考已标注示例判断语义，但示例不能扩大分类目录；最终分类仍必须来自分类目录。
2. 每条待分类文案必须返回一项；row 必须原样保留输入中的真实表格行号。
3. 信息不足或没有完全匹配的分类时，必须从分类目录中选择最接近的一项，不能回答“其他”、空值或新分类。
4. 每个 row 只能出现一次，不得遗漏、重复或增加行号。
5. 输出前逐项自检：确认每个 category 都能在分类目录数组中找到完全相同的字符串；如找不到，必须替换为目录内分类后再输出。
6. 最终只返回严格合法的 JSON 数组，不要 Markdown、代码块、解释、前言或结语。
7. 格式必须是：[{"row":2,"category":"从分类目录逐字复制的名称"}]`;
}

export function parseClassificationResponsePartial(
  responseText: string,
  expectedRows: readonly number[],
  categories: readonly string[],
): {
  results: ClassificationResult[];
  retryRows: number[];
  errors: string[];
} {
  const payload = parseModelJsonArray(responseText);
  const expected = new Set(expectedRows);
  const allowed = new Set(categories);
  const seen = new Set<number>();
  const results = new Map<number, ClassificationResult>();
  const retryRows = new Set<number>();
  const errors: string[] = [];

  for (const item of payload) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push('JSON 数组内存在非对象项目');
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rowNumber = Number(rec.row);
    if (!Number.isInteger(rowNumber)) {
      errors.push(`模型返回了无效行号：${cleanCell(rec.row) || '（空）'}`);
      continue;
    }
    if (!expected.has(rowNumber)) {
      errors.push(`模型返回了不属于本批次的行号：${rowNumber}`);
      continue;
    }
    if (seen.has(rowNumber)) {
      errors.push(`模型重复返回第 ${rowNumber} 行`);
      retryRows.add(rowNumber);
      results.delete(rowNumber);
      continue;
    }
    seen.add(rowNumber);

    const category = cleanCell(rec.category);
    if (!allowed.has(category)) {
      errors.push(`第 ${rowNumber} 行返回了目录外分类：${category || '（空）'}`);
      retryRows.add(rowNumber);
      continue;
    }
    results.set(rowNumber, { rowNumber, category });
  }

  const missingRows = expectedRows.filter((r) => !results.has(r) && !retryRows.has(r));
  if (missingRows.length > 0) {
    errors.push(`模型返回的行号不完整；缺少第 ${missingRows.join('、')} 行`);
    for (const r of missingRows) retryRows.add(r);
  }

  return {
    results: expectedRows.flatMap((r) => {
      const hit = results.get(r);
      return hit ? [hit] : [];
    }),
    retryRows: expectedRows.filter((r) => retryRows.has(r)),
    errors,
  };
}

export function splitBatchesByCountAndChars<T>(
  items: readonly T[],
  maxItems: number,
  maxCharacters: number,
  charLengthOf: (item: T) => number,
): T[][] {
  const safeMaxItems = Math.max(1, Math.floor(maxItems));
  const safeMaxChars = Math.max(1, Math.floor(maxCharacters));
  const batches: T[][] = [];
  let current: T[] = [];
  let charCount = 0;

  for (const item of items) {
    const len = Math.max(0, charLengthOf(item));
    if (current.length > 0 && (current.length >= safeMaxItems || charCount + len > safeMaxChars)) {
      batches.push(current);
      current = [];
      charCount = 0;
    }
    current.push(item);
    charCount += len;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function isFatalStudioError(message: string): boolean {
  return /permission|denied|access|权限|授权|quota|rate.?limit|resource.?exhausted|too many requests|weighted tokens|配额|限额|频率限制|LOGIN_REQUIRED|VERIFICATION_REQUIRED|QUOTA_EXCEEDED/i.test(
    message,
  );
}
