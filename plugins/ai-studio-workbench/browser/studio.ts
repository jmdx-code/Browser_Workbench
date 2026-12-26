import {
  type AdaptiveThinkingSelection,
  PROMPT_TEXTAREA_SEL,
  StudioWorkerError,
  type WindowWithWorkers,
  assertNotGated,
  closeModelSelectorDialog,
  ensureModel,
  ensureThinkingAndSearch,
  findRunButton,
  hasVisibleStudioLoginControl,
  isStopButtonActive,
  norm,
  openModelSelectorDialog,
  readCurrentModelId,
  readGoogleEmail,
  scrapeModelsFromDialog,
  selectModelCategory,
  sleep,
  waitFor,
  walkTurnText,
} from './_studio-dom.js';

type JsonRecord = Record<string, unknown>;

const WORKER_KEY = 'ai-studio-workbench--studio';
const WORKER_VERSION = '1.3.3';

let lastSubmittedPrevTurnCount = 0;

const asRec = (v: unknown): JsonRecord =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonRecord) : {};
const strVal = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb);
const numVal = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

async function handleCheckReady(params: JsonRecord) {
  assertNotGated();
  const waitMs = Math.max(500, Math.min(20_000, numVal(params['waitMs']) ?? 8_000));
  const deadline = Date.now() + waitMs;
  let textarea: HTMLTextAreaElement | null = null;
  while (Date.now() < deadline) {
    assertNotGated();
    textarea = document.querySelector<HTMLTextAreaElement>(PROMPT_TEXTAREA_SEL);
    if (textarea && !textarea.disabled) break;
    await sleep(200);
  }
  assertNotGated();
  if (hasVisibleStudioLoginControl()) {
    throw new StudioWorkerError(
      'LOGIN_REQUIRED',
      '检测到 Google 登录按钮，请在该 Chrome 配置文件中登录 Google 账号后重试。',
    );
  }
  const googleEmail = readGoogleEmail();
  const currentModelId = readCurrentModelId();
  if (!textarea || textarea.disabled) {
    const dialogText = norm(
      document.querySelector<HTMLElement>('mat-dialog-container, .cdk-overlay-container')
        ?.textContent,
    );
    const hasTerms = /terms of service|privacy|consent|i accept|服务条款|同意并继续/i.test(
      `${dialogText} ${(document.body?.innerText || '').slice(0, 1500)}`,
    );
    return {
      ok: true,
      ready: false,
      googleEmail,
      currentModelId,
      url: window.location.href,
      reason: hasTerms
        ? 'AI Studio 需要先确认服务条款后才能使用'
        : 'AI Studio 提示词输入框尚未就绪或不可用',
    };
  }
  return { ok: true, ready: true, googleEmail, currentModelId, url: window.location.href };
}

async function handleDiscoverModels() {
  assertNotGated();
  await waitFor(15_000, 'AI Studio 提示词输入框尚未就绪', () =>
    Boolean(document.querySelector(PROMPT_TEXTAREA_SEL)),
  );
  const googleEmail = readGoogleEmail();
  await openModelSelectorDialog();
  try {
    let discovered = scrapeModelsFromDialog();
    if (!discovered) {
      await selectModelCategory(['Gemini', 'All']);
      discovered = scrapeModelsFromDialog();
    }
    if (!discovered) {
      await selectModelCategory(['All', 'Gemini']);
      discovered = await waitFor(8_000, 'AI Studio 模型列表尚未加载', scrapeModelsFromDialog);
    }
    return { ...discovered, ...(googleEmail ? { googleEmail } : {}) };
  } finally {
    closeModelSelectorDialog();
  }
}

const MEDIA_CONTAINER_SEL = 'ms-prompt-media [data-test-id="prompt-media-container"]';
const MEDIA_REMOVE_BTN_SEL = 'ms-prompt-media button[aria-label="Remove media"]';
const MEDIA_LOADED_IMG_SEL = 'ms-prompt-image img.loaded-image';
const MEDIA_TOKEN_COUNT_SEL = 'ms-token-status [data-test-id="token-count"]';
const MEDIA_SPINNER_SEL =
  'ms-prompt-media mat-spinner, ms-prompt-media mat-progress-spinner, ms-prompt-media mat-progress-bar, ms-prompt-media [role="progressbar"]';

