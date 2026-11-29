import { sleepAbortable } from '../../application/workboard.js';
import type { Step } from '../../shared/contracts.js';
import {
  FACEBOOK_MICRO_COMMENT_BTN_CSS,
  FACEBOOK_STORY_TRAY_ITEM_CSS,
} from '../../shared/facebook-browse-route.js';
import type { BrowserSessionLease } from '../browser-session-lease.js';
import type { BrowsePage } from '../facebook-browse-reader.js';
import { readBumperShareDialog } from '../group-bumper-effects.js';
import { observeBumperStoryShareGraphql } from '../group-bumper/bumper-core.js';
import type { WorkspaceStorePort } from '../persistence-port.js';
import { serializeDomEval, type createDomEvalRuntime } from '../shared-dom-eval-runtime.js';
import { revealBrowseControl } from './browse-dom-helpers.js';

const REACTION_MARKER_ATTR = 'data-wb-micro-reaction';
const REACTION_MARKER_CSS = `[${REACTION_MARKER_ATTR}="1"]`;

const randInt = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

const isTransientContextError = (err: unknown): boolean =>
  /Execution context was destroyed|Cannot find context|frame was detached/i.test(
    err instanceof Error ? err.message : String(err ?? ''),
  );

export function selectVisibleActiveMain(): HTMLElement | null {
  const isAncestorHidden = (el: Element): boolean => {
    for (
      let cur: Element | null = el;
      cur && cur !== document.documentElement;
      cur = cur.parentElement
    ) {
      if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return true;
      const st = getComputedStyle(cur);
      if (
        st.display === 'none' ||
        st.visibility === 'hidden' ||
        Number.parseFloat(st.opacity || '1') === 0
      ) {
        return true;
      }
    }
    return false;
  };
  const mains = Array.from(document.querySelectorAll<HTMLElement>('main, [role="main"]'));
  let best: HTMLElement | null = null;
  let bestArea = 0;
  for (const m of mains) {
    if (isAncestorHidden(m)) continue;
    const r = m.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const area = r.width * r.height;
    if (area > bestArea) {
      bestArea = area;
      best = m;
    }
  }
  return best;
}

function scrollActiveMainFallbackEntry(
  _rt: typeof createDomEvalRuntime,
  pickMain: typeof selectVisibleActiveMain,
  dy: number,
): void {
  const beforeWin = window.scrollY;
  window.scrollBy(0, dy);
  if (Math.abs(window.scrollY - beforeWin) >= 40) return;
  const main = pickMain();
  const ancestors: HTMLElement[] = [];
  for (
    let cur = main?.parentElement ?? null;
    cur && cur !== document.body;
    cur = cur.parentElement
  ) {
    ancestors.push(cur);
  }
  const candidates = main
    ? [main, ...Array.from(main.querySelectorAll<HTMLElement>('div')).slice(0, 320), ...ancestors]
    : Array.from(document.querySelectorAll<HTMLElement>('div')).slice(0, 120);
  const rawScrollers = candidates.filter(
    (el) =>
      el.scrollHeight > el.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(el).overflowY),
  );
  const sized = rawScrollers
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { el, w: r.width, h: r.height, area: r.width * r.height };
    })
    .sort((a, b) => b.area - a.area);
  const best =
    sized.find((row) => row.w >= 200 && row.h >= 200)?.el ?? sized[0]?.el ?? rawScrollers[0];
  if (best) best.scrollTop += dy;
}

export const scrollActiveMainFallback = serializeDomEval<(dy: number) => void>(
  'scrollActiveMainFallback',
  scrollActiveMainFallbackEntry,
  { selectVisibleActiveMain },
);

