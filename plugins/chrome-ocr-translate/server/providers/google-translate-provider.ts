import type { PluginBrowserSessionHandle, VerificationGateMatch } from '../types.js';
import { rethrowIfDebuggerDetached } from './lens-fast-ocr-helper.js';
import type {
  OcrTranslateProvider,
  ProviderOcrInput,
  ProviderOcrOutputItem,
  ProviderTextInput,
  ProviderTextOutputItem,
} from './provider.js';

export interface ParsedWqWdpbResult {
  readonly ocrText: string;
  readonly translatedText: string;
  readonly renderedImageBase64?: string;
  readonly renderedImageMime?: string;
}

export interface ParsedMkEwbcResult {
  readonly detectedLang: string;
  readonly translatedText: string;
}

const VERIFICATION_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: '/sorry/index', pattern: /\/sorry\/index/i },
  { rule: 'g-recaptcha', pattern: /\bg-recaptcha\b/i },
  { rule: 'recaptcha', pattern: /recaptcha/i },
  { rule: 'unusual traffic', pattern: /unusual\s+traffic/i },
  { rule: 'verify you are human', pattern: /verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human/i },
  { rule: '异常流量', pattern: /异常流量/ },
  { rule: '人机身份验证', pattern: /人机(?:身份)?验证/ },
];

export function detectVerificationGate(url: string, bodyText: string): VerificationGateMatch {
  const combined = `${url}\n${bodyText}`;
  for (const entry of VERIFICATION_PATTERNS) {
    if (entry.pattern.test(combined)) {
      return {
        blocked: true,
        matchedRule: entry.rule,
        message: `触发人机验证门禁（${entry.rule}），已立即中止且禁止绕过，请人工确认后重试。`,
      };
    }
  }
  return { blocked: false, matchedRule: null, message: null };
}

function stripBatchexecutePrefix(rawBody: string): string {
  return rawBody.replace(/^\s*\)\]\}'\s*/, '').trim();
}

interface RpcChunkEntry {
  readonly reqKey: string | null;
  readonly json: string | null;
}

function extractRpcEntries(rawBody: string, rpcId: string): RpcChunkEntry[] {
  const cleaned = stripBatchexecutePrefix(rawBody);
  if (!cleaned) return [];
  const entries: RpcChunkEntry[] = [];

  const collectFromOuter = (parsed: unknown): void => {
    if (!Array.isArray(parsed)) return;
    for (const row of parsed) {
      if (Array.isArray(row) && row[1] === rpcId) {
        const reqKey = typeof row[6] === 'string' ? row[6] : null;
        const json = typeof row[2] === 'string' ? row[2] : null;
        entries.push({ reqKey, json });
      }
    }
  };

  try {
    collectFromOuter(JSON.parse(cleaned) as unknown);
    if (entries.length > 0) return entries;
  } catch {
    // Chunked batchexecute stream contains length lines + JSON lines
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    try {
      collectFromOuter(JSON.parse(line) as unknown);
    } catch {
      // Ignore partial or non-JSON framing lines
    }
  }
  return entries;
}

function extractRpcJsonStrings(rawBody: string, rpcId: string): string[] {
  return extractRpcEntries(rawBody, rpcId)
    .map((entry) => entry.json)
    .filter((json): json is string => json !== null);
}

function parseSingleMkEwbcPayload(rawInner: string): ParsedMkEwbcResult | null {
  try {
    const inner = JSON.parse(rawInner) as unknown;
    if (!Array.isArray(inner)) return null;
    const langSection = Array.isArray(inner[0]) ? inner[0] : null;
    const detectedLang =
      langSection && langSection[2] !== null && langSection[2] !== undefined
        ? String(langSection[2])
        : '';

    const outerSection = Array.isArray(inner[1]) ? inner[1] : null;
    const firstBlock = outerSection && Array.isArray(outerSection[0]) ? outerSection[0] : null;
    const firstSub = firstBlock && Array.isArray(firstBlock[0]) ? firstBlock[0] : null;
    const rawSegments = firstSub && Array.isArray(firstSub[5]) ? firstSub[5] : null;
    if (!rawSegments) return null;

    const translatedText = rawSegments
      .map((seg) => {
        if (!Array.isArray(seg)) return '';
        return seg[0] === null || seg[0] === undefined ? '' : String(seg[0]);
      })
      .join('');

    return {
      detectedLang,
      translatedText,
    };
  } catch {
    return null;
  }
}