function countAttachedMedia(): number {
  return document.querySelectorAll(MEDIA_CONTAINER_SEL).length;
}

async function clearComposerMedia(timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && countAttachedMedia() > 0) {
    assertNotGated();
    const btns = Array.from(document.querySelectorAll<HTMLButtonElement>(MEDIA_REMOVE_BTN_SEL));
    if (btns.length === 0) break;
    for (const btn of btns) btn.click();
    await sleep(120);
  }
}

async function handleResetChat() {
  assertNotGated();
  await clearComposerMedia(1_500);
  const ta = document.querySelector<HTMLTextAreaElement>(PROMPT_TEXTAREA_SEL);
  const turns = document.querySelectorAll('ms-chat-turn').length;
  const mediaCount = countAttachedMedia();
  const hasTurnError = Boolean(document.querySelector('.model-error, ms-chat-turn [role="alert"]'));
  if (turns === 0 && mediaCount === 0 && !hasTurnError && ta && ta.value.length === 0) {
    lastSubmittedPrevTurnCount = 0;
    return { ok: true, reset: true, mediaCount: 0 };
  }
  const btn = document.querySelector<HTMLElement>(
    'a[href="/prompts/new_chat"], button[aria-label*="New chat" i], button[aria-label*="新对话"]',
  );
  if (!btn) return { ok: true, reset: false, mediaCount };
  btn.click();
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    assertNotGated();
    const curTa = document.querySelector<HTMLTextAreaElement>(PROMPT_TEXTAREA_SEL);
    const curMedia = countAttachedMedia();
    if (
      document.querySelectorAll('ms-chat-turn').length === 0 &&
      curMedia === 0 &&
      curTa &&
      curTa.value.length === 0
    ) {
      lastSubmittedPrevTurnCount = 0;
      return { ok: true, reset: true, mediaCount: 0 };
    }
    if (curMedia > 0) {
      for (const rmBtn of Array.from(
        document.querySelectorAll<HTMLButtonElement>(MEDIA_REMOVE_BTN_SEL),
      )) {
        rmBtn.click();
      }
    }
    await sleep(150);
  }
  return { ok: true, reset: false, mediaCount: countAttachedMedia() };
}

interface ImageAttachmentInput {
  readonly base64: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly stampLabel?: string;
}

function parseImageAttachments(raw: unknown): ImageAttachmentInput[] {
  if (!Array.isArray(raw)) return [];
  const out: ImageAttachmentInput[] = [];
  for (const item of raw) {
    const rec = asRec(item);
    const base64 = strVal(rec['base64']).trim();
    const mimeType = strVal(rec['mimeType']).trim() || 'image/jpeg';
    const fileName = strVal(rec['fileName']).trim() || `image_${out.length + 1}.jpg`;
    const stampLabel = strVal(rec['stampLabel']).trim();
    if (base64) {
      out.push({ base64, mimeType, fileName, ...(stampLabel ? { stampLabel } : {}) });
    }
  }
  return out;
}

function base64ToFile(att: ImageAttachmentInput): File {
  const bin = atob(att.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new File([bytes], att.fileName, { type: att.mimeType });
}

async function prepareImageFileForStudio(att: ImageAttachmentInput): Promise<File> {
  const rawFile = base64ToFile(att);
  const needsFormatConvert = !/^image\/(?:jpeg|jpg|png)$/i.test(att.mimeType);
  const needsStamp = Boolean(att.stampLabel);
  const needsResize = rawFile.size > 1_200_000;
  if (!needsFormatConvert && !needsStamp && !needsResize) {
    return rawFile;
  }
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return rawFile;
  }
  try {
    const bitmap = await createImageBitmap(rawFile);
    try {
      const maxSide = needsStamp ? 960 : 1280;
      const scale = Math.min(1, maxSide / Math.max(1, bitmap.width, bitmap.height));
      const drawW = Math.max(64, Math.round(bitmap.width * scale));
      const drawH = Math.max(64, Math.round(bitmap.height * scale));
      const headerH = needsStamp ? 28 : 0;
      const canvas = document.createElement('canvas');
      canvas.width = drawW;
      canvas.height = drawH + headerH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return rawFile;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, headerH, drawW, drawH);
      ctx.drawImage(bitmap, 0, headerH, drawW, drawH);

      if (needsStamp && att.stampLabel) {
        ctx.fillStyle = '#111114';
        ctx.fillRect(0, 0, drawW, headerH);
        ctx.fillStyle = '#fef08a';
        ctx.font = 'bold 16px sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(att.stampLabel, 10, Math.round(headerH / 2) + 1);
      }

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85),
      );
      if (!blob || blob.size === 0) return rawFile;
      const safeName = att.fileName.replace(/\.[^.]+$/, '') + '.jpg';
      return new File([blob], safeName, { type: 'image/jpeg' });
    } finally {
      bitmap.close();
    }
  } catch {
    return rawFile;
  }
}

