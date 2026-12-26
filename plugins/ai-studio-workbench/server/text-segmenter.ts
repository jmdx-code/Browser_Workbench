import { createHash } from 'node:crypto';
import type { DirectTranslateBatchContext } from './translate-batch.js';

export const CONTEXT_INPUT_CHAR_BUDGETS: Readonly<Record<DirectTranslateBatchContext, number>> = {
  audio: 5_800,
  post: 8_000,
  ocr: 5_000,
};

export const BURMESE_AUDIO_INPUT_CHAR_BUDGET = 12_000;
export const BURMESE_DOMINANCE_THRESHOLD = 0.5;
const MYANMAR_CHAR_MATCH_RE = /[\u1000-\u109F\uAA60-\uAA7F]/g;

export function countMyanmarChars(text: string): number {
  return (text.match(MYANMAR_CHAR_MATCH_RE) ?? []).length;
}

export function isBurmeseDominantText(text: string): boolean {
  const nonWhitespaceLen = text.replace(/\s+/g, '').length;
  if (nonWhitespaceLen === 0) return false;
  return countMyanmarChars(text) / nonWhitespaceLen >= BURMESE_DOMINANCE_THRESHOLD;
}

export interface SafeTextSegment {
  readonly segmentIndex: number;
  readonly totalSegments: number;
  readonly sourceHash: string;
  readonly field: DirectTranslateBatchContext;
  readonly text: string;
  readonly joinerAfter: string;
}

export interface SegmentedTextPlan {
  readonly sourceHash: string;
  readonly field: DirectTranslateBatchContext;
  readonly maxChars: number;
  readonly segments: readonly SafeTextSegment[];
}

export function computeTranslationSourceHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

export function resolveContextInputCharBudget(
  context: DirectTranslateBatchContext,
  text?: string,
): number {
  if (context === 'audio' && text && isBurmeseDominantText(text)) {
    return BURMESE_AUDIO_INPUT_CHAR_BUDGET;
  }
  return CONTEXT_INPUT_CHAR_BUDGETS[context];
}

const URL_TOKEN_RE = /https?:\/\/[^\s"'<>]+/gi;
const NUMBERED_PREFIX_RE = /(?:^|\n)\s*(?:\(\d{1,3}\)|\d{1,3}[.)、．])\s+/g;

interface ProtectedSpan {
  readonly start: number;
  readonly end: number;
}

