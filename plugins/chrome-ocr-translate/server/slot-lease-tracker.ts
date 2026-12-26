import { randomUUID } from 'node:crypto';

export type SlotLeaseState = 'active' | 'terminating' | 'detached' | 'released';

export type SlotBusyDiagnosisKind =
  'available' | 'occupied_local' | 'terminating' | 'occupied_external';

export interface SlotLeaseDiagnostic {
  readonly profileId: string;
  readonly holderId: string;
  readonly generation: number;
  readonly mode: 'worker' | 'legacy';
  readonly taskLabel: string;
  readonly state: SlotLeaseState;
  readonly acquiredAtMs: number;
  readonly lastProgressAtMs: number;
  readonly releasedAtMs: number | null;
  readonly releaseReason: string | null;
}

export interface ActiveSlotLeaseRecord {
  readonly profileId: string;
  readonly holderId: string;
  readonly generation: number;
  readonly mode: 'worker' | 'legacy';
  readonly taskLabel: string;
  readonly controller: AbortController;
  readonly acquiredAtMs: number;
  lastProgressAtMs: number;
  state: SlotLeaseState;
  releasedAtMs: number | null;
  releaseReason: string | null;
  onRelease?: (reason: string) => void;
}

const MAX_RECENT_RELEASED_HISTORY = 40;

/**
 * Tracks per-profile execution slot leases with monotonic generation numbers and holder IDs:
 * - Holder-scoped release: ONLY the exact `(holderId, generation)` owner can release its lease.
 *   A late callback from an older generation NEVER releases a newer holder.
 * - Distinguishes `occupied_local` vs `terminating` vs `occupied_external` so diagnostics never
 *   conflate active work, draining termination, kernel detach, or another task's reservation.
 * - Never performs global lock clearing or fixed-timeout lock stealing.
 */
export class SlotLeaseTracker {
  private readonly activeByProfile = new Map<string, Set<ActiveSlotLeaseRecord>>();
  private readonly generationByProfile = new Map<string, number>();
  private readonly recentReleased: SlotLeaseDiagnostic[] = [];

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  acquire(params: {
    readonly profileId: string;
    readonly mode: 'worker' | 'legacy';
    readonly taskLabel: string;
    readonly controller: AbortController;
    readonly onRelease?: (reason: string) => void;
  }): ActiveSlotLeaseRecord {
    const nextGen = (this.generationByProfile.get(params.profileId) ?? 0) + 1;
    this.generationByProfile.set(params.profileId, nextGen);
    const now = this.nowMs();
    const record: ActiveSlotLeaseRecord = {
      profileId: params.profileId,
      holderId: `slot_${nextGen}_${randomUUID().slice(0, 8)}`,
      generation: nextGen,
      mode: params.mode,
      taskLabel: sanitizeTaskLabel(params.taskLabel),
      controller: params.controller,
      acquiredAtMs: now,
      lastProgressAtMs: now,
      state: 'active',
      releasedAtMs: null,
      releaseReason: null,
      ...(params.onRelease ? { onRelease: params.onRelease } : {}),
    };
    let set = this.activeByProfile.get(params.profileId);
    if (!set) {
      set = new Set<ActiveSlotLeaseRecord>();
      this.activeByProfile.set(params.profileId, set);
    }
    set.add(record);
    return record;
  }

  touchProgress(profileId: string, holderId: string, generation: number): void {
    const record = this.findActive(profileId, holderId, generation);
    if (record && record.state === 'active') {
      record.lastProgressAtMs = this.nowMs();
    }
  }

  markTerminating(
    profileId: string,
    holderId: string,
    generation: number,
    state: 'terminating' | 'detached' = 'terminating',
  ): void {
    const record = this.findActive(profileId, holderId, generation);
    if (record && record.state !== 'released') {
      record.state = state;
      record.lastProgressAtMs = this.nowMs();
    }
  }