export async function safeCloseTopDialog(lease: BrowserSessionLease): Promise<void> {
  const safeUrl = () => (typeof lease.page.url === 'function' ? lease.page.url() : '');
  const startedOnItem = /\/marketplace\/item(?:\/|$)/i.test(safeUrl());
  for (let attempt = 0; attempt < 3; attempt++) {
    const open = await lease.page
      .evaluate(() => {
        const dialogs = Array.from(
          document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
        );
        return dialogs.some((d) => {
          const r = d.getBoundingClientRect();
          const st = getComputedStyle(d);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        });
      })
      .catch(() => false);
    if (!open) return;

    await lease
      .execOp('micro-close-dialog', async () => {
        const closedByBtn = await lease.page
          .evaluate(() => {
            const dialogs = Array.from(
              document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
            ).filter((d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              return (
                r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden'
              );
            });
            const top = dialogs[dialogs.length - 1];
            if (!top) return false;
            const dangerousRx =
              /删除|刪除|Delete|注销|註銷|Deactivate|退出|登出|Log\s*Out|Sign\s*Out/i;
            const dismissRx =
              /^(?:Close|Dismiss|Cancel|Not\s*Now|Got\s*it|Discard|关闭|關閉|取消|以后再说|稍后|稍後|知道了|放弃|放棄|Đóng|Lúc\s*khác|ปิด|ไม่ใช่ตอนนี้|ပိတ်ပါ|ပိတ်ရန်|နောက်မှ|မလုပ်တော့ပါ)$/i;
            const closeBtn = Array.from(
              top.querySelectorAll<HTMLElement>('[role="button"], button'),
            ).find((b) => {
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const lbl = (b.getAttribute('aria-label') || b.textContent || '')
                .replace(/\s+/g, ' ')
                .trim();
              return !dangerousRx.test(lbl) && dismissRx.test(lbl);
            });
            if (closeBtn) {
              closeBtn.click();
              return true;
            }
            return false;
          })
          .catch(() => false);
        if (!closedByBtn || attempt >= 1) {
          await lease.page.keyboard.press('Escape').catch(() => {});
        }
      })
      .catch(() => {});
    await sleepAbortable(280, lease.signal).catch(() => {});
    if (startedOnItem && !/\/marketplace\/item(?:\/|$)/i.test(safeUrl())) {
      return;
    }
  }
}

export async function humanSmoothScroll(
  lease: BrowserSessionLease,
  totalDeltaY: number,
  opts?: { allowBacktrack?: boolean },
): Promise<void> {
  lease.guard();
  const segments = randInt(3, 6);
  const weights: number[] = [];
  let weightSum = 0;
  for (let i = 0; i < segments; i++) {
    const t = (i + 0.5) / segments;
    const ease = Math.sin(t * Math.PI);
    const w = 0.35 + ease;
    weights.push(w);
    weightSum += w;
  }

  await lease.execOp('human-smooth-scroll', async () => {
    const hasRealPage = typeof lease.page.url === 'function';
    const vp = typeof lease.page.viewportSize === 'function' ? lease.page.viewportSize() : null;
    const cx = Math.round((vp?.width ?? 1280) * (0.42 + Math.random() * 0.16));
    const cy = Math.round((vp?.height ?? 720) * (0.38 + Math.random() * 0.24));
    if (typeof lease.page.mouse?.move === 'function') {
      await lease.page.mouse.move(cx, cy, { steps: randInt(4, 8) }).catch(() => {});
    }

    const beforeY = hasRealPage
      ? await lease.page.evaluate(() => window.scrollY).catch(() => 0)
      : 0;
    let scrolledSum = 0;
    for (let i = 0; i < segments; i++) {
      lease.guard();
      const segDelta =
        i === segments - 1
          ? totalDeltaY - scrolledSum
          : Math.round((totalDeltaY * (weights[i] ?? 1)) / weightSum);
      scrolledSum += segDelta;
      if (segDelta !== 0 && typeof lease.page.mouse?.wheel === 'function') {
        await lease.page.mouse.wheel(0, segDelta).catch((err) => {
          if (!isTransientContextError(err)) throw err;
        });
      }
      if (i < segments - 1) {
        await sleepAbortable(randInt(45, 115), lease.signal);
      }
    }

    const afterY = hasRealPage ? await lease.page.evaluate(() => window.scrollY).catch(() => 0) : 0;
    if (hasRealPage && totalDeltaY > 60 && Math.abs(afterY - beforeY) < 40) {
      await lease.page.evaluate(scrollActiveMainFallback, totalDeltaY).catch(() => {});
    }

    if (
      (opts?.allowBacktrack ?? true) &&
      totalDeltaY > 180 &&
      Math.random() < 0.12 &&
      typeof lease.page.mouse?.wheel === 'function'
    ) {
      await sleepAbortable(randInt(320, 680), lease.signal);
      const backY = -randInt(120, 260);
      await lease.page.mouse.wheel(0, backY).catch(() => {});
    }
  });
}

