import { createHash, randomUUID } from 'node:crypto';
import type { Core } from '../bridge/core.js';
import type { CompatibleRepository } from '../domain/persistence.js';
import type {
  DirectPostBumpItem,
  DirectPostBumpResult,
  GoogleOAuthPort,
  LiveDirectBumpConfig,
  ScrapedPostMetrics,
  SheetAutomationBridgePort,
} from '../application/google-sheets-ports.js';
import { shuffleArray } from '../application/module-worker-pool.js';
import type { CheckDailyRiskLimitFn } from '../shared/daily-risk-limits.js';
import { devDiag } from '../shared/dev-diagnostics.js';
import type { BumperSettings, BumperTarget } from '../shared/group-bumper.js';
import type { PosterLog, PosterMaterial } from '../shared/group-poster.js';
import type { Binding } from '../shared/task-execution.js';
import {
  extractFacebookPostIdFromUrl,
  extractGroupIdFromPostUrl,
  inferBumperSourceMode,
  isDirectFacebookPostUrl,
  PAGE_TIMELINE_SYNTHETIC_GROUP_ID,
  type SheetGroupBumpMode,
  type SheetPageBumpMode,
} from '../shared/google-sheets.js';
import {
  returnToHomeSmoothly,
  type SpaNavExecOp,
} from './active-account-runtime/facebook-spa-navigator.js';
import { withBrowserSession } from './browser-session-lease.js';
import type { KernelBridge } from './kernel-bridge.js';
import type { SqliteGroupBumperRepository } from './group-bumper-store.js';
import type {
  FilesystemPosterMediaPreparer,
  GroupPosterBrowserAdapter,
} from './group-poster-runner.js';
import { type BumperPost, readBumperShareDialog, readGroupBumper } from './group-bumper-effects.js';
import {
  dismissFeatureInterventionDialogIfPresent,
  readGroupInvitationState,
} from './group-inviter-effects.js';
import { recoverBumperOperations } from './group-bumper-recovery.js';
import {
  normalizeBumperComment,
  observeBumperGraphql,
  observeBumperStoryShareGraphql,
} from './group-bumper-runner.js';
import {
  isActingAsFacebookPageIdentity,
  revealBumperControlIfNeeded,
  typeBumperComment,
} from './group-bumper/bumper-post-flow.js';
import { BUMPER_REACTION_IDS, projectBumperReactionTarget } from './bumper-reaction-target.js';
import { readBumperReactionFromServer } from './bumper-reaction-read.js';
import {
  normalizeFacebookUrlForWwwFetch,
  parseFacebookMetricsFromHtml,
  scrapeAuthenticatedPostMetricsInPage,
  scrapePublicPostMetricsAnon,
} from './google-sheets-html-metrics.js';
export { normalizeFacebookUrlForWwwFetch, parseFacebookMetricsFromHtml };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
type BumperConn = Awaited<ReturnType<KernelBridge['connectFacebook']>>;
const skippedBumpResult = (
  item: DirectPostBumpItem,
  skippedReason: string,
): DirectPostBumpResult => ({
  postCode: item.postCode,
  postUrl: item.postUrl,
  bumped: false,
  liked: false,
  commented: false,
  skippedReason,
});
function matchPostInSurface(
  posts: readonly BumperPost[],
  expectedPostId: string | undefined,
  allowSingleFallback: boolean,
): BumperPost | undefined {
  let post = expectedPostId
    ? posts.find((p) => p.postId === expectedPostId || p.postUrl.includes(expectedPostId))
    : undefined;
  if (!post && allowSingleFallback && posts.length === 1) {
    const onlyPost = posts[0];
    const numericMismatch =
      Boolean(expectedPostId && /^\d+$/.test(expectedPostId)) &&
      Boolean(onlyPost?.postId && /^\d+$/.test(onlyPost.postId)) &&
      onlyPost?.postId !== expectedPostId;
    if (onlyPost && !numericMismatch) post = onlyPost;
  }
  return post;
}
function isFatalBumpError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /受限|登录账号已变化|已停止|断开|checkpoint|login/i.test(msg);
}
async function closeBumperConnection(target: BumperConn): Promise<void> {
  const stopId = target.stopRequestId ?? randomUUID();
  try {
    await target.close(stopId);
  } catch {
    await target.stopOnCloseFailure().catch(() => {});
    const retryId = target.stopRequestId ?? stopId;
    await target.retryClose(retryId).catch(() => {});
  }
}
export class GoogleSheetsAutomationBridge implements SheetAutomationBridgePort {
  constructor(
    private readonly core: Core,
    private readonly getKernel: () => KernelBridge | null,
    private readonly posterBrowser: GroupPosterBrowserAdapter,
    private readonly mediaPreparer: FilesystemPosterMediaPreparer,
    private readonly bumperRepo: CompatibleRepository<SqliteGroupBumperRepository>,
    private readonly oauth?: GoogleOAuthPort | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly checkDailyRiskLimit?: CheckDailyRiskLimitFn,
  ) {}
  async prepareMaterialMedia(mediaSource: string): Promise<{
    localFilePath: string;
    mediaKind: 'image' | 'video';
    thumbnailDataUrl: string | null;
    isTemporaryCache?: boolean | undefined;
  }> {
    const oauth = this.oauth;
    const prepared = await this.mediaPreparer.prepareWithOAuthFallback(
      mediaSource,
      oauth ? () => oauth.getValidAccessToken() : undefined,
    );
    return {
      localFilePath: prepared.localFilePath,
      mediaKind: prepared.mediaKind === 'video' ? 'video' : 'image',
      thumbnailDataUrl: prepared.thumbnailDataUrl ?? null,
      isTemporaryCache: prepared.isTemporaryCache,
    };
  }
  async cleanupPreparedMedia(localFilePath: string): Promise<void> {
    await this.mediaPreparer.removeCachedDriveFile(localFilePath).catch(() => {});
  }
  async scrapePublicPostMetrics(input: {
    posts: Array<{ postCode: string; postUrl: string }>;
    signal?: AbortSignal | undefined;
  }): Promise<ScrapedPostMetrics[]> {
    return scrapePublicPostMetricsAnon({
      posts: input.posts,
      fetchImpl: this.fetchImpl,
      signal: input.signal,
    });
  }
  async switchProfilePageIdentity(input: {
    profileId: string;
    targetPageId: string;
    targetPageName?: string;
  }): Promise<boolean> {
    const { kernel, peer } = this.requireOnlinePeer(input.profileId, '切换专页浏览器离线或未就绪');
    const guard = () => {
      if (this.core.peers.get(input.profileId) !== peer || !peer.online || !peer.synced)
        throw new Error('浏览器连接已断开');
    };
    const normId = input.targetPageId.trim().toLowerCase();
    const normName = (input.targetPageName ?? '').trim().toLowerCase();
    const idle = await kernel.inspectIdleFacebookPage(peer, guard, false, true).catch(() => null);
    if (idle?.actor.accountId.trim().toLowerCase() === normId) return true;
    const { reading: switched } = await kernel.readFacebookMetadataPage(
      peer,
      guard,
      async (page) => {
        await page
          .goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 25_000 })
          .catch(() => null);
        await wait(1200);
        guard();
        const menuOpened = await page
          .evaluate(() => {
            const btn = Array.from(
              document.querySelectorAll<HTMLElement>('[role="banner"] [role="button"][aria-label]'),
            ).find((el) =>
              /个人主页|你的主页|帳號|账号|account|your profile/i.test(
                el.getAttribute('aria-label') ?? '',
              ),
            );
            if (!btn) return false;
            btn.click();
            return true;
          })
          .catch(() => false);
        if (!menuOpened) return false;
        await wait(1000);
        const clicked = await page
          .evaluate(
            ({ idLower, nameLower }: { idLower: string; nameLower: string }) => {
              const items = Array.from(
                document.querySelectorAll<HTMLElement>(
                  '[role="dialog"] [role="button"], [role="menu"] [role="menuitem"], [role="dialog"] a[href]',
                ),
              );
              const hit = items.find((el) => {
                const href = (el.getAttribute('href') ?? '').toLowerCase();
                const txt = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
                  .replace(/\s+/g, ' ')
                  .trim()
                  .toLowerCase();
                return (
                  (idLower && href.includes(idLower)) || (nameLower && txt.includes(nameLower))
                );
              });
              if (!hit) return false;
              hit.click();
              return true;
            },
            { idLower: normId, nameLower: normName },
          )
          .catch(() => false);
        if (clicked) {
          await wait(2500);
          await kernel.observeExternalPageAccount?.(input.profileId, page, null)?.catch(() => {});
        }
        return clicked;
      },
      undefined,
      30_000,
      { initialUrl: 'https://www.facebook.com/', forceNewTemporaryTab: true },
    );
    return Boolean(switched);
  }
  async publishScheduledMaterial(input: {
    profileId: string;
    material: PosterMaterial;
    targets: BumperTarget[];
    onPosted: (log: PosterLog, isTimeline: boolean) => Promise<void>;
    onStatus: (text: string) => void;
    cancelled: () => boolean;
  }): Promise<{ postedCount: number; timelinePosted: boolean; error?: string | undefined }> {
    const queue = [...input.targets];
    let postedCount = 0;
    let timelinePosted = false;
    let currentIsTimeline = false;
    const targetErrors: string[] = [];
    const files = input.material.localFilePath ? [input.material.localFilePath] : [];
    try {
      await this.posterBrowser.runProfileWorker(
        input.profileId,
        files,
        {
          maxConcurrentProfiles: 1,
          maxPostsPerAccount: Math.max(queue.length + 2, 20),
          materialsPerGroup: 1,
        },
        {
          runId: randomUUID(),
          cancelled: input.cancelled,
          status: input.onStatus,
          claimNextTask: async () => {
            const next = queue.shift();
            if (!next) return null;
            currentIsTimeline = next.id === PAGE_TIMELINE_SYNTHETIC_GROUP_ID;
            return { group: next, material: input.material };
          },
          returnTaskOnRestriction: () => {},
          onTargetError: (_groupId, reason) => {
            if (reason.trim()) targetErrors.push(reason.trim());
          },
          onTaskPosted: async (log) => {
            if (currentIsTimeline) timelinePosted = true;
            else postedCount++;
            await input.onPosted(log, currentIsTimeline);
          },
          canContinueAccount: async () => queue.length > 0 && !input.cancelled(),
        },
      );
      return {
        postedCount,
        timelinePosted,
        ...(targetErrors.length > 0 ? { error: targetErrors[0] } : {}),
      };
    } catch (err) {
      return {
        postedCount,
        timelinePosted,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  private async settleBumperOperation(
    activeConn: BumperConn,
    binding: Binding,
    applied: boolean,
    makeEvidence: (outcome: 'VERIFIED' | 'NOT_APPLIED' | 'ENDED_UNKNOWN') => unknown,
  ): Promise<void> {
    const outcome: 'VERIFIED' | 'NOT_APPLIED' | 'ENDED_UNKNOWN' = applied
      ? 'VERIFIED'
      : (activeConn.nativeMutationCalls[binding.operationId] ?? 0) === 0
        ? 'NOT_APPLIED'
        : 'ENDED_UNKNOWN';
    const resolution = await Promise.resolve(
      this.bumperRepo.setOperationResolution(binding.operationId, {
        id: randomUUID(),
        outcome,
        evidenceDigest: digest(makeEvidence(outcome)),
      }),
    ).catch(() => null);
    if (resolution && resolution.outcome !== 'ENDED_UNKNOWN') {
      await activeConn
        .reconcile(binding, { ...resolution, outcome: resolution.outcome })
        .then(() => this.bumperRepo.markOperationSettled(binding.operationId))
        .catch(() => {});
    }
  }
  private requireOnlinePeer(profileId: string, offlineMsg: string) {
    const kernel = this.getKernel();
    const peer = this.core.peers.get(profileId);
    if (!kernel || !peer || !peer.online || !peer.synced) throw new Error(offlineMsg);
    return { kernel, peer };
  }
  async bumpDirectPosts(input: {
    profileId: string;
    posts: DirectPostBumpItem[];
    settings: BumperSettings;
    pageSettings?: BumperSettings;
    groupBumpMode?: SheetGroupBumpMode;
    groupFallbackToDirect?: boolean;
    pageBumpMode?: SheetPageBumpMode;
    pageFallbackToDirect?: boolean;
    commentPool: string[];
    pageCommentPool?: string[];
    useSeparatePageComments?: boolean;
    resolveLiveConfig?: () => Promise<LiveDirectBumpConfig | null>;
    onPostBumped: (result: DirectPostBumpResult) => Promise<void>;
    onCommentConsumed?: ((comment: string) => Promise<void>) | undefined;
    onPageCommentConsumed?: ((comment: string) => Promise<void>) | undefined;
    onStatus: (text: string) => void;
    cancelled: () => boolean;
  }): Promise<DirectPostBumpResult[]> {
    const { kernel, peer } = this.requireOnlinePeer(input.profileId, '顶贴浏览器离线或内核未就绪');
    const guard = () => {
      if (input.cancelled()) throw new Error('顶贴任务已停止');
      if (this.core.peers.get(input.profileId) !== peer || !peer.online || !peer.synced)
        throw new Error('浏览器连接已断开');
    };
    const randomWait = async (minMs: number, maxMs = minMs) => {
      const total = minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1));
      for (let rem = total; rem > 0; rem -= 200) {
        guard();
        await wait(Math.min(200, rem));
      }
    };
    const runId = randomUUID();
    const jobId = randomUUID();
    const stepId = randomUUID();
    const results: DirectPostBumpResult[] = [];
    try {
      return await withBrowserSession(
        { core: this.core, kernel },
        {
          profileId: input.profileId,
          jobId,
          stepId,
          purpose: 'sheet-direct-bumper',
          allowAutoLaunch: false,
          skipInitialIdleWait: true,
          preferExistingTab: true,
          allowTempIdentityTab: false,
          catchIdleInspectError: false,
          requireConnectionProof: false,
          missingPageMessage: '任务页面不存在',
          signal: new AbortController().signal,
          customGuard: guard,
          beforePrepare: async ({ peer: activePeer, guard: leaseGuard }) => {
            await recoverBumperOperations(kernel, activePeer, this.bumperRepo, leaseGuard);
          },
          customCloseConnection: (c) => closeBumperConnection(c),
        },
        async (lease) => {
          const activeConn = lease.connection;
          const page = lease.page;
          const accountId = lease.accountId;
          const leaseGuard = lease.guard;
          const assertIdentity = async () => {
            const deadline = Date.now() + 12_000;
            for (;;) {
              leaseGuard();
              let st = await readGroupInvitationState(page, leaseGuard);
              if (st.verificationRequired) {
                await dismissFeatureInterventionDialogIfPresent(page, leaseGuard);
                st = await readGroupInvitationState(page, leaseGuard);
              }
              if (st.verificationRequired) throw new Error('受限 · 需要手机验证或操作受限');
              if (st.accountId !== null && st.accountId !== accountId)
                throw new Error('登录账号已变化，已停止顶贴');
              if (st.ready && st.accountId === accountId) return;
              if (Date.now() >= deadline) throw new Error('页面未就绪');
              await wait(250);
            }
          };
          const makeBinding = async (
            purpose: string,
            actionDigestData: Record<string, unknown>,
          ): Promise<Binding> => {
            const ctx = await activeConn.context(accountId);
            if (!ctx) throw new Error('账号控制上下文已失效');
            return {
              ...ctx,
              operationId: randomUUID(),
              jobId,
              stepId,
              actionDigest: digest({ purpose, accountId, ...actionDigestData }),
            };
          };
          const execSetup = async <T>(
            label: string,
            actionKind: 'setup_navigate' | 'setup_expand_comment' | 'setup_fill_comment',
            work: () => Promise<T>,
          ): Promise<T> => {
            await assertIdentity();
            const binding = await makeBinding('group-bumper', { label });
            await this.bumperRepo.prepareOperation({
              binding,
              runId,
              actionKind,
              groupId: '',
              groupName: '',
            });
            let succeeded = false;
            try {
              const res = await activeConn.execute<T>(binding, work, assertIdentity, () =>
                closeBumperConnection(activeConn),
              );
              succeeded = true;
              return res.value;
            } finally {
              await this.settleBumperOperation(
                activeConn,
                binding,
                succeeded,
                (settledOutcome) => ({
                  binding,
                  label,
                  settledOutcome,
                }),
              );
            }
          };
          const runBoundOperation = async <
            TNative extends { bindOperation(id: string): void; close(): Promise<void> },
          >(opts: {
            purpose: string;
            digestData: Record<string, unknown>;
            actionKind: 'submit_like' | 'submit_comment' | 'submit_story_share';
            effectiveGroupId: string;
            item: DirectPostBumpItem;
            postId: string;
            commentText?: string;
            preAct?: () => Promise<void>;
            createNative: () => TNative;
            run: (native: TNative) => Promise<boolean>;
            makeEvidence: (
              binding: Binding,
              applied: boolean,
              outcome: 'VERIFIED' | 'NOT_APPLIED' | 'ENDED_UNKNOWN',
            ) => unknown;
          }): Promise<boolean> => {
            if (opts.preAct) await opts.preAct();
            const native = opts.createNative();
            let opBinding: Binding | null = null;
            let applied = false;
            try {
              opBinding = await makeBinding(opts.purpose, opts.digestData);
              await this.bumperRepo.prepareOperation({
                binding: opBinding,
                runId,
                actionKind: opts.actionKind,
                groupId: opts.effectiveGroupId,
                groupName: opts.item.groupName || opts.effectiveGroupId,
                pageId: opts.item.pageId || null,
                pageName: opts.item.pageName || null,
                postId: opts.postId,
                postUrl: opts.item.postUrl,
                ...(opts.commentText !== undefined ? { commentText: opts.commentText } : {}),
              });
              native.bindOperation(opBinding.operationId);
              await activeConn.execute(
                opBinding,
                async () => {
                  applied = await opts.run(native);
                  return applied;
                },
                assertIdentity,
                () => closeBumperConnection(activeConn),
              );
              return applied;
            } finally {
              await native.close();
              if (opBinding) {
                const resolved = opBinding;
                await this.settleBumperOperation(activeConn, resolved, applied, (outcome) =>
                  opts.makeEvidence(resolved, applied, outcome),
                );
              }
            }
          };
          const [groupTodayMap, pageTodayMap] = await Promise.all([
            Promise.resolve(this.bumperRepo.todayCounts('group')).catch(
              () => ({}) as Record<string, number>,
            ),
            Promise.resolve(this.bumperRepo.todayCounts('page')).catch(
              () => ({}) as Record<string, number>,
            ),
          ]);
          let todayGroupUsed = groupTodayMap[input.profileId] ?? 0;
          let todayPageUsed = pageTodayMap[input.profileId] ?? 0;
          let cachedIsPageIdentity: boolean | null = null;
          let storyShareLimitReached = false;
          const checkStoryShareAllowed = async (
            postId: string,
            groupId: string,
          ): Promise<boolean> => {
            if (storyShareLimitReached) return false;
            if (cachedIsPageIdentity === null)
              cachedIsPageIdentity = await isActingAsFacebookPageIdentity(page).catch(() => false);
            if (cachedIsPageIdentity) {
              devDiag.record({
                level: 'INFO',
                category: 'GROUP_BUMPER',
                event: 'BUMPER_STORY_SHARE_UNAVAILABLE',
                profileId: input.profileId,
                data: {
                  groupId,
                  postId,
                  reason: 'page_identity_unsupported',
                  source: 'google-sheets',
                },
              });
              return false;
            }
            if (this.checkDailyRiskLimit) {
              const risk = await Promise.resolve(
                this.checkDailyRiskLimit(input.profileId, 'story-share'),
              ).catch(() => ({ allowed: true, reason: null }));
              if (!risk.allowed) {
                storyShareLimitReached = true;
                devDiag.record({
                  level: 'INFO',
                  category: 'GROUP_BUMPER',
                  event: 'BUMPER_STORY_SHARE_DAILY_LIMIT_SKIP',
                  profileId: input.profileId,
                  data: {
                    groupId,
                    postId,
                    reason: risk.reason ?? 'DAILY_RISK_LIMIT',
                    source: 'google-sheets',
                  },
                });
                return false;
              }
            }
            return true;
          };
          let liveDisabled = false;
          let liveGroupSettings = input.settings;
          let livePageSettings = input.pageSettings ?? input.settings;
          let liveGroupBumpMode = input.groupBumpMode ?? 'time_sort';
          let liveGroupFallback = input.groupFallbackToDirect !== false;
          let livePageBumpMode = input.pageBumpMode ?? 'page_timeline';
          let livePageFallback = input.pageFallbackToDirect !== false;
          let liveUseSeparatePageComments = Boolean(input.useSeparatePageComments);
          let liveIsPostStillNeeded:
            | ((postCode: string, postKind: 'group' | 'page') => Promise<boolean> | boolean)
            | undefined;
          let availableGroupComments = [...input.commentPool];
          let availablePageComments = liveUseSeparatePageComments
            ? [...(input.pageCommentPool ?? [])]
            : availableGroupComments;
          let lastSyncedGroupPoolKey = JSON.stringify(input.commentPool);
          let lastSyncedPagePoolKey = JSON.stringify(input.pageCommentPool ?? input.commentPool);
          const refreshLiveConfig = async (): Promise<boolean> => {
            if (!input.resolveLiveConfig) return !liveDisabled;
            const live = await input.resolveLiveConfig().catch(() => null);
            if (!live) return !liveDisabled;
            if (!live.enabled) {
              liveDisabled = true;
              return false;
            }
            liveGroupSettings = live.settings;
            livePageSettings = live.pageSettings;
            liveGroupBumpMode = live.groupBumpMode;
            liveGroupFallback = live.groupFallbackToDirect;
            livePageBumpMode = live.pageBumpMode;
            livePageFallback = live.pageFallbackToDirect;
            liveUseSeparatePageComments = live.useSeparatePageComments;
            liveIsPostStillNeeded = live.isPostStillNeeded;
            const nextGroupKey = JSON.stringify(live.commentPool);
            if (nextGroupKey !== lastSyncedGroupPoolKey) {
              lastSyncedGroupPoolKey = nextGroupKey;
              availableGroupComments = [...live.commentPool];
              if (!liveUseSeparatePageComments) availablePageComments = availableGroupComments;
            }
            const rawPagePool = liveUseSeparatePageComments
              ? live.pageCommentPool
              : live.commentPool;
            const nextPageKey = JSON.stringify(rawPagePool);
            if (nextPageKey !== lastSyncedPagePoolKey) {
              lastSyncedPagePoolKey = nextPageKey;
              availablePageComments = liveUseSeparatePageComments
                ? [...live.pageCommentPool]
                : availableGroupComments;
            }
            return true;
          };
          const resolveItemGroupId = (item: DirectPostBumpItem) =>
            item.groupId.trim() || extractGroupIdFromPostUrl(item.postUrl) || '-';
          const waitNativeConfirm = async (
            native: {
              restricted(): boolean;
              confirmed(): boolean;
              failed(): boolean;
              failureReason(): string;
            },
            timeoutMs: number,
            restrictErr: string,
          ) => {
            const until = Date.now() + timeoutMs;
            while (Date.now() < until) {
              guard();
              if (native.restricted()) throw new Error(restrictErr);
              if (native.confirmed()) return true;
              if (native.failed()) return false;
              await wait(250);
            }
            return false;
          };
          const readSurfaceSafe = async (opts: {
            groupId: string;
            pageId?: string;
            targetPostId?: string;
          }) => {
            let surface = await readGroupBumper(page, opts);
            if (surface.restricted && !surface.restrictionReason) {
              await dismissFeatureInterventionDialogIfPresent(page, guard);
              surface = await readGroupBumper(page, opts);
            }
            if (surface.restricted)
              throw new Error(`受限 · ${surface.restrictionReason ?? '账号操作受限'}`);
            return surface;
          };
          const interactWithMatchedPost = async (opts: {
            item: DirectPostBumpItem;
            initialPost: BumperPost;
            postKind: 'group' | 'page';
            effectiveGroupId: string;
            onCommentConsumed?: (comment: string) => Promise<void>;
          }): Promise<'done' | 'daily_limit'> => {
            const { item, postKind, effectiveGroupId, onCommentConsumed } = opts;
            if (!(await refreshLiveConfig())) return 'daily_limit';
            const effSettings = postKind === 'page' ? livePageSettings : liveGroupSettings;
            const comments =
              postKind === 'page' && liveUseSeparatePageComments
                ? availablePageComments
                : availableGroupComments;
            if (liveIsPostStillNeeded) {
              const needed = await Promise.resolve(
                liveIsPostStillNeeded(item.postCode, postKind),
              ).catch(() => true);
              if (!needed) {
                results.push(skippedBumpResult(item, '已达最新配置单帖顶贴上限'));
                return 'done';
              }
            }
            const dailyLimit = Math.max(1, effSettings.dailyMaxLikesPerAccount);
            const usedBefore = postKind === 'page' ? todayPageUsed : todayGroupUsed;
            if (usedBefore >= dailyLimit) {
              results.push(skippedBumpResult(item, `今日已达单号顶贴上限 (${dailyLimit})`));
              return 'daily_limit';
            }
            const anchor =
              opts.initialPost.postCSS ??
              opts.initialPost.likeCSS ??
              opts.initialPost.commentButtonCSS ??
              opts.initialPost.commentCSS;
            if (anchor) {
              await revealBumperControlIfNeeded(page.locator(anchor).first(), 1).catch(() => {});
            }
            await randomWait(2200, 4000);
            const numericTargetPostId = /^\d+$/.test(opts.initialPost.postId)
              ? opts.initialPost.postId
              : undefined;
            const readOpts = {
              groupId: effectiveGroupId,
              ...(item.pageId ? { pageId: item.pageId } : {}),
              ...(numericTargetPostId ? { targetPostId: numericTargetPostId } : {}),
            };
            const refreshedSurface = await readSurfaceSafe(readOpts).catch(() => null);
            let post =
              refreshedSurface?.posts.find((p) => p.postId === opts.initialPost.postId) ??
              opts.initialPost;
            if (!post.liked && post.reactionState === 'unknown' && post.feedbackId) {
              const freshState = await readBumperReactionFromServer(page, {
                actorId: accountId,
                postId: post.postId,
                feedbackId: post.feedbackId,
              }).catch(() => null);
              if (freshState?.state === 'active') {
                post = { ...post, liked: true, reactionState: 'active' };
              }
            }
            const wantLike = !post.liked && Math.random() * 100 < effSettings.likeProbability;
            let pickedCommentIndex = -1;
            let pickedComment: string | null = null;
            if (comments.length > 0 && Math.random() * 100 < effSettings.commentProbability) {
              pickedCommentIndex = Math.floor(Math.random() * comments.length);
              pickedComment = comments[pickedCommentIndex] ?? null;
            }
            const shareProb = effSettings.shareToStoryProbability ?? 0;
            let wantStoryShare = shareProb > 0 && Math.random() * 100 < shareProb;
            if (wantStoryShare)
              wantStoryShare = await checkStoryShareAllowed(post.postId, effectiveGroupId);
            let liked = false;
            let commented = false;
            let storyShared = false;
            if (wantLike && post.likeCSS) {
              const likeSelector = post.likeCSS;
              const targetPost = post;
              const reactionPool = effSettings.reactionTypes?.length
                ? effSettings.reactionTypes
                : (['care'] as const);
              const selectedReaction = effSettings.useLongPressReaction
                ? (reactionPool[Math.floor(Math.random() * reactionPool.length)] ?? 'care')
                : 'like';
              let activeReactionId = BUMPER_REACTION_IDS[selectedReaction];
              liked = await runBoundOperation({
                purpose: 'sheet-direct-bumper',
                digestData: { kind: 'like', postId: targetPost.postId },
                actionKind: 'submit_like',
                effectiveGroupId,
                item,
                postId: targetPost.postId,
                createNative: () =>
                  observeBumperGraphql(page, {
                    actorId: accountId,
                    feedbackId: targetPost.feedbackId ?? '',
                    kind: 'like',
                    profileId: input.profileId,
                    postId: targetPost.postId,
                    expectedReactionId: activeReactionId,
                  }),
                makeEvidence: (binding, applied, outcome) => ({ binding, liked: applied, outcome }),
                run: async (native) => {
                  await revealBumperControlIfNeeded(page.locator(likeSelector).first(), 1).catch(
                    () => {},
                  );
                  let clickSelector = likeSelector;
                  if (selectedReaction !== 'like') {
                    const hover = async () => {
                      guard();
                      await page.locator(likeSelector).first().hover({ timeout: 3000 });
                    };
                    await hover().catch(() => {});
                    const deadline = Date.now() + 1800;
                    let targetBtn: string | null = null;
                    let rehovered = false;
                    while (Date.now() < deadline) {
                      guard();
                      targetBtn = await page
                        .evaluate(projectBumperReactionTarget, {
                          postId: targetPost.postId,
                          feedbackId: targetPost.feedbackId ?? '',
                          reactionId: activeReactionId,
                        })
                        .catch(() => null);
                      if (targetBtn) break;
                      if (!rehovered && Date.now() > deadline - 800) {
                        rehovered = true;
                        await hover().catch(() => {});
                      }
                      await wait(180);
                    }
                    if (targetBtn) {
                      clickSelector = targetBtn;
                    } else {
                      activeReactionId = BUMPER_REACTION_IDS.like;
                      native.setExpectedReactionId(activeReactionId);
                    }
                  }
                  const loc = page.locator(clickSelector).first();
                  await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
                  await loc.click({ timeout: 4000 });
                  let ok = await waitNativeConfirm(native, 8000, '受限 · 账号点赞被限制');
                  if (!ok && targetPost.feedbackId) {
                    const fresh = await readBumperReactionFromServer(page, {
                      actorId: accountId,
                      postId: targetPost.postId,
                      feedbackId: targetPost.feedbackId,
                    }).catch(() => ({ state: 'unknown' as const, reactionId: null }));
                    if (fresh.state === 'active') ok = true;
                  }
                  return ok;
                },
              });
            }
            if (pickedComment && (post.commentCSS || post.commentButtonCSS)) {
              if (liked) await randomWait(2500, 5000);
              if (!post.commentCSS && post.commentButtonCSS) {
                const btnSel = post.commentButtonCSS;
                await execSetup('展开评论', 'setup_expand_comment', async () => {
                  const btn = page.locator(btnSel).first();
                  await revealBumperControlIfNeeded(btn, 1).catch(() => {});
                  await btn.click({ timeout: 4000 });
                  await wait(800);
                  return true;
                });
              }
              const refreshed = await readSurfaceSafe(readOpts);
              const refreshedPost = refreshed.posts.find((p) => p.postId === post.postId);
              const editorCss =
                refreshedPost?.commentCSS ?? (refreshedPost ? post.commentCSS : null);
              if (editorCss) {
                const commentValue = pickedComment;
                commented = await runBoundOperation({
                  purpose: 'sheet-direct-bumper',
                  digestData: { kind: 'comment', postId: post.postId },
                  actionKind: 'submit_comment',
                  effectiveGroupId,
                  item,
                  postId: post.postId,
                  commentText: commentValue,
                  preAct: async () => {
                    await execSetup('填写评论', 'setup_fill_comment', async () => {
                      await typeBumperComment(
                        page,
                        page.locator(editorCss).first(),
                        commentValue,
                        1,
                        guard,
                      );
                      return true;
                    });
                  },
                  createNative: () =>
                    observeBumperGraphql(page, {
                      actorId: accountId,
                      feedbackId: refreshedPost?.feedbackId ?? post.feedbackId ?? '',
                      kind: 'comment',
                      comment: commentValue,
                      profileId: input.profileId,
                      postId: post.postId,
                    }),
                  makeEvidence: (binding, applied, outcome) => ({
                    binding,
                    commented: applied,
                    outcome,
                  }),
                  run: async (native) => {
                    await page.locator(editorCss).first().press('Enter', { timeout: 4000 });
                    if (await waitNativeConfirm(native, 10_000, '受限 · 账号评论被限制'))
                      return true;
                    await native.waitForEvidence(2000, guard);
                    if (native.confirmed()) return true;
                    const readBack = await readGroupBumper(page, readOpts).catch(() => null);
                    const rbPost = readBack?.posts.find((p) => p.postId === post.postId);
                    const expectedNorm = normalizeBumperComment(commentValue);
                    return Boolean(
                      rbPost?.comments.some(
                        (c) =>
                          Boolean(c.id) &&
                          !/^client:/i.test(c.id) &&
                          (!c.authorId || c.authorId === accountId) &&
                          normalizeBumperComment(c.text) === expectedNorm,
                      ),
                    );
                  },
                });
              }
            }
            if (commented && pickedComment && effSettings.consumeCommentOnUse) {
              if (pickedCommentIndex >= 0) comments.splice(pickedCommentIndex, 1);
              await onCommentConsumed?.(pickedComment).catch(() => {});
            }
            if (wantStoryShare) {
              if (liked || commented) await randomWait(2000, 4000);
              let sharePost = await readSurfaceSafe(readOpts)
                .then((s) => s.posts.find((p) => p.postId === post.postId) ?? post)
                .catch(() => post);
              if (!sharePost.shareCSS && anchor) {
                await revealBumperControlIfNeeded(page.locator(anchor).first(), 1).catch(() => {});
                await randomWait(400, 700);
                sharePost = await readSurfaceSafe(readOpts)
                  .then((s) => s.posts.find((p) => p.postId === post.postId) ?? sharePost)
                  .catch(() => sharePost);
              }
              if (sharePost.shareCSS) {
                const shareBtnCss = sharePost.shareCSS;
                let storyButtonReady = false;
                try {
                  await execSetup('打开分享弹窗', 'setup_navigate', async () => {
                    const btn = page.locator(shareBtnCss).first();
                    await revealBumperControlIfNeeded(btn, 1).catch(() => {});
                    await btn.click({ timeout: 4000 });
                    const openEnd = Date.now() + 4500;
                    while (Date.now() < openEnd) {
                      guard();
                      const dlg = await readBumperShareDialog(page).catch(() => null);
                      if (dlg?.restricted) throw new Error('受限 · 账号分享功能被 Facebook 限制');
                      if (dlg?.open && dlg.storyButtonCSS) {
                        storyButtonReady = true;
                        return true;
                      }
                      await wait(200);
                    }
                    const finalDlg = await readBumperShareDialog(page).catch(() => null);
                    storyButtonReady = Boolean(finalDlg?.open && finalDlg.storyButtonCSS);
                    return storyButtonReady;
                  });
                  if (storyButtonReady) {
                    await randomWait(400, 900);
                    storyShared = await runBoundOperation({
                      purpose: 'sheet-direct-bumper',
                      digestData: { kind: 'story_share', postId: post.postId },
                      actionKind: 'submit_story_share',
                      effectiveGroupId,
                      item,
                      postId: post.postId,
                      createNative: () =>
                        observeBumperStoryShareGraphql(page, {
                          actorId: accountId,
                          postId: post.postId,
                          feedbackId: sharePost.feedbackId ?? post.feedbackId ?? undefined,
                          profileId: input.profileId,
                        }),
                      makeEvidence: (binding, applied, outcome) => ({
                        binding,
                        storyShared: applied,
                        outcome,
                      }),
                      run: async (native) => {
                        const dlg = await readBumperShareDialog(page);
                        if (dlg.restricted) throw new Error('受限 · 账号分享功能被 Facebook 限制');
                        if (!dlg.open || !dlg.storyButtonCSS) return false;
                        await page.locator(dlg.storyButtonCSS).first().click({ timeout: 4000 });
                        const checkDone = async () => {
                          if (native.restricted())
                            throw new Error('受限 · 账号分享功能被 Facebook 限制');
                          if (native.failed()) return false;
                          const d = await readBumperShareDialog(page).catch(() => null);
                          if (d?.restricted) throw new Error('受限 · 账号分享功能被 Facebook 限制');
                          return Boolean(
                            native.confirmed() ||
                            (d && !d.open && (native.anyMutationConfirmed() || d.toastConfirmed)),
                          );
                        };
                        const until = Date.now() + 10_000;
                        while (Date.now() < until) {
                          guard();
                          if (await checkDone()) return true;
                          if (native.failed()) return false;
                          await wait(250);
                        }
                        await native.waitForEvidence(2000, guard);
                        return checkDone();
                      },
                    });
                  }
                } finally {
                  const openDlg = await readBumperShareDialog(page).catch(() => null);
                  if (openDlg?.open) {
                    if (openDlg.closeButtonCSS) {
                      await page
                        .locator(openDlg.closeButtonCSS)
                        .first()
                        .click({ timeout: 2000 })
                        .catch(() => {});
                    } else {
                      await page.keyboard.press('Escape').catch(() => {});
                    }
                  }
                }
              }
            }
            const bumped = liked || commented || storyShared;
            const postRes: DirectPostBumpResult = {
              postCode: item.postCode,
              postUrl: item.postUrl,
              bumped,
              liked,
              commented,
              ...(storyShared ? { storyShared: true } : {}),
              ...(bumped ? {} : { skippedReason: post.liked ? '该号已赞过' : '未确认互动生效' }),
            };
            results.push(postRes);
            if (bumped) {
              if (postKind === 'page') todayPageUsed++;
              else todayGroupUsed++;
              await this.bumperRepo.record({
                id: randomUUID(),
                profileId: input.profileId,
                accountId,
                groupId: effectiveGroupId,
                groupName: item.groupName || effectiveGroupId,
                pageId: item.pageId || '-',
                pageName: item.pageName || item.pageId || '-',
                postId: post.postId,
                postUrl: item.postUrl,
                liked,
                commentText: commented ? pickedComment : null,
                ...(storyShared ? { storyShared: true } : {}),
                bumpedAt: Date.now(),
                sourceMode: postKind,
              });
              await input.onPostBumped(postRes);
            }
            await randomWait(2500, 4500);
            return 'done';
          };
          const bumpSingleDirectItem = async (
            item: DirectPostBumpItem,
            postKind: 'group' | 'page',
            onCommentConsumed?: (comment: string) => Promise<void>,
          ): Promise<'done' | 'daily_limit'> => {
            if (!(await refreshLiveConfig())) return 'daily_limit';
            const effSettings = postKind === 'page' ? livePageSettings : liveGroupSettings;
            if (liveIsPostStillNeeded) {
              const needed = await Promise.resolve(
                liveIsPostStillNeeded(item.postCode, postKind),
              ).catch(() => true);
              if (!needed) {
                results.push(skippedBumpResult(item, '已达最新配置单帖顶贴上限'));
                return 'done';
              }
            }
            const dailyLimit = Math.max(1, effSettings.dailyMaxLikesPerAccount);
            const usedBefore = postKind === 'page' ? todayPageUsed : todayGroupUsed;
            if (usedBefore >= dailyLimit) {
              results.push(skippedBumpResult(item, `今日已达单号顶贴上限 (${dailyLimit})`));
              return 'daily_limit';
            }
            input.onStatus(`正在打开贴文 · ${item.postCode}`);
            await execSetup('打开目标贴文', 'setup_navigate', async () => {
              await page.goto(item.postUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
              return page.url();
            });
            await randomWait(2000, 2500);
            const currentUrl = page.url();
            if (/\/(?:login|checkpoint)(?:\/|\.php|$)/i.test(new URL(currentUrl).pathname))
              throw new Error('受限 · 账号被重定向至登录或验证页');
            const effectiveGroupId = resolveItemGroupId(item);
            const expectedPostId =
              item.postId ||
              extractFacebookPostIdFromUrl(item.postUrl) ||
              extractFacebookPostIdFromUrl(currentUrl) ||
              undefined;
            const numericTargetPostId =
              expectedPostId && /^\d+$/.test(expectedPostId) ? expectedPostId : undefined;
            const surface = await readSurfaceSafe({
              groupId: effectiveGroupId,
              ...(item.pageId ? { pageId: item.pageId } : {}),
              ...(numericTargetPostId ? { targetPostId: numericTargetPostId } : {}),
            });
            const currentUrlIsDirectPost = isDirectFacebookPostUrl(currentUrl);
            const resolvedPostId =
              expectedPostId ?? extractFacebookPostIdFromUrl(currentUrl) ?? undefined;
            const post = matchPostInSurface(surface.posts, resolvedPostId, currentUrlIsDirectPost);
            if (!post) {
              results.push(
                skippedBumpResult(
                  item,
                  currentUrlIsDirectPost
                    ? '目标贴文未匹配或无权限访问（已跳过防误顶）'
                    : '贴文已失效或跳转至主页流（已跳过防误顶）',
                ),
              );
              return 'done';
            }
            return interactWithMatchedPost({
              item,
              initialPost: post,
              postKind,
              effectiveGroupId,
              onCommentConsumed,
            });
          };
          const scanFeedBucket = async (opts: {
            bucketUrl: string;
            statusLabel: string;
            readOpts: { groupId: string; pageId?: string; pageName?: string };
            items: DirectPostBumpItem[];
            postKind: 'group' | 'page';
            onCommentConsumed?: (comment: string) => Promise<void>;
          }): Promise<{ remaining: DirectPostBumpItem[]; hitDailyLimit: boolean }> => {
            const remaining = [...opts.items];
            let hitDailyLimit = false;
            input.onStatus(opts.statusLabel);
            await execSetup('打开目标主页', 'setup_navigate', async () => {
              await page.goto(opts.bucketUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
              return page.url();
            });
            await randomWait(2000, 2600);
            const currentPath = new URL(page.url()).pathname;
            if (/^\/(?:login|checkpoint)(?:\/|\.php|$)/i.test(currentPath))
              throw new Error('受限 · 账号被重定向至登录或验证页');
            for (let frame = 0; frame < 12 && remaining.length > 0; frame++) {
              guard();
              if (liveDisabled) break;
              if (frame > 0) {
                await page
                  .evaluate(() =>
                    window.scrollBy({
                      top: 680 + Math.floor(Math.random() * 440),
                      behavior: 'smooth',
                    }),
                  )
                  .catch(() => {});
                await randomWait(1200, 2000);
              }
              const surface = await readSurfaceSafe(opts.readOpts);
              if (!surface.posts.length && frame >= 2) break;
              for (let i = 0; i < remaining.length;) {
                const item = remaining[i];
                if (!item) {
                  i++;
                  continue;
                }
                const expectedPostId =
                  item.postId || extractFacebookPostIdFromUrl(item.postUrl) || undefined;
                const matched = matchPostInSurface(surface.posts, expectedPostId, false);
                if (!matched) {
                  i++;
                  continue;
                }
                remaining.splice(i, 1);
                try {
                  const outcome = await interactWithMatchedPost({
                    item,
                    initialPost: matched,
                    postKind: opts.postKind,
                    effectiveGroupId: opts.postKind === 'group' ? resolveItemGroupId(item) : '-',
                    onCommentConsumed: opts.onCommentConsumed,
                  });
                  if (outcome === 'daily_limit') {
                    hitDailyLimit = true;
                    break;
                  }
                } catch (err) {
                  if (isFatalBumpError(err)) throw err;
                  results.push(
                    skippedBumpResult(
                      item,
                      (err instanceof Error ? err.message : String(err)).slice(0, 80),
                    ),
                  );
                }
              }
              if (hitDailyLimit || liveDisabled) break;
            }
            return { remaining, hitDailyLimit };
          };
          type BucketTask =
            | {
                postKind: 'group';
                groupId: string;
                groupName: string;
                items: DirectPostBumpItem[];
              }
            | {
                postKind: 'page';
                pageId: string;
                pageName: string;
                items: DirectPostBumpItem[];
              };
          const groupBuckets = new Map<string, Extract<BucketTask, { postKind: 'group' }>>();
          const pageBuckets = new Map<string, Extract<BucketTask, { postKind: 'page' }>>();
          for (const item of input.posts) {
            guard();
            if (!isDirectFacebookPostUrl(item.postUrl)) {
              results.push(skippedBumpResult(item, '非单帖直达链接（已跳过防误顶）'));
              continue;
            }
            const postKind = inferBumperSourceMode({
              groupId: item.groupId,
              pageId: item.pageId,
              postUrl: item.postUrl,
            });
            if (postKind === 'group') {
              const gid = resolveItemGroupId(item);
              const key = gid.toLowerCase();
              const existing = groupBuckets.get(key);
              if (existing) existing.items.push(item);
              else
                groupBuckets.set(key, {
                  postKind: 'group',
                  groupId: gid,
                  groupName: item.groupName || gid,
                  items: [item],
                });
            } else {
              const pid = item.pageId.trim();
              const key = (pid || item.postCode).toLowerCase();
              const existing = pageBuckets.get(key);
              if (existing) existing.items.push(item);
              else
                pageBuckets.set(key, {
                  postKind: 'page',
                  pageId: pid,
                  pageName: item.pageName || pid,
                  items: [item],
                });
            }
          }
          const buckets = shuffleArray<BucketTask>([
            ...groupBuckets.values(),
            ...pageBuckets.values(),
          ]);
          for (const bucket of buckets) {
            guard();
            if (!(await refreshLiveConfig())) break;
            const isPage = bucket.postKind === 'page';
            const effSettings = isPage ? livePageSettings : liveGroupSettings;
            const onCommentConsumed = isPage
              ? (input.onPageCommentConsumed ?? input.onCommentConsumed)
              : input.onCommentConsumed;
            const fallbackEnabled = isPage ? livePageFallback : liveGroupFallback;
            const canScanFeed = isPage
              ? livePageBumpMode === 'page_timeline' &&
                Boolean(bucket.pageId) &&
                bucket.pageId !== '-'
              : liveGroupBumpMode !== 'direct' && Boolean(bucket.groupId) && bucket.groupId !== '-';
            let pendingForFallback: DirectPostBumpItem[] = [...bucket.items];
            if (canScanFeed) {
              const feedTargets: Array<{ bucketUrl: string; items: DirectPostBumpItem[] }> = [];
              if (!isPage && liveGroupBumpMode === 'page_group_feed') {
                const byPage = new Map<string, DirectPostBumpItem[]>();
                for (const item of pendingForFallback) {
                  const pid = item.pageId.trim();
                  const url =
                    pid && /^\d+$/.test(pid)
                      ? `https://www.facebook.com/groups/${encodeURIComponent(bucket.groupId)}/user/${encodeURIComponent(pid)}/`
                      : `https://www.facebook.com/groups/${encodeURIComponent(bucket.groupId)}/`;
                  const list = byPage.get(url);
                  if (list) list.push(item);
                  else byPage.set(url, [item]);
                }
                for (const [bucketUrl, items] of byPage) feedTargets.push({ bucketUrl, items });
              } else {
                const bucketUrl = isPage
                  ? /^\d+$/.test(bucket.pageId)
                    ? `https://www.facebook.com/profile.php?id=${encodeURIComponent(bucket.pageId)}`
                    : `https://www.facebook.com/${encodeURIComponent(bucket.pageId)}`
                  : `https://www.facebook.com/groups/${encodeURIComponent(bucket.groupId)}/${liveGroupBumpMode === 'time_sort' ? '?sorting_setting=CHRONOLOGICAL' : ''}`;
                feedTargets.push({ bucketUrl, items: pendingForFallback });
              }
              const nextFallback: DirectPostBumpItem[] = [];
              let bucketHitLimit = false;
              for (const target of feedTargets) {
                if (bucketHitLimit || liveDisabled) {
                  nextFallback.push(...target.items);
                  continue;
                }
                try {
                  const scanRes = await scanFeedBucket({
                    bucketUrl: target.bucketUrl,
                    statusLabel: isPage
                      ? `正在浏览专页 · ${bucket.pageName || bucket.pageId}`
                      : `正在浏览小组 · ${bucket.groupName || bucket.groupId}`,
                    readOpts: isPage
                      ? {
                          groupId: '-',
                          pageId: bucket.pageId,
                          ...(bucket.pageName ? { pageName: bucket.pageName } : {}),
                        }
                      : { groupId: bucket.groupId },
                    items: target.items,
                    postKind: bucket.postKind,
                    onCommentConsumed,
                  });
                  nextFallback.push(...scanRes.remaining);
                  if (scanRes.hitDailyLimit) bucketHitLimit = true;
                } catch (scanErr) {
                  if (isFatalBumpError(scanErr)) throw scanErr;
                  if (!fallbackEnabled) {
                    const reason = (
                      scanErr instanceof Error ? scanErr.message : String(scanErr)
                    ).slice(0, 80);
                    for (const left of target.items) results.push(skippedBumpResult(left, reason));
                  } else {
                    nextFallback.push(...target.items);
                  }
                }
              }
              pendingForFallback = nextFallback;
              if (liveDisabled) break;
              if (bucketHitLimit) {
                for (const left of pendingForFallback) {
                  results.push(
                    skippedBumpResult(
                      left,
                      `今日已达单号顶贴上限 (${Math.max(1, effSettings.dailyMaxLikesPerAccount)})`,
                    ),
                  );
                }
                continue;
              }
              if (pendingForFallback.length > 0 && !fallbackEnabled) {
                const noFallbackReason = isPage
                  ? '专页时间线中未找到该贴（未开启兜底直达）'
                  : '信息流中未找到该贴（未开启兜底直达）';
                for (const left of pendingForFallback)
                  results.push(skippedBumpResult(left, noFallbackReason));
                continue;
              }
              if (pendingForFallback.length > 0) await randomWait(1200, 2200);
            }
            for (const item of pendingForFallback) {
              guard();
              if (liveDisabled) break;
              try {
                const outcome = await bumpSingleDirectItem(
                  item,
                  bucket.postKind,
                  onCommentConsumed,
                );
                if (outcome === 'daily_limit' || liveDisabled) break;
              } catch (err) {
                if (isFatalBumpError(err)) throw err;
                results.push(
                  skippedBumpResult(
                    item,
                    (err instanceof Error ? err.message : String(err)).slice(0, 80),
                  ),
                );
              }
            }
            if (liveDisabled) break;
          }
          if (!input.cancelled()) {
            const ac = new AbortController();
            const spaGuard = () => {
              try {
                guard();
              } catch (err) {
                ac.abort();
                throw err;
              }
            };
            const spaExecOp: SpaNavExecOp = (label, work) =>
              execSetup(label, 'setup_navigate', work);
            await returnToHomeSmoothly(spaExecOp, page, spaGuard, ac.signal, {
              fallbackUrl: 'https://www.facebook.com/',
            }).catch(() => {});
          }
          void runId;
          return results;
        },
      );
    } finally {
      if (peer.online && peer.synced && peer.phase === 'PAUSED')
        await recoverBumperOperations(kernel, peer, this.bumperRepo, () => {}).catch(() => {});
    }
  }
  async scrapePostMetrics(input: {
    profileId: string;
    posts: Array<{ postCode: string; postUrl: string }>;
    signal?: AbortSignal | undefined;
  }): Promise<ScrapedPostMetrics[]> {
    const { kernel, peer } = this.requireOnlinePeer(
      input.profileId,
      '采集赞/评数的浏览器离线或未就绪',
    );
    const guard = () => {
      if (input.signal?.aborted) throw new Error('采集已中止');
      if (this.core.peers.get(input.profileId) !== peer || !peer.online || !peer.synced)
        throw new Error('采集浏览器连接已断开');
    };
    return scrapeAuthenticatedPostMetricsInPage({ kernel, peer, guard, posts: input.posts });
  }
}
