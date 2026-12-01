import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  bluestacksDisplayTitle,
  resolveDisplayBsNumericId,
  type BluestacksState,
} from '../../../shared/bluestacks.js';
import { profileDisplayName, type Group, type Profile } from '../../../shared/contracts.js';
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
import {
  UI_CHECKBOX,
  UI_SELECT_SM,
  UI_TEXTAREA,
  UiSegmented,
  UiSwitch,
} from '../../ui/primitives.js';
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

const DEFAULT_GROUP_SETTINGS: Required<BumperSettings> = {
  searchMode: 'time_sort',
  maxPostAgeHours: 24,
  maxPostsPerGroupPage: 5,
  maxPostsPerPage: 3,
  maxConcurrentProfiles: 8,
  dailyMaxLikesPerAccount: 20,
  maxLikesPerPost: 50,
  likeProbability: 100,
  commentProbability: 30,
  shareToStoryProbability: 10,
  consumeCommentOnUse: false,
  enableSound: false,
  useLongPressReaction: false,
  reactionTypes: [...DEFAULT_REACTIONS],
};

const DEFAULT_PAGE_SETTINGS: Required<BumperSettings> = {
  ...DEFAULT_GROUP_SETTINGS,
  shareToStoryProbability: 10,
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
  bumperSettings: Required<BumperSettings>;
  commentsText: string;
  pageBumpMode: SheetPageBumpMode;
  pageFallbackToDirect: boolean;
  pageBumperSettings: Required<BumperSettings>;
  useSeparatePageComments: boolean;
  pageCommentsText: string;
}

