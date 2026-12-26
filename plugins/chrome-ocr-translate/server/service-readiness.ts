import type { PluginErrorCode } from '../../../src/shared/plugin-sdk.js';
import { isGoogleLensUrl } from './providers/google-lens-provider.js';
import { LENS_SEARCH_GOOD_URL } from './providers/lens-fast-ocr-helper.js';
import {
  GoogleTranslateProvider,
  checkSessionVerificationGate,
} from './providers/google-translate-provider.js';
import type {
  PluginBrowserSessionHandle,
  PluginBrowserTabInfo,
  PluginHostSdk,
  ProviderId,
} from './types.js';
import {
  LENS_RELOAD_REQUIRED_MESSAGE,
  LensWorkerClient,
  isExtensionVersionSupportedForLensWorker,
  isMissingGoogleHostPermissionError,
} from './worker-lens-client.js';
import {
  TRANSLATE_SERVICE_URL,
  TranslateWorkerClient,
  classifyPluginErrorCode,
  errorMessageOf,
} from './worker-translate-client.js';

export interface ReadinessProbeResult {
  readonly ok: boolean;
  readonly tabId?: number;
  readonly url?: string;
  readonly errorCode?: PluginErrorCode;
  readonly message?: string;
}

export class TranslateLensTabManager {
  private readonly managedTranslateTabs = new Map<string, number>();
  private readonly managedLensTabs = new Map<string, number>();
  private readonly ownedLensTabKeys = new Set<string>();

  private readonly lensWorkerClient: LensWorkerClient;

  constructor(
    private readonly host: PluginHostSdk,
    private readonly workerClient: TranslateWorkerClient,
    private readonly translateProvider: GoogleTranslateProvider,
    lensWorkerClient?: LensWorkerClient,
  ) {
    this.lensWorkerClient = lensWorkerClient ?? new LensWorkerClient(host);
  }

  getManagedTranslateTabId(profileId: string): number | undefined {
    return this.managedTranslateTabs.get(profileId);
  }

  getManagedLensTabId(profileId: string): number | undefined {
    return this.managedLensTabs.get(profileId);
  }

  async dispose(): Promise<void> {
    const tabsToClose: Array<[string, number]> = [...this.managedTranslateTabs.entries()];
    this.managedTranslateTabs.clear();

    for (const key of this.ownedLensTabKeys) {
      const sep = key.lastIndexOf('::');
      if (sep <= 0) continue;
      const profileId = key.slice(0, sep);
      const tabId = Number(key.slice(sep + 2));
      if (Number.isFinite(tabId) && tabId > 0) {
        tabsToClose.push([profileId, tabId]);
      }
    }
    this.managedLensTabs.clear();
    this.ownedLensTabKeys.clear();

    if (tabsToClose.length > 0 && this.host.browser.closeTab) {
      const closeTab = this.host.browser.closeTab;
      await Promise.allSettled(
        tabsToClose.map(([profileId, tabId]) => closeTab(profileId, tabId).catch(() => false)),
      );
    }
  }

  async withSession<T>(
    opts: {
      readonly profileId: string;
      readonly providerId: ProviderId;
      readonly files?: readonly string[];
      readonly signal: AbortSignal;
      readonly purpose: string;
    },
    work: (session: PluginBrowserSessionHandle) => Promise<T>,
  ): Promise<T> {
    let listSucceeded = false;
    const tabs: PluginBrowserTabInfo[] =
      (await this.host.browser
        .listTabs?.(opts.profileId)
        .then((res) => {
          listSucceeded = true;
          return res;
        })
        .catch(() => [])) ?? [];

    if (opts.providerId === 'google-translate') {
      const previousManagedId = this.managedTranslateTabs.get(opts.profileId);
      if (
        listSucceeded &&
        previousManagedId !== undefined &&
        !tabs.some((t) => t.tabId === previousManagedId)
      ) {
        this.managedTranslateTabs.delete(opts.profileId);
      }

      const translateTabs = tabs.filter((t) => /^https:\/\/translate\.google\.com/i.test(t.url));
      const managedTabId = this.managedTranslateTabs.get(opts.profileId);
      const existingTab =
        (managedTabId !== undefined
          ? translateTabs.find((t) => t.tabId === managedTabId)
          : undefined) ?? translateTabs[0];

      return await this.host.browser.withSession(
        {
          profileId: opts.profileId,
          initialUrl: 'about:blank',
          ...(existingTab ? { reuseTabId: existingTab.tabId, skipInitialGotoIfReused: true } : {}),
          ...(opts.files ? { files: opts.files } : {}),
          keepTabOpen: true,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal: opts.signal,
          purpose: opts.purpose,
        },
        async (session) => {
          if (!session.reusedExistingTab && typeof session.tabId === 'number') {
            this.managedTranslateTabs.set(opts.profileId, session.tabId);
          }
          return await work(session);
        },
      );
    }

    const prevLensId = this.managedLensTabs.get(opts.profileId);
    if (listSucceeded && prevLensId !== undefined && !tabs.some((t) => t.tabId === prevLensId)) {
      this.managedLensTabs.delete(opts.profileId);
      this.ownedLensTabKeys.delete(`${opts.profileId}::${prevLensId}`);
    }

    const lensTabs = tabs.filter((t) => isGoogleLensUrl(t.url));
    const managedLensId = this.managedLensTabs.get(opts.profileId);
    const existingLensTab =
      (managedLensId !== undefined ? lensTabs.find((t) => t.tabId === managedLensId) : undefined) ??
      lensTabs[0];

    return await this.host.browser.withSession(
      {
        profileId: opts.profileId,
        initialUrl: 'about:blank',
        ...(existingLensTab
          ? { reuseTabId: existingLensTab.tabId, skipInitialGotoIfReused: true }
          : {}),
        ...(opts.files ? { files: opts.files } : {}),
        keepTabOpen: true,
        allowAutoLaunch: false,
        closeBrowserOnFinish: false,
        signal: opts.signal,
        purpose: opts.purpose,
      },
      async (session) => {
        if (typeof session.tabId === 'number' && session.tabId > 0) {
          this.managedLensTabs.set(opts.profileId, session.tabId);
          if (!session.reusedExistingTab) {
            this.ownedLensTabKeys.add(`${opts.profileId}::${session.tabId}`);
          }
        }
        return await work(session);
      },
    );
  }

