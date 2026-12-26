import type {
  PluginBrowserServiceDriver,
  PluginBrowserServiceReconcileResult,
  PluginBrowserTabInfo,
  PluginErrorCode,
  PluginHostSdk,
  PluginProfileSummary,
  PostPlatform,
} from '../../../src/shared/plugin-sdk.js';

export const INTERCEPTOR_WORKER_KEY = 'post-exporter--interceptor';

interface CachedServiceState {
  readonly status: 'ready' | 'error';
  readonly errorCode?: PluginErrorCode;
  readonly message?: string;
  readonly url?: string;
  readonly checkedAtMs: number;
}

interface CheckLoginResponse {
  readonly ok: boolean;
  readonly status: 'OK' | 'LOGIN_REQUIRED' | 'VERIFICATION_REQUIRED';
  readonly reason?: string;
  readonly url: string;
  readonly title: string;
}

const PROBE_URLS: Readonly<Record<PostPlatform, string>> = {
  facebook: 'https://www.facebook.com/',
  instagram: 'https://www.instagram.com/',
  tiktok: 'https://www.tiktok.com/explore',
  youtube: 'https://www.youtube.com/',
};

const FB_MATCH_URL_PREFIXES = [
  'https://www.facebook.com/',
  'https://m.facebook.com/',
  'https://web.facebook.com/',
  'https://facebook.com/',
] as const;

function isPlatformTabUrl(platform: PostPlatform, rawUrl: string): boolean {
  const u = rawUrl.toLowerCase();
  switch (platform) {
    case 'facebook':
      return u.includes('facebook.com/') || u.includes('fb.com/');
    case 'instagram':
      return u.includes('instagram.com/');
    case 'tiktok':
      return u.includes('tiktok.com/');
    case 'youtube':
      return u.includes('youtube.com/') || u.includes('youtu.be/');
  }
}

function detectOpenTabGate(
  platform: PostPlatform,
  tabs: readonly PluginBrowserTabInfo[],
): PluginBrowserServiceReconcileResult | null {
  for (const tab of tabs) {
    const u = tab.url.toLowerCase();
    if (!isPlatformTabUrl(platform, u)) continue;
    if (
      u.includes('/checkpoint') ||
      u.includes('two_step_verification') ||
      u.includes('/challenge/') ||
      u.includes('/accounts/suspended') ||
      u.includes('/sorry/index') ||
      u.includes('google.com/sorry') ||
      u.includes('secsdk') ||
      u.includes('/verify')
    ) {
      return {
        status: 'error',
        errorCode: 'VERIFICATION_REQUIRED',
        message: `${platform} 页面触发安全验证，请在浏览器中手动处理`,
        tabId: tab.tabId,
        url: tab.url,
      };
    }
    if (
      u.includes('facebook.com/login') ||
      u.includes('instagram.com/accounts/login') ||
      u.includes('instagram.com/accounts/onetap') ||
      u.includes('tiktok.com/login') ||
      u.includes('accounts.google.com/v3/signin') ||
      u.includes('accounts.google.com/servicelogin')
    ) {
      return {
        status: 'error',
        errorCode: 'LOGIN_REQUIRED',
        message: `${platform} 登录拦截，请先在浏览器中登录`,
        tabId: tab.tabId,
        url: tab.url,
      };
    }
  }
  return null;
}