export function parseBatchexecuteWqWdpb(rawBody: string): ParsedWqWdpbResult | null {
  const jsonStrings = extractRpcJsonStrings(rawBody, 'WqWDPb');
  for (const rawPayload of jsonStrings) {
    try {
      const payload = JSON.parse(rawPayload) as unknown;
      if (!Array.isArray(payload)) continue;
      const ocrText = payload[1] === null || payload[1] === undefined ? '' : String(payload[1]);
      const translatedText =
        payload[2] === null || payload[2] === undefined ? '' : String(payload[2]);
      const imageTuple = Array.isArray(payload[0]) ? payload[0] : null;
      const renderedImageBase64 =
        imageTuple && typeof imageTuple[0] === 'string' ? imageTuple[0] : undefined;
      const renderedImageMime =
        imageTuple && typeof imageTuple[1] === 'string' ? imageTuple[1] : undefined;
      return {
        ocrText,
        translatedText,
        ...(renderedImageBase64 ? { renderedImageBase64 } : {}),
        ...(renderedImageMime ? { renderedImageMime } : {}),
      };
    } catch {
      // Try next RPC chunk if malformed
    }
  }
  return null;
}

export function parseBatchexecuteMkEwbc(rawBody: string): ParsedMkEwbcResult | null {
  const jsonStrings = extractRpcJsonStrings(rawBody, 'MkEWBc');
  for (const rawInner of jsonStrings) {
    const parsed = parseSingleMkEwbcPayload(rawInner);
    if (parsed) return parsed;
  }
  return null;
}

export function parseBatchexecuteMkEwbcs(rawBody: string): ParsedMkEwbcResult[] {
  const entries = extractRpcEntries(rawBody, 'MkEWBc');
  const keyed: Array<{ order: number; item: ParsedMkEwbcResult }> = [];
  const unkeyed: ParsedMkEwbcResult[] = [];
  for (const entry of entries) {
    if (entry.json === null) continue;
    const parsed = parseSingleMkEwbcPayload(entry.json);
    if (!parsed) continue;
    const idxNum = entry.reqKey && /^\d+$/.test(entry.reqKey) ? Number(entry.reqKey) : NaN;
    if (Number.isSafeInteger(idxNum) && idxNum >= 1) {
      keyed.push({ order: idxNum, item: parsed });
    } else {
      unkeyed.push(parsed);
    }
  }
  keyed.sort((a, b) => a.order - b.order);
  return [...keyed.map((k) => k.item), ...unkeyed];
}

export function parseBatchexecuteMkEwbcsIndexed(
  rawBody: string,
  expectedCount: number,
): Array<ParsedMkEwbcResult | null> {
  const slots: Array<ParsedMkEwbcResult | null> = Array.from(
    { length: Math.max(0, expectedCount) },
    () => null,
  );
  if (expectedCount <= 0) return slots;

  const entries = extractRpcEntries(rawBody, 'MkEWBc');
  const unkeyed: Array<ParsedMkEwbcResult | null> = [];
  for (const entry of entries) {
    const parsed = entry.json !== null ? parseSingleMkEwbcPayload(entry.json) : null;
    const idxNum = entry.reqKey && /^\d+$/.test(entry.reqKey) ? Number(entry.reqKey) : NaN;
    if (Number.isSafeInteger(idxNum) && idxNum >= 1 && idxNum <= expectedCount) {
      slots[idxNum - 1] = parsed;
    } else {
      unkeyed.push(parsed);
    }
  }

  let cursor = 0;
  for (const parsed of unkeyed) {
    while (cursor < slots.length && slots[cursor] !== null) {
      cursor += 1;
    }
    if (cursor < slots.length) {
      slots[cursor] = parsed;
      cursor += 1;
    }
  }
  return slots;
}

