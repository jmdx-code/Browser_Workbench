import { stripAnsi } from './relative-post-age.js';

export type AutomationErrorCategory =
  | 'account_restricted'
  | 'account_verification'
  | 'account_logged_out'
  | 'risk_limit'
  | 'uncertain_side_effect'
  | 'target_unavailable'
  | 'transient_runtime';

export interface NormalizedAutomationError {
  category: AutomationErrorCategory;
  code: string;
  message: string;
  retryable: boolean;
  shouldCircuitBreakAccount: boolean;
  isUncertain: boolean;
}

const CALL_LOG_BLOCK_RE = /\r?\n\s*Call log:\s*(?:\r?\n[\s\S]*)?$/i;
const CALL_LOG_INLINE_RE = /\bCall log:\s*(?:-?\s*waiting for\b[\s\S]*)?$/i;
const WAITING_FOR_LINE_RE =
  /(?:\r?\n|^)\s*(?:-\s*)?waiting for (?:locator|selector|function|navigation|response|event)\([\s\S]*$/i;
const WAITING_FOR_INLINE_RE = /\bwaiting for locator\([^)]*\)/gi;
const STACK_BLOCK_RE = /\r?\n\s+at\s+[\s\S]*$/;

const COMPOSER_OPENER_TIMEOUT_RE = /locator\.click:\s*Timeout[\s\S]*composer-opener/i;
const POSTER_EDITOR_TIMEOUT_RE = /locator\.click:\s*Timeout[\s\S]*poster-editor/i;
const LOCATOR_TIMEOUT_RE = /locator\.[^:\n]*:\s*Timeout/i;
const BROWSER_CLOSED_RE = /Target page, context or browser has been closed/i;

const UNCERTAIN_RE =
  /UNKNOWN:|未检测到发布成功提示|主动回查.*未匹配|发布结果未确认|已记入待核对|结果待核对/i;
const RISK_LIMIT_RE = /RISK_LIMIT|日限额|操作上限/i;
const GROUP_POST_RESTRICTED_RE = /发小组受限/i;
const ACCOUNT_RESTRICTED_RE = /受限|封禁|停用|restricted|suspended|disabled/i;
const ACCOUNT_VERIFICATION_RE = /验证|checkpoint|自拍|selfie|verification/i;
const ACCOUNT_LOGGED_OUT_RE = /logged-out|logged_out|未登录|已退出|登录身份已变化/i;
const TARGET_UNAVAILABLE_RE =
  /content_unavailable|内容目前无法查看|无法查看此内容|内容不可用|贴文已删除|发帖框未关闭|发小组受限|未找到.*按钮|未匹配到.*目标/i;

function extractRawErrorText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Error) return raw.message || raw.name || '';
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as Record<string, unknown>;
    const msg = typeof rec.message === 'string' ? rec.message : '';
    const code = typeof rec.code === 'string' ? rec.code : '';
    if (code && msg && !msg.includes(code)) return `${code}: ${msg}`;
    if (msg) return msg;
    if (code) return code;
    if (typeof rec.error === 'string') return rec.error;
    if (typeof rec.reason === 'string') return rec.reason;
  }
  return raw == null ? '' : String(raw);
}

