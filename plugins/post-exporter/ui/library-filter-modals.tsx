import { useMemo, useState, type ReactElement } from 'react';
import type { PlatformId } from './types.js';
import type { LibraryPageRecord } from './library-api.js';
import {
  EMPTY_COMBINED_FILTER_STATE,
  platformDisplayName,
  type LibraryCombinedFilterState,
  type LibraryDatePreset,
  type LibraryFollowCoverage,
  type LibrarySavedFilterQuery,
  type LibrarySavedFilterRecord,
} from './library-filter-modal-helpers.js';
import { IconAlert, IconClose, IconSearch, IconSliders } from './library-icons.js';

export interface MoreFiltersModalProps {
  readonly scopeMode: 'all' | 'page' | 'bookmarks';
  readonly pages: readonly LibraryPageRecord[];
  readonly followedPageIds: ReadonlySet<string>;
  readonly followCoverage: LibraryFollowCoverage;
  readonly platformFilter: PlatformId | '';
  readonly combined: LibraryCombinedFilterState;
  readonly onApply: (next: {
    readonly platform: PlatformId | '';
    readonly combined: LibraryCombinedFilterState;
  }) => void;
  readonly onClose: () => void;
}

export function MoreFiltersModal({
  scopeMode,
  pages,
  followedPageIds,
  followCoverage,
  platformFilter,
  combined,
  onApply,
  onClose,
}: MoreFiltersModalProps): ReactElement {
  const [draftPlatform, setDraftPlatform] = useState<PlatformId | ''>(platformFilter);
  const [draftPageIds, setDraftPageIds] = useState<string[]>([...combined.pageIds]);
  const [draftFollowedOnly, setDraftFollowedOnly] = useState(combined.followedOnly);
  const [draftDatePreset, setDraftDatePreset] = useState<LibraryDatePreset>(combined.datePreset);
  const [draftDateFrom, setDraftDateFrom] = useState(combined.dateFromYmd);
  const [draftDateTo, setDraftDateTo] = useState(combined.dateToYmd);
  const [draftMinLikes, setDraftMinLikes] = useState(
    combined.minLikes !== null ? String(combined.minLikes) : '',
  );
  const [draftMinComments, setDraftMinComments] = useState(
    combined.minComments !== null ? String(combined.minComments) : '',
  );
  const [draftHasZh, setDraftHasZh] = useState(combined.hasZh);
  const [draftHasAudioZh, setDraftHasAudioZh] = useState(combined.hasAudioZh);
  const [draftHasOcrZh, setDraftHasOcrZh] = useState(combined.hasOcrZh);
  const [pageSearch, setPageSearch] = useState('');

  const filteredPages = useMemo(() => {
    const q = pageSearch.trim().toLowerCase();
    return pages.filter((p) => {
      if (draftPlatform && p.platform !== draftPlatform) return false;
      if (!q) return true;
      return `${p.pageName} ${p.pageNameZh} ${p.sheetRowNumber}`.toLowerCase().includes(q);
    });
  }, [pages, draftPlatform, pageSearch]);

  const parseNonNegInt = (raw: string): number | null => {
    const t = raw.trim();
    if (!t) return null;
    const n = Number.parseInt(t, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const handleTogglePage = (pageId: string) => {
    setDraftPageIds((prev) =>
      prev.includes(pageId) ? prev.filter((id) => id !== pageId) : [...prev, pageId],
    );
  };

  const handleClear = () => {
    setDraftPlatform('');
    setDraftPageIds([]);
    setDraftFollowedOnly(false);
    setDraftDatePreset('all');
    setDraftDateFrom('');
    setDraftDateTo('');
    setDraftMinLikes('');
    setDraftMinComments('');
    setDraftHasZh(false);
    setDraftHasAudioZh(false);
    setDraftHasOcrZh(false);
  };

  const handleApply = () => {
    const nextCombined: LibraryCombinedFilterState = {
      pageIds: scopeMode === 'page' ? [] : [...new Set(draftPageIds)].sort(),
      followedOnly: scopeMode === 'page' ? false : draftFollowedOnly,
      datePreset: draftDatePreset,
      dateFromYmd: draftDatePreset === 'custom' ? draftDateFrom.trim() : '',
      dateToYmd: draftDatePreset === 'custom' ? draftDateTo.trim() : '',
      minLikes: parseNonNegInt(draftMinLikes),
      minComments: parseNonNegInt(draftMinComments),
      hasZh: draftHasZh,
      hasAudioZh: draftHasAudioZh,
      hasOcrZh: draftHasOcrZh,
    };
    onApply({
      platform: scopeMode === 'page' ? '' : draftPlatform,
      combined: nextCombined,
    });
  };

  const dateInvalid =
    draftDatePreset === 'custom' &&
    draftDateFrom.trim().length > 0 &&
    draftDateTo.trim().length > 0 &&
    draftDateFrom.trim() > draftDateTo.trim();

  return (
    <div className="pl-modal-backdrop" onClick={onClose} data-testid="pl-more-filters-modal">
      <div className="pl-modal pl-modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="pl-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <IconSliders />
            <strong>更多组合筛选</strong>
            {scopeMode === 'page' ? (
              <span className="pl-tag-muted">单专页视图：来源专页已固定</span>
            ) : scopeMode === 'bookmarks' ? (
              <span className="pl-tag-muted">收藏视图：范围已固定为本地收藏</span>
            ) : null}
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-icon"
            aria-label="关闭筛选弹窗"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body pl-filter-modal-body">
          {scopeMode !== 'page' ? (
            <div className="pl-filter-section">
              <div className="pl-filter-row-2">
                <div>
                  <label className="pl-field-label" htmlFor="pl-flt-platform">
                    平台
                  </label>
                  <select
                    id="pl-flt-platform"
                    className="pl-select"
                    style={{ width: '100%' }}
                    data-testid="pl-modal-platform-select"
                    value={draftPlatform}
                    onChange={(e) => setDraftPlatform(e.target.value as PlatformId | '')}
                  >
                    <option value="">全部平台</option>
                    <option value="facebook">Facebook</option>
                    <option value="instagram">Instagram</option>
                    <option value="youtube">YouTube</option>
                    <option value="tiktok">TikTok</option>
                  </select>
                </div>

                <div>
                  <span className="pl-field-label">轻量关注范围</span>
                  <label className="pl-check-label" style={{ marginTop: 4 }}>
                    <input
                      type="checkbox"
                      data-testid="pl-modal-followed-only"
                      checked={draftFollowedOnly}
                      onChange={(e) => setDraftFollowedOnly(e.target.checked)}
                    />
                    <span>
                      仅看已关注专页（已关注 {followCoverage.followedTotal} 个，其中已索引{' '}
                      {followCoverage.followedIndexed} 个）
                    </span>
                  </label>
                </div>
              </div>

              <div style={{ marginTop: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span className="pl-field-label" style={{ margin: 0 }}>
                    来源专页（多选取并集，已选 {draftPageIds.length} 个）
                  </span>
                  {draftPageIds.length > 0 ? (
                    <button
                      type="button"
                      className="pl-btn pl-btn-ghost pl-btn-sm"
                      onClick={() => setDraftPageIds([])}
                    >
                      清空已选来源
                    </button>
                  ) : null}
                </div>
                <label className="pl-search-box" style={{ width: '100%', marginBottom: 6 }}>
                  <IconSearch />
                  <input
                    type="text"
                    placeholder="过滤专页名称..."
                    value={pageSearch}
                    onChange={(e) => setPageSearch(e.target.value)}
                  />
                </label>
                <div className="pl-page-picker-list" data-testid="pl-modal-page-picker">
                  {filteredPages.length === 0 ? (
                    <div className="pl-muted-note">无匹配专页</div>
                  ) : (
                    filteredPages.slice(0, 120).map((p) => {
                      const checked = draftPageIds.includes(p.id);
                      const isStarred = followedPageIds.has(p.id);
                      return (
                        <label key={p.id} className="pl-page-picker-item">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleTogglePage(p.id)}
                          />
                          <span className="pl-page-picker-name">
                            {isStarred ? '★ ' : ''}
                            {p.pageName || p.pageNameZh || `第 ${p.sheetRowNumber} 行`}
                          </span>
                          <span className="pl-tag-muted">{platformDisplayName(p.platform)}</span>
                          <span className="pl-tag-muted">
                            {p.subIndexedState === 'indexed'
                              ? `${p.cachedUniquePostCount} 条`
                              : '未索引'}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          ) : null}

          <div className="pl-filter-section">
            <span className="pl-field-label">发布时间（按工作台本地日历，区间含首尾）</span>
            <div className="pl-chip-group" style={{ marginTop: 4 }}>
              {(
                [
                  { id: 'all', label: '全部时间' },
                  { id: '7d', label: '近 7 天（含今天）' },
                  { id: '30d', label: '近 30 天' },
                  { id: 'custom', label: '自定义区间' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`pl-modal-date-${opt.id}`}
                  className={`pl-btn pl-btn-sm ${draftDatePreset === opt.id ? 'pl-btn-active-soft' : ''}`}
                  onClick={() => setDraftDatePreset(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {draftDatePreset === 'custom' ? (
              <div className="pl-filter-row-2" style={{ marginTop: 8 }}>
                <div>
                  <label className="pl-field-label" htmlFor="pl-flt-date-from">
                    开始日期（含当天）
                  </label>
                  <input
                    id="pl-flt-date-from"
                    type="date"
                    className="pl-input"
                    data-testid="pl-modal-date-from"
                    value={draftDateFrom}
                    onChange={(e) => setDraftDateFrom(e.target.value)}
                  />
                </div>
                <div>
                  <label className="pl-field-label" htmlFor="pl-flt-date-to">
                    结束日期（含当天）
                  </label>
                  <input
                    id="pl-flt-date-to"
                    type="date"
                    className="pl-input"
                    data-testid="pl-modal-date-to"
                    value={draftDateTo}
                    onChange={(e) => setDraftDateTo(e.target.value)}
                  />
                </div>
              </div>
            ) : null}
            {dateInvalid ? (
              <div className="pl-banner pl-banner-warn" style={{ marginTop: 6 }}>
                <span>
                  <IconAlert /> 开始日期不能晚于结束日期
                </span>
              </div>
            ) : null}
          </div>

          <div className="pl-filter-section">
            <div className="pl-filter-row-2">
              <div>
                <label className="pl-field-label" htmlFor="pl-flt-min-likes">
                  最低点赞（留空不限；填 0 仅含已知数，排除未知数）
                </label>
                <input
                  id="pl-flt-min-likes"
                  type="number"
                  min={0}
                  step={1}
                  className="pl-input"
                  data-testid="pl-modal-min-likes"
                  placeholder="例如 0 或 500"
                  value={draftMinLikes}
                  onChange={(e) => setDraftMinLikes(e.target.value)}
                />
              </div>
              <div>
                <label className="pl-field-label" htmlFor="pl-flt-min-comments">
                  最低留言（留空不限；填 0 排除未知数）
                </label>
                <input
                  id="pl-flt-min-comments"
                  type="number"
                  min={0}
                  step={1}
                  className="pl-input"
                  data-testid="pl-modal-min-comments"
                  placeholder="例如 0 或 20"
                  value={draftMinComments}
                  onChange={(e) => setDraftMinComments(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="pl-filter-section">
            <span className="pl-field-label">内容字段要求（多选取交集）</span>
            <div className="pl-chip-group" style={{ marginTop: 4 }}>
              <label className="pl-check-label">
                <input
                  type="checkbox"
                  data-testid="pl-modal-has-zh"
                  checked={draftHasZh}
                  onChange={(e) => setDraftHasZh(e.target.checked)}
                />
                <span>已有中文正文</span>
              </label>
              <label className="pl-check-label">
                <input
                  type="checkbox"
                  data-testid="pl-modal-has-audio-zh"
                  checked={draftHasAudioZh}
                  onChange={(e) => setDraftHasAudioZh(e.target.checked)}
                />
                <span>已有音频译文</span>
              </label>
              <label className="pl-check-label">
                <input
                  type="checkbox"
                  data-testid="pl-modal-has-ocr-zh"
                  checked={draftHasOcrZh}
                  onChange={(e) => setDraftHasOcrZh(e.target.checked)}
                />
                <span>已有画面文字译文</span>
              </label>
            </div>
          </div>
        </div>

        <div className="pl-modal-foot">
          <button
            type="button"
            className="pl-btn pl-btn-ghost"
            data-testid="pl-modal-filters-clear"
            onClick={handleClear}
          >
            清空全部条件
          </button>
          <div className="pl-grow" />
          <button
            type="button"
            className="pl-btn"
            data-testid="pl-modal-filters-cancel"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="pl-btn pl-btn-primary"
            data-testid="pl-modal-filters-apply"
            disabled={dateInvalid}
            onClick={handleApply}
          >
            应用筛选
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SavePresetModalProps {
  readonly currentQuery: LibrarySavedFilterQuery;
  readonly summaryChips: readonly string[];
  readonly isBatchView: boolean;
  readonly existingPresetNames: readonly string[];
  readonly onSave: (name: string, overwrite: boolean) => Promise<void>;
  readonly onClose: () => void;
}

export function SavePresetModal({
  summaryChips,
  isBatchView,
  existingPresetNames,
  onSave,
  onClose,
}: SavePresetModalProps): ReactElement {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needOverwriteConfirm, setNeedOverwriteConfirm] = useState(false);

  const trimmed = name.trim();
  const normalizedSet = useMemo(
    () => new Set(existingPresetNames.map((n) => n.trim().toLowerCase().replace(/\s+/g, ' '))),
    [existingPresetNames],
  );
  const nameExists =
    trimmed.length > 0 && normalizedSet.has(trimmed.toLowerCase().replace(/\s+/g, ' '));

  const submit = async (overwrite: boolean) => {
    if (isBatchView) {
      setError('批次专属视图（本次新增 / 本次回填）禁止保存为普通常用筛选，请返回普通视图后再保存');
      return;
    }
    if (!trimmed) {
      setError('请输入筛选名称');
      return;
    }
    if (nameExists && !overwrite) {
      setNeedOverwriteConfirm(true);
      setError(`已存在同名筛选「${trimmed}」，请改名或点击「确认覆盖」`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(trimmed, overwrite);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('同名')) {
        setNeedOverwriteConfirm(true);
      }
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pl-modal-backdrop" onClick={onClose} data-testid="pl-save-preset-modal">
      <div className="pl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="pl-modal-head">
          <strong>保存为常用筛选</strong>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-icon"
            aria-label="关闭保存弹窗"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>
        <div className="pl-modal-body">
          {isBatchView ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-preset-batch-blocked">
              <span>
                <IconAlert /> 当前处于「本次新增 / 本次回填」批次视图，禁止直接保存为普通常用筛选。
              </span>
            </div>
          ) : null}
          <div style={{ marginBottom: 10 }}>
            <label className="pl-field-label" htmlFor="pl-preset-name-input">
              筛选名称（仅保存动态查询条件与排序，不复制贴文数据）
            </label>
            <input
              id="pl-preset-name-input"
              type="text"
              className="pl-input"
              data-testid="pl-preset-name-input"
              placeholder="例如：近 7 天关注高赞音频"
              value={name}
              disabled={isBatchView || saving}
              onChange={(e) => {
                setName(e.target.value);
                setNeedOverwriteConfirm(false);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isBatchView) void submit(false);
              }}
            />
          </div>
          <div style={{ marginBottom: 10 }}>
            <span className="pl-field-label">当前保存的条件预览</span>
            <div className="pl-chip-group">
              {summaryChips.length > 0 ? (
                summaryChips.map((chip, idx) => (
                  <span key={`${chip}-${idx}`} className="pl-tag-muted">
                    {chip}
                  </span>
                ))
              ) : (
                <span className="pl-tag-muted">默认全部条件</span>
              )}
            </div>
          </div>
          {error ? (
            <div className="pl-banner pl-banner-warn" data-testid="pl-preset-save-error">
              <span>
                <IconAlert /> {error}
              </span>
            </div>
          ) : null}
        </div>
        <div className="pl-modal-foot">
          <button type="button" className="pl-btn" onClick={onClose}>
            取消
          </button>
          <div className="pl-grow" />
          {needOverwriteConfirm ? (
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-preset-confirm-overwrite"
              disabled={saving || isBatchView}
              onClick={() => void submit(true)}
            >
              {saving ? '覆盖中...' : '确认覆盖'}
            </button>
          ) : (
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-preset-save-submit"
              disabled={saving || isBatchView}
              onClick={() => void submit(false)}
            >
              {saving ? '保存中...' : '保存筛选'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface SavedFiltersModalProps {
  readonly presets: readonly LibrarySavedFilterRecord[];
  readonly pagesById: ReadonlyMap<string, LibraryPageRecord>;
  readonly isBatchView: boolean;
  readonly onApplyPreset: (preset: LibrarySavedFilterRecord) => void;
  readonly onRenamePreset: (id: string, nextName: string) => Promise<void>;
  readonly onOverwritePresetWithCurrent: (id: string) => Promise<void>;
  readonly onDeletePreset: (id: string) => Promise<void>;
  readonly onOpenSaveCurrent: () => void;
  readonly onClose: () => void;
}

export function SavedFiltersModal({
  presets,
  pagesById,
  isBatchView,
  onApplyPreset,
  onRenamePreset,
  onOverwritePresetWithCurrent,
  onDeletePreset,
  onOpenSaveCurrent,
  onClose,
}: SavedFiltersModalProps): ReactElement {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const summarizePreset = (p: LibrarySavedFilterRecord): string[] => {
    const q = p.query;
    const out: string[] = [];
    if (q.scope === 'page') {
      const pg = q.pageId ? pagesById.get(q.pageId) : undefined;
      out.push(`单页：${pg ? pg.pageName || pg.pageNameZh : q.pageId || '已失效'}`);
    } else if (q.scope === 'bookmarks') {
      out.push('本地收藏');
    } else {
      out.push('全部贴文');
    }
    if (q.platform) out.push(platformDisplayName(q.platform));
    if (q.followedOnly) out.push('只看关注');
    if (q.pageIds.length > 0) out.push(`指定来源 ${q.pageIds.length} 个`);
    if (q.datePreset === '7d') out.push('近 7 天');
    else if (q.datePreset === '30d') out.push('近 30 天');
    else if (q.datePreset === 'custom') {
      out.push(`日期 ${q.dateFromYmd || '不限'} ~ ${q.dateToYmd || '不限'}`);
    }
    if (q.minLikes !== null) out.push(`赞 ≥ ${q.minLikes}`);
    if (q.minComments !== null) out.push(`评 ≥ ${q.minComments}`);
    if (q.hasZh) out.push('有中文');
    if (q.hasAudioZh) out.push('有音频译文');
    if (q.hasOcrZh) out.push('有画面文字');
    if (q.filter !== 'all' && !(q.scope === 'bookmarks' && q.filter === 'bookmarked')) {
      out.push(`快捷:${q.filter}`);
    }
    if (q.search) {
      out.push(`搜「${q.search}」${q.searchField !== 'all' ? `(${q.searchField})` : ''}`);
    }
    return out;
  };

  return (
    <div className="pl-modal-backdrop" onClick={onClose} data-testid="pl-saved-filters-modal">
      <div className="pl-modal pl-modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="pl-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>常用筛选 ({presets.length})</strong>
            <span className="pl-tag-muted">仅存本机 · 动态重算</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="pl-btn pl-btn-sm pl-btn-primary"
              data-testid="pl-saved-modal-open-save"
              disabled={isBatchView}
              title={isBatchView ? '批次视图禁止保存为常用筛选' : '保存当前查询与排序'}
              onClick={() => {
                onClose();
                onOpenSaveCurrent();
              }}
            >
              保存当前筛选
            </button>
            <button
              type="button"
              className="pl-btn pl-btn-ghost pl-btn-icon"
              aria-label="关闭常用筛选"
              onClick={onClose}
            >
              <IconClose />
            </button>
          </div>
        </div>

        <div className="pl-modal-body" style={{ maxHeight: '62vh', overflowY: 'auto' }}>
          {errorMsg ? (
            <div className="pl-banner pl-banner-warn" style={{ marginBottom: 10 }}>
              <span>
                <IconAlert /> {errorMsg}
              </span>
            </div>
          ) : null}

          {presets.length === 0 ? (
            <div className="pl-empty" style={{ padding: '32px 16px' }}>
              <h2>还没有常用筛选</h2>
              <p>组合好平台、关注、日期、赞评或关键词后，点击「保存筛选」即可一键复用。</p>
            </div>
          ) : (
            <div className="pl-preset-list">
              {presets.map((p) => {
                const isInvalid = p.unsupportedSchema || p.invalidPageIds.length > 0;
                const chips = summarizePreset(p);
                return (
                  <div
                    key={p.id}
                    className={`pl-preset-item ${isInvalid ? 'is-invalid' : ''}`}
                    data-testid={`pl-preset-item-${p.id}`}
                  >
                    <div className="pl-preset-item-main">
                      {renamingId === p.id ? (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            type="text"
                            className="pl-input"
                            data-testid="pl-preset-rename-input"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                setBusyId(p.id);
                                setErrorMsg(null);
                                void onRenamePreset(p.id, renameDraft)
                                  .then(() => setRenamingId(null))
                                  .catch((err) =>
                                    setErrorMsg(err instanceof Error ? err.message : String(err)),
                                  )
                                  .finally(() => setBusyId(null));
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="pl-btn pl-btn-sm pl-btn-primary"
                            data-testid="pl-preset-rename-save"
                            disabled={busyId === p.id}
                            onClick={() => {
                              setBusyId(p.id);
                              setErrorMsg(null);
                              void onRenamePreset(p.id, renameDraft)
                                .then(() => setRenamingId(null))
                                .catch((err) =>
                                  setErrorMsg(err instanceof Error ? err.message : String(err)),
                                )
                                .finally(() => setBusyId(null));
                            }}
                          >
                            确定
                          </button>
                          <button
                            type="button"
                            className="pl-btn pl-btn-sm"
                            onClick={() => setRenamingId(null)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="pl-preset-title">{p.name}</div>
                      )}
                      <div className="pl-chip-group" style={{ marginTop: 4 }}>
                        {chips.map((c, idx) => (
                          <span key={`${p.id}-${idx}`} className="pl-tag-muted">
                            {c}
                          </span>
                        ))}
                      </div>
                      {p.unsupportedSchema ? (
                        <div className="pl-preset-warn" data-testid="pl-preset-invalid-warn">
                          <IconAlert /> 筛选格式版本不受支持（v{p.schemaVersion}
                          ），请删除或重新保存，不会悄悄放宽为全部。
                        </div>
                      ) : p.invalidPageIds.length > 0 ? (
                        <div className="pl-preset-warn" data-testid="pl-preset-invalid-warn">
                          <IconAlert /> 包含已失效或已移除的来源专页（{p.invalidPageIds.length}{' '}
                          个），请修正来源或用当前条件覆盖，不会悄悄放宽为全部。
                        </div>
                      ) : null}
                    </div>

                    <div className="pl-preset-actions">
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm pl-btn-primary"
                        data-testid={`pl-preset-apply-${p.id}`}
                        disabled={isInvalid || busyId === p.id}
                        title={isInvalid ? '来源或格式失效，请先修正再应用' : '应用此常用筛选'}
                        onClick={() => {
                          onApplyPreset(p);
                          onClose();
                        }}
                      >
                        应用
                      </button>
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm"
                        data-testid={`pl-preset-rename-${p.id}`}
                        disabled={busyId === p.id}
                        onClick={() => {
                          setRenamingId(p.id);
                          setRenameDraft(p.name);
                          setErrorMsg(null);
                        }}
                      >
                        改名
                      </button>
                      {!isBatchView ? (
                        <button
                          type="button"
                          className="pl-btn pl-btn-sm"
                          data-testid={`pl-preset-overwrite-${p.id}`}
                          disabled={busyId === p.id}
                          title="使用当前视图条件覆盖该预设"
                          onClick={() => {
                            setBusyId(p.id);
                            setErrorMsg(null);
                            void onOverwritePresetWithCurrent(p.id)
                              .catch((err) =>
                                setErrorMsg(err instanceof Error ? err.message : String(err)),
                              )
                              .finally(() => setBusyId(null));
                          }}
                        >
                          覆盖
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="pl-btn pl-btn-sm pl-btn-ghost"
                        data-testid={`pl-preset-delete-${p.id}`}
                        disabled={busyId === p.id}
                        onClick={() => {
                          setBusyId(p.id);
                          setErrorMsg(null);
                          void onDeletePreset(p.id)
                            .catch((err) =>
                              setErrorMsg(err instanceof Error ? err.message : String(err)),
                            )
                            .finally(() => setBusyId(null));
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export { EMPTY_COMBINED_FILTER_STATE };
