type JsonRecord = Record<string, unknown>;
type WorkerCallFn = (method: string, params?: unknown) => Promise<unknown>;

interface QfRingEntry {
  seq: number;
  reqStartTs: number;
  ts: number;
  vsrid: string;
  url: string;
  source: string;
  body: string;
}

interface LensStoreLike {
  googleLensInstance?: Record<string, unknown>;
}

interface WindowWithLens extends Window {
  __WB_WORKERS__?: Record<string, { version: string; call: WorkerCallFn } | undefined>;
  __wbLensQfRingInstalled?: boolean;
  __wbLensDocId?: string;
  __wbLensQfSeq?: number;
  __wbLensQfRing?: QfRingEntry[];
  __wbLensPreloadFetched?: Record<string, boolean>;
  __wbLensFetchWrapped?: boolean;
  __wbLensXhrWrapped?: boolean;
  __wbLensPushQf?: (url: string, body: string, source: string, reqStartTs?: number) => void;
  lensStore?: LensStoreLike;
  XMLHttpRequest?: typeof XMLHttpRequest;
}

type XhrWithLens = XMLHttpRequest & {
  __wbLensUrl?: string;
  __wbLensListening?: boolean;
  __wbLensReqStartTs?: number;
};

export interface LensGateIssue {
  readonly status: 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';
  readonly reason: string;
}

const WORKER_KEY = 'chrome-ocr-translate--lens';
const WORKER_VERSION = '1.0.0';
const MAX_RING_SIZE = 24;

const IGNORED_OVERLAY_LABELS =
  /^(目标语言|源语言|对调源语言和目标语言|复制文字|复制全部文字|复制文本|复制全部文本|选择文字|选择所有文字|全选文字|选择文本|选择所有文本|全选文本|在 Google 翻译中打开|下载|关闭|反馈|发送反馈|清除|按语音搜索|按图搜索|显示原始图片|隐藏原始图片|修改视觉搜索内容|编辑图片搜索|收起智能镜头图片|展开智能镜头图片|添加到搜索内容|针对此回答|答得好|答得不好|AI\s*模式|AI\s*概览|AI\s*摘要|思考中|搜索中|再仔细想想|设置|朗读|分享|全部|视觉匹配|完全匹配|产品|关于此图片|购物|视频|图片|新闻|更多|工具|搜索|登录|帮助|隐私权|条款|菜单|返回|前进|展开|收起|显示全部|展开更多|查看全部|更多结果|筛选条件|无障碍|安全搜索|图片尺寸|跳过主要内容|查找图片来源|更新位置信息|使用精确位置信息|使用确切位置信息|了解详情|深色主题|浅色主题|\d+\s*个网站|目標語言|對調源語言和目標語言|複製文字|複製全部文字|複製文本|複製全部文本|選擇文字|選擇所有文字|全選文字|選擇文本|選擇所有文本|全選文本|在 Google 翻譯中開啟|下載|關閉|意見回饋|傳送意見|提供意見|按語音搜尋|語音搜尋|以圖搜尋|按圖搜尋|顯示原始圖片|隱藏原始圖片|修改視覺搜尋內容|編輯影像搜尋|收合智慧鏡頭圖片|展開智慧鏡頭圖片|新增至搜尋內容|針對此回答|AI\s*概覽|AI\s*摘要|思考中|搜尋中|再仔細想想|設定|相似的影像內容|完全相符的結果|產品|關於此圖片|購物|影片|圖片|新聞|工具|搜尋|登入|說明|隱私權|條款|選單|展開|收起|顯示全部|展開更多|查看更多|更多結果|篩選條件|無障礙|無障礙說明|安全搜尋|圖片尺寸|跳至主內容|跳至主要內容|尋找圖片來源|查找圖片來源|更新位置資訊|使用精確位置資訊|瞭解詳情|深色主題|淺色主題|僅搜尋字詞|\d+\s*個網站|\d+\s*sites?|div|Target language|Source language|Swap source|Copy text|Copy all text|Select text|Select all text|Open in Google Translate|Download|Close|Feedback|Send feedback|Clear|Search by voice|Search by image|Collapse Lensed image|Expand Lensed image|Add to your search|Show original|Hide original|Listen|Share|Good response|Bad response|More options for this response|AI Overview|AI Mode|Visual matches|Exact matches|Products|About this image|All|Shopping|Videos|Images|News|More|Tools|Search|Sign in|Help|Privacy|Terms|Menu|Back|Forward|Expand|Collapse|Show more|See more|View all|Filters|Accessibility|SafeSearch|Skip to main content|Find image source|Update location|Use precise location|Learn more|Dark theme|Light theme|翻译图片|翻譯圖片|翻譯|Translate image|Translate)$/i;

