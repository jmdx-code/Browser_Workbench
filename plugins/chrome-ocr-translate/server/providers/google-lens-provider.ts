import {
  extractLensOriginalTextBeforeTranslate,
  isAiModeReplyText,
  type LensOverlayDomDiag,
  readLensDomTextNodes,
  readLensOverlayTokens,
  safeClickLensControl,
} from './google-lens-dom.js';
import { checkSessionVerificationGate } from './google-translate-provider.js';
import {
  LENS_SEARCH_GOOD_URL,
  collapseLensDialogSafely,
  extractVsridFromUrl,
  installMainWorldQfmetadataRing,
  pollQfmetadataForUpload,
  prepareLensSearchUploadEntry,
  probeLensResultsAndNoText,
  readQfmetadataRingBaseline,
  rethrowIfDebuggerDetached,
  vsridsMatch,
} from './lens-fast-ocr-helper.js';
import type {
  OcrTranslateProvider,
  ProviderOcrInput,
  ProviderOcrOutputItem,
  ProviderTextInput,
  ProviderTextOutputItem,
} from './provider.js';

export function isGoogleLensUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'lens.google.com') return true;
    if (host !== 'www.google.com' && host !== 'google.com') return false;
    if (parsed.searchParams.has('olud')) return true;
    return (
      parsed.pathname === '/search' &&
      (parsed.searchParams.get('q') === 'good' ||
        parsed.searchParams.get('udm') === '26' ||
        parsed.searchParams.has('lns_mode'))
    );
  } catch {
    return false;
  }
}

export function isGoogleLensUploadPageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'lens.google.com') return true;
    if (host !== 'www.google.com' && host !== 'google.com') return false;
    if (parsed.searchParams.has('olud')) return true;
    return (
      parsed.pathname === '/search' &&
      parsed.searchParams.get('q') === 'good' &&
      !parsed.searchParams.has('vsrid') &&
      parsed.searchParams.get('udm') !== '26' &&
      !parsed.searchParams.has('lns_mode')
    );
  } catch {
    return false;
  }
}

const TARGET_LANG_LABEL_PATTERNS: Readonly<Record<string, readonly string[]>> = {
  'zh-CN': [
    '中文（简体）',
    '简体中文',
    '中文（簡體）',
    '簡體中文',
    'Chinese (Simplified)',
    'Chinese',
  ],
  'zh-TW': ['中文（繁体）', '繁体中文', '中文（繁體）', '繁體中文', 'Chinese (Traditional)'],
  en: ['英语', '英文', '英語', 'English'],
  ja: ['日语', '日文', '日語', 'Japanese'],
  ko: ['韩语', '韓語', 'Korean'],
  vi: ['越南语', '越南語', 'Vietnamese'],
  th: ['泰语', '泰語', 'Thai'],
  my: ['缅甸语', '緬甸語', '緬甸文', 'Burmese', 'Myanmar'],
  id: ['印度尼西亚语', '印尼语', '印尼語', 'Indonesian'],
  ms: ['马来语', '馬來語', 'Malay'],
  es: ['西班牙语', '西班牙語', 'Spanish'],
  fr: ['法语', '法語', 'French'],
  de: ['德语', '德語', 'German'],
  ru: ['俄语', '俄語', 'Russian'],
  ar: ['阿拉伯语', '阿拉伯語', 'Arabic'],
};

const LENS_CONSECUTIVE_FAILURE_LIMIT = 2;

export function matchesExpectedTargetScript(text: unknown, targetLang: string): boolean {
  if (typeof text !== 'string') return false;
  const sample = text.trim();
  if (!sample) return false;
  const code = targetLang.trim().toLowerCase();
  if (code === 'zh-cn' || code === 'zh-tw' || code === 'zh') {
    return /[\u4e00-\u9fff]/.test(sample);
  }
  if (code === 'ja') return /[\u3040-\u30ff\u4e00-\u9fff]/.test(sample);
  if (code === 'ko') return /[\uac00-\ud7af]/.test(sample);
  if (code === 'th') return /[\u0e00-\u0e7f]/.test(sample);
  if (code === 'my') return /[\u1000-\u109f]/.test(sample);
  if (code === 'ar') return /[\u0600-\u06ff]/.test(sample);
  if (code === 'ru') return /[\u0400-\u04ff]/.test(sample);
  return true;
}

export function isTargetLanguageSelectorLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (/对调|互换|交换|對調|互換|交換|Swap/i.test(trimmed)) return false;
  return /目标语言选择器|目標語言選擇器|Target language selector|目标语言|目標語言|Target language/i.test(
    trimmed,
  );
}

function matchesTargetLanguageLabel(label: string, targetLang: string): boolean {
  const normLabel = label.trim().toLowerCase();
  if (!normLabel) return false;
  const normalizedCode = targetLang.trim();
  const candidates = TARGET_LANG_LABEL_PATTERNS[normalizedCode] ?? [normalizedCode];
  return candidates.some((item) => normLabel.includes(item.toLowerCase()));
}

