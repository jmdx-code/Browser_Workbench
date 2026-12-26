import type {
  BluestacksActiveRunnerPort,
  BluestacksActiveStepParam,
} from '../application/bluestacks/bs-types.js';
import {
  bluestacksDisplayTitle,
  resolveEffectiveBsAccountId,
  type BluestacksInstance,
} from '../shared/bluestacks.js';
import {
  createScreenOps,
  returnToFbLiteHome,
  type BluestacksDeviceManager,
  type ScreenOps,
} from './bluestacks-device-manager.js';
import type { OcrRecognizer } from './bluestacks-vision.js';
import { runPostOrStoryStep } from './bluestacks-active-runner/active-publish-steps.js';
import {
  runFeedStep,
  runFriendsStep,
  runGroupsStep,
  runMarketplaceStep,
  runReelsStep,
} from './bluestacks-active-runner/active-social-steps.js';

export type BluestacksActiveStepSpec = BluestacksActiveStepParam;
export type RiskCheckFn = NonNullable<
  Parameters<BluestacksActiveRunnerPort['run']>[3]['checkRiskLimit']
>;
export type BluestacksActiveRunOutcome = Awaited<ReturnType<BluestacksActiveRunnerPort['run']>>;

export interface ActiveStepRuntimeContext {
  inst: BluestacksInstance;
  ops: ScreenOps;
  spec: BluestacksActiveStepSpec;
  onStatus: (text: string) => void;
  onAction: () => void;
  checkRiskLimit?: RiskCheckFn;
  onStoryShare?: () => void;
  onGroupJoin?: () => void;
}

export interface ActivePublishStepContext {
  ops: ScreenOps;
  spec: BluestacksActiveStepSpec;
  signal: AbortSignal;
  devices: Pick<BluestacksDeviceManager, 'pushMediaToGallery' | 'cleanupPushedMedia'>;
  onStatus: (text: string) => void;
  onAction: () => void;
}

export const randInt = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min + 1));

export const stepDeadline = (mins: number, minMs = 10_000) =>
  Date.now() + Math.max(minMs, Math.round(mins * 60_000));

export const leftSec = (deadline: number) => Math.max(0, Math.ceil((deadline - Date.now()) / 1000));

export const skipStep = (onStatus: (text: string) => void, note: string) => (
  onStatus(note),
  { skipped: true, note }
);

export const swipeVertical = (
  ops: ScreenOps,
  y1Min: number,
  y1Max: number,
  y2Min: number,
  y2Max: number,
  durMin: number,
  durMax: number,
  waitMin: number,
  waitMax: number,
) =>
  ops.swipe(
    randInt(425, 475),
    randInt(y1Min, y1Max),
    randInt(425, 475),
    randInt(y2Min, y2Max),
    randInt(durMin, durMax),
    randInt(waitMin, waitMax),
  );

export * from './bluestacks-active-runner/active-publish-steps.js';
export * from './bluestacks-active-runner/active-social-steps.js';

export class BluestacksActiveRunner {
  constructor(
    public readonly devices: BluestacksDeviceManager,
    private readonly ocr: OcrRecognizer,
  ) {}