const AI_FEEDBACK_RE =
  /答得好|答得不好|针对此回答|針對此回答|Good response|Bad response|Thumbs up|Thumbs down|More options for this response|AI 模式已回复|AI 模式已回覆|AI 模式对话|AI 模式對話|AI 概览|AI 概覽|AI 摘要|AI Overview/i;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function strVal(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function numVal(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractVsrid(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl, 'https://www.google.com');
    return (parsed.searchParams.get('vsrid') ?? '').trim();
  } catch {
    const match = String(rawUrl).match(/[?&]vsrid=([^&#]+)/i);
    if (!match || !match[1]) return '';
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
}

function isGoogleLensUploadPageUrl(rawUrl: string): boolean {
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

function installQfRing(): void {
  const w = window as WindowWithLens;
  if (w.__wbLensQfRingInstalled) return;
  w.__wbLensQfRingInstalled = true;
  w.__wbLensDocId = `${Math.random().toString(36).slice(2)}_${Date.now()}`;
  w.__wbLensQfSeq = typeof w.__wbLensQfSeq === 'number' ? w.__wbLensQfSeq : 0;
  w.__wbLensQfRing = Array.isArray(w.__wbLensQfRing) ? w.__wbLensQfRing : [];
  w.__wbLensPreloadFetched = w.__wbLensPreloadFetched || {};

  const pushEntry = (url: string, body: string, source: string, reqStartTs?: number): void => {
    if (!url || typeof body !== 'string' || !body.trim()) return;
    const sUrl = String(url);
    if (!sUrl.includes('qfmetadata')) return;
    if (!sUrl.includes('vsrid=') && source !== 'preload' && source !== 'resource') return;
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
    if (ring.length > MAX_RING_SIZE) {
      ring.splice(0, ring.length - MAX_RING_SIZE);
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
    const proto = w.XMLHttpRequest.prototype as XhrWithLens;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function (
      this: XhrWithLens,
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
      this: XhrWithLens,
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
}

function readMainBodyTextWithoutFooter(): string {
  const body = document.body;
  if (!body) return '';
  const mainEl = document.querySelector<HTMLElement>('main, #main, #rcnt');
  if (mainEl) {
    return (mainEl.innerText || mainEl.textContent || '').slice(0, 4000);
  }
  const clone = body.cloneNode(true) as HTMLElement | null;
  if (clone) {
    clone.querySelectorAll('footer, [role="contentinfo"]').forEach((el) => el.remove());
    return (clone.innerText || clone.textContent || '').slice(0, 4000);
  }
  return (body.innerText ?? '').slice(0, 4000);
}

function inspectStrictLensGate(): LensGateIssue | null {
  const href = window.location.href;
  const lowerUrl = href.toLowerCase();
  const title = (document.title ?? '').trim();

  if (lowerUrl.includes('/sorry/index') || /\/sorry\//i.test(lowerUrl)) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: 'Google Lens 触发 /sorry/index 人机验证门禁，请人工确认后重试',
    };
  }

  const hasCaptchaDom = Boolean(
    document.querySelector(
      'iframe[src*="recaptcha"], .g-recaptcha, #captcha-form, form[action*="/sorry/"], [data-sitekey]',
    ),
  );
  if (hasCaptchaDom) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: 'Google Lens 页面出现验证码组件，已立即中止且禁止绕过，请人工确认后重试',
    };
  }

  if (
    lowerUrl.includes('accounts.google.com') ||
    /^(?:Sign in|登录|登入)(?:\s*[-–—|]|$)/i.test(title) ||
    (title.includes('Google Accounts') && !lowerUrl.includes('google.com/search'))
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: 'Google Lens 页面需要登录 Google 账号，请完成后重试',
    };
  }

  const visibleText = `${title}\n${readMainBodyTextWithoutFooter()}`;
  if (/unusual\s+traffic|异常流量/i.test(visibleText)) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: 'Google Lens 提示异常流量校验，请人工确认后重试',
    };
  }
  if (/verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|人机(?:身份)?验证/i.test(visibleText)) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: 'Google Lens 要求人机身份验证，请人工确认后重试',
    };
  }

  return null;
}