export async function checkSessionVerificationGate(
  session: PluginBrowserSessionHandle,
): Promise<VerificationGateMatch> {
  const currentUrl = session.page.url();
  const quickCheck = detectVerificationGate(currentUrl, '');
  if (quickCheck.blocked) return quickCheck;

  let gateSnapshot = '';
  try {
    gateSnapshot = await session.page.evaluate(() => {
      const title = document.title ?? '';
      const text = (document.body?.innerText ?? '').slice(0, 4000);
      const hasCaptchaNode = Boolean(
        document.querySelector(
          'iframe[src*="recaptcha"], .g-recaptcha, #captcha-form, form[action*="/sorry/"], [data-sitekey]',
        ),
      );
      return `${title}\n${hasCaptchaNode ? '__CAPTCHA_MARKER__' : ''}\n${text}`;
    });
  } catch (err) {
    rethrowIfDebuggerDetached(err);
    gateSnapshot = '';
  }
  return detectVerificationGate(currentUrl, gateSnapshot);
}

async function waitForSelectorPresent(
  session: PluginBrowserSessionHandle,
  selectors: readonly string[],
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    session.guard();
    const matched = await session.page.evaluate((candidates: readonly string[]) => {
      for (const sel of candidates) {
        if (document.querySelector(sel)) return sel;
      }
      return null;
    }, selectors);
    if (matched) return matched;
    await session.page.waitForTimeout(200);
  }
  return null;
}

async function waitWithAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    if (timer) clearTimeout(timer);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

async function extractDomTranslatedText(session: PluginBrowserSessionHandle): Promise<string> {
  try {
    return await session.page.evaluate(() => {
      const resultSpans = Array.from(document.querySelectorAll('span[jsname="W297wb"]'));
      if (resultSpans.length > 0) {
        return resultSpans
          .map((el) => el.textContent ?? '')
          .join('')
          .trim();
      }
      const indexed = Array.from(document.querySelectorAll('[data-result-index]'));
      if (indexed.length > 0) {
        return indexed
          .map((el) => el.textContent ?? '')
          .join('\n')
          .trim();
      }
      return '';
    });
  } catch {
    return '';
  }
}

