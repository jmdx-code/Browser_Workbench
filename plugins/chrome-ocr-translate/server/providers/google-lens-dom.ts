import { rethrowIfDebuggerDetached } from './lens-fast-ocr-helper.js';
import type { ProviderOcrInput } from './provider.js';

const AI_MODE_MARKDOWN_CITATION_RE = /\[\d+\]\s*\(https?:\/\//i;

export function isAiModeReplyText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (AI_MODE_MARKDOWN_CITATION_RE.test(trimmed)) return true;
  if (
    /AI\s*模式已[回复覆]|AI\s*概[览覽]|AI\s*Overview/i.test(trimmed) &&
    /https?:\/\//i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export interface SafeLensClickResult {
  readonly ok: boolean;
  readonly via: 'cdp' | 'dom' | 'none';
}

/** Clicks a Lens DOM control safely: only runs CDP click when in-viewport and unobstructed so occluded controls never leak 35s RPC timeouts. */
export async function safeClickLensControl(
  session: ProviderOcrInput['session'],
  selector: string,
  timeoutMs = 2_000,
): Promise<SafeLensClickResult> {
  const probeRaw: unknown = await session.page
    .evaluate((sel) => {
      const el = document.querySelector<HTMLElement>(sel as string);
      if (!el || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
        return { found: false, canRealClick: false };
      }
      try {
        el.scrollIntoView({ block: 'center', inline: 'center' });
      } catch {
        // ignore
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return { found: false, canRealClick: false };
      }
      const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement?.clientHeight || 720;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const inViewport = cx >= 0 && cy >= 0 && cx <= vw && cy <= vh;
      const hasFocus = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      let hitSelf = true;
      if (inViewport && typeof document.elementFromPoint === 'function') {
        const top = document.elementFromPoint(cx, cy);
        if (top && !el.contains(top) && !top.contains(el)) {
          hitSelf = false;
        }
      }
      return { found: true, canRealClick: hasFocus && inViewport && hitSelf };
    }, selector)
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return { found: false, canRealClick: false };
    });

  const probe =
    probeRaw && typeof probeRaw === 'object'
      ? (probeRaw as { found?: unknown; canRealClick?: unknown })
      : null;
  if (!probe || typeof probe.found !== 'boolean') {
    const directRealOk = await session.page
      .click(selector, { timeout: timeoutMs })
      .then(() => true)
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
        return false;
      });
    if (directRealOk) {
      return { ok: true, via: 'cdp' };
    }
    return { ok: true, via: 'dom' };
  }
  if (!probe.found) {
    return { ok: false, via: 'none' };
  }

  if (probe.canRealClick === true) {
    const realOk = await session.page
      .click(selector, { timeout: timeoutMs })
      .then(() => true)
      .catch((err) => {
        rethrowIfDebuggerDetached(err);
        return false;
      });
    if (realOk) {
      return { ok: true, via: 'cdp' };
    }
  }

  const domOk: unknown = await session.page
    .evaluate((sel) => {
      const el = document.querySelector<HTMLElement>(sel as string);
      if (!el) return false;
      try {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      } catch {
        // ignore synthetic MouseEvent restrictions in minimal DOM mocks
      }
      el.click();
      return true;
    }, selector)
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return false;
    });
  return domOk === true ? { ok: true, via: 'dom' } : { ok: false, via: 'none' };
}

export interface LensOverlayDomDiag {
  readonly divBtnTotal: number;
  readonly divBtnAfterFilter: number;
  readonly sampleRawLabels: string[];
}

