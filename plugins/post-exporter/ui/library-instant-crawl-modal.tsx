import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import { platformDisplayName } from './library-api.js';
import { IconCheckCircle, IconClose, IconRefresh } from './library-icons.js';
import { runWithServicePreflight, type PreflightModalLaunchContext } from './service-preflight.js';
import {
  PLUGIN_ID,
  getClient,
  inferPlatformAndModeFromUrls,
  type AudioTranslationEngine,
  type CrawlLimitMode,
  type ExportJobRecord,
  type ExportMode,
  type PlatformId,
  type TextTranslationEngine,
} from './types.js';
import { useAiStudioModels } from './use-ai-studio-models.js';

export interface LibraryInstantCrawlModalProps {
  readonly open: boolean;
  readonly preflightOpen?: boolean;
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly onOpenPreflight?: (context: PreflightModalLaunchContext) => void;
  readonly onClose: () => void;
  readonly onOpenInstantView: (jobId?: string) => void;
  readonly onNotify: (msg: string) => void;
  readonly onJobsSubmitted?: (jobs: readonly ExportJobRecord[]) => void;
}

interface PlatformUrlGroup {
  readonly platform: PlatformId;
  readonly mode: ExportMode;
  readonly urls: readonly string[];
}

function groupUrlsByPlatform(rawText: string): readonly PlatformUrlGroup[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u));
  if (lines.length === 0) return [];
  const byPlat = new Map<PlatformId, string[]>();
  for (const url of lines) {
    const inferred = inferPlatformAndModeFromUrls(url);
    const plat: PlatformId = inferred.platform ?? 'facebook';
    const arr = byPlat.get(plat) ?? [];
    arr.push(url);
    byPlat.set(plat, arr);
  }
  const out: PlatformUrlGroup[] = [];
  for (const [platform, urls] of byPlat.entries()) {
    const mode: ExportMode =
      urls.length > 1 ? 'batch' : (inferPlatformAndModeFromUrls(urls[0] ?? '').mode ?? 'single');
    out.push({ platform, mode, urls });
  }
  return out;
}