function dispatchSingleFilePaste(textarea: HTMLTextAreaElement, file: File): boolean {
  const dt = new DataTransfer();
  dt.items.add(file);
  textarea.click();
  textarea.focus();
  const evt = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  });
  return textarea.dispatchEvent(evt);
}

function dispatchSingleFileDrop(textarea: HTMLTextAreaElement, file: File): boolean {
  const target =
    textarea.closest<HTMLElement>(
      'ms-prompt-box, ms-prompt-input-wrapper, .prompt-box-container, .prompt-input-wrapper',
    ) ?? textarea;
  try {
    const dt = new DataTransfer();
    dt.items.add(file);
    for (const type of ['dragenter', 'dragover', 'drop'] as const) {
      const evt = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      target.dispatchEvent(evt);
    }
    return true;
  } catch {
    return false;
  }
}

const MEDIA_RIGHTS_DIALOG_RE =
  /start creating with media|necessary rights to any images|images of minors|上传的任何图片|拥有必要权限|开始使用媒体/i;
const MEDIA_RIGHTS_CONFIRM_RE =
  /^(?:i\s*acknowledge|acknowledge|i\s*agree|agree|accept|i\s*accept|continue|got\s*it|ok|confirm|同意|同意并继续|我同意|我已知晓|确认|继续|知道了)$/i;
const MEDIA_RIGHTS_CANCEL_RE = /^(?:cancel|close|decline|dismiss|取消|关闭|拒绝)$/i;

async function dismissFirstTimeMediaUploadDialog(): Promise<boolean> {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('mat-dialog-container'));
  const targetDialog = dialogs.find((d) => MEDIA_RIGHTS_DIALOG_RE.test(norm(d.textContent)));
  if (!targetDialog) return false;

  for (const cb of Array.from(
    targetDialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  )) {
    if (!cb.checked && !cb.disabled) {
      cb.click();
      await sleep(120);
    }
  }

  const buttons = Array.from(targetDialog.querySelectorAll<HTMLButtonElement>('button')).filter(
    (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true',
  );
  const confirmBtn =
    buttons.find((b) => MEDIA_RIGHTS_CONFIRM_RE.test(norm(b.textContent))) ??
    buttons.find((b) => {
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label'));
      if (!txt || MEDIA_RIGHTS_CANCEL_RE.test(txt) || MEDIA_RIGHTS_CANCEL_RE.test(aria)) {
        return false;
      }
      return (
        b.classList.contains('mat-primary') ||
        b.classList.contains('mdc-button--unelevated') ||
        b.classList.contains('mdc-button--raised') ||
        b.hasAttribute('mat-flat-button') ||
        b.getAttribute('type') === 'submit'
      );
    }) ??
    buttons.find((b) => {
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label'));
      return (
        Boolean(txt) && !MEDIA_RIGHTS_CANCEL_RE.test(txt) && !MEDIA_RIGHTS_CANCEL_RE.test(aria)
      );
    });

  if (!confirmBtn) return false;
  confirmBtn.click();

  const closeDeadline = Date.now() + 3_000;
  while (Date.now() < closeDeadline) {
    if (!document.body.contains(targetDialog)) break;
    await sleep(120);
  }
  await sleep(300);
  return true;
}

function collectMediaAttachDiagnostics(textarea: HTMLTextAreaElement): string {
  const dialogs = norm(
    document.querySelector<HTMLElement>('mat-dialog-container, .cdk-overlay-container')
      ?.textContent,
  ).slice(0, 140);
  const mediaTags = document.querySelectorAll(
    'ms-prompt-media, ms-prompt-image, [data-test-id*="media"], [data-test-id*="image"]',
  ).length;
  const imgCount = document.querySelectorAll('ms-prompt-box img, ms-prompt-media img').length;
  const fileInputs = document.querySelectorAll('input[type="file"]').length;
  return `vis=${document.visibilityState},taDisabled=${textarea.disabled},mediaTags=${mediaTags},imgs=${imgCount},fileInputs=${fileInputs},dialog="${dialogs}"`;
}

