import type {
  BrowserServiceStatus,
  PluginBrowserTabInfo,
  PluginErrorCode,
} from '../../../src/shared/plugin-sdk.js';
import { isGoogleLensUrl } from './providers/google-lens-provider.js';
import type { OcrTranslateService } from './service.js';
import type { PluginHostSdk } from './types.js';
import type { LensWorkerClient } from './worker-lens-client.js';
import { TRANSLATE_URL_PREFIXES, TranslateWorkerClient } from './worker-translate-client.js';

interface CachedServiceHealth {
  readonly status: BrowserServiceStatus;
  readonly tabId?: number;
  readonly url?: string;
  readonly errorCode?: PluginErrorCode | string;
  readonly message?: string;
}

function matchesTranslateUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  return TRANSLATE_URL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function classifyUrlGateOrLogin(
  tab: PluginBrowserTabInfo,
  serviceLabel: string,
): {
  readonly errorCode: PluginErrorCode;
  readonly message: string;
} | null {
  const lowerUrl = tab.url.toLowerCase();
  const lowerTitle = tab.title.toLowerCase();
  if (
    /\/sorry\/index|recaptcha|\/checkpoint|\/challenge\//.test(lowerUrl) ||
    /verify you are human|unusual traffic/.test(lowerTitle)
  ) {
    return {
      errorCode: 'VERIFICATION_REQUIRED',
      message: `${serviceLabel} 页面触发安全验证，请手动处理后重检`,
    };
  }
  if (lowerUrl.includes('accounts.google.com')) {
    return {
      errorCode: 'LOGIN_REQUIRED',
      message: `${serviceLabel} 页面需要 Google 登录，请完成后重检`,
    };
  }
  return null;
}

