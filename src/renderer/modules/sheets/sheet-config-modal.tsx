import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  bluestacksDisplayTitle,
  resolveDisplayBsNumericId,
  type BluestacksState,
} from '../../../shared/bluestacks.js';
import {
  formatDeviceAccountLabel,
  profileDisplayName,
  type Group,
  type Profile,
} from '../../../shared/contracts.js';
import {
  includesUngroupedBucket,
  resolveEffectiveInstanceIds,
  UNGROUPED_BUCKET_ID,
  type GoogleSheetLink,
  type PostRecordsSheetConfig,
  type PostRecordsSheetConfigPatch,
  type SheetGroupBumpMode,
  type SheetPageBumpMode,
} from '../../../shared/google-sheets.js';
import type { BumperReactionType, BumperSettings } from '../../../shared/group-bumper.js';
import { UI_CHECKBOX, UI_SELECT_SM, UI_TEXTAREA, UiSwitch } from '../../ui/primitives.js';
import type { ControlledNumberInputHandle } from '../shared/controlled-number-input.js';
import { ControlledNumberInput } from '../shared/controlled-number-input.js';
import {
  BackdropModal,
  Btn,
  Chk,
  DropdownPopover,
  errMsg,
  Fld,
  NoticeBanner,
} from '../shared/module-ui.js';
import { REACTION_OPTIONS } from '../shared/step-settings-fields.js';

const optCls =
  'flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-slate-50';
const DEFAULT_REACTIONS: BumperReactionType[] = ['care', 'love', 'like'];
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));
const toggleId = (list: readonly string[], id: string) =>
  list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
const parseComments = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter(Boolean);

function useLinkedDraft<T extends object>(linkId: string, init: T) {
  const initKey = JSON.stringify(init);
  const [sel, setSel] = useState(init);
  const latestRef = useRef(init);
  const dirtyRef = useRef(false);
  const prevLinkIdRef = useRef(linkId);
  const prevInitKeyRef = useRef(initKey);

  useEffect(() => {
    if (prevLinkIdRef.current !== linkId) {
      prevLinkIdRef.current = linkId;
      prevInitKeyRef.current = initKey;
      dirtyRef.current = false;
      latestRef.current = init;
      setSel(init);
      return;
    }
    if (prevInitKeyRef.current !== initKey) {
      prevInitKeyRef.current = initKey;
      if (!dirtyRef.current) {
        latestRef.current = init;
        setSel(init);
      } else if (JSON.stringify(latestRef.current) === initKey) {
        dirtyRef.current = false;
      }
    }
  }, [linkId, initKey]);

  const update = (patch: Partial<T>): T => {
    dirtyRef.current = true;
    const next = { ...latestRef.current, ...patch };
    latestRef.current = next;
    setSel(next);
    return next;
  };
  return { sel, latestRef, update };
}

function useAutoSaveTracker(
  onAutoSavePatch: (patch: PostRecordsSheetConfigPatch) => Promise<void>,
) {
  const [savingCount, setSavingCount] = useState(0);
  const [hasSaved, setHasSaved] = useState(false);
  const [error, setError] = useState('');
  const unmountedRef = useRef(false);
  const dirtyVersionsRef = useRef<Map<string, number>>(new Map());
  const inFlightCountsRef = useRef<Map<string, number>>(new Map());
  const onAutoSaveRef = useRef(onAutoSavePatch);
  onAutoSaveRef.current = onAutoSavePatch;

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const markDirty = useCallback((key: string) => {
    const nextVer = (dirtyVersionsRef.current.get(key) ?? 0) + 1;
    dirtyVersionsRef.current.set(key, nextVer);
    return nextVer;
  }, []);

  const isDirty = useCallback(
    (key: string) =>
      (dirtyVersionsRef.current.get(key) ?? 0) > 0 || (inFlightCountsRef.current.get(key) ?? 0) > 0,
    [],
  );

  const resetDirty = useCallback(() => {
    dirtyVersionsRef.current.clear();
  }, []);

  const savePatch = useCallback(
    async (
      keys: readonly string[],
      patch: PostRecordsSheetConfigPatch,
      capturedVersions?: ReadonlyMap<string, number>,
    ) => {
      for (const k of keys)
        inFlightCountsRef.current.set(k, (inFlightCountsRef.current.get(k) ?? 0) + 1);
      if (!unmountedRef.current) {
        setSavingCount((c) => c + 1);
        setError('');
      }
      try {
        await onAutoSaveRef.current(patch);
        if (!unmountedRef.current) setHasSaved(true);
        for (const k of keys) {
          const cap = capturedVersions?.get(k);
          const cur = dirtyVersionsRef.current.get(k) ?? 0;
          if (cap === undefined || cap === cur) dirtyVersionsRef.current.delete(k);
        }
      } catch (err) {
        if (!unmountedRef.current) setError(errMsg(err, '自动保存失败'));
      } finally {
        for (const k of keys) {
          const rem = (inFlightCountsRef.current.get(k) ?? 1) - 1;
          if (rem <= 0) inFlightCountsRef.current.delete(k);
          else inFlightCountsRef.current.set(k, rem);
        }
        if (!unmountedRef.current) setSavingCount((c) => Math.max(0, c - 1));
      }
    },
    [],
  );

  return {
    saving: savingCount > 0,
    hasSaved,
    error,
    markDirty,
    isDirty,
    resetDirty,
    savePatch,
  };
}