function tryAttachFileViaInput(file: File): boolean {
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
  const target = inputs.find((inp) => /image|\*/i.test(inp.accept || '*')) ?? inputs[0] ?? null;
  if (!target) return false;
  try {
    const dt = new DataTransfer();
    dt.items.add(file);
    Object.defineProperty(target, 'files', { value: dt.files, configurable: true });
    target.dispatchEvent(new Event('change', { bubbles: true }));
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

async function attachImagesViaPaste(
  textarea: HTMLTextAreaElement,
  images: readonly ImageAttachmentInput[],
  timeoutMs = 25_000,
): Promise<number> {
  if (images.length === 0) return 0;
  const before = countAttachedMedia();
  if (before > 0) {
    throw new StudioWorkerError(
      'RESET_CHAT_REQUIRED',
      `AI Studio 输入框仍残留 ${before} 个旧素材，拒绝继续粘贴以防串图`,
    );
  }

  const preparedFiles: File[] = [];
  for (const img of images) {
    preparedFiles.push(await prepareImageFileForStudio(img));
  }

  // Strictly sequential 1-by-1 paste guarantees deterministic attachment ordering!
  const expected = preparedFiles.length;
  const totalDeadline = Date.now() + Math.max(timeoutMs, expected * 10_000);
  for (let i = 0; i < expected; i += 1) {
    assertNotGated();
    const file = preparedFiles[i];
    if (!file) continue;
    const targetCount = i + 1;
    dispatchSingleFilePaste(textarea, file);

    let mounted = false;
    const stepDeadline = Math.min(totalDeadline, Date.now() + 4_500);
    while (Date.now() < stepDeadline) {
      assertNotGated();
      if (countAttachedMedia() >= targetCount) {
        mounted = true;
        break;
      }
      if (await dismissFirstTimeMediaUploadDialog()) {
        // Give AI Studio a moment to attach the pending pasted file; if not, re-paste right away
        await sleep(800);
        if (countAttachedMedia() >= targetCount) {
          mounted = true;
          break;
        }
        dispatchSingleFilePaste(textarea, file);
      }
      await sleep(140);
    }

    if (!mounted && Date.now() < totalDeadline) {
      // Retry once: clear stray overlay, re-focus textarea, retry paste, then drop, then file input
      document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
      await sleep(180);
      dispatchSingleFilePaste(textarea, file);
      const retryDeadline = Math.min(totalDeadline, Date.now() + 2_500);
      while (Date.now() < retryDeadline) {
        assertNotGated();
        if (countAttachedMedia() >= targetCount) {
          mounted = true;
          break;
        }
        await sleep(160);
      }
      if (!mounted && dispatchSingleFileDrop(textarea, file)) {
        const dropDeadline = Math.min(totalDeadline, Date.now() + 3_000);
        while (Date.now() < dropDeadline) {
          assertNotGated();
          if (countAttachedMedia() >= targetCount) {
            mounted = true;
            break;
          }
          await sleep(160);
        }
      }
      if (!mounted && tryAttachFileViaInput(file)) {
        const inputDeadline = Math.min(totalDeadline, Date.now() + 2_500);
        while (Date.now() < inputDeadline) {
          assertNotGated();
          if (countAttachedMedia() >= targetCount) {
            mounted = true;
            break;
          }
          await sleep(160);
        }
      }
    }

    if (!mounted) {
      throw new StudioWorkerError(
        'IMAGE_ATTACH_FAILED',
        `AI Studio 第 ${i + 1}/${expected} 张图片粘贴未挂载（当前 ${countAttachedMedia()} 张；${collectMediaAttachDiagnostics(textarea)}）`,
      );
    }
  }

  while (Date.now() < totalDeadline) {
    assertNotGated();
    const containers = Array.from(document.querySelectorAll<HTMLElement>(MEDIA_CONTAINER_SEL));
    const spinners = document.querySelectorAll(MEDIA_SPINNER_SEL).length;
    if (containers.length >= expected && spinners === 0) {
      let readyCount = 0;
      for (const container of containers) {
        const imgEl = container.querySelector<HTMLImageElement>(MEDIA_LOADED_IMG_SEL);
        const loaded = Boolean(imgEl && imgEl.complete && imgEl.naturalWidth > 0);
        const tokText = norm(
          container.querySelector<HTMLElement>(MEDIA_TOKEN_COUNT_SEL)?.textContent,
        );
        if (loaded && tokText.length > 0) readyCount += 1;
      }
      if (readyCount === expected && containers.length === expected) {
        return expected;
      }
    }
    await sleep(250);
  }
  throw new StudioWorkerError(
    'IMAGE_ATTACH_FAILED',
    `AI Studio 图片上传未在 ${Math.round(Math.max(timeoutMs, expected * 10_000) / 1000)}s 内就绪（预期 ${expected} 张，实际 ${countAttachedMedia()} 张）`,
  );
}

async function handleSubmitPrompt(params: JsonRecord) {
  assertNotGated();
  const prompt = strVal(params['prompt']);
  if (!prompt) throw new StudioWorkerError('INVALID_PARAMS', 'submitPrompt 缺少 prompt');
  const modelId = strVal(params['modelId']).trim();
  const thinkingLevel = strVal(params['thinkingLevel']).trim();
  const temperature = numVal(params['temperature']);
  const resetChat = params['resetChat'] !== false;
  const images = parseImageAttachments(params['images']);

  await waitFor(15_000, 'AI Studio 提示词输入框尚未就绪', () =>
    Boolean(document.querySelector(PROMPT_TEXTAREA_SEL)),
  );
  if (resetChat) {
    const resetRes = await handleResetChat();
    if (
      !resetRes.reset ||
      resetRes.mediaCount > 0 ||
      document.querySelector('.model-error, ms-chat-turn [role="alert"]')
    ) {
      throw new StudioWorkerError('RESET_CHAT_REQUIRED', 'AI Studio 需要重新导航到新对话页');
    }
  } else if (images.length > 0 && countAttachedMedia() > 0) {
    await clearComposerMedia(1_500);
    if (countAttachedMedia() > 0) {
      throw new StudioWorkerError('RESET_CHAT_REQUIRED', 'AI Studio 输入框仍残留旧素材');
    }
  }
  if (modelId) await ensureModel(modelId);
  let thinkingSelection: AdaptiveThinkingSelection | null = null;
  if (thinkingLevel || temperature !== undefined) {
    thinkingSelection = await ensureThinkingAndSearch(thinkingLevel || 'Low', temperature);
  }
  const previousTurnCount = document.querySelectorAll(
    'ms-chat-turn .chat-turn-container.model',
  ).length;
  document.querySelector<HTMLElement>('.cdk-overlay-backdrop')?.click();
  if (images.length > 0) {
    await sleep(220);
  }
  const textarea = document.querySelector<HTMLTextAreaElement>(PROMPT_TEXTAREA_SEL);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (!textarea || !setter) {
    throw new StudioWorkerError('BUSINESS_ERROR', '无法写入 AI Studio 提示词输入框');
  }
  let attachedImageCount = 0;
  if (images.length > 0) {
    attachedImageCount = await attachImagesViaPaste(
      textarea,
      images,
      Math.max(25_000, images.length * 10_000),
    );
  }
  textarea.focus();
  setter.call(textarea, prompt);
  textarea.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }),
  );
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(250);
  await waitFor(12_000, 'AI Studio 运行按钮没有启用', () => {
    const btn = findRunButton();
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    btn.click();
    return true;
  });
  lastSubmittedPrevTurnCount = previousTurnCount;
  return {
    ok: true,
    previousTurnCount,
    attachedImageCount,
    submittedAtMs: Date.now(),
    ...(thinkingSelection?.actualThinkingLevel
      ? { actualThinkingLevel: thinkingSelection.actualThinkingLevel }
      : {}),
    ...(thinkingSelection?.thinkingFallbackUsed ? { thinkingFallbackUsed: true } : {}),
  };
}