export async function humanHoverAndClick(
  lease: BrowserSessionLease,
  label: string,
  selector: string,
  opts?: { skipScrollIntoView?: boolean; hoverMs?: number; allowClickFallback?: boolean },
): Promise<void> {
  await lease.execOp(label, async () => {
    const loc = lease.page.locator(selector).first();
    if (!opts?.skipScrollIntoView) {
      await revealBrowseControl(lease.page, selector, 0);
    }
    const rawPoint = await loc
      .evaluate((el, skipScroll) => {
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        if (
          skipScroll &&
          (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth)
        ) {
          return null;
        }
        const rx = r.left + r.width * (0.25 + Math.random() * 0.5);
        const ry = r.top + r.height * (0.25 + Math.random() * 0.5);
        const cx = Math.max(1, Math.min(window.innerWidth - 2, Math.round(rx)));
        const cy = Math.max(1, Math.min(window.innerHeight - 2, Math.round(ry)));
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
          const midX = Math.round(r.left + r.width / 2);
          const midY = Math.round(r.top + r.height / 2);
          const midHit =
            midX >= 0 && midY >= 0 && midX < window.innerWidth && midY < window.innerHeight
              ? document.elementFromPoint(midX, midY)
              : null;
          if (!midHit || (midHit !== el && !el.contains(midHit) && !midHit.contains(el))) {
            return null;
          }
          return { x: midX, y: midY };
        }
        return { x: cx, y: cy };
      }, Boolean(opts?.skipScrollIntoView))
      .catch(() => null);

    const parsedPoint = (() => {
      if (!rawPoint || typeof rawPoint !== 'object') return null;
      const rec = rawPoint as { x?: unknown; y?: unknown; cx?: unknown; cy?: unknown };
      const px = typeof rec.x === 'number' ? rec.x : typeof rec.cx === 'number' ? rec.cx : null;
      const py = typeof rec.y === 'number' ? rec.y : typeof rec.cy === 'number' ? rec.cy : null;
      return px !== null && py !== null ? { x: px, y: py } : null;
    })();

    if (!parsedPoint) {
      if (opts?.skipScrollIntoView && !opts?.allowClickFallback) {
        throw Error('FACEBOOK_BROWSE_LIKE_TARGET_CHANGED');
      }
      try {
        await loc.click({ timeout: 5_000 });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (!/timeout|intercept|outside.*viewport|obscures|not visible/i.test(msg)) throw err;
        if (!opts?.skipScrollIntoView) {
          await revealBrowseControl(lease.page, selector, 140);
          await sleepAbortable(150, lease.signal);
        }
        await loc.click({ timeout: 5_000 });
      }
      return;
    }

    await lease.page.mouse.move(parsedPoint.x, parsedPoint.y, { steps: randInt(6, 12) });
    await sleepAbortable(opts?.hoverMs ?? randInt(140, 380), lease.signal);
    await lease.page.mouse.click(parsedPoint.x, parsedPoint.y);
  });
}

export async function performMixedReactionLike(
  lease: BrowserSessionLease,
  selector: string,
  allowMixed: boolean,
  opts?: { skipScrollIntoView?: boolean },
): Promise<{ clicked: boolean; usedReaction: string }> {
  const tryMixed = allowMixed && typeof lease.page.url === 'function' && Math.random() < 0.3;
  if (!tryMixed) {
    await humanHoverAndClick(lease, 'browse-like', selector, opts);
    return { clicked: true, usedReaction: 'like' };
  }

  let usedReaction = 'like';
  await lease.execOp('browse-mixed-reaction', async () => {
    const loc = lease.page.locator(selector).first();
    if (!opts?.skipScrollIntoView) {
      await revealBrowseControl(lease.page, selector, 0);
    }
    const basePoint = await loc
      .evaluate((el) => {
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        const x = Math.round(r.left + r.width * (0.3 + Math.random() * 0.4));
        const y = Math.round(r.top + r.height * (0.3 + Math.random() * 0.4));
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
        const hit = document.elementFromPoint(x, y);
        if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) return null;
        return { x, y };
      })
      .catch(() => null);

    if (!basePoint) {
      if (opts?.skipScrollIntoView) throw Error('FACEBOOK_BROWSE_LIKE_TARGET_CHANGED');
      await loc.click({ timeout: 5_000 });
      return;
    }

    await lease.page.mouse.move(basePoint.x, basePoint.y, { steps: randInt(7, 13) });
    await sleepAbortable(randInt(650, 900), lease.signal);

    const pickedPoint = await lease.page
      .evaluate((attr) => {
        for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
          old.removeAttribute(attr);
        }
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>('[role="button"], button'),
        )
          .slice(0, 300)
          .filter((btn) => {
            const r = btn.getBoundingClientRect();
            if (r.width < 16 || r.height < 16 || r.width > 96 || r.height > 96) return false;
            if (
              r.top < 0 ||
              r.bottom > window.innerHeight ||
              r.left < 0 ||
              r.right > window.innerWidth
            ) {
              return false;
            }
            const st = getComputedStyle(btn);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            const aria = (btn.getAttribute('aria-label') || '').trim();
            if (
              !/^(?:Love|Care|Haha|大爱|大心|关心|加油|哈哈|愛心|關心|Thả\s*tim|Thương\s*thương|รัก|ห่วงใย|ฮ่าๆ|ချစ်|ဂရုစိုက်|ဟားဟား)$/iu.test(
                aria,
              )
            ) {
              return false;
            }
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(x, y);
            return Boolean(hit && (hit === btn || btn.contains(hit) || hit.contains(btn)));
          });

        if (candidates.length === 0) return null;
        const chosen = candidates[Math.floor(Math.random() * candidates.length)];
        if (!chosen) return null;
        chosen.setAttribute(attr, '1');
        const r = chosen.getBoundingClientRect();
        return {
          name: (chosen.getAttribute('aria-label') || 'reaction').trim().toLowerCase(),
          x: Math.round(r.left + r.width * (0.3 + Math.random() * 0.4)),
          y: Math.round(r.top + r.height * (0.3 + Math.random() * 0.4)),
        };
      }, REACTION_MARKER_ATTR)
      .catch(() => null);

    if (pickedPoint) {
      await lease.page.mouse.move(pickedPoint.x, pickedPoint.y, { steps: randInt(5, 9) });
      await sleepAbortable(randInt(140, 260), lease.signal);
      await lease.page.mouse.click(pickedPoint.x, pickedPoint.y);
      usedReaction = pickedPoint.name;
      return;
    }

    await lease.page.mouse.click(basePoint.x, basePoint.y);
  });

  void REACTION_MARKER_CSS;
  return { clicked: true, usedReaction };
}