export async function readLensOverlayTokens(session: ProviderOcrInput['session']): Promise<string> {
  const raw: unknown = await session.page
    .evaluate(() => {
      const ignored =
        /^(目标语言|源语言|对调源语言和目标语言|复制文字|复制全部文字|复制文本|复制全部文本|选择文字|选择所有文字|全选文字|选择文本|选择所有文本|全选文本|在 Google 翻译中打开|下载|关闭|反馈|发送反馈|清除|按语音搜索|按图搜索|显示原始图片|隐藏原始图片|修改视觉搜索内容|编辑图片搜索|收起智能镜头图片|展开智能镜头图片|添加到搜索内容|针对此回答|答得好|答得不好|AI\s*模式|AI\s*概览|AI\s*摘要|思考中|搜索中|再仔细想想|设置|朗读|分享|全部|视觉匹配|完全匹配|产品|关于此图片|购物|视频|图片|新闻|更多|工具|搜索|登录|帮助|隐私权|条款|菜单|返回|前进|展开|收起|显示全部|展开更多|查看全部|更多结果|筛选条件|无障碍|安全搜索|图片尺寸|跳过主要内容|查找图片来源|更新位置信息|使用精确位置信息|使用确切位置信息|了解详情|深色主题|浅色主题|\d+\s*个网站|目標語言|對調源語言和目標語言|複製文字|複製全部文字|複製文本|複製全部文本|選擇文字|選擇所有文字|全選文字|選擇文本|選擇所有文本|全選文本|在 Google 翻譯中開啟|下載|關閉|意見回饋|傳送意見|提供意見|按語音搜尋|語音搜尋|以圖搜尋|按圖搜尋|顯示原始圖片|隱藏原始圖片|修改視覺搜尋內容|編輯影像搜尋|收合智慧鏡頭圖片|展開智慧鏡頭圖片|新增至搜尋內容|針對此回答|AI\s*概覽|AI\s*摘要|思考中|搜尋中|再仔細想想|設定|相似的影像內容|完全相符的結果|產品|關於此圖片|購物|影片|圖片|新聞|工具|搜尋|登入|說明|隱私權|條款|選單|展開|收起|顯示全部|展開更多|查看更多|更多結果|篩選條件|無障礙|無障礙說明|安全搜尋|圖片尺寸|跳至主內容|跳至主要內容|尋找圖片來源|查找圖片來源|更新位置資訊|使用精確位置資訊|瞭解詳情|深色主題|淺色主題|僅搜尋字詞|\d+\s*個網站|\d+\s*sites?|div|Target language|Source language|Swap source|Copy text|Copy all text|Select text|Select all text|Open in Google Translate|Download|Close|Feedback|Send feedback|Clear|Search by voice|Search by image|Collapse Lensed image|Expand Lensed image|Add to your search|Show original|Hide original|Listen|Share|Good response|Bad response|More options for this response|AI Overview|AI Mode|Visual matches|Exact matches|Products|About this image|All|Shopping|Videos|Images|News|More|Tools|Search|Sign in|Help|Privacy|Terms|Menu|Back|Forward|Expand|Collapse|Show more|See more|View all|Filters|Accessibility|SafeSearch|Skip to main content|Find image source|Update location|Use precise location|Learn more|Dark theme|Light theme|翻译图片|翻譯圖片|翻譯|Translate)/i;
      const aiFeedbackRe =
        /答得好|答得不好|针对此回答|針對此回答|Good response|Bad response|Thumbs up|Thumbs down|More options for this response|AI 模式已回复|AI 模式已回覆|AI 模式对话|AI 模式對話|AI 概览|AI 概覽|AI 摘要|AI Overview/i;

      const isInsideAiResponse = (el: HTMLElement): boolean => {
        let cur: HTMLElement | null = el.parentElement;
        for (let depth = 0; cur && depth < 3; depth += 1, cur = cur.parentElement) {
          if (cur === document.body || cur === document.documentElement) break;
          if (
            cur.matches(
              '[data-ai-overview], [aria-label*="AI 概览"], [aria-label*="AI 概覽"], [aria-label*="AI 摘要"], [aria-label*="AI Overview"], [aria-label*="AI 模式"]',
            )
          ) {
            return true;
          }
          const buttons = cur.querySelectorAll<HTMLElement>('button, [role="button"]');
          if (buttons.length > 0 && buttons.length <= 12) {
            for (const btn of Array.from(buttons)) {
              const lbl = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`.trim();
              if (lbl.length <= 80 && aiFeedbackRe.test(lbl)) return true;
            }
          }
        }
        return false;
      };

      // Locate the primary Lens uploaded image canvas (if rendered) to prefer tokens over the image
      const lensMediaRects = Array.from(document.querySelectorAll<HTMLElement>('img, canvas'))
        .map((media) => media.getBoundingClientRect())
        .filter((r) => r.width >= 120 && r.height >= 80);

      const overlapsLensMedia = (r: DOMRect): boolean => {
        if (lensMediaRects.length === 0) return false;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return lensMediaRects.some(
          (m) => cx >= m.left - 24 && cx <= m.right + 24 && cy >= m.top - 24 && cy <= m.bottom + 24,
        );
      };

      const collectEntries = (nodes: HTMLElement[], fallbackMode: boolean) =>
        nodes
          .map((el) => {
            const rect = el.getBoundingClientRect();
            const aria = (el.getAttribute('aria-label') ?? '').trim();
            const label = fallbackMode
              ? (aria || el.innerText || el.textContent || el.getAttribute('title') || '')
                  .replace(/\s+/g, ' ')
                  .trim()
              : aria;
            return { el, rect, label, onMedia: overlapsLensMedia(rect) };
          })
          .filter((entry) => {
            if (
              entry.rect.width < 3 ||
              entry.rect.height < 3 ||
              !entry.label ||
              entry.label.length > 160 ||
              ignored.test(entry.label)
            ) {
              return false;
            }
            if (fallbackMode) {
              const st = window.getComputedStyle(entry.el);
              if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') {
                return false;
              }
              if (entry.rect.height > 220) return false;
              if (window.innerHeight > 0 && entry.rect.top > window.innerHeight + 100) return false;
              if (entry.el.querySelector('a, img, svg, button, input, textarea')) return false;
              if (entry.el.closest('header, nav, footer')) return false;
              if (isInsideAiResponse(entry.el)) return false;
            }
            return true;
          });

      let overlayNodes = collectEntries(
        Array.from(
          document.querySelectorAll<HTMLElement>(
            'div.IwqbBf[role="button"][aria-label], div[role="button"][data-wi][aria-label]',
          ),
        ),
        false,
      );
      if (overlayNodes.length === 0) {
        // Live 2026 Lens pre-translate overlay tokens render as leaf <div role="button"> elements
        // over the image. When an <img>/<canvas> is mounted, strictly return only tokens overlapping
        // the media rect so off-image Search chrome (e.g. "更新位置信息") never exits polling early!
        const fallbackNodes = collectEntries(
          Array.from(document.querySelectorAll<HTMLElement>('div[role="button"]')),
          true,
        );
        const onMediaNodes = fallbackNodes.filter((n) => n.onMedia);
        overlayNodes = lensMediaRects.length > 0 ? onMediaNodes : fallbackNodes;
      }
      if (overlayNodes.length === 0) return '';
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
      return lines.filter(Boolean).join('\n').trim();
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return '';
    });
  return typeof raw === 'string' ? raw.trim() : '';
}

export async function isLensTranslateModeActive(
  session: ProviderOcrInput['session'],
): Promise<boolean> {
  const url = session.page.url();
  if (/[?&](?:stick=|lns_mode=tr\b)/i.test(url)) return true;
  const raw: unknown = await session.page
    .evaluate(() => {
      const controls = Array.from(
        document.querySelectorAll<HTMLElement>('button, [role="button"]'),
      );
      for (const el of controls) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
        if (
          label.length <= 80 &&
          !/对调|互换|交换|對調|互換|交換|Swap/i.test(label) &&
          /目标语言选择器|目標語言選擇器|Target language selector|显示原始图片|隐藏原始图片|顯示原始圖片|隱藏原始圖片|Show original|Hide original/i.test(
            label,
          )
        ) {
          return true;
        }
      }
      return false;
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return false;
    });
  return raw === true;
}

export async function readLensDomTextNodes(session: ProviderOcrInput['session']): Promise<string> {
  const raw: unknown = await session.page
    .evaluate(() => {
      const textNodes = Array.from(
        document.querySelectorAll('[data-text], .Y3v8ob, .QeO4O, [data-content-text]'),
      );
      const texts = textNodes.map((el) => (el.textContent ?? '').trim()).filter(Boolean);
      return texts.join('\n').trim();
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return '';
    });
  return typeof raw === 'string' ? raw.trim() : '';
}

async function captureOriginalCopyButtonText(
  session: ProviderOcrInput['session'],
): Promise<string> {
  const tagged: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbLensOrigCopiedText?: string;
        __wbLensOrigCaptureCopy?: boolean;
        __wbLensOrigWriteText?: (data: string) => Promise<void>;
        __wbLensOrigProtoWriteText?: (data: string) => Promise<void>;
        __wbLensOrigWrite?: (data: ClipboardItems) => Promise<void>;
        __wbLensOrigProtoWrite?: (data: ClipboardItems) => Promise<void>;
        __wbLensOrigDataTransferSetData?: (format: string, data: string) => void;
        __wbLensOrigExecCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
        __wbLensOrigCopyListener?: (event: ClipboardEvent) => void;
      };
      document.querySelectorAll('[data-wb-lens-orig-copy-btn]').forEach((node) => {
        node.removeAttribute('data-wb-lens-orig-copy-btn');
      });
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
          const buttons = cur.querySelectorAll<HTMLElement>('button, [role="button"]');
          if (buttons.length > 0 && buttons.length <= 12) {
            for (const btn of Array.from(buttons)) {
              if (btn === el) continue;
              const lbl = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`.trim();
              if (lbl.length <= 80 && aiFeedbackRe.test(lbl)) return true;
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

      const candidates: Array<{ el: HTMLElement; exact: number; area: number }> = [];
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
          /^(?:复制文字|复制全部文字|复制文本|复制全部文本|複製文字|複製全部文字|複製文本|複製全部文本|Copy text|Copy all text)$/i.test(
            aria,
          ) ||
          /^(?:复制文字|复制全部文字|复制文本|复制全部文本|複製文字|複製全部文字|複製文本|複製全部文本|Copy text|Copy all text)$/i.test(
            txt,
          );
        const partial =
          /复制文字|复制全部文字|复制文本|复制全部文本|複製文字|複製全部文字|複製文本|複製全部文本|Copy text|Copy all text/i.test(
            combined,
          );
        if (!exact && !partial) continue;
        candidates.push({ el, exact: exact ? 1 : 0, area: rect.width * rect.height });
      }
      candidates.sort((a, b) => (b.exact !== a.exact ? b.exact - a.exact : a.area - b.area));
      const picked = candidates[0];
      if (!picked) return { found: false };

      w.__wbLensOrigCopiedText = '';
      w.__wbLensOrigCaptureCopy = true;
      const navClipboard = window.navigator?.clipboard;
      if (navClipboard && typeof navClipboard.writeText === 'function') {
        if (!w.__wbLensOrigWriteText) {
          w.__wbLensOrigWriteText = navClipboard.writeText.bind(navClipboard);
        }
        navClipboard.writeText = async (data: string) => {
          w.__wbLensOrigCopiedText = String(data ?? '');
        };
      }
      if (
        typeof Clipboard !== 'undefined' &&
        Clipboard.prototype &&
        typeof Clipboard.prototype.writeText === 'function'
      ) {
        if (!w.__wbLensOrigProtoWriteText) {
          w.__wbLensOrigProtoWriteText = Clipboard.prototype.writeText;
        }
        Clipboard.prototype.writeText = async function (data: string) {
          w.__wbLensOrigCopiedText = String(data ?? '');
        };
      }
      const captureItems = (items: ClipboardItems): void => {
        for (const item of Array.from(items ?? [])) {
          if (item && typeof item.getType === 'function' && item.types?.includes('text/plain')) {
            void item
              .getType('text/plain')
              .then((blob) => blob.text())
              .then((txt) => {
                if (txt && txt.trim()) w.__wbLensOrigCopiedText = txt;
              })
              .catch(() => {});
          }
        }
      };
      if (navClipboard && typeof navClipboard.write === 'function') {
        if (!w.__wbLensOrigWrite) {
          w.__wbLensOrigWrite = navClipboard.write.bind(navClipboard);
        }
        navClipboard.write = async (items: ClipboardItems) => {
          captureItems(items);
        };
      }
      if (
        typeof Clipboard !== 'undefined' &&
        Clipboard.prototype &&
        typeof Clipboard.prototype.write === 'function'
      ) {
        if (!w.__wbLensOrigProtoWrite) {
          w.__wbLensOrigProtoWrite = Clipboard.prototype.write;
        }
        Clipboard.prototype.write = async function (items: ClipboardItems) {
          captureItems(items);
        };
      }
      if (
        typeof DataTransfer !== 'undefined' &&
        DataTransfer.prototype &&
        typeof DataTransfer.prototype.setData === 'function' &&
        !w.__wbLensOrigDataTransferSetData
      ) {
        w.__wbLensOrigDataTransferSetData = DataTransfer.prototype.setData;
        DataTransfer.prototype.setData = function (format: string, data: string): void {
          if (
            w.__wbLensOrigCaptureCopy &&
            String(format).toLowerCase().startsWith('text') &&
            typeof data === 'string' &&
            data.trim()
          ) {
            w.__wbLensOrigCopiedText = data;
          }
          if (w.__wbLensOrigDataTransferSetData) {
            w.__wbLensOrigDataTransferSetData.call(this, format, data);
          }
        };
      }
      if (typeof document.execCommand === 'function' && !w.__wbLensOrigExecCommand) {
        w.__wbLensOrigExecCommand = document.execCommand.bind(document);
        document.execCommand = (commandId: string, showUI?: boolean, value?: string): boolean => {
          if (String(commandId).toLowerCase() === 'copy') {
            const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
            const activeVal = active && typeof active.value === 'string' ? active.value : '';
            const selected = window.getSelection()?.toString() ?? '';
            const captured = selected.trim() ? selected : activeVal;
            if (captured.trim()) w.__wbLensOrigCopiedText = captured;
          }
          return w.__wbLensOrigExecCommand
            ? w.__wbLensOrigExecCommand(commandId, showUI, value)
            : false;
        };
      }
      if (!w.__wbLensOrigCopyListener) {
        w.__wbLensOrigCopyListener = (event: ClipboardEvent) => {
          const textData = event.clipboardData?.getData('text/plain') ?? '';
          const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
          const activeVal = active && typeof active.value === 'string' ? active.value : '';
          const captured =
            textData.trim() || (window.getSelection()?.toString() ?? '').trim() || activeVal.trim();
          if (captured) w.__wbLensOrigCopiedText = captured;
        };
        document.addEventListener('copy', w.__wbLensOrigCopyListener, true);
      }

      picked.el.setAttribute('data-wb-lens-orig-copy-btn', '1');
      return { found: true };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return { found: false };
    });

  if (!tagged || typeof tagged !== 'object' || (tagged as { found?: unknown }).found !== true) {
    return '';
  }

  await safeClickLensControl(session, '[data-wb-lens-orig-copy-btn="1"]', 2_000);
  await session.page.waitForTimeout(450);

  const copiedRaw: unknown = await session.page
    .evaluate(() => {
      const w = window as unknown as {
        __wbLensOrigCopiedText?: string;
        __wbLensOrigCaptureCopy?: boolean;
        __wbLensOrigWriteText?: (data: string) => Promise<void>;
        __wbLensOrigProtoWriteText?: (data: string) => Promise<void>;
        __wbLensOrigWrite?: (data: ClipboardItems) => Promise<void>;
        __wbLensOrigProtoWrite?: (data: ClipboardItems) => Promise<void>;
        __wbLensOrigDataTransferSetData?: (format: string, data: string) => void;
        __wbLensOrigExecCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
        __wbLensOrigCopyListener?: (event: ClipboardEvent) => void;
      };
      const text = typeof w.__wbLensOrigCopiedText === 'string' ? w.__wbLensOrigCopiedText : '';
      const navClipboard = window.navigator?.clipboard;
      try {
        if (w.__wbLensOrigWriteText && navClipboard) {
          navClipboard.writeText = w.__wbLensOrigWriteText;
        }
        if (
          w.__wbLensOrigProtoWriteText &&
          typeof Clipboard !== 'undefined' &&
          Clipboard.prototype
        ) {
          Clipboard.prototype.writeText = w.__wbLensOrigProtoWriteText;
        }
        if (w.__wbLensOrigWrite && navClipboard) {
          navClipboard.write = w.__wbLensOrigWrite;
        }
        if (w.__wbLensOrigProtoWrite && typeof Clipboard !== 'undefined' && Clipboard.prototype) {
          Clipboard.prototype.write = w.__wbLensOrigProtoWrite;
        }
        if (
          w.__wbLensOrigDataTransferSetData &&
          typeof DataTransfer !== 'undefined' &&
          DataTransfer.prototype
        ) {
          DataTransfer.prototype.setData = w.__wbLensOrigDataTransferSetData;
        }
        if (w.__wbLensOrigExecCommand) {
          document.execCommand = w.__wbLensOrigExecCommand;
        }
        if (w.__wbLensOrigCopyListener) {
          document.removeEventListener('copy', w.__wbLensOrigCopyListener, true);
        }
      } finally {
        delete w.__wbLensOrigCopiedText;
        delete w.__wbLensOrigCaptureCopy;
        delete w.__wbLensOrigWriteText;
        delete w.__wbLensOrigProtoWriteText;
        delete w.__wbLensOrigWrite;
        delete w.__wbLensOrigProtoWrite;
        delete w.__wbLensOrigDataTransferSetData;
        delete w.__wbLensOrigExecCommand;
        delete w.__wbLensOrigCopyListener;
      }
      return text.replace(/\r\n/g, '\n').trim();
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return '';
    });

  const trimmed = typeof copiedRaw === 'string' ? copiedRaw.trim() : '';
  if (!trimmed || isAiModeReplyText(trimmed)) return '';
  return trimmed;
}

async function findAndClickOriginalTextButton(
  session: ProviderOcrInput['session'],
): Promise<boolean> {
  const taggedTextBtn: unknown = await session.page
    .evaluate(() => {
      document.querySelectorAll('[data-wb-lens-text-btn]').forEach((node) => {
        node.removeAttribute('data-wb-lens-text-btn');
      });
      const candidates: Array<{ el: HTMLElement; tier: number; area: number }> = [];
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>('[role="tab"], button, [role="button"]'),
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
        const combined = `${aria} ${txt}`.trim();
        if (!combined || aria.length > 50 || txt.length > 50) continue;
        if (/翻译|翻譯|Translate/i.test(combined)) continue;
        let tier = 0;
        if (
          /^(?:选择文字|选择所有文字|选择文本|选择所有文本|選擇文字|選擇所有文字|選擇文本|選擇所有文本|Select text|Select all text)$/i.test(
            aria,
          ) ||
          /^(?:选择文字|选择所有文字|选择文本|选择所有文本|選擇文字|選擇所有文字|選擇文本|選擇所有文本|Select text|Select all text)$/i.test(
            txt,
          )
        ) {
          tier = 3;
        } else if (
          /选择文字|选择所有文字|选择文本|选择所有文本|提取文字|選擇文字|選擇所有文字|選擇文本|選擇所有文本|Select text|Select all text/i.test(
            combined,
          )
        ) {
          tier = 2;
        } else if (/^(?:文字|文本|Text)$/i.test(aria) || /^(?:文字|文本|Text)$/i.test(txt)) {
          tier = 1;
        }
        if (tier === 0) continue;
        candidates.push({ el, tier, area: rect.width * rect.height });
      }
      candidates.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : a.area - b.area));
      const picked = candidates[0];
      if (!picked) return { found: false };
      picked.el.setAttribute('data-wb-lens-text-btn', '1');
      return { found: true };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return { found: false };
    });

  const foundTextBtn = Boolean(
    taggedTextBtn &&
    typeof taggedTextBtn === 'object' &&
    (taggedTextBtn as { found?: unknown }).found === true,
  );
  if (!foundTextBtn) return false;

  const clickRes = await safeClickLensControl(session, '[data-wb-lens-text-btn="1"]', 2_000);
  return clickRes.ok;
}

