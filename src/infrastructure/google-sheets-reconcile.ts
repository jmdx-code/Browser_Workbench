import { randomUUID } from 'node:crypto';
import type {
  ScheduleReconcileTargetInput,
  ScheduleReconcileTargetResult,
} from '../application/google-sheets-ports.js';
import type { Core } from '../bridge/core.js';
import { withBrowserSession } from './browser-session-lease.js';
import {
  readDomCreatedPostFallback,
  scanPendingApprovalPostUrls,
} from './group-poster-runner/poster-support.js';
import type { KernelBridge } from './kernel-bridge.js';

export async function reconcileUncertainScheduleInChrome(input: {
  core: Core;
  kernel: KernelBridge | null;
  profileId: string;
  pageId: string;
  caption: string;
  targets: ScheduleReconcileTargetInput[];
  signal?: AbortSignal;
}): Promise<ScheduleReconcileTargetResult[]> {
  const peer = input.core.peers.get(input.profileId);
  if (!input.kernel || !peer || !peer.online || !peer.synced) {
    return input.targets.map((t) => ({
      isTimeline: t.isTimeline,
      groupId: t.groupId,
      verdict: 'unconfirmed',
      reason: '浏览器离线或未就绪，无法只读复核',
    }));
  }
  const compactCaption = input.caption.replace(/\s+/g, '').slice(0, 16);
  const results: ScheduleReconcileTargetResult[] = [];
  await withBrowserSession(
    { core: input.core, kernel: input.kernel },
    {
      profileId: input.profileId,
      jobId: randomUUID(),
      stepId: randomUUID(),
      purpose: 'sheet-auto-reconcile',
      allowAutoLaunch: false,
      signal: input.signal ?? new AbortController().signal,
    },
    async (lease) => {
      for (const target of input.targets) {
        if (input.signal?.aborted) {
          results.push({
            isTimeline: target.isTimeline,
            groupId: target.groupId,
            verdict: 'unconfirmed',
            reason: '复核已中止',
          });
          continue;
        }
        try {
          const page = lease.page;
          if (target.isTimeline) {
            const profileUrl = /^\d+$/.test(input.pageId.trim())
              ? `https://www.facebook.com/profile.php?id=${encodeURIComponent(input.pageId.trim())}`
              : `https://www.facebook.com/${encodeURIComponent(input.pageId.trim())}`;
            await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
            await page.waitForTimeout(1500);
            const found = await readDomCreatedPostFallback(page, {
              accountId: input.pageId,
              effectiveGroupId: '-',
              isPageTimeline: true,
              preSubmitPostIds: new Set(),
              expectedCaption: input.caption,
            });
            if (found.postId) {
              results.push({
                isTimeline: true,
                groupId: target.groupId,
                verdict: 'published',
                postId: found.postId,
                postUrl:
                  found.postUrl ||
                  `https://www.facebook.com/${encodeURIComponent(input.pageId)}/posts/${found.postId}/`,
              });
            } else {
              results.push({ isTimeline: true, groupId: target.groupId, verdict: 'missing' });
            }
            continue;
          }

          const groupUrl = `https://www.facebook.com/groups/${encodeURIComponent(target.groupId)}/?sorting_setting=CHRONOLOGICAL`;
          await page.goto(groupUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await page.waitForTimeout(1500);
          const groupFound = await readDomCreatedPostFallback(page, {
            accountId: input.pageId,
            effectiveGroupId: target.groupId,
            isPageTimeline: false,
            preSubmitPostIds: new Set(),
            expectedCaption: input.caption,
          });
          if (groupFound.postId) {
            const isPending =
              Boolean(groupFound.pendingApproval) || groupFound.postId.startsWith('pending-');
            results.push({
              isTimeline: false,
              groupId: target.groupId,
              verdict: isPending ? 'pending_approval' : 'published',
              postId: groupFound.postId,
              postUrl:
                groupFound.postUrl ||
                `https://www.facebook.com/groups/${encodeURIComponent(target.groupId)}/posts/${groupFound.postId}/`,
            });
            continue;
          }

          const pendingUrl = `https://www.facebook.com/groups/${encodeURIComponent(target.groupId)}/my_pending_content`;
          await page.goto(pendingUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await page.waitForTimeout(1200);
          const pendingHits = await scanPendingApprovalPostUrls(page, {
            effectiveGroupId: target.groupId,
            accountId: input.pageId,
          });
          const matchedPending = pendingHits.find((hit) => {
            if (compactCaption.length >= 4) {
              return hit.text.replace(/\s+/g, '').includes(compactCaption);
            }
            return hit.authorMatched;
          });
          if (matchedPending) {
            results.push({
              isTimeline: false,
              groupId: target.groupId,
              verdict: 'pending_approval',
              postId: matchedPending.postId,
              postUrl: matchedPending.postUrl,
            });
          } else {
            results.push({ isTimeline: false, groupId: target.groupId, verdict: 'missing' });
          }
        } catch (err) {
          results.push({
            isTimeline: target.isTimeline,
            groupId: target.groupId,
            verdict: 'unconfirmed',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  );
  return results;
}