export async function expandSeeMore(
  lease: BrowserSessionLease,
  seeMoreCSS: string,
): Promise<boolean> {
  try {
    if ((await lease.page.locator(seeMoreCSS).count()) === 0) return false;
    await humanHoverAndClick(lease, 'micro-expand-seemore', seeMoreCSS);
    await sleepAbortable(randInt(900, 1800), lease.signal);
    return true;
  } catch {
    return false;
  }
}

export async function peekPostPhotoLightbox(
  lease: BrowserSessionLease,
  photoCSS: string,
): Promise<boolean> {
  if (
    (await lease.page
      .locator(photoCSS)
      .count()
      .catch(() => 0)) === 0
  )
    return false;
  let opened = false;
  try {
    await humanHoverAndClick(lease, 'micro-open-photo', photoCSS);
    opened = true;
    await sleepAbortable(randInt(1600, 3400), lease.signal);
    if (Math.random() < 0.35) {
      await lease
        .execOp('micro-photo-next', async () => {
          const clicked = await lease.page
            .evaluate(() => {
              const btn = Array.from(
                document.querySelectorAll<HTMLElement>('[role="button"], button'),
              ).find((b) => {
                const r = b.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                const lbl = (b.getAttribute('aria-label') || '').trim();
                return /^(?:Next\s*photo|下一张|下一張)$/i.test(lbl);
              });
              if (!btn) return false;
              btn.click();
              return true;
            })
            .catch(() => false);
          if (clicked) await sleepAbortable(randInt(900, 1600), lease.signal);
        })
        .catch(() => {});
    }
    return true;
  } catch {
    return opened;
  } finally {
    if (opened) {
      await safeCloseTopDialog(lease);
    }
  }
}