async function clickSelectAllTextButtonIfPresent(
  session: ProviderOcrInput['session'],
): Promise<boolean> {
  const selAllRaw: unknown = await session.page
    .evaluate(() => {
      const controls = Array.from(
        document.querySelectorAll<HTMLElement>('button, [role="button"]'),
      );
      const btn = controls.find((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || el.hasAttribute('disabled')) return false;
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
        return (
          label.length <= 40 &&
          /^(?:选择所有文字|全选文字|选择所有文本|全选文本|選擇所有文字|全選文字|選擇所有文本|全選文本|Select all text|Select all)$/i.test(
            label,
          )
        );
      });
      if (!btn) return { clicked: false };
      btn.click();
      return { clicked: true };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return { clicked: false };
    });
  return Boolean(
    selAllRaw &&
    typeof selAllRaw === 'object' &&
    (selAllRaw as { clicked?: unknown }).clicked === true,
  );
}

async function inspectPreTranslateOverlayDiag(
  session: ProviderOcrInput['session'],
): Promise<LensOverlayDomDiag | undefined> {
  const raw: unknown = await session.page
    .evaluate(() => {
      const all = Array.from(document.querySelectorAll<HTMLElement>('div[role="button"]'));
      const visibleLeaf = all.filter((el) => {
        const r = el.getBoundingClientRect();
        const st = window.getComputedStyle(el);
        return (
          r.width >= 3 &&
          r.height >= 3 &&
          r.height <= 220 &&
          st.display !== 'none' &&
          st.visibility !== 'hidden' &&
          st.opacity !== '0' &&
          !el.querySelector('a, img, svg, button, input, textarea') &&
          !el.closest('header, nav, footer')
        );
      });
      const sampleRawLabels = visibleLeaf
        .map((el) =>
          (
            el.getAttribute('aria-label') ||
            el.innerText ||
            el.textContent ||
            el.getAttribute('title') ||
            ''
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40),
        )
        .filter(Boolean)
        .slice(0, 5);
      return {
        divBtnTotal: all.length,
        divBtnAfterFilter: visibleLeaf.length,
        sampleRawLabels,
      };
    })
    .catch((err) => {
      rethrowIfDebuggerDetached(err);
      return undefined;
    });
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as {
    divBtnTotal?: unknown;
    divBtnAfterFilter?: unknown;
    sampleRawLabels?: unknown;
  };
  if (typeof obj.divBtnTotal !== 'number' || typeof obj.divBtnAfterFilter !== 'number') {
    return undefined;
  }
  return {
    divBtnTotal: obj.divBtnTotal,
    divBtnAfterFilter: obj.divBtnAfterFilter,
    sampleRawLabels: Array.isArray(obj.sampleRawLabels)
      ? obj.sampleRawLabels.filter((x): x is string => typeof x === 'string')
      : [],
  };
}

