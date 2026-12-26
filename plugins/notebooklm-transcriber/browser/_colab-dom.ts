import {
  type WindowWithWorkers,
  WorkerError,
  hasSignedInGoogleAccount,
  hasVisibleGoogleLoginControl,
  isElementVisible,
  sleep,
  walkShadowRoots,
} from './_common.js';

const COLAB_DIALOG_SEL =
  'mwc-dialog, md-dialog, colab-dialog, paper-dialog, [role="dialog"], dialog';
const COLAB_LOGIN_DIALOG_RE =
  /sign\s*in|you must be signed in|请登录|需要登录|登录即可运行|登录以继续/i;
const COLAB_CAPTCHA_DIALOG_RE = /recaptcha|captcha|verify you are human|人机|验证码/i;
const COLAB_QUOTA_DIALOG_RE =
  /too many sessions|manage sessions|会话过多|活跃会话|terminate other sessions/i;
const COLAB_RUNNING_BTN_RE = /interrupt|stop|停止|中断|executing|running/i;

interface MonacoModelLike {
  getLanguageId?: () => string;
  setValue?: (value: string) => void;
  getValue?: () => string;
}

interface MonacoEditorLike {
  hasTextFocus?: () => boolean;
  focus?: () => void;
  getDomNode?: () => HTMLElement | null;
  getModel?: () => MonacoModelLike | null;
}

interface MonacoApiLike {
  editor?: {
    getEditors?: () => MonacoEditorLike[];
    getModels?: () => MonacoModelLike[];
  };
}

export interface WindowWithMonaco extends WindowWithWorkers {
  monaco?: MonacoApiLike;
}

export function getMonacoModelCount(): number {
  return (window as WindowWithMonaco).monaco?.editor?.getModels?.()?.length ?? -1;
}

function isDialogOpenOrVisible(dlg: Element): boolean {
  if (!isElementVisible(dlg)) return false;
  if (dlg.matches('mwc-dialog, md-dialog, paper-dialog, dialog')) {
    if (dlg.hasAttribute('open') || dlg.hasAttribute('opened')) return true;
    const innerMdc = dlg.shadowRoot?.querySelector('.mdc-dialog, dialog');
    if (innerMdc) {
      return innerMdc.classList.contains('mdc-dialog--open') || innerMdc.hasAttribute('open');
    }
  }
  return true;
}

function readDeepDialogText(dlg: Element): string {
  const chunks: string[] = [];
  walkShadowRoots(dlg, (scope) => {
    const txt = (scope as { textContent?: string | null }).textContent ?? '';
    if (txt) chunks.push(txt);
  });
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

export function detectColabLoginRequired(): void {
  if (window.location.href.toLowerCase().includes('accounts.google.com')) {
    throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / Colab 账号');
  }
  if (!hasSignedInGoogleAccount() && hasVisibleGoogleLoginControl(true)) {
    throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / Colab 账号');
  }
  const hasLoginDialog = walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      if (COLAB_LOGIN_DIALOG_RE.test(readDeepDialogText(dlg))) {
        return true;
      }
    }
    return false;
  });
  if (hasLoginDialog) {
    throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / Colab 账号');
  }
}

export function dismissRunAnywayDialogs(): void {
  const btnSel =
    'button, mwc-button, md-text-button, md-filled-button, paper-button, [role="button"]';
  const dlgSel = 'mwc-dialog, md-dialog, colab-dialog, paper-dialog, [role="dialog"]';
  const walkBtns = (root: ParentNode): void => {
    for (const btn of Array.from(root.querySelectorAll<HTMLElement>(btnSel))) {
      if (/^(run anyway|仍然运行|仍要运行)$/i.test((btn.textContent ?? '').trim())) {
        btn.click();
      }
    }
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
      if (el.shadowRoot) walkBtns(el.shadowRoot);
    }
  };
  const scan = (root: ParentNode): void => {
    for (const dlg of Array.from(root.querySelectorAll<HTMLElement>(dlgSel))) {
      walkBtns(dlg);
      if (dlg.shadowRoot) walkBtns(dlg.shadowRoot);
    }
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
      if (el.shadowRoot) scan(el.shadowRoot);
    }
  };
  scan(document);
}

