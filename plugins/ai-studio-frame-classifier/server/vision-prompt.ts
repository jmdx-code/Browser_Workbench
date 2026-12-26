import type { PluginHostSdk } from '../../../src/shared/plugin-sdk.js';
import { parseA1CatalogRange, parseA1RangeOrCell } from '../../_shared/sheet-batch-filter.js';
import {
  parseSpreadsheetGid,
  quoteSheetTitle,
  resolveSheetTabMeta,
} from '../../_shared/sheets-kit.js';
import type { CatalogCategoryItem, CatalogInspectResult } from './types.js';

const NON_VISION_FREE_MODEL_RE =
  /(?:^|-)(?:image|live|audio|tts|omni|decision|embedding|embed|veo|imagen|robotics|learnlm|aqa|transcribe|nano-banana)(?:-|$)/i;

export function isAllowedFreeVisionModel(model: {
  readonly id: string;
  readonly paid: boolean;
}): boolean {
  const id = model.id.trim();
  if (!id) return false;
  if (model.paid) return false;
  if (!/^gemini-/i.test(id)) return false;
  if (NON_VISION_FREE_MODEL_RE.test(id)) return false;
  return true;
}

/**
 * Loads the read-only closed classification catalog strictly from the configured spreadsheet URL
 * (respecting `gid`, including `gid=0`) and A1 cell range:
 * - 1-column range (e.g. `B3:B80`): category names only.
 * - 2-column range (e.g. `B3:C80`): left column = strict output category name, right column = per-category rule/description.
 * - Optional `catalogRuleRange` (e.g. `B1` or `E2:E6`): in-sheet global classification rules fetched in the same batchGet.
 * Never writes to the catalog sheet; throws clearly if range is invalid, too wide (>2 cols), or empty.
 */