function GsAutoSaveModal(p: {
  label: string;
  saving: boolean;
  hasSaved: boolean;
  error: string;
  widthClass?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <BackdropModal label={p.label} modalClass="contents" onClose={p.onClose}>
      <div
        className={`modal flex max-h-[calc(100vh-40px)] flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-white text-[var(--text)] shadow-2xl ${p.widthClass ?? 'w-[min(460px,92vw)]'}`}
      >
        <header className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="m-0 text-[15px] font-semibold text-slate-900">{p.label}</h3>
            <span
              role="status"
              data-testid="gs-autosave-status"
              className={
                'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ' +
                (p.saving ? 'bg-sky-50 text-sky-700' : 'bg-emerald-50 text-emerald-700')
              }
            >
              {p.saving ? '自动保存中…' : p.hasSaved ? '已自动保存' : '自动保存'}
            </span>
          </div>
          <Btn v="ghost" className="shrink-0" aria-label="关闭弹窗" onClick={p.onClose}>
            关闭
          </Btn>
        </header>
        <div className="flex flex-col gap-3 overflow-y-auto p-4">
          {p.error && <NoticeBanner tone="err">{p.error}</NoticeBanner>}
          {p.children}
        </div>
      </div>
    </BackdropModal>
  );
}

const DEFAULT_BUMP_SETTINGS: Required<BumperSettings> = {
  searchMode: 'time_sort',
  maxPostAgeHours: 24,
  maxPostsPerGroupPage: 5,
  maxPostsPerPage: 3,
  maxConcurrentProfiles: 8,
  maxLikesPerPost: 50,
  likeProbability: 100,
  commentProbability: 30,
  shareToStoryProbability: 10,
  consumeCommentOnUse: false,
  enableSound: false,
  useLongPressReaction: false,
  reactionTypes: [...DEFAULT_REACTIONS],
};

function mergeBumperWithDefaults(
  raw: BumperSettings | undefined,
  defaults: Required<BumperSettings>,
): Required<BumperSettings> {
  return {
    ...defaults,
    ...(raw ?? {}),
    shareToStoryProbability: raw?.shareToStoryProbability ?? defaults.shareToStoryProbability,
    enableSound: Boolean(raw?.enableSound ?? defaults.enableSound),
    useLongPressReaction: Boolean(raw?.useLongPressReaction ?? defaults.useLongPressReaction),
    consumeCommentOnUse: Boolean(raw?.consumeCommentOnUse ?? defaults.consumeCommentOnUse),
    reactionTypes: raw?.reactionTypes?.length ? [...raw.reactionTypes] : [...DEFAULT_REACTIONS],
  };
}

interface BumpModalDraft {
  enabled: boolean;
  groupBumpMode: SheetGroupBumpMode;
  groupFallbackToDirect: boolean;
  pageBumpMode: SheetPageBumpMode;
  pageFallbackToDirect: boolean;
  bumperSettings: Required<BumperSettings>;
  commentsText: string;
}

function buildBumpDraft(rc: PostRecordsSheetConfig | undefined): BumpModalDraft {
  return {
    enabled: Boolean(rc?.enabled),
    groupBumpMode: rc?.groupBumpMode ?? 'time_sort',
    groupFallbackToDirect: rc?.groupFallbackToDirect ?? true,
    pageBumpMode: rc?.pageBumpMode ?? 'page_timeline',
    pageFallbackToDirect: rc?.pageFallbackToDirect ?? true,
    bumperSettings: mergeBumperWithDefaults(rc?.bumperSettings, DEFAULT_BUMP_SETTINGS),
    commentsText: (rc?.commentPool ?? []).join('\n'),
  };
}

const GROUP_MODE_OPTIONS: ReadonlyArray<readonly [SheetGroupBumpMode, string]> = [
  ['time_sort', '1. 时间排序查找'],
  ['page_group_feed', '2. 直接打开专页的小组贴'],
  ['random_browse', '3. 随机浏览'],
  ['direct', '4. 直接打开贴文链接'],
];

const PAGE_MODE_OPTIONS: ReadonlyArray<readonly [SheetPageBumpMode, string]> = [
  ['page_timeline', '1. 专页时间线流查找'],
  ['direct', '2. 直接打开贴文链接'],
];

type BumpNumKey =
  | 'maxLikesPerPost'
  | 'maxPostAgeHours'
  | 'likeProbability'
  | 'commentProbability'
  | 'shareToStoryProbability';

const BUMP_NUM_FIELDS: ReadonlyArray<{
  key: BumpNumKey;
  label: string;
  min: number;
  max: number;
  hint?: string;
}> = [
  { key: 'maxLikesPerPost', label: '单帖顶贴上限', min: 1, max: 500 },
  { key: 'maxPostAgeHours', label: '仅顶最近几小时贴文', min: 1, max: 720 },
  { key: 'likeProbability', label: '点赞概率（%）', min: 0, max: 100 },
  { key: 'commentProbability', label: '留言概率（%）', min: 0, max: 100 },
  {
    key: 'shareToStoryProbability',
    label: '分享快拍概率（%）',
    min: 0,
    max: 100,
    hint: '仅个人号生效，受限额保护快拍上限保护',
  },
];