export async function browseCommentsReadOnly(
  lease: BrowserSessionLease,
  page: BrowsePage,
  isReel: boolean,
  onDone?: (info: { expandedReplies: number }) => void,
): Promise<boolean> {
  const commentBtnCSS = page.microTargets?.commentBtnCSS ?? null;
  if (commentBtnCSS !== FACEBOOK_MICRO_COMMENT_BTN_CSS) return false;
  if (
    (await lease.page
      .locator(commentBtnCSS)
      .count()
      .catch(() => 0)) === 0
  )
    return false;

  let opened = false;
  try {
    await humanHoverAndClick(lease, 'micro-open-comments', commentBtnCSS, {
      skipScrollIntoView: isReel,
      allowClickFallback: true,
    });
    opened = true;
    await sleepAbortable(randInt(800, 1300), lease.signal);

    const browseMs = randInt(3000, 7500);
    const deadline = Date.now() + browseMs;
    let expandedReplies = 0;

    while (Date.now() < deadline && !lease.signal.aborted) {
      lease.guard();
      await lease
        .execOp('micro-scroll-comments', async () => {
          const scrolled = await lease.page
            .evaluate(() => {
              const dialogs = Array.from(
                document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
              ).filter((d) => d.getBoundingClientRect().height > 120);
              const root = dialogs[dialogs.length - 1] ?? document.body;
              const scrollers = [
                root,
                ...Array.from(root.querySelectorAll<HTMLElement>('div')).slice(0, 140),
              ].filter(
                (el) =>
                  el.scrollHeight > el.clientHeight + 40 &&
                  /auto|scroll/.test(getComputedStyle(el).overflowY) &&
                  el.getBoundingClientRect().height >= 120,
              );
              const target = scrollers[0];
              if (target) {
                target.scrollTop += 160 + Math.floor(Math.random() * 180);
                return true;
              }
              return false;
            })
            .catch(() => false);
          if (!scrolled) {
            await lease.page.mouse.wheel(0, randInt(160, 320)).catch(() => {});
          }
        })
        .catch(() => {});

      await sleepAbortable(randInt(700, 1300), lease.signal);

      if (expandedReplies < 2 && Math.random() < 0.45) {
        const expandRepliesInActiveMain = serializeDomEval<() => boolean>(
          'expandRepliesInActiveMain',
          (_rt: typeof createDomEvalRuntime, pickMain: typeof selectVisibleActiveMain) => {
            const dialogs = Array.from(
              document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
            ).filter((d) => d.getBoundingClientRect().height > 120);
            const root = dialogs[dialogs.length - 1] ?? pickMain();
            if (!root) return false;
            const expandRx =
              /^(?:View\s+(?:more|\d+)\s+(?:repl|comment)|查看(?:更多|其他|\d+\s*条)(?:回复|回覆|评论|留言))/iu;
            const forbidRx = /like|react|reply|赞|讚|回复|回覆|心情/i;
            const btn = Array.from(root.querySelectorAll<HTMLElement>('[role="button"], button'))
              .slice(0, 160)
              .find((b) => {
                const r = b.getBoundingClientRect();
                if (
                  r.width <= 0 ||
                  r.height <= 0 ||
                  r.top < 60 ||
                  r.bottom > window.innerHeight - 20
                ) {
                  return false;
                }
                const lbl = (b.getAttribute('aria-label') || b.textContent || '')
                  .replace(/\s+/g, ' ')
                  .trim();
                if (!lbl || forbidRx.test(lbl)) return false;
                return expandRx.test(lbl);
              });
            if (!btn) return false;
            btn.click();
            return true;
          },
          { selectVisibleActiveMain },
        );
        const didExpand = await lease
          .execOp('micro-expand-replies', async () =>
            lease.page.evaluate(expandRepliesInActiveMain).catch(() => false),
          )
          .catch(() => false);
        if (didExpand) {
          expandedReplies += 1;
          await sleepAbortable(randInt(700, 1300), lease.signal);
        }
      }
    }
    onDone?.({ expandedReplies });
    return true;
  } catch {
    return opened;
  } finally {
    if (opened) {
      await safeCloseTopDialog(lease);
      if (isReel) {
        await lease
          .execOp('micro-close-reel-comments', async () => {
            const closeDrawer = await lease.page
              .evaluate(() => {
                const btn = Array.from(
                  document.querySelectorAll<HTMLElement>('[role="button"], button'),
                ).find((b) => {
                  const r = b.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0) return false;
                  const lbl = (b.getAttribute('aria-label') || '').trim();
                  return /^(?:Close|Hide\s*comments|关闭|關閉|收起评论|收起留言)$/i.test(lbl);
                });
                if (btn) {
                  btn.click();
                  return true;
                }
                return false;
              })
              .catch(() => false);
            if (!closeDrawer) {
              await lease.page.keyboard.press('Escape').catch(() => {});
            }
          })
          .catch(() => {});
      }
    }
  }
}

export async function peekFriendStory(lease: BrowserSessionLease): Promise<boolean> {
  const count = await lease.page
    .locator(FACEBOOK_STORY_TRAY_ITEM_CSS)
    .count()
    .catch(() => 0);
  if (count <= 0) return false;
  const pickIdx = Math.floor(Math.random() * Math.min(count, 4));
  let opened = false;
  try {
    await lease.execOp('micro-open-story', async () => {
      const loc = lease.page.locator(FACEBOOK_STORY_TRAY_ITEM_CSS).nth(pickIdx);
      await loc.click({ timeout: 4_000 });
    });
    opened = true;
    await sleepAbortable(randInt(2200, 4500), lease.signal);
    if (Math.random() < 0.45) {
      await lease
        .execOp('micro-story-next', () => lease.page.keyboard.press('ArrowRight'))
        .catch(() => {});
      await sleepAbortable(randInt(1400, 2600), lease.signal);
    }
    return true;
  } catch {
    return opened;
  } finally {
    if (opened) {
      await safeCloseTopDialog(lease);
      if (/^\/stories\//i.test(new URL(lease.page.url()).pathname)) {
        await lease
          .execOp('micro-exit-story-escape', () => lease.page.keyboard.press('Escape'))
          .catch(() => {});
        await sleepAbortable(400, lease.signal).catch(() => {});
        if (/^\/stories\//i.test(new URL(lease.page.url()).pathname)) {
          await lease
            .execOp('micro-exit-story-back', () => lease.page.goBack({ timeout: 5_000 }))
            .catch(() => {});
        }
      }
    }
  }
}