async function extractLensTranslateText(
  session: ProviderOcrInput['session'],
  targetLang: string,
  preTranslateOcr = '',
  onTrace?: ProviderOcrInput['onTrace'],
): Promise<{ translatedText: string; observedPreTranslateOcr: string }> {
  if (!targetLang.trim()) return { translatedText: '', observedPreTranslateOcr: '' };
  const preClickUrl = session.page.url();
  const findAndTagTranslateBtn = (): Promise<unknown> =>
    session.page
      .evaluate(() => {
        document.querySelectorAll('[data-wb-lens-translate-btn]').forEach((node) => {
          node.removeAttribute('data-wb-lens-translate-btn');
        });
        const candidates: Array<{
          el: HTMLElement;
          tier: number;
          isBtn: number;
          area: number;
          label: string;
        }> = [];
        for (const el of Array.from(
          document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        )) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
            continue;
          }
          const aria = (el.getAttribute('aria-label') ?? '').trim();
          const txt = (el.textContent ?? '').trim();
          const primary = aria || txt;
          if (!primary || aria.length > 60 || txt.length > 60) continue;
          const label = `${aria} ${txt}`.trim();
          if (
            /在\s*Google\s*翻译中打开|在\s*Google\s*翻譯中開啟|Open in Google Translate/i.test(
              label,
            )
          ) {
            continue;
          }
          let tier = 0;
          if (
            /^(?:翻译图片|翻譯圖片|Translate image)$/i.test(aria) ||
            /^(?:翻译图片|翻譯圖片|Translate image)$/i.test(txt)
          ) {
            tier = 3;
          } else if (/翻译图片|翻譯圖片|Translate image/i.test(label)) {
            tier = 2;
          } else if (
            /^(?:翻译|翻譯|Translate)$/i.test(aria) ||
            /^(?:翻译|翻譯|Translate)$/i.test(txt)
          ) {
            tier = 1;
          }
          if (tier === 0) continue;
          candidates.push({
            el,
            tier,
            isBtn: el.tagName.toLowerCase() === 'button' ? 1 : 0,
            area: rect.width * rect.height,
            label: primary,
          });
        }
        candidates.sort((a, b) => {
          if (b.tier !== a.tier) return b.tier - a.tier;
          if (b.isBtn !== a.isBtn) return b.isBtn - a.isBtn;
          return a.area - b.area;
        });
        const chosen = candidates[0];
        if (!chosen) return { clicked: false };
        chosen.el.setAttribute('data-wb-lens-translate-btn', '1');
        return {
          clicked: true,
          tagged: true,
          tag: chosen.el.tagName.toLowerCase(),
          label: chosen.label,
        };
      })
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
        return { clicked: false };
      });

  const clickedTranslate: unknown = await findAndTagTranslateBtn();
  if (!clickedTranslate || typeof clickedTranslate !== 'object') {
    return { translatedText: '', observedPreTranslateOcr: '' };
  }
  const clickedObj = clickedTranslate as {
    clicked?: unknown;
    label?: unknown;
  };
  if (clickedObj.clicked !== true) {
    return { translatedText: '', observedPreTranslateOcr: '' };
  }
  const translateBtnLabel = typeof clickedObj.label === 'string' ? clickedObj.label : '';

  const translateClickStart = Date.now();
  const clickTranslateRes = await safeClickLensControl(
    session,
    '[data-wb-lens-translate-btn="1"]',
    2_000,
  );
  const realClickTranslateOk = clickTranslateRes.via === 'cdp';
  const translateClickMs = Date.now() - translateClickStart;

  let translateUiReady = false;
  let pollIterations = 0;
  let lastLangLabel = '';
  let lastHasShowOriginal = false;
  let postClickUrl = session.page.url();

  for (let i = 0; i < 20; i += 1) {
    await session.page.waitForTimeout(500);
    session.guard();
    pollIterations = i + 1;
    const state: unknown = await session.page
      .evaluate(() => {
        const isVisible = (el: HTMLElement): boolean => {
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            !el.hasAttribute('disabled') &&
            el.getAttribute('aria-disabled') !== 'true'
          );
        };
        const labelOf = (el: HTMLElement): string =>
          `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
        const aiFeedbackRe =
          /答得好|答得不好|针对此回答|針對此回答|Good response|Bad response|Thumbs up|Thumbs down|More options for this response|AI 模式已回复|AI 模式已回覆|AI 模式对话|AI 模式對話|AI 概览|AI 概覽|AI 摘要|AI Overview/i;
        const isInsideAiResponse = (el: HTMLElement): boolean => {
          let cur: HTMLElement | null = el.parentElement;
          for (let depth = 0; cur && depth < 5; depth += 1, cur = cur.parentElement) {
            if (cur === document.body || cur === document.documentElement) break;
            if (
              cur.matches(
                '[data-ai-overview], [aria-label*="AI 概览"], [aria-label*="AI 概覽"], [aria-label*="AI 摘要"], [aria-label*="AI Overview"], [aria-label*="AI 模式"]',
              )
            ) {
              return true;
            }
            const btns = cur.querySelectorAll<HTMLElement>('button, [role="button"]');
            if (btns.length > 0 && btns.length <= 12) {
              for (const b of Array.from(btns)) {
                if (b === el) continue;
                const l = labelOf(b);
                if (l.length <= 80 && aiFeedbackRe.test(l)) return true;
              }
            }
          }
          return false;
        };
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        ).filter(isVisible);
        const copyBtn = controls.find((el) => {
          const aria = (el.getAttribute('aria-label') ?? '').trim();
          const txt = (el.textContent ?? '').trim();
          const primary = aria || txt;
          if (!primary || aria.length > 40 || txt.length > 40) return false;
          const combined = `${aria} ${txt}`.trim();
          if (
            /回答|AI|概览|概覽|overview|摘要|summary|链接|連結|link|url|图片|圖片|image|代码|代碼|code/i.test(
              combined,
            )
          ) {
            return false;
          }
          if (isInsideAiResponse(el)) return false;
          return /复制文字|复制全部文字|复制文本|复制全部文本|复制译文|複製文字|複製全部文字|複製文本|複製全部文本|複製譯文|Copy text|Copy all text|^(?:複製|复制)$/i.test(
            combined,
          );
        });
        const langSelectorMatches = controls.filter((el) => {
          const label = labelOf(el);
          return (
            label.length > 0 &&
            label.length <= 80 &&
            !/对调|互换|交换|對調|互換|交換|Swap/i.test(label) &&
            /目标语言|目標語言|Target language/i.test(label)
          );
        });
        const langBtn =
          langSelectorMatches.find((el) =>
            /目标语言选择器|目標語言選擇器|Target language selector/i.test(labelOf(el)),
          ) ?? langSelectorMatches[0];
        const showOrigBtn = controls.find((el) => {
          const label = labelOf(el);
          return (
            label.length <= 40 &&
            /显示原始图片|隐藏原始图片|顯示原始圖片|隱藏原始圖片|顯示原圖|显示原图|顯示原文|显示原文|Show original|Hide original/i.test(
              label,
            )
          );
        });
        const bodyText = (document.body?.innerText ?? '').slice(0, 4000);
        const hasShowOriginal =
          Boolean(showOrigBtn) ||
          /显示原始图片|隐藏原始图片|顯示原始圖片|隱藏原始圖片|顯示原圖|显示原图|顯示原文|显示原文|Show original|Hide original/i.test(
            bodyText,
          );
        const hasTranslateBtn = Boolean(document.querySelector('[data-wb-lens-translate-btn="1"]'));
        return {
          hasCopy: Boolean(copyBtn),
          langLabel: langBtn ? labelOf(langBtn) : '',
          hasShowOriginal,
          hasTranslateBtn,
        };
      })
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
        return {
          hasCopy: false,
          langLabel: '',
          hasShowOriginal: false,
          hasTranslateBtn: false,
        };
      });
    const stateObj =
      state && typeof state === 'object'
        ? (state as {
            hasCopy?: unknown;
            langLabel?: unknown;
            hasShowOriginal?: unknown;
            hasTranslateBtn?: unknown;
          })
        : {};
    const hasCopy = stateObj.hasCopy === true;
    const langLabel = typeof stateObj.langLabel === 'string' ? stateObj.langLabel : '';
    const hasShowOriginal = stateObj.hasShowOriginal === true;
    const hasTranslateBtn = stateObj.hasTranslateBtn === true;
    const currentUrl = session.page.url();
    postClickUrl = currentUrl;
    const settledOnTranslateView =
      Boolean(langLabel.trim()) ||
      hasShowOriginal ||
      currentUrl.includes('stick=') ||
      (currentUrl !== preClickUrl && !hasTranslateBtn);

    lastLangLabel = langLabel;
    lastHasShowOriginal = hasShowOriginal;

    if (settledOnTranslateView && (hasCopy || i >= 5)) {
      translateUiReady = true;
      break;
    }

    if (!settledOnTranslateView && i === 4) {
      await findAndTagTranslateBtn();
      await session.page
        .evaluate(() => {
          const btn = document.querySelector<HTMLElement>('[data-wb-lens-translate-btn="1"]');
          btn?.click();
        })
        .catch((err) => {
          rethrowIfDebuggerDetached(err);
        });
    }
  }

  if (!translateUiReady) {
    onTrace?.('LENS_TRANSLATE_TRACE', {
      translateUiReady: false,
      preClickUrlHasStick: preClickUrl.includes('stick='),
      postClickUrlHasStick: postClickUrl.includes('stick='),
      urlChanged: postClickUrl !== preClickUrl,
      translateBtnLabel,
      realClickTranslateOk,
      translateClickMs,
      pollIterations,
      langLabel: lastLangLabel,
      hasShowOriginal: lastHasShowOriginal,
    });
    return { translatedText: '', observedPreTranslateOcr: '' };
  }

  if (lastLangLabel && !matchesTargetLanguageLabel(lastLangLabel, targetLang)) {
    const patterns = TARGET_LANG_LABEL_PATTERNS[targetLang.trim()] ?? [targetLang.trim()];
    await session.page
      .evaluate((wanted) => {
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        ).filter((el) => {
          const rect = el.getBoundingClientRect();
          const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            label.length > 0 &&
            label.length <= 80 &&
            !/对调|互换|交换|對調|互換|交換|Swap/i.test(label) &&
            /目标语言|目標語言|Target language/i.test(label)
          );
        });
        const langBtn =
          controls.find((el) =>
            /目标语言选择器|目標語言選擇器|Target language selector/i.test(
              `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`,
            ),
          ) ?? controls[0];
        langBtn?.click();
        window.setTimeout(() => {
          const items = Array.from(
            document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="option"], li'),
          );
          const hit = items.find((el) => {
            const txt =
              `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.toLowerCase();
            return wanted.some((w) => txt.includes(w.toLowerCase()));
          });
          hit?.click();
        }, 250);
      }, patterns)
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
      });
    await session.page.waitForTimeout(1_400);
  } else {
    await session.page.waitForTimeout(500);
  }

  let settleSteps = 0;
  let observedPreTranslateOcr = '';
  const requiresNonLatinScript = /^zh(?:-|$)|^ja$|^ko$|^th$|^my$|^ar$|^ru$/i.test(
    targetLang.trim(),
  );
  for (let settle = 0; settle < 10; settle += 1) {
    settleSteps = settle + 1;
    const currentTokens = await readLensOverlayTokens(session);
    const changedFromPre = !preTranslateOcr.trim() || currentTokens !== preTranslateOcr.trim();
    const scriptOk = matchesExpectedTargetScript(currentTokens, targetLang);
    if (
      !preTranslateOcr.trim() &&
      !observedPreTranslateOcr &&
      currentTokens &&
      requiresNonLatinScript &&
      !scriptOk
    ) {
      observedPreTranslateOcr = currentTokens;
    }
    if (
      currentTokens &&
      changedFromPre &&
      scriptOk &&
      (Boolean(preTranslateOcr.trim()) || !requiresNonLatinScript || settle >= 1 || scriptOk)
    ) {
      await session.page.waitForTimeout(250);
      break;
    }
    await session.page.waitForTimeout(500);
    session.guard();
  }

  const setupCopySpyAndTagBtn = (): Promise<{
    found: boolean;
    tag?: string;
    aria?: string;
    text?: string;
    rect?: { w: number; h: number };
  }> =>
    session.page
      .evaluate(() => {
        const w = window as unknown as {
          __wbLensCopiedText?: string;
          __wbLensCaptureCopy?: boolean;
          __wbOrigWriteText?: (data: string) => Promise<void>;
          __wbOrigProtoWriteText?: (data: string) => Promise<void>;
          __wbOrigWrite?: (data: ClipboardItems) => Promise<void>;
          __wbOrigProtoWrite?: (data: ClipboardItems) => Promise<void>;
          __wbOrigDataTransferSetData?: (format: string, data: string) => void;
          __wbOrigExecCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
          __wbCopySpyListener?: (event: ClipboardEvent) => void;
        };
        w.__wbLensCopiedText = '';
        w.__wbLensCaptureCopy = true;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          if (!w.__wbOrigWriteText) {
            w.__wbOrigWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
          }
          navigator.clipboard.writeText = async (data: string) => {
            w.__wbLensCopiedText = String(data ?? '');
          };
        }
        if (
          typeof Clipboard !== 'undefined' &&
          Clipboard.prototype &&
          typeof Clipboard.prototype.writeText === 'function'
        ) {
          if (!w.__wbOrigProtoWriteText) {
            w.__wbOrigProtoWriteText = Clipboard.prototype.writeText;
          }
          Clipboard.prototype.writeText = async function (data: string) {
            w.__wbLensCopiedText = String(data ?? '');
          };
        }
        const captureClipboardItems = (items: ClipboardItems): void => {
          for (const item of Array.from(items ?? [])) {
            if (item && typeof item.getType === 'function' && item.types?.includes('text/plain')) {
              void item
                .getType('text/plain')
                .then((blob) => blob.text())
                .then((txt) => {
                  if (txt && txt.trim()) w.__wbLensCopiedText = txt;
                })
                .catch(() => {});
            }
          }
        };
        if (navigator.clipboard && typeof navigator.clipboard.write === 'function') {
          if (!w.__wbOrigWrite) {
            w.__wbOrigWrite = navigator.clipboard.write.bind(navigator.clipboard);
          }
          navigator.clipboard.write = async (items: ClipboardItems) => {
            captureClipboardItems(items);
          };
        }
        if (
          typeof Clipboard !== 'undefined' &&
          Clipboard.prototype &&
          typeof Clipboard.prototype.write === 'function'
        ) {
          if (!w.__wbOrigProtoWrite) {
            w.__wbOrigProtoWrite = Clipboard.prototype.write;
          }
          Clipboard.prototype.write = async function (items: ClipboardItems) {
            captureClipboardItems(items);
          };
        }
        if (
          typeof DataTransfer !== 'undefined' &&
          DataTransfer.prototype &&
          typeof DataTransfer.prototype.setData === 'function' &&
          !w.__wbOrigDataTransferSetData
        ) {
          w.__wbOrigDataTransferSetData = DataTransfer.prototype.setData;
          DataTransfer.prototype.setData = function (format: string, data: string): void {
            if (
              w.__wbLensCaptureCopy &&
              String(format).toLowerCase().startsWith('text') &&
              typeof data === 'string' &&
              data.trim()
            ) {
              w.__wbLensCopiedText = data;
            }
            if (w.__wbOrigDataTransferSetData) {
              w.__wbOrigDataTransferSetData.call(this, format, data);
            }
          };
        }
        if (typeof document.execCommand === 'function' && !w.__wbOrigExecCommand) {
          w.__wbOrigExecCommand = document.execCommand.bind(document);
          document.execCommand = (commandId: string, showUI?: boolean, value?: string): boolean => {
            if (String(commandId).toLowerCase() === 'copy') {
              const active = document.activeElement as
                HTMLTextAreaElement | HTMLInputElement | null;
              const activeVal = active && typeof active.value === 'string' ? active.value : '';
              const selected = window.getSelection()?.toString() ?? '';
              const captured = selected.trim() ? selected : activeVal;
              if (captured.trim()) {
                w.__wbLensCopiedText = captured;
              }
            }
            return w.__wbOrigExecCommand ? w.__wbOrigExecCommand(commandId, showUI, value) : false;
          };
        }
        if (!w.__wbCopySpyListener) {
          w.__wbCopySpyListener = (event: ClipboardEvent) => {
            const textData = event.clipboardData?.getData('text/plain') ?? '';
            const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
            const activeVal = active && typeof active.value === 'string' ? active.value : '';
            if (textData.trim()) {
              w.__wbLensCopiedText = textData;
            } else {
              const selected = window.getSelection()?.toString() ?? '';
              const captured = selected.trim() ? selected : activeVal;
              if (captured.trim()) w.__wbLensCopiedText = captured;
            }
          };
          document.addEventListener('copy', w.__wbCopySpyListener, true);
        }

        const aiFeedbackRe =
          /答得好|答得不好|针对此回答|針對此回答|Good response|Bad response|Thumbs up|Thumbs down|More options for this response|AI 模式已回复|AI 模式已回覆|AI 模式对话|AI 模式對話|AI 概览|AI 概覽|AI 摘要|AI Overview/i;
        const isInsideAiResponse = (el: HTMLElement): boolean => {
          let cur: HTMLElement | null = el.parentElement;
          for (let depth = 0; cur && depth < 5; depth += 1, cur = cur.parentElement) {
            if (cur === document.body || cur === document.documentElement) break;
            if (
              cur.matches(
                '[data-ai-overview], [aria-label*="AI 概览"], [aria-label*="AI 概覽"], [aria-label*="AI 摘要"], [aria-label*="AI Overview"], [aria-label*="AI 模式"]',
              )
            ) {
              return true;
            }
            const btns = cur.querySelectorAll<HTMLElement>('button, [role="button"]');
            if (btns.length > 0 && btns.length <= 12) {
              for (const b of Array.from(btns)) {
                if (b === el) continue;
                const l = `${b.getAttribute('aria-label') ?? ''} ${b.textContent ?? ''}`.trim();
                if (l.length <= 80 && aiFeedbackRe.test(l)) return true;
              }
            }
            const rawTxt = (cur.textContent ?? '').trim();
            if (
              rawTxt.length > 0 &&
              rawTxt.length <= 400 &&
              /AI 模式已回复|AI 模式已回覆|AI 概览|AI 概覽|AI 摘要|AI Overview/i.test(rawTxt)
            ) {
              return true;
            }
          }
          return false;
        };

        document.querySelectorAll('[data-wb-lens-copy-btn]').forEach((node) => {
          node.removeAttribute('data-wb-lens-copy-btn');
        });
        const copyCandidates: Array<{
          el: HTMLElement;
          exact: number;
          area: number;
          aria: string;
          txt: string;
          w: number;
          h: number;
        }> = [];
        for (const el of Array.from(
          document.querySelectorAll<HTMLElement>('button, [role="button"]'),
        )) {
          const rect = el.getBoundingClientRect();
          if (
            rect.width <= 0 ||
            rect.height <= 0 ||
            el.hasAttribute('disabled') ||
            el.getAttribute('aria-disabled') === 'true'
          ) {
            continue;
          }
          const aria = (el.getAttribute('aria-label') ?? '').trim();
          const txt = (el.textContent ?? '').trim();
          const primary = aria || txt;
          if (!primary || aria.length > 40 || txt.length > 40) continue;
          // Skip square icon-only controls (e.g. AI Mode 36x36 "複製文字" icon button)
          if (rect.width <= 44 && rect.height <= 44 && !txt) {
            continue;
          }
          const combined = `${aria} ${txt}`.trim();
          if (
            /回答|AI|概览|概覽|overview|摘要|summary|链接|連結|link|url|图片|圖片|image|代码|代碼|code/i.test(
              combined,
            )
          ) {
            continue;
          }
          if (isInsideAiResponse(el)) {
            continue;
          }
          const exact =
            /^(?:复制文字|复制全部文字|复制文本|复制全部文本|复制译文|複製文字|複製全部文字|複製文本|複製全部文本|複製譯文|Copy text|Copy all text|複製|复制)$/i.test(
              aria,
            ) ||
            /^(?:复制文字|复制全部文字|复制文本|复制全部文本|复制译文|複製文字|複製全部文字|複製文本|複製全部文本|複製譯文|Copy text|Copy all text|複製|复制)$/i.test(
              txt,
            );
          const partial =
            /复制文字|复制全部文字|复制文本|复制全部文本|复制译文|複製文字|複製全部文字|複製文本|複製全部文本|複製譯文|Copy text|Copy all text/i.test(
              combined,
            );
          if (!exact && !partial) continue;
          copyCandidates.push({
            el,
            exact: exact ? 1 : 0,
            area: rect.width * rect.height,
            aria,
            txt,
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          });
        }
        copyCandidates.sort((a, b) => (b.exact !== a.exact ? b.exact - a.exact : a.area - b.area));
        const picked = copyCandidates[0];
        if (!picked) return { found: false };
        picked.el.setAttribute('data-wb-lens-copy-btn', '1');
        return {
          found: true,
          tag: picked.el.tagName.toLowerCase(),
          aria: picked.aria,
          text: picked.txt,
          rect: { w: picked.w, h: picked.h },
        };
      })
      .then((res) =>
        res && typeof res === 'object' ? (res as { found: boolean }) : { found: false },
      )
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
        return { found: false };
      });

  let copyBtnFound = await setupCopySpyAndTagBtn();

  let realClickCopyOk = false;
  const clickCopyButtonOnce = async (): Promise<number> => {
    const startMs = Date.now();
    const clickRes = await safeClickLensControl(session, '[data-wb-lens-copy-btn="1"]', 2_000);
    if (clickRes.via === 'cdp') {
      realClickCopyOk = true;
    }
    await session.page.waitForTimeout(450);
    return Date.now() - startMs;
  };

  const copyClick1Ms = await clickCopyButtonOnce();
  let copyClick2Ms: number | null = null;
  const firstSpyRaw: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as { __wbLensCopiedText?: string };
      return typeof w.__wbLensCopiedText === 'string' ? w.__wbLensCopiedText.trim() : '';
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return '';
    });
  const firstSpyVal = typeof firstSpyRaw === 'string' ? firstSpyRaw.trim() : '';
  if (
    !firstSpyVal ||
    (preTranslateOcr.trim() && firstSpyVal === preTranslateOcr.trim()) ||
    !matchesExpectedTargetScript(firstSpyVal, targetLang)
  ) {
    await session.page.waitForTimeout(800);
    copyBtnFound = await setupCopySpyAndTagBtn();
    copyClick2Ms = await clickCopyButtonOnce();
  }

  const copied: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbLensCopiedText?: string;
        __wbLensCaptureCopy?: boolean;
        __wbOrigWriteText?: (data: string) => Promise<void>;
        __wbOrigProtoWriteText?: (data: string) => Promise<void>;
        __wbOrigWrite?: (data: ClipboardItems) => Promise<void>;
        __wbOrigProtoWrite?: (data: ClipboardItems) => Promise<void>;
        __wbOrigDataTransferSetData?: (format: string, data: string) => void;
        __wbOrigExecCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
        __wbCopySpyListener?: (event: ClipboardEvent) => void;
      };
      const text = typeof w.__wbLensCopiedText === 'string' ? w.__wbLensCopiedText : '';
      try {
        if (w.__wbOrigWriteText && navigator.clipboard) {
          navigator.clipboard.writeText = w.__wbOrigWriteText;
        }
        if (w.__wbOrigProtoWriteText && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
          Clipboard.prototype.writeText = w.__wbOrigProtoWriteText;
        }
        if (w.__wbOrigWrite && navigator.clipboard) {
          navigator.clipboard.write = w.__wbOrigWrite;
        }
        if (w.__wbOrigProtoWrite && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
          Clipboard.prototype.write = w.__wbOrigProtoWrite;
        }
        if (
          w.__wbOrigDataTransferSetData &&
          typeof DataTransfer !== 'undefined' &&
          DataTransfer.prototype
        ) {
          DataTransfer.prototype.setData = w.__wbOrigDataTransferSetData;
        }
        if (w.__wbOrigExecCommand) {
          document.execCommand = w.__wbOrigExecCommand;
        }
        if (w.__wbCopySpyListener) {
          document.removeEventListener('copy', w.__wbCopySpyListener, true);
        }
      } finally {
        delete w.__wbLensCopiedText;
        delete w.__wbLensCaptureCopy;
        delete w.__wbOrigWriteText;
        delete w.__wbOrigProtoWriteText;
        delete w.__wbOrigWrite;
        delete w.__wbOrigProtoWrite;
        delete w.__wbOrigDataTransferSetData;
        delete w.__wbOrigExecCommand;
        delete w.__wbCopySpyListener;
      }

      const rawSpyText = text.replace(/\r\n/g, '\n').trim();
      const spyText = /\[\d+\]\s*\(https?:\/\//i.test(rawSpyText) ? '' : rawSpyText;

      const ignoredLabels =
        /^(目标语言|源语言|对调源语言和目标语言|复制文字|复制全部文字|复制文本|复制全部文本|选择文字|选择所有文字|全选文字|选择文本|选择所有文本|全选文本|在 Google 翻译中打开|下载|关闭|反馈|发送反馈|清除|按语音搜索|按图搜索|显示原始图片|隐藏原始图片|修改视觉搜索内容|针对此回答|设置|朗读|分享|目標語言|對調源語言和目標語言|複製文字|複製全部文字|複製文本|複製全部文本|選擇文字|選擇所有文字|全選文字|選擇文本|選擇所有文本|全選文本|在 Google 翻譯中開啟|下載|關閉|意見回饋|傳送意見|提供意見|按語音搜尋|語音搜尋|以圖搜尋|按圖搜尋|顯示原始圖片|隱藏原始圖片|修改視覺搜尋內容|針對此回答|設定|div|Target language|Source language|Swap source|Copy text|Copy all text|Select text|Select all text|Open in Google Translate|Download|Close|Feedback|Clear|Search by voice|Search by image|Show original|Hide original|Listen|Share|翻译图片|翻譯圖片|翻譯|Translate)/i;

      const overlayNodes = Array.from(
        document.querySelectorAll<HTMLElement>(
          'div.IwqbBf[role="button"][aria-label], div[role="button"][data-wi][aria-label]',
        ),
      )
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const label = (el.getAttribute('aria-label') ?? '').trim();
          return { rect, label };
        })
        .filter(
          (entry) =>
            entry.rect.width > 0 &&
            entry.rect.height > 0 &&
            Boolean(entry.label) &&
            !ignoredLabels.test(entry.label),
        );

      let overlayText = '';
      if (overlayNodes.length > 0) {
        const sorted = [...overlayNodes].sort((a, b) =>
          Math.abs(a.rect.top - b.rect.top) > 12
            ? a.rect.top - b.rect.top
            : a.rect.left - b.rect.left,
        );
        const lines: string[] = [];
        let currentLineTokens: string[] = [];
        let lineTop = sorted[0]?.rect.top ?? 0;

        const joinLine = (parts: string[]): string => {
          let line = '';
          for (const part of parts) {
            if (!line) {
              line = part;
              continue;
            }
            const prevChar = line[line.length - 1] ?? '';
            const nextChar = part[0] ?? '';
            const bothAsciiWord = /[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar);
            const cjkBoundary =
              /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(prevChar) ||
              /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(nextChar);
            line += cjkBoundary && !bothAsciiWord ? part : bothAsciiWord ? ` ${part}` : ` ${part}`;
          }
          return line.trim();
        };

        for (const item of sorted) {
          if (Math.abs(item.rect.top - lineTop) > 12 && currentLineTokens.length > 0) {
            lines.push(joinLine(currentLineTokens));
            currentLineTokens = [];
            lineTop = item.rect.top;
          }
          currentLineTokens.push(item.label);
        }
        if (currentLineTokens.length > 0) {
          lines.push(joinLine(currentLineTokens));
        }
        overlayText = lines.filter(Boolean).join('\n').trim();
      }

      const tokens = Array.from(
        document.querySelectorAll<HTMLElement>('div[role="button"][aria-label]'),
      )
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            !el.querySelector('a, img, svg, button, input, textarea') &&
            !el.closest('header, nav, footer')
          );
        })
        .map((el) => (el.getAttribute('aria-label') ?? '').trim())
        .filter((label) => Boolean(label) && !ignoredLabels.test(label));
      const genericText = tokens.join(' ').trim();
      const textOut = spyText || overlayText || genericText;
      const path = spyText ? 'spy' : overlayText ? 'overlay' : genericText ? 'generic' : 'none';
      return { text: textOut, spyText, overlayText, path };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return { text: '', spyText: '', overlayText: '', path: 'error' };
    });

  let rawText = '';
  let spyText = '';
  let overlayText = '';
  let chosenPath = 'none';
  if (copied && typeof copied === 'object') {
    const obj = copied as {
      text?: unknown;
      spyText?: unknown;
      overlayText?: unknown;
      path?: unknown;
    };
    rawText = typeof obj.text === 'string' ? obj.text.trim() : '';
    spyText = typeof obj.spyText === 'string' ? obj.spyText.trim() : '';
    overlayText = typeof obj.overlayText === 'string' ? obj.overlayText.trim() : '';
    chosenPath = typeof obj.path === 'string' ? obj.path : 'none';
    if (isAiModeReplyText(rawText)) rawText = '';
    if (isAiModeReplyText(spyText)) spyText = '';
    if (isAiModeReplyText(overlayText)) overlayText = '';
  }

  let finalText = (rawText || spyText || overlayText).trim();
  if (
    spyText &&
    !matchesExpectedTargetScript(spyText, targetLang) &&
    overlayText &&
    matchesExpectedTargetScript(overlayText, targetLang)
  ) {
    finalText = overlayText;
    chosenPath = 'overlay-script-override';
  }
  if (
    finalText &&
    !matchesExpectedTargetScript(finalText, targetLang) &&
    (/[^\x00-\x7f]/.test(finalText) || preTranslateOcr.trim() === finalText)
  ) {
    finalText = '';
    chosenPath = 'rejected-untranslated';
  }

  onTrace?.('LENS_TRANSLATE_TRACE', {
    translateUiReady: true,
    preClickUrlHasStick: preClickUrl.includes('stick='),
    postClickUrlHasStick: postClickUrl.includes('stick='),
    urlChanged: postClickUrl !== preClickUrl,
    translateBtnLabel,
    realClickTranslateOk,
    translateClickMs,
    pollIterations,
    langLabel: lastLangLabel,
    hasShowOriginal: lastHasShowOriginal,
    settleSteps,
    copyBtnFound,
    copyClick1Ms,
    copyClick2Ms,
    realClickCopyOk,
    chosenPath,
    preTranslateOcrLength: preTranslateOcr.trim().length,
    observedPreTranslateOcrLength: observedPreTranslateOcr.length,
    finalTextLength: finalText.length,
  });

  return { translatedText: finalText, observedPreTranslateOcr };
}