export function LibraryInstantCrawlModal({
  open,
  preflightOpen = false,
  serviceSnapshot,
  onOpenPreflight,
  onClose,
  onOpenInstantView,
  onNotify,
  onJobsSubmitted,
}: LibraryInstantCrawlModalProps): ReactElement | null {
  const [urlsText, setUrlsText] = useState('');
  const [limitChoice, setLimitChoice] = useState<'7d' | '20' | 'single'>('7d');
  const [textEngine, setTextEngine] = useState<TextTranslationEngine>('ai-studio');
  const [ocrEnabled, setOcrEnabled] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [audioEngine, setAudioEngine] = useState<AudioTranslationEngine>('notebooklm');
  const [modelId, setModelId] = useState('');
  const [syncSheet, setSyncSheet] = useState(false);
  const [sheetUrl, setSheetUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedJobs, setSubmittedJobs] = useState<readonly ExportJobRecord[]>([]);
  const mountedRef = useRef(true);
  const { models, defaultModelId, discovering, discoverModels } = useAiStudioModels();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (preflightOpen) return;
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, preflightOpen, onClose]);

  const groups = useMemo(() => groupUrlsByPlatform(urlsText), [urlsText]);

  // Poll submitted jobs briefly until settled so user sees live captured count + CTA
  useEffect(() => {
    if (!open || submittedJobs.length === 0) return;
    const hasActive = submittedJobs.some((j) => j.status === 'running' || j.status === 'queued');
    if (!hasActive) return;
    const client = getClient();
    if (!client) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void Promise.all(
        submittedJobs.map(async (j) => {
          try {
            const res = (await client.get(
              PLUGIN_ID,
              `/jobs?jobId=${encodeURIComponent(j.id)}`,
            )) as {
              readonly job?: ExportJobRecord;
            };
            return res?.job ?? j;
          } catch {
            return j;
          }
        }),
      ).then((fresh) => {
        if (!cancelled && mountedRef.current) {
          setSubmittedJobs(fresh);
        }
      });
    }, 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, submittedJobs]);

  if (!open) return null;

  const totalExtracted = submittedJobs.reduce((sum, j) => sum + (j.extractedPosts ?? 0), 0);
  const allFinished =
    submittedJobs.length > 0 &&
    submittedJobs.every((j) => j.status !== 'running' && j.status !== 'queued');

  const submitAllPlatformJobs = async () => {
    const client = getClient();
    if (!client) {
      setError('客户端桥未就绪');
      return;
    }
    if (groups.length === 0) {
      setError('请粘贴至少一条有效 http(s) 链接');
      return;
    }
    setSubmitting(true);
    setError(null);
    const limitMode: CrawlLimitMode = limitChoice === '7d' ? 'recent_days' : 'max_count';
    const maxCount = limitChoice === 'single' ? 1 : limitChoice === '20' ? 20 : 50;
    const recentDays = 7;
    const chosenModel = modelId.trim() || defaultModelId || 'gemini-3.8-flash';
    try {
      const created: ExportJobRecord[] = [];
      for (const grp of groups) {
        const res = (await client.post(PLUGIN_ID, '/jobs', {
          platform: grp.platform,
          mode: limitChoice === 'single' && grp.urls.length === 1 ? 'single' : grp.mode,
          urls: [...grp.urls],
          limitMode,
          ...(limitMode === 'recent_days' ? { recentDays } : { maxCount }),
          onlyReels: false,
          minLikes: 0,
          duplicatePolicy: 'update_metrics',
          profileIds: [],
          enrich: {
            autoEnrich: true,
            rehostImages: true,
            translateText: true,
            ocrImages: ocrEnabled,
            translateOcr: ocrEnabled,
            transcribeAudio: audioEnabled,
            targetLang: 'zh-CN',
            requireColabForAudio: true,
            maxAudioDurationSec: 900,
            textTranslationEngine: textEngine,
            audioTranslationEngine: audioEngine,
            disallowGoogleFallback: textEngine === 'ai-studio',
            disallowGoogleFallbackForAudio: audioEngine === 'ai-studio',
            aiStudioModelId: chosenModel,
            aiStudioThinkingLevel: 'Low',
            skipVideoCoverOcrWhenAudioEnabled: true,
          },
          sheets: syncSheet && sheetUrl.trim() ? { spreadsheetUrlOrId: sheetUrl.trim() } : null,
        })) as { readonly job?: ExportJobRecord };
        if (res?.job) {
          created.push(res.job);
        }
      }
      if (!mountedRef.current) return;
      setSubmittedJobs(created);
      onJobsSubmitted?.(created);
      onNotify(`已提交 ${created.length} 批即时采集任务，结果将自动汇总到「即时采集」视图`);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleLaunch = async () => {
    if (groups.length === 0) {
      setError('请粘贴至少一条有效 http(s) 贴文或专页链接');
      return;
    }
    if (syncSheet && !sheetUrl.trim()) {
      setError('已勾选写入 Google 表格，请粘贴目标表格链接');
      return;
    }
    const platforms = groups.map((g) => g.platform);
    if (!onOpenPreflight) {
      await submitAllPlatformJobs();
      return;
    }
    await runWithServicePreflight({
      entryKind: 'library-instant-crawl',
      title: '即时采链接 · 启动前服务体检',
      platforms,
      ocrEnabled,
      translateEnabled: true,
      textTranslationEngine: textEngine,
      audioEnabled,
      audioTranslationEngine: audioEngine,
      ...(serviceSnapshot !== undefined ? { serviceSnapshot } : {}),
      onOpenPreflight,
      onProceed: () => submitAllPlatformJobs(),
    });
  };

  return (
    <div
      className="pl-backdrop"
      data-testid="pl-instant-crawl-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="pl-modal pl-instant-modal"
        role="dialog"
        aria-modal="true"
        aria-label="即时采链接"
      >
        <div className="pl-modal-head">
          <div>
            <h2 className="pl-modal-title">
              <span>即时采链接</span>
              <span className="pl-pill-sandbox">新版直达 · 免切工作台</span>
            </h2>
            <div className="pl-modal-sub">
              粘贴单条或多条任意平台链接，自动识别平台并复用采集接口（混合平台自动分批）。
            </div>
          </div>
          <button
            type="button"
            className="pl-btn pl-btn-ghost pl-btn-icon"
            data-testid="pl-instant-close-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="pl-modal-body">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 12,
              }}
            >
              <label
                htmlFor="pl-instant-urls-input"
                style={{ fontWeight: 600, color: 'var(--pl-text-2)' }}
              >
                贴文或专页链接（每行一条）
              </label>
              <span style={{ color: 'var(--pl-green)', fontWeight: 500 }}>
                {groups.length > 0
                  ? `已识别：${groups.map((g) => `${platformDisplayName(g.platform)} (${g.urls.length})`).join(' · ')}`
                  : '支持 Facebook / Instagram / YouTube / TikTok'}
              </span>
            </div>
            <textarea
              id="pl-instant-urls-input"
              className="pl-input"
              rows={4}
              style={{
                padding: '10px 12px',
                fontFamily: 'var(--font-mono, monospace)',
                resize: 'vertical',
              }}
              data-testid="pl-instant-urls-input"
              placeholder={
                'https://www.facebook.com/page/posts/123456\nhttps://www.instagram.com/p/C7xK9mP2qL/'
              }
              value={urlsText}
              onChange={(e) => setUrlsText(e.target.value)}
            />
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
              gap: 10,
              fontSize: 12,
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-text-2)', fontWeight: 600 }}>采集上限</span>
              <select
                className="pl-select"
                data-testid="pl-instant-limit-select"
                value={limitChoice}
                onChange={(e) => setLimitChoice(e.target.value as '7d' | '20' | 'single')}
              >
                <option value="7d">近 7 天</option>
                <option value="20">上限 20 条</option>
                <option value="single">仅单贴链接</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-text-2)', fontWeight: 600 }}>正文翻译</span>
              <select
                className="pl-select"
                data-testid="pl-instant-text-engine"
                value={textEngine}
                onChange={(e) => setTextEngine(e.target.value as TextTranslationEngine)}
              >
                <option value="ai-studio">AI Studio（默认）</option>
                <option value="google">Google 翻译</option>
              </select>
            </label>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ color: 'var(--pl-text-2)', fontWeight: 600 }}>AI 模型</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <select
                  className="pl-select"
                  style={{ flex: 1, minWidth: 220 }}
                  data-testid="pl-instant-ai-model"
                  value={modelId}
                  onChange={(e) => setModelId(e.target.value)}
                >
                  <option value="">默认 ({defaultModelId})</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="pl-btn pl-btn-sm"
                  disabled={discovering}
                  title="刷新 AI Studio 可用模型"
                  onClick={() => void discoverModels()}
                >
                  <IconRefresh spinning={discovering} />
                </button>
              </div>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              flexWrap: 'wrap',
              fontSize: 12.5,
            }}
          >
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                data-testid="pl-instant-ocr-toggle"
                checked={ocrEnabled}
                onChange={(e) => setOcrEnabled(e.target.checked)}
              />
              <span>开启 Lens 图片 OCR</span>
            </label>
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                data-testid="pl-instant-audio-toggle"
                checked={audioEnabled}
                onChange={(e) => setAudioEnabled(e.target.checked)}
              />
              <span>开启视频音频转录与翻译</span>
            </label>
            {audioEnabled ? (
              <select
                className="pl-select"
                data-testid="pl-instant-audio-engine"
                value={audioEngine}
                onChange={(e) => setAudioEngine(e.target.value as AudioTranslationEngine)}
              >
                <option value="notebooklm">音频：NotebookLM</option>
                <option value="ai-studio">音频：AI Studio</option>
                <option value="google">音频：Google 翻译</option>
              </select>
            ) : null}
          </div>

          <div className="pl-dest-card" data-testid="pl-instant-dest-card">
            <div style={{ fontSize: 12, fontWeight: 600 }}>采集去向（采完去哪？）</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <input type="checkbox" checked disabled />
              <span>
                保存到本机<strong>「即时采集」</strong>
                库（采完自动打开查看，支持一键收进自建库或存进收藏画板）
              </span>
            </label>
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12.5,
                color: 'var(--pl-text-2)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                data-testid="pl-instant-sync-sheet-toggle"
                checked={syncSheet}
                onChange={(e) => setSyncSheet(e.target.checked)}
              />
              <span>同时追加写入指定 Google 表格链接（可选）</span>
            </label>
            {syncSheet ? (
              <input
                type="text"
                className="pl-input"
                data-testid="pl-instant-sheet-url-input"
                placeholder="https://docs.google.com/spreadsheets/d/...#gid=..."
                value={sheetUrl}
                onChange={(e) => setSheetUrl(e.target.value)}
              />
            ) : null}
          </div>

          {submittedJobs.length > 0 ? (
            <div className="pl-precheck-card" data-testid="pl-instant-submitted-summary">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span className="pl-state-ok" style={{ fontWeight: 600 }}>
                  <IconCheckCircle />{' '}
                  {allFinished
                    ? `采集完成 · 共捕获 ${totalExtracted} 条贴文`
                    : `已启动 ${submittedJobs.length} 批采集（当前已捕获 ${totalExtracted} 条）…`}
                </span>
                <button
                  type="button"
                  className="pl-btn pl-btn-primary pl-btn-sm"
                  data-testid="pl-instant-view-results-btn"
                  onClick={() => {
                    onClose();
                    onOpenInstantView(submittedJobs[0]?.id);
                  }}
                >
                  查看本次采集 {totalExtracted} 条 →
                </button>
              </div>
            </div>
          ) : null}

          {error ? <div className="pl-banner pl-banner-err">{error}</div> : null}
        </div>

        <div className="pl-modal-foot">
          <span style={{ fontSize: 12, color: 'var(--pl-muted)' }}>
            启动前自动执行 F2 服务体检，采完将直达左侧「即时采集」视图
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="pl-btn" disabled={submitting} onClick={onClose}>
              关闭
            </button>
            <button
              type="button"
              className="pl-btn pl-btn-primary"
              data-testid="pl-instant-launch-btn"
              disabled={submitting || groups.length === 0}
              onClick={() => void handleLaunch()}
            >
              {submitting ? '正在提交…' : '立即体检并采集'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