export async function glanceNotifications(lease: BrowserSessionLease): Promise<boolean> {
  const marked = await lease.page
    .evaluate((attr) => {
      for (const old of Array.from(document.querySelectorAll(`[${attr}]`))) {
        old.removeAttribute(attr);
      }
      const banner = document.querySelector('[role="banner"]');
      if (!banner) return false;
      const btn = Array.from(banner.querySelectorAll<HTMLElement>('[role="button"], button')).find(
        (b) => {
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const lbl = (b.getAttribute('aria-label') || b.textContent || '').trim();
          return /(?:Notifications|通知)/i.test(lbl);
        },
      );
      if (!btn) return false;
      btn.setAttribute(attr, '1');
      return true;
    }, REACTION_MARKER_ATTR)
    .catch(() => false);
  if (!marked) return false;

  let opened = false;
  try {
    await humanHoverAndClick(lease, 'micro-glance-notifications', REACTION_MARKER_CSS, {
      skipScrollIntoView: true,
    });
    opened = true;
    await sleepAbortable(randInt(1600, 3200), lease.signal);
    return true;
  } catch {
    return opened;
  } finally {
    if (opened) {
      await safeCloseTopDialog(lease);
      await lease
        .execOp('micro-close-notifications', () => lease.page.keyboard.press('Escape'))
        .catch(() => {});
    }
  }
}

export async function toggleReelFollowingTab(lease: BrowserSessionLease): Promise<boolean> {
  const clickFollowingTab = serializeDomEval<() => boolean>(
    'clickFollowingTab',
    (_rt: typeof createDomEvalRuntime, pickMain: typeof selectVisibleActiveMain) => {
      const main = pickMain();
      if (!main) return false;
      const tab = Array.from(
        main.querySelectorAll<HTMLElement>('[role="tab"], [role="button"], a[href]'),
      )
        .slice(0, 40)
        .find((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.top > 240) return false;
          const lbl = (el.getAttribute('aria-label') || el.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          return /^(?:Following|已关注|追蹤中)$/i.test(lbl);
        });
      if (!tab) return false;
      tab.click();
      return true;
    },
    { selectVisibleActiveMain },
  );
  const clicked = await lease
    .execOp('micro-reel-following-tab', async () =>
      lease.page.evaluate(clickFollowingTab).catch(() => false),
    )
    .catch(() => false);
  if (clicked) {
    await sleepAbortable(randInt(1200, 2200), lease.signal);
  }
  return clicked;
}

export async function backtrackOneReel(lease: BrowserSessionLease): Promise<boolean> {
  const clickPreviousReel = serializeDomEval<() => boolean>(
    'clickPreviousReel',
    (_rt: typeof createDomEvalRuntime, pickMain: typeof selectVisibleActiveMain) => {
      const main = pickMain();
      if (!main) return false;
      const prev = Array.from(main.querySelectorAll<HTMLElement>('[role="button"], button')).find(
        (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const lbl = (el.getAttribute('aria-label') || '').trim();
          return /^(?:Previous\s+Card|Previous\s+reel|Previous\s+video|上一条|上一條|上一条视频|上一個連續短片)$/i.test(
            lbl,
          );
        },
      );
      if (!prev) return false;
      prev.click();
      return true;
    },
    { selectVisibleActiveMain },
  );
  try {
    await lease.execOp('micro-backtrack-reel', async () => {
      const clickedPrev = await lease.page.evaluate(clickPreviousReel).catch(() => false);
      if (!clickedPrev) {
        await lease.page.keyboard.press('ArrowUp').catch(() => {});
      }
    });
    await sleepAbortable(randInt(1500, 2800), lease.signal);
    return true;
  } catch {
    return false;
  }
}