export function registerOcrTranslateServiceDrivers(deps: {
  readonly host: PluginHostSdk;
  readonly service: OcrTranslateService;
  readonly workerClient: TranslateWorkerClient;
  readonly lensWorkerClient?: LensWorkerClient;
}): { readonly unregister: () => void } {
  const { host, service, workerClient } = deps;
  const lensWorkerClient = deps.lensWorkerClient ?? service.getLensWorkerClient();
  const translateHealth = new Map<string, CachedServiceHealth>();
  const lensHealth = new Map<string, CachedServiceHealth>();

  service.setServiceStatusObserver((event) => {
    const targetMap = event.serviceId === 'google-translate' ? translateHealth : lensHealth;
    targetMap.set(event.profileId, {
      status: event.status,
      ...(event.tabId !== undefined ? { tabId: event.tabId } : {}),
      ...(event.url !== undefined ? { url: event.url } : {}),
      ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
      ...(event.message !== undefined ? { message: event.message } : {}),
    });
  });

  const reconcileService = (
    serviceLabel: string,
    healthMap: Map<string, CachedServiceHealth>,
    profileId: string,
    tabs: readonly PluginBrowserTabInfo[],
    trackedTabId: number | undefined,
    matchesUrl: (url: string) => boolean,
    closedMessage: string,
  ) => {
    const cached = healthMap.get(profileId);
    const trackedTab =
      trackedTabId !== undefined && trackedTabId > 0
        ? tabs.find((t) => t.tabId === trackedTabId)
        : cached?.tabId !== undefined && cached.tabId > 0
          ? tabs.find((t) => t.tabId === cached.tabId)
          : undefined;

    if (trackedTab) {
      const urlIssue = classifyUrlGateOrLogin(trackedTab, serviceLabel);
      if (urlIssue) {
        return {
          status: 'error' as const,
          errorCode: urlIssue.errorCode,
          message: urlIssue.message,
          tabId: trackedTab.tabId,
          url: trackedTab.url,
        };
      }
      if (
        cached?.status === 'error' &&
        cached.tabId === trackedTab.tabId &&
        (cached.errorCode === 'VERIFICATION_REQUIRED' || cached.errorCode === 'LOGIN_REQUIRED')
      ) {
        return {
          status: 'error' as const,
          errorCode: cached.errorCode,
          message: cached.message || `${serviceLabel} 存在未解除的安全/登录限制`,
          tabId: trackedTab.tabId,
          url: trackedTab.url,
        };
      }
      if (matchesUrl(trackedTab.url)) {
        return {
          status: 'ready' as const,
          tabId: trackedTab.tabId,
          url: trackedTab.url,
        };
      }
    }

    const fallbackTab = tabs.find((t) => matchesUrl(t.url));
    if (!fallbackTab) {
      return {
        status: 'error' as const,
        errorCode: 'TAB_CLOSED' as const,
        message: closedMessage,
      };
    }

    const fallbackIssue = classifyUrlGateOrLogin(fallbackTab, serviceLabel);
    if (fallbackIssue) {
      return {
        status: 'error' as const,
        errorCode: fallbackIssue.errorCode,
        message: fallbackIssue.message,
        tabId: fallbackTab.tabId,
        url: fallbackTab.url,
      };
    }

    if (
      cached?.status === 'error' &&
      cached.tabId === fallbackTab.tabId &&
      (cached.errorCode === 'VERIFICATION_REQUIRED' || cached.errorCode === 'LOGIN_REQUIRED')
    ) {
      return {
        status: 'error' as const,
        errorCode: cached.errorCode,
        message: cached.message || `${serviceLabel} 存在未解除的安全/登录限制`,
        tabId: fallbackTab.tabId,
        url: fallbackTab.url,
      };
    }

    return {
      status: 'ready' as const,
      tabId: fallbackTab.tabId,
      url: fallbackTab.url,
    };
  };

  host.services?.registerDriver('google-translate', {
    async ensureReady({ profileId, signal }) {
      const onlineProfiles = await host.profiles.list({ onlineOnly: true }).catch(() => []);
      const profile = onlineProfiles.find((p) => p.id === profileId && p.online);
      if (!profile) {
        const msg = `浏览器 ${profileId} 未在线，无法启动 Google 翻译`;
        translateHealth.set(profileId, {
          status: 'error',
          errorCode: 'BROWSER_OFFLINE',
          message: msg,
        });
        return { ok: false, errorCode: 'BROWSER_OFFLINE', message: msg };
      }

      const res = host.workers?.isSupported(profileId)
        ? await workerClient.checkReady(profileId, signal, { active: true })
        : profile.supportsAgentBrowser
          ? await service.verifyTranslateLegacy(profileId, signal)
          : {
              ok: false,
              errorCode: 'CAPABILITY_MISSING' as const,
              message: `浏览器 ${profileId} 不支持 TabWorker 或 Agent Browser`,
            };

      translateHealth.set(profileId, {
        status: res.ok ? 'ready' : 'error',
        ...(res.tabId !== undefined ? { tabId: res.tabId } : {}),
        ...(res.url !== undefined ? { url: res.url } : {}),
        ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      });
      host.events.emit('ocr-updated');
      return res;
    },
    async disable({ profileId, tabId }) {
      translateHealth.delete(profileId);
      await service.disableTranslateTab(profileId, tabId);
      host.events.emit('ocr-updated');
    },
    reconcile({ profileId, tabs }) {
      return reconcileService(
        'Google 翻译',
        translateHealth,
        profileId,
        tabs,
        workerClient.getTrackedTab(profileId)?.tabId ?? service.getManagedTranslateTabId(profileId),
        matchesTranslateUrl,
        'Google 翻译标签页已关闭',
      );
    },
  });

  host.services?.registerDriver('google-lens', {
    async ensureReady({ profileId, signal }) {
      const res = await service.verifyLensReady(profileId, signal);
      lensHealth.set(profileId, {
        status: res.ok ? 'ready' : 'error',
        ...(res.tabId !== undefined ? { tabId: res.tabId } : {}),
        ...(res.url !== undefined ? { url: res.url } : {}),
        ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
        ...(res.message !== undefined ? { message: res.message } : {}),
      });
      host.events.emit('ocr-updated');
      return res;
    },
    async disable({ profileId, tabId }) {
      lensHealth.delete(profileId);
      await service.disableLensTab(profileId, tabId);
      host.events.emit('ocr-updated');
    },
    reconcile({ profileId, tabs }) {
      return reconcileService(
        'Google Lens',
        lensHealth,
        profileId,
        tabs,
        lensWorkerClient.getTrackedTab(profileId)?.tabId ?? service.getManagedLensTabId(profileId),
        isGoogleLensUrl,
        'Google Lens 标签页已关闭',
      );
    },
  });

  return {
    unregister: () => {
      service.setServiceStatusObserver(null);
      host.services?.unregisterDriver('google-translate');
      host.services?.unregisterDriver('google-lens');
    },
  };
}
