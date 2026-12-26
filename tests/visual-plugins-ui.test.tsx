// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App as ColabFramesApp } from '../plugins/colab-video-frames/ui/app.js';
import { App as FrameClassifierApp } from '../plugins/ai-studio-frame-classifier/ui/app.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('visual plugins UI compliance (no prohibited panels/buttons)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const mockClient = {
      get: vi.fn(async (pluginId: string, subPath: string) => {
        if (subPath.includes('/services')) {
          return { services: [] };
        }
        if (pluginId === 'colab-video-frames') {
          return {
            pluginId,
            version: '1.0.0',
            config: {
              spreadsheetUrl: '',
              postIdCol: 'A',
              videoUrlCol: 'B',
              publishedAtCol: 'C',
              likesCol: 'E',
              postTypeCol: '',
              frameTargetCol: '',
              startRow: 4,
              endRow: 0,
              dateFrom: '',
              dateTo: '',
              minLikes: null,
              maxLikes: null,
              minFrames: 1,
              maxFrames: 12,
              skipExisting: true,
              maxDurationSec: 1800,
              maxRetries: 2,
              writeBatchSize: 10,
              concurrency: 2,
              tileSide: 384,
              jpegQuality: 82,
            },
            run: {
              status: 'idle',
              runId: '',
              sheetTitle: '',
              timeZone: '',
              targetColumnLetter: '',
              totalMatched: 0,
              completedCount: 0,
              skippedCount: 0,
              failedCount: 0,
              currentRow: 0,
              currentStage: '待机',
              waitingReason: '',
              summary: '',
              lastError: null,
              startedAtMs: 0,
              updatedAtMs: 0,
              finishedAtMs: null,
              exceptions: [],
              metrics: {
                colabCalls: 0,
                gyazoUploads: 0,
                gyazoReused: 0,
                sheetsReads: 0,
                sheetsWrites: 0,
              },
            },
            sheetsStatus: {
              authorized: true,
              authorizedEmail: 'test@example.com',
              lastError: null,
            },
            imageHostStatus: { preferredHost: 'auto', hasGyazoToken: true, gyazoTokenCount: 1 },
            readyColabCount: 0,
          };
        }
        return {
          pluginId,
          version: '1.0.0',
          config: {
            postSheetUrl: '',
            postIdCol: 'A',
            publishedAtCol: 'C',
            likesCol: 'E',
            thumbnailCol: 'D',
            framesCol: '',
            resultTargetCol: '',
            videoLinkCol: 'B',
            postTypeCol: '',
            startRow: 4,
            endRow: 0,
            dateFrom: '',
            dateTo: '',
            minLikes: null,
            maxLikes: null,
            catalogSheetUrl: '',
            catalogRange: 'B3:B80',
            catalogRuleRange: '',
            studioModelId: 'gemini-3.8-flash',
            skipExisting: true,
            aiBatchSize: 8,
            batchVideoFramesOnly: true,
            thinkingLevel: 'Low',
            delaySeconds: 1,
            maxRetries: 2,
            responseTimeoutSeconds: 120,
            writeBatchSize: 10,
            concurrency: 2,
            allowOverwriteExternalCatalogValues: false,
          },
          run: {
            status: 'idle',
            runId: '',
            sheetTitle: '',
            timeZone: '',
            targetColumnLetter: '',
            catalogSheetTitle: '',
            catalogRange: '',
            catalogCount: 0,
            modelId: '',
            totalMatched: 0,
            completedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            currentRow: 0,
            currentStage: '待机',
            waitingReason: '',
            summary: '',
            lastError: null,
            startedAtMs: 0,
            updatedAtMs: 0,
            finishedAtMs: null,
            exceptions: [],
            metrics: {
              aiCalls: 0,
              imageDownloads: 0,
              videoDownloads: 0,
              gyazoUploads: 0,
              sheetsReads: 0,
              sheetsWrites: 0,
            },
          },
          models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false }],
          sheetsStatus: { authorized: true, authorizedEmail: 'test@example.com', lastError: null },
          readyAiStudioCount: 0,
        };
      }),
      post: vi.fn(async () => ({ ok: true })),
      toast: vi.fn(),
      subscribeEvents: vi.fn(() => () => {}),
    };
    (window as unknown as { WorkbenchPluginClient?: typeof mockClient }).WorkbenchPluginClient =
      mockClient;
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container.remove();
    delete (window as unknown as { WorkbenchPluginClient?: unknown }).WorkbenchPluginClient;
  });

  const FORBIDDEN_UI_TERMS = [
    '任务执行队列',
    '历史任务',
    '元素排行榜',
    '爆贴分析报表',
    '素材管理',
    '图片画廊',
    '取帧并分类',
  ];

  it('renders colab-video-frames UI cleanly without prohibited elements', async () => {
    await act(async () => {
      root?.render(<ColabFramesApp />);
    });
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('Colab 计算节点');
    expect(text).toContain('最低画面帧数量');
    expect(text).toContain('最大抽帧数量');
    expect(text).toContain('开始抽帧');
    expect(text).toContain('预检');
    for (const term of FORBIDDEN_UI_TERMS) {
      expect(text).not.toContain(term);
    }

    const shell = container.querySelector('[data-testid="cvf-root"]');
    const topDock = container.querySelector('[data-testid="cvf-top-dock"]');
    const scroll = container.querySelector('[data-testid="cvf-scroll"]');
    const footer = container.querySelector('[data-testid="cvf-footer"]');
    const matrix = container.querySelector('[data-testid="wb-service-matrix"]');
    expect(shell).not.toBeNull();
    expect(topDock).not.toBeNull();
    expect(scroll).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(matrix).not.toBeNull();
    expect(topDock?.contains(matrix)).toBe(true);
    expect(scroll?.contains(matrix)).toBe(false);
    expect(footer?.parentElement).toBe(shell);
    expect(scroll?.contains(footer)).toBe(false);
    expect(matrix?.querySelector('style')?.textContent ?? '').toContain('flex:0 0 auto');
  });

  it('renders ai-studio-frame-classifier UI cleanly without prohibited elements', async () => {
    await act(async () => {
      root?.render(<FrameClassifierApp />);
    });
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('AI Studio 视觉节点');
    expect(text).toContain('分类项目目录');
    expect(text).toContain('补充规则格(可选)');
    expect(text).toContain('预读目录');
    expect(text).toContain('开始分类');
    for (const term of FORBIDDEN_UI_TERMS) {
      expect(text).not.toContain(term);
    }

    const shell = container.querySelector('[data-testid="afc-root"]');
    const topDock = container.querySelector('[data-testid="afc-top-dock"]');
    const scroll = container.querySelector('[data-testid="afc-scroll"]');
    const footer = container.querySelector('[data-testid="afc-footer"]');
    const matrix = container.querySelector('[data-testid="wb-service-matrix"]');
    expect(shell).not.toBeNull();
    expect(topDock).not.toBeNull();
    expect(scroll).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(matrix).not.toBeNull();
    expect(topDock?.contains(matrix)).toBe(true);
    expect(scroll?.contains(matrix)).toBe(false);
    expect(footer?.parentElement).toBe(shell);
    expect(scroll?.contains(footer)).toBe(false);
    const thinkingSelect = topDock?.querySelector<HTMLSelectElement>(
      'select[aria-label="思考等级"]',
    );
    expect(thinkingSelect).not.toBeNull();
    expect(thinkingSelect?.value).toBe('Low');
    expect(matrix?.querySelector('style')?.textContent ?? '').toContain('flex:0 0 auto');
  });
});
