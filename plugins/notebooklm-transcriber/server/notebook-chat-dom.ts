import type { PluginBrowserSessionHandle } from '../../../src/shared/plugin-sdk.js';
import {
  NOTEBOOK_CHAT_INPUT_LABELS,
  TranslationReplyTracker,
  buildBatchTranslationPrompt,
  locateTranslationReply,
  mergeBatchTranslationPayload,
  normalizeSourceName,
  type BatchTranslationSourceItem,
  type ChatTurnSnapshot,
} from './translation-protocol.js';

export async function translateBatchInNotebookChatDom(
  session: PluginBrowserSessionHandle,
  params: {
    items: readonly BatchTranslationSourceItem[];
    targetLang: string;
    customPrompt: string;
  },
): Promise<{ translations: Map<string, string>; errors: Map<string, string> }> {
  const translations = new Map<string, string>();
  const errors = new Map<string, string>();
  if (params.items.length === 0) {
    return { translations, errors };
  }

  // Capture current source checkbox snapshot to restore cleanly in finally
  const snapshot = await session.page.evaluate(() => {
    const isExternalPanel = (el: Element | null): boolean =>
      Boolean(el?.closest('#nlm-video-translation-helper, .nr-panel'));
    const items: Array<{ key: string; checked: boolean }> = [];
    for (const container of Array.from(document.querySelectorAll('.single-source-container'))) {
      if (isExternalPanel(container)) continue;
      const btn = container.querySelector<HTMLButtonElement>(
        'button.source-stretched-button[aria-label]',
      );
      const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!btn || !checkbox) continue;
      const sid =
        container
          .querySelector('[id^="source-item-more-button-"]')
          ?.id?.slice('source-item-more-button-'.length) ?? '';
      const name = (btn.getAttribute('aria-label') ?? '').trim();
      const key = sid || name;
      if (key) items.push({ key, checked: checkbox.checked });
    }
    return items;
  });

  try {
    // Group duplicate normalized source names into isolated single-item turns
    const duplicateNames = new Set<string>();
    const seenNorm = new Set<string>();
    const controlsSummary = await session.page.evaluate(() =>
      Array.from(document.querySelectorAll('.single-source-container'))
        .filter((container) => !container.closest('#nlm-video-translation-helper, .nr-panel'))
        .map((container) => {
          const btn = container.querySelector<HTMLButtonElement>(
            'button.source-stretched-button[aria-label]',
          );
          return (btn?.getAttribute('aria-label') ?? '').trim();
        }),
    );
    for (const nm of controlsSummary) {
      const n = normalizeSourceName(nm);
      if (!n) continue;
      if (seenNorm.has(n)) duplicateNames.add(n);
      seenNorm.add(n);
    }

    const groups: BatchTranslationSourceItem[][] = [];
    const sharedBatch: BatchTranslationSourceItem[] = [];
    for (const item of params.items) {
      if (duplicateNames.has(normalizeSourceName(item.sourceName))) {
        groups.push([item]);
      } else {
        sharedBatch.push(item);
      }
    }
    if (sharedBatch.length > 0) {
      groups.unshift(sharedBatch);
    }

    for (const group of groups) {
      let pending = [...group];
      for (let attempt = 0; attempt < 2 && pending.length > 0; attempt += 1) {
        if (session.signal.aborted) throw new Error('ABORTED');
        session.guard();

        // Step 1: Select ONLY target source checkboxes and wait until synced
        let selectedOk = false;
        let actualNames = new Map<string, string>();
        for (let poll = 0; poll < 8; poll += 1) {
          const selState = await session.page.evaluate(
            (targets) => {
              const containers = Array.from(
                document.querySelectorAll('.single-source-container'),
              ).filter(
                (container) => !container.closest('#nlm-video-translation-helper, .nr-panel'),
              );
              const controls = containers
                .map((container) => {
                  const btn = container.querySelector<HTMLButtonElement>(
                    'button.source-stretched-button[aria-label]',
                  );
                  const checkbox =
                    container.querySelector<HTMLInputElement>('input[type="checkbox"]');
                  const sourceId =
                    container
                      .querySelector('[id^="source-item-more-button-"]')
                      ?.id?.slice('source-item-more-button-'.length) ?? '';
                  const name = (btn?.getAttribute('aria-label') ?? '').trim();
                  return { checkbox, sourceId, name };
                })
                .filter((c) => Boolean(c.checkbox && c.name));

              const norm = (s: string) =>
                s
                  .replace(/\.[a-z0-9]{1,10}$/i, '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .toLocaleLowerCase();

              const selectedIds = new Set<string>();
              const resolvedPairs: Array<{ rowId: string; liveName: string }> = [];
              for (const tgt of targets) {
                const hit =
                  controls.find((c) => tgt.sourceId && c.sourceId === tgt.sourceId) ??
                  controls.find((c) => norm(c.name) === norm(tgt.sourceName));
                if (hit) {
                  selectedIds.add(hit.sourceId || hit.name);
                  resolvedPairs.push({ rowId: tgt.rowId, liveName: hit.name });
                }
              }

              for (const c of controls) {
                const key = c.sourceId || c.name;
                const want = selectedIds.has(key);
                if (c.checkbox && c.checkbox.checked !== want) {
                  c.checkbox.click();
                }
              }

              const verified =
                selectedIds.size === targets.length &&
                controls.filter((c) => c.checkbox?.checked).length === targets.length &&
                controls.every(
                  (c) => Boolean(c.checkbox?.checked) === selectedIds.has(c.sourceId || c.name),
                );
              return { verified, resolvedPairs };
            },
            pending.map((p) => ({
              rowId: p.rowId,
              sourceId: p.sourceId,
              sourceName: p.sourceName,
            })),
          );

          if (selState.verified) {
            selectedOk = true;
            actualNames = new Map(selState.resolvedPairs.map((p) => [p.rowId, p.liveName]));
            break;
          }
          await session.page.waitForTimeout(750);
        }

        const currentBatch = pending.map((it) => ({
          ...it,
          sourceName: actualNames.get(it.rowId) ?? it.sourceName,
        }));
        if (!selectedOk) {
          for (const item of pending) {
            errors.set(item.rowId, 'SOURCE_CHECKBOX_NOT_READY: 未能确认当前翻译来源勾选状态');
          }
          break;
        }
        await session.page.waitForTimeout(600);

        // Step 2: Wait for usable chat input & not generating
        const inputDeadline = Date.now() + 30_000;
        let inputReady = false;
        while (Date.now() < inputDeadline) {
          if (session.signal.aborted) throw new Error('ABORTED');
          session.guard();
          inputReady = await session.page.evaluate(
            (labels) => {
              const isExternalPanel = (el: Element | null): boolean =>
                Boolean(el?.closest('#nlm-video-translation-helper, .nr-panel'));
              const isUsable = (el: HTMLElement | null): boolean => {
                if (!el || isExternalPanel(el)) return false;
                if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
                if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
                if (el.getAttribute('aria-disabled') === 'true') return false;
                for (let node: HTMLElement | null = el; node; node = node.parentElement) {
                  if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
                  const st = window.getComputedStyle(node);
                  if (st.display === 'none' || st.visibility === 'hidden') return false;
                }
                return true;
              };

              const chatPanel = document.querySelector('chat-panel, .chat-panel');
              const scope: ParentNode = chatPanel ?? document;
              const generating = Array.from(scope.querySelectorAll('button')).some((btn) => {
                if (!isUsable(btn)) return false;
                const aria = (btn.getAttribute('aria-label') ?? '').trim().toLowerCase();
                const icon = (btn.textContent ?? '').trim().toLowerCase();
                return (
                  btn.classList.contains('stop-button') ||
                  icon === 'stop' ||
                  /stop\s*(generating|generation|response)|停止生成|停止產生|生成を停止|생성 중지/.test(
                    aria,
                  )
                );
              });
              if (generating) return false;

              const submitSelectors = [
                '.submit-button button',
                'button.submit-button',
                'button[type="submit"]',
                'button[aria-label="提交"]',
                'button[aria-label="Submit"]',
                'button[aria-label="Send"]',
                'button[aria-label="传送"]',
                'button[aria-label="傳送"]',
              ];
              const labelled = labels.flatMap((lbl) =>
                Array.from(document.querySelectorAll(`textarea[aria-label="${lbl}"]`)),
              );
              const scoped = chatPanel ? Array.from(chatPanel.querySelectorAll('textarea')) : [];
              const structural = Array.from(document.querySelectorAll('textarea')).filter((ta) => {
                if (isExternalPanel(ta)) return false;
                const form = ta.closest('form') ?? ta.closest('query-box, .query-box');
                return Boolean(form && submitSelectors.some((sel) => form.querySelector(sel)));
              });
              const ta = [...labelled, ...scoped, ...structural].find((el) =>
                isUsable(el as HTMLElement),
              );
              return Boolean(ta);
            },
            [...NOTEBOOK_CHAT_INPUT_LABELS],
          );
          if (inputReady) break;
          await session.page.waitForTimeout(300);
        }
        if (!inputReady) {
          throw new Error(
            'NOTEBOOK_CHAT_INPUT_NOT_FOUND: NotebookLM 对话输入框未就绪或仍在生成回答',
          );
        }

        // Step 3: Inject prompt and submit via native setter + scoped submit button
        const marker = `${currentBatch[0]?.sourceId.slice(0, 8) ?? 'nlm'}_${Date.now().toString(36)}`;
        const prompt = buildBatchTranslationPrompt({
          marker,
          targetLang: params.targetLang,
          customPrompt: params.customPrompt,
          items: currentBatch,
        });

        const submitted = await session.page.evaluate(
          ({ labels, textPrompt }) => {
            const isExternalPanel = (el: Element | null): boolean =>
              Boolean(el?.closest('#nlm-video-translation-helper, .nr-panel'));
            const isUsable = (el: HTMLElement | null): boolean => {
              if (!el || isExternalPanel(el)) return false;
              if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
              if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
              if (el.getAttribute('aria-disabled') === 'true') return false;
              for (let node: HTMLElement | null = el; node; node = node.parentElement) {
                if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
                const st = window.getComputedStyle(node);
                if (st.display === 'none' || st.visibility === 'hidden') return false;
              }
              return true;
            };
            const chatPanel = document.querySelector('chat-panel, .chat-panel');
            const submitSelectors = [
              '.submit-button button',
              'button.submit-button',
              'button[type="submit"]',
              'button[aria-label="提交"]',
              'button[aria-label="Submit"]',
              'button[aria-label="Send"]',
              'button[aria-label="传送"]',
              'button[aria-label="傳送"]',
            ];
            const labelled = labels.flatMap((lbl) =>
              Array.from(
                document.querySelectorAll<HTMLTextAreaElement>(`textarea[aria-label="${lbl}"]`),
              ),
            );
            const scoped = chatPanel
              ? Array.from(chatPanel.querySelectorAll<HTMLTextAreaElement>('textarea'))
              : [];
            const structural = Array.from(
              document.querySelectorAll<HTMLTextAreaElement>('textarea'),
            ).filter((ta) => {
              if (isExternalPanel(ta)) return false;
              const form = ta.closest('form') ?? ta.closest('query-box, .query-box');
              return Boolean(form && submitSelectors.some((sel) => form.querySelector(sel)));
            });
            const ta = [...labelled, ...scoped, ...structural].find((el) => isUsable(el));
            if (!ta) return { ok: false, reason: 'textarea_missing', taLabel: '' };

            const setter = Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              'value',
            )?.set;
            if (!setter) return { ok: false, reason: 'setter_missing', taLabel: '' };
            ta.focus();
            setter.call(ta, textPrompt);
            ta.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                inputType: 'insertText',
                data: textPrompt,
              }),
            );
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            return {
              ok: true,
              reason: '',
              taLabel: ta.getAttribute('aria-label') || ta.placeholder || 'textarea',
            };
          },
          { labels: [...NOTEBOOK_CHAT_INPUT_LABELS], textPrompt: prompt },
        );
        if (!submitted.ok) {
          throw new Error(`NOTEBOOK_CHAT_SUBMIT_FAILED: ${submitted.reason}`);
        }

        let clickedSubmit = false;
        let lastSubmitDiag = '';
        let lastClickAt = 0;
        let clickCount = 0;
        let triedKeyEnter = false;
        const sendDeadline = Date.now() + 12_000;
        while (Date.now() < sendDeadline) {
          if (session.signal.aborted) throw new Error('ABORTED');
          session.guard();
          const shouldClick = Date.now() - lastClickAt >= 800;
          const clickAttempt = await session.page.evaluate(
            ({ labels, reqMarker, allowClick, shouldRedispatch }) => {
              const isExternalPanel = (el: Element | null): boolean =>
                Boolean(el?.closest('#nlm-video-translation-helper, .nr-panel'));
              const isUsable = (el: HTMLElement | null): boolean => {
                if (!el || isExternalPanel(el)) return false;
                if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
                if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
                if (el.getAttribute('aria-disabled') === 'true') return false;
                for (let node: HTMLElement | null = el; node; node = node.parentElement) {
                  if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
                  const st = window.getComputedStyle(node);
                  if (st.display === 'none' || st.visibility === 'hidden') return false;
                }
                return true;
              };
              const chatPanel = document.querySelector('chat-panel, .chat-panel');
              const markerToken = `[NLM:${reqMarker}]`;
              const userTurns = Array.from(
                (chatPanel ?? document).querySelectorAll('.from-user-message-inner-content'),
              ).filter((el) => !isExternalPanel(el));
              if (userTurns.some((el) => (el.textContent ?? '').includes(markerToken))) {
                return { submitted: true, clickedNow: false, diag: 'turn-present' };
              }
              const submitSelectors = [
                '.submit-button button',
                'button.submit-button',
                'button[type="submit"]',
                'button[aria-label="提交"]',
                'button[aria-label="Submit"]',
                'button[aria-label="Send"]',
                'button[aria-label="传送"]',
                'button[aria-label="傳送"]',
              ];
              const labelled = labels.flatMap((lbl) =>
                Array.from(
                  document.querySelectorAll<HTMLTextAreaElement>(`textarea[aria-label="${lbl}"]`),
                ),
              );
              const scoped = chatPanel
                ? Array.from(chatPanel.querySelectorAll<HTMLTextAreaElement>('textarea'))
                : [];
              const ta = [...labelled, ...scoped].find((el) => isUsable(el));
              if (!ta) {
                return {
                  submitted: false,
                  clickedNow: false,
                  diag: `panel=${Boolean(chatPanel)},ta=missing`,
                };
              }
              if (!ta.value.trim()) {
                return { submitted: true, clickedNow: false, diag: 'ta-cleared' };
              }
              if (!allowClick) {
                return {
                  submitted: false,
                  clickedNow: false,
                  diag: `waiting-clear:valLen=${ta.value.length}`,
                };
              }
              if (shouldRedispatch) {
                ta.focus();
                ta.dispatchEvent(
                  new InputEvent('input', {
                    bubbles: true,
                    inputType: 'insertText',
                    data: ta.value,
                  }),
                );
                ta.dispatchEvent(new Event('change', { bubbles: true }));
              }
              const formScope =
                ta.closest('form') ?? ta.closest('query-box, .query-box') ?? chatPanel;
              if (!formScope) {
                return { submitted: false, clickedNow: false, diag: 'scope=missing' };
              }
              const matched = [
                ...new Set(
                  submitSelectors.flatMap((sel) =>
                    Array.from(formScope.querySelectorAll<HTMLButtonElement>(sel)),
                  ),
                ),
              ].filter((btn) => isUsable(btn));
              if (matched.length === 1 && matched[0]) {
                matched[0].click();
                return {
                  submitted: false,
                  clickedNow: true,
                  diag: `clicked:${matched[0].getAttribute('aria-label') || matched[0].className}`,
                };
              }
              const iconButtons = Array.from(
                formScope.querySelectorAll<HTMLButtonElement>('button'),
              ).filter((btn) => {
                if (!isUsable(btn)) return false;
                const txt = (btn.textContent ?? '').trim().toLowerCase();
                return txt === 'arrow_upward' || txt === 'send';
              });
              if (iconButtons.length === 1 && iconButtons[0]) {
                iconButtons[0].click();
                return {
                  submitted: false,
                  clickedNow: true,
                  diag: `clicked:icon:${iconButtons[0].textContent?.trim()}`,
                };
              }
              return {
                submitted: false,
                clickedNow: false,
                diag: `panel=${Boolean(chatPanel)},matched=${matched.length},icon=${iconButtons.length},valLen=${ta.value.length}`,
              };
            },
            {
              labels: [...NOTEBOOK_CHAT_INPUT_LABELS],
              reqMarker: marker,
              allowClick: shouldClick,
              shouldRedispatch: clickCount > 0,
            },
          );
          lastSubmitDiag = clickAttempt.diag;
          if (clickAttempt.submitted) {
            clickedSubmit = true;
            break;
          }
          if (clickAttempt.clickedNow) {
            lastClickAt = Date.now();
            clickCount += 1;
          } else if (clickCount >= 2 && !triedKeyEnter) {
            triedKeyEnter = true;
            await session.page
              .press(
                'textarea[aria-label="查询框"], textarea[aria-label="查詢方塊"], textarea[aria-label="Query box"]',
                'Enter',
              )
              .catch(() => {});
          }
          await session.page.waitForTimeout(200);
        }
        if (!clickedSubmit) {
          await session.page
            .press(
              'textarea[aria-label="查询框"], textarea[aria-label="查詢方塊"], textarea[aria-label="Query box"]',
              'Enter',
            )
            .catch(() => {});
        }

        // Step 4: Poll turns attributed to [NLM:<marker>] with 3-condition stability tracker
        const replyDeadline = Date.now() + 180_000;
        const startedAt = Date.now();
        const tracker = new TranslationReplyTracker();
        let parsedPayload: unknown[] | null = null;
        let rawReplyText = '';

        while (Date.now() < replyDeadline) {
          if (session.signal.aborted) throw new Error('ABORTED');
          session.guard();
          await session.page.waitForTimeout(500);

          const domSnapshot = await session.page.evaluate(
            (labels) => {
              const isExternalPanel = (el: Element | null): boolean =>
                Boolean(el?.closest('#nlm-video-translation-helper, .nr-panel'));
              const isUsable = (el: HTMLElement | null): boolean => {
                if (!el || isExternalPanel(el)) return false;
                if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
                if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
                if (el.getAttribute('aria-disabled') === 'true') return false;
                for (let node: HTMLElement | null = el; node; node = node.parentElement) {
                  if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
                  const st = window.getComputedStyle(node);
                  if (st.display === 'none' || st.visibility === 'hidden') return false;
                }
                return true;
              };
              const chatPanel = document.querySelector('chat-panel, .chat-panel') ?? document;
              const turns: Array<{
                role: 'user' | 'assistant';
                text: string;
                complete: boolean;
              }> = [];
              for (const msg of Array.from(
                chatPanel.querySelectorAll(
                  '.from-user-message-inner-content, .to-user-message-inner-content',
                ),
              )) {
                if (isExternalPanel(msg)) continue;
                const clone = (msg.querySelector('.message-text-content') ?? msg).cloneNode(
                  true,
                ) as Element;
                for (const junk of Array.from(
                  clone.querySelectorAll('.citation-marker, thinking-chain-view, .thinking-chain'),
                )) {
                  junk.remove();
                }
                const card = msg.closest('.to-user-message-card-content');
                const complete = Boolean(
                  card &&
                  Array.from(card.querySelectorAll('button')).some((b) => {
                    if (!isUsable(b)) return false;
                    const txt = (b.textContent ?? '').trim();
                    const aria = (b.getAttribute('aria-label') ?? '').trim();
                    return (
                      /^(copy|copy_all|thumb_up|thumb_down)$/.test(txt) ||
                      /好评|差评|good response|bad response|copy/i.test(aria)
                    );
                  }),
                );
                turns.push({
                  role: msg.classList.contains('from-user-message-inner-content')
                    ? 'user'
                    : 'assistant',
                  text: (clone.textContent ?? '').trim(),
                  complete,
                });
              }

              const generating = Array.from(chatPanel.querySelectorAll('button')).some((btn) => {
                if (!isUsable(btn)) return false;
                const aria = (btn.getAttribute('aria-label') ?? '').trim().toLowerCase();
                const icon = (btn.textContent ?? '').trim().toLowerCase();
                return (
                  btn.classList.contains('stop-button') ||
                  icon === 'stop' ||
                  /stop\s*(generating|generation|response)|停止生成|停止產生|生成を停止|생성 중지/.test(
                    aria,
                  )
                );
              });

              const inputStillReady =
                labels.some((lbl) =>
                  Array.from(
                    document.querySelectorAll<HTMLElement>(`textarea[aria-label="${lbl}"]`),
                  ).some(isUsable),
                ) || Array.from(chatPanel.querySelectorAll<HTMLElement>('textarea')).some(isUsable);

              return { turns, generating, inputReady: inputStillReady };
            },
            [...NOTEBOOK_CHAT_INPUT_LABELS],
          );

          const located = locateTranslationReply(
            domSnapshot.turns as readonly ChatTurnSnapshot[],
            marker,
          );
          if (located.ambiguous) {
            throw new Error('NOTEBOOK_TRANSLATE_AMBIGUOUS: 对话已插入其他请求，无法安全确认归属');
          }
          if (!located.accepted && Date.now() - startedAt > 20_000) {
            const lastTurn = domSnapshot.turns.at(-1);
            const lastSnippet = lastTurn
              ? `${lastTurn.role}:${lastTurn.text.slice(0, 80).replace(/\s+/g, ' ')}`
              : 'none';
            throw new Error(
              `NOTEBOOK_PROMPT_NOT_FOUND: 未在页面找到本次发送的翻译提示 (ta=${submitted.taLabel}, submit=${lastSubmitDiag}, turns=${domSnapshot.turns.length}, last=${lastSnippet})`,
            );
          }

          rawReplyText = located.text;
          const status = tracker.inspect(
            located.text,
            domSnapshot.generating,
            Boolean(located.complete || domSnapshot.inputReady),
            Date.now(),
          );
          if (status.state === 'done' && status.payload) {
            parsedPayload = status.payload;
            break;
          }
          if (status.state === 'invalid') {
            if (currentBatch.length === 1 && rawReplyText.trim()) {
              break;
            }
            rawReplyText = '';
            break;
          }
        }

        if (parsedPayload) {
          const merged = mergeBatchTranslationPayload(parsedPayload, currentBatch);
          for (const hit of merged.translated) {
            translations.set(hit.item.rowId, hit.translation);
          }
          pending = merged.missing;
        } else if (currentBatch.length === 1 && rawReplyText.trim() && currentBatch[0]) {
          const cleaned = rawReplyText.replace(/\[NLM:[^\]]+\]/g, '').trim();
          if (cleaned) {
            translations.set(currentBatch[0].rowId, cleaned);
            pending = [];
          }
        }
      }

      for (const item of pending) {
        if (!translations.has(item.rowId)) {
          errors.set(item.rowId, 'NOTEBOOK_TRANSLATE_MISSING: AI 未返回该来源的完整翻译');
        }
      }
    }
  } finally {
    // Restore original checkbox selection best-effort
    await session.page
      .evaluate((snap) => {
        const desired = new Map(snap.map((s) => [s.key, s.checked]));
        for (const container of Array.from(document.querySelectorAll('.single-source-container'))) {
          const btn = container.querySelector<HTMLButtonElement>(
            'button.source-stretched-button[aria-label]',
          );
          const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
          if (!btn || !checkbox) continue;
          const sid =
            container
              .querySelector('[id^="source-item-more-button-"]')
              ?.id?.slice('source-item-more-button-'.length) ?? '';
          const name = (btn.getAttribute('aria-label') ?? '').trim();
          const key = sid || name;
          if (!desired.has(key)) continue;
          const want = desired.get(key);
          if (checkbox.checked !== want) checkbox.click();
        }
      }, snapshot)
      .catch(() => {});
  }

  return { translations, errors };
}