  async verifyTranslateLegacy(
    profileId: string,
    signal: AbortSignal,
    reserveSlot: (
      ids: readonly string[],
      requested: string | undefined,
      sig?: AbortSignal,
    ) => Promise<
      { ok: true; release: () => void; signal: AbortSignal } | { ok: false; error: string }
    >,
  ): Promise<ReadinessProbeResult> {
    const slotRes = await reserveSlot([profileId], profileId, signal);
    if (!slotRes.ok) {
      return { ok: false, errorCode: 'BUSINESS_ERROR', message: slotRes.error };
    }
    try {
      return await this.withSession(
        {
          profileId,
          providerId: 'google-translate',
          signal: slotRes.signal,
          purpose: 'chrome-ocr-translate:service-check-translate',
        },
        async (session) => {
          const targetUrl = this.translateProvider.buildInitialTextUrl('auto', 'zh-CN');
          if (!/^https:\/\/translate\.google\.com/i.test(session.page.url())) {
            await session.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          }
          const gate = await checkSessionVerificationGate(session);
          const currentUrl = session.page.url() || TRANSLATE_SERVICE_URL;
          if (gate.blocked) {
            return {
              ok: false,
              ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
              url: currentUrl,
              errorCode: 'VERIFICATION_REQUIRED' as const,
              message: gate.message ?? 'VERIFICATION_REQUIRED',
            };
          }
          if (currentUrl.toLowerCase().includes('accounts.google.com')) {
            return {
              ok: false,
              ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
              url: currentUrl,
              errorCode: 'LOGIN_REQUIRED' as const,
              message: 'Google 翻译需要登录账号',
            };
          }
          return {
            ok: true,
            ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
            url: currentUrl,
          };
        },
      );
    } catch (err) {
      return {
        ok: false,
        errorCode: classifyPluginErrorCode(err),
        message: errorMessageOf(err, 'Google 翻译检测失败'),
      };
    } finally {
      slotRes.release();
    }
  }

