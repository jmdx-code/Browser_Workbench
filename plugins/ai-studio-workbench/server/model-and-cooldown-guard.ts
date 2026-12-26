import type { StudioModelOption } from './types.js';

export const DEFAULT_FREE_STUDIO_MODELS: readonly StudioModelOption[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', paid: false },
  { id: 'gemini-helium', label: 'Gemini Helium', paid: false },
  { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', paid: false },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', paid: false },
];

const NON_CHAT_STUDIO_MODEL_RE =
  /(?:^|-)(?:image|live|audio|tts|omni|decision|embedding|embed|veo|imagen|robotics|learnlm|aqa|transcribe|nano-banana)(?:-|$)/i;

/**
 * Strictly validates that a Studio model is an allowed free chat model:
 * - Must start with `gemini-`
 * - Must NOT be marked paid
 * - Must NOT be a non-chat / specialized model (e.g. `gemini-decision-1`, image, live, audio, tts, embedding)
 * - If `allowedConfiguredIds` is non-empty, must be explicitly included in that configured allowlist.
 */
export function isAllowedFreeChatStudioModel(
  model: Pick<StudioModelOption, 'id' | 'paid'>,
  allowedConfiguredIds?: readonly string[],
): boolean {
  const id = model.id.trim();
  if (!id) return false;
  if (model.paid) return false;
  if (!/^gemini-/i.test(id)) return false;
  if (NON_CHAT_STUDIO_MODEL_RE.test(id)) return false;
  if (allowedConfiguredIds && allowedConfiguredIds.length > 0) {
    const allowedSet = new Set(allowedConfiguredIds.map((m) => m.trim().toLowerCase()));
    return allowedSet.has(id.toLowerCase());
  }
  return true;
}

export function filterFreeChatStudioModels(
  models: readonly StudioModelOption[],
): StudioModelOption[] {
  const filtered = models.filter((m) => isAllowedFreeChatStudioModel(m));
  return filtered.length > 0 ? filtered : [...DEFAULT_FREE_STUDIO_MODELS];
}

export function selectSafeFreeChatModelId(params: {
  readonly requestedModelId?: string;
  readonly configuredDefaultModelId?: string;
  readonly discoveredModels?: readonly StudioModelOption[];
  readonly allowedConfiguredIds?: readonly string[];
}):
  | { readonly ok: true; readonly modelId: string }
  | { readonly ok: false; readonly reason: string } {
  const byId = new Map<string, StudioModelOption>();
  for (const m of params.discoveredModels ?? []) {
    byId.set(m.id.trim().toLowerCase(), m);
  }

  const checkCandidate = (rawId: string | undefined): string | null => {
    const id = rawId?.trim();
    if (!id) return null;
    const discovered = byId.get(id.toLowerCase());
    const option: Pick<StudioModelOption, 'id' | 'paid'> = discovered ?? { id, paid: false };
    return isAllowedFreeChatStudioModel(option, params.allowedConfiguredIds) ? option.id : null;
  };

  const direct = checkCandidate(params.requestedModelId);
  if (direct) return { ok: true, modelId: direct };
  if (params.requestedModelId?.trim()) {
    return {
      ok: false,
      reason: `MODEL_NOT_ALLOWED: 模型「${params.requestedModelId.trim()}」不是已配置且确认可用的免费聊天模型（已禁止付费或非聊天模型）`,
    };
  }

  const fallbackDefault = checkCandidate(params.configuredDefaultModelId);
  if (fallbackDefault) return { ok: true, modelId: fallbackDefault };

  for (const m of params.discoveredModels ?? []) {
    if (isAllowedFreeChatStudioModel(m, params.allowedConfiguredIds)) {
      return { ok: true, modelId: m.id };
    }
  }

  return {
    ok: false,
    reason: 'NO_ALLOWED_FREE_CHAT_MODEL: 当前没有已配置且确认可用的免费聊天模型',
  };
}

export interface StudioCooldownEntry {
  readonly scopeKey: string;
  readonly profileId: string;
  readonly modelId: string;
  readonly cooldownUntilMs: number;
  readonly reason: string;
  readonly recordedAtMs: number;
}

