import type { PluginBrowserSessionHandle } from '../../../src/shared/plugin-sdk.js';
import { resolveCleanRecoveryUrlForStuckModelPage } from './model-and-cooldown-guard.js';
import type { StudioModelOption, ThinkingLevel } from './types.js';
export {
  AI_STUDIO_TAB_URL_RE,
  AI_STUDIO_URL_PREFIX,
  AI_STUDIO_WORKER_KEY,
  checkStudioReadyViaWorker,
  classifyStudioWorkerError,
  discoverStudioModelsViaWorker,
  ensureStudioWorkerHandle,
  runStudioPromptViaWorker,
  type StudioCheckReadyResult,
  type StudioDiscoverResult,
  type StudioWorkerPromptResult,
} from './studio-worker-client.js';

export const AI_STUDIO_NEW_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
const AI_STUDIO_URL_RE = /^https:\/\/aistudio\.google\.com(\/|$|\?)/i;

export type StudioGateStatus = 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';

export interface StudioSecurityGateResult {
  readonly status: StudioGateStatus;
  readonly reason: string | null;
}

export function detectStudioSecurityGate(url: string, bodyText: string): StudioSecurityGateResult {
  const lowerUrl = url.toLowerCase();
  const lowerBody = bodyText.toLowerCase();

  if (
    lowerUrl.includes('/sorry/index') ||
    lowerUrl.includes('google.com/sorry') ||
    lowerBody.includes('g-recaptcha') ||
    lowerBody.includes('recaptcha') ||
    lowerBody.includes('unusual traffic') ||
    bodyText.includes('确认您不是机器人') ||
    bodyText.includes('安全验证')
  ) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Google / AI Studio 验证码或异常流量验证，按风控规范立即终止。',
    };
  }

  if (
    lowerUrl.includes('accounts.google.com/v3/signin') ||
    lowerUrl.includes('accounts.google.com/servicelogin') ||
    lowerUrl.includes('accounts.google.com/interactivelogin') ||
    lowerBody.includes('sign in to google ai studio') ||
    lowerBody.includes('choose an account')
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '检测到 Google 登录拦截页，请在该 Chrome 配置文件中登录 Google 账号后重试。',
    };
  }

  return { status: 'OK', reason: null };
}

async function readPageTextSummary(session: PluginBrowserSessionHandle): Promise<string> {
  return session.page.evaluate(() => {
    const title = document.title || '';
    const text = document.body?.innerText || '';
    return `${title}\n${text.slice(0, 4000)}`;
  });
}

async function assertStudioReadyAndNotGated(session: PluginBrowserSessionHandle): Promise<void> {
  const summary = await readPageTextSummary(session);
  const gate = detectStudioSecurityGate(session.page.url(), summary);
  if (gate.status !== 'OK') {
    throw Error(`${gate.status}:${gate.reason ?? gate.status}`);
  }
}

async function waitForInPage<T>(
  session: PluginBrowserSessionHandle,
  timeoutMs: number,
  errorMessage: string,
  probeFn: () => T | null | false | undefined | Promise<T | null | false | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    session.guard();
    const res = await probeFn();
    if (res) return res;
    await session.page.waitForTimeout(180);
  }
  throw Error(errorMessage);
}

async function ensureRunSettingsOpenInPage(session: PluginBrowserSessionHandle): Promise<void> {
  const hasCard = await session.page.evaluate(() =>
    Boolean(document.querySelector('button.model-selector-card')),
  );
  if (hasCard) return;

  const clickedToggle = await session.page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const toggle = buttons.find((btn) => {
      const aria = (btn.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      const text = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      return /toggle run settings|运行设置|运行配置/i.test(aria) || text === 'tune';
    });
    if (!toggle) return false;
    toggle.click();
    return true;
  });
  if (!clickedToggle) {
    throw Error('找不到 AI Studio 运行设置按钮');
  }
  await waitForInPage(session, 10_000, 'AI Studio 运行设置面板没有打开', () =>
    session.page.evaluate(() => Boolean(document.querySelector('button.model-selector-card'))),
  );
}