export async function loadCatalogFromSheet(
  host: PluginHostSdk,
  catalogSheetUrl: string,
  catalogRange: string,
  catalogRuleRange = '',
): Promise<CatalogInspectResult> {
  const cleanUrl = catalogSheetUrl.trim();
  if (!cleanUrl) throw Error('CATALOG_URL_EMPTY: 请填写分类项目表格链接');
  const parsedRange = parseA1CatalogRange(catalogRange);
  if (!parsedRange) {
    throw Error(
      `CATALOG_RANGE_INVALID: 分类项目读取范围无效（${catalogRange}），请填写如 B3:B80 或 B3:C80`,
    );
  }
  const colSpan = parsedRange.endCol - parsedRange.startCol + 1;
  if (colSpan > 2) {
    throw Error(
      `CATALOG_RANGE_TOO_WIDE: 分类项目读取范围仅支持 1 列（如 B3:B80）或 2 列（如 B3:C80，左列分类名、右列判定说明），当前为 ${colSpan} 列`,
    );
  }

  const rawRuleRange = catalogRuleRange.trim();
  const parsedRuleRange = rawRuleRange ? parseA1RangeOrCell(rawRuleRange) : null;
  if (rawRuleRange && !parsedRuleRange) {
    throw Error(
      `CATALOG_RULE_RANGE_INVALID: 补充规则格格式无效（${catalogRuleRange}），请填写如 B1 或 E2:E6`,
    );
  }

  const gid = parseSpreadsheetGid(cleanUrl);
  const meta = await resolveSheetTabMeta({
    host,
    spreadsheetUrlOrId: cleanUrl,
    ...(gid !== null ? { gid, strictGid: true } : {}),
    priority: 'gid-first',
  });
  if (parsedRange.endCol >= meta.columnCount && meta.columnCount > 0) {
    throw Error(
      `CATALOG_RANGE_OUT_OF_BOUNDS: 范围 ${parsedRange.normalized} 超出工作表「${meta.sheetTitle}」列数`,
    );
  }
  if (parsedRuleRange && parsedRuleRange.endCol >= meta.columnCount && meta.columnCount > 0) {
    throw Error(
      `CATALOG_RULE_RANGE_OUT_OF_BOUNDS: 补充规则范围 ${parsedRuleRange.normalized} 超出工作表「${meta.sheetTitle}」列数`,
    );
  }

  const sheetPrefix = quoteSheetTitle(meta.sheetTitle);
  const fullRange = `${sheetPrefix}!${parsedRange.normalized}`;
  const fullRuleRange = parsedRuleRange ? `${sheetPrefix}!${parsedRuleRange.normalized}` : '';

  let grid: string[][] = [];
  let ruleGrid: string[][] = [];
  if (typeof host.googleSheets.readRanges === 'function') {
    const rangesToRead = fullRuleRange ? [fullRange, fullRuleRange] : [fullRange];
    const res = await host.googleSheets.readRanges(meta.spreadsheetId, rangesToRead, {
      renderOption: 'FORMATTED_VALUE',
      majorDimension: 'ROWS',
    });
    grid = res[0] ?? [];
    ruleGrid = fullRuleRange ? (res[1] ?? []) : [];
  } else {
    const dual = await host.googleSheets.readSheetValues(meta.spreadsheetId, meta.sheetTitle);
    const rows = dual.formattedRows.length > 0 ? dual.formattedRows : dual.formulaRows;
    const endIdx = parsedRange.endRow !== null ? parsedRange.endRow : rows.length;
    for (let r = parsedRange.startRow - 1; r < Math.min(endIdx, rows.length); r += 1) {
      grid.push((rows[r] ?? []).slice(parsedRange.startCol, parsedRange.endCol + 1));
    }
    if (parsedRuleRange) {
      const ruleEndIdx = parsedRuleRange.endRow !== null ? parsedRuleRange.endRow : rows.length;
      for (let r = parsedRuleRange.startRow - 1; r < Math.min(ruleEndIdx, rows.length); r += 1) {
        ruleGrid.push((rows[r] ?? []).slice(parsedRuleRange.startCol, parsedRuleRange.endCol + 1));
      }
    }
  }

  const seen = new Set<string>();
  const categories: string[] = [];
  const items: CatalogCategoryItem[] = [];
  let totalNonEmpty = 0;
  let duplicateRemoved = 0;
  const twoColMode = colSpan === 2;

  for (const row of grid) {
    const name = String(row[0] ?? '').trim();
    if (!name) continue;
    const description = twoColMode ? String(row[1] ?? '').trim() : '';
    totalNonEmpty += 1;
    if (seen.has(name)) {
      duplicateRemoved += 1;
      continue;
    }
    seen.add(name);
    categories.push(name);
    items.push({ name, description });
  }

  if (categories.length === 0) {
    throw Error(
      `CATALOG_EMPTY: 分类表「${meta.sheetTitle}」范围 ${parsedRange.normalized} 中没有任何有效分类项，已中止执行`,
    );
  }

  const ruleLines: string[] = [];
  for (const row of ruleGrid) {
    for (const cell of row) {
      const text = String(cell ?? '').trim();
      if (text) ruleLines.push(text);
    }
  }
  const globalRuleText = ruleLines.join('\n').slice(0, 4000);
  const hasDescriptions = items.some((it) => Boolean(it.description));

  return {
    spreadsheetId: meta.spreadsheetId,
    spreadsheetTitle: meta.spreadsheetTitle,
    sheetId: meta.sheetId,
    sheetTitle: meta.sheetTitle,
    range: parsedRange.normalized,
    hasDescriptions,
    categories,
    items,
    ruleRange: parsedRuleRange?.normalized ?? '',
    globalRuleText,
    totalNonEmpty,
    duplicateRemoved,
  };
}

function formatMsShort(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}

/**
 * Builds a pure vision-only closed-catalog classification prompt.
 * NEVER includes post caption text or image URLs!
 */