function buildBumpDraft(rc: PostRecordsSheetConfig | undefined): BumpModalDraft {
  return {
    enabled: Boolean(rc?.enabled),
    groupBumpMode: rc?.groupBumpMode ?? 'time_sort',
    groupFallbackToDirect: rc?.groupFallbackToDirect ?? true,
    bumperSettings: mergeBumperWithDefaults(rc?.bumperSettings, DEFAULT_GROUP_SETTINGS),
    commentsText: (rc?.commentPool ?? []).join('\n'),
    pageBumpMode: rc?.pageBumpMode ?? 'page_timeline',
    pageFallbackToDirect: rc?.pageFallbackToDirect ?? true,
    pageBumperSettings: mergeBumperWithDefaults(rc?.pageBumperSettings, DEFAULT_PAGE_SETTINGS),
    useSeparatePageComments: Boolean(rc?.useSeparatePageComments),
    pageCommentsText: (rc?.pageCommentPool ?? []).join('\n'),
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
  | 'dailyMaxLikesPerAccount'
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
  { key: 'maxLikesPerPost', label: '每个贴文顶几次', min: 1, max: 500 },
  { key: 'maxPostAgeHours', label: '仅顶最近几小时贴文', min: 1, max: 720 },
  { key: 'dailyMaxLikesPerAccount', label: '单号每日顶贴上限', min: 1, max: 500 },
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
}) {
  const [tab, setTab] = useState<'group' | 'page'>('group');
  const [draft, setDraft] = useState<BumpModalDraft>(() => buildBumpDraft(p.link.recordsConfig));
  const tracker = useAutoSaveTracker(p.onAutoSavePatch);
  const { saving, hasSaved, error, markDirty, isDirty, resetDirty, savePatch } = tracker;

  const prevLinkIdRef = useRef(p.link.id);
  const numRefs = useRef<Record<string, ControlledNumberInputHandle | null>>({});
  const commentTimersRef = useRef<{
    group: ReturnType<typeof setTimeout> | null;
    page: ReturnType<typeof setTimeout> | null;
  }>({ group: null, page: null });
  const latestTextsRef = useRef({
    group: draft.commentsText,
    page: draft.pageCommentsText,
  });
  const savedTextsRef = useRef({
    group: parseComments(draft.commentsText).join('\n'),
    page: parseComments(draft.pageCommentsText).join('\n'),
  });

  useEffect(() => {
    const rc = p.link.recordsConfig;
    const incoming = buildBumpDraft(rc);
    if (prevLinkIdRef.current !== p.link.id) {
      prevLinkIdRef.current = p.link.id;
      resetDirty();
      latestTextsRef.current = { group: incoming.commentsText, page: incoming.pageCommentsText };
      savedTextsRef.current = {
        group: parseComments(incoming.commentsText).join('\n'),
        page: parseComments(incoming.pageCommentsText).join('\n'),
      };
      setDraft(incoming);
      return;
    }
    setDraft((prev) => {
      const nextGroupSettings = { ...prev.bumperSettings };
      for (const k of Object.keys(incoming.bumperSettings) as Array<
        keyof Required<BumperSettings>
      >) {
        if (!isDirty(`group:${String(k)}`)) {
          Object.assign(nextGroupSettings, { [k]: incoming.bumperSettings[k] });
        }
      }
      const nextPageSettings = { ...prev.pageBumperSettings };
      for (const k of Object.keys(incoming.pageBumperSettings) as Array<
        keyof Required<BumperSettings>
      >) {
        if (!isDirty(`page:${String(k)}`)) {
          Object.assign(nextPageSettings, { [k]: incoming.pageBumperSettings[k] });
        }
      }
      const nextGroupComments = isDirty('group:commentPool')
        ? prev.commentsText
        : incoming.commentsText;
      const nextPageComments = isDirty('page:pageCommentPool')
        ? prev.pageCommentsText
        : incoming.pageCommentsText;
      if (!isDirty('group:commentPool')) {
        latestTextsRef.current.group = nextGroupComments;
        savedTextsRef.current.group = parseComments(nextGroupComments).join('\n');
      }
      if (!isDirty('page:pageCommentPool')) {
        latestTextsRef.current.page = nextPageComments;
        savedTextsRef.current.page = parseComments(nextPageComments).join('\n');
      }
      return {
        enabled: isDirty('enabled') ? prev.enabled : incoming.enabled,
        groupBumpMode: isDirty('group:mode') ? prev.groupBumpMode : incoming.groupBumpMode,
        groupFallbackToDirect: isDirty('group:fallback')
          ? prev.groupFallbackToDirect
          : incoming.groupFallbackToDirect,
        bumperSettings: nextGroupSettings,
        commentsText: nextGroupComments,
        pageBumpMode: isDirty('page:mode') ? prev.pageBumpMode : incoming.pageBumpMode,
        pageFallbackToDirect: isDirty('page:fallback')
          ? prev.pageFallbackToDirect
          : incoming.pageFallbackToDirect,
        pageBumperSettings: nextPageSettings,
        useSeparatePageComments: isDirty('page:separateComments')
          ? prev.useSeparatePageComments
          : incoming.useSeparatePageComments,
        pageCommentsText: nextPageComments,
      };
    });
  }, [p.link, isDirty, resetDirty]);

  const flushCommentScope = useCallback(
    (scope: 'group' | 'page'): Promise<void> => {
      const timer = commentTimersRef.current[scope];
      if (timer) {
        clearTimeout(timer);
        commentTimersRef.current[scope] = null;
      }
      const rawText = latestTextsRef.current[scope];
      const lines = parseComments(rawText);
      const norm = lines.join('\n');
      const dirtyKey = scope === 'group' ? 'group:commentPool' : 'page:pageCommentPool';
      if (savedTextsRef.current[scope] === norm && !isDirty(dirtyKey)) return Promise.resolve();
      savedTextsRef.current[scope] = norm;
      const ver = markDirty(dirtyKey);
      const patch: PostRecordsSheetConfigPatch =
        scope === 'group' ? { commentPool: lines } : { pageCommentPool: lines };
      return savePatch([dirtyKey], patch, new Map([[dirtyKey, ver]]));
    },
    [isDirty, markDirty, savePatch],
  );

  const flushScopeControls = useCallback(
    (scope: 'group' | 'page' | 'both') => {
      const scopes: Array<'group' | 'page'> = scope === 'both' ? ['group', 'page'] : [scope];
      const promises: Array<Promise<unknown>> = [];
      for (const sc of scopes) {
        for (const f of BUMP_NUM_FIELDS) {
          const handle = numRefs.current[`${sc}:${f.key}`];
          if (handle) promises.push(handle.flush());
        }
        promises.push(flushCommentScope(sc));
      }
      return Promise.all(promises);
    },
    [flushCommentScope],
  );

  useEffect(
    () => () => {
      if (commentTimersRef.current.group) clearTimeout(commentTimersRef.current.group);
      if (commentTimersRef.current.page) clearTimeout(commentTimersRef.current.page);
    },
    [],
  );

  const handleClose = () => {
    void flushScopeControls('both').catch(() => {});
    p.onClose();
  };

  const handleTabChange = (nextTab: 'group' | 'page') => {
    if (nextTab === tab) return;
    void flushScopeControls(tab).catch(() => {});
    setTab(nextTab);
  };

  const isPage = tab === 'page';
  const settingsKey = isPage ? 'pageBumperSettings' : 'bumperSettings';
  const activeSettings = isPage ? draft.pageBumperSettings : draft.bumperSettings;
  const activeFallback = isPage ? draft.pageFallbackToDirect : draft.groupFallbackToDirect;
  const activeDefaults = isPage ? DEFAULT_PAGE_SETTINGS : DEFAULT_GROUP_SETTINGS;

  const commitImmediateSetting = <K extends keyof Required<BumperSettings>>(
    key: K,
    val: Required<BumperSettings>[K],
  ) => {
    const dirtyKey = `${tab}:${String(key)}`;
    const ver = markDirty(dirtyKey);
    setDraft((prev) => ({
      ...prev,
      [settingsKey]: { ...prev[settingsKey], [key]: val },
    }));
    void savePatch([dirtyKey], { [settingsKey]: { [key]: val } }, new Map([[dirtyKey, ver]]));
  };

  const handleCommentChange = (scope: 'group' | 'page', nextText: string) => {
    latestTextsRef.current[scope] = nextText;
    const dirtyKey = scope === 'group' ? 'group:commentPool' : 'page:pageCommentPool';
    markDirty(dirtyKey);
    setDraft((prev) =>
      scope === 'group'
        ? { ...prev, commentsText: nextText }
        : { ...prev, pageCommentsText: nextText },
    );
    const prevTimer = commentTimersRef.current[scope];
    if (prevTimer) clearTimeout(prevTimer);
    commentTimersRef.current[scope] = setTimeout(() => {
      commentTimersRef.current[scope] = null;
      void flushCommentScope(scope);
    }, 350);
  };

  return (
    <GsAutoSaveModal
      label="顶贴配置"
      saving={saving}
      hasSaved={hasSaved}
      error={error}
      widthClass="w-[min(560px,94vw)]"
      onClose={handleClose}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-slate-50 px-3 py-2">
        <UiSegmented<'group' | 'page'>
          ariaLabel="切换小组与专页顶贴参数"
          value={tab}
          options={[
            { value: 'group', label: '小组贴参数' },
            { value: 'page', label: '专页贴参数' },
          ]}
          onChange={handleTabChange}
        />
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

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <Fld label="顶贴方式">
          {isPage ? (
            <select
              className={`${UI_SELECT_SM} w-full`}
              aria-label="顶贴方式"
              value={draft.pageBumpMode}
              onChange={(e) => {
                const pageBumpMode = e.target.value as SheetPageBumpMode;
                const ver = markDirty('page:mode');
                setDraft((prev) => ({ ...prev, pageBumpMode }));
                void savePatch(['page:mode'], { pageBumpMode }, new Map([['page:mode', ver]]));
              }}
            >
              {PAGE_MODE_OPTIONS.map(([val, lbl]) => (
                <option key={val} value={val}>
                  {lbl}
                </option>
              ))}
            </select>
          ) : (
            <select
              className={`${UI_SELECT_SM} w-full`}
              aria-label="顶贴方式"
              value={draft.groupBumpMode}
              onChange={(e) => {
                const groupBumpMode = e.target.value as SheetGroupBumpMode;
                const ver = markDirty('group:mode');
                setDraft((prev) => ({ ...prev, groupBumpMode }));
                void savePatch(['group:mode'], { groupBumpMode }, new Map([['group:mode', ver]]));
              }}
            >
              {GROUP_MODE_OPTIONS.map(([val, lbl]) => (
                <option key={val} value={val}>
                  {lbl}
                </option>
              ))}
            </select>
          )}
        </Fld>
        <div className="flex items-end pb-1">
          <UiSwitch
            checked={activeFallback}
            label="流中未命中平滑兜底直达"
            ariaLabel="流中未命中平滑兜底直达"
            onCheckedChange={(next) => {
              const dirtyKey = `${tab}:fallback`;
              const ver = markDirty(dirtyKey);
              setDraft((prev) =>
                isPage
                  ? { ...prev, pageFallbackToDirect: next }
                  : { ...prev, groupFallbackToDirect: next },
              );
              void savePatch(
                [dirtyKey],
                isPage ? { pageFallbackToDirect: next } : { groupFallbackToDirect: next },
                new Map([[dirtyKey, ver]]),
              );
            }}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {BUMP_NUM_FIELDS.map((field) => {
          const dirtyKey = `${tab}:${field.key}`;
          const defVal = activeDefaults[field.key];
          return (
            <Fld
              key={dirtyKey}
              label={field.label}
              className={field.hint ? 'sm:col-span-2' : undefined}
            >
              <ControlledNumberInput
                ref={(el) => {
                  numRefs.current[dirtyKey] = el;
                }}
                ariaLabel={field.label}
                value={activeSettings[field.key]}
                min={field.min}
                max={field.max}
                defaultValue={defVal}
                debounceMs={350}
                onChange={(v) => {
                  markDirty(dirtyKey);
                  setDraft((prev) => ({
                    ...prev,
                    [settingsKey]: { ...prev[settingsKey], [field.key]: v },
                  }));
                }}
                onCommit={(v) => {
                  const ver = markDirty(dirtyKey);
                  setDraft((prev) => ({
                    ...prev,
                    [settingsKey]: { ...prev[settingsKey], [field.key]: v },
                  }));
                  return savePatch(
                    [dirtyKey],
                    { [settingsKey]: { [field.key]: v } },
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
          checked={activeSettings.consumeCommentOnUse}
          onCheckedChange={(v) => commitImmediateSetting('consumeCommentOnUse', v)}
          label="留言用完自动移除"
          ariaLabel="留言用完自动移除"
        />
        <UiSwitch
          checked={activeSettings.enableSound}
          onCheckedChange={(v) => commitImmediateSetting('enableSound', v)}
          label="开启声音"
          ariaLabel="开启声音"
        />
        <UiSwitch
          checked={activeSettings.useLongPressReaction}
          onCheckedChange={(v) => commitImmediateSetting('useLongPressReaction', v)}
          label="使用长按表情"
          ariaLabel="使用长按表情"
        />
      </div>

      {activeSettings.useLongPressReaction && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="表情类型选择">
          {REACTION_OPTIONS.map((opt) => {
            const checked = activeSettings.reactionTypes.includes(opt.id);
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
                    ? activeSettings.reactionTypes.length > 1
                      ? activeSettings.reactionTypes.filter((t) => t !== opt.id)
                      : activeSettings.reactionTypes
                    : [...activeSettings.reactionTypes, opt.id];
                  commitImmediateSetting('reactionTypes', nextReactions);
                }}
              >
                {opt.emoji} {opt.label}
              </button>
            );
          })}
        </div>
      )}

      {isPage ? (
        <div className="flex flex-col gap-2">
          <UiSwitch
            checked={draft.useSeparatePageComments}
            label="使用独立专页话术"
            ariaLabel="使用独立专页话术"
            onCheckedChange={(useSeparatePageComments) => {
              const ver = markDirty('page:separateComments');
              setDraft((prev) => ({ ...prev, useSeparatePageComments }));
              void savePatch(
                ['page:separateComments'],
                { useSeparatePageComments },
                new Map([['page:separateComments', ver]]),
              );
            }}
          />
          {!draft.useSeparatePageComments && (
            <p className="m-0 text-[11px] text-[var(--text-3)]">
              当前未开启独立专页话术，专页顶贴将复用「小组贴参数」中的评论词库。
            </p>
          )}
          <Fld label="专页评论词库（每行一条，留空则只点赞不评论）">
            <textarea
              rows={4}
              disabled={!draft.useSeparatePageComments}
              aria-label="专页评论词库"
              className={`${UI_TEXTAREA} min-h-[96px]`}
              placeholder="Amen!&#10;God bless you!&#10;Thank you for sharing!"
              value={draft.pageCommentsText}
              onChange={(e) => handleCommentChange('page', e.target.value)}
              onBlur={() => void flushCommentScope('page')}
            />
          </Fld>
        </div>
      ) : (
        <Fld label="小组评论词库（每行一条，留空则只点赞不评论）">
          <textarea
            rows={4}
            aria-label="小组评论词库"
            className={`${UI_TEXTAREA} min-h-[96px]`}
            placeholder="Amen!&#10;God bless you!&#10;Thank you for sharing!"
            value={draft.commentsText}
            onChange={(e) => handleCommentChange('group', e.target.value)}
            onBlur={() => void flushCommentScope('group')}
          />
        </Fld>
      )}
    </GsAutoSaveModal>
  );
}

interface FreqModalDraft {
  activePollMinutes: number;
  semiActiveAfterIdlePolls: number;
  semiActivePollMinutes: number;
  maxLikesPerPost: number;
  dailyMaxLikesPerAccount: number;
  maxPostAgeHours: number;
}

function buildFreqDraft(cfg: PostRecordsSheetConfig | undefined): FreqModalDraft {
  return {
    activePollMinutes: cfg?.activePollMinutes ?? 2,
    semiActiveAfterIdlePolls: cfg?.semiActiveAfterIdlePolls ?? 5,
    semiActivePollMinutes: cfg?.semiActivePollMinutes ?? 10,
    maxLikesPerPost: cfg?.bumperSettings.maxLikesPerPost ?? 50,
    dailyMaxLikesPerAccount: cfg?.bumperSettings.dailyMaxLikesPerAccount ?? 20,
    maxPostAgeHours: cfg?.bumperSettings.maxPostAgeHours ?? 24,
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
      maxLikesPerPost: isDirty('maxLikesPerPost') ? prev.maxLikesPerPost : incoming.maxLikesPerPost,
      dailyMaxLikesPerAccount: isDirty('dailyMaxLikesPerAccount')
        ? prev.dailyMaxLikesPerAccount
        : incoming.dailyMaxLikesPerAccount,
      maxPostAgeHours: isDirty('maxPostAgeHours') ? prev.maxPostAgeHours : incoming.maxPostAgeHours,
    }));
  }, [p.link, isDirty, resetDirty]);

  const inheritedConcurrency =
    p.globalMaxConcurrency ?? cfg?.bumperSettings.maxConcurrentProfiles ?? 8;

  const fields = [
    ['activePollMinutes', '积极监听间隔（分钟）', '积极监听间隔', 1, 30, 2, false],
    ['semiActiveAfterIdlePolls', '空闲几次后降频', '连续无更新次数后降频', 1, 30, 5, false],
    ['semiActivePollMinutes', '半积极监听间隔（分钟）', '半积极监听间隔', 2, 120, 10, false],
    ['maxPostAgeHours', '贴文顶贴时效（小时）', '贴文顶贴时效', 1, 720, 24, true],
    ['maxLikesPerPost', '单帖本机上限', '单帖本机上限', 1, 500, 50, true],
    ['dailyMaxLikesPerAccount', '每号每日上限', '每号每日上限', 1, 500, 20, true],
  ] as const;

  const handleClose = () => {
    void Promise.all(fields.map(([k]) => numRefs.current[k]?.flush() ?? Promise.resolve())).catch(
      () => {},
    );
    p.onClose();
  };

  return (
    <GsAutoSaveModal
      label="频率限制"
      saving={saving}
      hasSaved={hasSaved}
      error={error}
      onClose={handleClose}
    >
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {fields.map(([k, label, aria, min, max, def, isBumperField]) => (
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
                const patch: PostRecordsSheetConfigPatch = isBumperField
                  ? { bumperSettings: { [k]: v } }
                  : { [k]: v };
                return savePatch([k], patch, new Map([[k, ver]]));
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
            const label = `${bluestacksDisplayTitle(inst)}${role || inst.accountName ? ` · ${[role, inst.accountName].filter(Boolean).join(' ')}` : ''}${numId ? ` · ${numId}` : ''}`;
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
                label={`${profileDisplayName(pr)}${pr.account.name ? ` · ${pr.account.name}` : ''}`}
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
