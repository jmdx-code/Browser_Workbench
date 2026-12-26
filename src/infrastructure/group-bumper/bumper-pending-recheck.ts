import { randomUUID } from 'node:crypto';
import type { Core } from '../../bridge/core.js';
import type {
  BumperPendingOperation,
  PendingRecheckItemResult,
} from '../../shared/group-bumper.js';
import { withBrowserSession } from '../browser-session-lease.js';
import { readBumperReactionFromServer } from '../bumper-reaction-read.js';
import { type BumperPost, readGroupBumper } from '../group-bumper-effects.js';
import type { KernelBridge } from '../kernel-bridge.js';
import { normalizeBumperComment, wait } from './bumper-core.js';
export interface PendingRecheckDeps {
  kernel: () => KernelBridge | undefined;
  core: () => Core | undefined;
  isBusy: (id: string) => Promise<boolean>;
  hasControl: (id: string) => boolean;
  isReadingProfile: (id: string) => boolean;
  withSession?: typeof withBrowserSession;
  readSurface?: typeof readGroupBumper;
  readServerReaction?: typeof readBumperReactionFromServer;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
}
function isRecheckablePostUrl(url: string | undefined): url is string {
  const trimmed = url?.trim() ?? '';
  return /^https:\/\/(?:www\.|m\.)?facebook\.com\//i.test(trimmed);
}
export async function recheckPendingBumperOperation(
  deps: PendingRecheckDeps,
  op: BumperPendingOperation,
): Promise<PendingRecheckItemResult> {
  if (op.actionKind === 'story_share') {
    return {
      operationId: op.id,
      verdict: 'inconclusive',
      detail: '分享快拍暂不支持自动复查，请人工核对',
    };
  }
  const postUrl = op.postUrl?.trim();
  if (!isRecheckablePostUrl(postUrl)) {
    return { operationId: op.id, verdict: 'inconclusive', detail: '缺少原帖链接，无法自动复查' };
  }
  if (op.actionKind === 'comment' && !op.commentText?.trim()) {
    return { operationId: op.id, verdict: 'inconclusive', detail: '缺少留言内容，无法自动复查' };
  }
  const kernel = deps.kernel();
  const core = deps.core();
  const peer = core?.peers.get(op.profileId);
  if (!kernel || !core || !peer || !peer.online || !peer.synced) {
    return { operationId: op.id, verdict: 'inconclusive', detail: '对应浏览器当前不在线' };
  }
  if (
    deps.hasControl(op.profileId) ||
    deps.isReadingProfile(op.profileId) ||
    (await deps.isBusy(op.profileId))
  ) {
    return {
      operationId: op.id,
      verdict: 'inconclusive',
      detail: '对应浏览器正在执行任务，请稍后复查',
    };
  }
  const runSession = deps.withSession ?? withBrowserSession;
  const readSurface = deps.readSurface ?? readGroupBumper;
  const readServerReaction = deps.readServerReaction ?? readBumperReactionFromServer;
  const pollTimeoutMs = deps.pollTimeoutMs ?? 4500;
  const pollIntervalMs = deps.pollIntervalMs ?? 250;
  const ac = new AbortController();
  const effectiveGroupId = op.groupId && op.groupId !== '-' ? op.groupId : '-';
  try {
    return await runSession(
      { core, kernel, otherModuleBusy: (id) => deps.isBusy(id) },
      {
        profileId: op.profileId,
        jobId: randomUUID(),
        stepId: randomUUID(),
        purpose: 'group-bumper-recheck',
        expectedAccountId: op.accountId || null,
        allowAutoLaunch: false,
        skipInitialIdleWait: true,
        retryTransientPrepare: false,
        retryTransientConnect: false,
        requireConnectionProof: false,
        skipAutoAbnormalReport: true,
        missingPageMessage: '复查页面不存在',
        signal: ac.signal,
        customGuard: ({ peer: curPeer }) => {
          if (!curPeer.online || !curPeer.synced || curPeer.epoch !== peer.epoch) {
            throw Error('浏览器连接已变化');
          }
        },
      },
      async (lease): Promise<PendingRecheckItemResult> => {
        await lease.page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        lease.guard();
        const deadline = Date.now() + pollTimeoutMs;
        let matchedPost: BumperPost | undefined;
        let restrictedReason: string | undefined;
        while (true) {
          lease.guard();
          const s = await readSurface(lease.page, {
            groupId: effectiveGroupId,
            ...(op.pageId ? { pageId: op.pageId } : {}),
            targetPostId: op.postId,
          });
          if (s.checkpointRestricted || s.restrictionReason) {
            restrictedReason = s.restrictionReason ?? '账号存在受限提示，请人工核对';
            break;
          }
          if (s.ready) {
            const found =
              s.posts.find((p) => p.postId === op.postId) ??
              (s.posts.length === 1 ? s.posts[0] : undefined);
            if (found) {
              matchedPost = found;
              break;
            }
          }
          const rem = deadline - Date.now();
          if (rem <= 0) break;
          await wait(Math.min(pollIntervalMs, rem));
        }
        if (restrictedReason) {
          return { operationId: op.id, verdict: 'inconclusive', detail: restrictedReason };
        }
        if (!matchedPost) {
          return {
            operationId: op.id,
            verdict: 'inconclusive',
            detail: '未能从原帖页面读取到帖子内容，请人工核对',
          };
        }
        if (op.actionKind === 'like') {
          if (matchedPost.reactionState === 'active' || matchedPost.liked) {
            return {
              operationId: op.id,
              verdict: 'confirmed',
              detail: '已确认原帖处于已点赞状态',
            };
          }
          if (matchedPost.reactionState === 'none') {
            return {
              operationId: op.id,
              verdict: 'not_applied',
              detail: '原帖未检测到当前账号点赞，已解锁',
            };
          }
          const fresh = await readServerReaction(lease.page, {
            actorId: lease.accountId,
            postId: matchedPost.postId,
            feedbackId: matchedPost.feedbackId ?? '',
          });
          lease.guard();
          if (fresh.state === 'active') {
            return {
              operationId: op.id,
              verdict: 'confirmed',
              detail: '已通过服务端回读确认原帖已点赞',
            };
          }
          if (fresh.state === 'none') {
            return {
              operationId: op.id,
              verdict: 'not_applied',
              detail: '服务端回读未检测到当前账号点赞，已解锁',
            };
          }
          return {
            operationId: op.id,
            verdict: 'inconclusive',
            detail: '未能读清原帖点赞状态，请人工核对',
          };
        }
        const expectedNorm = normalizeBumperComment(op.commentText ?? '');
        const commentMatched = matchedPost.comments.some(
          (c) =>
            Boolean(c.id) &&
            !/^client:/i.test(c.id) &&
            (!c.authorId || c.authorId === lease.accountId) &&
            normalizeBumperComment(c.text) === expectedNorm,
        );
        return commentMatched
          ? { operationId: op.id, verdict: 'confirmed', detail: '已确认原帖存在对应留言' }
          : { operationId: op.id, verdict: 'not_applied', detail: '原帖未检测到对应留言，已解锁' };
      },
    );
  } catch (err) {
    return {
      operationId: op.id,
      verdict: 'inconclusive',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
