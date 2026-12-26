import { safeClickLensControl } from './google-lens-dom.js';
import type { ProviderOcrInput } from './provider.js';

export const LENS_SEARCH_GOOD_URL = 'https://www.google.com/search?q=good';

const DEBUGGER_DETACHED_RE =
  /KERNEL_DEBUGGER_DETACHED|DEBUGGER_DETACHED|TARGET_CLOSED|Target closed|Session closed|Connection closed|Page closed|Browser has been closed|Inspected target navigated or closed|TAB_CLOSED|BRIDGE_DISCONNECTED|PROFILE_OFFLINE/i;

export function isDebuggerDetachedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return DEBUGGER_DETACHED_RE.test(msg);
}

export function rethrowIfDebuggerDetached(err: unknown): void {
  if (isDebuggerDetachedError(err)) {
    throw err instanceof Error ? err : new Error(String(err ?? 'KERNEL_DEBUGGER_DETACHED'));
  }
}

export const LENS_FILE_INPUT_SELECTORS = [
  'input[name="encoded_image"]',
  '[jsname="mvaK7d"] input[type="file"]',
  'input[type="file"]',
] as const;

export interface QfmetadataParseResult {
  readonly hasTextTree: boolean;
  readonly text: string;
}

export interface QfmetadataUploadBaseline {
  readonly prevUrl: string;
  readonly prevVsrid: string;
  readonly prevDocId: string;
  readonly prevSeq: number;
  readonly chromeStartTs: number;
}

export interface QfmetadataPollResult {
  readonly currentUrl: string;
  readonly currentVsrid: string;
  readonly matched: boolean;
  readonly source: 'fetch' | 'xhr' | 'preload' | 'html' | 'none';
  readonly parsed: QfmetadataParseResult | null;
}

export interface LensCompletionProbe {
  readonly url: string;
  readonly title: string;
  readonly hasNoTextBanner: boolean;
  readonly hasImageErrorBanner: boolean;
  readonly hasLensResultsUi: boolean;
  readonly hasCopyTextBtn: boolean;
  readonly sampleButtons: string[];
}

const installedInitScriptSessions = new WeakSet<object>();

export function extractVsridFromUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl, 'https://www.google.com');
    return (parsed.searchParams.get('vsrid') ?? '').trim();
  } catch {
    const match = rawUrl.match(/[?&]vsrid=([^&#]+)/i);
    if (!match || !match[1]) return '';
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
}

export function vsridsMatch(candidate: string, expected: string): boolean {
  const a = candidate.trim();
  const b = expected.trim();
  return Boolean(a && b && a === b);
}

function extractTextLinesFromQfTree(root: unknown): { hasTextTree: boolean; text: string } {
  if (!Array.isArray(root)) {
    return { hasTextTree: false, text: '' };
  }
  const block0 = root[0];
  if (!Array.isArray(block0)) {
    return { hasTextTree: false, text: '' };
  }
  const textContainer = block0[2];
  if (!Array.isArray(textContainer)) {
    return { hasTextTree: false, text: '' };
  }
  const docNode = textContainer[0];
  if (!Array.isArray(docNode)) {
    return { hasTextTree: false, text: '' };
  }
  const paragraphs = docNode[0];
  if (!Array.isArray(paragraphs)) {
    return { hasTextTree: false, text: '' };
  }

  const lines: string[] = [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    const paraLines = para[1];
    if (!Array.isArray(paraLines)) continue;
    for (const lineEntry of paraLines) {
      if (!Array.isArray(lineEntry)) continue;
      const wordTokens = lineEntry[0];
      if (!Array.isArray(wordTokens)) continue;
      const words: string[] = [];
      for (const token of wordTokens) {
        if (Array.isArray(token) && typeof token[1] === 'string' && token[1]) {
          words.push(token[1]);
        }
      }
      const line = words
        .join(' ')
        .replace(/\s*([,.?!])/g, '$1')
        .trim();
      if (line) lines.push(line);
    }
  }

  return {
    hasTextTree: lines.length > 0,
    text: lines.join('\n').trim(),
  };
}

export function parseQfmetadataPayload(rawBody: string): QfmetadataParseResult | null {
  const cleaned = rawBody.replace(/^\s*\)\]\}'\s*(?:\r?\n)?/, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (!Array.isArray(parsed)) return null;
    return extractTextLinesFromQfTree(parsed);
  } catch {
    return null;
  }
}

