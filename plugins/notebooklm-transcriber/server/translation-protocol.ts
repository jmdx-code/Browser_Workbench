import { createHash } from 'node:crypto';
import type { WorkspaceRowRecord } from './types.js';

export const NOTEBOOK_CHAT_INPUT_LABELS = ['查询框', '查詢方塊', 'Query box'] as const;

export interface BatchTranslationSourceItem {
  readonly rowId: string;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly transcriptText?: string;
}

export interface ChatTurnSnapshot {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly complete?: boolean;
}

export function stripSourceSuffix(sourceName: string): string {
  let value = String(sourceName || '').trim();
  const queryIndex = value.indexOf('?');
  if (queryIndex >= 0) value = value.slice(0, queryIndex);
  const fragmentIndex = value.indexOf('#', 1);
  if (fragmentIndex >= 0) value = value.slice(0, fragmentIndex);
  return value.replace(/\.[a-z0-9]{1,10}$/i, '').trim();
}

export function normalizeSourceName(value: string): string {
  return stripSourceSuffix(value).replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

export function sourceNamesMatch(left: string, right: string): boolean {
  return Boolean(left && right && normalizeSourceName(left) === normalizeSourceName(right));
}

export function buildBatchTranslationPrompt(params: {
  readonly marker: string;
  readonly targetLang: string;
  readonly customPrompt?: string;
  readonly items: readonly BatchTranslationSourceItem[];
}): string {
  const cleanCustom = (params.customPrompt ?? '').trim();
  const baseLines = [
    `请将当前选中的所有来源分别根据转录原文完整翻译成${params.targetLang || '中国大陆通用的简体中文'}。`,
    cleanCustom || '保留原有段落结构与讲话人意图，不要总结或删减。',
    '输出格式必须为严格合法的 JSON 数组，不要输出 Markdown 代码块、解释文字或多余内容。',
    'JSON 数组每项格式为：[{"source_name":"来源名","zh":"完整目标语言翻译"}]',
    `待翻译来源参考：${params.items.map((it) => it.sourceName).join('、')}`,
    `本次请求标记：[NLM:${params.marker}]（仅用于区分请求，不要输出标记）。`,
  ];
  return baseLines.join('\n');
}

export function extractJsonArrayCandidates(text: string): Array<{ raw: string; value: unknown[] }> {
  const source = String(text || '');
  const candidates: Array<{ raw: string; value: unknown[] }> = [];
  for (let start = source.indexOf('['); start >= 0; start = source.indexOf('[', start + 1)) {
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let index = start; index < source.length; index += 1) {
      const char = source[index] ?? '';
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '"') {
        quote = char;
        continue;
      }
      if (char === '[') depth += 1;
      else if (char === ']') {
        depth -= 1;
        if (depth === 0) {
          const raw = source.slice(start, index + 1);
          try {
            let value: unknown;
            try {
              value = JSON.parse(raw);
            } catch {
              value = JSON.parse(raw.replace(/"source\\_name"\s*:/g, '"source_name":'));
            }
            if (Array.isArray(value)) candidates.push({ raw, value });
          } catch {
            // Ignore incomplete streaming chunks
          }
          break;
        }
      }
    }
  }
  return candidates;
}

export function stripNotebookLmCitations(text: string): string {
  return String(text || '')
    .replace(/[ \t]*\[\d+(?:\s*[,，\-–]\s*\d+)*\]/g, '')
    .replace(/[ \t]+([，。！？；：、])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function mergeBatchTranslationPayload(
  payload: readonly unknown[],
  items: readonly BatchTranslationSourceItem[],
): {
  translated: Array<{ item: BatchTranslationSourceItem; translation: string }>;
  missing: BatchTranslationSourceItem[];
  unknown: unknown[];
} {
  const unmatched = [...items];
  const translated: Array<{ item: BatchTranslationSourceItem; translation: string }> = [];
  const unknown: unknown[] = [];

  for (const rawEntry of payload) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      unknown.push(rawEntry);
      continue;
    }
    const candidate = rawEntry as { source_name?: unknown; zh?: unknown };
    const srcName = typeof candidate.source_name === 'string' ? candidate.source_name : '';
    const zh = typeof candidate.zh === 'string' ? stripNotebookLmCitations(candidate.zh) : '';
    if (!srcName.trim() || !zh) {
      unknown.push(rawEntry);
      continue;
    }

    const dupCount = payload.filter((other) => {
      if (!other || typeof other !== 'object' || Array.isArray(other)) return false;
      const otherName = (other as { source_name?: unknown }).source_name;
      return typeof otherName === 'string' && sourceNamesMatch(otherName, srcName);
    }).length;
    if (dupCount > 1) {
      unknown.push(rawEntry);
      continue;
    }

    const matches = unmatched.filter((it) => sourceNamesMatch(srcName, it.sourceName));
    if (matches.length !== 1 || !matches[0]) {
      unknown.push(rawEntry);
      continue;
    }
    const matched = matches[0];
    const idx = unmatched.indexOf(matched);
    if (idx < 0) {
      unknown.push(rawEntry);
      continue;
    }
    unmatched.splice(idx, 1);
    translated.push({ item: matched, translation: zh });
  }

  return { translated, missing: unmatched, unknown };
}