function classifyWorkerError(err: unknown): { code: PluginErrorCode; message: string } {
  const msg = err instanceof Error ? err.message : String(err ?? 'SERVICE_CHECK_FAILED');
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const raw = String((err as { code?: unknown }).code ?? '').toUpperCase();
    if (
      raw === 'BROWSER_OFFLINE' ||
      raw === 'CAPABILITY_MISSING' ||
      raw === 'LOGIN_REQUIRED' ||
      raw === 'VERIFICATION_REQUIRED' ||
      raw === 'TAB_CLOSED' ||
      raw === 'WORKER_TIMEOUT' ||
      raw === 'TRANSPORT_ERROR'
    ) {
      return { code: raw, message: msg };
    }
  }
  const upper = msg.toUpperCase();
  if (upper.includes('LOGIN_REQUIRED')) return { code: 'LOGIN_REQUIRED', message: msg };
  if (upper.includes('VERIFICATION_REQUIRED')) {
    return { code: 'VERIFICATION_REQUIRED', message: msg };
  }
  if (upper.includes('BROWSER_OFFLINE')) return { code: 'BROWSER_OFFLINE', message: msg };
  if (upper.includes('CAPABILITY_MISSING')) return { code: 'CAPABILITY_MISSING', message: msg };
  if (upper.includes('TIMEOUT') || upper.includes('TIMED OUT')) {
    return { code: 'WORKER_TIMEOUT', message: msg };
  }
  return { code: 'BUSINESS_ERROR', message: msg };
}

function parseCheckLoginResponse(raw: unknown, fallbackUrl: string): CheckLoginResponse {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, status: 'LOGIN_REQUIRED', url: fallbackUrl, title: '' };
  }
  const rec = raw as Record<string, unknown>;
  const statusRaw = typeof rec.status === 'string' ? rec.status : '';
  const status: CheckLoginResponse['status'] =
    statusRaw === 'VERIFICATION_REQUIRED'
      ? 'VERIFICATION_REQUIRED'
      : statusRaw === 'OK' && rec.ok !== false
        ? 'OK'
        : 'LOGIN_REQUIRED';
  return {
    ok: status === 'OK',
    status,
    ...(typeof rec.reason === 'string' && rec.reason ? { reason: rec.reason } : {}),
    url: typeof rec.url === 'string' && rec.url ? rec.url : fallbackUrl,
    title: typeof rec.title === 'string' ? rec.title : '',
  };
}