export function RecordsBumpConfigModal(p: {
  link: GoogleSheetLink;
  onClose: () => void;
  onAutoSavePatch: (patch: PostRecordsSheetConfigPatch) => Promise<void>;
  onOpenRiskLimits?: ((carrier: 'browser' | 'bluestacks') => void) | undefined;
}) {
  const [draft, setDraft] = useState<BumpModalDraft>(() => buildBumpDraft(p.link.recordsConfig));
  const tracker = useAutoSaveTracker(p.onAutoSavePatch);
  const { saving, hasSaved, error, markDirty, isDirty, resetDirty, savePatch } = tracker;

  const prevLinkIdRef = useRef(p.link.id);
  const numRefs = useRef<Record<string, ControlledNumberInputHandle | null>>({});
  const commentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestCommentTextRef = useRef(draft.commentsText);
  const savedCommentTextRef = useRef(parseComments(draft.commentsText).join('\n'));

  useEffect(() => {
    const incoming = buildBumpDraft(p.link.recordsConfig);
    if (prevLinkIdRef.current !== p.link.id) {
      prevLinkIdRef.current = p.link.id;
      resetDirty();
      latestCommentTextRef.current = incoming.commentsText;
      savedCommentTextRef.current = parseComments(incoming.commentsText).join('\n');
      setDraft(incoming);
      return;
    }
    setDraft((prev) => {
      const nextSettings = { ...prev.bumperSettings };
      for (const k of Object.keys(incoming.bumperSettings) as Array<
        keyof Required<BumperSettings>
      >) {
        if (!isDirty(`num:${String(k)}`)) {
          Object.assign(nextSettings, { [k]: incoming.bumperSettings[k] });
        }
      }
      const nextComments = isDirty('commentPool') ? prev.commentsText : incoming.commentsText;
      if (!isDirty('commentPool')) {
        latestCommentTextRef.current = nextComments;
        savedCommentTextRef.current = parseComments(nextComments).join('\n');
      }
      return {
        enabled: isDirty('enabled') ? prev.enabled : incoming.enabled,
        groupBumpMode: isDirty('groupBumpMode') ? prev.groupBumpMode : incoming.groupBumpMode,
        groupFallbackToDirect: isDirty('groupFallbackToDirect')
          ? prev.groupFallbackToDirect
          : incoming.groupFallbackToDirect,
        pageBumpMode: isDirty('pageBumpMode') ? prev.pageBumpMode : incoming.pageBumpMode,
        pageFallbackToDirect: isDirty('pageFallbackToDirect')
          ? prev.pageFallbackToDirect
          : incoming.pageFallbackToDirect,
        bumperSettings: nextSettings,
        commentsText: nextComments,
      };
    });
  }, [p.link, isDirty, resetDirty]);

  const flushComments = useCallback((): Promise<void> => {
    if (commentTimerRef.current) {
      clearTimeout(commentTimerRef.current);
      commentTimerRef.current = null;
    }
    const lines = parseComments(latestCommentTextRef.current);
    const norm = lines.join('\n');
    if (savedCommentTextRef.current === norm && !isDirty('commentPool')) return Promise.resolve();
    savedCommentTextRef.current = norm;
    const ver = markDirty('commentPool');
    return savePatch(['commentPool'], { commentPool: lines }, new Map([['commentPool', ver]]));
  }, [isDirty, markDirty, savePatch]);

  const flushAllControls = useCallback(() => {
    const promises: Array<Promise<unknown>> = BUMP_NUM_FIELDS.map(
      (f) => numRefs.current[f.key]?.flush() ?? Promise.resolve(),
    );
    promises.push(flushComments());
    return Promise.all(promises);
  }, [flushComments]);

  useEffect(
    () => () => {
      if (commentTimerRef.current) clearTimeout(commentTimerRef.current);
    },
    [],
  );

  const handleClose = () => {
    void flushAllControls().catch(() => {});
    p.onClose();
  };

  const commitImmediateSetting = <K extends keyof Required<BumperSettings>>(
    key: K,
    val: Required<BumperSettings>[K],
  ) => {
    const dirtyKey = `num:${String(key)}`;
    const ver = markDirty(dirtyKey);
    setDraft((prev) => ({
      ...prev,
      bumperSettings: { ...prev.bumperSettings, [key]: val },
    }));
    void savePatch([dirtyKey], { bumperSettings: { [key]: val } }, new Map([[dirtyKey, ver]]));
  };

  const handleCommentChange = (nextText: string) => {
    latestCommentTextRef.current = nextText;
    markDirty('commentPool');
    setDraft((prev) => ({ ...prev, commentsText: nextText }));
    if (commentTimerRef.current) clearTimeout(commentTimerRef.current);
    commentTimerRef.current = setTimeout(() => {
      commentTimerRef.current = null;
      void flushComments();
    }, 350);
  };

  return (
    <GsAutoSaveModal
      label="顶贴配置"
      saving={saving}
      hasSaved={hasSaved}
      error={error}
      widthClass="w-[min(580px,94vw)]"
      onClose={handleClose}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-slate-50 px-3 py-2">
        <div className="flex flex-col">
          <span className="text-xs font-semibold text-slate-900">通用顶贴参数</span>
          <span className="text-[11px] text-[var(--text-3)]">
            小组贴与专页贴共用同一套顶贴限制、互动概率与留言词库
          </span>
        </div>
        <UiSwitch
          checked={draft.enabled}
          label="启用自动顶贴"
          ariaLabel="启用自动顶贴"
          onCheckedChange={(enabled) => {
            const ver = markDirty('enabled');
            setDraft((prev) => ({ ...prev, enabled }));
            void savePatch(['enabled'], { enabled }, new Map([['enabled', ver]]));
          }}
        />
      </div>

      <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-[var(--line)] bg-slate-50/70 p-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Fld label="小组贴查找方式">
            <select
              className={`${UI_SELECT_SM} w-full`}
              aria-label="小组贴查找方式"
              value={draft.groupBumpMode}
              onChange={(e) => {
                const groupBumpMode = e.target.value as SheetGroupBumpMode;
                const ver = markDirty('groupBumpMode');
                setDraft((prev) => ({ ...prev, groupBumpMode }));
                void savePatch(
                  ['groupBumpMode'],
                  { groupBumpMode },
                  new Map([['groupBumpMode', ver]]),
                );
              }}
            >
              {GROUP_MODE_OPTIONS.map(([val, lbl]) => (
                <option key={val} value={val}>
                  {lbl}
                </option>
              ))}
            </select>
          </Fld>
          <UiSwitch
            checked={draft.groupFallbackToDirect}
            label="小组流未命中兜底直达"
            ariaLabel="小组流未命中兜底直达"
            onCheckedChange={(groupFallbackToDirect) => {
              const ver = markDirty('groupFallbackToDirect');
              setDraft((prev) => ({ ...prev, groupFallbackToDirect }));
              void savePatch(
                ['groupFallbackToDirect'],
                { groupFallbackToDirect },
                new Map([['groupFallbackToDirect', ver]]),
              );
            }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Fld label="专页贴查找方式">
            <select
              className={`${UI_SELECT_SM} w-full`}
              aria-label="专页贴查找方式"
              value={draft.pageBumpMode}
              onChange={(e) => {
                const pageBumpMode = e.target.value as SheetPageBumpMode;
                const ver = markDirty('pageBumpMode');
                setDraft((prev) => ({ ...prev, pageBumpMode }));
                void savePatch(
                  ['pageBumpMode'],
                  { pageBumpMode },
                  new Map([['pageBumpMode', ver]]),
                );
              }}
            >
              {PAGE_MODE_OPTIONS.map(([val, lbl]) => (
                <option key={val} value={val}>
                  {lbl}
                </option>
              ))}
            </select>
          </Fld>
          <UiSwitch
            checked={draft.pageFallbackToDirect}
            label="专页流未命中兜底直达"
            ariaLabel="专页流未命中兜底直达"
            onCheckedChange={(pageFallbackToDirect) => {
              const ver = markDirty('pageFallbackToDirect');
              setDraft((prev) => ({ ...prev, pageFallbackToDirect }));
              void savePatch(
                ['pageFallbackToDirect'],
                { pageFallbackToDirect },
                new Map([['pageFallbackToDirect', ver]]),
              );
            }}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {BUMP_NUM_FIELDS.map((field) => {
          const dirtyKey = `num:${field.key}`;
          const defVal = DEFAULT_BUMP_SETTINGS[field.key];
          return (
            <Fld
              key={field.key}
              label={field.label}
              className={field.hint ? 'sm:col-span-2' : undefined}
            >
              <ControlledNumberInput
                ref={(el) => {
                  numRefs.current[field.key] = el;
                }}
                ariaLabel={field.label}
                value={draft.bumperSettings[field.key]}
                min={field.min}
                max={field.max}
                defaultValue={defVal}
                debounceMs={350}
                onChange={(v) => {
                  markDirty(dirtyKey);
                  setDraft((prev) => ({
                    ...prev,
                    bumperSettings: { ...prev.bumperSettings, [field.key]: v },
                  }));
                }}
                onCommit={(v) => {
                  const ver = markDirty(dirtyKey);
                  setDraft((prev) => ({
                    ...prev,
                    bumperSettings: { ...prev.bumperSettings, [field.key]: v },
                  }));
                  return savePatch(
                    [dirtyKey],
                    { bumperSettings: { [field.key]: v } },
                    new Map([[dirtyKey, ver]]),
                  );
                }}
              />
              {field.hint && (
                <span className="text-[11px] font-normal text-[var(--text-3)]">{field.hint}</span>
              )}
            </Fld>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <UiSwitch
          checked={draft.bumperSettings.consumeCommentOnUse}
          onCheckedChange={(v) => commitImmediateSetting('consumeCommentOnUse', v)}
          label="留言用完自动移除"
          ariaLabel="留言用完自动移除"
        />
        <UiSwitch
          checked={draft.bumperSettings.enableSound}
          onCheckedChange={(v) => commitImmediateSetting('enableSound', v)}
          label="开启声音"
          ariaLabel="开启声音"
        />
        <UiSwitch
          checked={draft.bumperSettings.useLongPressReaction}
          onCheckedChange={(v) => commitImmediateSetting('useLongPressReaction', v)}
          label="使用长按表情"
          ariaLabel="使用长按表情"
        />
      </div>

      {draft.bumperSettings.useLongPressReaction && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="表情类型选择">
          {REACTION_OPTIONS.map((opt) => {
            const checked = draft.bumperSettings.reactionTypes.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={checked}
                className={
                  'h-6 cursor-pointer rounded-full border px-2 text-[11px] font-semibold transition-colors ' +
                  (checked
                    ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]'
                    : 'border-[var(--line)] bg-slate-50 text-[var(--text-2)] hover:border-slate-300')
                }
                onClick={() => {
                  const nextReactions = checked
                    ? draft.bumperSettings.reactionTypes.length > 1
                      ? draft.bumperSettings.reactionTypes.filter((t) => t !== opt.id)
                      : draft.bumperSettings.reactionTypes
                    : [...draft.bumperSettings.reactionTypes, opt.id];
                  commitImmediateSetting('reactionTypes', nextReactions);
                }}
              >
                {opt.emoji} {opt.label}
              </button>
            );
          })}
        </div>
      )}

      <Fld label="留言词库（每行一条，小组与专页共用，留空则只点赞不评论）">
        <textarea
          rows={4}
          aria-label="留言词库"
          className={`${UI_TEXTAREA} min-h-[96px]`}
          placeholder="Amen!&#10;God bless you!&#10;Thank you for sharing!"
          value={draft.commentsText}
          onChange={(e) => handleCommentChange(e.target.value)}
          onBlur={() => void flushComments()}
        />
      </Fld>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-slate-50 px-3 py-2 text-xs text-[var(--text-2)]">
        <span>单号每日顶贴上限由全局「风控限额」统一限制（未开启全局限额时不限每日次数）</span>
        {p.onOpenRiskLimits && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="font-semibold text-[var(--brand)] hover:underline"
              onClick={() => {
                handleClose();
                p.onOpenRiskLimits?.('browser');
              }}
            >
              浏览器风控 →
            </button>
            <button
              type="button"
              className="font-semibold text-[var(--brand)] hover:underline"
              onClick={() => {
                handleClose();
                p.onOpenRiskLimits?.('bluestacks');
              }}
            >
              蓝蝶风控 →
            </button>
          </div>
        )}
      </div>
    </GsAutoSaveModal>
  );
}

interface FreqModalDraft {
  activePollMinutes: number;
  semiActiveAfterIdlePolls: number;
  semiActivePollMinutes: number;
}

function buildFreqDraft(cfg: PostRecordsSheetConfig | undefined): FreqModalDraft {
  return {
    activePollMinutes: cfg?.activePollMinutes ?? 2,
    semiActiveAfterIdlePolls: cfg?.semiActiveAfterIdlePolls ?? 5,
    semiActivePollMinutes: cfg?.semiActivePollMinutes ?? 10,
  };
}

export function RecordsFrequencyModal(p: {
  link: GoogleSheetLink;
  globalMaxConcurrency?: number | null;
  onClose: () => void;
  onAutoSavePatch: (patch: PostRecordsSheetConfigPatch) => Promise<void>;
}) {
  const cfg = p.link.recordsConfig;
  const [s, setS] = useState<FreqModalDraft>(() => buildFreqDraft(cfg));
  const tracker = useAutoSaveTracker(p.onAutoSavePatch);
  const { saving, hasSaved, error, markDirty, isDirty, resetDirty, savePatch } = tracker;
  const prevLinkIdRef = useRef(p.link.id);
  const numRefs = useRef<Record<string, ControlledNumberInputHandle | null>>({});

  useEffect(() => {
    const incoming = buildFreqDraft(p.link.recordsConfig);
    if (prevLinkIdRef.current !== p.link.id) {
      prevLinkIdRef.current = p.link.id;
      resetDirty();
      setS(incoming);
      return;
    }
    setS((prev) => ({
      activePollMinutes: isDirty('activePollMinutes')
        ? prev.activePollMinutes
        : incoming.activePollMinutes,
      semiActiveAfterIdlePolls: isDirty('semiActiveAfterIdlePolls')
        ? prev.semiActiveAfterIdlePolls
        : incoming.semiActiveAfterIdlePolls,
      semiActivePollMinutes: isDirty('semiActivePollMinutes')
        ? prev.semiActivePollMinutes
        : incoming.semiActivePollMinutes,
    }));
  }, [p.link, isDirty, resetDirty]);

  const inheritedConcurrency =
    p.globalMaxConcurrency ?? cfg?.bumperSettings.maxConcurrentProfiles ?? 8;

  const fields = [
    ['activePollMinutes', '积极监听间隔（分钟）', '积极监听间隔', 1, 30, 2],
    ['semiActiveAfterIdlePolls', '空闲几次后降频', '连续无更新次数后降频', 1, 30, 5],
    ['semiActivePollMinutes', '半积极监听间隔（分钟）', '半积极监听间隔', 2, 120, 10],
  ] as const;

  const handleClose = () => {
    void Promise.all(fields.map(([k]) => numRefs.current[k]?.flush() ?? Promise.resolve())).catch(
      () => {},
    );
    p.onClose();
  };

  return (
    <GsAutoSaveModal
      label="监听频率"
      saving={saving}
      hasSaved={hasSaved}
      error={error}
      onClose={handleClose}
    >
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {fields.map(([k, label, aria, min, max, def]) => (
          <Fld key={k} label={label}>
            <ControlledNumberInput
              ref={(el) => {
                numRefs.current[k] = el;
              }}
              ariaLabel={aria}
              value={s[k]}
              min={min}
              max={max}
              defaultValue={def}
              debounceMs={350}
              onChange={(v) => {
                markDirty(k);
                setS((prev) => ({ ...prev, [k]: v }));
              }}
              onCommit={(v) => {
                const ver = markDirty(k);
                setS((prev) => ({ ...prev, [k]: v }));
                return savePatch([k], { [k]: v }, new Map([[k, ver]]));
              }}
            />
          </Fld>
        ))}
      </div>
      <div
        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-slate-50 px-3 py-2 text-xs"
        data-testid="gs-inherited-concurrency"
      >
        <span className="text-[var(--text-2)]">全局并发上限（自动继承）</span>
        <strong className="font-semibold text-slate-900 tabular-nums">
          {inheritedConcurrency} 并发
        </strong>
      </div>
    </GsAutoSaveModal>
  );
}

const CountCheckbox = (p: {
  checked: boolean;
  onChange: () => void;
  label: string;
  count: number;
}) => (
  <label className={optCls}>
    <input type="checkbox" className={UI_CHECKBOX} checked={p.checked} onChange={p.onChange} />
    <span className="min-w-0 flex-1 truncate">{p.label}</span>
    <em className="text-[11px] text-[var(--muted)] not-italic">{p.count}</em>
  </label>
);

function ScopeHeader(p: {
  heading: string;
  total: number;
  selectedCount: number;
  showItems: boolean;
  singleLabel: string;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between px-1.5 py-0.5">
      <span className="text-[11px] font-semibold text-[var(--muted)]">{p.heading}</span>
      {p.total > 0 && (
        <button
          type="button"
          className="text-[11px] text-sky-700 hover:underline"
          onClick={p.onToggle}
        >
          {p.showItems
            ? `收起${p.singleLabel}`
            : `按${p.singleLabel} (${p.selectedCount}/${p.total})`}
        </button>
      )}
    </div>
  );
}

function BsScopePicker(p: {
  heading: string;
  folders: BluestacksState['folders'];
  instances: BluestacksState['instances'];
  selectedFolderIds: readonly string[];
  selectedInstanceIds: readonly string[];
  showInstances: boolean;
  onToggleShowInstances: () => void;
  onToggleFolder: (id: string) => void;
  onToggleInstance: (id: string) => void;
}) {
  const showSingle = !p.folders.length || p.showInstances || p.selectedInstanceIds.length > 0;
  return (
    <div className="mt-1.5 flex flex-col gap-1 border-t border-[var(--line)] pt-1.5">
      <ScopeHeader
        heading={p.heading}
        total={p.folders.length ? p.instances.length : 0}
        selectedCount={p.selectedInstanceIds.length}
        showItems={p.showInstances}
        singleLabel="单台"
        onToggle={p.onToggleShowInstances}
      />
      {p.folders.map((f) => (
        <CountCheckbox
          key={f.id}
          checked={p.selectedFolderIds.includes(f.id)}
          label={`[分组] ${f.name}`}
          count={p.instances.filter((i) => i.folderId === f.id).length}
          onChange={() => p.onToggleFolder(f.id)}
        />
      ))}
      {showSingle && (
        <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto border-t border-slate-100 pt-1">
          {p.instances.map((inst) => {
            const numId = resolveDisplayBsNumericId(inst);
            const role =
              inst.accountState === 'logged-in'
                ? inst.identityType === 'page'
                  ? '[专页]'
                  : inst.identityType === 'personal'
                    ? '[个人]'
                    : ''
                : '';
            const devTitle = bluestacksDisplayTitle(inst);
            const cleanAccountName = inst.accountName?.trim() ?? '';
            const sameName = Boolean(
              cleanAccountName && devTitle.trim().toLowerCase() === cleanAccountName.toLowerCase(),
            );
            const acctDetail = [role, sameName ? '' : cleanAccountName].filter(Boolean).join(' ');
            const label = `${formatDeviceAccountLabel(devTitle, acctDetail)}${numId ? ` · ${numId}` : ''}`;
            return (
              <Chk
                key={inst.id}
                className={optCls}
                checked={p.selectedInstanceIds.includes(inst.id)}
                onChange={() => p.onToggleInstance(inst.id)}
                label={label}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export function RecordsAccountGroupDropdown(p: {
  link: GoogleSheetLink;
  profileGroups: readonly Group[];
  profiles: readonly Profile[];
  bluestacksState?: BluestacksState | null;
  disabled?: boolean;
  buttonClassName?: string;
  onChange: (patch: {
    bumperProfileGroupIds: string[];
    bumperProfileIds?: string[];
    includeUngrouped?: boolean;
    bumperBluestacksFolderIds: string[];
    bumperBluestacksIds: string[];
    selectedInstanceIds?: string[];
  }) => void;
}) {
  const [showSingleChrome, setShowSingleChrome] = useState(false);
  const [showSingleBs, setShowSingleBs] = useState(false);
  const rc = p.link.recordsConfig;
  const init = {
    groups: rc?.bumperProfileGroupIds ?? [],
    profileIds: rc?.bumperProfileIds ?? [],
    includeUngrouped: includesUngroupedBucket(
      rc?.bumperProfileGroupIds ?? [],
      rc?.includeUngrouped,
    ),
    bsFolders: rc?.bumperBluestacksFolderIds ?? [],
    bsIds: resolveEffectiveInstanceIds(rc?.bumperBluestacksIds, rc?.selectedInstanceIds),
  };
  const { sel, latestRef, update } = useLinkedDraft(p.link.id, init);
  const bsFolders = p.bluestacksState?.folders ?? [],
    bsInstances = p.bluestacksState?.instances ?? [];
  const ungroupedSelected = includesUngroupedBucket(sel.groups, sel.includeUngrouped);
  const browserCount = p.profiles.filter(
    (pr) =>
      (pr.groupId === null ? ungroupedSelected : sel.groups.includes(pr.groupId)) ||
      sel.profileIds.includes(pr.id),
  ).length;
  const bsCount = bsInstances.filter(
    (i) => (i.folderId !== null && sel.bsFolders.includes(i.folderId)) || sel.bsIds.includes(i.id),
  ).length;
  const totalSelected = browserCount + bsCount;
  const commit = (
    patch: Partial<typeof init>,
    flags?: { profileIds?: boolean; includeUngrouped?: boolean; bsIds?: boolean },
  ) => {
    const n = update(patch);
    p.onChange({
      bumperProfileGroupIds: n.groups,
      bumperBluestacksFolderIds: n.bsFolders,
      bumperBluestacksIds: n.bsIds,
      ...(flags?.profileIds || n.profileIds.length > 0 || (rc?.bumperProfileIds?.length ?? 0) > 0
        ? { bumperProfileIds: n.profileIds }
        : {}),
      ...(flags?.includeUngrouped || n.includeUngrouped || rc?.includeUngrouped !== undefined
        ? { includeUngrouped: n.includeUngrouped }
        : {}),
      ...(flags?.bsIds || n.bsIds.length > 0 || (rc?.selectedInstanceIds?.length ?? 0) > 0
        ? { selectedInstanceIds: n.bsIds }
        : {}),
    });
  };
  const label = !totalSelected
    ? '选择顶贴账号组'
    : [browserCount > 0 ? `${browserCount} 浏览器` : '', bsCount > 0 ? `${bsCount} 蓝蝶` : '']
        .filter(Boolean)
        .join(' + ');
  return (
    <DropdownPopover
      label={label}
      ariaLabel="下拉选择顶贴账号组"
      warn={!totalSelected}
      disabled={p.disabled}
      buttonClassName={p.buttonClassName}
    >
      <div className="flex flex-col gap-1">
        <ScopeHeader
          heading="Chrome 浏览器分组"
          total={p.profiles.length}
          selectedCount={sel.profileIds.length}
          showItems={showSingleChrome}
          singleLabel="单号"
          onToggle={() => setShowSingleChrome((v) => !v)}
        />
        {p.profileGroups.map((g) => (
          <CountCheckbox
            key={g.id}
            checked={sel.groups.includes(g.id)}
            label={g.name}
            count={p.profiles.filter((pr) => pr.groupId === g.id).length}
            onChange={() => commit({ groups: toggleId(latestRef.current.groups, g.id) })}
          />
        ))}
        <CountCheckbox
          key={UNGROUPED_BUCKET_ID}
          checked={ungroupedSelected}
          label="未分组"
          count={p.profiles.filter((pr) => pr.groupId === null).length}
          onChange={() => {
            const nextInclude = !includesUngroupedBucket(
              latestRef.current.groups,
              latestRef.current.includeUngrouped,
            );
            const baseGroups = latestRef.current.groups.filter((id) => id !== UNGROUPED_BUCKET_ID);
            commit(
              {
                groups: nextInclude ? [...baseGroups, UNGROUPED_BUCKET_ID] : baseGroups,
                includeUngrouped: nextInclude,
              },
              { includeUngrouped: true },
            );
          }}
        />
        {(showSingleChrome || sel.profileIds.length > 0) && p.profiles.length > 0 && (
          <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto border-t border-slate-100 pt-1">
            {p.profiles.map((pr) => (
              <Chk
                key={pr.id}
                className={optCls}
                checked={sel.profileIds.includes(pr.id)}
                onChange={() =>
                  commit(
                    { profileIds: toggleId(latestRef.current.profileIds, pr.id) },
                    { profileIds: true },
                  )
                }
                label={formatDeviceAccountLabel(profileDisplayName(pr), pr.account.name)}
              />
            ))}
          </div>
        )}
      </div>
      {bsInstances.length > 0 && (
        <BsScopePicker
          heading="蓝蝶模拟器"
          folders={bsFolders}
          instances={bsInstances}
          selectedFolderIds={sel.bsFolders}
          selectedInstanceIds={sel.bsIds}
          showInstances={showSingleBs}
          onToggleShowInstances={() => setShowSingleBs((v) => !v)}
          onToggleFolder={(id) => commit({ bsFolders: toggleId(latestRef.current.bsFolders, id) })}
          onToggleInstance={(id) =>
            commit({ bsIds: toggleId(latestRef.current.bsIds, id) }, { bsIds: true })
          }
        />
      )}
    </DropdownPopover>
  );
}

export function ScheduleBluestacksDropdown(p: {
  link: GoogleSheetLink;
  bluestacksState?: BluestacksState | null;
  disabled?: boolean;
  buttonClassName?: string;
  onChange: (patch: {
    bluestacksFolderIds: string[];
    bluestacksInstanceIds: string[];
    selectedInstanceIds: string[];
    closeBluestacksOnFinish: boolean;
  }) => void;
}) {
  const [showSingleBs, setShowSingleBs] = useState(false);
  const bsFolders = p.bluestacksState?.folders ?? [],
    bsInstances = p.bluestacksState?.instances ?? [],
    sc = p.link.scheduleConfig;
  const init = {
    folders: sc?.bluestacksFolderIds ?? [],
    ids: resolveEffectiveInstanceIds(sc?.bluestacksInstanceIds, sc?.selectedInstanceIds),
    closeOnFinish: sc?.closeBluestacksOnFinish ?? true,
  };
  const { sel, latestRef, update } = useLinkedDraft(p.link.id, init);
  const matched = bsInstances.filter(
    (i) => (i.folderId !== null && sel.folders.includes(i.folderId)) || sel.ids.includes(i.id),
  ).length;
  const commit = (patch: Partial<typeof init>) => {
    const n = update(patch);
    p.onChange({
      bluestacksFolderIds: n.folders,
      bluestacksInstanceIds: n.ids,
      selectedInstanceIds: n.ids,
      closeBluestacksOnFinish: n.closeOnFinish,
    });
  };
  return (
    <DropdownPopover
      label={matched > 0 ? `蓝蝶范围 (${matched})` : '蓝蝶范围：全部'}
      ariaLabel="蓝蝶执行范围"
      disabled={p.disabled}
      buttonClassName={p.buttonClassName}
    >
      <Chk
        className={optCls}
        label="发帖完成后自动关窗"
        checked={sel.closeOnFinish}
        onChange={(c) => commit({ closeOnFinish: c })}
      />
      {!bsInstances.length ? (
        <div className="mt-1.5 border-t border-[var(--line)] px-1.5 pt-1.5 text-xs text-[var(--muted)]">
          暂无可用蓝蝶实例
        </div>
      ) : (
        <BsScopePicker
          heading={
            bsFolders.length > 0
              ? '限定蓝蝶范围（不选则自动匹配全部）'
              : '按单台蓝蝶选择（不选则自动匹配全部）'
          }
          folders={bsFolders}
          instances={bsInstances}
          selectedFolderIds={sel.folders}
          selectedInstanceIds={sel.ids}
          showInstances={showSingleBs}
          onToggleShowInstances={() => setShowSingleBs((v) => !v)}
          onToggleFolder={(id) => commit({ folders: toggleId(latestRef.current.folders, id) })}
          onToggleInstance={(id) => commit({ ids: toggleId(latestRef.current.ids, id) })}
        />
      )}
    </DropdownPopover>
  );
}

export function SchedulePolicyDropdown(p: {
  link: GoogleSheetLink;
  disabled?: boolean;
  buttonClassName?: string;
  onChange: (patch: { pollIntervalMinutes?: number; autoWakeBumper?: boolean }) => void;
}) {
  const sc = p.link.scheduleConfig,
    pollMin = sc?.pollIntervalMinutes ?? 2,
    autoWake = sc?.autoWakeBumper ?? true;
  return (
    <DropdownPopover
      label={`每${pollMin}分${autoWake ? ' · 自动唤醒' : ''}`}
      ariaLabel="排贴轮询与唤醒设置"
      disabled={p.disabled}
      buttonClassName={p.buttonClassName}
    >
      <div className="flex flex-col gap-2.5 p-1">
        <Fld label="轮询间隔（分钟）">
          <ControlledNumberInput
            ariaLabel="排贴轮询间隔"
            value={pollMin}
            min={1}
            max={60}
            defaultValue={2}
            debounceMs={0}
            disabled={p.disabled}
            onChange={(v) => p.onChange({ pollIntervalMinutes: clamp(v, 1, 60) })}
          />
        </Fld>
        <UiSwitch
          checked={autoWake}
          disabled={p.disabled}
          label="发帖后自动唤醒顶贴"
          ariaLabel="发帖后自动唤醒顶贴"
          onCheckedChange={(autoWakeBumper) => p.onChange({ autoWakeBumper })}
        />
      </div>
    </DropdownPopover>
  );
}