function findEnabledFileInput(): { selector: string; input: HTMLInputElement } | null {
  const selectors = ['input[name="encoded_image"]', '[jsname="mvaK7d"] input[type="file"]'];
  for (const sel of selectors) {
    const node = document.querySelector<HTMLInputElement>(sel);
    if (node && !node.disabled && node.isConnected) {
      return { selector: sel, input: node };
    }
  }
  if (window.location.hostname.toLowerCase() === 'lens.google.com') {
    const node = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (node && !node.disabled && node.isConnected) {
      return { selector: 'input[type="file"]', input: node };
    }
  }
  return null;
}

function isElementClickable(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  const st = window.getComputedStyle(el);
  return st.display !== 'none' && st.visibility !== 'hidden';
}

function clickElementSynthetically(el: HTMLElement): void {
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    // ignore
  }
  try {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
  } catch {
    // ignore synthetic MouseEvent restrictions
  }
  el.click();
}

function clickFirstVisibleControl(selectors: readonly string[]): boolean {
  for (const sel of selectors) {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(sel));
    for (const el of nodes) {
      if (!isElementClickable(el)) continue;
      clickElementSynthetically(el);
      return true;
    }
  }
  return false;
}

function clickSearchByImageTrigger(): boolean {
  return clickFirstVisibleControl([
    'div[role="button"][aria-label="Search by image"]',
    'div[role="button"][data-is-images-mode]',
    '[aria-label*="Search by image"]',
    '[aria-label*="按图搜索"]',
    '[aria-label*="以圖搜尋"]',
    '[aria-label*="按圖搜尋"]',
  ]);
}

function clickCollapseLensedButton(): boolean {
  return clickFirstVisibleControl([
    'button[aria-label="Collapse Lensed image"]',
    '[aria-label*="Collapse Lensed"]',
    '[aria-label*="收起智能镜头"]',
    '[aria-label*="收合智慧鏡頭"]',
    'button[aria-label="Close"]',
    'button[aria-label="关闭"]',
    'button[aria-label="關閉"]',
  ]);
}

function hasCollapsibleResultButton(): boolean {
  const selectors = [
    'button[aria-label="Collapse Lensed image"]',
    '[aria-label*="Collapse Lensed"]',
    '[aria-label*="收起智能镜头"]',
    '[aria-label*="收合智慧鏡頭"]',
  ];
  return selectors.some((sel) => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(sel));
    return nodes.some(isElementClickable);
  });
}

async function waitForFileInput(timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = findEnabledFileInput();
    if (found) return found.selector;
    await sleep(100);
  }
  return findEnabledFileInput()?.selector ?? null;
}