  run: BluestacksActiveRunnerPort['run'] = async (instanceId, steps, signal, callbacks) => {
    const outcome: BluestacksActiveRunOutcome = {
      completedSteps: 0,
      skippedSteps: 0,
      likes: 0,
      acceptedFriends: 0,
      published: 0,
      storyShares: 0,
      groupJoins: 0,
      notes: [],
    };
    if (steps.length === 0) return outcome;
    callbacks.status('正在校验蓝蝶连接与 FB Lite 账号身份…');
    const inst = await this.devices.ensureReadyAndLoggedIn(instanceId, signal),
      ops = createScreenOps(this.devices, this.ocr, inst, signal),
      recordSkipped = (r: { skipped: boolean; note?: string }) => {
        if (r.skipped) {
          outcome.skippedSteps++;
          if (r.note) outcome.notes.push(r.note);
        } else outcome.completedSteps++;
      };
    for (let i = 0; i < steps.length; i++) {
      ops.guard();
      const step = steps[i];
      if (!step) continue;
      callbacks.onStepChange?.(i);
      const stepStart = Date.now();
      let stepFriends = 0;
      let stepStoryShares = 0;
      let stepGroupJoins = 0;
      const onStoryShare = () => {
        stepStoryShares++;
        outcome.storyShares = (outcome.storyShares ?? 0) + 1;
        callbacks.action('story-share');
      };
      const onGroupJoin = () => {
        stepGroupJoins++;
        outcome.groupJoins = (outcome.groupJoins ?? 0) + 1;
        callbacks.action('group-join');
      };
      const prefix = steps.length > 1 ? `[${i + 1}/${steps.length}] ` : '',
        status = (t: string) => callbacks.status(prefix + t);
      try {
        if (step.type === 'feed') {
          if (step.feedMode && step.feedMode !== 'home') {
            outcome.notes.push('蓝蝶暂不支持串门/搜专页浏览，已按首页 Feed 模式执行');
          }
          outcome.likes += (
            await runFeedStep({
              inst,
              ops,
              spec: step,
              onStatus: status,
              onAction: () => callbacks.action('like'),
              checkRiskLimit: callbacks.checkRiskLimit,
              onStoryShare,
            })
          ).likes;
          outcome.completedSteps++;
        } else if (step.type === 'video') {
          outcome.likes += (
            await runReelsStep({
              inst,
              ops,
              spec: step,
              onStatus: status,
              onAction: () => callbacks.action('like'),
              checkRiskLimit: callbacks.checkRiskLimit,
              onStoryShare,
            })
          ).likes;
          outcome.completedSteps++;
        } else if (step.type === 'groups') {
          const r = await runGroupsStep({
            inst,
            ops,
            spec: step,
            onStatus: status,
            onAction: () => callbacks.action('like'),
            onGroupJoin,
            onStoryShare,
            checkRiskLimit: callbacks.checkRiskLimit,
          });
          outcome.likes += r.likes;
          recordSkipped(r);
        } else if (step.type === 'marketplace') {
          recordSkipped(
            await runMarketplaceStep({
              inst,
              ops,
              spec: step,
              onStatus: status,
              onAction: () => {},
            }),
          );
        } else if (step.type === 'friends') {
          const r = await runFriendsStep({
            inst,
            ops,
            spec: step,
            onStatus: status,
            onAction: () => callbacks.action('action'),
            checkRiskLimit: callbacks.checkRiskLimit,
          });
          stepFriends = r.accepted;
          outcome.acceptedFriends += r.accepted;
          recordSkipped(r);
        } else if (step.type === 'post' || step.type === 'story') {
          const targetCount =
            step.sourceMode === 'resource-table' ? Math.max(1, step.count ?? 1) : 1;
          const accountId = resolveEffectiveBsAccountId(inst);
          const accountName = inst.accountName || bluestacksDisplayTitle(inst) || '';
          for (let pubIdx = 0; pubIdx < targetCount; pubIdx++) {
            if (callbacks.checkRiskLimit) {
              const cap = await callbacks.checkRiskLimit('post');
              if (!cap.allowed) {
                const reason = cap.reason ?? '今日已达蓝蝶发帖或总操作上限，跳过发布';
                status(reason);
                outcome.skippedSteps++;
                outcome.notes.push(reason);
                break;
              }
            }
            let effectiveStep: BluestacksActiveStepSpec = step;
            let lease: Awaited<
              ReturnType<NonNullable<typeof callbacks.acquireActiveResourceMaterial>>
            > | null = null;
            if (step.sourceMode === 'resource-table') {
              if (!step.combinationId || !callbacks.acquireActiveResourceMaterial) {
                recordSkipped({ skipped: true, note: '跳过：当前环境未接入组合资源表读取服务' });
                break;
              }
              lease = await callbacks.acquireActiveResourceMaterial({
                combinationId: step.combinationId,
                accountId,
                allowRepeat: Boolean(step.allowRepeat),
                destination: step.type === 'story' ? 'story' : 'post',
                signal,
              });
              if (!lease) {
                recordSkipped({ skipped: true, note: '组合资源表暂无可发素材，已安全跳过' });
                break;
              }
              effectiveStep = {
                ...step,
                caption: lease.caption,
                ...(lease.mediaPath ? { mediaPath: lease.mediaPath } : {}),
                ...(lease.background ? { background: lease.background } : {}),
              };
            }
            const captionPreview = (effectiveStep.caption ?? '').trim().slice(0, 80);
            try {
              const r = await runPostOrStoryStep({
                ops,
                spec: effectiveStep,
                signal,
                devices: this.devices,
                onStatus: status,
                onAction: () => callbacks.action('post'),
              });
              outcome.published += r.published;
              recordSkipped(r);
              if (r.published > 0) {
                await lease?.commitSuccess(`bs_${Date.now()}_${pubIdx + 1}`);
                await callbacks.recordPostResult?.({
                  status: 'success',
                  isStory: step.type === 'story',
                  captionPreview,
                  accountId,
                  accountName,
                });
              } else if (r.attempted) {
                await callbacks.recordPostResult?.({
                  status: 'failed',
                  isStory: step.type === 'story',
                  captionPreview,
                  errorReason: (r.note ?? 'UNKNOWN: UNCONFIRMED').slice(0, 120),
                  accountId,
                  accountName,
                });
              }
            } finally {
              await lease?.cleanup().catch(() => {});
            }
          }
        }
      } finally {
        const elapsed = Math.max(0, Date.now() - stepStart);
        if (elapsed > 0 || stepFriends > 0 || stepStoryShares > 0 || stepGroupJoins > 0) {
          callbacks.onProgressDelta?.({
            durationMsDelta: elapsed,
            friendsDelta: stepFriends,
            ...(stepStoryShares > 0 ? { storySharesDelta: stepStoryShares } : {}),
            ...(stepGroupJoins > 0 ? { groupJoinsDelta: stepGroupJoins } : {}),
            accountId: resolveEffectiveBsAccountId(inst),
          });
        }
      }
    }
    if (!signal.aborted) await returnToFbLiteHome(ops);
    callbacks.onStepChange?.(steps.length);
    return outcome;
  };
}