async function openModelSelectorDialogInPage(session: PluginBrowserSessionHandle): Promise<void> {
  await ensureRunSettingsOpenInPage(session);

  const alreadyOpen = await session.page.evaluate(() =>
    Boolean(
      document.querySelector(
        ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
      ),
    ),
  );
  if (!alreadyOpen) {
    await session.page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('button.model-selector-card');
      btn?.click();
    });
    await waitForInPage(session, 10_000, 'AI Studio 模型列表没有打开', () =>
      session.page.evaluate(() =>
        Boolean(
          document.querySelector(
            ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
          ),
        ),
      ),
    );
  }
}

async function closeModelSelectorDialogInPage(session: PluginBrowserSessionHandle): Promise<void> {
  await session.page.evaluate(() => {
    const dialog = document.querySelector<HTMLElement>(
      ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
    );
    if (!dialog) return;
    const container = dialog.closest<HTMLElement>('mat-dialog-container') ?? dialog;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const closeBtn = buttons.find((btn) => {
      const aria = (btn.getAttribute('aria-label') ?? '').trim();
      return /close|关闭/i.test(aria) && !btn.classList.contains('search-bar-close-button');
    });
    closeBtn?.click();
  });
}

export async function discoverStudioModelsInSession(session: PluginBrowserSessionHandle): Promise<{
  currentModelId: string;
  models: StudioModelOption[];
  googleEmail?: string;
}> {
  session.guard();
  const alreadyReadyOnStudio =
    AI_STUDIO_URL_RE.test(session.page.url()) &&
    (await session.page
      .evaluate(() => Boolean(document.querySelector("textarea[aria-label='Enter a prompt']")))
      .catch(() => false));

  if (!alreadyReadyOnStudio) {
    await session.page.goto(AI_STUDIO_NEW_CHAT_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 35_000,
    });
    await session.page.waitForTimeout(1_800);
  }
  session.guard();
  await assertStudioReadyAndNotGated(session);

  const googleEmail = await session.page
    .evaluate(() => {
      const wiz = (window as unknown as { WIZ_global_data?: Record<string, unknown> })
        .WIZ_global_data;
      const direct = typeof wiz?.oPEP7c === 'string' ? wiz.oPEP7c : '';
      if (/@/.test(direct)) return direct.trim();
      const els = Array.from(document.querySelectorAll('[aria-label*="@"]'));
      for (const el of els) {
        const match = (el.getAttribute('aria-label') ?? '').match(
          /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
        );
        if (match?.[0]) return match[0];
      }
      return '';
    })
    .catch(() => '');

  await waitForInPage(session, 15_000, 'AI Studio 提示词输入框尚未就绪', () =>
    session.page.evaluate(() =>
      Boolean(document.querySelector("textarea[aria-label='Enter a prompt']")),
    ),
  );

  await openModelSelectorDialogInPage(session);
  try {
    const switchCategoryInPage = async (cat: 'Gemini' | 'All'): Promise<boolean> => {
      const clicked = await session.page.evaluate((targetCat) => {
        const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
        const dialog = document.querySelector<HTMLElement>(
          ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
        );
        if (!dialog) return false;
        const root =
          dialog.closest<HTMLElement>('mat-dialog-container, .cdk-overlay-pane') ?? dialog;
        const clearBtn = root.querySelector<HTMLButtonElement>('button.search-bar-close-button');
        clearBtn?.click();
        const searchInput = root.querySelector<HTMLInputElement>(
          'input[placeholder*="Search" i], input[type="search"], input[type="text"], input',
        );
        if (searchInput && searchInput.value.length > 0) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(searchInput, '');
          else searchInput.value = '';
          searchInput.dispatchEvent(new InputEvent('input', { bubbles: true, data: '' }));
          searchInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const wanted = new Set(targetCat === 'All' ? ['all', '全部'] : ['gemini']);
        const cats = Array.from(
          root.querySelectorAll<HTMLButtonElement>('button[data-test-category-button]'),
        );
        const btn =
          cats.find((b) => wanted.has(norm(b.textContent).toLowerCase())) ??
          Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) =>
              !b.closest('ms-model-carousel-row') && wanted.has(norm(b.textContent).toLowerCase()),
          );
        if (!btn) return false;
        const selected =
          btn.getAttribute('aria-selected') === 'true' ||
          btn.getAttribute('aria-pressed') === 'true' ||
          btn.classList.contains('selected') ||
          btn.classList.contains('active');
        if (!selected) btn.click();
        return true;
      }, cat);
      if (clicked) {
        await session.page.waitForTimeout(550);
      }
      return clicked;
    };

    const readModelsOnce = () =>
      session.page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>(
          ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
        );
        if (!dialog) return null;
        const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
        const isCompatible = (id: string) =>
          /^gemini-/i.test(id) &&
          !/(?:^|-)(?:image|live|audio|tts|omni|decision|embedding|embed|veo|imagen|robotics|learnlm|aqa|transcribe|nano-banana)(?:-|$)/i.test(
            id,
          );

        const map = new Map<string, { id: string; label: string; paid: boolean }>();
        for (const row of Array.from(
          dialog.querySelectorAll<HTMLElement>('ms-model-carousel-row'),
        )) {
          const id = norm(row.querySelector<HTMLElement>('.model-subtitle')?.textContent);
          if (!id || !isCompatible(id)) continue;
          const label = norm(row.querySelector<HTMLElement>('.model-title-text')?.textContent);
          map.set(id, { id, label: label || id, paid: Boolean(row.querySelector('.badge.paid')) });
        }
        for (const el of Array.from(
          dialog.querySelectorAll<HTMLElement>("[data-test-id='model-name']"),
        )) {
          const id = norm(el.textContent);
          if (!id || !isCompatible(id)) continue;
          const btn = el.closest<HTMLButtonElement>('button');
          const label = norm(btn?.querySelector<HTMLElement>('.title')?.textContent);
          if (!map.has(id)) {
            map.set(id, { id, label: label || id, paid: false });
          }
        }
        if (map.size === 0) return null;
        const currentModelId = norm(
          document.querySelector<HTMLElement>(
            "button.model-selector-card [data-test-id='model-name']",
          )?.textContent,
        );
        const currentLabel = norm(
          document.querySelector<HTMLElement>('button.model-selector-card .title')?.textContent,
        );
        if (currentModelId && isCompatible(currentModelId) && !map.has(currentModelId)) {
          map.set(currentModelId, {
            id: currentModelId,
            label: currentLabel || currentModelId,
            paid: false,
          });
        }
        return { currentModelId, models: Array.from(map.values()) };
      });

    await switchCategoryInPage('Gemini');
    let discovered = await readModelsOnce();
    if (!discovered) {
      await switchCategoryInPage('All');
      discovered = await waitForInPage(
        session,
        10_000,
        'AI Studio 模型列表尚未加载',
        readModelsOnce,
      );
    }
    if (!discovered) {
      throw Error('未能从 AI Studio 模型弹窗读取到可用模型');
    }
    return {
      ...discovered,
      ...(googleEmail ? { googleEmail } : {}),
    };
  } finally {
    await closeModelSelectorDialogInPage(session).catch(() => {});
  }
}