export function parseQfmetadataFromHtml(html: string): QfmetadataParseResult | null {
  if (!html || !html.trim().startsWith('<')) return null;

  const modelMatches = html.match(/data-model-data=(['"])(.*?)\1/g);
  if (modelMatches) {
    for (const attr of modelMatches) {
      const innerMatch = attr.match(/data-model-data=(['"])(.*?)\1/);
      if (!innerMatch || !innerMatch[2]) continue;
      const decoded = innerMatch[2].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      try {
        const parsed = JSON.parse(decoded) as unknown;
        const extracted = extractTextLinesFromQfTree(parsed);
        if (extracted.text) return extracted;
      } catch {
        // ignore malformed inline attribute
      }
    }
  }

  const initMatches = html.match(
    /AF_initDataCallback\s*\(\s*\{[\s\S]*?data:\s*(\[[\s\S]*?\])\s*\}\s*\)/g,
  );
  if (initMatches) {
    for (const block of initMatches) {
      const dataMatch = block.match(/data:\s*(\[[\s\S]*?\])\s*\}/);
      if (!dataMatch || !dataMatch[1]) continue;
      try {
        const parsed = JSON.parse(dataMatch[1]) as unknown;
        const extracted = extractTextLinesFromQfTree(parsed);
        if (extracted.text) return extracted;
      } catch {
        // ignore unrelated AF_initDataCallback
      }
    }
  }

  return null;
}

const MAIN_WORLD_QFM_RING_SCRIPT = (): void => {
  const w = window as unknown as {
    __wbLensQfRingInstalled?: boolean;
    __wbLensDocId?: string;
    __wbLensQfSeq?: number;
    __wbLensQfRing?: Array<{
      seq: number;
      reqStartTs: number;
      ts: number;
      vsrid: string;
      url: string;
      source: string;
      body: string;
    }>;
    __wbLensPreloadFetched?: Record<string, boolean>;
    __wbLensFetchWrapped?: boolean;
    __wbLensXhrWrapped?: boolean;
    __wbLensPushQf?: (url: string, body: string, source: string, reqStartTs?: number) => void;
    fetch?: typeof fetch;
    XMLHttpRequest?: typeof XMLHttpRequest;
  };
  if (w.__wbLensQfRingInstalled) return;
  w.__wbLensQfRingInstalled = true;
  w.__wbLensDocId = `${Math.random().toString(36).slice(2)}_${Date.now()}`;
  w.__wbLensQfSeq = typeof w.__wbLensQfSeq === 'number' ? w.__wbLensQfSeq : 0;
  w.__wbLensQfRing = Array.isArray(w.__wbLensQfRing) ? w.__wbLensQfRing : [];
  w.__wbLensPreloadFetched = w.__wbLensPreloadFetched || {};
  const maxRing = 24;

  const extractVsrid = (u: string): string => {
    try {
      const m = String(u || '').match(/[?&]vsrid=([^&#]+)/i);
      return m && m[1] ? decodeURIComponent(m[1]).trim() : '';
    } catch {
      return '';
    }
  };

  const pushEntry = (url: string, body: string, source: string, reqStartTs?: number): void => {
    if (!url || typeof body !== 'string' || !body.trim()) return;
    const sUrl = String(url);
    if (!sUrl.includes('qfmetadata')) return;
    if (!sUrl.includes('vsrid=') && source !== 'preload') return;
    const arrivalTs = Date.now();
    w.__wbLensQfSeq = (w.__wbLensQfSeq ?? 0) + 1;
    const ring = w.__wbLensQfRing ?? [];
    ring.push({
      seq: w.__wbLensQfSeq,
      reqStartTs: typeof reqStartTs === 'number' ? reqStartTs : arrivalTs,
      ts: arrivalTs,
      vsrid: extractVsrid(sUrl) || extractVsrid(window.location.href),
      url: sUrl,
      source,
      body,
    });
    if (ring.length > maxRing) {
      ring.splice(0, ring.length - maxRing);
    }
    w.__wbLensQfRing = ring;
  };
  w.__wbLensPushQf = pushEntry;

  if (typeof w.fetch === 'function' && !w.__wbLensFetchWrapped) {
    w.__wbLensFetchWrapped = true;
    const origFetch = w.fetch.bind(window);
    w.fetch = function (...args: Parameters<typeof fetch>): Promise<Response> {
      const reqStartTs = Date.now();
      const input = args[0];
      let reqUrl = '';
      if (typeof input === 'string') reqUrl = input;
      else if (input instanceof URL) reqUrl = input.href;
      else if (input && typeof input === 'object' && 'url' in input) {
        reqUrl = String((input as { url?: unknown }).url ?? '');
      }
      const p = origFetch(...args);
      if (reqUrl.includes('qfmetadata') && reqUrl.includes('vsrid=')) {
        void p
          .then((resp) => {
            if (resp && resp.ok && typeof resp.clone === 'function') {
              return resp
                .clone()
                .text()
                .then((txt) => {
                  pushEntry(reqUrl, txt, 'fetch', reqStartTs);
                })
                .catch(() => {});
            }
            return undefined;
          })
          .catch(() => {});
      }
      return p;
    };
  }

  if (typeof w.XMLHttpRequest === 'function' && !w.__wbLensXhrWrapped) {
    w.__wbLensXhrWrapped = true;
    const proto = w.XMLHttpRequest.prototype as XMLHttpRequest & {
      __wbLensUrl?: string;
      __wbLensListening?: boolean;
      __wbLensReqStartTs?: number;
    };
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function (
      this: XMLHttpRequest & { __wbLensUrl?: string },
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ): void {
      this.__wbLensUrl =
        typeof url === 'string' ? url : url && 'href' in url ? String(url.href) : '';
      const fn = origOpen as (...a: unknown[]) => void;
      fn.apply(this, [method, url, ...rest]);
    } as typeof proto.open;
    proto.send = function (
      this: XMLHttpRequest & {
        __wbLensUrl?: string;
        __wbLensListening?: boolean;
        __wbLensReqStartTs?: number;
      },
      body?: Document | XMLHttpRequestBodyInit | null,
    ): void {
      const u = this.__wbLensUrl ?? '';
      this.__wbLensReqStartTs = Date.now();
      if (u.includes('qfmetadata') && u.includes('vsrid=') && !this.__wbLensListening) {
        this.__wbLensListening = true;
        this.addEventListener('load', () => {
          try {
            if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
              pushEntry(u, this.responseText, 'xhr', this.__wbLensReqStartTs);
            }
          } catch {
            // ignore XHR read error
          }
        });
      }
      origSend.call(this, body);
    };
  }
};

export async function installMainWorldQfmetadataRing(
  session: ProviderOcrInput['session'],
): Promise<void> {
  if (!installedInitScriptSessions.has(session)) {
    installedInitScriptSessions.add(session);
    await session.page.addInitScript(MAIN_WORLD_QFM_RING_SCRIPT).catch((err) => {
      rethrowIfDebuggerDetached(err);
    });
  }
  await session.page.evaluate(MAIN_WORLD_QFM_RING_SCRIPT).catch((err) => {
    rethrowIfDebuggerDetached(err);
  });
}

export async function readQfmetadataRingBaseline(
  session: ProviderOcrInput['session'],
): Promise<QfmetadataUploadBaseline> {
  await installMainWorldQfmetadataRing(session);
  const prevUrl = session.page.url();
  const prevVsrid = extractVsridFromUrl(prevUrl);
  const raw: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbLensDocId?: string;
        __wbLensQfSeq?: number;
      };
      return {
        docId: typeof w.__wbLensDocId === 'string' ? w.__wbLensDocId : '',
        seq: typeof w.__wbLensQfSeq === 'number' ? w.__wbLensQfSeq : 0,
        nowTs: Date.now(),
      };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return null;
    });
  const obj =
    raw && typeof raw === 'object'
      ? (raw as { docId?: unknown; seq?: unknown; nowTs?: unknown })
      : null;
  const nowTs = typeof obj?.nowTs === 'number' ? obj.nowTs : Date.now();
  return {
    prevUrl,
    prevVsrid,
    prevDocId: typeof obj?.docId === 'string' ? obj.docId : '',
    prevSeq: typeof obj?.seq === 'number' ? obj.seq : 0,
    chromeStartTs: nowTs,
  };
}

export async function pollQfmetadataForUpload(
  session: ProviderOcrInput['session'],
  baseline: QfmetadataUploadBaseline,
): Promise<QfmetadataPollResult> {
  const pageUrl = session.page.url();
  const raw: unknown = await session.page
    .evaluate((b) => {
      const base = b as QfmetadataUploadBaseline;
      const w = window as unknown as {
        __wbLensDocId?: string;
        __wbLensQfRing?: Array<{
          seq: number;
          reqStartTs?: number;
          ts: number;
          vsrid: string;
          url: string;
          source: string;
          body: string;
        }>;
        __wbLensPreloadFetched?: Record<string, boolean>;
        __wbLensPushQf?: (url: string, body: string, source: string, reqStartTs?: number) => void;
      };
      const curUrl = window.location.href;
      const extractV = (u: string): string => {
        try {
          const m = String(u || '').match(/[?&]vsrid=([^&#]+)/i);
          return m && m[1] ? decodeURIComponent(m[1]).trim() : '';
        } catch {
          return '';
        }
      };
      const matchesV = (cand: string, exp: string): boolean => {
        const c = cand.trim();
        const e = exp.trim();
        return Boolean(c && e && c === e);
      };
      const curVsrid = extractV(curUrl);
      const curDocId = typeof w.__wbLensDocId === 'string' ? w.__wbLensDocId : '';
      const sameDoc = Boolean(base.prevDocId && curDocId && base.prevDocId === curDocId);
      const ring = Array.isArray(w.__wbLensQfRing) ? w.__wbLensQfRing : [];
      const candidates: Array<{ body: string; source: string }> = [];

      for (let i = ring.length - 1; i >= 0; i -= 1) {
        const entry = ring[i];
        if (!entry) continue;
        const entryStartTs = typeof entry.reqStartTs === 'number' ? entry.reqStartTs : entry.ts;
        if (entryStartTs < base.chromeStartTs) {
          continue;
        }
        if (sameDoc && entry.seq <= base.prevSeq) {
          continue;
        }
        if (base.prevVsrid && entry.vsrid && matchesV(entry.vsrid, base.prevVsrid)) {
          continue;
        }
        if (curVsrid && (!base.prevVsrid || !matchesV(curVsrid, base.prevVsrid))) {
          if (entry.vsrid && !matchesV(entry.vsrid, curVsrid)) {
            continue;
          }
        } else if (!base.prevVsrid && !curVsrid && entry.source !== 'preload') {
          continue;
        }
        const trimmed = typeof entry.body === 'string' ? entry.body.trim() : '';
        if (!trimmed || (!trimmed.startsWith(")]}'") && !trimmed.startsWith('['))) {
          continue;
        }
        candidates.push({ body: entry.body, source: entry.source });
        if (candidates.length >= 8) break;
      }

      let html = '';
      if (curVsrid && (!base.prevVsrid || !matchesV(curVsrid, base.prevVsrid))) {
        const preloadEl = document.querySelector<HTMLLinkElement>(
          'link[rel="preload"][href*="qfmetadata"]',
        );
        const href = preloadEl?.href ?? '';
        if (href && w.__wbLensPreloadFetched && !w.__wbLensPreloadFetched[href]) {
          w.__wbLensPreloadFetched[href] = true;
          if (typeof window.fetch === 'function' && typeof w.__wbLensPushQf === 'function') {
            const preloadStartTs = Date.now();
            void window
              .fetch(href, { credentials: 'include' })
              .then((r) => (r.ok ? r.text() : ''))
              .then((txt) => {
                if (txt) w.__wbLensPushQf?.(href, txt, 'preload', preloadStartTs);
              })
              .catch(() => {});
          }
        }
        const docHtml = document.documentElement?.outerHTML ?? '';
        if (docHtml.includes('data-model-data') || docHtml.includes('AF_initDataCallback')) {
          html = docHtml;
        }
      }

      return {
        currentUrl: curUrl,
        currentVsrid: curVsrid,
        candidates,
        ...(html ? { html } : {}),
      };
    }, baseline)
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return null;
    });

  if (!raw || typeof raw !== 'object') {
    return {
      currentUrl: pageUrl,
      currentVsrid: extractVsridFromUrl(pageUrl),
      matched: false,
      source: 'none',
      parsed: null,
    };
  }
  const obj = raw as {
    currentUrl?: unknown;
    currentVsrid?: unknown;
    candidates?: unknown;
    html?: unknown;
  };
  const currentUrl =
    typeof obj.currentUrl === 'string' && obj.currentUrl ? obj.currentUrl : pageUrl;
  const currentVsrid =
    typeof obj.currentVsrid === 'string' ? obj.currentVsrid : extractVsridFromUrl(currentUrl);
  const toSource = (s: unknown): QfmetadataPollResult['source'] =>
    s === 'fetch' || s === 'xhr' || s === 'preload' || s === 'html' ? s : 'none';

  if (Array.isArray(obj.candidates)) {
    for (const cand of obj.candidates) {
      if (!cand || typeof cand !== 'object') continue;
      const rec = cand as { body?: unknown; source?: unknown };
      if (typeof rec.body !== 'string' || !rec.body) continue;
      const parsed = parseQfmetadataPayload(rec.body);
      if (parsed !== null) {
        return {
          currentUrl,
          currentVsrid,
          matched: true,
          source: toSource(rec.source),
          parsed,
        };
      }
    }
  }

  if (typeof obj.html === 'string' && obj.html) {
    const parsed = parseQfmetadataFromHtml(obj.html);
    if (parsed && parsed.text) {
      return {
        currentUrl,
        currentVsrid,
        matched: true,
        source: 'html',
        parsed,
      };
    }
  }

  return {
    currentUrl,
    currentVsrid,
    matched: false,
    source: 'none',
    parsed: null,
  };
}

export async function resolveLensFileInputSelector(
  session: ProviderOcrInput['session'],
  strictOnly = false,
): Promise<string | null> {
  const raw: unknown = await session.page
    .evaluate((strict) => {
      const selectors = strict
        ? ['input[name="encoded_image"]', '[jsname="mvaK7d"] input[type="file"]']
        : [
            'input[name="encoded_image"]',
            '[jsname="mvaK7d"] input[type="file"]',
            'input[type="file"]',
          ];
      for (const sel of selectors) {
        const node = document.querySelector<HTMLInputElement>(sel);
        if (node && !node.disabled && node.isConnected) return sel;
      }
      return '';
    }, strictOnly)
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return '';
    });
  if (raw === true) return 'input[type="file"]';
  if (typeof raw !== 'string' || !raw) return null;
  return LENS_FILE_INPUT_SELECTORS.includes(raw as (typeof LENS_FILE_INPUT_SELECTORS)[number])
    ? raw
    : 'input[type="file"]';
}

export async function waitForLensFileInputSelector(
  session: ProviderOcrInput['session'],
  timeoutMs = 5_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 250));
  for (let poll = 0; poll < maxPolls && Date.now() < deadline; poll += 1) {
    session.guard();
    const sel = await resolveLensFileInputSelector(session, true);
    if (sel) return sel;
    await session.page.waitForTimeout(250);
  }
  const strictFinal = await resolveLensFileInputSelector(session, true);
  if (strictFinal) return strictFinal;
  try {
    const parsed = new URL(session.page.url());
    if (parsed.hostname.toLowerCase() === 'lens.google.com') {
      return await resolveLensFileInputSelector(session, false);
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

async function clickSearchByImageTrigger(session: ProviderOcrInput['session']): Promise<boolean> {
  const tagged: unknown = await session.page
    .evaluate(() => {
      document.querySelectorAll('[data-wb-lens-search-trigger]').forEach((node) => {
        node.removeAttribute('data-wb-lens-search-trigger');
      });
      const selectors = [
        'div[role="button"][aria-label="Search by image"]',
        'div[role="button"][data-is-images-mode]',
        '[aria-label*="Search by image"]',
        '[aria-label*="按图搜索"]',
        '[aria-label*="以圖搜尋"]',
        '[aria-label*="按圖搜尋"]',
      ];
      for (const sel of selectors) {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>(sel));
        for (const el of nodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
          el.setAttribute('data-wb-lens-search-trigger', '1');
          return true;
        }
      }
      return false;
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return false;
    });
  if (tagged !== true) return false;
  const clickRes = await safeClickLensControl(session, '[data-wb-lens-search-trigger="1"]', 1_500);
  return clickRes.ok;
}

export async function collapseLensDialogSafely(
  session: ProviderOcrInput['session'],
): Promise<boolean> {
  const tagged: unknown = await session.page
    .evaluate(() => {
      document.querySelectorAll('[data-wb-lens-collapse-btn]').forEach((node) => {
        node.removeAttribute('data-wb-lens-collapse-btn');
      });
      const selectors = [
        'button[aria-label="Collapse Lensed image"]',
        '[aria-label*="Collapse Lensed"]',
        '[aria-label*="收起智能镜头"]',
        '[aria-label*="收合智慧鏡頭"]',
        'button[aria-label="Close"]',
        'button[aria-label="关闭"]',
        'button[aria-label="關閉"]',
      ];
      for (const sel of selectors) {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>(sel));
        for (const el of nodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
          el.setAttribute('data-wb-lens-collapse-btn', '1');
          return true;
        }
      }
      return false;
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return false;
    });
  if (tagged === true) {
    const clickRes = await safeClickLensControl(session, '[data-wb-lens-collapse-btn="1"]', 1_500);
    if (clickRes.ok) return true;
  }
  await session.page.press('body', 'Escape', { timeout: 1_000 }).catch(() => {});
  return false;
}

export async function prepareLensSearchUploadEntry(
  session: ProviderOcrInput['session'],
): Promise<string | null> {
  const immediate = await resolveLensFileInputSelector(session, true);
  if (immediate) return immediate;

  if (await clickSearchByImageTrigger(session)) {
    const mounted = await waitForLensFileInputSelector(session, 1_800);
    if (mounted) return mounted;
  }

  if (await collapseLensDialogSafely(session)) {
    await session.page.waitForTimeout(300);
    let triggered = await clickSearchByImageTrigger(session);
    if (!triggered) {
      await session.page.waitForTimeout(300);
      triggered = await clickSearchByImageTrigger(session);
    }
    if (triggered) {
      const mounted = await waitForLensFileInputSelector(session, 2_500);
      if (mounted) return mounted;
    }
  }

  return await waitForLensFileInputSelector(session, 800);
}

export async function probeLensResultsAndNoText(
  session: ProviderOcrInput['session'],
): Promise<LensCompletionProbe> {
  const fallbackUrl = session.page.url();
  const raw: unknown = await session.page
    .evaluate(() => {
      const url = window.location.href;
      const bodyText = (document.body?.innerText ?? '').slice(0, 6000);
      const hasNoTextBanner =
        /找不到文字|未检测到文字|未找到文字|没有文字|No text found|Couldn't find text|No words found/i.test(
          bodyText,
        );
      const hasImageErrorBanner =
        /无法加载图片|图片加载失败|不支持的图片|Can't load image|Unsupported image|Something went wrong|出了点问题/i.test(
          bodyText,
        );
      const controls = Array.from(
        document.querySelectorAll<HTMLElement>('button, [role="button"], [role="tab"]'),
      );
      let hasCopyTextBtn = false;
      const btns: string[] = [];
      for (const el of controls) {
        const label = (el.getAttribute('aria-label') || el.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!label) continue;
        btns.push(label);
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          !el.hasAttribute('disabled') &&
          el.getAttribute('aria-disabled') !== 'true'
        ) {
          if (
            label.length <= 40 &&
            !/回答|AI|概览|概覽|overview|摘要|summary|链接|連結|link|url|图片|圖片|image|代码|代碼|code/i.test(
              label,
            ) &&
            /^(?:复制文字|复制全部文字|复制文本|复制全部文本|複製文字|複製全部文字|複製文本|複製全部文本|Copy text|Copy all text)$/i.test(
              label,
            )
          ) {
            hasCopyTextBtn = true;
          }
        }
      }
      const hasLensResultsUi =
        /[?&](?:udm=26|lns_mode=|gsessionid=)/i.test(url) &&
        btns.some((b) =>
          /^(?:全部|All|视觉匹配|Visual matches|关于此图片|About this image|完全匹配|Exact matches|搜索|Search)$/i.test(
            b,
          ),
        );
      return {
        url,
        title: document.title,
        hasNoTextBanner,
        hasImageErrorBanner,
        hasLensResultsUi,
        hasCopyTextBtn,
        sampleButtons: btns.slice(0, 10),
      };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return null;
    });

  if (!raw || typeof raw !== 'object') {
    return {
      url: fallbackUrl,
      title: '',
      hasNoTextBanner: false,
      hasImageErrorBanner: false,
      hasLensResultsUi: false,
      hasCopyTextBtn: false,
      sampleButtons: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    url: typeof obj.url === 'string' ? obj.url : fallbackUrl,
    title: typeof obj.title === 'string' ? obj.title : '',
    hasNoTextBanner: obj.hasNoTextBanner === true,
    hasImageErrorBanner: obj.hasImageErrorBanner === true,
    hasLensResultsUi: obj.hasLensResultsUi === true,
    hasCopyTextBtn: obj.hasCopyTextBtn === true,
    sampleButtons: Array.isArray(obj.sampleButtons)
      ? obj.sampleButtons.filter((x): x is string => typeof x === 'string')
      : [],
  };
}