export class GoogleLensProvider implements OcrTranslateProvider {
  readonly id = 'google-lens' as const;
  readonly name = 'Google Lens (首选)';
  readonly supportsTextTranslate = false;

  buildInitialOcrUrl(_sourceLang: string, _targetLang: string): string {
    return LENS_SEARCH_GOOD_URL;
  }

  buildInitialTextUrl(sourceLang: string, targetLang: string): string {
    return `https://translate.google.com/?sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&op=translate`;
  }

  async ocrImages(input: ProviderOcrInput): Promise<ProviderOcrOutputItem[]> {
    const { session, items } = input;
    const skipTranslation = input.skipTranslation === true;
    const baseUrl = this.buildInitialOcrUrl(input.sourceLang, input.targetLang);
    const out: ProviderOcrOutputItem[] = [];

    await installMainWorldQfmetadataRing(session);

    if (!isGoogleLensUrl(session.page.url())) {
      await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await prepareLensSearchUploadEntry(session);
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

    let consecutiveFailed = 0;
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      session.guard();

      if (!isGoogleLensUrl(session.page.url())) {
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

      let uploadSelector = await prepareLensSearchUploadEntry(session);
      if (!uploadSelector) {
        await session.page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        const retryGate = await checkSessionVerificationGate(session);
        if (retryGate.blocked) {
          const msg = retryGate.message ?? 'VERIFICATION_REQUIRED';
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
        uploadSelector = await prepareLensSearchUploadEntry(session);
      }

      if (!uploadSelector) {
        const postGate = await checkSessionVerificationGate(session);
        if (postGate.blocked) {
          const msg = postGate.message ?? 'VERIFICATION_REQUIRED';
          for (let j = idx; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            out.push({
              source: rem.source,
              status: 'VERIFICATION_REQUIRED',
              outcomeKind: 'VERIFICATION_REQUIRED',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: msg,
            });
          }
          break;
        }
        consecutiveFailed += 1;
        out.push({
          source: item.source,
          status: 'FAILED',
          outcomeKind: 'NOT_READY',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error: 'Google Lens 页面未渲染 input[name="encoded_image"] 上传入口',
        });
        continue;
      }

      const qfBaseline = await readQfmetadataRingBaseline(session);
      await session.page.setInputFiles(uploadSelector, item.tempFilePath);
      await session.page.waitForTimeout(350);
      for (let redirWait = 0; redirWait < 5; redirWait += 1) {
        session.guard();
        const curUrl = session.page.url();
        const curVsrid = extractVsridFromUrl(curUrl);
        if (
          !isGoogleLensUploadPageUrl(curUrl) &&
          (!qfBaseline.prevVsrid || !curVsrid || !vsridsMatch(curVsrid, qfBaseline.prevVsrid))
        ) {
          break;
        }
        await session.page.waitForTimeout(300);
      }

      let extracted = '';
      let translated = '';
      let blockedGateMsg: string | null = null;
      let translateAttempts = 0;
      let enteredTranslateMode = false;
      let attemptedOriginalTextExtract = false;
      let originalCaptureMethod = 'none';
      let originalOverlayDiag: LensOverlayDomDiag | undefined;
      let qfConfirmedEmpty = false;
      let fastBlankExit = false;
      let resultsUiFirstSeenAt: number | null = null;
      let pollsAfterUiReady = 0;
      const itemPollStartMs = Date.now();
      const itemHardPollBudgetMs = 40_000;

      for (let attempt = 0; attempt < 22; attempt += 1) {
        if (attempt > 0) {
          await session.page.waitForTimeout(350);
        }
        session.guard();

        if (Date.now() - itemPollStartMs >= itemHardPollBudgetMs) {
          await collapseLensDialogSafely(session);
          break;
        }

        const loopGate = await checkSessionVerificationGate(session);
        if (loopGate.blocked) {
          blockedGateMsg = loopGate.message ?? 'VERIFICATION_REQUIRED';
          break;
        }

        if (!enteredTranslateMode && !extracted) {
          const qfRes = await pollQfmetadataForUpload(session, qfBaseline);
          if (qfRes.matched && qfRes.parsed) {
            if (qfRes.parsed.text) {
              extracted = qfRes.parsed.text;
              originalCaptureMethod = `qfmetadata-${qfRes.source}`;
            } else {
              qfConfirmedEmpty = true;
              input.onTrace?.('LENS_OCR_QF_EMPTY_FAST_EXIT', {
                vsrid: qfRes.currentVsrid,
                source: qfRes.source,
              });
              break;
            }
          }
        }

        if (attempt === 4 && !enteredTranslateMode && !extracted) {
          await session.page
            .evaluate(() => {
              const candidates = Array.from(
                document.querySelectorAll<HTMLElement>('[role="tab"], button, [role="button"]'),
              );
              const textTab = candidates.find((el) =>
                /^(text|文字|文本|选择文字|选择文本|選擇文字|選擇文本|select text)$/i.test(
                  (el.textContent ?? '').trim(),
                ),
              );
              textTab?.click();
            })
            .catch((err) => {
              rethrowIfDebuggerDetached(err);
            });
        }

        const onUploadEntryPage = isGoogleLensUploadPageUrl(session.page.url());

        if (!enteredTranslateMode && !extracted) {
          const extractedRaw = await readLensDomTextNodes(session);
          if (extractedRaw) {
            extracted = extractedRaw;
            originalCaptureMethod = 'dom';
          }
        }

        if (!enteredTranslateMode && !extracted && !onUploadEntryPage) {
          const overlayTokens = await readLensOverlayTokens(session);
          if (overlayTokens) {
            extracted = overlayTokens;
            originalCaptureMethod = 'overlay';
          }
        }

        if (skipTranslation && extracted) {
          break;
        }

        const hasResultOrTranslateBtn: unknown = await session.page
          .evaluate(() => {
            const controls = Array.from(
              document.querySelectorAll<HTMLElement>('button, [role="button"]'),
            );
            const btn = controls.find((el) => {
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) return false;
              if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
                return false;
              }
              const aria = (el.getAttribute('aria-label') ?? '').trim();
              const txt = (el.textContent ?? '').trim();
              if (!(aria || txt) || aria.length > 60 || txt.length > 60) return false;
              return /翻译图片|翻譯圖片|Translate image/i.test(`${aria} ${txt}`);
            });
            return { ready: Boolean(btn) };
          })
          .catch((err) => {
            rethrowIfDebuggerDetached(err);
            return { ready: false };
          });

        const btnReady = Boolean(
          hasResultOrTranslateBtn &&
          typeof hasResultOrTranslateBtn === 'object' &&
          (hasResultOrTranslateBtn as { ready?: unknown }).ready === true,
        );

        if (!extracted) {
          const liveProbe = await probeLensResultsAndNoText(session);
          if (liveProbe.hasImageErrorBanner) {
            break;
          }
          if (liveProbe.hasNoTextBanner && !isGoogleLensUploadPageUrl(liveProbe.url)) {
            fastBlankExit = true;
            input.onTrace?.('LENS_OCR_BANNER_NO_TEXT_FAST_EXIT', { url: liveProbe.url });
            break;
          }
          const resultsUiReady =
            (liveProbe.hasLensResultsUi || btnReady) && !isGoogleLensUploadPageUrl(liveProbe.url);
          if (resultsUiReady) {
            if (resultsUiFirstSeenAt === null) {
              resultsUiFirstSeenAt = Date.now();
            }
            pollsAfterUiReady += 1;
            const settledElapsed = Date.now() - resultsUiFirstSeenAt;
            if (skipTranslation) {
              if (
                !liveProbe.hasCopyTextBtn &&
                (settledElapsed >= 3_200 || pollsAfterUiReady >= 8)
              ) {
                fastBlankExit = true;
                input.onTrace?.('LENS_OCR_PURE_FAST_NO_TEXT', {
                  url: liveProbe.url,
                  pollsAfterUiReady,
                  settledElapsed,
                });
                break;
              }
            } else if (
              !liveProbe.hasCopyTextBtn &&
              settledElapsed >= 3_500 &&
              pollsAfterUiReady >= 8
            ) {
              fastBlankExit = true;
              input.onTrace?.('LENS_OCR_SETTLED_NO_TEXT', {
                url: liveProbe.url,
                pollsAfterUiReady,
                settledElapsed,
              });
              break;
            }
          }
        }

        if (extracted || btnReady) {
          if (
            !skipTranslation &&
            !extracted &&
            !enteredTranslateMode &&
            !attemptedOriginalTextExtract
          ) {
            attemptedOriginalTextExtract = true;
            const origCapture = await extractLensOriginalTextBeforeTranslate(session);
            if (origCapture.text) {
              extracted = origCapture.text;
              originalCaptureMethod = origCapture.method;
            } else if (origCapture.diag) {
              originalOverlayDiag = origCapture.diag;
            }
          }
          const translateMaxAttempts = extracted ? 2 : 1;
          if (
            !skipTranslation &&
            input.targetLang.trim() &&
            !translated &&
            translateAttempts < translateMaxAttempts
          ) {
            translateAttempts += 1;
            enteredTranslateMode = true;
            const translateRes = await extractLensTranslateText(
              session,
              input.targetLang,
              extracted,
              input.onTrace,
            );
            translated = translateRes.translatedText;
            if (!extracted && translateRes.observedPreTranslateOcr) {
              extracted = translateRes.observedPreTranslateOcr;
              originalCaptureMethod = 'settle-fallback';
            }
          }
          if (
            skipTranslation
              ? Boolean(extracted)
              : Boolean(translated) ||
                (Boolean(extracted) &&
                  (!input.targetLang.trim() || translateAttempts >= translateMaxAttempts))
          ) {
            break;
          }
        }
      }

      const finalTranslated = skipTranslation ? '' : translated;
      if (input.onTrace && (extracted || finalTranslated)) {
        input.onTrace('LENS_OCR_SEPARATION', {
          originalCaptureMethod,
          originalLength: extracted.length,
          translatedLength: finalTranslated.length,
          separated: Boolean(extracted && finalTranslated && extracted !== finalTranslated),
          ...(extracted.length === 0 && originalOverlayDiag
            ? {
                divBtnTotal: originalOverlayDiag.divBtnTotal,
                divBtnAfterFilter: originalOverlayDiag.divBtnAfterFilter,
                sampleRawLabels: originalOverlayDiag.sampleRawLabels,
              }
            : {}),
        });
      }

      if (blockedGateMsg) {
        const msg = blockedGateMsg;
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

      if (qfConfirmedEmpty || fastBlankExit) {
        consecutiveFailed = 0;
        out.push({
          source: item.source,
          status: 'OK',
          outcomeKind: 'NO_TEXT',
          ocrText: '',
          translatedText: '',
          detectedLang: '',
        });
        continue;
      }

      if (extracted || finalTranslated) {
        consecutiveFailed = 0;
        out.push({
          source: item.source,
          status: 'OK',
          outcomeKind: 'TEXT_FOUND',
          ocrText: extracted,
          translatedText: finalTranslated,
          detectedLang: '',
        });
      } else {
        const completionProbe = await probeLensResultsAndNoText(session);

        if (
          !completionProbe.hasImageErrorBanner &&
          !isGoogleLensUploadPageUrl(completionProbe.url) &&
          (completionProbe.hasNoTextBanner || completionProbe.hasLensResultsUi)
        ) {
          consecutiveFailed = 0;
          if (input.onTrace) {
            input.onTrace('LENS_OCR_CONFIRMED_NO_TEXT', {
              url: completionProbe.url,
              hasNoTextBanner: completionProbe.hasNoTextBanner,
              hasLensResultsUi: completionProbe.hasLensResultsUi,
            });
          }
          out.push({
            source: item.source,
            status: 'OK',
            outcomeKind: 'NO_TEXT',
            ocrText: '',
            translatedText: '',
            detectedLang: '',
          });
          continue;
        }

        if (input.onTrace) {
          input.onTrace('LENS_OCR_FAILED_DIAG', { ...completionProbe });
        }
        const failKind = completionProbe.hasImageErrorBanner
          ? 'IMAGE_LOAD_FAILED'
          : isGoogleLensUploadPageUrl(completionProbe.url)
            ? 'NOT_READY'
            : 'PARSE_FAILED';
        consecutiveFailed += 1;
        out.push({
          source: item.source,
          status: 'FAILED',
          outcomeKind: failKind,
          ocrText: '',
          translatedText: '',
          detectedLang: '',
          error:
            failKind === 'IMAGE_LOAD_FAILED'
              ? 'Google Lens 图片加载失败'
              : 'Google Lens 未能提取到可用文本结果',
        });
        await collapseLensDialogSafely(session).catch((err) => {
          rethrowIfDebuggerDetached(err);
        });
        if (consecutiveFailed >= LENS_CONSECUTIVE_FAILURE_LIMIT && idx + 1 < items.length) {
          for (let j = idx + 1; j < items.length; j += 1) {
            const rem = items[j];
            if (!rem) continue;
            out.push({
              source: rem.source,
              status: 'FAILED',
              outcomeKind: 'ENGINE_ERROR',
              ocrText: '',
              translatedText: '',
              detectedLang: '',
              error: 'Google Lens 连续失败已熔断，快速切换备用引擎',
            });
          }
          break;
        }
      }
    }

    return out;
  }

  async translateTexts(input: ProviderTextInput): Promise<ProviderTextOutputItem[]> {
    return input.texts.map((sourceText) => ({
      sourceText,
      status: 'FAILED',
      translatedText: '',
      detectedLang: '',
      error: 'Google Lens 仅支持图片 OCR，纯文本翻译请使用 google-translate 提供商',
    }));
  }
}