function findProtectedSpans(text: string): ProtectedSpan[] {
  const spans: ProtectedSpan[] = [];
  for (const match of text.matchAll(URL_TOKEN_RE)) {
    const start = match.index ?? -1;
    if (start >= 0) {
      spans.push({ start, end: start + match[0].length });
    }
  }
  for (const match of text.matchAll(NUMBERED_PREFIX_RE)) {
    const start = match.index ?? -1;
    if (start >= 0) {
      spans.push({ start, end: start + match[0].length });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

function adjustCutOutOfProtectedSpans(
  start: number,
  proposedCut: number,
  spans: readonly ProtectedSpan[],
): number {
  for (const span of spans) {
    if (span.start < proposedCut && proposedCut < span.end) {
      if (span.start > start) {
        return span.start;
      }
      // Single protected span exceeds maxChars; keep the entire span intact rather than corrupting URL
      return span.end;
    }
  }
  return proposedCut;
}

function snapCutToGraphemeBoundary(text: string, start: number, proposedCut: number): number {
  if (proposedCut >= text.length) return text.length;
  if (proposedCut <= start) return Math.min(text.length, start + 1);

  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let lastValidEnd = start;
  for (const seg of segmenter.segment(text.slice(start))) {
    const segEnd = start + seg.index + seg.segment.length;
    if (segEnd <= proposedCut) {
      lastValidEnd = segEnd;
    } else {
      if (lastValidEnd === start) {
        // First grapheme cluster itself exceeds proposedCut; never bisect a grapheme
        return segEnd;
      }
      break;
    }
  }
  return lastValidEnd > start ? lastValidEnd : proposedCut;
}

function findPreferredBreakInWindow(
  text: string,
  start: number,
  maxEnd: number,
  minAcceptableCut: number,
): { readonly cut: number; readonly joiner: string } | null {
  const windowText = text.slice(start, maxEnd);
  const candidates: Array<{ readonly re: RegExp; readonly joiner: string }> = [
    { re: /\n{2,}/g, joiner: '\n\n' },
    { re: /\n/g, joiner: '\n' },
    { re: /(?:[。！？!?]|(?:\.[ \t])|[။])/g, joiner: '' },
    { re: /[，、；,;၊][ \t]*/g, joiner: '' },
    { re: /[ \t]+/g, joiner: ' ' },
  ];

  for (const { re, joiner } of candidates) {
    let bestEnd = -1;
    for (const match of windowText.matchAll(re)) {
      const idx = match.index ?? -1;
      if (idx < 0) continue;
      const candidateCut = start + idx + match[0].length;
      if (candidateCut >= minAcceptableCut && candidateCut <= maxEnd) {
        bestEnd = candidateCut;
      }
    }
    if (bestEnd > start) {
      return { cut: bestEnd, joiner };
    }
  }
  return null;
}

/**
 * Splits long text safely under `maxChars` while preserving:
 * - Paragraphs, newlines, sentence punctuation (including Burmese `။` / `၊`)
 * - Complete URLs (`https://...`), numbered prefixes (`1. `, `(1) `)
 * - Complete Unicode grapheme clusters (Emoji ZWJ sequences, surrogate pairs, Myanmar combining clusters)
 * Rejoining `segments.map(s => s.text + s.joinerAfter).join('')` recovers the exact text structure.
 */
export function segmentTextSafely(params: {
  readonly text: string;
  readonly field: DirectTranslateBatchContext;
  readonly maxChars?: number;
}): SegmentedTextPlan {
  const { text, field } = params;
  const maxChars = Math.max(
    128,
    Math.trunc(params.maxChars ?? resolveContextInputCharBudget(field, text)),
  );
  const sourceHash = computeTranslationSourceHash(text);

  if (text.length <= maxChars) {
    return {
      sourceHash,
      field,
      maxChars,
      segments: [
        {
          segmentIndex: 0,
          totalSegments: 1,
          sourceHash,
          field,
          text,
          joinerAfter: '',
        },
      ],
    };
  }

  const protectedSpans = findProtectedSpans(text);
  const rawPieces: Array<{ readonly text: string; readonly joinerAfter: string }> = [];
  let cursor = 0;

  while (cursor < text.length) {
    if (text.length - cursor <= maxChars) {
      rawPieces.push({ text: text.slice(cursor), joinerAfter: '' });
      break;
    }

    const hardEnd = cursor + maxChars;
    const minBreak = cursor + Math.floor(maxChars * 0.45);
    const preferred = findPreferredBreakInWindow(text, cursor, hardEnd, minBreak);
    let cut = preferred ? preferred.cut : hardEnd;
    cut = adjustCutOutOfProtectedSpans(cursor, cut, protectedSpans);
    cut = snapCutToGraphemeBoundary(text, cursor, cut);
    if (cut <= cursor) {
      cut = snapCutToGraphemeBoundary(text, cursor, Math.min(text.length, cursor + maxChars));
    }

    const rawChunk = text.slice(cursor, cut);
    const trailingNewlines = rawChunk.match(/\n+$/)?.[0] ?? '';
    const trimmedRight = trailingNewlines
      ? rawChunk.slice(0, rawChunk.length - trailingNewlines.length)
      : rawChunk;
    const pieceText = trimmedRight.length > 0 ? trimmedRight : rawChunk;
    const joinerAfter =
      cut >= text.length
        ? ''
        : trailingNewlines || (preferred?.joiner === ' ' && /\s$/.test(rawChunk) ? ' ' : '');

    rawPieces.push({
      text: pieceText.trimEnd().length > 0 && joinerAfter === ' ' ? pieceText.trimEnd() : pieceText,
      joinerAfter,
    });
    cursor = cut;
  }

  const total = rawPieces.length;
  return {
    sourceHash,
    field,
    maxChars,
    segments: rawPieces.map((p, idx) => ({
      segmentIndex: idx,
      totalSegments: total,
      sourceHash,
      field,
      text: p.text,
      joinerAfter: idx < total - 1 ? p.joinerAfter : '',
    })),
  };
}

export function reassembleTranslatedSegments(
  segments: readonly SafeTextSegment[],
  translatedByIndex: ReadonlyMap<number, string>,
): {
  readonly complete: boolean;
  readonly missingSegmentIndices: number[];
  readonly joinedText: string;
} {
  const missingSegmentIndices: number[] = [];
  let joinedText = '';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    const tr = translatedByIndex.get(seg.segmentIndex);
    if (!tr || !tr.trim()) {
      missingSegmentIndices.push(seg.segmentIndex);
      continue;
    }
    joinedText += tr.trim();
    if (i < segments.length - 1) {
      joinedText += seg.joinerAfter || '\n';
    }
  }
  return {
    complete: missingSegmentIndices.length === 0,
    missingSegmentIndices,
    joinedText: missingSegmentIndices.length === 0 ? joinedText : '',
  };
}