export async function peekMarketplaceCategoryOrGallery(
  lease: BrowserSessionLease,
  mode: 'category' | 'gallery',
): Promise<boolean> {
  if (mode === 'category') {
    const clickMarketplaceCategory = serializeDomEval<() => boolean>(
      'clickMarketplaceCategory',
      (_rt: typeof createDomEvalRuntime, pickMain: typeof selectVisibleActiveMain) => {
        const main = pickMain();
        const roots = [
          ...Array.from(document.querySelectorAll<HTMLElement>('[role="navigation"]')),
          ...(main ? [main] : []),
        ];
        const links = roots
          .flatMap((root) =>
            Array.from(
              root.querySelectorAll<HTMLAnchorElement>('a[href*="/marketplace/category/"]'),
            ),
          )
          .filter((a) => {
            const r = a.getBoundingClientRect();
            return (
              r.width > 0 && r.height > 0 && r.top >= 60 && r.bottom <= window.innerHeight - 20
            );
          });
        const picked = links[Math.floor(Math.random() * Math.min(links.length, 8))];
        if (!picked) return false;
        picked.click();
        return true;
      },
      { selectVisibleActiveMain },
    );
    const clicked = await lease
      .execOp('micro-marketplace-category', async () =>
        lease.page.evaluate(clickMarketplaceCategory).catch(() => false),
      )
      .catch(() => false);
    if (clicked) await sleepAbortable(randInt(1200, 2400), lease.signal);
    return clicked;
  }

  const countVisibleDialogs = () =>
    lease.page
      .evaluate(
        () =>
          Array.from(
            document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
          ).filter((d) => {
            const r = d.getBoundingClientRect();
            const st = getComputedStyle(d);
            return (
              r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden'
            );
          }).length,
      )
      .catch(() => 0);

  const clickMarketplaceGallery = serializeDomEval<() => boolean>(
    'clickMarketplaceGallery',
    (_rt: typeof createDomEvalRuntime, pickMain: typeof selectVisibleActiveMain) => {
      const main = pickMain();
      const roots = [
        ...Array.from(
          document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]'),
        ).filter((d) => d.getBoundingClientRect().height > 120),
        ...(main ? [main] : []),
      ];
      for (const root of roots) {
        const btn = Array.from(root.querySelectorAll<HTMLElement>('[role="button"], button')).find(
          (el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const lbl = (el.getAttribute('aria-label') || '').trim();
            return /^(?:Next\s*photo|Next\s*image|下一张|下一張|View\s*full)/i.test(lbl);
          },
        );
        if (btn) {
          btn.click();
          return true;
        }
      }
      return false;
    },
    { selectVisibleActiveMain },
  );

  const beforeDialogCount = await countVisibleDialogs();
  let opened = false;
  try {
    opened = await lease
      .execOp('micro-marketplace-gallery', async () =>
        lease.page.evaluate(clickMarketplaceGallery).catch(() => false),
      )
      .catch(() => false);
    if (opened) await sleepAbortable(randInt(1200, 2200), lease.signal);
    return opened;
  } finally {
    if (opened) {
      const afterDialogCount = await countVisibleDialogs();
      if (afterDialogCount > beforeDialogCount) {
        await safeCloseTopDialog(lease);
      }
    }
  }
}