const GLOBAL_ERROR_SNACKBAR_RE =
  /quota|rate\s*limit|too\s*many\s*requests|resource\s*has\s*been\s*exhausted|daily\s*limit|reached\s*your.*limit|internal\s*error|failed\s*to\s*generate|unable\s*to\s*process|permission\s*denied|content\s*blocked|配额|额度|请求过多|速率限制|内部错误/i;

function readGlobalStudioErrorBanner(): string {
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>(
      'mat-snack-bar-container, .mat-mdc-snack-bar-container, .cdk-overlay-container [role="alert"], .error-toast',
    ),
  )) {
    const txt = norm(el.textContent);
    if (txt && GLOBAL_ERROR_SNACKBAR_RE.test(txt)) {
      return txt.slice(0, 300);
    }
  }
  return '';
}

function handlePollResponse(params: JsonRecord) {
  assertNotGated();
  const prevCount = numVal(params['previousTurnCount']) ?? lastSubmittedPrevTurnCount;
  const turns = Array.from(
    document.querySelectorAll<HTMLElement>('ms-chat-turn .chat-turn-container.model'),
  );
  const turn = turns.length > prevCount ? turns[turns.length - 1] : undefined;
  const stopActive = isStopButtonActive();
  const globalErrorText = readGlobalStudioErrorBanner();
  if (!turn) {
    return {
      generating: !globalErrorText,
      hasTurn: false,
      responseText: '',
      errorText: globalErrorText,
      rendered: false,
      hasTurnActions: false,
      stopActive,
      visibilityState: document.visibilityState,
    };
  }
  const errorText =
    norm(turn.querySelector<HTMLElement>('.model-error, [role="alert"]')?.textContent) ||
    globalErrorText;
  const outerTurn = turn.closest('ms-chat-turn') ?? turn;
  turn.scrollIntoView({ block: 'end' });
  const rawChunkNodes = Array.from(
    outerTurn.querySelectorAll<HTMLElement>('ms-text-chunk, ms-code-block pre, ms-code-block code'),
  ).filter((el) => !el.closest('ms-thought-chunk, .thought-container'));
  const chunkNodeSet = new Set<HTMLElement>(rawChunkNodes);
  const chunkNodes = rawChunkNodes.filter((el) => {
    let parent = el.parentElement;
    while (parent && parent !== outerTurn) {
      if (chunkNodeSet.has(parent)) return false;
      parent = parent.parentElement;
    }
    return true;
  });
  let responseText = chunkNodes
    .map((el) => walkTurnText(el))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!responseText) {
    const turnContentEl = turn.querySelector<HTMLElement>('.turn-content');
    if (turnContentEl) {
      responseText = walkTurnText(turnContentEl);
      if (!responseText && !turnContentEl.querySelector('ms-thought-chunk')) {
        responseText = (turnContentEl.textContent ?? '').trim();
      }
    }
  }
  if (!responseText) responseText = walkTurnText(outerTurn);
  const rendered = turn.classList.contains('render');
  // NOTE: `ms-chat-turn-options` ("Open options") mounts at t=0 WHILE still streaming;
  // only feedback/copy/rerun buttons appear after streaming actually finishes.
  const hasTurnActions = Boolean(
    outerTurn.querySelector(
      'button[aria-label*="Good response" i], button[aria-label*="Bad response" i], button[aria-label*="Copy" i], button[aria-label*="Rerun" i], ms-feedback-button',
    ),
  );
  const generating = !errorText && (stopActive || !(rendered || hasTurnActions));
  return {
    generating,
    hasTurn: true,
    responseText,
    errorText,
    rendered,
    hasTurnActions,
    stopActive,
    visibilityState: document.visibilityState,
    rawOuterText: (outerTurn.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    turnContentHtml: (turn.querySelector('.turn-content')?.innerHTML ?? '').slice(0, 300),
  };
}

async function call(method: string, rawParams?: unknown): Promise<unknown> {
  const params = asRec(rawParams);
  switch (method) {
    case 'ping':
      return {
        ok: true,
        url: window.location.href,
        title: document.title,
        readyState: document.readyState,
      };
    case 'checkReady':
      return handleCheckReady(params);
    case 'discoverModels':
      return handleDiscoverModels();
    case 'submitPrompt':
      return handleSubmitPrompt(params);
    case 'pollResponse':
      return handlePollResponse(params);
    case 'resetChat':
      return handleResetChat();
    default:
      throw new StudioWorkerError('UNKNOWN_METHOD', `Unsupported studio worker method: ${method}`);
  }
}

const win = window as WindowWithWorkers;
win.__WB_WORKERS__ = win.__WB_WORKERS__ || {};
win.__WB_WORKERS__[WORKER_KEY] = { version: WORKER_VERSION, call };