function decodeBase64ToBytes(base64Input: string): Uint8Array {
  const clean = base64Input.replace(/^data:[^;]+;base64,/i, '').trim();
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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

function parseQfmetadataPayload(rawBody: string): { hasTextTree: boolean; text: string } | null {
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

function parseQfmetadataFromHtmlDom(): { hasTextTree: boolean; text: string } | null {
  const modelNodes = Array.from(document.querySelectorAll<HTMLElement>('[data-model-data]'));
  const rootAttr = document.documentElement?.getAttribute('data-model-data');
  const rawModels: string[] = [];
  if (rootAttr) rawModels.push(rootAttr);
  for (const node of modelNodes) {
    const val = node.getAttribute('data-model-data');
    if (val) rawModels.push(val);
  }
  for (const raw of rawModels) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const extracted = extractTextLinesFromQfTree(parsed);
      if (extracted.hasTextTree && extracted.text) return extracted;
    } catch {
      const decoded = raw.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      try {
        const parsed = JSON.parse(decoded) as unknown;
        const extracted = extractTextLinesFromQfTree(parsed);
        if (extracted.hasTextTree && extracted.text) return extracted;
      } catch {
        // ignore malformed inline attribute
      }
    }
  }

  const scripts = Array.from(document.querySelectorAll('script'));
  for (const scriptEl of scripts) {
    const txt = scriptEl.textContent ?? '';
    if (!txt.includes('AF_initDataCallback')) continue;
    const initMatches = txt.match(
      /AF_initDataCallback\s*\(\s*\{[\s\S]*?data:\s*(\[[\s\S]*?\])\s*\}\s*\)/g,
    );
    if (!initMatches) continue;
    for (const block of initMatches) {
      const dataMatch = block.match(/data:\s*(\[[\s\S]*?\])\s*\}/);
      if (!dataMatch || !dataMatch[1]) continue;
      try {
        const parsed = JSON.parse(dataMatch[1]) as unknown;
        const extracted = extractTextLinesFromQfTree(parsed);
        if (extracted.hasTextTree && extracted.text) return extracted;
      } catch {
        // ignore unrelated AF_initDataCallback
      }
    }
  }

  return null;
}

function readLensDomTextNodes(): string {
  const textNodes = Array.from(
    document.querySelectorAll('[data-text], .Y3v8ob, .QeO4O, [data-content-text]'),
  );
  return textNodes
    .map((el) => (el.textContent ?? '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function isInsideAiResponse(el: HTMLElement): boolean {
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
        if (lbl.length <= 80 && AI_FEEDBACK_RE.test(lbl)) return true;
      }
    }
  }
  return false;
}

function readLensOverlayTokens(): string {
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
          IGNORED_OVERLAY_LABELS.test(entry.label)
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
    const fallbackNodes = collectEntries(
      Array.from(document.querySelectorAll<HTMLElement>('div[role="button"]')),
      true,
    );
    const onMediaNodes = fallbackNodes.filter((n) => n.onMedia);
    overlayNodes = lensMediaRects.length > 0 ? onMediaNodes : fallbackNodes;
  }
  if (overlayNodes.length === 0) return '';

  const sorted = [...overlayNodes].sort((a, b) =>
    Math.abs(a.rect.top - b.rect.top) > 12 ? a.rect.top - b.rect.top : a.rect.left - b.rect.left,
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
      line += cjkBoundary && !bothAsciiWord ? part : ` ${part}`;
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
}