export function buildVisionClassificationPrompt(input: {
  readonly visualKind: 'video_frames_with_thumb' | 'video_frames_only' | 'image_only';
  readonly frameCols: number;
  readonly frameMs: readonly number[];
  readonly categories: readonly string[];
  readonly catalogItems?: readonly CatalogCategoryItem[];
  readonly globalRuleText?: string;
  readonly retryFeedback?: string;
}): string {
  let imageGuide = '';
  let judgePrinciple = '';
  if (input.visualKind === 'image_only') {
    imageGuide = '已附加 1 张图文贴文图片，请直接根据该图片的真实视觉内容判断画面分类。';
    judgePrinciple =
      '请以图片中占比最高、最核心的视觉内容为准，忽略角落水印与装饰边框（如本目录专属规则另有优先级要求，以专属规则为准）。';
  } else {
    const orderNote =
      input.frameMs.length > 0 && input.frameCols > 0
        ? `第 1 张附件是视频关键镜头编号拼图（每行 ${input.frameCols} 格，按从左到右、从上到下顺序对应时间点：${input.frameMs.map((t, i) => `#${i + 1} (${formatMsShort(t)})`).join('、')}；末尾空白格不算画面）`
        : '第 1 张附件是视频关键镜头编号拼图（顶部标注了总帧数与视频总时长，按从左到右、从上到下顺序排列，每格上方黑条标注了编号、镜头时段/累计时长及占全片时长百分比 (%)；末尾空白格不算画面）';
    imageGuide =
      input.visualKind === 'video_frames_with_thumb'
        ? `${orderNote}。第 2 张附件是视频缩略图仅作辅助参考，请以第 1 张镜头拼图为主判断整段视频的核心画面分类。`
        : `${orderNote}。请仅根据这张镜头拼图判断整段视频的核心画面分类。`;
    judgePrinciple =
      '若拼图各格出现不同镜头，必须重点参考每格上方标注的时长占比 (%) 与时段进行加权判断：按主体/元素分类时，以时长占比最高（尤其是高亮百分比）的核心主画面为准，占比低于 15% 的极短片头推门/转场/片尾镜头不要喧宾夺主；按剪辑/拍摄形式分类时重点观察各格机位、景别、占比分布与切换频率。除非专属规则另有说明，否则忽略片头/片尾关注引导、底部字幕条和角落水印。';
  }

  const ruleText = (input.globalRuleText ?? '').trim();
  const customRuleBlock = ruleText ? `\n\n【本分类目录专属规则（必须严格遵守）】\n${ruleText}` : '';

  const hasItemRules = Boolean(input.catalogItems?.some((it) => Boolean(it.description.trim())));
  const catalogBlock = hasItemRules
    ? `分类目录（封闭集合，共 ${input.categories.length} 项；输出时 category 必须逐字等于引号内的【分类原名】，严禁包含“判定说明”文字）：\n${(
        input.catalogItems ?? []
      )
        .map((it) =>
          it.description.trim()
            ? `- ${JSON.stringify(it.name)} ｜ 判定说明：${it.description.trim()}`
            : `- ${JSON.stringify(it.name)}`,
        )
        .join('\n')}`
    : `分类目录（封闭集合，共 ${input.categories.length} 项）：\n${JSON.stringify(input.categories)}`;

  const retryBlock = input.retryFeedback
    ? `\n\n【重试提醒】上一次回复未通过目录校验：${input.retryFeedback}。本次必须只返回分类目录中的完全相同原名。`
    : '';

  return `你是一个封闭目录的视觉画面分类器。请严格依据附件中的真实图片内容进行判断。

【图片说明】
${imageGuide}

【判断原则】
${judgePrinciple}${customRuleBlock}

【最高优先级硬性限制】
- 只能从下面的“分类目录”中选择 1 个最符合的分类原名并逐字复制。
- 绝对禁止自造分类、改名、缩写、扩写、组合、翻译、附带判定说明、加标点或输出解释。
- 只能输出严格合法的 JSON 对象，格式必须为：{"category":"分类目录原名"}
- 不要输出 Markdown 代码块、前言、结语或任何多余字符。

${catalogBlock}${retryBlock}`;
}

