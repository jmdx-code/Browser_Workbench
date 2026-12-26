import { createHash, randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { Core, Peer } from '../bridge/core.js';
import type { GlobalAccountAbnormalReporter } from '../application/account-abnormal-reporter.js';
import {
  inferAbnormalScopeFromUrl,
  inferAbnormalStateFromCodeOrMessage,
} from '../application/account-abnormal-reporter.js';
import { sleepAbortable, throwIfAborted, type Workboard } from '../application/workboard.js';
import type { Awaitable } from '../domain/persistence.js';
import { classifyFacebookAbnormalUrl } from '../shared/facebook-browse-route.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import type { TabProof } from '../shared/kernel-state.js';
import type { ProfileLifecyclePort } from '../shared/profile-lifecycle.js';
import type { Binding } from '../shared/task-execution.js';
import { FacebookGroupSessionHelper } from './facebook-group-session.js';
import { prepareFacebookWorkspace } from './facebook-workspace-preparation.js';
import type { KernelBridge } from './kernel-bridge.js';
export type FacebookSessionConnection = Awaited<ReturnType<KernelBridge['connectFacebook']>>;
export type FacebookSessionIdentity = Awaited<ReturnType<KernelBridge['inspectFacebookIdentity']>>;
export type FacebookPreparedWorkspace = Awaited<ReturnType<typeof prepareFacebookWorkspace>>;
export interface BrowserSessionLease {
  readonly profileId: string;
  readonly accountId: string;
  readonly accountName?: string | undefined;
  readonly actor?: FacebookSessionIdentity['actor'] | undefined;
  readonly peer: Peer;
  readonly connection: FacebookSessionConnection;
  readonly page: Page;
  readonly proof: TabProof | undefined;
  readonly identityProof?: TabProof | undefined;
  readonly signal: AbortSignal;
  guard(): void;
  setStepId(stepId: string): void;
  execOp<T>(label: string, work: () => Promise<T>): Promise<T>;
  rebindCurrentConnection?(conn: FacebookSessionConnection): {
    connection: FacebookSessionConnection;
    page: Page;
    proof: TabProof | undefined;
  };
  reconnectWithFiles(
    files: readonly string[],
    beforeReconnect?: () => Promise<void>,
  ): Promise<{ connection: FacebookSessionConnection; page: Page; proof: TabProof | undefined }>;
}
export interface BrowserSessionLeaseDeps {
  readonly core: Core;
  readonly kernel: KernelBridge;
  readonly workboard?: Workboard | undefined;
  readonly profileLifecycle?: ProfileLifecyclePort | undefined;
  readonly accountAbnormalReporter?: GlobalAccountAbnormalReporter | undefined;
  readonly ensureExtensionReady?: ((peer: Peer) => Promise<void>) | undefined;
  readonly otherModuleBusy?: ((profileId: string) => Awaitable<boolean>) | undefined;
}
export interface BrowserSessionLeaseOptions {
  readonly profileId: string;
  readonly jobId: string;
  readonly stepId?: string;
  readonly purpose?: string;
  readonly expectedAccountId?: string | null;
  readonly files?: readonly string[];
  readonly storyMode?: boolean;
  readonly allowAutoLaunch?: boolean;
  readonly launchTimeoutMs?: number;
  readonly closeBrowserOnFinish?: boolean;
  readonly signal: AbortSignal;
  readonly skipInitialIdleWait?: boolean;
  readonly waitIdleBeforePrepareMs?: number;
  readonly waitIdleAfterPrepareMs?: number;
  readonly retryTransientPrepare?: boolean;
  readonly prepareRetryDelayMs?: number;
  readonly preferExistingTab?: boolean;
  readonly allowTempIdentityTab?: boolean;
  readonly catchIdleInspectError?: boolean;
  readonly requireIdentityProof?: boolean;
  readonly requireConnectionProof?: boolean;
  readonly retryTransientConnect?: boolean;
  readonly skipAutoAbnormalReport?: boolean;
  readonly missingPageMessage?: string;
  readonly customGuard?: (ctx: {
    peer: Peer;
    connection: FacebookSessionConnection | null;
  }) => void;
  readonly beforePrepare?: (ctx: { peer: Peer; guard: () => void }) => Promise<unknown> | void;
  readonly afterPrepare?: (ctx: {
    peer: Peer;
    prepared: FacebookPreparedWorkspace;
    guard: () => void;
  }) => Promise<unknown> | void;
  readonly inspectIdentityFn?: (ctx: {
    peer: Peer;
    prepared: FacebookPreparedWorkspace;
    guard: () => void;
  }) => Promise<FacebookSessionIdentity>;
  readonly customCloseConnection?: (conn: FacebookSessionConnection) => Promise<void>;
}
export async function waitPeerIdle(options: {
  core: Core;
  profileId: string;
  signal?: AbortSignal | undefined;
  guard?: (() => Awaitable<void>) | undefined;
  timeoutMs?: number | undefined;
  clock?: { now?: () => number; sleep?: (ms: number) => Promise<void> } | undefined;
}): Promise<void> {
  const { core, profileId, signal, guard, timeoutMs = 12_000, clock } = options;
  const inspectIdle = async () => {
    if (typeof core.inspectKernelProfileIdle === 'function') {
      return core.inspectKernelProfileIdle(profileId);
    }
    const currentPeer = core.peers.get(profileId);
    const idleRes = <R extends 'PEER_OFFLINE' | 'NOT_SYNCED' | 'PHASE_RUNNING' | 'IDLE'>(
      idle: boolean,
      reason: R,
    ) => ({ idle, reason, unresolvedCount: 0, legacyFixtureCount: 0 });
    if (!currentPeer || !currentPeer.online) return idleRes(false, 'PEER_OFFLINE');
    if (!currentPeer.synced) return idleRes(false, 'NOT_SYNCED');
    if (currentPeer.phase !== undefined && currentPeer.phase !== 'PAUSED') {
      return idleRes(false, 'PHASE_RUNNING');
    }
    return idleRes(true, 'IDLE');
  };
  const reconcileRecovering = async () =>
    typeof core.reconcileRecoveringPeerIfPossible === 'function'
      ? core.reconcileRecoveringPeerIfPossible(profileId)
      : false;
  await FacebookGroupSessionHelper.waitKernelProfileIdle({
    inspectIdle,
    reconcileRecovering,
    guard: async () => {
      throwIfAborted(signal);
      if (guard) await guard();
    },
    timeoutMs,
    clock: {
      now: clock?.now ?? Date.now,
      sleep:
        clock?.sleep ??
        (signal ? (ms: number) => sleepAbortable(ms, signal) : (ms: number) => sleepAbortable(ms)),
    },
  });
}
function isPeerWindowOnline(peer: Peer | undefined): peer is Peer {
  return Boolean(peer && peer.online && peer.browserWindowCount !== 0);
}
function digestOp(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function isAccountAbnormalError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    /FACEBOOK_ACCOUNT_(?:LOGGED_OUT|RESTRICTED|VERIFICATION_REQUIRED)|LOGIN_REQUIRED|CHECKPOINT|ACCOUNT_CHANGED/.test(
      msg,
    ) || /受限|未登录|登录已失效|安全验证|身份验证|需要验证|停用/.test(msg)
  );
}
async function closeConnectionReliably(connection: FacebookSessionConnection): Promise<void> {
  const requestId = connection.stopRequestId;
  try {
    await connection.close(requestId);
    return;
  } catch {
    // Fallback to stopOnCloseFailure + retryClose or local disconnect
  }
  try {
    await connection.stopOnCloseFailure();
    const retryId = connection.stopRequestId;
    await connection.retryClose(retryId);
  } catch {
    await connection.closeLocalAfterDisconnect().catch(() => {});
  }
}
export async function withBrowserSession<T>(
  deps: BrowserSessionLeaseDeps,
  options: BrowserSessionLeaseOptions,
  fn: (lease: BrowserSessionLease) => Promise<T>,
): Promise<T> {
  const { core, kernel, workboard, profileLifecycle, accountAbnormalReporter } = deps;
  const { profileId, signal } = options;
  let currentConnection: FacebookSessionConnection | null = null;
  let abortListener: (() => void) | null = null;
  const closeConnection = (conn: FacebookSessionConnection) =>
    options.customCloseConnection
      ? options.customCloseConnection(conn)
      : closeConnectionReliably(conn);
  try {
    throwIfAborted(signal);
    let peer = core.peers.get(profileId);
    if (!isPeerWindowOnline(peer) || !peer.synced) {
      if (options.allowAutoLaunch === false || !profileLifecycle) {
        throw Error('BROWSER_OFFLINE');
      }
      const launchWork = async () => {
        throwIfAborted(signal);
        const current = core.peers.get(profileId);
        if (isPeerWindowOnline(current) && current.synced && current.phase === 'PAUSED') {
          return { ok: true as const };
        }
        return await profileLifecycle.launchProfile(profileId, {
          timeoutMs: options.launchTimeoutMs ?? 25_000,
        });
      };
      const launched = workboard
        ? await workboard.runStaggeredLaunch(signal, launchWork)
        : await launchWork();
      if (!launched.ok) {
        throw Error(launched.reason || launched.errorCode || 'BROWSER_LAUNCH_FAILED');
      }
    }
    throwIfAborted(signal);
    if (!options.skipInitialIdleWait) {
      if (options.waitIdleBeforePrepareMs !== undefined) {
        await waitPeerIdle({
          core,
          profileId,
          signal,
          timeoutMs: options.waitIdleBeforePrepareMs,
        });
        peer = core.peers.get(profileId);
      } else {
        const idleDeadline = Date.now() + 10_000;
        for (;;) {
          throwIfAborted(signal);
          peer = core.peers.get(profileId);
          if (isPeerWindowOnline(peer) && peer.synced && peer.phase === 'PAUSED') {
            const inspection = await core.inspectKernelProfileIdle(profileId);
            if (inspection.idle) break;
          }
          if (Date.now() >= idleDeadline) throw Error('BROWSER_SESSION_NOT_IDLE');
          await sleepAbortable(150, signal);
        }
      }
    }
    if (deps.ensureExtensionReady && peer) {
      await deps.ensureExtensionReady(peer);
      throwIfAborted(signal);
      const reloadedPeer = core.peers.get(profileId);
      if (!isPeerWindowOnline(reloadedPeer) || !reloadedPeer.synced) {
        const reloadWaitDeadline = Date.now() + 10_000;
        while (Date.now() < reloadWaitDeadline) {
          throwIfAborted(signal);
          const cand = core.peers.get(profileId);
          if (isPeerWindowOnline(cand) && cand.synced && cand.phase === 'PAUSED') {
            peer = cand;
            break;
          }
          await sleepAbortable(150, signal);
        }
      } else peer = reloadedPeer;
    }
    const activePeer = core.peers.get(profileId);
    const requirePausedPhase = !options.skipInitialIdleWait;
    if (
      !isPeerWindowOnline(activePeer) ||
      !activePeer.synced ||
      (requirePausedPhase && activePeer.phase !== 'PAUSED')
    ) {
      throw Error('BROWSER_OFFLINE');
    }
    let currentPeer = activePeer;
    const guard = () => {
      throwIfAborted(signal);
      if (options.customGuard) {
        options.customGuard({ peer: currentPeer, connection: currentConnection });
      } else if (
        core.peers.get(profileId) !== currentPeer ||
        !isPeerWindowOnline(currentPeer) ||
        !currentPeer.synced ||
        currentPeer.phase !== 'PAUSED'
      ) {
        throw Error('BROWSER_CONNECTION_LOST');
      }
      if (currentConnection?.failureReason === 'KERNEL_DEBUGGER_CANCELED_BY_USER') {
        throw Error('FACEBOOK_EXECUTION_CONTEXT_LOST');
      }
    };
    guard();
    if (options.beforePrepare) {
      await options.beforePrepare({ peer: currentPeer, guard });
      guard();
    }
    let prepared: FacebookPreparedWorkspace;
    try {
      prepared = await prepareFacebookWorkspace(
        kernel,
        currentPeer,
        undefined,
        guard,
        undefined,
        true,
      );
    } catch (prepErr) {
      if (
        !options.retryTransientPrepare ||
        !FacebookGroupSessionHelper.isTransientPrepareError(prepErr)
      ) {
        throw prepErr;
      }
      await sleepAbortable(options.prepareRetryDelayMs ?? 500, signal);
      guard();
      prepared = await prepareFacebookWorkspace(
        kernel,
        currentPeer,
        undefined,
        guard,
        undefined,
        true,
      );
    }
    guard();
    if (options.afterPrepare) {
      await options.afterPrepare({ peer: currentPeer, prepared, guard });
      guard();
    }
    if (options.waitIdleAfterPrepareMs !== undefined) {
      await waitPeerIdle({
        core,
        profileId,
        signal,
        guard,
        timeoutMs: options.waitIdleAfterPrepareMs,
      });
      guard();
    }
    const retryTransientContextRejection = async <R>(work: () => Promise<R>): Promise<R> => {
      try {
        return await work();
      } catch (error) {
        if (
          options.retryTransientConnect === false ||
          !(error instanceof Error) ||
          error.message !== 'KERNEL_CONTEXT_REJECTED' ||
          signal.aborted
        )
          throw error;
        await sleepAbortable(800, signal);
        const refreshed = core.peers.get(profileId);
        if (
          !refreshed ||
          !isPeerWindowOnline(refreshed) ||
          !refreshed.synced ||
          (requirePausedPhase && refreshed.phase !== 'PAUSED')
        )
          throw error;
        currentPeer = refreshed;
        guard();
        return await work();
      }
    };
    let identity:
      | NonNullable<Awaited<ReturnType<KernelBridge['inspectIdleFacebookPage']>>>
      | FacebookSessionIdentity;
    try {
      identity = await retryTransientContextRejection(async () => {
        if (options.inspectIdentityFn) {
          return await options.inspectIdentityFn({ peer: currentPeer, prepared, guard });
        }
        const idlePromise = kernel.inspectIdleFacebookPage(
          currentPeer,
          guard,
          Boolean(options.storyMode),
          options.preferExistingTab ?? false,
        );
        const idleIdentity =
          options.catchIdleInspectError === false
            ? await idlePromise
            : await idlePromise.catch(() => null);
        if (idleIdentity) return idleIdentity;
        return await kernel.inspectFacebookIdentity(
          currentPeer,
          guard,
          true,
          prepared.proof,
          true,
          Boolean(options.storyMode),
          options.allowTempIdentityTab ?? false,
        );
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error ?? '');
      if (
        !options.skipAutoAbnormalReport &&
        accountAbnormalReporter &&
        isAccountAbnormalError(error)
      ) {
        const state = inferAbnormalStateFromCodeOrMessage(msg);
        await accountAbnormalReporter({
          profileId,
          scope: 'global_route',
          state,
          reason: msg,
        }).catch(() => {});
      }
      throw error;
    }
    guard();
    if (options.requireIdentityProof && !identity.proof) {
      throw Error('GROUP_INVITER_TASK_TAB_REQUIRED');
    }
    const accountId = identity.actor.accountId;
    if (options.expectedAccountId && options.expectedAccountId !== accountId) {
      throw Error('ACCOUNT_CHANGED');
    }
    const connected = await retryTransientContextRejection(() =>
      kernel.connectFacebook(
        currentPeer,
        accountId,
        guard,
        identity.proof,
        Boolean(options.storyMode),
        options.files ? [...options.files] : [],
      ),
    );
    currentConnection = connected;
    const missingPageMsg = options.missingPageMessage ?? 'FACEBOOK_PAGE_MISSING';
    const initialProof: TabProof | undefined = connected.proof ?? identity.proof ?? prepared.proof;
    const initialPage = connected.browser.contexts()[0]?.pages()[0];
    if (!initialPage || (!initialProof && options.requireConnectionProof !== false)) {
      throw Error(missingPageMsg);
    }
    let currentProof: TabProof | undefined = initialProof;
    let currentPage: Page = initialPage;
    let activeFiles: string[] = options.files ? [...options.files] : [];
    let activeStepId = options.stepId ?? options.jobId;
    const purpose = options.purpose ?? 'workbench';
    abortListener = () => {
      const reason =
        typeof signal.reason === 'string' && signal.reason ? signal.reason : 'USER_STOP';
      currentConnection?.revokeInput(reason);
    };
    signal.addEventListener('abort', abortListener, { once: true });
    if (signal.aborted) {
      abortListener();
      throwIfAborted(signal);
    }
    const rebindCurrentConnection = (conn: FacebookSessionConnection) => {
      const nextPage = conn.browser.contexts()[0]?.pages()[0];
      const nextProof = conn.proof ?? currentProof;
      if (!nextPage || (!nextProof && options.requireConnectionProof !== false)) {
        throw Error(missingPageMsg);
      }
      currentConnection = conn;
      currentPage = nextPage;
      currentProof = nextProof;
      return { connection: conn, page: currentPage, proof: currentProof };
    };
    const reconnectWithFiles = async (
      files: readonly string[],
      beforeReconnect?: () => Promise<void>,
    ) => {
      activeFiles = [...files];
      guard();
      const activeConn = currentConnection;
      if (!activeConn) throw Error(missingPageMsg);
      const keepProof = activeConn.proof ?? currentProof ?? identity.proof;
      await closeConnection(activeConn);
      currentConnection = null;
      guard();
      if (beforeReconnect) {
        await beforeReconnect();
        guard();
      }
      const readyAfterClose = await prepareFacebookWorkspace(
        kernel,
        currentPeer,
        keepProof,
        guard,
        undefined,
        true,
      );
      guard();
      const reconnected = await kernel.connectFacebook(
        currentPeer,
        accountId,
        guard,
        readyAfterClose.proof,
        Boolean(options.storyMode),
        [...files],
      );
      return rebindCurrentConnection(reconnected);
    };
    const execOp = async <R>(label: string, work: () => Promise<R>): Promise<R> => {
      guard();
      const conn = () => {
        if (!currentConnection) throw Error('FACEBOOK_EXECUTION_CONTEXT_LOST');
        return currentConnection;
      };
      const tryReconnect = async (phase: string) => {
        try {
          await reconnectWithFiles(activeFiles);
        } catch (reconnectErr) {
          const reason =
            reconnectErr instanceof Error
              ? reconnectErr.message
              : String(reconnectErr ?? 'RECONNECT_FAILED');
          devDiag.emit('WARN', 'TASK_RUNNER', 'SESSION_RECONNECT_FAILED', {
            profileId,
            planId: options.jobId,
            stepId: activeStepId,
            reason: `${phase}:${reason}`.slice(0, 200),
          });
          if (
            reason.includes('KERNEL_DEBUGGER_CANCELED_BY_USER') ||
            currentConnection?.failureReason === 'KERNEL_DEBUGGER_CANCELED_BY_USER'
          ) {
            throw Error('KERNEL_DEBUGGER_CANCELED_BY_USER');
          }
        }
      };
      let ctx = await conn().context(accountId);
      if (!ctx && !signal.aborted && conn().failureReason !== 'KERNEL_DEBUGGER_CANCELED_BY_USER') {
        const livePeer = core.peers.get(profileId);
        if (isPeerWindowOnline(livePeer) && livePeer.synced) {
          await tryReconnect('pre_context');
          ctx = currentConnection
            ? await currentConnection.context(accountId).catch(() => null)
            : null;
        }
      }
      if (!ctx) throw Error('FACEBOOK_EXECUTION_CONTEXT_LOST');
      const binding: Binding = {
        ...ctx,
        operationId: randomUUID(),
        jobId: options.jobId,
        stepId: activeStepId,
        actionDigest: digestOp({ purpose, label, accountId }),
      };
      type Attempt = { ok: true; value: R } | { ok: false; error: unknown };
      let result: { value: Attempt; binding: Binding; targetUnavailableBeforeInput: boolean };
      try {
        result = await conn().execute<Attempt>(
          binding,
          async () => {
            try {
              return { ok: true, value: await work() };
            } catch (error) {
              return { ok: false, error };
            }
          },
          guard,
          async () => {
            currentConnection?.revokeInput('OP_FAILED');
          },
        );
      } catch (execError) {
        if (
          currentConnection?.failureReason &&
          currentConnection.failureReason !== 'KERNEL_DEBUGGER_CANCELED_BY_USER' &&
          !signal.aborted
        ) {
          await tryReconnect('exec_error');
        }
        throw execError;
      }
      const id = randomUUID();
      if (result.value.ok) {
        await conn()
          .reconcile(binding, {
            id,
            outcome: 'VERIFIED',
            evidenceDigest: digestOp({ binding, label, ok: true }),
          })
          .catch(() => {});
        return result.value.value;
      }
      const reconciled = await conn()
        .reconcile(binding, {
          id,
          outcome: 'NOT_APPLIED',
          evidenceDigest: digestOp({ binding, label, ok: false }),
        })
        .then(
          () => true,
          () => false,
        );
      const err = result.value.error;
      const currentUrl = currentPage ? currentPage.url() : '';
      const abnormalUrl = classifyFacebookAbnormalUrl(currentUrl);
      if (abnormalUrl && accountAbnormalReporter) {
        const state = inferAbnormalStateFromCodeOrMessage(abnormalUrl);
        const scope = inferAbnormalScopeFromUrl(currentUrl, true);
        await accountAbnormalReporter({
          profileId,
          scope,
          state,
          reason: abnormalUrl,
          accountId,
        }).catch(() => {});
      }
      if (
        (!reconciled || currentConnection?.failureReason) &&
        currentConnection?.failureReason !== 'KERNEL_DEBUGGER_CANCELED_BY_USER' &&
        !signal.aborted
      ) {
        await tryReconnect('reconcile_failed');
      }
      throw err instanceof Error ? err : Error(String(err ?? 'OP_FAILED'));
    };
    const lease: BrowserSessionLease = {
      profileId,
      accountId,
      accountName: identity.actor.name ?? accountId,
      actor: identity.actor,
      get peer() {
        return currentPeer;
      },
      get connection() {
        if (!currentConnection) throw Error('FACEBOOK_EXECUTION_CONTEXT_LOST');
        return currentConnection;
      },
      get page() {
        return currentPage;
      },
      get proof() {
        return currentProof;
      },
      identityProof: identity.proof,
      signal,
      guard,
      setStepId: (stepId: string) => {
        activeStepId = stepId;
      },
      execOp,
      rebindCurrentConnection,
      reconnectWithFiles,
    };
    return await fn(lease);
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener);
    if (currentConnection) {
      if (options.customCloseConnection) {
        await options.customCloseConnection(currentConnection);
      } else {
        await closeConnectionReliably(currentConnection).catch(() => {});
      }
    }
    if (options.closeBrowserOnFinish && profileLifecycle) {
      const busyElsewhere = deps.otherModuleBusy
        ? await Promise.resolve(deps.otherModuleBusy(profileId)).catch(() => true)
        : false;
      if (!busyElsewhere) {
        await profileLifecycle.closeProfile(profileId, { stopTasksFirst: false }).catch(() => {});
      }
    }
  }
}