function probeUiCompletionFlags(url: string): {
  hasNoTextBanner: boolean;
  hasImageErrorBanner: boolean;
  hasLensResultsUi: boolean;
  hasCopyTextBtn: boolean;
} {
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
  const labels: string[] = [];
  for (const el of controls) {
    const label = (el.getAttribute('aria-label') || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!label) continue;
    labels.push(label);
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
    labels.some((b) =>
      /^(?:全部|All|视觉匹配|Visual matches|关于此图片|About this image|完全匹配|Exact matches|搜索|Search|翻译图片|翻譯圖片|Translate image)$/i.test(
        b,
      ),
    );
  return {
    hasNoTextBanner,
    hasImageErrorBanner,
    hasLensResultsUi,
    hasCopyTextBtn,
  };
}

function handleCheckGate() {
  installQfRing();
  const url = window.location.href;
  const title = (document.title ?? '').trim();
  const readyState = document.readyState;
  const gate = inspectStrictLensGate();
  const fileInput = findEnabledFileInput();
  const uiFlags = probeUiCompletionFlags(url);
  if (gate) {
    return {
      ok: false,
      url,
      title,
      readyState,
      uploadEntryReady: false,
      resultsUiReady: false,
      hasCollapsibleResult: false,
      gate,
    };
  }
  return {
    ok: true,
    url,
    title,
    readyState,
    uploadEntryReady: Boolean(fileInput) || clickTriggerAvailable(),
    resultsUiReady: uiFlags.hasLensResultsUi,
    hasCollapsibleResult: hasCollapsibleResultButton(),
  };
}

function clickTriggerAvailable(): boolean {
  const selectors = [
    'div[role="button"][aria-label="Search by image"]',
    'div[role="button"][data-is-images-mode]',
    '[aria-label*="Search by image"]',
    '[aria-label*="按图搜索"]',
    '[aria-label*="以圖搜尋"]',
    '[aria-label*="按圖搜尋"]',
  ];
  return selectors.some((sel) => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(sel));
    return nodes.some(isElementClickable);
  });
}

async function handlePrepareUploadEntry() {
  installQfRing();
  const gate = inspectStrictLensGate();
  if (gate) {
    return { ready: false, selector: null, collapsed: false, gate };
  }

  const immediate = findEnabledFileInput();
  if (immediate) {
    return { ready: true, selector: immediate.selector, collapsed: false };
  }

  if (clickSearchByImageTrigger()) {
    const mounted = await waitForFileInput(1_500);
    if (mounted) {
      return { ready: true, selector: mounted, collapsed: false };
    }
  }

  let collapsed = false;
  if (clickCollapseLensedButton()) {
    collapsed = true;
    await sleep(250);
    let triggered = clickSearchByImageTrigger();
    if (!triggered) {
      await sleep(250);
      triggered = clickSearchByImageTrigger();
    }
    if (triggered) {
      const mounted = await waitForFileInput(2_200);
      if (mounted) {
        return { ready: true, selector: mounted, collapsed };
      }
    }
  }

  const finalSelector = await waitForFileInput(600);
  return {
    ready: Boolean(finalSelector),
    selector: finalSelector,
    collapsed,
  };
}

async function handleUploadImageBytes(params: JsonRecord) {
  installQfRing();
  const gate = inspectStrictLensGate();
  if (gate) {
    return { ok: false, gate };
  }

  const w = window as WindowWithLens;
  const prevUrl = window.location.href;
  const prevVsrid = extractVsrid(prevUrl);
  const prevDocId = typeof w.__wbLensDocId === 'string' ? w.__wbLensDocId : '';
  const prevSeq = typeof w.__wbLensQfSeq === 'number' ? w.__wbLensQfSeq : 0;
  const startTs = Date.now();

  const imageBase64 = strVal(params['imageBase64']).trim();
  const mimeType = strVal(params['mimeType'], 'image/jpeg').trim() || 'image/jpeg';
  const fileName = strVal(params['fileName'], 'image.jpg').trim() || 'image.jpg';
  if (!imageBase64) {
    return {
      ok: false,
      error: 'INVALID_PARAMS: uploadImageBytes 缺少 imageBase64',
      prevUrl,
      prevVsrid,
      prevDocId,
      prevSeq,
      startTs,
    };
  }

  const found = findEnabledFileInput();
  if (!found) {
    return {
      ok: false,
      error: 'LENS_FILE_INPUT_NOT_READY',
      prevUrl,
      prevVsrid,
      prevDocId,
      prevSeq,
      startTs,
    };
  }

  const bytes = decodeBase64ToBytes(imageBase64);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy], fileName, { type: mimeType });
  const dt = new DataTransfer();
  dt.items.add(file);
  found.input.files = dt.files;
  found.input.dispatchEvent(new Event('input', { bubbles: true }));
  found.input.dispatchEvent(new Event('change', { bubbles: true }));

  return {
    ok: true,
    selector: found.selector,
    hasGoogleLensInstance: Boolean(w.lensStore?.googleLensInstance),
    prevUrl,
    prevVsrid,
    prevDocId,
    prevSeq,
    startTs,
  };
}