async function hasTranslateImageCopyButton(session: PluginBrowserSessionHandle): Promise<boolean> {
  const raw: unknown = await session.page
    .evaluate(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
      return buttons.some((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || el.hasAttribute('disabled')) return false;
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`;
        return /复制文字|复制文本|Copy text/i.test(label);
      });
    })
    .catch(() => false);
  return raw === true;
}

async function extractImageCopyFallback(session: PluginBrowserSessionHandle): Promise<string> {
  await session.page.bringToFront().catch(() => {});
  await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbGtCopiedText?: string;
        __wbGtOrigWriteText?: (data: string) => Promise<void>;
        __wbGtOrigProtoWriteText?: (data: string) => Promise<void>;
      };
      w.__wbGtCopiedText = '';
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        if (!w.__wbGtOrigWriteText) {
          w.__wbGtOrigWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
        }
        navigator.clipboard.writeText = async (data: string) => {
          w.__wbGtCopiedText = String(data ?? '');
        };
      }
      if (
        typeof Clipboard !== 'undefined' &&
        Clipboard.prototype &&
        typeof Clipboard.prototype.writeText === 'function'
      ) {
        if (!w.__wbGtOrigProtoWriteText) {
          w.__wbGtOrigProtoWriteText = Clipboard.prototype.writeText;
        }
        Clipboard.prototype.writeText = async function (data: string) {
          w.__wbGtCopiedText = String(data ?? '');
        };
      }
      document.querySelectorAll('[data-wb-gt-copy-btn]').forEach((node) => {
        node.removeAttribute('data-wb-gt-copy-btn');
      });
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
      const copyBtn = buttons.find((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || el.hasAttribute('disabled')) return false;
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`;
        return /复制文字|复制文本|Copy text/i.test(label);
      });
      copyBtn?.setAttribute('data-wb-gt-copy-btn', '1');
    })
    .catch(() => {});

  const clickedReal = await session.page
    .click('[data-wb-gt-copy-btn="1"]', { timeout: 2_500 })
    .then(() => true)
    .catch(() => false);
  if (!clickedReal) {
    await session.page
      .evaluate(() => {
        const btn = document.querySelector<HTMLElement>('[data-wb-gt-copy-btn="1"]');
        btn?.click();
      })
      .catch(() => {});
  }
  await session.page.waitForTimeout(300);

  const raw: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbGtCopiedText?: string;
        __wbGtOrigWriteText?: (data: string) => Promise<void>;
        __wbGtOrigProtoWriteText?: (data: string) => Promise<void>;
      };
      const text = typeof w.__wbGtCopiedText === 'string' ? w.__wbGtCopiedText : '';
      try {
        if (w.__wbGtOrigWriteText && navigator.clipboard) {
          navigator.clipboard.writeText = w.__wbGtOrigWriteText;
        }
        if (w.__wbGtOrigProtoWriteText && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
          Clipboard.prototype.writeText = w.__wbGtOrigProtoWriteText;
        }
      } finally {
        delete w.__wbGtCopiedText;
        delete w.__wbGtOrigWriteText;
        delete w.__wbGtOrigProtoWriteText;
      }
      return text.replace(/\r\n/g, '\n').trim();
    })
    .catch(() => '');
  return typeof raw === 'string' ? raw.trim() : '';
}

function matchesGoogleTranslateUrl(
  rawUrl: string,
  expected: {
    readonly mode: 'translate' | 'images';
    readonly sourceLang: string;
    readonly targetLang: string;
  },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'translate.google.com') {
    return false;
  }

  const op = (parsed.searchParams.get('op') ?? '').toLowerCase();
  if (expected.mode === 'images') {
    if (op !== 'images') return false;
  } else if (op !== '' && op !== 'translate') {
    return false;
  }

  const urlSl = (parsed.searchParams.get('sl') || 'auto').toLowerCase();
  const expectedSl = (expected.sourceLang || 'auto').toLowerCase();
  if (urlSl !== expectedSl) return false;

  const urlTl = (parsed.searchParams.get('tl') || '').toLowerCase();
  const expectedTl = expected.targetLang.toLowerCase();
  if (urlTl !== expectedTl) return false;

  return true;
}