export async function extractLensOriginalTextBeforeTranslate(
  session: ProviderOcrInput['session'],
): Promise<{ text: string; method: string; diag?: LensOverlayDomDiag }> {
  if (await isLensTranslateModeActive(session)) {
    return { text: '', method: 'already-translate-mode' };
  }

  let clickedTextBtn = false;
  let clickedSelectAll = false;
  let postClickPolls = 0;

  // Live 2026 Google Lens mounts Burmese <div role="button"> overlay tokens (and/or "选择文字")
  // ~3-5s after upload (often after "翻译图片" already appears at ~1.2s).
  // ALWAYS check DOM text & overlay tokens FIRST on every poll before ever clicking any copy button!
  const basePolls = 12;
  const hardPollCap = basePolls + 3;
  for (
    let poll = 0;
    poll < hardPollCap && (poll < basePolls || (clickedTextBtn && postClickPolls < 3));
    poll += 1
  ) {
    if (poll > 0) {
      await session.page.waitForTimeout(400);
    }
    session.guard();
    if (await isLensTranslateModeActive(session)) {
      return { text: '', method: 'entered-translate-mode' };
    }

    // 1. Prefer zero-click DOM text nodes & Lens image overlay tokens FIRST on every poll
    // so AI Mode copy controls on the right pane can never hijack original OCR extraction.
    const domText = await readLensDomTextNodes(session);
    if (domText) {
      return { text: domText, method: clickedTextBtn ? 'text-btn-dom' : 'dom-settle' };
    }

    const overlay = await readLensOverlayTokens(session);
    if (overlay && (!clickedTextBtn || postClickPolls >= 1)) {
      return { text: overlay, method: clickedTextBtn ? 'text-btn-overlay' : 'overlay-settle' };
    }

    // 2. Only when no DOM/overlay text is present yet, click "选择文字"/"选择文本" if rendered
    if (!clickedTextBtn) {
      const clickedNow = await findAndClickOriginalTextButton(session);
      if (clickedNow) {
        clickedTextBtn = true;
        postClickPolls = 0;
        await session.page.waitForTimeout(350);
        session.guard();
        if (await isLensTranslateModeActive(session)) {
          return { text: '', method: 'entered-translate-mode' };
        }
      }
    } else {
      postClickPolls += 1;
    }

    if (clickedTextBtn && !clickedSelectAll) {
      if (await clickSelectAllTextButtonIfPresent(session)) {
        clickedSelectAll = true;
        await session.page.waitForTimeout(300);
        session.guard();
        if (await isLensTranslateModeActive(session)) {
          return { text: '', method: 'entered-translate-mode' };
        }
      }
    }

    // 3. Only attempt clicking Lens OCR copy button AFTER "选择文字"/"选择文本" was explicitly clicked
    // (never blindly click standalone "复制文字" which on 2026 Lens belongs to right-pane AI Mode!).
    if (clickedTextBtn) {
      const copied = await captureOriginalCopyButtonText(session);
      if (copied) {
        return { text: copied, method: 'text-btn-copy' };
      }
    }

    if (clickedTextBtn && postClickPolls >= 4) {
      break;
    }
  }

  const diag = await inspectPreTranslateOverlayDiag(session);
  return { text: '', method: 'none', ...(diag ? { diag } : {}) };
}