export function locateTranslationReply(
  turns: readonly ChatTurnSnapshot[],
  marker: string,
): { accepted: boolean; ambiguous: boolean; text: string; complete: boolean } {
  const token = `[NLM:${marker}]`;
  const matchIndices: number[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (turn && turn.role === 'user' && turn.text.includes(token)) {
      matchIndices.push(i);
    }
  }
  if (matchIndices.length !== 1 || matchIndices[0] === undefined) {
    return { accepted: false, ambiguous: matchIndices.length > 1, text: '', complete: false };
  }
  const tail = turns.slice(matchIndices[0] + 1);
  if (tail.some((t) => t.role === 'user')) {
    return { accepted: true, ambiguous: true, text: '', complete: false };
  }
  const replies = tail.filter((t) => t.role === 'assistant');
  return {
    accepted: true,
    ambiguous: false,
    text: replies
      .map((t) => t.text)
      .join('\n')
      .trim(),
    complete: replies.length > 0 && replies.every((t) => Boolean(t.complete)),
  };
}

export class TranslationReplyTracker {
  private text = '';
  private changedAt = 0;
  private idleAt: number | undefined;

  inspect(
    text: string,
    generating: boolean,
    inputReady: boolean,
    now: number,
  ): {
    state: 'waiting' | 'generating' | 'checking' | 'done' | 'invalid' | 'uncertain';
    payload?: unknown[];
  } {
    if (text !== this.text) {
      this.text = text;
      this.changedAt = now;
      this.idleAt = undefined;
    }
    if (generating) {
      this.idleAt = undefined;
      return { state: 'generating' };
    }
    if (!text.trim()) {
      return { state: 'waiting' };
    }
    this.idleAt ??= now;
    if (now - this.changedAt < 2500 || now - this.idleAt < 2500) {
      return { state: 'checking' };
    }
    if (!inputReady) {
      return { state: now - this.idleAt > 20_000 ? 'uncertain' : 'checking' };
    }
    const candidates = extractJsonArrayCandidates(text).filter((c) =>
      c.value.every((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const rec = entry as { source_name?: unknown; zh?: unknown };
        return typeof rec.source_name === 'string' && typeof rec.zh === 'string';
      }),
    );
    if (candidates.length === 1 && candidates[0]) {
      return { state: 'done', payload: candidates[0].value };
    }
    return { state: 'invalid' };
  }
}

export function extractSheetTargetKey(databaseUrl: string): string {
  try {
    const u = new URL(databaseUrl.trim());
    const idMatch = /\/d\/([^/]+)/.exec(u.pathname);
    const spreadsheetId = idMatch?.[1] ?? '';
    const gid =
      u.searchParams.get('gid') ?? new URLSearchParams(u.hash.replace(/^#/, '')).get('gid') ?? '';
    return `${spreadsheetId}:${gid}`;
  } catch {
    return databaseUrl.trim();
  }
}

export function buildRegistrationReceiptHash(params: {
  readonly databaseUrl: string;
  readonly spreadsheetId: string;
  readonly sheetTitle: string;
  readonly row: Pick<WorkspaceRowRecord, 'displayId' | 'transcript' | 'translation'>;
}): string {
  const target =
    extractSheetTargetKey(params.databaseUrl) || `${params.spreadsheetId}:${params.sheetTitle}`;
  return createHash('sha256')
    .update(
      JSON.stringify([
        target,
        params.sheetTitle,
        params.row.displayId,
        params.row.transcript,
        params.row.translation,
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

export { chunkSheetRecords } from '../../_shared/sheets-kit.js';