async function tryClearTranslateImage(session: PluginBrowserSessionHandle): Promise<boolean> {
  const clicked = await session.page
    .evaluate(() => {
      const buttons = Array.from(
        document.querySelectorAll<HTMLElement>(
          'button[aria-label*="Clear" i], button[aria-label*="清除"], button[aria-label*="Close" i]',
        ),
      );
      const visible = buttons.find((btn) => {
        const rect = btn.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!visible) return false;
      visible.click();
      return true;
    })
    .catch(() => false);
  if (!clicked) return false;
  await session.page.waitForTimeout(250);
  const ready = await waitForSelectorPresent(
    session,
    ['input[type="file"][accept*="png"]', 'input[type="file"]'],
    2_500,
  );
  return Boolean(ready);
}

export class GoogleTranslateProvider implements OcrTranslateProvider {
  readonly id = 'google-translate' as const;
  readonly name = 'Google 翻译 (Stage 0 主力)';
  readonly supportsTextTranslate = true;

  buildInitialOcrUrl(sourceLang: string, targetLang: string): string {
    return `https://translate.google.com/?sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&op=images`;
  }

  buildInitialTextUrl(sourceLang: string, targetLang: string): string {
    return `https://translate.google.com/?sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&op=translate`;
  }

  async ocrImages(input: ProviderOcrInput): Promise<ProviderOcrOutputItem[]> {
    const { session, items, sourceLang, targetLang } = input;
    const baseUrl = this.buildInitialOcrUrl(sourceLang, targetLang);
    const out: ProviderOcrOutputItem[] = [];

    let resolveNextPacket: ((pkt: ParsedWqWdpbResult | null) => void) | null = null;
    const bufferedPackets: ParsedWqWdpbResult[] = [];
    let gateFromResponse: VerificationGateMatch | null = null;

    const detach = session.onResponse(
      (res) => res.url.includes('batchexecute'),
      async (res) => {
        const raw = await res.text().catch(() => '');
        if (!raw) return;
        const gate = detectVerificationGate(res.url, raw);
        if (gate.blocked) {
          gateFromResponse = gate;
          if (resolveNextPacket) {
            const fn = resolveNextPacket;
            resolveNextPacket = null;
            fn(null);
          }
          return;
        }
        if (!res.url.includes('WqWDPb') && !raw.includes('WqWDPb')) return;
        const parsed = parseBatchexecuteWqWdpb(raw);
        if (!parsed) return;
        if (resolveNextPacket) {
          const fn = resolveNextPacket;
          resolveNextPacket = null;
          fn(parsed);
        } else {
          bufferedPackets.push(parsed);
        }
      },
    );

    try {
      const canReuseInitialImagesPage =
        matchesGoogleTranslateUrl(session.page.url(), {
          mode: 'images',
          sourceLang,
          targetLang,
        }) &&
        (await session.page
          .evaluate(() =>
            Boolean(
              document.querySelector('input[type="file"][accept*="png"], input[type="file"]'),
            ),
          )
          .catch(() => false));

      if (canReuseInitialImagesPage) {
        const hasVisibleClearBtn = await session.page
          .evaluate(() => {
            const buttons = Array.from(
              document.querySelectorAll<HTMLElement>(
                'button[aria-label*="Clear" i], button[aria-label*="清除"], button[aria-label*="Close" i]',
              ),
            );
            return buttons.some((btn) => {
              const rect = btn.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
          })
          .catch(() => false);
        if (hasVisibleClearBtn) {
          const cleared = await tryClearTranslateImage(session);
          if (!cleared) {
            await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          }
        }
      } else {
        await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      }
      const initialGate = await checkSessionVerificationGate(session);
      if (initialGate.blocked) {
        const msg = initialGate.message ?? 'VERIFICATION_REQUIRED';
        return items.map((item) => ({
          source: item.source,
          status: 'VERIFICATION_REQUIRED',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: msg,
        }));
      }

      for (let idx = 0; idx < items.length; idx += 1) {
        const item = items[idx];
        if (!item) continue;
        session.guard();

        if (idx > 0) {
          bufferedPackets.length = 0;
          const clearedInPage = await tryClearTranslateImage(session);
          if (!clearedInPage) {
            await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
            const navGate = await checkSessionVerificationGate(session);
            if (navGate.blocked) {
              const msg = navGate.message ?? 'VERIFICATION_REQUIRED';
              for (let j = idx; j < items.length; j += 1) {
                const rem = items[j];
                if (!rem) continue;
                out.push({
                  source: rem.source,
                  status: 'VERIFICATION_REQUIRED',
                  ocrText: '',
                  translatedText: '',
                  detectedLang: '',
                  error: msg,
                });
              }
              break;
            }
          }
        }

        const inputSelector = await waitForSelectorPresent(
          session,
          ['input[type="file"][accept*="png"]', 'input[type="file"]'],
          10_000,
        );
        if (!inputSelector) {
          const postWaitGate = await checkSessionVerificationGate(session);
          if (postWaitGate.blocked) {
            const msg = postWaitGate.message ?? 'VERIFICATION_REQUIRED';
            for (let j = idx; j < items.length; j += 1) {
              const rem = items[j];
              if (!rem) continue;
              out.push({
                source: rem.source,
                status: 'VERIFICATION_REQUIRED',
                ocrText: '',
                translatedText: '',
                detectedLang: '',
                error: msg,
              });
            }
            break;
          }
          out.push({
            source: item.source,
            status: 'FAILED',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
            error: '未找到 Google Translate 图片上传控件 input[type="file"]',
          });
          continue;
        }

        bufferedPackets.length = 0;
        const packetPromise = new Promise<ParsedWqWdpbResult | null>((resolve) => {
          const buffered = bufferedPackets.shift();
          if (buffered) {
            resolve(buffered);
            return;
          }
          resolveNextPacket = resolve;
        });

        await session.page.setInputFiles(inputSelector, item.tempFilePath);
        let awaited = await waitWithAbort(packetPromise, 7_000, session.signal);
        if (awaited.timedOut && gateFromResponse === null) {
          const copyBtnVisible = await hasTranslateImageCopyButton(session);
          if (!copyBtnVisible) {
            awaited = await waitWithAbort(packetPromise, 12_000, session.signal);
          }
        }
        resolveNextPacket = null;

        if (gateFromResponse !== null) {
          const blockedGate: VerificationGateMatch = gateFromResponse;
          const msg = blockedGate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            out.push({
              source: rem.source,
              status: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        const postGate = await checkSessionVerificationGate(session);
        if (postGate.blocked) {
          const msg = postGate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            out.push({
              source: rem.source,
              status: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        if (!awaited.timedOut && awaited.value) {
          out.push({
            source: item.source,
            status: 'OK',
            ocrText: awaited.value.ocrText,
            translatedText: awaited.value.translatedText,
            detectedLang: sourceLang === 'auto' ? '' : sourceLang,
          });
          continue;
        }

        const copyFallback = await extractImageCopyFallback(session);
        const domFallback = copyFallback || (await extractDomTranslatedText(session));
        if (domFallback) {
          out.push({
            source: item.source,
            status: 'OK',
            ocrText: '',
            translatedText: domFallback,
            detectedLang: sourceLang === 'auto' ? '' : sourceLang,
          });
        } else {
          out.push({
            source: item.source,
            status: 'FAILED',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
            error: '图片 OCR 响应超时且页面未返回可提取文本',
          });
        }
      }
      return out;
    } finally {
      resolveNextPacket = null;
      detach();
    }
  }

  async translateTexts(input: ProviderTextInput): Promise<ProviderTextOutputItem[]> {
    const { session, texts, sourceLang, targetLang } = input;
    const baseUrl = this.buildInitialTextUrl(sourceLang, targetLang);
    const out: ProviderTextOutputItem[] = [];

    let resolveNextPacket: ((pkt: ParsedMkEwbcResult | null) => void) | null = null;
    const bufferedPackets: ParsedMkEwbcResult[] = [];
    let gateFromResponse: VerificationGateMatch | null = null;

    const detach = session.onResponse(
      (res) => res.url.includes('batchexecute'),
      async (res) => {
        const raw = await res.text().catch(() => '');
        if (!raw) return;
        const gate = detectVerificationGate(res.url, raw);
        if (gate.blocked) {
          gateFromResponse = gate;
          if (resolveNextPacket) {
            const fn = resolveNextPacket;
            resolveNextPacket = null;
            fn(null);
          }
          return;
        }
        if (!res.url.includes('MkEWBc') && !raw.includes('MkEWBc')) return;
        const parsed = parseBatchexecuteMkEwbc(raw);
        if (!parsed) return;
        if (resolveNextPacket) {
          const fn = resolveNextPacket;
          resolveNextPacket = null;
          fn(parsed);
        } else {
          bufferedPackets.push(parsed);
        }
      },
    );

    try {
      const canReuseCurrentPage =
        matchesGoogleTranslateUrl(session.page.url(), {
          mode: 'translate',
          sourceLang,
          targetLang,
        }) &&
        (await session.page
          .evaluate(() => Boolean(document.querySelector('textarea[aria-label]')))
          .catch(() => false));

      if (!canReuseCurrentPage) {
        await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      }
      const initialGate = await checkSessionVerificationGate(session);
      if (initialGate.blocked) {
        const msg = initialGate.message ?? 'VERIFICATION_REQUIRED';
        return texts.map((sourceText) => ({
          sourceText,
          status: 'VERIFICATION_REQUIRED',
          translatedText: '',
          detectedLang: '',
          error: msg,
        }));
      }

      const textareaSelector = await waitForSelectorPresent(
        session,
        ['textarea[aria-label]', 'textarea'],
        10_000,
      );
      if (!textareaSelector) {
        const postWaitGate = await checkSessionVerificationGate(session);
        const status = postWaitGate.blocked ? 'VERIFICATION_REQUIRED' : 'FAILED';
        const error = postWaitGate.blocked
          ? (postWaitGate.message ?? 'VERIFICATION_REQUIRED')
          : '未找到 Google Translate 源文本输入框 textarea';
        return texts.map((sourceText) => ({
          sourceText,
          status,
          translatedText: '',
          detectedLang: '',
          error,
        }));
      }

      for (let idx = 0; idx < texts.length; idx += 1) {
        const sourceText = texts[idx];
        if (sourceText === undefined) continue;
        if (!sourceText.trim()) {
          out.push({
            sourceText,
            status: 'OK',
            translatedText: '',
            detectedLang: '',
          });
          continue;
        }

        session.guard();
        bufferedPackets.length = 0;

        const shouldClearTextarea =
          idx > 0 ||
          (canReuseCurrentPage &&
            (await session.page
              .evaluate((sel: string) => {
                const el = document.querySelector(sel);
                return el instanceof HTMLTextAreaElement ? el.value.length > 0 : false;
              }, textareaSelector)
              .catch(() => false)));

        if (shouldClearTextarea) {
          await session.page.fill(textareaSelector, '');
          await session.page.waitForTimeout(120);
          bufferedPackets.length = 0;
        }

        const packetPromise = new Promise<ParsedMkEwbcResult | null>((resolve) => {
          const buffered = bufferedPackets.shift();
          if (buffered) {
            resolve(buffered);
            return;
          }
          resolveNextPacket = resolve;
        });

        await session.page.fill(textareaSelector, sourceText);
        const awaited = await waitWithAbort(packetPromise, 14_000, session.signal);
        resolveNextPacket = null;

        if (gateFromResponse !== null) {
          const blockedGate: VerificationGateMatch = gateFromResponse;
          const msg = blockedGate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < texts.length; j += 1) {
            const rem = texts[j];
            if (rem === undefined) continue;
            out.push({
              sourceText: rem,
              status: 'VERIFICATION_REQUIRED',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        const postGate = await checkSessionVerificationGate(session);
        if (postGate.blocked) {
          const msg = postGate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < texts.length; j += 1) {
            const rem = texts[j];
            if (rem === undefined) continue;
            out.push({
              sourceText: rem,
              status: 'VERIFICATION_REQUIRED',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }

        if (!awaited.timedOut && awaited.value) {
          out.push({
            sourceText,
            status: 'OK',
            translatedText: awaited.value.translatedText,
            detectedLang: awaited.value.detectedLang,
          });
          continue;
        }

        const domFallback = await extractDomTranslatedText(session);
        if (domFallback) {
          out.push({
            sourceText,
            status: 'OK',
            translatedText: domFallback,
            detectedLang: sourceLang === 'auto' ? '' : sourceLang,
          });
        } else {
          out.push({
            sourceText,
            status: 'FAILED',
            translatedText: '',
            detectedLang: '',
            error: '文本翻译响应超时且 DOM 回退未提取到译文',
          });
        }
      }

      return out;
    } finally {
      resolveNextPacket = null;
      detach();
    }
  }
}
