import { useCallback, useEffect, useRef, useState } from 'react';
import { discoverAiStudioModelsApi, fetchAiStudioModelsApi } from './exporter-api.js';
import { getClient, type AiStudioModelOption } from './types.js';

export const DEFAULT_AI_STUDIO_MODELS: readonly AiStudioModelOption[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
];

export const DEFAULT_AI_STUDIO_MODEL_ID = 'gemini-3.8-flash';

function normalizeModelList(raw?: readonly AiStudioModelOption[]): AiStudioModelOption[] {
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_AI_STUDIO_MODELS];
  const seen = new Set<string>();
  const out: AiStudioModelOption[] = [];
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : id;
    out.push({ id, label, ...(item?.paid !== undefined ? { paid: Boolean(item.paid) } : {}) });
  }
  return out.length > 0 ? out : [...DEFAULT_AI_STUDIO_MODELS];
}

export interface UseAiStudioModelsResult {
  readonly models: readonly AiStudioModelOption[];
  readonly defaultModelId: string;
  readonly loading: boolean;
  readonly discovering: boolean;
  readonly error: string | null;
  readonly refreshModels: () => Promise<void>;
  readonly discoverModels: (profileId?: string) => Promise<{
    readonly ok: boolean;
    readonly currentModelId?: string;
    readonly models: readonly AiStudioModelOption[];
    readonly error?: string;
  }>;
}

export function useAiStudioModels(): UseAiStudioModelsResult {
  const [models, setModels] = useState<readonly AiStudioModelOption[]>(DEFAULT_AI_STUDIO_MODELS);
  const [defaultModelId, setDefaultModelId] = useState<string>(DEFAULT_AI_STUDIO_MODEL_ID);
  const [loading, setLoading] = useState<boolean>(false);
  const [discovering, setDiscovering] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  const reqSeqRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshModels = useCallback(async (): Promise<void> => {
    const client = getClient();
    if (!client) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const resp = await fetchAiStudioModelsApi();
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const normalized = normalizeModelList(resp.models);
      setModels(normalized);
      if (typeof resp.defaultModelId === 'string' && resp.defaultModelId.trim()) {
        setDefaultModelId(resp.defaultModelId.trim());
      }
      setError(null);
    } catch {
      // Keep fallback model list silently when server route or AI Studio plugin is unavailable
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshModels();
    const client = getClient();
    if (!client || typeof client.subscribeEvents !== 'function') return;
    const unsub = client.subscribeEvents(
      () => {
        void refreshModels();
      },
      { topics: ['plugins'], debounceMs: 300 },
    );
    return () => {
      unsub();
    };
  }, [refreshModels]);

  const discoverModels = useCallback(
    async (
      profileId?: string,
    ): Promise<{
      readonly ok: boolean;
      readonly currentModelId?: string;
      readonly models: readonly AiStudioModelOption[];
      readonly error?: string;
    }> => {
      const client = getClient();
      if (!client) {
        const msg = '客户端桥未就绪';
        setError(msg);
        return { ok: false, models, error: msg };
      }
      setDiscovering(true);
      setError(null);
      try {
        const resp = await discoverAiStudioModelsApi(profileId);
        const normalized = normalizeModelList(resp.models);
        if (mountedRef.current) {
          setModels(normalized);
          if (typeof resp.currentModelId === 'string' && resp.currentModelId.trim()) {
            setDefaultModelId(resp.currentModelId.trim());
          }
        }
        client.toast(`已刷新 AI Studio 模型列表（共 ${normalized.length} 个可用模型）`);
        return {
          ok: true,
          ...(resp.currentModelId ? { currentModelId: resp.currentModelId } : {}),
          models: normalized,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mountedRef.current) {
          setError(msg);
        }
        return { ok: false, models, error: msg };
      } finally {
        if (mountedRef.current) {
          setDiscovering(false);
        }
      }
    },
    [models],
  );

  return {
    models,
    defaultModelId,
    loading,
    discovering,
    error,
    refreshModels,
    discoverModels,
  };
}