async function fetchQfmetadataDirect(
  href: string,
  source: 'preload' | 'resource',
): Promise<{ hasTextTree: boolean; text: string } | null> {
  if (typeof window.fetch !== 'function') return null;
  const w = window as WindowWithLens;
  const reqStartTs = Date.now();
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), 1_500);
  try {
    const resp = await window.fetch(href, {
      credentials: 'include',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!resp.ok) return null;
    const txt = await resp.text();
    if (txt) {
      w.__wbLensPushQf?.(href, txt, source, reqStartTs);
      return parseQfmetadataPayload(txt);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function collectL2QfUrls(
  currentVsrid: string,
): Array<{ href: string; source: 'preload' | 'resource' }> {
  const out: Array<{ href: string; source: 'preload' | 'resource' }> = [];
  const seen = new Set<string>();
  const add = (href: string, source: 'preload' | 'resource') => {
    if (!href || seen.has(href)) return;
    const candVsrid = extractVsrid(href);
    if (currentVsrid && candVsrid && candVsrid !== currentVsrid) return;
    seen.add(href);
    out.push({ href, source });
  };

  for (const el of Array.from(
    document.querySelectorAll<HTMLLinkElement>('link[rel="preload"][href*="qfmetadata"]'),
  )) {
    if (el.href) add(el.href, 'preload');
  }

  if (typeof performance?.getEntriesByType === 'function') {
    const entries = performance.getEntriesByType('resource');
    for (const entry of entries) {
      const name = typeof entry?.name === 'string' ? entry.name : '';
      if (name.includes('qfmetadata')) {
        add(name, 'resource');
      }
    }
  }
  return out;
}

async function handleReadLensResult(params: JsonRecord) {
  installQfRing();
  const currentUrl = window.location.href;
  const currentVsrid = extractVsrid(currentUrl);
  const onUploadEntryPage = isGoogleLensUploadPageUrl(currentUrl);

  const gate = inspectStrictLensGate();
  if (gate) {
    return {
      gate,
      currentUrl,
      currentVsrid,
      onUploadEntryPage,
      ocrText: '',
      source: 'none',
      qfConfirmedEmpty: false,
      hasNoTextBanner: false,
      hasImageErrorBanner: false,
      hasLensResultsUi: false,
      hasCopyTextBtn: false,
    };
  }

  const prevVsrid = strVal(params['prevVsrid']).trim();
  const prevDocId = strVal(params['prevDocId']).trim();
  const prevSeq = numVal(params['prevSeq'], 0);
  const startTs = numVal(params['startTs'], 0);
  const waitingForNewVsrid = Boolean(prevVsrid && currentVsrid && currentVsrid === prevVsrid);

  const w = window as WindowWithLens;
  const curDocId = typeof w.__wbLensDocId === 'string' ? w.__wbLensDocId : '';
  const sameDoc = Boolean(prevDocId && curDocId && prevDocId === curDocId);
  const ring = Array.isArray(w.__wbLensQfRing) ? w.__wbLensQfRing : [];

  let ocrText = '';
  let source = 'none';
  let qfConfirmedEmpty = false;

  // L1: ring buffer (fetch / xhr / previously fetched preload/resource)
  for (let i = ring.length - 1; i >= 0; i -= 1) {
    const entry = ring[i];
    if (!entry) continue;
    const entryStartTs = typeof entry.reqStartTs === 'number' ? entry.reqStartTs : entry.ts;
    if (startTs > 0 && entryStartTs < startTs) continue;
    if (sameDoc && entry.seq <= prevSeq) continue;
    if (prevVsrid && entry.vsrid && entry.vsrid === prevVsrid) continue;
    if (currentVsrid && (!prevVsrid || currentVsrid !== prevVsrid)) {
      if (entry.vsrid && entry.vsrid !== currentVsrid) continue;
    } else if (
      !prevVsrid &&
      !currentVsrid &&
      entry.source !== 'preload' &&
      entry.source !== 'resource'
    ) {
      continue;
    }
    const trimmed = typeof entry.body === 'string' ? entry.body.trim() : '';
    if (!trimmed || (!trimmed.startsWith(")]}'") && !trimmed.startsWith('['))) continue;

    const parsed = parseQfmetadataPayload(entry.body);
    if (parsed !== null) {
      source = entry.source;
      if (parsed.hasTextTree && parsed.text) {
        ocrText = parsed.text;
      } else {
        qfConfirmedEmpty = true;
      }
      break;
    }
  }

  // L2: preload link / PerformanceResourceTiming qfmetadata fetch + inline HTML data-model-data / AF_initDataCallback
  if (!ocrText && !qfConfirmedEmpty && currentVsrid && !waitingForNewVsrid) {
    const l2Urls = collectL2QfUrls(currentVsrid);
    const fetchedMap = w.__wbLensPreloadFetched ?? {};
    w.__wbLensPreloadFetched = fetchedMap;
    for (const item of l2Urls) {
      if (fetchedMap[item.href]) continue;
      fetchedMap[item.href] = true;
      const parsed = await fetchQfmetadataDirect(item.href, item.source);
      if (parsed !== null) {
        source = item.source;
        if (parsed.hasTextTree && parsed.text) {
          ocrText = parsed.text;
        } else {
          qfConfirmedEmpty = true;
        }
        break;
      }
    }

    if (!ocrText && !qfConfirmedEmpty) {
      const htmlParsed = parseQfmetadataFromHtmlDom();
      if (htmlParsed && htmlParsed.hasTextTree && htmlParsed.text) {
        ocrText = htmlParsed.text;
        source = 'html';
      }
    }
  }

  // L3: pure DOM text nodes & leaf overlay tokens (NEVER click Translate image)
  if (!ocrText && !qfConfirmedEmpty && !onUploadEntryPage && !waitingForNewVsrid) {
    const domText = readLensDomTextNodes();
    if (domText) {
      ocrText = domText;
      source = 'dom';
    } else {
      const overlayText = readLensOverlayTokens();
      if (overlayText) {
        ocrText = overlayText;
        source = 'overlay';
      }
    }
  }

  const uiFlags = waitingForNewVsrid
    ? {
        hasNoTextBanner: false,
        hasImageErrorBanner: false,
        hasLensResultsUi: false,
        hasCopyTextBtn: false,
      }
    : probeUiCompletionFlags(currentUrl);
  return {
    currentUrl,
    currentVsrid,
    onUploadEntryPage,
    ocrText,
    source,
    qfConfirmedEmpty,
    ...uiFlags,
  };
}

async function call(method: string, rawParams?: unknown): Promise<unknown> {
  const params = asRecord(rawParams);
  switch (method) {
    case 'ping':
      installQfRing();
      return {
        ok: true,
        url: window.location.href,
        title: document.title,
        readyState: document.readyState,
      };
    case 'checkGate':
      return handleCheckGate();
    case 'prepareUploadEntry':
      return handlePrepareUploadEntry();
    case 'uploadImageBytes':
      return handleUploadImageBytes(params);
    case 'readLensResult':
      return handleReadLensResult(params);
    default:
      throw new Error(`UNKNOWN_METHOD: 未知 Google Lens worker 方法: ${method}`);
  }
}

installQfRing();
const win = window as WindowWithLens;
win.__WB_WORKERS__ = win.__WB_WORKERS__ || {};
win.__WB_WORKERS__[WORKER_KEY] = { version: WORKER_VERSION, call };
