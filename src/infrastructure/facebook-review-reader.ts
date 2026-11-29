import type { Awaitable } from '../domain/persistence.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { FacebookPostEffects } from '../shared/facebook-post-observation.js';
import { readVerifiedProfileReading } from './facebook-reel-reader.js';
// Actual Chinese personal-profile Next stage. Only reads the original hidden editable and
// the visible preview belonging to the same outer form; no input, navigation or page stores.
export function projectFacebookReviewContent() {
  const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      !e.closest('[aria-hidden="true"]') &&
      getComputedStyle(e).visibility !== 'hidden'
    );
  };
  const rawRoots = Array.from(
    document.querySelectorAll('[role="dialog"]:has(form [role="textbox"][contenteditable="true"])'),
  ).filter(visible);
  const roots = rawRoots.filter(
    (el) => !rawRoots.some((child) => child !== el && el.contains(child)),
  );
  const reviews = Array.from(
    document.querySelectorAll(
      '[role="dialog"]:is([aria-label="帖子设置"],[aria-label="貼文設定"],[aria-label="Post settings"])',
    ),
  ).filter(visible);
  let composer = null;
  const root = roots.length === 1 ? roots[0] : undefined,
    review = reviews.length === 1 ? reviews[0] : undefined;
  if (root && review && root.contains(review)) {
    const forms = root.querySelectorAll('form'),
      edits = root.querySelectorAll('form [role="textbox"][contenteditable="true"]'),
      files = root.querySelectorAll('form input[type="file"]'),
      media = root.querySelectorAll(
        'form input[type="file"][multiple][accept*="image/"][accept*="video/"]',
      ),
      submitSel =
        '[role="button"]:is([aria-label="发帖"],[aria-label="发布"],[aria-label="發佈"],[aria-label="發文"],[aria-label="Post"])',
      reviewSubmits = Array.from(review.querySelectorAll(submitSel)).filter(visible),
      submits =
        reviewSubmits.length > 0
          ? reviewSubmits
          : Array.from(root.querySelectorAll(submitSel)).filter(visible),
      headings = Array.from(review.querySelectorAll('h2,[role="heading"]')).filter(visible);
    const previewLabels = ['帖子预览', '貼文預覽', 'Post preview'];
    const strictLabels = Array.from(root.querySelectorAll('span[dir="auto"]')).filter(
      (e) => visible(e) && previewLabels.includes((e.textContent ?? '').trim()),
    );
    const rawFallbackLabels =
      strictLabels.length > 0
        ? strictLabels
        : Array.from(
            root.querySelectorAll('span, div[dir="auto"], h2, h3, [role="heading"]'),
          ).filter(
            (e) =>
              visible(e) &&
              !review.contains(e) &&
              previewLabels.includes((e.textContent ?? '').trim()),
          );
    const labels = rawFallbackLabels.filter(
      (e) => !rawFallbackLabels.some((child) => child !== e && e.contains(child)),
    );
    const edit = edits[0],
      input = media[0],
      label = labels.length === 1 ? labels[0] : undefined;
    let preview: Element | undefined;
    if (label) {
      let host: Element | null = label;
      for (
        let depth = 0;
        depth < 4 && host && host.parentElement && host.parentElement !== root;
        depth++
      ) {
        const parent: Element = host.parentElement;
        const allSiblings = Array.from(parent.children).filter(
          (e) => e !== host && e !== review && !review.contains(e) && e.tagName !== 'HR',
        );
        if (depth === 0 && allSiblings.length === 1) {
          preview = allSiblings[0];
          break;
        }
        const visSiblings = allSiblings.filter(
          (e) => visible(e) && (e.textContent ?? '').trim().length > 0,
        );
        if (visSiblings.length === 1) {
          preview = visSiblings[0];
          break;
        }
        if (visSiblings.length > 1) {
          const currentHost = host;
          const following = visSiblings.filter((e) =>
            Boolean(currentHost.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING),
          );
          if (following[0]) {
            preview = following[0];
          }
          break;
        }
        host = parent;
      }
    }
    if (
      forms.length === 1 &&
      edits.length === 1 &&
      files.length <= 1 &&
      media.length === files.length &&
      edit instanceof HTMLElement &&
      (media.length === 0 || input instanceof HTMLInputElement) &&
      headings.length === 1 &&
      ['帖子设置', '貼文設定', 'Post settings'].includes((headings[0]?.textContent ?? '').trim()) &&
      submits.length === 1 &&
      preview &&
      visible(preview) &&
      root.contains(preview)
    ) {
      const rawInner = edit.innerText;
      const rawContent = edit.textContent ?? '';
      const extractHiddenText = (el: Element): string => {
        const blocks = Array.from(el.children);
        if (blocks.length > 1) {
          return blocks.map((c) => (c.textContent ?? '').trim()).join('\n');
        }
        return el.textContent ?? '';
      };
      const text =
        rawContent === '' && !edit.querySelector('img,video,a')
          ? ''
          : rawInner !== ''
            ? rawInner
            : extractHiddenText(edit);
      const rendered = (s: string) => s.replace(/\s+/gu, ' ').trim();
      const previewMatches =
        rendered(preview.textContent ?? '') === rendered(text) ||
        (preview instanceof HTMLElement &&
          typeof preview.innerText === 'string' &&
          rendered(preview.innerText) === rendered(text));
      // The preview itself must contain the complete original caption; hidden draft text alone
      // cannot authorize the final button. Images' alt attributes do not invent extra caption.
      if (text.length <= 100000 && previewMatches)
        composer = {
          text,
          files: Array.from(input instanceof HTMLInputElement ? (input.files ?? []) : [])
            .slice(0, 21)
            .map((f) => ({ name: f.name, size: f.size })),
          media: [],
          uploaded: false,
          busy: Array.from(
            root.querySelectorAll('[role="progressbar"],[role="alert"],[aria-busy="true"]'),
          ).some(visible),
          submitEnabled:
            submits[0]?.getAttribute('aria-disabled') !== 'true' &&
            !submits[0]?.hasAttribute('disabled'),
        };
    }
  }
  return {
    url: location.href,
    timeOrigin: performance.timeOrigin,
    found: reviews.length > 0,
    composer,
  };
}
const reading = z
  .object({
    url: z.string().max(4096),
    timeOrigin: z.number().finite().nonnegative(),
    found: z.boolean(),
    composer: FacebookPostEffects.shape.composer,
  })
  .strict();
export const readFacebookReviewContent = (page: Page, guard: () => Awaitable<void>) =>
  readVerifiedProfileReading(
    page,
    guard,
    projectFacebookReviewContent,
    reading,
    'FACEBOOK_REVIEW_ROUTE_UNVERIFIED',
  );