async function ensureStudioModelInPage(
  session: PluginBrowserSessionHandle,
  modelId: string,
): Promise<void> {
  await ensureRunSettingsOpenInPage(session);

  const current = await session.page.evaluate(() =>
    (
      document.querySelector<HTMLElement>(
        "button.model-selector-card [data-test-id='model-name'], button.model-selector-card .model-subtitle",
      )?.textContent ?? ''
    )
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (current === modelId) return;

  await openModelSelectorDialogInPage(session);
  try {
    await session.page.evaluate(() => {
      const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const dialog = document.querySelector<HTMLElement>(
        ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
      );
      if (!dialog) return;
      const root = dialog.closest<HTMLElement>('mat-dialog-container, .cdk-overlay-pane') ?? dialog;
      root.querySelector<HTMLButtonElement>('button.search-bar-close-button')?.click();
      const cats = Array.from(
        root.querySelectorAll<HTMLButtonElement>('button[data-test-category-button]'),
      );
      const target =
        cats.find((b) => norm(b.textContent).toLowerCase() === 'gemini') ??
        cats.find((b) => ['all', '全部'].includes(norm(b.textContent).toLowerCase()));
      if (target && target.getAttribute('aria-selected') !== 'true') {
        target.click();
      }
    });
    await session.page.waitForTimeout(550);

    const clickedDirect = await session.page.evaluate((targetId) => {
      const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const clickByModelId = () => {
        const names = Array.from(
          document.querySelectorAll<HTMLElement>(".model-subtitle, [data-test-id='model-name']"),
        );
        const hit = names.find((el) => norm(el.textContent) === targetId);
        const btn =
          hit
            ?.closest<HTMLElement>('ms-model-carousel-row')
            ?.querySelector<HTMLButtonElement>('button.content-button') ??
          hit?.closest<HTMLButtonElement>('button');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      };

      if (clickByModelId()) return true;

      const dialog = document.querySelector<HTMLElement>(
        ".cdk-overlay-container [data-test-id='model-carousel-in-selector'], mat-dialog-container ms-model-carousel",
      );
      const search = dialog?.querySelector<HTMLInputElement>('input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (search && setter) {
        setter.call(search, targetId);
        search.dispatchEvent(new InputEvent('input', { bubbles: true, data: targetId }));
        search.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return false;
    }, modelId);

    if (!clickedDirect) {
      await waitForInPage(session, 10_000, `AI Studio 模型列表中没有找到 ${modelId}`, async () => {
        return session.page.evaluate((targetId) => {
          const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
          const names = Array.from(
            document.querySelectorAll<HTMLElement>(".model-subtitle, [data-test-id='model-name']"),
          );
          const hit = names.find((el) => norm(el.textContent) === targetId);
          const btn =
            hit
              ?.closest<HTMLElement>('ms-model-carousel-row')
              ?.querySelector<HTMLButtonElement>('button.content-button') ??
            hit?.closest<HTMLButtonElement>('button');
          if (!btn) return false;
          btn.click();
          return true;
        }, modelId);
      });
    }

    await waitForInPage(session, 10_000, `切换到 ${modelId} 失败`, () =>
      session.page.evaluate((targetId) => {
        const cur = (
          document.querySelector<HTMLElement>(
            "button.model-selector-card [data-test-id='model-name'], button.model-selector-card .model-subtitle",
          )?.textContent ?? ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        return cur === targetId;
      }, modelId),
    );
  } catch (err) {
    await closeModelSelectorDialogInPage(session).catch(() => {});
    throw err;
  }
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
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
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

export async function ensureThinkingAndDisableSearchInPage(
  session: PluginBrowserSessionHandle,
  thinkingLevel: ThinkingLevel,
): Promise<AdaptiveThinkingSelection> {
  await ensureRunSettingsOpenInPage(session);

  // 1. Thinking level combobox (some models omit Thinking Level in Run Settings)
  const thinkingDeadline = Date.now() + 3_000;
  let thinkingAction: 'done' | 'opened' | 'absent' = 'absent';
  while (Date.now() < thinkingDeadline) {
    session.guard();
    const res = await session.page.evaluate((level) => {
      const combo = document.querySelector<HTMLElement>(
        "[role='combobox'][aria-label='Thinking Level']",
      );
      if (combo) {
        const cur = (combo.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (cur.toLowerCase().includes(level.toLowerCase())) return 'done' as const;
        combo.click();
        return 'opened' as const;
      }
      const searchSwitch = document.querySelector<HTMLButtonElement>(
        "button[role='switch'][aria-label='Grounding with Google Search']",
      );
      return searchSwitch ? ('panel-ready-no-thinking' as const) : ('waiting' as const);
    }, thinkingLevel);
    if (res === 'done' || res === 'opened') {
      thinkingAction = res;
      break;
    }
    if (res === 'panel-ready-no-thinking') {
      thinkingAction = 'absent';
      break;
    }
    await session.page.waitForTimeout(200);
  }

  let selectionResult: AdaptiveThinkingSelection = {
    requestedThinkingLevel: thinkingLevel,
    actualThinkingLevel: thinkingAction === 'done' ? thinkingLevel : null,
    thinkingFallbackUsed: false,
    availableOptions: thinkingAction === 'done' ? [thinkingLevel] : [],
    skippedNoCombobox: thinkingAction === 'absent',
  };

  if (thinkingAction === 'opened') {
    let availableLabels: string[] = [];
    try {
      const rawLabels = await waitForInPage<string[]>(
        session,
        5_000,
        'Thinking Level 下拉选项未展开',
        () =>
          session.page.evaluate(() => {
            const opts = Array.from(document.querySelectorAll<HTMLElement>("[role='option']"))
              .map((o) => (o.textContent ?? '').replace(/\s+/g, ' ').trim())
              .filter((t) => t.length > 0);
            return opts.length > 0 ? opts : null;
          }),
      );
      availableLabels = Array.isArray(rawLabels) ? rawLabels : [];
    } catch {
      availableLabels = [];
    }

    const resolved = resolveAdaptiveThinkingLevel(thinkingLevel, availableLabels);
    if (resolved.selected) {
      const targetLabel = resolved.selected;
      const clicked = await session.page.evaluate((target) => {
        const opts = Array.from(document.querySelectorAll<HTMLElement>("[role='option']"));
        const hit = opts.find(
          (o) =>
            (o.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase() ===
            target.toLowerCase(),
        );
        if (!hit) return false;
        hit.click();
        return true;
      }, targetLabel);
      if (clicked) {
        await waitForInPage(session, 5_000, `切换 Thinking Level 到 ${targetLabel} 失败`, () =>
          session.page.evaluate((target) => {
            const text =
              document.querySelector<HTMLElement>("[role='combobox'][aria-label='Thinking Level']")
                ?.textContent ?? '';
            return text.replace(/\s+/g, ' ').trim().toLowerCase().includes(target.toLowerCase());
          }, targetLabel),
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

  // 2. Disable Grounding with Google Search if enabled
  const toggledSearch = await waitForInPage(session, 10_000, '找不到 Google Search 开关', () =>
    session.page.evaluate(() => {
      const sw = document.querySelector<HTMLButtonElement>(
        "button[role='switch'][aria-label='Grounding with Google Search']",
      );
      if (!sw) return null;
      if (sw.getAttribute('aria-checked') === 'true') {
        sw.click();
        return 'toggled';
      }
      return 'already-off';
    }),
  );

  if (toggledSearch === 'toggled') {
    await waitForInPage(session, 5_000, '关闭 Google Search 失败', () =>
      session.page.evaluate(() => {
        const sw = document.querySelector<HTMLButtonElement>(
          "button[role='switch'][aria-label='Grounding with Google Search']",
        );
        return sw?.getAttribute('aria-checked') === 'false';
      }),
    );
  }
  return selectionResult;
}

export interface StudioPromptExecutionResult {
  readonly ok: boolean;
  readonly text: string;
  readonly error: string;
  readonly elapsedMs: number;
  readonly actualThinkingLevel?: string | null;
  readonly thinkingFallbackUsed?: boolean;
}

export async function runStudioPromptInSession(
  session: PluginBrowserSessionHandle,
  input: {
    readonly prompt: string;
    readonly modelId: string;
    readonly thinkingLevel: ThinkingLevel;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  },
): Promise<StudioPromptExecutionResult> {
  const startedAt = Date.now();
  session.guard();

  const navigateToNewChat = async (): Promise<void> => {
    await session.page.goto(AI_STUDIO_NEW_CHAT_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 35_000,
    });
    await session.page.waitForTimeout(1_200);
  };

  if (AI_STUDIO_URL_RE.test(session.page.url())) {
    const state = await session.page
      .evaluate(() => {
        const title = document.title || '';
        const text = (document.body?.innerText || '').slice(0, 4000);
        const hasTextarea = Boolean(
          document.querySelector("textarea[aria-label='Enter a prompt']"),
        );
        const turnCount = document.querySelectorAll('ms-chat-turn').length;
        const hasTurnError = Boolean(
          document.querySelector('.model-error, ms-chat-turn [role="alert"]'),
        );
        return {
          summary: `${title}\n${text}`,
          hasTextarea,
          turnCount,
          hasTurnError,
        };
      })
      .catch(() => null);

    const gate = state
      ? detectStudioSecurityGate(session.page.url(), state.summary)
      : { status: 'OK' as const, reason: null };

    const stuckRecoveryUrl = !state?.hasTextarea
      ? resolveCleanRecoveryUrlForStuckModelPage(session.page.url())
      : null;
    if (
      !state ||
      gate.status !== 'OK' ||
      !state.hasTextarea ||
      state.hasTurnError ||
      stuckRecoveryUrl !== null
    ) {
      await navigateToNewChat();
    } else if (state.turnCount > 0) {
      const clickedNewChat = await session.page
        .evaluate(() => {
          const btn = document.querySelector<HTMLElement>(
            'a[href="/prompts/new_chat"], button[aria-label*="New chat" i], button[aria-label*="新对话"]',
          );
          if (!btn) return false;
          btn.click();
          return true;
        })
        .catch(() => false);

      let resetDone = false;
      if (clickedNewChat) {
        const resetDeadline = Date.now() + 2_500;
        while (Date.now() < resetDeadline) {
          session.guard();
          resetDone = await session.page
            .evaluate(() => {
              const turns = document.querySelectorAll('ms-chat-turn').length;
              const ta = document.querySelector<HTMLTextAreaElement>(
                "textarea[aria-label='Enter a prompt']",
              );
              return turns === 0 && ta !== null && ta.value.length === 0;
            })
            .catch(() => false);
          if (resetDone) break;
          await session.page.waitForTimeout(150);
        }
      }
      if (!resetDone) {
        await navigateToNewChat();
      }
    }
  } else {
    await navigateToNewChat();
  }

  session.guard();
  await assertStudioReadyAndNotGated(session);

  await waitForInPage(session, 15_000, 'AI Studio 提示词输入框尚未就绪', () =>
    session.page.evaluate(() =>
      Boolean(document.querySelector("textarea[aria-label='Enter a prompt']")),
    ),
  );

  await ensureStudioModelInPage(session, input.modelId);
  const thinkingResult = await ensureThinkingAndDisableSearchInPage(session, input.thinkingLevel);
  const thinkingMeta = {
    ...(thinkingResult.actualThinkingLevel
      ? { actualThinkingLevel: thinkingResult.actualThinkingLevel }
      : {}),
    ...(thinkingResult.thinkingFallbackUsed ? { thinkingFallbackUsed: true } : {}),
  };

  const previousTurnCount = await session.page.evaluate(
    () => document.querySelectorAll('ms-chat-turn .chat-turn-container.model').length,
  );

  const injected = await session.page.evaluate((promptText) => {
    const backdrop = document.querySelector<HTMLElement>('.cdk-overlay-backdrop');
    if (backdrop) {
      backdrop.click();
    }
    const textarea = document.querySelector<HTMLTextAreaElement>(
      "textarea[aria-label='Enter a prompt']",
    );
    if (!textarea) return false;
    textarea.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (!setter) return false;
    setter.call(textarea, promptText);
    textarea.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: promptText }),
    );
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, input.prompt);

  if (!injected) {
    throw Error('无法写入 AI Studio 提示词输入框');
  }
  await session.page.waitForTimeout(250);

  try {
    await waitForInPage(session, 10_000, 'AI Studio 运行按钮没有启用', () =>
      session.page.evaluate(() => {
        const btn =
          document.querySelector<HTMLButtonElement>('button.ctrl-enter-submits') ??
          document.querySelector<HTMLButtonElement>(
            'button.run-button, button[aria-label="Run" i]',
          ) ??
          Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            /\bRun\b/i.test((b.innerText || b.textContent || '').trim()),
          );
        if (!btn) return false;
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        btn.click();
        return true;
      }),
    );
  } catch (err) {
    const diag = await session.page
      .evaluate(() => {
        const ta = document.querySelector<HTMLTextAreaElement>(
          "textarea[aria-label='Enter a prompt']",
        );
        const btn =
          document.querySelector<HTMLButtonElement>('button.ctrl-enter-submits') ??
          document.querySelector<HTMLButtonElement>(
            'button.run-button, button[aria-label="Run" i]',
          ) ??
          Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            /\bRun\b/i.test((b.innerText || b.textContent || '').trim()),
          );
        return {
          valueLen: ta?.value.length ?? -1,
          runBtnFound: Boolean(btn),
          runBtnDisabled: btn?.disabled ?? null,
          runBtnAriaDisabled: btn?.getAttribute('aria-disabled') ?? null,
          runBtnText: (btn?.innerText || btn?.textContent || '').trim(),
        };
      })
      .catch(() => null);
    const baseMsg = err instanceof Error ? err.message : String(err);
    throw Error(`${baseMsg} (${JSON.stringify(diag)})`);
  }

  // Wait for model turn creation
  await waitForInPage(
    session,
    Math.min(input.timeoutMs, 35_000),
    'AI Studio 没有创建模型回复回合',
    () =>
      session.page.evaluate(
        (prevCount) =>
          document.querySelectorAll('ms-chat-turn .chat-turn-container.model').length > prevCount,
        previousTurnCount,
      ),
  );

  const deadline = Date.now() + input.timeoutMs;
  let lastText = '';
  let stableSince = Date.now();
  let emptyFinishedSince: number | null = null;
  let nudgedHiddenTab = false;
  let lastDiag: Record<string, unknown> | null = null;

  while (Date.now() < deadline && !input.signal.aborted) {
    session.guard();
    await assertStudioReadyAndNotGated(session);

    const snapshot = await session.page.evaluate((prevCount) => {
      const turns = Array.from(
        document.querySelectorAll<HTMLElement>('ms-chat-turn .chat-turn-container.model'),
      );
      const turn = turns.length > prevCount ? turns[turns.length - 1] : undefined;
      if (!turn) return null;

      const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const errorText = norm(
        turn.querySelector<HTMLElement>('.model-error, [role="alert"]')?.textContent,
      );

      const SKIP_TAGS = new Set([
        'STYLE',
        'SCRIPT',
        'NOSCRIPT',
        'MS-THOUGHT-CHUNK',
        'MS-CHAT-TURN-OPTIONS',
        'BUTTON',
        'MAT-ICON',
        'SVG',
      ]);
      const walkText = (root: Node): string => {
        const parts: string[] = [];
        const visit = (node: Node): void => {
          if (node.nodeType === Node.TEXT_NODE) {
            const val = (node.textContent ?? '').trim();
            if (val) parts.push(val);
            return;
          }
          if (node instanceof Element) {
            if (SKIP_TAGS.has(node.tagName.toUpperCase())) return;
            if (
              node.matches(
                '.turn-footer, .actions-container, .author-label, .thought-container, .model-thought',
              )
            ) {
              return;
            }
            if (node.shadowRoot) {
              for (const child of Array.from(node.shadowRoot.childNodes)) {
                visit(child);
              }
            }
          }
          for (const child of Array.from(node.childNodes)) {
            visit(child);
          }
        };
        visit(root);
        return parts.join('\n').trim();
      };

      const outerTurn = turn.closest('ms-chat-turn') ?? turn;
      turn.scrollIntoView({ block: 'end' });
      const chunkNodes = Array.from(
        outerTurn.querySelectorAll<HTMLElement>(
          'ms-text-chunk, ms-code-block pre, ms-code-block code',
        ),
      ).filter((el) => !el.closest('ms-thought-chunk, .thought-container'));

      let contentText = chunkNodes
        .map((el) => walkText(el))
        .filter(Boolean)
        .join('\n')
        .trim();

      if (!contentText) {
        const turnContentEl = turn.querySelector<HTMLElement>('.turn-content');
        if (turnContentEl) {
          contentText = walkText(turnContentEl);
          if (!contentText) {
            const rawTc = (turnContentEl.textContent ?? '').trim();
            if (rawTc && !turnContentEl.querySelector('ms-thought-chunk')) {
              contentText = rawTc;
            }
          }
        }
      }
      if (!contentText) {
        contentText = walkText(outerTurn);
      }

      const rendered = turn.classList.contains('render');
      const hasTurnActions = Boolean(
        outerTurn.querySelector(
          'button[aria-label*="Good response" i], button[aria-label*="Bad response" i], button[aria-label*="Copy" i], button[aria-label*="More options" i], ms-chat-turn-options',
        ),
      );

      let stopLabel = '';
      const stopActive = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).some(
        (btn) => {
          if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const label = norm(`${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`);
          if (btn.classList.contains('ctrl-enter-submits')) {
            if (/\bstop\b|\bcancel\b|停止/i.test(label)) {
              stopLabel = label;
              return true;
            }
            return false;
          }
          if (/\bstop\b|停止/i.test(label)) {
            stopLabel = label;
            return true;
          }
          return false;
        },
      );

      return {
        errorText,
        contentText,
        rendered,
        hasTurnActions,
        stopActive,
        stopLabel,
        turnClasses: turn.className,
        visibilityState: document.visibilityState,
        rawOuterText: (outerTurn.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
        turnContentHtml: (turn.querySelector('.turn-content')?.innerHTML ?? '').slice(0, 300),
      };
    }, previousTurnCount);

    if (!snapshot) {
      await session.page.waitForTimeout(250);
      continue;
    }

    lastDiag = {
      lastTextLen: snapshot.contentText.length,
      lastTextHead: snapshot.contentText.slice(0, 120),
      rendered: snapshot.rendered,
      hasTurnActions: snapshot.hasTurnActions,
      stopActive: snapshot.stopActive,
      stopLabel: snapshot.stopLabel,
      turnClasses: snapshot.turnClasses,
      visibilityState: snapshot.visibilityState,
    };

    if (snapshot.errorText) {
      return {
        ok: false,
        text: '',
        error: snapshot.errorText,
        elapsedMs: Date.now() - startedAt,
        ...thinkingMeta,
      };
    }

    if (snapshot.contentText !== lastText) {
      lastText = snapshot.contentText;
      stableSince = Date.now();
    }

    if (
      lastText.length === 0 &&
      (snapshot.rendered || snapshot.hasTurnActions) &&
      !snapshot.stopActive
    ) {
      if (snapshot.visibilityState === 'hidden' && !nudgedHiddenTab) {
        nudgedHiddenTab = true;
        emptyFinishedSince = null;
        await session.page.bringToFront().catch(() => {});
        await session.page.waitForTimeout(350);
        continue;
      }
      if (emptyFinishedSince === null) {
        emptyFinishedSince = Date.now();
      } else if (Date.now() - emptyFinishedSince >= 6_000) {
        return {
          ok: false,
          text: '',
          error: `AI Studio 回合已渲染但未提取到正文 (${JSON.stringify({
            ...lastDiag,
            rawOuterText: snapshot.rawOuterText,
            turnContentHtml: snapshot.turnContentHtml,
          })})`,
          elapsedMs: Date.now() - startedAt,
          ...thinkingMeta,
        };
      }
    } else {
      emptyFinishedSince = null;
    }

    const stableMs = Date.now() - stableSince;
    if (
      lastText.length > 0 &&
      !snapshot.stopActive &&
      (((snapshot.rendered || snapshot.hasTurnActions) && stableMs >= 1_500) || stableMs >= 4_000)
    ) {
      return {
        ok: true,
        text: lastText,
        error: '',
        elapsedMs: Date.now() - startedAt,
        ...thinkingMeta,
      };
    }

    await session.page.waitForTimeout(250);
  }

  return {
    ok: false,
    text: lastText,
    error: `等待 AI Studio 回复超时（${Math.round(input.timeoutMs / 1000)} 秒）(${JSON.stringify(lastDiag)})`,
    elapsedMs: Date.now() - startedAt,
    ...thinkingMeta,
  };
}