export function parseVisionClassificationResponse(
  rawText: string,
  categories: readonly string[],
):
  | { readonly ok: true; readonly category: string }
  | { readonly ok: false; readonly reason: string } {
  const allowed = new Set(categories);
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!stripped) {
    return { ok: false, reason: '模型返回为空' };
  }

  // 1. Strict JSON object parsing
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const candidate = typeof rec['category'] === 'string' ? rec['category'].trim() : '';
        if (!candidate) {
          return { ok: false, reason: '模型返回的 JSON 缺少有效 category 字段' };
        }
        if (allowed.has(candidate)) {
          return { ok: true, category: candidate };
        }
        return { ok: false, reason: `模型返回了目录外分类：「${candidate}」` };
      }
    } catch {
      // Fall through to exact single-line check
    }
  }

  // 2. Accept ONLY if the entire trimmed reply verbatim equals a catalog entry
  if (allowed.has(stripped)) {
    return { ok: true, category: stripped };
  }

  return {
    ok: false,
    reason: `回复未通过严格目录校验：${stripped.replace(/\s+/g, ' ').slice(0, 80)}`,
  };
}

export interface BatchVisionPromptItem {
  readonly index: number;
  readonly visualKind: 'video_frames_with_thumb' | 'video_frames_only' | 'image_only';
  readonly imageCount: number;
}

export function buildBatchVisionClassificationPrompt(input: {
  readonly items: readonly BatchVisionPromptItem[];
  readonly categories: readonly string[];
  readonly catalogItems?: readonly CatalogCategoryItem[];
  readonly globalRuleText?: string;
  readonly retryFeedback?: string;
}): string {
  const itemLines = input.items.map((it) => {
    const kindDesc =
      it.visualKind === 'image_only'
        ? '图文贴图片'
        : it.imageCount >= 2
          ? '视频关键镜头拼图 + 辅助缩略图（共 2 张，以镜头拼图为主）'
          : '视频关键镜头编号拼图（顶部标有总帧数与总时长，每格上方黑条标有编号、镜头时段/累计时长及全片时长占比 (%)；末尾空白格不算画面）';
    return `- ITEM #${it.index}：${kindDesc}`;
  });

  const ruleText = (input.globalRuleText ?? '').trim();
  const customRuleBlock = ruleText ? `\n\n【本分类目录专属规则（必须严格遵守）】\n${ruleText}` : '';

  const hasItemRules = Boolean(input.catalogItems?.some((it) => Boolean(it.description.trim())));
  const catalogBlock = hasItemRules
    ? `分类目录（封闭集合，共 ${input.categories.length} 项；输出时 category 必须逐字等于引号内的【分类原名】，严禁包含“判定说明”文字）：\n${(
        input.catalogItems ?? []
      )
        .map((it) =>
          it.description.trim()
            ? `- ${JSON.stringify(it.name)} ｜ 判定说明：${it.description.trim()}`
            : `- ${JSON.stringify(it.name)}`,
        )
        .join('\n')}`
    : `分类目录（封闭集合，共 ${input.categories.length} 项）：\n${JSON.stringify(input.categories)}`;

  const retryBlock = input.retryFeedback
    ? `\n\n【重试提醒】上一次回复未通过目录校验：${input.retryFeedback}。本次必须为全部编号返回分类目录中的完全相同原名。`
    : '';

  return `你是一个封闭目录的视觉画面批量分类器。本次共附加 ${input.items.length} 个独立贴文条目，每张图片顶部的黑色标题条都印有唯一编号（如 ITEM #1、ITEM #2……）。请严格按每张图片顶部的 ITEM 编号逐条独立判断，绝对不要错位！

【待分类条目清单】
${itemLines.join('\n')}

【判断原则】
- 逐条独立观察对应 ITEM #编号 的图片内容，不要让相邻条目的内容互相干扰。
- 视频镜头拼图必须重点参考每格上方标注的时长占比 (%) 加权判断，以时长占比最高（高亮百分比）的核心主画面为准，占比低于 15% 的片头推门/过渡/片尾画面不要喧宾夺主；忽略关注引导、角落水印和底部字幕条（如专属规则另有要求，以专属规则为准）。${customRuleBlock}

【最高优先级硬性限制】
- 每条只能从下面的“分类目录”中选择 1 个最符合的分类原名并逐字复制。
- 绝对禁止自造分类、改名、缩写、扩写、组合、翻译、附带判定说明、漏项或重复编号。
- 只能输出严格合法的 JSON 对象，格式必须为：
{"results":[{"index":1,"category":"分类目录原名"},{"index":2,"category":"分类目录原名"}]}
- 不要输出 Markdown 代码块、前言、结语或任何多余字符。

${catalogBlock}${retryBlock}`;
}

