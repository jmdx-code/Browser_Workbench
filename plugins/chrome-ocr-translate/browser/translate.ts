type JsonRecord = Record<string, unknown>;
type WorkerCallFn = (method: string, params?: unknown) => Promise<unknown>;

interface WindowWithWorkers extends Window {
  __WB_WORKERS__?: Record<string, { version: string; call: WorkerCallFn } | undefined>;
  WIZ_global_data?: Record<string, unknown>;
}

class WorkerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkerError';
    this.code = code;
  }
}

const WORKER_KEY = 'chrome-ocr-translate--translate';
const WORKER_VERSION = '1.0.0';
const DEFAULT_BL = 'boq_translate-webserver_20260101.00_p0';
const BATCH_CHUNK_SIZE = 20;

const VERIFICATION_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: '/sorry/index', pattern: /\/sorry\/index/i },
  { rule: 'g-recaptcha', pattern: /\bg-recaptcha\b/i },
  { rule: 'recaptcha', pattern: /recaptcha/i },
  { rule: 'unusual traffic', pattern: /unusual\s+traffic/i },
  { rule: 'verify you are human', pattern: /verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human/i },
  { rule: '异常流量', pattern: /异常流量/ },
  { rule: '人机验证', pattern: /人机(?:身份)?验证/ },
];