function sanitizeErrorText(noAnsi: string): string {
  return noAnsi
    .replace(CALL_LOG_BLOCK_RE, '')
    .replace(CALL_LOG_INLINE_RE, '')
    .replace(WAITING_FOR_LINE_RE, '')
    .replace(STACK_BLOCK_RE, '')
    .replace(WAITING_FOR_INLINE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function truncateSingleLine(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

function buildResult(
  category: AutomationErrorCategory,
  code: string,
  message: string,
  flags: { retryable?: boolean; shouldCircuitBreakAccount?: boolean; isUncertain?: boolean } = {},
): NormalizedAutomationError {
  return {
    category,
    code,
    message,
    retryable: flags.retryable ?? false,
    shouldCircuitBreakAccount: flags.shouldCircuitBreakAccount ?? false,
    isUncertain: flags.isUncertain ?? false,
  };
}

/** Normalizes raw runtime/Playwright/Facebook automation errors into structured categories and readable messages. */
export function normalizeAutomationError(
  raw: unknown,
  fallback = '执行异常',
): NormalizedAutomationError {
  const noAnsi = stripAnsi(extractRawErrorText(raw));
  const cleaned = sanitizeErrorText(noAnsi);
  if (!noAnsi.trim()) {
    return buildResult('transient_runtime', 'UNKNOWN_ERROR', fallback, { retryable: true });
  }

  if (BROWSER_CLOSED_RE.test(noAnsi)) {
    return buildResult(
      'transient_runtime',
      'BROWSER_CLOSED',
      '浏览器窗口或标签页已关闭，操作中断',
      {
        retryable: true,
      },
    );
  }
  if (COMPOSER_OPENER_TIMEOUT_RE.test(noAnsi)) {
    return buildResult(
      'transient_runtime',
      'COMPOSER_OPENER_TIMEOUT',
      '发帖入口点击超时（页面加载慢或被遮挡）',
      { retryable: true },
    );
  }
  if (POSTER_EDITOR_TIMEOUT_RE.test(noAnsi)) {
    return buildResult('transient_runtime', 'POSTER_EDITOR_TIMEOUT', '发帖输入框点击超时', {
      retryable: true,
    });
  }
  if (LOCATOR_TIMEOUT_RE.test(noAnsi)) {
    return buildResult(
      'transient_runtime',
      'LOCATOR_TIMEOUT',
      '页面控件操作超时（元素未就绪或被遮挡）',
      { retryable: true },
    );
  }
  if (noAnsi.includes('FACEBOOK_ACCOUNT_VERIFICATION_REQUIRED')) {
    return buildResult(
      'account_verification',
      'ACCOUNT_VERIFICATION',
      '账号触发安全验证 (Checkpoint)',
      { shouldCircuitBreakAccount: true },
    );
  }
  if (noAnsi.includes('FACEBOOK_COMPOSER_NOT_READY')) {
    return buildResult(
      'target_unavailable',
      'COMPOSER_NOT_READY',
      '发帖编辑框未能就绪（可能无发帖权限）',
    );
  }
  if (noAnsi.includes('FACEBOOK_POST_SUBMIT_NOT_READY')) {
    return buildResult(
      'transient_runtime',
      'POST_SUBMIT_NOT_READY',
      '发帖提交按钮长时间不可用（可能素材上传超时）',
      { retryable: true },
    );
  }
  if (noAnsi.includes('FACEBOOK_REVIEW_CONTENT_OR_DOCUMENT_UNVERIFIED')) {
    return buildResult(
      'uncertain_side_effect',
      'PUBLISH_UNVERIFIED',
      '页面环境校验未通过，未能确认发布',
      { isUncertain: true },
    );
  }
  if (UNCERTAIN_RE.test(noAnsi)) {
    const msg = cleaned.replace(/^UNKNOWN:\s*/i, '').trim() || '发布结果未确认，已记入待核对';
    return buildResult('uncertain_side_effect', 'UNCERTAIN_RESULT', msg, { isUncertain: true });
  }
  if (RISK_LIMIT_RE.test(noAnsi)) {
    const msg = cleaned.replace(/^RISK_LIMIT\s*[:：]?\s*/i, '').trim() || '已达到今日风控操作上限';
    return buildResult('risk_limit', 'RISK_LIMIT', msg);
  }
  if (GROUP_POST_RESTRICTED_RE.test(noAnsi)) {
    return buildResult(
      'target_unavailable',
      'TARGET_UNAVAILABLE',
      cleaned || '目标页面或内容不可用',
    );
  }
  if (ACCOUNT_RESTRICTED_RE.test(noAnsi)) {
    return buildResult(
      'account_restricted',
      'ACCOUNT_RESTRICTED',
      cleaned || '账号功能受限或已被封禁',
      { shouldCircuitBreakAccount: true },
    );
  }
  if (ACCOUNT_VERIFICATION_RE.test(noAnsi)) {
    return buildResult(
      'account_verification',
      'ACCOUNT_VERIFICATION',
      cleaned || '账号触发安全验证 (Checkpoint)',
      { shouldCircuitBreakAccount: true },
    );
  }
  if (ACCOUNT_LOGGED_OUT_RE.test(noAnsi)) {
    return buildResult(
      'account_logged_out',
      'ACCOUNT_LOGGED_OUT',
      cleaned || '账号未登录或登录状态已失效',
      { shouldCircuitBreakAccount: true },
    );
  }
  if (TARGET_UNAVAILABLE_RE.test(noAnsi)) {
    return buildResult(
      'target_unavailable',
      'TARGET_UNAVAILABLE',
      cleaned || '目标页面或内容不可用',
    );
  }
  return buildResult('transient_runtime', 'RUNTIME_ERROR', cleaned || fallback, {
    retryable: true,
  });
}

/** Formats any raw error into a clean, single-line human-readable reason bounded by maxLen. */
export function formatReadableErrorReason(raw: unknown, maxLen = 120): string {
  const noAnsi = stripAnsi(extractRawErrorText(raw));
  if (!noAnsi.trim()) return '';
  const normalized = normalizeAutomationError(noAnsi);
  return truncateSingleLine(normalized.message, maxLen);
}

/** Returns true when the error represents an uncertain side-effect state (never auto-retry). */
export function isUncertainAutomationError(raw: unknown): boolean {
  return normalizeAutomationError(raw).isUncertain;
}

/** Classifies account-level abnormal errors that require circuit-breaking the account. */
export function isAccountAbnormalError(
  raw: unknown,
): 'logged-out' | 'verification' | 'restricted' | null {
  const { category } = normalizeAutomationError(raw);
  if (category === 'account_logged_out') return 'logged-out';
  if (category === 'account_verification') return 'verification';
  if (category === 'account_restricted') return 'restricted';
  return null;
}