export interface BatchVisionParseResult {
  readonly accepted: ReadonlyMap<number, string>;
  readonly missingIndices: readonly number[];
  readonly invalidDetails: readonly string[];
}

export function parseBatchVisionClassificationResponse(
  rawText: string,
  expectedIndices: readonly number[],
  categories: readonly string[],
): BatchVisionParseResult {
  const allowed = new Set(categories);
  const expectedSet = new Set(expectedIndices);
  const accepted = new Map<number, string>();
  const invalidDetails: string[] = [];

  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!stripped) {
    return {
      accepted,
      missingIndices: [...expectedIndices],
      invalidDetails: ['模型返回为空'],
    };
  }

  let rawEntries: unknown[] | null = null;
  const tryParseJson = (snippet: string): unknown[] | null => {
    try {
      const parsed = JSON.parse(snippet) as unknown;
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object') {
        const rec = parsed as Record<string, unknown>;
        if (Array.isArray(rec['results'])) return rec['results'] as unknown[];
        if (Array.isArray(rec['items'])) return rec['items'] as unknown[];
      }
    } catch {
      return null;
    }
    return null;
  };

  rawEntries = tryParseJson(stripped);
  if (!rawEntries) {
    const objStart = stripped.indexOf('{');
    const objEnd = stripped.lastIndexOf('}');
    if (objStart >= 0 && objEnd > objStart) {
      rawEntries = tryParseJson(stripped.slice(objStart, objEnd + 1));
    }
  }
  if (!rawEntries) {
    const arrStart = stripped.indexOf('[');
    const arrEnd = stripped.lastIndexOf(']');
    if (arrStart >= 0 && arrEnd > arrStart) {
      rawEntries = tryParseJson(stripped.slice(arrStart, arrEnd + 1));
    }
  }

  if (!rawEntries) {
    return {
      accepted,
      missingIndices: [...expectedIndices],
      invalidDetails: [`批量回复不是合法 JSON：${stripped.replace(/\s+/g, ' ').slice(0, 80)}`],
    };
  }

  const conflicted = new Set<number>();
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawIdx = rec['index'] ?? rec['id'] ?? rec['item'];
    const idxNum =
      typeof rawIdx === 'number'
        ? Math.trunc(rawIdx)
        : typeof rawIdx === 'string'
          ? Number.parseInt(rawIdx.replace(/^[^\d]*/, ''), 10)
          : Number.NaN;
    if (!Number.isFinite(idxNum) || !expectedSet.has(idxNum)) continue;
    const cat = typeof rec['category'] === 'string' ? rec['category'].trim() : '';
    if (!cat) {
      invalidDetails.push(`ITEM #${idxNum} 缺少 category`);
      continue;
    }
    if (!allowed.has(cat)) {
      invalidDetails.push(`ITEM #${idxNum} 返回目录外分类「${cat}」`);
      continue;
    }
    const prev = accepted.get(idxNum);
    if (prev && prev !== cat) {
      accepted.delete(idxNum);
      conflicted.add(idxNum);
      invalidDetails.push(`ITEM #${idxNum} 出现冲突重复分类`);
      continue;
    }
    if (!conflicted.has(idxNum)) {
      accepted.set(idxNum, cat);
    }
  }

  const missingIndices = expectedIndices.filter((idx) => !accepted.has(idx));
  return { accepted, missingIndices, invalidDetails };
}