let reqCounter = 100000 + Math.floor(Math.random() * 50000);
const nextReqId = (): number => (reqCounter += 1000);

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function strVal(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function findMatchedGateRule(url: string, text: string): string | null {
  const combined = `${url}\n${text}`;
  for (const entry of VERIFICATION_PATTERNS) {
    if (entry.pattern.test(combined)) {
      return entry.rule;
    }
  }
  return null;
}

function assertNoGate(url: string, text: string): void {
  const rule = findMatchedGateRule(url, text);
  if (rule) {
    throw new WorkerError(
      'VERIFICATION_REQUIRED',
      `触发人机验证门禁（${rule}），已立即中止且禁止绕过，请人工确认后重试`,
    );
  }
}

function readWizContext() {
  const wiz = (window as WindowWithWorkers).WIZ_global_data ?? {};
  const rawSid = wiz['FdrFJe'];
  const rawHl = wiz['QrtxK'];
  return {
    at: typeof wiz['SNlM0e'] === 'string' ? wiz['SNlM0e'].trim() : '',
    bl: typeof wiz['cfb2h'] === 'string' && wiz['cfb2h'] ? wiz['cfb2h'] : DEFAULT_BL,
    sid: rawSid !== undefined && rawSid !== null ? String(rawSid) : '',
    hl:
      typeof rawHl === 'string' && rawHl.trim()
        ? rawHl.trim()
        : document.documentElement?.lang || 'zh-CN',
  };
}

function checkGateSnapshot() {
  const href = window.location.href;
  const title = (document.title ?? '').trim();
  const bodyText = (document.body?.innerText ?? '').slice(0, 4000);
  const hasCaptchaDom = Boolean(
    document.querySelector(
      'iframe[src*="recaptcha"], .g-recaptcha, #captcha-form, form[action*="/sorry/"], [data-sitekey]',
    ),
  );
  const gateInput = `${title}\n${hasCaptchaDom ? 'g-recaptcha' : ''}\n${bodyText}`;
  assertNoGate(href, gateInput);

  if (
    href.includes('accounts.google.com') ||
    /^(?:Sign in|登录)(?:\s*[-–—|]|$)/i.test(title) ||
    (title.includes('Google Accounts') && !href.includes('translate.google.com'))
  ) {
    throw new WorkerError('LOGIN_REQUIRED', '当前浏览器跳转到 Google 登录页，请先完成登录后重试');
  }

  const wiz = readWizContext();
  return {
    ok: true as const,
    url: href,
    title,
    readyState: document.readyState,
    at: wiz.at,
    loggedIn: Boolean(wiz.at),
  };
}

async function postBatchExecute(
  rpcId: 'MkEWBc' | 'WqWDPb',
  calls: ReadonlyArray<readonly [string, string, null, string]>,
): Promise<{ ok: boolean; status: number; rawText: string }> {
  const wiz = readWizContext();
  const qs = new URLSearchParams({
    rpcids: rpcId,
    'source-path': window.location.pathname || '/',
    bl: wiz.bl,
    hl: wiz.hl,
    'soc-app': '1',
    'soc-platform': '1',
    'soc-device': '1',
    _reqid: String(nextReqId()),
    rt: 'c',
  });
  if (wiz.sid) {
    qs.set('f.sid', wiz.sid);
  }

  const form = new URLSearchParams();
  form.set('f.req', JSON.stringify([calls]));
  if (wiz.at) {
    form.set('at', wiz.at);
  }

  const resp = await fetch(`/_/TranslateWebserverUi/data/batchexecute?${qs.toString()}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'X-Same-Domain': '1',
    },
    body: form.toString(),
  });

  if (resp.redirected) {
    assertNoGate(resp.url, '');
    if (resp.url.includes('accounts.google.com')) {
      throw new WorkerError('LOGIN_REQUIRED', 'Google 翻译请求被重定向至登录页，请重新登录');
    }
  }

  const rawText = await resp.text();
  assertNoGate(resp.url || window.location.href, rawText);
  return { ok: resp.ok, status: resp.status, rawText };
}

async function handleTranslateBatch(params: JsonRecord) {
  checkGateSnapshot();
  const rawTexts = params['texts'];
  if (!Array.isArray(rawTexts)) {
    throw new WorkerError('INVALID_PARAMS', 'translateBatch 缺少 texts 数组');
  }
  const texts = rawTexts.map((item) => (typeof item === 'string' ? item : String(item ?? '')));
  if (texts.length === 0) {
    return { ok: true, status: 200, rawText: '' };
  }

  const sourceLang = strVal(params['sourceLang'], 'auto').trim() || 'auto';
  const targetLang = strVal(params['targetLang'], 'zh-CN').trim() || 'zh-CN';

  const rawResponses: string[] = [];
  let allOk = true;
  let lastStatus = 200;
  const totalChunks = Math.ceil(texts.length / BATCH_CHUNK_SIZE);

  for (let start = 0; start < texts.length; start += BATCH_CHUNK_SIZE) {
    const chunk = texts.slice(start, start + BATCH_CHUNK_SIZE);
    const singleGeneric = totalChunks === 1 && chunk.length === 1;
    const calls = chunk.map((text, idx): readonly [string, string, null, string] => [
      'MkEWBc',
      JSON.stringify([[text, sourceLang, targetLang, true], [null]]),
      null,
      singleGeneric ? 'generic' : String(idx + 1),
    ]);
    const res = await postBatchExecute('MkEWBc', calls);
    rawResponses.push(res.rawText);
    lastStatus = res.status;
    if (!res.ok) {
      allOk = false;
    }
  }

  return {
    ok: allOk,
    status: lastStatus,
    rawText: rawResponses[0] ?? '',
    ...(rawResponses.length > 1 ? { rawTexts: rawResponses } : {}),
  };
}

async function handleOcrImageBase64(params: JsonRecord) {
  checkGateSnapshot();
  const rawBase64 = strVal(params['imageBase64']).trim();
  const cleanBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '').trim();
  if (!cleanBase64) {
    throw new WorkerError('INVALID_PARAMS', 'ocrImageBase64 缺少 imageBase64');
  }

  const mimeMatch = /^data:([^;]+);base64,/i.exec(rawBase64);
  const mimeType = strVal(params['mimeType']).trim() || mimeMatch?.[1]?.trim() || 'image/png';
  const sourceLang = strVal(params['sourceLang'], 'auto').trim() || 'auto';
  const targetLang = strVal(params['targetLang'], 'zh-CN').trim() || 'zh-CN';

  const payloadJson = JSON.stringify([[cleanBase64, mimeType], sourceLang, targetLang]);
  return await postBatchExecute('WqWDPb', [['WqWDPb', payloadJson, null, 'generic']]);
}

async function call(method: string, rawParams?: unknown): Promise<unknown> {
  const params = asRecord(rawParams);
  switch (method) {
    case 'ping':
      return {
        ok: true,
        url: window.location.href,
        title: document.title,
        readyState: document.readyState,
      };
    case 'checkGate':
      return checkGateSnapshot();
    case 'translateBatch':
      return handleTranslateBatch(params);
    case 'ocrImageBase64':
      return handleOcrImageBase64(params);
    default:
      throw new WorkerError('UNKNOWN_METHOD', `未知 Google Translate worker 方法: ${method}`);
  }
}

const win = window as WindowWithWorkers;
win.__WB_WORKERS__ = win.__WB_WORKERS__ || {};
win.__WB_WORKERS__[WORKER_KEY] = { version: WORKER_VERSION, call };