export function findTargetCodeCell(): HTMLElement | null {
  for (const cell of Array.from(document.querySelectorAll<HTMLElement>('.cell.code'))) {
    if (cell.querySelector('colab-run-button')) return cell;
  }
  for (const cell of Array.from(document.querySelectorAll<HTMLElement>('.cell'))) {
    if (cell.querySelector('colab-run-button')) return cell;
  }
  return (
    document
      .querySelector<HTMLElement>('colab-run-button')
      ?.closest<HTMLElement>('.cell.code, .cell') ??
    document.querySelector<HTMLElement>('.cell.code')
  );
}

export const findRunButton = (cell?: Element | null): HTMLElement | null => {
  const scope: ParentNode = cell ?? findTargetCodeCell() ?? document;
  const host =
    scope.querySelector<HTMLElement>('colab-run-button') ??
    document.querySelector<HTMLElement>('colab-run-button');
  return host ? (host.shadowRoot?.querySelector<HTMLElement>('button') ?? host) : null;
};

export function isRunButtonRunning(btn: HTMLElement): boolean {
  const host = btn.closest<HTMLElement>('colab-run-button');
  const targets = host && host !== btn ? [btn, host] : [btn];
  for (const el of targets) {
    const parts = [
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('title') ?? '',
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('status') ?? '',
      el.getAttribute('execution-state') ?? '',
      el.hasAttribute('running') ? 'running' : '',
      el.hasAttribute('executing') ? 'executing' : '',
    ];
    if (COLAB_RUNNING_BTN_RE.test(parts.join(' '))) return true;
  }
  return false;
}

export function detectColabBlockingDialog(): { code: string; message: string } | null {
  let hit: { code: string; message: string } | null = null;
  walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      const txt = readDeepDialogText(dlg);
      if (!txt) continue;
      if (COLAB_CAPTCHA_DIALOG_RE.test(txt)) {
        hit = {
          code: 'VERIFICATION_REQUIRED',
          message: 'Colab 触发人机校验，请人工完成后重试',
        };
        return true;
      }
      if (COLAB_QUOTA_DIALOG_RE.test(txt)) {
        hit = {
          code: 'QUOTA_FULL',
          message: 'Colab 并发会话数已达上限，请先释放其他 Colab 会话后重试',
        };
        return true;
      }
    }
    return false;
  });
  return hit;
}

export function readColabDiagnosticsSummary(): string {
  const iframeCount = document.querySelectorAll('iframe').length;
  const dialogs: string[] = [];
  walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      const txt = readDeepDialogText(dlg).slice(0, 80);
      if (txt) dialogs.push(txt);
    }
    return false;
  });
  const runBtn = findRunButton();
  const runBtnSummary = runBtn
    ? `${runBtn.getAttribute('aria-label') || runBtn.textContent?.trim() || 'present'}${isRunButtonRunning(runBtn) ? '[running]' : '[idle]'}`
    : 'missing';
  return `iframes=${iframeCount}, dialogs=[${dialogs.join('; ')}], runBtn=${runBtnSummary}`;
}

export async function waitForColabEditor(
  timeoutMs: number,
  assertAllowed: () => void,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assertAllowed();
    detectColabLoginRequired();
    const cell = findTargetCodeCell();
    const scope: ParentNode = cell ?? document;
    const monacoReady = getMonacoModelCount() > 0 && Boolean(scope.querySelector('.monaco-editor'));
    const domEditor = scope.querySelector(
      '.monaco-editor textarea.inputarea, .monaco-editor textarea, .monaco-editor .inputarea, .monaco-editor [contenteditable="true"]',
    );
    if (findRunButton(cell) && (monacoReady || domEditor)) return;
    await sleep(250);
  }
  throw new WorkerError('COLAB_EDITOR_NOT_FOUND', '未在 Colab 页面检测到代码编辑器或运行按钮');
}

