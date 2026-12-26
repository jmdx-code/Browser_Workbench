import {
  type JsonRecord,
  type WindowWithWorkers,
  WorkerError,
  asRecord,
  assertGooglePageAllowed,
  numVal,
  pingResult,
  readGoogleEmailFromPage,
  registerPageWorker,
  sleep,
  strVal,
} from './_common.js';

const WORKER_KEY = 'notebooklm-transcriber--notebook';
const WORKER_VERSION = '1.0.0';
const NOTEBOOK_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_BL = 'boq_labs-tailwind-frontend_20260101.00_p0';

let reqCounter = 100000 + Math.floor(Math.random() * 50000);
const nextReqId = (): number => (reqCounter += 1000);
const assertNotebookAllowed = (): void => assertGooglePageAllowed('NotebookLM', 'notebook');

function parseNotebookIdFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'notebooklm.google.com' && host !== 'notebook.google.com') return '';
    const candidate = /\/notebook\/([a-zA-Z0-9_-]+)/.exec(parsed.pathname)?.[1] ?? '';
    return NOTEBOOK_ID_RE.test(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

function readWizSnapshot() {
  const wiz = (window as WindowWithWorkers).WIZ_global_data ?? {};
  const rawSid = wiz['FdrFJe'];
  const rawAuthUser = wiz['qDCSke'];
  return {
    at: typeof wiz['SNlM0e'] === 'string' ? wiz['SNlM0e'] : '',
    bl: typeof wiz['cfb2h'] === 'string' && wiz['cfb2h'] ? wiz['cfb2h'] : DEFAULT_BL,
    sid: rawSid !== undefined && rawSid !== null ? String(rawSid) : '',
    authUser: rawAuthUser !== undefined && rawAuthUser !== null ? String(rawAuthUser) : '0',
    hl:
      typeof wiz['QrtxK'] === 'string' && wiz['QrtxK']
        ? wiz['QrtxK']
        : document.documentElement.lang || 'zh-CN',
    email: readGoogleEmailFromPage(),
  };
}

function countDomSources(): number {
  const notExternal = (el: Element): boolean =>
    !el.closest('#nlm-video-translation-helper, .nr-panel');
  const primary = Array.from(document.querySelectorAll('.single-source-container')).filter(
    notExternal,
  );
  if (primary.length > 0) return primary.length;
  return Array.from(document.querySelectorAll('[data-source-id], .source-item-container')).filter(
    notExternal,
  ).length;
}

function extractCreatedSourceId(rawText: string, rpcId: string): string {
  const trimmed = rawText.trimStart();
  const body = trimmed.startsWith(")]}'")
    ? trimmed.slice(Math.max(0, trimmed.indexOf('\n') + 1))
    : trimmed;
  let wrbData: unknown = null;
  for (const line of body.split('\n')) {
    const clean = line.trim();
    if (!clean || /^[0-9]+$/.test(clean) || (!clean.startsWith('[') && !clean.startsWith('{'))) {
      continue;
    }
    try {
      const chunk: unknown = JSON.parse(clean);
      if (!Array.isArray(chunk)) continue;
      for (const item of chunk) {
        if (
          Array.isArray(item) &&
          item[0] === 'wrb.fr' &&
          item[1] === rpcId &&
          typeof item[2] === 'string'
        ) {
          try {
            wrbData = JSON.parse(item[2]) as unknown;
          } catch {
            wrbData = item[2];
          }
          break;
        }
      }
      if (wrbData !== null) break;
    } catch {
      // Ignore partial chunk lines
    }
  }
  const walk = (node: unknown, depth: number): string => {
    if (depth > 8 || node === null || node === undefined) return '';
    if (typeof node === 'string') return UUID_RE.test(node) ? node : '';
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = walk(child, depth + 1);
        if (hit) return hit;
      }
    }
    return '';
  };
  return walk(wrbData, 0);
}