export interface StudioRateLimitDecision {
  readonly action: 'proceed' | 'wait_cooldown' | 'use_alternate_service';
  readonly waitMs: number;
  readonly cooldownUntilMs: number | null;
  readonly reason: string | null;
  readonly alternateServiceId?: string;
}

/**
 * Tracks rate-limit cooldowns per exact `(profileId, modelId)` or service scope.
 * Respects provider limits strictly:
 * - NEVER rotates to extra accounts to circumvent rate limits.
 * - While in cooldown, either routes to another explicitly authorized service (if configured)
 *   or reports bounded cooldown wait so callers can yield to other pages without double-counting calls.
 */
export class StudioCooldownRegistry {
  private readonly entries = new Map<string, StudioCooldownEntry>();

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  private keyOf(profileId: string, modelId: string): string {
    return `${profileId.trim()}::${modelId.trim().toLowerCase()}`;
  }

  recordCooldown(params: {
    readonly profileId: string;
    readonly modelId: string;
    readonly durationMs: number;
    readonly reason: string;
  }): StudioCooldownEntry {
    const now = this.nowMs();
    const duration = Math.max(1_000, Math.trunc(params.durationMs));
    const scopeKey = this.keyOf(params.profileId, params.modelId);
    const entry: StudioCooldownEntry = {
      scopeKey,
      profileId: params.profileId,
      modelId: params.modelId,
      cooldownUntilMs: now + duration,
      reason: params.reason,
      recordedAtMs: now,
    };
    this.entries.set(scopeKey, entry);
    return entry;
  }

  getActiveCooldown(profileId: string, modelId: string): StudioCooldownEntry | null {
    const scopeKey = this.keyOf(profileId, modelId);
    const entry = this.entries.get(scopeKey);
    if (!entry) return null;
    if (this.nowMs() >= entry.cooldownUntilMs) {
      this.entries.delete(scopeKey);
      return null;
    }
    return entry;
  }

  evaluateBeforeDispatch(params: {
    readonly profileId: string;
    readonly modelId: string;
    readonly authorizedAlternateServiceId?: string | null;
  }): StudioRateLimitDecision {
    const active = this.getActiveCooldown(params.profileId, params.modelId);
    if (!active) {
      return { action: 'proceed', waitMs: 0, cooldownUntilMs: null, reason: null };
    }
    const waitMs = Math.max(0, active.cooldownUntilMs - this.nowMs());
    if (params.authorizedAlternateServiceId) {
      return {
        action: 'use_alternate_service',
        waitMs,
        cooldownUntilMs: active.cooldownUntilMs,
        reason: active.reason,
        alternateServiceId: params.authorizedAlternateServiceId,
      };
    }
    return {
      action: 'wait_cooldown',
      waitMs,
      cooldownUntilMs: active.cooldownUntilMs,
      reason: active.reason,
    };
  }

  clearExpired(): void {
    const now = this.nowMs();
    for (const [key, entry] of this.entries.entries()) {
      if (now >= entry.cooldownUntilMs) {
        this.entries.delete(key);
      }
    }
  }

  listActive(): StudioCooldownEntry[] {
    this.clearExpired();
    return [...this.entries.values()];
  }
}

export function isStudioRateLimitError(message: string): boolean {
  return /quota|rate.?limit|resource.?exhausted|too many requests|429|配额|限额|频率限制/i.test(
    message,
  );
}

/**
 * Checks whether a Studio page URL is stuck on a `?model=...` query parameter without a usable prompt box
 * and returns the clean base chat URL for recovery (never mutating user-owned tabs).
 */
export function resolveCleanRecoveryUrlForStuckModelPage(currentUrl: string): string | null {
  try {
    const parsed = new URL(currentUrl);
    if (parsed.hostname.toLowerCase() !== 'aistudio.google.com') return null;
    if (parsed.searchParams.has('model')) {
      return 'https://aistudio.google.com/prompts/new_chat';
    }
    return null;
  } catch {
    return null;
  }
}