  /**
   * Holder-scoped release: returns `true` ONLY if the matching `(holderId, generation)` lease
   * was still active and released now. Late or duplicate releases are strictly no-ops and
   * NEVER affect any subsequent holder on the same profile.
   */
  release(profileId: string, holderId: string, generation: number, reason = 'completed'): boolean {
    const set = this.activeByProfile.get(profileId);
    if (!set) return false;
    const record = this.findActive(profileId, holderId, generation);
    if (!record || record.state === 'released') return false;

    record.state = 'released';
    record.releasedAtMs = this.nowMs();
    record.releaseReason = reason;
    set.delete(record);
    if (set.size === 0) {
      this.activeByProfile.delete(profileId);
    }

    this.recentReleased.push(this.toDiagnostic(record));
    if (this.recentReleased.length > MAX_RECENT_RELEASED_HISTORY) {
      this.recentReleased.splice(0, this.recentReleased.length - MAX_RECENT_RELEASED_HISTORY);
    }

    const cb = record.onRelease;
    record.onRelease = undefined;
    cb?.(reason);
    return true;
  }

  isProfileRunning(profileId: string): boolean {
    return (this.activeByProfile.get(profileId)?.size ?? 0) > 0;
  }

  getActiveCount(profileId: string): number {
    return this.activeByProfile.get(profileId)?.size ?? 0;
  }

  hasAnyActive(): boolean {
    return this.activeByProfile.size > 0;
  }

  getRunningProfileIds(): string[] {
    return [...this.activeByProfile.keys()];
  }

  diagnoseProfileBusy(profileId: string): {
    readonly kind: SlotBusyDiagnosisKind;
    readonly activeLeases: readonly SlotLeaseDiagnostic[];
  } {
    const set = this.activeByProfile.get(profileId);
    if (!set || set.size === 0) {
      return { kind: 'available', activeLeases: [] };
    }
    const leases = [...set].map((r) => this.toDiagnostic(r));
    const allTerminating = leases.every((l) => l.state === 'terminating' || l.state === 'detached');
    return {
      kind: allTerminating ? 'terminating' : 'occupied_local',
      activeLeases: leases,
    };
  }

  abortProfile(profileId: string, reason: string): number {
    const set = this.activeByProfile.get(profileId);
    if (!set) return 0;
    let count = 0;
    for (const record of [...set]) {
      record.state = 'terminating';
      record.controller.abort(reason);
      count += 1;
    }
    return count;
  }

  abortAll(reason: string): number {
    let count = 0;
    for (const profileId of [...this.activeByProfile.keys()]) {
      count += this.abortProfile(profileId, reason);
    }
    return count;
  }

  getDiagnostics(): {
    readonly active: readonly SlotLeaseDiagnostic[];
    readonly recentReleased: readonly SlotLeaseDiagnostic[];
  } {
    const active: SlotLeaseDiagnostic[] = [];
    for (const set of this.activeByProfile.values()) {
      for (const rec of set) {
        active.push(this.toDiagnostic(rec));
      }
    }
    return {
      active,
      recentReleased: [...this.recentReleased],
    };
  }

  private findActive(
    profileId: string,
    holderId: string,
    generation: number,
  ): ActiveSlotLeaseRecord | undefined {
    const set = this.activeByProfile.get(profileId);
    if (!set) return undefined;
    for (const rec of set) {
      if (rec.holderId === holderId && rec.generation === generation) {
        return rec;
      }
    }
    return undefined;
  }

  private toDiagnostic(rec: ActiveSlotLeaseRecord): SlotLeaseDiagnostic {
    return {
      profileId: rec.profileId,
      holderId: rec.holderId,
      generation: rec.generation,
      mode: rec.mode,
      taskLabel: rec.taskLabel,
      state: rec.state,
      acquiredAtMs: rec.acquiredAtMs,
      lastProgressAtMs: rec.lastProgressAtMs,
      releasedAtMs: rec.releasedAtMs,
      releaseReason: rec.releaseReason,
    };
  }
}

export function isDebuggerDetachedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /KERNEL_DEBUGGER_DETACHED|Target closed|Session closed|Execution context was destroyed|Browser has been closed|TAB_CLOSED/i.test(
    msg,
  );
}

function sanitizeTaskLabel(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}
