import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export type StartupStageName =
  | 'spawn'
  | 'extension_sync'
  | 'config_load'
  | 'port_bind'
  | 'sqlite_open'
  | 'bridge_listen'
  | 'plugin_load'
  | 'ready';

export type StartupErrorCategory =
  | 'SPAWN_FAILED'
  | 'PORT_CONFLICT'
  | 'DATABASE_VERSION_TOO_NEW'
  | 'DB_OPEN_FAILED'
  | 'PLUGIN_LOAD_SLOW'
  | 'SILENT_HANG'
  | 'PREMATURE_EXIT'
  | 'EXISTING_INSTANCE_BUSY';

export interface StartupStageTiming {
  readonly stage: StartupStageName;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly elapsedMs: number;
  readonly detail?: string;
}

export interface StartupStageIpcMessage {
  readonly type: 'STARTUP_STAGE';
  readonly stage: StartupStageName;
  readonly elapsedMs: number;
  readonly detail?: string;
}

export interface StartupDiagnosticSummary {
  readonly ok: boolean;
  readonly category: StartupErrorCategory | null;
  readonly lastStage: StartupStageName;
  readonly totalElapsedMs: number;
  readonly stages: readonly StartupStageTiming[];
  readonly progressMessages: number;
  readonly message: string;
}

export function isStartupStageIpcMessage(v: unknown): v is StartupStageIpcMessage {
  if (!v || typeof v !== 'object') return false;
  const rec = v as Record<string, unknown>;
  return (
    rec.type === 'STARTUP_STAGE' &&
    typeof rec.stage === 'string' &&
    typeof rec.elapsedMs === 'number' &&
    Number.isFinite(rec.elapsedMs)
  );
}

/**
 * Records honest startup stage timings inside the controller server process and emits
 * real stage transitions (NEVER timer-faked progress) to the desktop parent process.
 */
export class StartupStageTracker {
  private readonly bootAtMs: number;
  private currentStage: StartupStageName = 'spawn';
  private currentStageStartedAtMs: number;
  private readonly completedStages: StartupStageTiming[] = [];

  constructor(
    private readonly postIpc: (msg: StartupStageIpcMessage) => void,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.bootAtMs = nowMs();
    this.currentStageStartedAtMs = this.bootAtMs;
  }

  enterStage(stage: StartupStageName, detail?: string): void {
    const now = this.nowMs();
    if (this.currentStage !== stage) {
      this.completedStages.push({
        stage: this.currentStage,
        startedAtMs: this.currentStageStartedAtMs,
        completedAtMs: now,
        elapsedMs: Math.max(0, now - this.currentStageStartedAtMs),
      });
      this.currentStage = stage;
      this.currentStageStartedAtMs = now;
    }
    this.postIpc({
      type: 'STARTUP_STAGE',
      stage,
      elapsedMs: Math.max(0, now - this.bootAtMs),
      ...(detail ? { detail } : {}),
    });
  }

  finishReady(): StartupDiagnosticSummary {
    const now = this.nowMs();
    this.completedStages.push({
      stage: this.currentStage,
      startedAtMs: this.currentStageStartedAtMs,
      completedAtMs: now,
      elapsedMs: Math.max(0, now - this.currentStageStartedAtMs),
    });
    this.currentStage = 'ready';
    return {
      ok: true,
      category: null,
      lastStage: 'ready',
      totalElapsedMs: Math.max(0, now - this.bootAtMs),
      stages: [...this.completedStages],
      progressMessages: 0,
      message: '控制服务就绪',
    };
  }

  getStages(): readonly StartupStageTiming[] {
    return [...this.completedStages];
  }
}

