export type FacebookGateStatus = 'OK' | 'VERIFICATION_REQUIRED' | 'LOGIN_REQUIRED';

export interface FacebookGateDomFeatures {
  readonly hasLoginForm?: boolean;
  readonly hasLoginDialog?: boolean;
  readonly hasFeedContent?: boolean;
}

export interface FacebookGateInput {
  readonly url: string;
  readonly title?: string;
  readonly bodyText: string;
  readonly dom?: FacebookGateDomFeatures;
}

export interface FacebookGateDecision {
  readonly status: FacebookGateStatus;
  readonly reason: string | null;
}

export interface FacebookGateSignals {
  readonly hasVerificationSignal: boolean;
  readonly hasStandaloneCodeChallenge: boolean;
  readonly hasQrLoginPairing: boolean;
  readonly hasLoginUrlOrText: boolean;
  readonly hasLoginForm: boolean;
  readonly hasLoginDialog: boolean;
  readonly hasFeedContent: boolean;
}

export interface SerializableRegexRule {
  readonly source: string;
  readonly flags: string;
}

export interface FacebookGateSerializableRules {
  readonly verificationUrlTokens: readonly string[];
  readonly verificationLowerSubstrings: readonly string[];
  readonly verificationExactSubstrings: readonly string[];
  readonly verificationRegexRules: readonly SerializableRegexRule[];
  readonly qrPairingRegexRules: readonly SerializableRegexRule[];
  readonly standaloneCodeChallengeRegexRules: readonly SerializableRegexRule[];
  readonly loginUrlTokens: readonly string[];
  readonly loginLowerSubstrings: readonly string[];
  readonly loginExactSubstrings: readonly string[];
}

/**
 * Single serializable rule specification shared by:
 * 1) In-page session evaluation (`fb-adapter.ts` — returns booleans only, zero raw text)
 * 2) Browser tab-worker (`browser/_gates.ts`)
 * 3) Direct unit/server classification (`classifyFacebookGate` / `detectFbSecurityGate`)
 */
export const FB_GATE_SERIALIZABLE_RULES: FacebookGateSerializableRules = {
  verificationUrlTokens: ['/checkpoint', 'two_step_verification', 'captcha'],
  verificationLowerSubstrings: [
    'two_step_verification',
    'g-recaptcha',
    'recaptcha',
    'security check',
    'enter the characters',
    'verify your identity',
    'confirm your identity',
    'two-factor authentication code',
    '2fa code',
    'approve this login',
  ],
  verificationExactSubstrings: ['安全检查', '安全验证', '双重验证', '核实身份', '身份验证'],
  verificationRegexRules: [
    {
      source:
        '(?:please\\s+)?(?:complete|solve|pass|finish|verify)\\s+(?:the\\s+|this\\s+|a\\s+)?captcha\\b',
      flags: 'i',
    },
    {
      source:
        '(?:enter|provide|input|type)\\s+(?:your\\s+|the\\s+)?(?:two[- ]factor(?:\\s+authentication)?|2fa|security|verification|login)\\s+code\\b',
      flags: 'i',
    },
    {
      source: "confirm\\s+it['’]s\\s+you\\b",
      flags: 'i',
    },
  ],
  qrPairingRegexRules: [
    {
      source: '(?:用手机相机扫描二维码|扫描二维码)[^。\\n]{0,30}输入此验证码来登录[。.]?',
      flags: 'g',
    },
    {
      source: '输入此验证码来登录[。.]?',
      flags: 'g',
    },
    {
      source:
        'scan\\s+(?:the\\s+)?qr\\s+code[^.\\n]{0,45}(?:verification\\s+)?code\\s+to\\s+log\\s*in\\.?',
      flags: 'gi',
    },
  ],
  standaloneCodeChallengeRegexRules: [
    {
      source: '(?:请|需要|先)?(?:输入|填写|提交|完成|通过|核对)[^。\\n]{0,12}验证码',
      flags: '',
    },
    {
      source: '验证码(?:验证|挑战|已发送|错误|无效|[:：])',
      flags: '',
    },
    {
      source: '(?:人机|图形|图片)验证码',
      flags: '',
    },
  ],
  loginUrlTokens: ['/login', 'login_required'],
  loginLowerSubstrings: ['you must log in to continue'],
  loginExactSubstrings: ['您必须登录', '请登录以继续', '登录 Facebook'],
};

const COMPILED_VERIFICATION_REGEXES: readonly RegExp[] =
  FB_GATE_SERIALIZABLE_RULES.verificationRegexRules.map((r) => new RegExp(r.source, r.flags));