export function registerSocialServiceDrivers(
  host: PluginHostSdk,
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', event: string, message: string) => void,
): void {
  if (!host.services) return;

  const cache = new Map<string, CachedServiceState>();
  const keyOf = (profileId: string, platform: PostPlatform): string => `${profileId}::${platform}`;

  const verifyViaBrowserTab = async (
    profileId: string,
    platform: PostPlatform,
    signal: AbortSignal,
  ): Promise<{
    readonly ok: boolean;
    readonly url?: string;
    readonly errorCode?: PluginErrorCode;
    readonly message?: string;
  }> => {
    const workers = host.workers;
    if (!workers?.isSupported(profileId)) {
      return {
        ok: false,
        errorCode: 'CAPABILITY_MISSING',
        message: '浏览器扩展未就绪或不支持无 CDP TabWorker',
      };
    }

    const probeUrl = PROBE_URLS[platform];
    let handle: Awaited<ReturnType<NonNullable<PluginHostSdk['workers']>['ensure']>> | null = null;
    let shouldCloseHandle = false;
    try {
      if (platform === 'facebook') {
        try {
          handle = await workers.ensure({
            profileId,
            workerKey: INTERCEPTOR_WORKER_KEY,
            matchUrlPrefixes: FB_MATCH_URL_PREFIXES,
            reuseExisting: true,
            openIfMissing: false,
            active: false,
            preventDiscard: false,
            loadTimeoutMs: 15_000,
            allowAutoLaunch: false,
            signal,
          });
          shouldCloseHandle = handle.created;
        } catch (err) {
          if (signal.aborted) throw err;
          const classified = classifyWorkerError(err);
          const isMissingTab =
            classified.code === 'TAB_CLOSED' ||
            classified.message.toUpperCase().includes('TAB_NOT_FOUND');
          if (!isMissingTab) {
            throw err;
          }
        }
      }

      if (!handle) {
        handle = await workers.ensure({
          profileId,
          workerKey: INTERCEPTOR_WORKER_KEY,
          url: probeUrl,
          reuseExisting: false,
          openIfMissing: true,
          active: false,
          preventDiscard: false,
          injectEarly: true,
          groupTitle: 'Workbench',
          loadTimeoutMs: 25_000,
          allowAutoLaunch: false,
          signal,
        });
        shouldCloseHandle = true;
      }

      const raw = await handle.call('checkLogin', { platform }, { timeoutMs: 15_000, signal });
      const checked = parseCheckLoginResponse(raw, handle.url || probeUrl);
      if (checked.status === 'OK') {
        cache.set(keyOf(profileId, platform), {
          status: 'ready',
          url: checked.url,
          checkedAtMs: Date.now(),
        });
        onLog?.(
          'INFO',
          'SERVICE_READY',
          `${platform} (${profileId}) ${shouldCloseHandle ? '单页' : '复用现成标签页'}登录核验就绪`,
        );
        return { ok: true, url: checked.url };
      }

      const errorCode: PluginErrorCode = checked.status;
      const message = checked.reason ?? `${platform} 核验未通过 (${checked.status})`;
      cache.set(keyOf(profileId, platform), {
        status: 'error',
        errorCode,
        message,
        url: checked.url,
        checkedAtMs: Date.now(),
      });
      onLog?.('WARN', 'SERVICE_GATE', `${platform} (${profileId}): ${message}`);
      return { ok: false, errorCode, message, url: checked.url };
    } catch (err) {
      const classified = classifyWorkerError(err);
      cache.set(keyOf(profileId, platform), {
        status: 'error',
        errorCode: classified.code,
        message: classified.message,
        url: probeUrl,
        checkedAtMs: Date.now(),
      });
      onLog?.('WARN', 'SERVICE_ERROR', `${platform} (${profileId}): ${classified.message}`);
      return { ok: false, errorCode: classified.code, message: classified.message, url: probeUrl };
    } finally {
      if (handle && shouldCloseHandle) {
        await handle.close().catch(() => false);
      }
    }
  };

  const makeDriver = (platform: PostPlatform): PluginBrowserServiceDriver => ({
    async ensureReady({ profileId, signal }) {
      const profiles = await host.profiles.list().catch((): PluginProfileSummary[] => []);
      const profile = profiles.find((p) => p.id === profileId);
      if (!profile || !profile.online) {
        const msg = '浏览器未在线，请先启动浏览器';
        cache.set(keyOf(profileId, platform), {
          status: 'error',
          errorCode: 'BROWSER_OFFLINE',
          message: msg,
          checkedAtMs: Date.now(),
        });
        return { ok: false, errorCode: 'BROWSER_OFFLINE', message: msg };
      }

      return verifyViaBrowserTab(profileId, platform, signal);
    },

    async disable({ profileId }) {
      cache.delete(keyOf(profileId, platform));
    },

    async reconcile({ profileId, tabs }) {
      const gateErr = detectOpenTabGate(platform, tabs);
      if (gateErr) {
        cache.set(keyOf(profileId, platform), {
          status: 'error',
          errorCode: (gateErr.errorCode as PluginErrorCode | undefined) ?? 'BUSINESS_ERROR',
          ...(gateErr.message ? { message: gateErr.message } : {}),
          ...(gateErr.url ? { url: gateErr.url } : {}),
          checkedAtMs: Date.now(),
        });
        return gateErr;
      }

      const cached = cache.get(keyOf(profileId, platform));
      if (cached) {
        return {
          status: cached.status,
          ...(cached.errorCode ? { errorCode: cached.errorCode } : {}),
          ...(cached.message ? { message: cached.message } : {}),
          ...(cached.url ? { url: cached.url } : {}),
        };
      }

      return null;
    },
  });

  const platforms: readonly PostPlatform[] = ['facebook', 'instagram', 'tiktok', 'youtube'];
  for (const platform of platforms) {
    host.services.registerDriver(platform, makeDriver(platform));
  }
}