  async verifyLensReady(
    profileId: string,
    signal: AbortSignal,
    reserveSlot: (
      ids: readonly string[],
      requested: string | undefined,
      sig?: AbortSignal,
    ) => Promise<
      { ok: true; release: () => void; signal: AbortSignal } | { ok: false; error: string }
    >,
  ): Promise<ReadinessProbeResult> {
    const onlineProfiles = await this.host.profiles.list({ onlineOnly: true }).catch(() => []);
    const found = onlineProfiles.find((p) => p.id === profileId && p.online);
    if (!found) {
      return {
        ok: false,
        errorCode: 'BROWSER_OFFLINE',
        message: `浏览器 ${profileId} 未在线，无法启动 Google Lens`,
      };
    }

    if (this.host.workers?.isSupported(profileId)) {
      if (isExtensionVersionSupportedForLensWorker(found)) {
        this.lensWorkerClient.clearIneligible(profileId);
        const workerRes = await this.lensWorkerClient.checkReady(profileId, signal, {
          active: false,
        });
        if (workerRes.ok) {
          return workerRes;
        }
        if (isMissingGoogleHostPermissionError(workerRes.message)) {
          this.lensWorkerClient.markIneligible(profileId);
          if (!found.supportsAgentBrowser) {
            return {
              ok: false,
              errorCode: 'CAPABILITY_MISSING',
              message: LENS_RELOAD_REQUIRED_MESSAGE,
            };
          }
        } else {
          return workerRes;
        }
      } else {
        this.lensWorkerClient.markIneligible(profileId);
        if (!found.supportsAgentBrowser) {
          return {
            ok: false,
            errorCode: 'CAPABILITY_MISSING',
            message: LENS_RELOAD_REQUIRED_MESSAGE,
          };
        }
      }
    }

    if (!found.supportsAgentBrowser) {
      return {
        ok: false,
        errorCode: 'CAPABILITY_MISSING',
        message: `浏览器 ${profileId} 不支持 Agent Browser，无法使用 Google Lens`,
      };
    }

    const slotRes = await reserveSlot([profileId], profileId, signal);
    if (!slotRes.ok) {
      return { ok: false, errorCode: 'BUSINESS_ERROR', message: slotRes.error };
    }
    try {
      const tabs = (await this.host.browser.listTabs?.(profileId).catch(() => [])) ?? [];
      const trackedId = this.managedLensTabs.get(profileId);
      const existingTab =
        (trackedId !== undefined ? tabs.find((t) => t.tabId === trackedId) : undefined) ??
        tabs.find((t) => isGoogleLensUrl(t.url));

      return await this.host.browser.withSession(
        {
          profileId,
          initialUrl: LENS_SEARCH_GOOD_URL,
          ...(existingTab ? { reuseTabId: existingTab.tabId, skipInitialGotoIfReused: true } : {}),
          keepTabOpen: true,
          allowAutoLaunch: false,
          closeBrowserOnFinish: false,
          signal: slotRes.signal,
          purpose: 'chrome-ocr-translate:service-check-lens',
        },
        async (session) => {
          if (typeof session.tabId === 'number' && session.tabId > 0) {
            this.managedLensTabs.set(profileId, session.tabId);
            if (!session.reusedExistingTab) {
              this.ownedLensTabKeys.add(`${profileId}::${session.tabId}`);
            }
          }
          if (!existingTab) {
            await session.page.waitForTimeout(800);
          }
          const gate = await checkSessionVerificationGate(session);
          const currentUrl = session.page.url() || LENS_SEARCH_GOOD_URL;
          if (gate.blocked) {
            return {
              ok: false,
              ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
              url: currentUrl,
              errorCode: 'VERIFICATION_REQUIRED' as const,
              message: gate.message ?? 'VERIFICATION_REQUIRED',
            };
          }
          if (currentUrl.toLowerCase().includes('accounts.google.com')) {
            return {
              ok: false,
              ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
              url: currentUrl,
              errorCode: 'LOGIN_REQUIRED' as const,
              message: 'Google Lens 需要登录账号',
            };
          }
          return {
            ok: true,
            ...(typeof session.tabId === 'number' ? { tabId: session.tabId } : {}),
            url: currentUrl,
          };
        },
      );
    } catch (err) {
      return {
        ok: false,
        errorCode: classifyPluginErrorCode(err),
        message: errorMessageOf(err, 'Google Lens 检测失败'),
      };
    } finally {
      slotRes.release();
    }
  }

  async disableTranslateTab(profileId: string, tabId?: number): Promise<void> {
    const ownedInWorker = tabId !== undefined && this.workerClient.isOwnedTab(profileId, tabId);
    const legacyManaged = this.managedTranslateTabs.get(profileId);
    const ownedLegacy =
      legacyManaged !== undefined && (tabId === undefined || legacyManaged === tabId);
    const targetTabId = tabId ?? legacyManaged;

    this.workerClient.forgetTab(profileId, targetTabId);
    if (ownedLegacy) {
      this.managedTranslateTabs.delete(profileId);
    }

    if ((ownedInWorker || ownedLegacy) && targetTabId !== undefined && targetTabId > 0) {
      await this.host.browser.closeTab?.(profileId, targetTabId).catch(() => false);
    }
  }

  async disableLensTab(profileId: string, tabId?: number): Promise<void> {
    const ownedInWorker = tabId !== undefined && this.lensWorkerClient.isOwnedTab(profileId, tabId);
    const legacyManaged = this.managedLensTabs.get(profileId);
    const ownedLegacy =
      legacyManaged !== undefined && (tabId === undefined || legacyManaged === tabId);
    const targetTabId =
      tabId ?? legacyManaged ?? this.lensWorkerClient.getTrackedTab(profileId)?.tabId;

    this.lensWorkerClient.forgetTab(profileId, targetTabId);
    if (ownedLegacy) {
      this.managedLensTabs.delete(profileId);
    }
    let closedOwnedLegacy = false;
    if (targetTabId !== undefined && targetTabId > 0) {
      closedOwnedLegacy = this.ownedLensTabKeys.delete(`${profileId}::${targetTabId}`);
    }
    if ((ownedInWorker || closedOwnedLegacy) && targetTabId !== undefined && targetTabId > 0) {
      await this.host.browser.closeTab?.(profileId, targetTabId).catch(() => false);
    }
  }
}
