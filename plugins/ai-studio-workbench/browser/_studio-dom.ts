export interface WindowWithWorkers extends Window {
  __WB_WORKERS__?: Record<
    string,
    { version: string; call: (method: string, params?: unknown) => Promise<unknown> } | undefined
  >;
  WIZ_global_data?: Record<string, unknown>;
}

export class StudioWorkerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}:${message}`);
    this.name = 'StudioWorkerError';
    this.code = code;
  }
}

export const PROMPT_TEXTAREA_SEL = "textarea[aria-label='Enter a prompt']";
const MODEL_DIALOG_SEL =
  ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel";
const MODEL_CARD_NAME_SEL =
  "button.model-selector-card [data-test-id='model-name'], button.model-selector-card .model-subtitle";

export const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const isCompatibleModel = (id: string): boolean =>
  /^gemini-/i.test(id) &&
  !/(?:^|-)(?:image|live|audio|tts|omni|decision|embedding|embed|veo|imagen|robotics|learnlm|aqa|transcribe|nano-banana)(?:-|$)/i.test(
    id,
  );

const STUDIO_LOGIN_LINK_SEL = [
  'a[href*="accounts.google.com/ServiceLogin" i]',
  'a[href*="accounts.google.com/v3/signin" i]',
  'a[href*="accounts.google.com/InteractiveLogin" i]',
  'a.gb_Ua',
].join(', ');
const STUDIO_SIGNIN_BTN_RE =
  /^(?:sign\s*in|log\s*in|登录|立即登录|sign\s*in\s*to\s*google\s*ai\s*studio)$/i;
const STUDIO_ACCOUNT_AVATAR_SEL =
  'a[aria-label*="Google Account" i], a[aria-label*="Google 账号"], img[src*="lh3.googleusercontent.com/a/"]';

function isVisibleEl(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

function isStudioWelcomeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname.toLowerCase() === 'aistudio.google.com' &&
      /(?:^|\/)welcome(?:\/|$)/i.test(parsed.pathname)
    );
  } catch {
    return /aistudio\.google\.com\/(?:u\/\d+\/)?welcome(?:[/?#]|$)/i.test(rawUrl);
  }
}

export function hasSignedInStudioAccount(): boolean {
  if (readGoogleEmail()) return true;
  return Array.from(document.querySelectorAll(STUDIO_ACCOUNT_AVATAR_SEL)).some((el) =>
    isVisibleEl(el),
  );
}

export function hasVisibleStudioLoginControl(): boolean {
  for (const link of Array.from(document.querySelectorAll(STUDIO_LOGIN_LINK_SEL))) {
    if (isVisibleEl(link)) return true;
  }
  for (const ctrl of Array.from(document.querySelectorAll('a, button, [role="button"]'))) {
    if (!isVisibleEl(ctrl)) continue;
    const text = norm(ctrl.textContent);
    const aria = norm(ctrl.getAttribute('aria-label'));
    if (STUDIO_SIGNIN_BTN_RE.test(text) || STUDIO_SIGNIN_BTN_RE.test(aria)) {
      return true;
    }
  }
  return false;
}

export function assertNotGated(): void {
  const lowerUrl = window.location.href.toLowerCase();
  const bodyText = `${document.title || ''}\n${(document.body?.innerText || '').slice(0, 4000)}`;
  const lowerBody = bodyText.toLowerCase();

  const hasCaptchaWidget = Boolean(
    document.querySelector(
      'iframe[src*="recaptcha" i], iframe[title*="recaptcha" i], .g-recaptcha, #captcha-form',
    ),
  );
  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerUrl.includes('/checkpoint') ||
    lowerUrl.includes('/challenge/') ||
    hasCaptchaWidget ||
    lowerBody.includes('unusual traffic') ||
    lowerBody.includes('verify you are human') ||
    bodyText.includes('确认您不是机器人') ||
    bodyText.includes('安全验证')
  ) {
    throw new StudioWorkerError(
      'VERIFICATION_REQUIRED',
      '检测到 Google / AI Studio 验证码或异常流量验证，按风控规范立即终止。',
    );
  }
  if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin') ||
    lowerUrl.includes('accounts.google.com/interactivelogin') ||
    lowerUrl.includes('accounts.google.com') ||
    isStudioWelcomeUrl(window.location.href) ||
    lowerBody.includes('sign in to google ai studio') ||
    lowerBody.includes('choose an account') ||
    (!hasSignedInStudioAccount() && hasVisibleStudioLoginControl())
  ) {
    throw new StudioWorkerError(
      'LOGIN_REQUIRED',
      '检测到 Google 登录拦截页，请在该 Chrome 配置文件中登录 Google 账号后重试。',
    );
  }
}

export function readGoogleEmail(): string {
  const wiz = (window as WindowWithWorkers).WIZ_global_data;
  const direct = typeof wiz?.['oPEP7c'] === 'string' ? wiz['oPEP7c'].trim() : '';
  if (/@/.test(direct)) return direct;
  for (const el of Array.from(document.querySelectorAll('[aria-label*="@"]'))) {
    const match = (el.getAttribute('aria-label') ?? '').match(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    );
    if (match?.[0]) return match[0];
  }
  return '';
}

export function readCurrentModelId(): string {
  return norm(document.querySelector<HTMLElement>(MODEL_CARD_NAME_SEL)?.textContent);
}

export interface AdaptiveThinkingSelection {
  readonly requestedThinkingLevel: string;
  readonly actualThinkingLevel: string | null;
  readonly thinkingFallbackUsed: boolean;
  readonly availableOptions: readonly string[];
  readonly skippedNoCombobox: boolean;
}

const THINKING_FALLBACK_MATRIX: Readonly<Record<string, readonly string[]>> = {
  minimal: ['Low', 'Medium', 'High'],
  low: ['Minimal', 'Medium', 'High'],
  medium: ['Low', 'High', 'Minimal'],
  high: ['Medium', 'Low', 'Minimal'],
};

export function resolveAdaptiveThinkingLevel(
  requested: string,
  availableOptions: readonly string[],
): { readonly selected: string | null; readonly fallbackUsed: boolean } {
  const cleanedOptions: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of availableOptions) {
    const label = norm(raw);
    if (!label) continue;
    const lower = label.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      cleanedOptions.push(label);
    }
  }
  if (cleanedOptions.length === 0) {
    return { selected: null, fallbackUsed: false };
  }

  const reqNorm = norm(requested);
  const reqLower = reqNorm.toLowerCase();
  const exact = cleanedOptions.find((opt) => opt.toLowerCase() === reqLower);
  if (exact) {
    return { selected: exact, fallbackUsed: false };
  }

  const preference = THINKING_FALLBACK_MATRIX[reqLower] ?? ['Low', 'Minimal', 'Medium', 'High'];
  for (const candidate of preference) {
    const candLower = candidate.toLowerCase();
    const hit = cleanedOptions.find((opt) => opt.toLowerCase() === candLower);
    if (hit) {
      return { selected: hit, fallbackUsed: true };
    }
  }

  return { selected: cleanedOptions[0] ?? null, fallbackUsed: true };
}

export async function waitFor<T>(
  timeoutMs: number,
  errorMessage: string,
  probe: () => T | null | false | undefined,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new StudioWorkerError('ABORTED', '操作已中止');
  }
  let lastGateCheckAt = 0;
  const runGateCheck = (force: boolean): void => {
    const now = Date.now();
    if (force || now - lastGateCheckAt >= 150) {
      lastGateCheckAt = now;
      assertNotGated();
    }
  };

  runGateCheck(true);
  const immediate = probe();
  if (immediate) return immediate;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // ignore observer disconnect failure
        }
        observer = null;
      }
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishResolve = (val: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = (): void => {
      finishReject(new StudioWorkerError('ABORTED', '操作已中止'));
    };

    const check = (forceGate: boolean): void => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        runGateCheck(forceGate);
        const res = probe();
        if (res) {
          finishResolve(res);
        }
      } catch (err) {
        finishReject(err);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (
      typeof MutationObserver !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.documentElement
    ) {
      observer = new MutationObserver(() => {
        check(false);
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }

    fallbackTimer = setInterval(() => {
      check(true);
    }, 220);

    timeoutTimer = setTimeout(
      () => {
        if (settled) return;
        check(true);
        if (!settled) {
          finishReject(new StudioWorkerError('BUSINESS_ERROR', errorMessage));
        }
      },
      Math.max(1, timeoutMs),
    );
  });
}

export async function ensureRunSettingsOpen(): Promise<void> {
  if (document.querySelector('button.model-selector-card')) return;
  const toggle = Array.from(document.querySelectorAll('button')).find((btn) => {
    const aria = norm(btn.getAttribute('aria-label'));
    const text = norm(btn.textContent);
    return /toggle run settings|运行设置|运行配置/i.test(aria) || text === 'tune';
  });
  if (!toggle) throw new StudioWorkerError('BUSINESS_ERROR', '找不到 AI Studio 运行设置按钮');
  toggle.click();
  await waitFor(10_000, 'AI Studio 运行设置面板没有打开', () =>
    Boolean(document.querySelector('button.model-selector-card')),
  );
}

export function closeModelSelectorDialog(): void {
  const dialog = document.querySelector<HTMLElement>(MODEL_DIALOG_SEL);
  if (!dialog) return;
  const container = dialog.closest<HTMLElement>('mat-dialog-container') ?? dialog;
  const closeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (btn) => {
      const aria = (btn.getAttribute('aria-label') ?? '').trim();
      return /close|关闭/i.test(aria) && !btn.classList.contains('search-bar-close-button');
    },
  );
  closeBtn?.click();
}

function getModelDialogRoot(): HTMLElement | null {
  const dialog = document.querySelector<HTMLElement>(MODEL_DIALOG_SEL);
  if (!dialog) return null;
  return dialog.closest<HTMLElement>('mat-dialog-container, .cdk-overlay-pane') ?? dialog;
}

function isCategoryButtonSelected(btn: HTMLButtonElement): boolean {
  return (
    btn.getAttribute('aria-selected') === 'true' ||
    btn.getAttribute('aria-pressed') === 'true' ||
    btn.classList.contains('selected') ||
    btn.classList.contains('active')
  );
}

function findCategoryButton(
  root: HTMLElement,
  targetLabels: readonly string[],
): HTMLButtonElement | null {
  const wanted = new Set(targetLabels.map((l) => l.toLowerCase()));
  const tagged = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button[data-test-category-button]'),
  );
  const direct = tagged.find((b) => wanted.has(norm(b.textContent).toLowerCase()));
  if (direct) return direct;
  return (
    Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) => {
      if (b.closest('ms-model-carousel-row')) return false;
      return wanted.has(norm(b.textContent).toLowerCase());
    }) ?? null
  );
}

export function clearModelSelectorSearch(root: HTMLElement): void {
  const closeSearchBtn = root.querySelector<HTMLButtonElement>('button.search-bar-close-button');
  if (closeSearchBtn && isVisibleEl(closeSearchBtn)) {
    closeSearchBtn.click();
  }
  const input = root.querySelector<HTMLInputElement>(
    'input[placeholder*="Search" i], input[type="search"], input[type="text"], input',
  );
  if (!input || input.value.length === 0) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(input, '');
  } else {
    input.value = '';
  }
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '' }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

export async function selectModelCategory(
  categoryOrder: readonly ('Gemini' | 'All')[] = ['Gemini', 'All'],
): Promise<boolean> {
  const root = getModelDialogRoot();
  if (!root) return false;
  clearModelSelectorSearch(root);

  // Wait briefly for category chip buttons to mount after dialog opens
  const chipsDeadline = Date.now() + 3_500;
  while (Date.now() < chipsDeadline) {
    assertNotGated();
    if (findCategoryButton(root, ['Gemini']) || findCategoryButton(root, ['All', '全部'])) {
      break;
    }
    await sleep(120);
  }

  for (const cat of categoryOrder) {
    const aliases = cat === 'All' ? ['All', '全部'] : ['Gemini'];
    const btn = findCategoryButton(root, aliases);
    if (!btn) continue;
    clearModelSelectorSearch(root);
    if (!isCategoryButtonSelected(btn)) {
      btn.click();
    }
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      assertNotGated();
      if (isCategoryButtonSelected(btn) && scrapeModelsFromDialog()) {
        return true;
      }
      await sleep(150);
    }
    if (scrapeModelsFromDialog()) {
      return true;
    }
  }
  return Boolean(scrapeModelsFromDialog());
}

export async function openModelSelectorDialog(): Promise<void> {
  await ensureRunSettingsOpen();
  if (!document.querySelector(MODEL_DIALOG_SEL)) {
    document.querySelector<HTMLButtonElement>('button.model-selector-card')?.click();
    await waitFor(10_000, 'AI Studio 模型列表没有打开', () =>
      Boolean(document.querySelector(MODEL_DIALOG_SEL)),
    );
  }
  await selectModelCategory(['Gemini', 'All']);
}

export function scrapeModelsFromDialog() {
  const dialog = document.querySelector<HTMLElement>(MODEL_DIALOG_SEL);
  if (!dialog) return null;
  const map = new Map<string, { id: string; label: string; paid: boolean }>();
  for (const row of Array.from(dialog.querySelectorAll<HTMLElement>('ms-model-carousel-row'))) {
    const id = norm(row.querySelector<HTMLElement>('.model-subtitle')?.textContent);
    if (!id || !isCompatibleModel(id)) continue;
    const label = norm(row.querySelector<HTMLElement>('.model-title-text')?.textContent);
    map.set(id, { id, label: label || id, paid: Boolean(row.querySelector('.badge.paid')) });
  }
  for (const el of Array.from(
    dialog.querySelectorAll<HTMLElement>("[data-test-id='model-name']"),
  )) {
    const id = norm(el.textContent);
    if (!id || !isCompatibleModel(id) || map.has(id)) continue;
    const btn = el.closest<HTMLButtonElement>('button');
    const label = norm(btn?.querySelector<HTMLElement>('.title')?.textContent);
    map.set(id, { id, label: label || id, paid: false });
  }
  if (map.size === 0) return null;
  const currentModelId = readCurrentModelId();
  const currentLabel = norm(
    document.querySelector<HTMLElement>('button.model-selector-card .title')?.textContent,
  );
  if (currentModelId && isCompatibleModel(currentModelId) && !map.has(currentModelId)) {
    map.set(currentModelId, {
      id: currentModelId,
      label: currentLabel || currentModelId,
      paid: false,
    });
  }
  return { currentModelId, models: Array.from(map.values()) };
}

export async function ensureModel(modelId: string): Promise<void> {
  await ensureRunSettingsOpen();
  if (readCurrentModelId() === modelId) return;
  await openModelSelectorDialog();
  try {
    const clickMatch = (): boolean => {
      const hit = Array.from(
        document.querySelectorAll<HTMLElement>(".model-subtitle, [data-test-id='model-name']"),
      ).find((el) => norm(el.textContent) === modelId);
      const btn =
        hit
          ?.closest<HTMLElement>('ms-model-carousel-row')
          ?.querySelector<HTMLButtonElement>('button.content-button') ??
        hit?.closest<HTMLButtonElement>('button');
      if (!btn) return false;
      btn.click();
      return true;
    };
    if (!clickMatch()) {
      const search = document
        .querySelector<HTMLElement>(MODEL_DIALOG_SEL)
        ?.querySelector<HTMLInputElement>('input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (search && setter) {
        setter.call(search, modelId);
        search.dispatchEvent(new InputEvent('input', { bubbles: true, data: modelId }));
        search.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await waitFor(10_000, `AI Studio 模型列表中没有找到 ${modelId}`, clickMatch);
    }
    await waitFor(10_000, `切换到 ${modelId} 失败`, () => readCurrentModelId() === modelId);
  } catch (err) {
    closeModelSelectorDialog();
    throw err;
  }
}

export async function ensureThinkingAndSearch(
  thinkingLevel: string,
  temperature?: number,
  signal?: AbortSignal,
): Promise<AdaptiveThinkingSelection> {
  await ensureRunSettingsOpen();

  let probeState:
    { readonly kind: 'combo'; readonly combo: HTMLElement } | { readonly kind: 'absent' } = {
    kind: 'absent',
  };
  try {
    probeState = await waitFor(
      3_000,
      'Thinking Level 探测超时',
      () => {
        const combo = document.querySelector<HTMLElement>(
          "[role='combobox'][aria-label='Thinking Level']",
        );
        if (combo) return { kind: 'combo' as const, combo };
        if (
          document.querySelector("button[role='switch'][aria-label='Grounding with Google Search']")
        ) {
          return { kind: 'absent' as const };
        }
        return null;
      },
      signal,
    );
  } catch (err) {
    if (err instanceof StudioWorkerError && err.code !== 'BUSINESS_ERROR') {
      throw err;
    }
    probeState = { kind: 'absent' };
  }

  let selectionResult: AdaptiveThinkingSelection = {
    requestedThinkingLevel: thinkingLevel,
    actualThinkingLevel: null,
    thinkingFallbackUsed: false,
    availableOptions: [],
    skippedNoCombobox: probeState.kind === 'absent',
  };

  if (probeState.kind === 'combo') {
    const combo = probeState.combo;
    const requestedNorm = norm(thinkingLevel);
    const currentComboText = norm(combo.textContent);
    if (requestedNorm && currentComboText.toLowerCase().includes(requestedNorm.toLowerCase())) {
      selectionResult = {
        requestedThinkingLevel: thinkingLevel,
        actualThinkingLevel: requestedNorm,
        thinkingFallbackUsed: false,
        availableOptions: [requestedNorm],
        skippedNoCombobox: false,
      };
    } else {
      combo.click();
      let optionEls: HTMLElement[] = [];
      try {
        optionEls = await waitFor(
          5_000,
          'Thinking Level 下拉选项未展开',
          () => {
            const opts = Array.from(
              document.querySelectorAll<HTMLElement>("[role='option']"),
            ).filter((o) => norm(o.textContent).length > 0);
            return opts.length > 0 ? opts : null;
          },
          signal,
        );
      } catch (err) {
        if (err instanceof StudioWorkerError && err.code !== 'BUSINESS_ERROR') {
          throw err;
        }
        optionEls = [];
      }

      const availableLabels = optionEls.map((o) => norm(o.textContent));
      const resolved = resolveAdaptiveThinkingLevel(thinkingLevel, availableLabels);
      if (resolved.selected) {
        const targetLabel = resolved.selected;
        const hit = optionEls.find(
          (o) => norm(o.textContent).toLowerCase() === targetLabel.toLowerCase(),
        );
        if (hit) {
          hit.click();
          await waitFor(
            5_000,
            `切换 Thinking Level 到 ${targetLabel} 失败`,
            () =>
              norm(
                document.querySelector<HTMLElement>(
                  "[role='combobox'][aria-label='Thinking Level']",
                )?.textContent,
              )
                .toLowerCase()
                .includes(targetLabel.toLowerCase()),
            signal,
          );
          selectionResult = {
            requestedThinkingLevel: thinkingLevel,
            actualThinkingLevel: targetLabel,
            thinkingFallbackUsed: resolved.fallbackUsed,
            availableOptions: availableLabels,
            skippedNoCombobox: false,
          };
        }
      } else {
        selectionResult = {
          requestedThinkingLevel: thinkingLevel,
          actualThinkingLevel: null,
          thinkingFallbackUsed: false,
          availableOptions: availableLabels,
          skippedNoCombobox: true,
        };
      }
    }
  }

  const toggled = await waitFor(
    10_000,
    '找不到 Google Search 开关',
    () => {
      const sw = document.querySelector<HTMLButtonElement>(
        "button[role='switch'][aria-label='Grounding with Google Search']",
      );
      if (!sw) return null;
      if (sw.getAttribute('aria-checked') === 'true') {
        sw.click();
        return 'toggled' as const;
      }
      return 'already-off' as const;
    },
    signal,
  );
  if (toggled === 'toggled') {
    await waitFor(
      5_000,
      '关闭 Google Search 失败',
      () => {
        const sw = document.querySelector<HTMLButtonElement>(
          "button[role='switch'][aria-label='Grounding with Google Search']",
        );
        return sw?.getAttribute('aria-checked') === 'false';
      },
      signal,
    );
  }
  if (temperature !== undefined) {
    const tempInput = document.querySelector<HTMLInputElement>(
      "input[aria-label*='Temperature' i], ms-slider input[type='number']",
    );
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (tempInput && setter) {
      const clamped = String(Math.max(0, Math.min(2, temperature)));
      setter.call(tempInput, clamped);
      tempInput.dispatchEvent(new InputEvent('input', { bubbles: true, data: clamped }));
      tempInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  return selectionResult;
}

export function findRunButton(): HTMLButtonElement | null {
  return (
    document.querySelector<HTMLButtonElement>('button.ctrl-enter-submits') ??
    document.querySelector<HTMLButtonElement>('button.run-button, button[aria-label="Run" i]') ??
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /\bRun\b/i.test((b.innerText || b.textContent || '').trim()),
    ) ??
    null
  );
}

export function isStopButtonActive(): boolean {
  const isHiddenDoc = document.visibilityState === 'hidden';
  const hasStopBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).some(
    (btn) => {
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      if (!isHiddenDoc) {
        const rect = btn.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
      } else if (!isVisibleEl(btn)) {
        return false;
      }
      const label = norm(`${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`);
      if (btn.classList.contains('ctrl-enter-submits') || btn.classList.contains('run-button')) {
        return /\bstop\b|\bcancel\b|progress_activity|停止/i.test(label);
      }
      return /\bstop\b|progress_activity|停止/i.test(label);
    },
  );
  if (hasStopBtn) return true;
  // Also check active streaming spinner inside the latest model turn
  const turns = document.querySelectorAll<HTMLElement>('ms-chat-turn .chat-turn-container.model');
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (
    lastTurn &&
    lastTurn.querySelector(
      'mat-spinner, mat-progress-spinner, [role="progressbar"], .loading-indicator',
    )
  ) {
    return true;
  }
  return false;
}

const BLOCK_BREAK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'TR',
  'PRE',
  'SECTION',
  'ARTICLE',
  'HR',
  'MS-TEXT-CHUNK',
  'MS-CODE-BLOCK',
]);

export function walkTurnText(root: Node): string {
  const skip = new Set([
    'STYLE',
    'SCRIPT',
    'NOSCRIPT',
    'MS-THOUGHT-CHUNK',
    'MS-CHAT-TURN-OPTIONS',
    'BUTTON',
    'MAT-ICON',
    'SVG',
  ]);
  const tokens: string[] = [];
  const pushBreak = (): void => {
    if (tokens.length === 0) return;
    if (tokens[tokens.length - 1] !== '\n') {
      tokens.push('\n');
    }
  };
  const visit = (node: Node, insidePre: boolean): void => {
    if (node.nodeType === 3) {
      const raw = node.textContent ?? '';
      if (insidePre) {
        if (raw.length > 0) tokens.push(raw);
      } else {
        const collapsed = raw.replace(/[\r\n]+/g, ' ');
        if (collapsed.trim().length > 0) {
          tokens.push(collapsed);
        } else if (
          collapsed.length > 0 &&
          tokens.length > 0 &&
          tokens[tokens.length - 1] !== '\n'
        ) {
          tokens.push(' ');
        }
      }
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = (el.tagName ?? '').toUpperCase();
      if (skip.has(tag)) return;
      if (
        typeof el.matches === 'function' &&
        el.matches(
          '.turn-footer, .actions-container, .author-label, .thought-container, .model-thought',
        )
      ) {
        return;
      }
      if (tag === 'BR') {
        pushBreak();
        return;
      }
      const isBlock = BLOCK_BREAK_TAGS.has(tag);
      const nextPre = insidePre || tag === 'PRE' || tag === 'CODE';
      if (isBlock) pushBreak();
      if (el.shadowRoot) {
        for (const child of Array.from(el.shadowRoot.childNodes)) visit(child, nextPre);
      }
      for (const child of Array.from(el.childNodes)) visit(child, nextPre);
      if (isBlock) pushBreak();
      return;
    }
    for (const child of Array.from(node.childNodes)) visit(child, insidePre);
  };
  visit(root, false);
  return tokens
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
