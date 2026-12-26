import type { PluginBrowserSessionHandle } from '../../../../src/shared/plugin-sdk.js';

export interface DateWindowState {
  readonly consecutiveOlderNonPinned: number;
}

export interface DateWindowEvalResult<T> {
  readonly accepted: T[];
  readonly shouldStopEarly: boolean;
  readonly state: DateWindowState;
}

export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

export function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function toNonNegInt(val: unknown): number | null {
  const n = asFiniteNumber(val);
  if (n === null || n < 0) return null;
  return Math.round(n);
}

export function parseHumanCount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  }
  const text = raw.replace(/\u00a0/g, ' ').trim();
  if (!text) return null;

  const compactMatch = /([0-9][0-9,]*(?:\.[0-9]+)?)\s*(亿|万|[KMBkmb])?/.exec(text);
  if (!compactMatch) return null;
  const numPart = (compactMatch[1] ?? '').replace(/,/g, '');
  const base = Number(numPart);
  if (!Number.isFinite(base) || base < 0) return null;

  const unit = (compactMatch[2] ?? '').toUpperCase();
  let multiplier = 1;
  if (unit === 'K') multiplier = 1_000;
  else if (unit === 'M') multiplier = 1_000_000;
  else if (unit === 'B') multiplier = 1_000_000_000;
  else if (compactMatch[2] === '万') multiplier = 10_000;
  else if (compactMatch[2] === '亿') multiplier = 100_000_000;

  return Math.round(base * multiplier);
}

export function parseRelativeTimeTextToEpochMs(
  text: string,
  nowMs: number = Date.now(),
): number | null {
  const clean = text.trim().toLowerCase();
  if (!clean) return null;
  if (clean.includes('just now') || clean.includes('刚刚')) {
    return nowMs;
  }

  const cnMatch = /(\d+)\s*(秒|分钟|分|小时|天|日|周|个?月|年)前/.exec(clean);
  if (cnMatch) {
    const amount = Number(cnMatch[1]);
    const unit = cnMatch[2] ?? '';
    if (!Number.isFinite(amount)) return null;
    if (unit === '秒') return nowMs - amount * 1_000;
    if (unit === '分钟' || unit === '分') return nowMs - amount * 60_000;
    if (unit === '小时') return nowMs - amount * 3_600_000;
    if (unit === '天' || unit === '日') return nowMs - amount * 86_400_000;
    if (unit === '周') return nowMs - amount * 7 * 86_400_000;
    if (unit.includes('月')) return nowMs - amount * 30 * 86_400_000;
    if (unit === '年') return nowMs - amount * 365 * 86_400_000;
  }

  const enMatch =
    /(\d+)\s*(second|sec|s|minute|min|m|hour|hr|h|day|d|week|wk|w|month|mo|year|yr|y)s?\s+ago/.exec(
      clean,
    );
  if (enMatch) {
    const amount = Number(enMatch[1]);
    const unit = enMatch[2] ?? '';
    if (!Number.isFinite(amount)) return null;
    if (unit === 'second' || unit === 'sec' || unit === 's') return nowMs - amount * 1_000;
    if (unit === 'minute' || unit === 'min' || unit === 'm') return nowMs - amount * 60_000;
    if (unit === 'hour' || unit === 'hr' || unit === 'h') return nowMs - amount * 3_600_000;
    if (unit === 'day' || unit === 'd') return nowMs - amount * 86_400_000;
    if (unit === 'week' || unit === 'wk' || unit === 'w') return nowMs - amount * 7 * 86_400_000;
    if (unit === 'month' || unit === 'mo') return nowMs - amount * 30 * 86_400_000;
    if (unit === 'year' || unit === 'yr' || unit === 'y') return nowMs - amount * 365 * 86_400_000;
  }

  return null;
}

export function extractAssignedJsonObject(html: string, marker: string): unknown | null {
  const markerIdx = html.indexOf(marker);
  if (markerIdx < 0) return null;

  let start = html.indexOf('{', markerIdx + marker.length);
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const candidate = html.slice(start, i + 1);
        try {
          return JSON.parse(candidate) as unknown;
        } catch {
          start = html.indexOf('{', i + 1);
          if (start < 0) return null;
          i = start - 1;
          depth = 0;
        }
      }
    }
  }

  return null;
}

export function evaluateGenericDateWindow<
  T extends { readonly publishedAtEpochMs: number | null; readonly isPinned: boolean },
>(
  postsBatch: readonly T[],
  dateFromMs: number | null,
  dateToMs: number | null,
  state: DateWindowState = { consecutiveOlderNonPinned: 0 },
  threshold = 5,
): DateWindowEvalResult<T> {
  const accepted: T[] = [];
  let consecutiveOlderNonPinned = state.consecutiveOlderNonPinned;
  let shouldStopEarly = false;

  const hasDateWindow = dateFromMs !== null || dateToMs !== null;
  for (const post of postsBatch) {
    const ts = post.publishedAtEpochMs;
    if (hasDateWindow && ts === null) {
      continue;
    }
    if (dateToMs !== null && ts !== null && ts > dateToMs) {
      continue;
    }
    if (dateFromMs !== null && ts !== null && ts < dateFromMs) {
      if (!post.isPinned) {
        consecutiveOlderNonPinned += 1;
        if (consecutiveOlderNonPinned >= threshold) {
          shouldStopEarly = true;
          break;
        }
      }
      continue;
    }
    consecutiveOlderNonPinned = 0;
    accepted.push(post);
  }

  return {
    accepted,
    shouldStopEarly,
    state: { consecutiveOlderNonPinned },
  };
}

export async function readPageTextSummary(session: PluginBrowserSessionHandle): Promise<string> {
  return session.page.evaluate(() => {
    const title = document.title || '';
    const text = document.body?.innerText || '';
    return `${title}\n${text.slice(0, 4000)}`;
  });
}

export async function readPageJsonScripts(
  session: PluginBrowserSessionHandle,
  selector = 'script[type="application/json"]',
  filterKeywords?: readonly string[],
): Promise<string[]> {
  return session.page.evaluate(
    ({ sel, keywords }) => {
      const scripts = Array.from(document.querySelectorAll(sel));
      const out: string[] = [];
      for (const el of scripts) {
        const text = el.textContent;
        if (!text || text.trim().length <= 2) continue;
        if (keywords && keywords.length > 0 && !keywords.some((kw) => text.includes(kw))) {
          continue;
        }
        out.push(text);
      }
      return out;
    },
    { sel: selector, keywords: filterKeywords ? [...filterKeywords] : null },
  );
}

export async function scrollPageDown(
  session: PluginBrowserSessionHandle,
  factor = 0.85,
): Promise<void> {
  await session.page.evaluate((mult) => {
    window.scrollBy({ top: Math.max(700, window.innerHeight * mult), behavior: 'smooth' });
  }, factor);
}