const COMPILED_QR_PAIRING_REGEXES: readonly RegExp[] =
  FB_GATE_SERIALIZABLE_RULES.qrPairingRegexRules.map((r) => new RegExp(r.source, r.flags));

const COMPILED_STANDALONE_CODE_REGEXES: readonly RegExp[] =
  FB_GATE_SERIALIZABLE_RULES.standaloneCodeChallengeRegexRules.map(
    (r) => new RegExp(r.source, r.flags),
  );

function stripQrLoginPairingPhrases(text: string): {
  readonly stripped: string;
  readonly matchedQrPairing: boolean;
} {
  let stripped = text;
  let matchedQrPairing = false;
  for (const pattern of COMPILED_QR_PAIRING_REGEXES) {
    pattern.lastIndex = 0;
    if (pattern.test(stripped)) {
      matchedQrPairing = true;
      pattern.lastIndex = 0;
      stripped = stripped.replace(pattern, ' ');
    }
  }
  return { stripped, matchedQrPairing };
}

export function extractFacebookGateSignals(input: FacebookGateInput): FacebookGateSignals {
  const lowerUrl = input.url.toLowerCase();
  const combined = input.title ? `${input.title}\n${input.bodyText}` : input.bodyText;
  const lowerCombined = combined.toLowerCase();

  const hasVerificationSignal =
    FB_GATE_SERIALIZABLE_RULES.verificationUrlTokens.some((tok) => lowerUrl.includes(tok)) ||
    FB_GATE_SERIALIZABLE_RULES.verificationLowerSubstrings.some((tok) =>
      lowerCombined.includes(tok),
    ) ||
    FB_GATE_SERIALIZABLE_RULES.verificationExactSubstrings.some((tok) => combined.includes(tok)) ||
    COMPILED_VERIFICATION_REGEXES.some((re) => re.test(combined));

  const { stripped, matchedQrPairing } = stripQrLoginPairingPhrases(combined);
  const hasStandaloneCodeChallenge = COMPILED_STANDALONE_CODE_REGEXES.some((re) =>
    re.test(stripped),
  );

  const hasLoginUrlOrText =
    FB_GATE_SERIALIZABLE_RULES.loginUrlTokens.some((tok) => lowerUrl.includes(tok)) ||
    FB_GATE_SERIALIZABLE_RULES.loginLowerSubstrings.some((tok) => lowerCombined.includes(tok)) ||
    FB_GATE_SERIALIZABLE_RULES.loginExactSubstrings.some((tok) => combined.includes(tok));

  return {
    hasVerificationSignal,
    hasStandaloneCodeChallenge,
    hasQrLoginPairing: matchedQrPairing,
    hasLoginUrlOrText,
    hasLoginForm: input.dom?.hasLoginForm === true,
    hasLoginDialog: input.dom?.hasLoginDialog === true,
    hasFeedContent: input.dom?.hasFeedContent === true,
  };
}

/**
 * Pure decision function operating strictly on boolean signals.
 *
 * Priority:
 * 1. Explicit security/checkpoint/2FA/CAPTCHA or standalone code challenge -> VERIFICATION_REQUIRED.
 * 2. Positive ordinary login signals (login URL/text, QR-login pairing context, visible login dialog,
 *    or full-page login form without feed) -> LOGIN_REQUIRED.
 *    (Background feed DOM does NOT override a visible blocking login dialog.)
 * 3. Otherwise -> OK.
 *
 * Neither VERIFICATION_REQUIRED nor LOGIN_REQUIRED may ever be auto-bypassed or scrolled past.
 */
export function classifyFacebookGateSignals(signals: FacebookGateSignals): FacebookGateDecision {
  if (signals.hasVerificationSignal || signals.hasStandaloneCodeChallenge) {
    return {
      status: 'VERIFICATION_REQUIRED',
      reason: '检测到 Facebook 安全检查/验证码/双重验证门禁，按风控规范立即终止。',
    };
  }

  const hasBlockingFullPageLoginForm = signals.hasLoginForm && !signals.hasFeedContent;
  if (
    signals.hasLoginUrlOrText ||
    signals.hasQrLoginPairing ||
    signals.hasLoginDialog ||
    hasBlockingFullPageLoginForm
  ) {
    return {
      status: 'LOGIN_REQUIRED',
      reason: '需要登录 Facebook：检测到 Facebook 登录拦截墙，请在浏览器完成登录后再试。',
    };
  }

  return { status: 'OK', reason: null };
}

export function classifyFacebookGate(input: FacebookGateInput): FacebookGateDecision {
  return classifyFacebookGateSignals(extractFacebookGateSignals(input));
}