export function classifyStartupFailure(params: {
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly lastStage: StartupStageName;
  readonly receivedAnySignal: boolean;
  readonly stderrDiagnostics: string;
  readonly spawnError?: string | null;
}): { readonly category: StartupErrorCategory; readonly userMessage: string } {
  const diag = params.stderrDiagnostics;
  if (params.spawnError) {
    return {
      category: 'SPAWN_FAILED',
      userMessage: `控制服务子进程拉起失败：${params.spawnError}`,
    };
  }
  if (diag.includes('DATABASE_VERSION_TOO_NEW')) {
    return {
      category: 'DATABASE_VERSION_TOO_NEW',
      userMessage: '数据已被更新版本升级，请使用新版本打开；当前本地数据库保持完好未修改。',
    };
  }
  if (diag.includes('EADDRINUSE') || diag.includes('CONTROLLER_PORT')) {
    return {
      category: 'PORT_CONFLICT',
      userMessage: '浏览器工作台已在运行（端口被占用），请切换到已打开的窗口或先关闭旧版本。',
    };
  }
  if (diag.includes('SQLITE_BUSY') || diag.includes('SQLITE_LOCKED')) {
    return {
      category: 'EXISTING_INSTANCE_BUSY',
      userMessage: '本地数据库正被另一个工作台实例占用，未强制中断旧实例，请关闭旧窗口后重试。',
    };
  }
  if (
    diag.includes('SQLITE_') ||
    diag.includes('PERSISTENCE_') ||
    (params.lastStage === 'sqlite_open' && !params.timedOut)
  ) {
    return {
      category: 'DB_OPEN_FAILED',
      userMessage: `本地数据库打开或恢复失败（阶段：${params.lastStage}）。`,
    };
  }
  if (params.timedOut) {
    if (!params.receivedAnySignal) {
      return {
        category: 'SILENT_HANG',
        userMessage: `控制服务启动超时（阶段：${params.lastStage}，未收到任何启动阶段信号）。`,
      };
    }
    if (params.lastStage === 'plugin_load') {
      return {
        category: 'PLUGIN_LOAD_SLOW',
        userMessage:
          '控制服务插件加载阶段耗时超时，请查看 startup-diagnostics.jsonl 定位具体插件。',
      };
    }
    return {
      category: 'SILENT_HANG',
      userMessage: `控制服务在「${params.lastStage}」阶段停滞超时，已安全终止本次子进程。`,
    };
  }
  return {
    category: 'PREMATURE_EXIT',
    userMessage: `控制服务启动过程中提前退出（exit=${String(params.exitCode)}，阶段：${params.lastStage}）。`,
  };
}

export async function appendStartupDiagnosticLog(
  dataDir: string,
  summary: StartupDiagnosticSummary,
): Promise<void> {
  try {
    const logsDir = path.join(dataDir, 'logs');
    await mkdir(logsDir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      ok: summary.ok,
      category: summary.category,
      lastStage: summary.lastStage,
      totalElapsedMs: summary.totalElapsedMs,
      progressMessages: summary.progressMessages,
      stages: summary.stages.map((s) => ({ stage: s.stage, elapsedMs: s.elapsedMs })),
      message: summary.message,
    });
    await appendFile(path.join(logsDir, 'startup-diagnostics.jsonl'), `${line}\n`, 'utf8');
  } catch {
    // Non-fatal diagnostic write failure
  }
}