export async function trySharePostToStory(input: {
  lease: BrowserSessionLease;
  page: BrowsePage;
  store: WorkspaceStorePort;
  spec: Extract<Step, { type: 'feed' | 'video' | 'groups' }>;
  sessionCtx: {
    isPageIdentity: boolean;
    sharedStoryContentIds: Set<string>;
  };
  contentId: string;
  checkRisk: (kind: 'story-share') => Promise<{ allowed: boolean; reason: string | null }>;
  diag: (
    event: string,
    extra?: { level?: 'INFO' | 'WARN'; reason?: string; data?: Record<string, unknown> },
  ) => void;
}): Promise<boolean> {
  const { lease, page, store, spec, sessionCtx, contentId, checkRisk, diag } = input;
  if (sessionCtx.isPageIdentity) return false;
  if (spec.shareToStoryEnabled !== true) return false;
  if (page.likeTarget?.sponsored) return false;
  if (sessionCtx.sharedStoryContentIds.has(contentId)) return false;
  const prob = (spec.shareToStoryProbability ?? 5) / 100;
  if (Math.random() >= prob) return false;
  const shareBtnCSS = page.microTargets?.shareBtnCSS ?? null;
  if (!shareBtnCSS) {
    diag('BROWSE_STORY_SHARE_SKIP', {
      reason: 'no_share_btn',
      data: { url: page.url },
    });
    return false;
  }

  const risk = await checkRisk('story-share');
  if (!risk.allowed) {
    diag('BROWSE_STORY_SHARE_DAILY_LIMIT_SKIP', {
      level: 'INFO',
      reason: risk.reason ?? 'DAILY_RISK_LIMIT',
    });
    return false;
  }

  sessionCtx.sharedStoryContentIds.add(contentId);
  let openedShareDialog = false;
  let native: ReturnType<typeof observeBumperStoryShareGraphql> | null = null;

  try {
    await humanHoverAndClick(lease, 'micro-open-share', shareBtnCSS, {
      skipScrollIntoView: spec.type === 'video',
      allowClickFallback: true,
    });
    openedShareDialog = true;

    let storyButtonCSS: string | null = null;
    let lastDlg: Awaited<ReturnType<typeof readBumperShareDialog>> | null = null;
    for (let i = 0; i < 12; i++) {
      lease.guard();
      const dlg = await readBumperShareDialog(lease.page).catch(() => null);
      lastDlg = dlg;
      if (dlg?.restricted) {
        diag('BROWSE_STORY_SHARE_SKIP', {
          level: 'WARN',
          reason: 'restricted',
        });
        return false;
      }
      if (dlg?.open && dlg.storyButtonCSS) {
        storyButtonCSS = dlg.storyButtonCSS;
        break;
      }
      await sleepAbortable(320, lease.signal);
    }
    if (!storyButtonCSS) {
      diag('BROWSE_STORY_SHARE_SKIP', {
        reason: 'dialog_no_story_btn',
        data: { open: lastDlg?.open ?? false, dialogCount: lastDlg?.dialogCount ?? 0 },
      });
      return false;
    }

    const shareButtonCss = storyButtonCSS;
    native = observeBumperStoryShareGraphql(lease.page, {
      actorId: lease.accountId,
      postId: page.microTargets?.postId ?? '',
      feedbackId: page.microTargets?.feedbackId ?? undefined,
      profileId: lease.profileId,
    });

    await sleepAbortable(randInt(380, 780), lease.signal);
    await humanHoverAndClick(lease, 'share-to-story', shareButtonCss, {
      allowClickFallback: true,
    });

    let confirmed = false;
    await native.waitForEvidence(7_000, lease.guard).catch(() => {});
    for (let i = 0; i < 14; i++) {
      lease.guard();
      if (native.restricted() || native.failed()) break;
      const dlg = await readBumperShareDialog(lease.page).catch(() => null);
      if (dlg?.restricted) break;
      if (
        native.confirmed() ||
        (dlg && !dlg.open && (native.anyMutationConfirmed() || dlg.toastConfirmed))
      ) {
        confirmed = true;
        break;
      }
      await sleepAbortable(450, lease.signal);
    }

    if (confirmed && !native.restricted() && !native.failed()) {
      try {
        await store.activityStats?.recordDailyActivity({
          carrier: 'browser',
          profileId: lease.profileId,
          accountId: lease.accountId,
          storySharesDelta: 1,
          at: Date.now(),
        });
      } catch {}
      diag('BROWSE_STORY_SHARE_CONFIRMED', {
        data: {
          contentId,
          mutation: native.matchedMutationName() || 'story_share',
        },
      });
      return true;
    }
    diag('BROWSE_STORY_SHARE_UNCONFIRMED', {
      level: 'WARN',
      reason: native.restricted()
        ? 'restricted'
        : native.failed()
          ? native.failureReason()
          : 'unconfirmed',
      data: {
        postId: page.microTargets?.postId ?? null,
        feedbackId: page.microTargets?.feedbackId ?? null,
      },
    });
    return false;
  } catch (err) {
    diag('BROWSE_STORY_SHARE_UNCONFIRMED', {
      level: 'WARN',
      reason: err instanceof Error ? err.message : String(err ?? 'share_error'),
    });
    return false;
  } finally {
    if (native) {
      await native.close().catch(() => {});
    }
    if (openedShareDialog) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const dlg = await readBumperShareDialog(lease.page).catch(() => null);
        if (!dlg?.open) break;
        const closeCss = dlg.closeButtonCSS;
        await lease
          .execOp('close-share-dialog', async () => {
            if (closeCss) {
              await lease.page
                .locator(closeCss)
                .first()
                .click({ timeout: 3_000 })
                .catch(() => {});
            } else {
              await lease.page.keyboard.press('Escape').catch(() => {});
            }
          })
          .catch(() => {});
        await sleepAbortable(260, lease.signal).catch(() => {});
      }
      await safeCloseTopDialog(lease);
    }
  }
}