function focusCellMonacoEditor(cell: HTMLElement | null): {
  monacoRoot: HTMLElement | null;
  inputEl: HTMLElement | null;
} {
  const scope: ParentNode = cell ?? document;
  const monacoRoot = scope.querySelector<HTMLElement>('.monaco-editor');
  if (monacoRoot) {
    monacoRoot.scrollIntoView?.({ block: 'nearest' });
    const viewLines = monacoRoot.querySelector<HTMLElement>('.view-lines') ?? monacoRoot;
    viewLines.click();
  }
  const inputEl =
    (monacoRoot ?? scope).querySelector<HTMLElement>(
      'textarea.inputarea, textarea, .inputarea, [contenteditable="true"]',
    ) ?? null;
  inputEl?.focus();
  return { monacoRoot, inputEl };
}

export function injectColabCode(
  code: string,
  marker: string,
): { method: string; len: number; injectMs: number } {
  const t0 = performance.now();
  const verifyText = marker || code.slice(0, 64);
  const cell = findTargetCodeCell();
  const { monacoRoot, inputEl } = focusCellMonacoEditor(cell);

  try {
    const api = (window as WindowWithMonaco).monaco?.editor;
    const editors = api?.getEditors?.() ?? [];
    const cellEditor =
      (cell
        ? editors.find((ed) => {
            const dom = ed.getDomNode?.();
            return Boolean(dom && cell.contains(dom));
          })
        : undefined) ??
      (monacoRoot
        ? editors.find((ed) => {
            const dom = ed.getDomNode?.();
            return Boolean(dom && (dom === monacoRoot || monacoRoot.contains(dom)));
          })
        : undefined) ??
      editors.find((ed) => ed.hasTextFocus?.());
    cellEditor?.focus?.();
    const models = api?.getModels?.() ?? [];
    const model =
      cellEditor?.getModel?.() ??
      models.find((m) => m.getLanguageId?.() === 'python') ??
      models[0] ??
      null;
    if (model?.setValue) {
      model.setValue(code);
      const val = model.getValue?.() ?? code;
      if (!verifyText || val.includes(verifyText)) {
        return {
          method: 'monaco_model_setValue',
          len: val.length,
          injectMs: Math.round((performance.now() - t0) * 100) / 100,
        };
      }
    }
  } catch {
    // Fall through to DOM injection fallback
  }

  const scope: ParentNode = monacoRoot ?? cell ?? document;
  const editor =
    inputEl ??
    scope.querySelector<HTMLElement>(
      '.monaco-editor textarea.inputarea, .monaco-editor textarea, .monaco-editor .inputarea, .monaco-editor [contenteditable="true"]',
    );
  if (!editor) {
    throw new WorkerError('COLAB_SCRIPT_WRITE_FAILED', '未找到 Colab Monaco 编辑器 DOM 节点');
  }
  const editorWrap = editor.closest<HTMLElement>('.monaco-editor');
  (editorWrap?.querySelector<HTMLElement>('.view-lines') ?? editorWrap)?.click();
  editor.focus();
  if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) editor.select();
  else document.execCommand('selectAll', false);
  let inserted = document.execCommand('insertText', false, code);
  if (!inserted) {
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', code);
      inserted = editor.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    } catch {
      inserted = false;
    }
  }
  if (!inserted) throw new WorkerError('COLAB_SCRIPT_WRITE_FAILED', 'DOM 兜底写入 Colab 脚本失败');
  return {
    method: 'dom_insert_or_paste',
    len: code.length,
    injectMs: Math.round((performance.now() - t0) * 100) / 100,
  };
}