export interface SupervisedControllerHandle {
  onMessage(listener: (msg: unknown) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export interface SuperviseStartupOptions {
  readonly initialTimeoutMs?: number;
  readonly stageProgressTimeoutMs?: number;
  readonly maxTotalTimeoutMs?: number;
  readonly onProgress?: (completed: number, total: number) => void;
  readonly onStage?: (stage: StartupStageName, elapsedMs: number) => void;
  readonly verifyOriginReady?: (origin: string) => Promise<boolean>;
}

export interface SuperviseStartupResult {
  readonly ok: boolean;
  readonly origin?: string;
  readonly summary: StartupDiagnosticSummary;
}

/**
 * Supervises a controller child process through real stage transitions (`STARTUP_STAGE`,
 * `STARTUP_PROGRESS`, `READY`) without inflating the initial timeout or faking progress.
 * Guarantees child cleanup on timeout (no orphan processes) while never touching any
 * already-serving external instance.
 */
export async function superviseControllerStartup(
  handle: SupervisedControllerHandle,
  opts: SuperviseStartupOptions = {},
): Promise<SuperviseStartupResult> {
  const initialTimeoutMs = opts.initialTimeoutMs ?? 15_000;
  const stageProgressTimeoutMs = opts.stageProgressTimeoutMs ?? 60_000;
  const maxTotalTimeoutMs = opts.maxTotalTimeoutMs ?? 600_000;
  const startedAt = Date.now();

  let settled = false;
  let lastStage: StartupStageName = 'spawn';
  let lastStageStartedAt = startedAt;
  let receivedAnySignal = false;
  let progressMessages = 0;
  let stderrDiagnostics = '';
  const stages: StartupStageTiming[] = [];

  return await new Promise<SuperviseStartupResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishFailure = (timedOut: boolean, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimer();
      const now = Date.now();
      stages.push({
        stage: lastStage,
        startedAtMs: lastStageStartedAt,
        completedAtMs: now,
        elapsedMs: Math.max(0, now - lastStageStartedAt),
      });
      if (timedOut) {
        try {
          handle.kill();
        } catch {
          // Ignore kill errors
        }
      }
      const classified = classifyStartupFailure({
        timedOut,
        exitCode,
        lastStage,
        receivedAnySignal,
        stderrDiagnostics,
      });
      resolve({
        ok: false,
        summary: {
          ok: false,
          category: classified.category,
          lastStage,
          totalElapsedMs: Math.max(0, now - startedAt),
          stages,
          progressMessages,
          message: classified.userMessage,
        },
      });
    };

    const armTimer = (ms: number) => {
      clearTimer();
      const remainingTotal = Math.max(1, maxTotalTimeoutMs - (Date.now() - startedAt));
      timer = setTimeout(() => finishFailure(true, null), Math.min(ms, remainingTotal));
    };

    armTimer(initialTimeoutMs);

    handle.onStderr((chunk) => {
      stderrDiagnostics = (stderrDiagnostics + chunk).slice(-8000);
    });

    handle.onMessage((raw) => {
      if (settled || !raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;

      if (isStartupStageIpcMessage(raw)) {
        receivedAnySignal = true;
        const now = Date.now();
        if (raw.stage !== lastStage) {
          stages.push({
            stage: lastStage,
            startedAtMs: lastStageStartedAt,
            completedAtMs: now,
            elapsedMs: Math.max(0, now - lastStageStartedAt),
          });
          lastStage = raw.stage;
          lastStageStartedAt = now;
        }
        opts.onStage?.(raw.stage, raw.elapsedMs);
        armTimer(stageProgressTimeoutMs);
        return;
      }

      if (
        msg.type === 'STARTUP_PROGRESS' &&
        typeof msg.completed === 'number' &&
        Number.isFinite(msg.completed) &&
        msg.completed >= 0 &&
        typeof msg.total === 'number' &&
        Number.isFinite(msg.total) &&
        msg.total >= msg.completed
      ) {
        receivedAnySignal = true;
        progressMessages += 1;
        opts.onProgress?.(msg.completed, msg.total);
        armTimer(stageProgressTimeoutMs);
        return;
      }

      if (msg.type === 'READY' && typeof msg.origin === 'string') {
        const readyOrigin = msg.origin;
        const completeSuccess = () => {
          if (settled) return;
          settled = true;
          clearTimer();
          const now = Date.now();
          stages.push({
            stage: lastStage,
            startedAtMs: lastStageStartedAt,
            completedAtMs: now,
            elapsedMs: Math.max(0, now - lastStageStartedAt),
          });
          resolve({
            ok: true,
            origin: readyOrigin,
            summary: {
              ok: true,
              category: null,
              lastStage: 'ready',
              totalElapsedMs: Math.max(0, now - startedAt),
              stages,
              progressMessages,
              message: '控制服务就绪',
            },
          });
        };

        if (opts.verifyOriginReady) {
          void opts
            .verifyOriginReady(readyOrigin)
            .then((ok) => {
              if (ok) completeSuccess();
              else finishFailure(true, null);
            })
            .catch(() => finishFailure(true, null));
        } else {
          completeSuccess();
        }
      }
    });

    handle.onExit((code) => {
      finishFailure(false, code);
    });
  });
}