async function handleReadContext(params: JsonRecord) {
  assertNotebookAllowed();
  const waitMs = Math.max(0, Math.min(30_000, numVal(params['waitForTokenMs'], 8000)));
  let wiz = readWizSnapshot();
  const deadline = Date.now() + waitMs;
  const noAuthGraceDeadline = Date.now() + Math.min(waitMs, 1500);
  while (!wiz.at && Date.now() < deadline) {
    if (
      document.readyState === 'complete' &&
      !wiz.email &&
      (Boolean((window as WindowWithWorkers).WIZ_global_data) || Date.now() >= noAuthGraceDeadline)
    ) {
      throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / NotebookLM 账号');
    }
    await sleep(250);
    assertNotebookAllowed();
    wiz = readWizSnapshot();
  }
  if (!wiz.at && !wiz.email) {
    throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / NotebookLM 账号');
  }
  if (params['requireToken'] === true && !wiz.at) {
    throw new WorkerError(
      'NOTEBOOK_CONTEXT_MISSING',
      '未读取到 NotebookLM SNlM0e 会话令牌，请确认笔记本链接有效且已登录',
    );
  }
  return {
    ok: true,
    url: window.location.href,
    title: document.title,
    notebookId: parseNotebookIdFromUrl(window.location.href),
    ...wiz,
    domSourceCount: countDomSources(),
  };
}

function tryClickNotebookTarget(preferredId: string): boolean {
  const links = Array.from(document.querySelectorAll<HTMLElement>('a[href*="/notebook/"]'));
  const targetLink =
    (preferredId
      ? links.find((el) => (el.getAttribute('href') ?? '').includes(`/notebook/${preferredId}`))
      : undefined) ??
    links.find((el) => /\/notebook\/[a-zA-Z0-9_-]{8,}/.test(el.getAttribute('href') ?? ''));
  if (targetLink) {
    targetLink.click();
    return true;
  }
  const cards = Array.from(
    document.querySelectorAll<HTMLElement>('.project-button, project-button, [data-project-id]'),
  );
  const targetCard =
    (preferredId
      ? cards.find((el) => el.getAttribute('data-project-id') === preferredId)
      : undefined) ??
    cards.find((el) => NOTEBOOK_ID_RE.test(el.getAttribute('data-project-id') ?? ''));
  if (targetCard) {
    targetCard.click();
    return true;
  }
  return false;
}

function tryClickCreateNotebook(): boolean {
  const createBtn = Array.from(
    document.querySelectorAll<HTMLElement>('button, [role="button"]'),
  ).find((el) =>
    /create\s*(?:new\s*)?notebook|new\s*notebook|create\s*new|新建笔记本|创建笔记本|新建/i.test(
      `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`.trim(),
    ),
  );
  const target =
    createBtn ??
    document.querySelector<HTMLElement>(
      '.create-new-button, button.create-button, .project-button, project-button',
    );
  if (!target) return false;
  target.click();
  return true;
}

function hasNotebookHomeTargets(): boolean {
  if (
    document.querySelector(
      'a[href*="/notebook/"], .project-button, project-button, [data-project-id]',
    )
  ) {
    return true;
  }
  return Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]')).some((el) =>
    /create\s*(?:new\s*)?notebook|new\s*notebook|create\s*new|新建笔记本|创建笔记本|新建/i.test(
      `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`.trim(),
    ),
  );
}

async function handleOpenOrCreateNotebook(params: JsonRecord) {
  assertNotebookAllowed();
  const preferredId = strVal(params['preferredNotebookId']).trim();
  const preferCreate = params['preferCreate'] === true;
  const timeoutMs = Math.max(2000, Math.min(60_000, numVal(params['timeoutMs'], 25_000)));
  let clickedOpen = false;
  let clickedCreate = false;
  const deadline = Date.now() + timeoutMs;
  const noAuthGraceDeadline = Date.now() + Math.min(timeoutMs, 1500);

  while (Date.now() < deadline) {
    assertNotebookAllowed();
    const liveId = parseNotebookIdFromUrl(window.location.href);
    if (liveId && (!preferredId || liveId === preferredId)) {
      return { ok: true, notebookId: liveId, url: window.location.href, created: clickedCreate };
    }
    const wiz = readWizSnapshot();
    if (
      document.readyState === 'complete' &&
      !wiz.at &&
      !wiz.email &&
      !hasNotebookHomeTargets() &&
      (Boolean((window as WindowWithWorkers).WIZ_global_data) || Date.now() >= noAuthGraceDeadline)
    ) {
      throw new WorkerError('LOGIN_REQUIRED', '当前浏览器尚未登录 Google / NotebookLM 账号');
    }
    if (!clickedOpen && !preferCreate) clickedOpen = tryClickNotebookTarget(preferredId);
    if (!clickedOpen && !clickedCreate) clickedCreate = tryClickCreateNotebook();
    await sleep(400);
  }
  throw new WorkerError(
    'NOTEBOOK_NOT_FOUND',
    '无法在 NotebookLM 首页自动打开或新建笔记本，请手动打开一个笔记本后重试',
  );
}

async function handleBatchExecute(params: JsonRecord) {
  assertNotebookAllowed();
  const rpcId = strVal(params['rpcId']).trim();
  if (!rpcId) throw new WorkerError('INVALID_PARAMS', 'batchExecute 缺少 rpcId');
  const wiz = readWizSnapshot();
  const at = strVal(params['at']).trim() || wiz.at;
  if (!at) throw new WorkerError('NOTEBOOK_CONTEXT_MISSING', '缺少 NotebookLM SNlM0e (at) 令牌');
  const notebookId = strVal(params['notebookId']).trim();
  const sourcePath =
    strVal(params['sourcePath']).trim() ||
    (notebookId ? `/notebook/${notebookId}` : window.location.pathname || '/');
  const rawPayload = params['payloadJson'];
  const payloadJson =
    typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload ?? []);

  const qs = new URLSearchParams({
    rpcids: rpcId,
    'source-path': sourcePath,
    bl: strVal(params['bl']).trim() || wiz.bl,
    'f.sid': strVal(params['sid'] ?? params['fsid']).trim() || wiz.sid || '0',
    hl: strVal(params['hl']).trim() || wiz.hl,
    _reqid: String(numVal(params['reqId'], nextReqId())),
    rt: 'c',
  });
  const body = new URLSearchParams();
  body.set('f.req', JSON.stringify([[[rpcId, payloadJson, null, 'generic']]]));
  body.set('at', at);

  const resp = await fetch(`/_/LabsTailwindUi/data/batchexecute?${qs.toString()}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'X-Same-Domain': '1',
    },
    body: body.toString(),
  });
  if (resp.redirected && resp.url.includes('accounts.google.com')) {
    throw new WorkerError('LOGIN_REQUIRED', 'NotebookLM 登录态已失效，请重新登录');
  }
  return { status: resp.status, ok: resp.ok, text: await resp.text() };
}

async function handleInitResumableUpload(params: JsonRecord) {
  assertNotebookAllowed();
  const notebookId =
    strVal(params['notebookId']).trim() || parseNotebookIdFromUrl(window.location.href);
  const filename = strVal(params['filename']).trim() || strVal(params['fileName']).trim();
  if (!notebookId || !filename) {
    throw new WorkerError('INVALID_PARAMS', 'initResumableUpload 缺少 notebookId 或 filename');
  }
  const byteLength = numVal(params['byteLength'], numVal(params['fileSizeBytes'], 0));
  const mimeType = strVal(params['mimeType']).trim() || 'audio/mp4';
  const authUser = strVal(params['authUser']).trim() || readWizSnapshot().authUser;

  const createPayload = [
    [[filename]],
    notebookId,
    [2, null, null, [1, null, null, null, null, null, null, null, null, null, [1]]],
  ];
  const createRes = await handleBatchExecute({
    rpcId: 'o4cbdc',
    payloadJson: JSON.stringify(createPayload),
    sourcePath: `/notebook/${notebookId}`,
    notebookId,
    at: params['at'],
    bl: params['bl'],
    sid: params['sid'],
    hl: params['hl'],
  });
  if (!createRes.ok) {
    throw new WorkerError('NOTEBOOK_CREATE_SOURCE_FAILED', `o4cbdc HTTP_${createRes.status}`);
  }
  const sourceId = extractCreatedSourceId(createRes.text, 'o4cbdc');
  if (!sourceId) {
    throw new WorkerError('NOTEBOOK_CREATE_SOURCE_FAILED', 'o4cbdc 未返回有效 sourceId');
  }

  const startHeaders: Record<string, string> = {
    'X-Goog-AuthUser': authUser,
    'X-Goog-Upload-Command': 'start',
    'X-Goog-Upload-Header-Content-Type': mimeType,
    'X-Goog-Upload-Protocol': 'resumable',
    'Content-Type': 'application/json;charset=UTF-8',
  };
  if (byteLength > 0) startHeaders['X-Goog-Upload-Header-Content-Length'] = String(byteLength);

  const uploadResp = await fetch(`/upload/_/?authuser=${encodeURIComponent(authUser)}`, {
    method: 'POST',
    credentials: 'include',
    headers: startHeaders,
    body: JSON.stringify({ PROJECT_ID: notebookId, SOURCE_NAME: filename, SOURCE_ID: sourceId }),
  });
  if (uploadResp.redirected && uploadResp.url.includes('accounts.google.com')) {
    throw new WorkerError('LOGIN_REQUIRED', 'NotebookLM 上传鉴权失败，请重新登录');
  }
  if (!uploadResp.ok) {
    throw new WorkerError('UPLOAD_START_FAILED', `UPLOAD_START_HTTP_${uploadResp.status}`);
  }
  const uploadUrl =
    uploadResp.headers.get('x-goog-upload-url') ||
    uploadResp.headers.get('x-goog-upload-control-url') ||
    '';
  if (!uploadUrl) {
    throw new WorkerError('UPLOAD_START_MISSING_URL', '未从响应头获取到 x-goog-upload-url');
  }

  return {
    uploadUrl,
    sourceId,
    headers: {
      'Content-Type': mimeType,
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
    },
  };
}

async function handleStreamChat(params: JsonRecord) {
  assertNotebookAllowed();
  const prompt = strVal(params['prompt']);
  if (!prompt.trim()) throw new WorkerError('INVALID_PARAMS', 'streamChat 缺少 prompt');
  const wiz = readWizSnapshot();
  const at = strVal(params['at']).trim() || wiz.at;
  if (!at) throw new WorkerError('NOTEBOOK_CONTEXT_MISSING', '缺少 NotebookLM SNlM0e (at) 令牌');
  const notebookId =
    strVal(params['notebookId']).trim() || parseNotebookIdFromUrl(window.location.href);
  const rawSources = Array.isArray(params['sourceIds']) ? params['sourceIds'] : [];
  const sourceIds = rawSources
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  const conversationId =
    typeof params['conversationId'] === 'string' && params['conversationId'].trim()
      ? params['conversationId'].trim()
      : null;

  const qs = new URLSearchParams({
    bl: strVal(params['bl']).trim() || wiz.bl,
    'f.sid': strVal(params['sid'] ?? params['fsid']).trim() || wiz.sid || '0',
    hl: strVal(params['hl']).trim() || wiz.hl,
    _reqid: String(nextReqId()),
    rt: 'c',
  });
  if (notebookId) qs.set('source-path', `/notebook/${notebookId}`);
  const form = new URLSearchParams();
  form.set(
    'f.req',
    JSON.stringify([
      null,
      JSON.stringify([sourceIds.map((id) => [[id]]), prompt, null, [2, null, [1]], conversationId]),
    ]),
  );
  form.set('at', at);

  const resp = await fetch(
    `/_/LabsTailwindUi/data/google.internal.labs.tailwind.orchestration.v1.LabsTailwindOrchestrationService/GenerateFreeFormStreamed?${qs.toString()}`,
    {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Same-Domain': '1',
      },
      body: form.toString(),
    },
  );
  if (resp.redirected && resp.url.includes('accounts.google.com')) {
    throw new WorkerError('LOGIN_REQUIRED', 'NotebookLM 对话鉴权失败，请重新登录');
  }
  return { status: resp.status, ok: resp.ok, text: await resp.text() };
}

async function call(method: string, rawParams?: unknown): Promise<unknown> {
  const params = asRecord(rawParams);
  switch (method) {
    case 'ping':
      return pingResult();
    case 'readContext':
      return handleReadContext(params);
    case 'openOrCreateNotebook':
      return handleOpenOrCreateNotebook(params);
    case 'batchExecute':
      return handleBatchExecute(params);
    case 'initResumableUpload':
      return handleInitResumableUpload(params);
    case 'streamChat':
      return handleStreamChat(params);
    default:
      throw new WorkerError('UNKNOWN_METHOD', `未知 NotebookLM worker 方法: ${method}`);
  }
}

registerPageWorker(WORKER_KEY, WORKER_VERSION, call);
