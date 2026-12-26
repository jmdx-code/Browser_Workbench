import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CompatibleRepository } from '../../domain/persistence.js';
import { failError } from '../../domain/workspace.js';
import {
  normalizeLocalPathInput,
  type BluestacksAccountState,
  type BluestacksIdentityType,
  type BluestacksInstance,
  type BluestacksManagedIdentity,
  type BluestacksRuntimeConfig,
} from '../../shared/bluestacks.js';
import type { BluestacksSavedSettings, DiscoveredInstanceRecord } from '../bluestacks-store.js';
import type { OcrRecognizer } from '../bluestacks-vision.js';
import {
  queryHdPlayerProcessesViaWin32Helper,
  type BlueStacksRunningWindow,
  type RunProcessFn,
} from '../bluestacks-win32.js';
import type { BluestacksEvidenceRecorder } from './bs-evidence-recorder.js';
import {
  COMMON_CONF_PATHS,
  COMMON_INSTALL_DIRS,
  abortableWait,
  runProcess,
} from './runner-helpers.js';
export interface BluestacksDeviceRepo {
  savedSettings(): BluestacksSavedSettings;
  listInstances(onlineKeys?: ReadonlyArray<string>): BluestacksInstance[];
  getInstance(id: string): BluestacksInstance | null;
  upsertDiscoveredInstances(
    items: ReadonlyArray<DiscoveredInstanceRecord>,
    options?: { prunePhantoms?: boolean; authoritativeNamedList?: boolean },
  ): BluestacksInstance[];
  saveInspectionResult(input: {
    id: string;
    fbLiteInstalled: boolean;
    accountState: BluestacksAccountState;
    accountId?: string;
    accountName?: string;
    avatarUrl?: string | null;
    fbWidth?: number;
    fbHeight?: number;
    identityType?: BluestacksIdentityType;
    numericAccountId?: string;
    managedIdentities?: ReadonlyArray<BluestacksManagedIdentity>;
    androidSdk?: number | null;
    fbLiteVersion?: string | null;
  }): BluestacksInstance;
  saveObservedNumericAccountId?(id: string, numericAccountId: string): BluestacksInstance | null;
  saveLastStatus(id: string, status: string | null): void;
}
export interface RunningHdPlayerSnapshot {
  queried: boolean;
  keys: Set<string>;
  pidByKey: Map<string, number[]>;
  bareMasterRunning: boolean;
  hasOpaqueProcess?: boolean;
}
export interface DeviceRuntimeContext {
  readonly repo: CompatibleRepository<BluestacksDeviceRepo>;
  readonly ocr: OcrRecognizer;
  registryDetectPromise: Promise<{ installDir: string | null; confPath: string | null }> | null;
  readonly litePackageCache: Map<string, { installed: boolean; checkedAt: number }>;
  readonly wmSizeCache: Map<string, { width: number; height: number; checkedAt: number }>;
  onlineInstanceKeys: Set<string>;
  launchSpawnTail: Promise<void>;
  lastPlayerSpawnAt: number;
  adbStartServerPromise: Promise<void> | null;
  lastAdbStartServerAt: number;
  readonly serialRecoveryPromises: Map<string, Promise<void>>;
  readonly consecutiveAdbTimeoutsBySerial: Map<string, number>;
  readonly lastIdentityVerifiedAt: Map<string, number>;
  liveSerialByKey?: Map<string, string>;
  liveSerialByPort?: Map<number, string>;
  discoveryInFlight?: Promise<{
    instances: BluestacksInstance[];
    config: BluestacksRuntimeConfig;
  }> | null;
  recentOnlinePreservations?: Map<
    string,
    { instanceKey: string; displayName: string; port: number; serial: string; at: number }
  >;
  readonly evidenceRecorder?: BluestacksEvidenceRecorder;
  readonly runProcOverride?: RunProcessFn;
  readonly adbPathOverride?: string;
  readonly queryRunningWindowsOverride?: () => Promise<BlueStacksRunningWindow[]>;
  readonly readRunningHdPlayerOverride?: () => Promise<RunningHdPlayerSnapshot>;
  readonly isTcpPortOpenOverride?: (port: number, timeoutMs?: number) => Promise<boolean>;
  lastDiscoverySignature?: string | null;
}
export function createDeviceRuntimeContext(
  repo: CompatibleRepository<BluestacksDeviceRepo>,
  ocr: OcrRecognizer,
  overrides: {
    runProc?: RunProcessFn;
    adbPath?: string;
    evidenceRecorder?: BluestacksEvidenceRecorder;
    queryRunningWindows?: () => Promise<BlueStacksRunningWindow[]>;
    readRunningHdPlayer?: () => Promise<RunningHdPlayerSnapshot>;
    isTcpPortOpen?: (port: number, timeoutMs?: number) => Promise<boolean>;
  } = {},
): DeviceRuntimeContext {
  return {
    repo,
    ocr,
    registryDetectPromise: null,
    litePackageCache: new Map(),
    wmSizeCache: new Map(),
    onlineInstanceKeys: new Set(),
    launchSpawnTail: Promise.resolve(),
    lastPlayerSpawnAt: 0,
    adbStartServerPromise: null,
    lastAdbStartServerAt: 0,
    serialRecoveryPromises: new Map(),
    consecutiveAdbTimeoutsBySerial: new Map(),
    lastIdentityVerifiedAt: new Map(),
    liveSerialByKey: new Map(),
    liveSerialByPort: new Map(),
    discoveryInFlight: null,
    recentOnlinePreservations: new Map(),
    lastDiscoverySignature: null,
    ...(overrides.evidenceRecorder ? { evidenceRecorder: overrides.evidenceRecorder } : {}),
    ...(overrides.runProc ? { runProcOverride: overrides.runProc } : {}),
    ...(overrides.adbPath ? { adbPathOverride: overrides.adbPath } : {}),
    ...(overrides.queryRunningWindows
      ? { queryRunningWindowsOverride: overrides.queryRunningWindows }
      : {}),
    ...(overrides.readRunningHdPlayer
      ? { readRunningHdPlayerOverride: overrides.readRunningHdPlayer }
      : {}),
    ...(overrides.isTcpPortOpen ? { isTcpPortOpenOverride: overrides.isTcpPortOpen } : {}),
  };
}
export async function runSerializedPlayerSpawn(
  ctx: DeviceRuntimeContext,
  playerPath: string,
  safeKey: string,
  signal?: AbortSignal,
): Promise<{ exitedEarly: () => number | null }> {
  const prev = ctx.launchSpawnTail;
  let release: () => void = () => {};
  ctx.launchSpawnTail = new Promise<void>((r) => {
    release = r;
  });
  let earlyExitCode: number | null = null;
  try {
    await prev.catch(() => {});
    const minGapMs = 4500;
    const waitMs = Math.max(0, ctx.lastPlayerSpawnAt + minGapMs - Date.now());
    if (waitMs > 0) await abortableWait(waitMs, signal);
    if (signal?.aborted) throw new Error('TASK_STOPPED');
    ctx.lastPlayerSpawnAt = Date.now();
    await new Promise<void>((resolveSpawn) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          resolveSpawn();
        }
      };
      const launchViaShellExecute = () => {
        if (!/^[A-Za-z0-9_.-]+$/.test(safeKey)) {
          finish();
          return;
        }
        const escapedExe = playerPath.replace(/'/g, "''");
        void runProcess(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            `Start-Process -FilePath '${escapedExe}' -ArgumentList '--instance','${safeKey}'`,
          ],
          { timeoutMs: 8000 },
        )
          .catch(() => null)
          .finally(finish);
      };
      try {
        const child = spawn(playerPath, ['--instance', safeKey], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.once('exit', (code) => {
          if (typeof code === 'number' && code !== 0) earlyExitCode = code;
        });
        child.once('error', launchViaShellExecute);
        child.once('spawn', () => {
          child.unref();
          finish();
        });
      } catch {
        launchViaShellExecute();
      }
    });
    return { exitedEarly: () => earlyExitCode };
  } finally {
    release();
  }
}
const isExistingFile = (p: string | null | undefined): p is string => {
  if (!p) return false;
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};
const isExistingDir = (p: string | null | undefined): p is string => {
  if (!p) return false;
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
};
export function resolveConfFilePath(rawPath: string | null | undefined): string | null {
  const clean = normalizeLocalPathInput(rawPath);
  if (!clean) return null;
  if (isExistingFile(clean)) {
    return path.basename(clean).toLowerCase().endsWith('.conf') ? clean : null;
  }
  if (isExistingDir(clean)) {
    const candidates = [
      path.join(clean, 'bluestacks.conf'),
      path.join(clean, 'BlueStacks_nxt', 'bluestacks.conf'),
      path.join(clean, 'BlueStacks_nxt_cn', 'bluestacks.conf'),
      path.join(clean, 'BlueStacks_msi5', 'bluestacks.conf'),
    ];
    if (path.basename(clean).toLowerCase() === 'engine') {
      const parentDir = path.dirname(clean);
      candidates.push(
        path.join(parentDir, 'bluestacks.conf'),
        path.join(parentDir, 'BlueStacks_nxt', 'bluestacks.conf'),
        path.join(parentDir, 'BlueStacks_nxt_cn', 'bluestacks.conf'),
        path.join(parentDir, 'BlueStacks_msi5', 'bluestacks.conf'),
      );
    }
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return null;
}
const REGISTRY_BLUESTACKS_KEYS = [
  'HKLM\\SOFTWARE\\BlueStacks_nxt',
  'HKLM\\SOFTWARE\\BlueStacks_nxt_cn',
  'HKLM\\SOFTWARE\\BlueStacks_msi5',
  'HKLM\\SOFTWARE\\WOW6432Node\\BlueStacks_nxt',
  'HKLM\\SOFTWARE\\WOW6432Node\\BlueStacks_nxt_cn',
  'HKCU\\SOFTWARE\\BlueStacks_nxt',
  'HKCU\\SOFTWARE\\BlueStacks_nxt_cn',
  'HKLM\\SOFTWARE\\BlueStacks_bgp64',
];
const decodeRegOutput = (buf: Buffer): string => {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return utf8;
  }
};
const hasBluestacksExecutables = (dir: string | null | undefined): dir is string =>
  isExistingDir(dir) && isExistingFile(path.join(dir, 'HD-Adb.exe'));
const normalizeRegistryDir = (raw: string | undefined): string | null => {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z]:[\\/]+$/.test(trimmed)) return `${trimmed.slice(0, 2)}\\`;
  return trimmed.replace(/[\\/]+$/, '') || null;
};
function detectRegistryPaths(
  ctx: DeviceRuntimeContext,
): Promise<{ installDir: string | null; confPath: string | null }> {
  if (ctx.registryDetectPromise) return ctx.registryDetectPromise;
  let pending: Promise<{ installDir: string | null; confPath: string | null }> | null = null;
  pending = (async () => {
    if (process.platform !== 'win32') return { installDir: null, confPath: null };
    let foundInstallDir: string | null = null;
    let foundConfPath: string | null = null;
    for (const regKey of REGISTRY_BLUESTACKS_KEYS) {
      try {
        const out = await runProcess('reg.exe', ['query', regKey], { timeoutMs: 3000 });
        const text = decodeRegOutput(out);
        const installMatch = /InstallDir\s+REG_SZ\s+(.+)/i.exec(text);
        const userDirMatch = /UserDefinedDir\s+REG_SZ\s+(.+)/i.exec(text);
        const dataDirMatch = /DataDir\s+REG_SZ\s+(.+)/i.exec(text);
        const rawInstall = normalizeRegistryDir(installMatch?.[1]);
        if (!foundInstallDir && hasBluestacksExecutables(rawInstall)) foundInstallDir = rawInstall;
        for (const rawDir of [userDirMatch?.[1], dataDirMatch?.[1]]) {
          if (foundConfPath) break;
          const cleanedDir = normalizeRegistryDir(rawDir);
          if (cleanedDir) {
            const resolved = resolveConfFilePath(cleanedDir);
            if (resolved) foundConfPath = resolved;
          }
        }
        if (foundInstallDir && foundConfPath) break;
      } catch {
        /* try next registry hive */
      }
    }
    if ((!foundInstallDir || !foundConfPath) && !ctx.runProcOverride) {
      const procs = await queryHdPlayerProcessesViaWin32Helper().catch(() => null);
      for (const proc of procs ?? []) {
        if (!proc.executablePath) continue;
        const installCandidate = normalizeRegistryDir(path.dirname(proc.executablePath));
        if (!foundInstallDir && hasBluestacksExecutables(installCandidate)) {
          foundInstallDir = installCandidate;
        }
        if (!foundConfPath && installCandidate) {
          const driveRoot = path.parse(installCandidate).root;
          const confCandidates = [
            installCandidate,
            ...(driveRoot
              ? [
                  path.join(driveRoot, 'BlueStacks_nxt'),
                  path.join(driveRoot, 'BlueStacks_nxt_cn'),
                  path.join(driveRoot, 'BlueStacks_msi5'),
                ]
              : []),
          ];
          for (const dir of confCandidates) {
            const resolved = resolveConfFilePath(dir);
            if (resolved) {
              foundConfPath = resolved;
              break;
            }
          }
        }
        if (foundInstallDir && foundConfPath) break;
      }
    }
    if ((!foundInstallDir || !foundConfPath) && ctx.registryDetectPromise === pending) {
      ctx.registryDetectPromise = null;
    }
    return { installDir: foundInstallDir, confPath: foundConfPath };
  })();
  ctx.registryDetectPromise = pending;
  return pending;
}
function detectLocalFbLiteApk(): string | null {
  const searchDirs = [
    process.cwd(),
    path.resolve(process.cwd(), '..'),
    path.join(process.cwd(), 'apk'),
    path.join(process.cwd(), 'assets'),
  ];
  for (const dir of searchDirs) {
    try {
      if (!existsSync(dir)) continue;
      const files = readdirSync(dir)
        .filter((name) => /facebook\.lite.*\.apk$/i.test(name))
        .sort()
        .reverse();
      if (files[0]) {
        const full = path.join(dir, files[0]);
        if (existsSync(full)) return full;
      }
    } catch {
      /* ignore unreadable dir */
    }
  }
  return null;
}
export function isValidApkFile(filePath: string | null | undefined): filePath is string {
  if (!filePath || !/\.apk$/i.test(filePath)) return false;
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}
export async function resolveRuntimeConfig(ctx: DeviceRuntimeContext): Promise<{
  config: BluestacksRuntimeConfig;
  adbPath: string | null;
  playerPath: string | null;
  effectiveConfPath: string | null;
  effectiveApkPath: string | null;
}> {
  const saved = await ctx.repo.savedSettings();
  const reg = await detectRegistryPaths(ctx);
  const detectedInstallDir =
    (hasBluestacksExecutables(reg.installDir) ? reg.installDir : null) ??
    COMMON_INSTALL_DIRS.find((dir) => isExistingFile(path.join(dir, 'HD-Adb.exe'))) ??
    null;
  const detectedConfPath =
    resolveConfFilePath(reg.confPath) ??
    COMMON_CONF_PATHS.map((file) => resolveConfFilePath(file)).find((p): p is string =>
      Boolean(p),
    ) ??
    null;
  const detectedApkPath = detectLocalFbLiteApk();
  const cleanSavedInstall = normalizeLocalPathInput(saved.installDir);
  const cleanSavedConf = normalizeLocalPathInput(saved.confPath);
  const cleanSavedApk = normalizeLocalPathInput(saved.apkPath);
  const savedInstallValid = cleanSavedInstall ? hasBluestacksExecutables(cleanSavedInstall) : false;
  const savedConfResolved = cleanSavedConf ? resolveConfFilePath(cleanSavedConf) : null;
  const effectiveInstall = savedInstallValid ? cleanSavedInstall : detectedInstallDir;
  const effectiveConf = savedConfResolved ?? detectedConfPath;
  const effectiveApk = cleanSavedApk
    ? isValidApkFile(cleanSavedApk)
      ? cleanSavedApk
      : null
    : isValidApkFile(detectedApkPath)
      ? detectedApkPath
      : null;
  const apkReady = Boolean(effectiveApk);
  const apkPathInvalid = Boolean(cleanSavedApk && !isValidApkFile(cleanSavedApk));
  const confReady = Boolean(effectiveConf);
  const confPathInvalid = Boolean(cleanSavedConf && !savedConfResolved);
  const installDirInvalid = Boolean(cleanSavedInstall && !savedInstallValid);
  const adbCandidate = effectiveInstall ? path.join(effectiveInstall, 'HD-Adb.exe') : null;
  const playerCandidate = effectiveInstall ? path.join(effectiveInstall, 'HD-Player.exe') : null;
  const adbReady = isExistingFile(adbCandidate);
  const playerReady = isExistingFile(playerCandidate);
  return {
    config: {
      installDir: cleanSavedInstall,
      confPath: cleanSavedConf,
      detectedInstallDir,
      detectedConfPath,
      adbReady,
      playerReady,
      confReady,
      confPathInvalid,
      installDirInvalid,
      apkPath: cleanSavedApk,
      detectedApkPath,
      effectiveApkPath: effectiveApk,
      apkReady,
      apkPathInvalid,
    },
    adbPath: adbReady ? adbCandidate : null,
    playerPath: playerReady ? playerCandidate : null,
    effectiveConfPath: effectiveConf,
    effectiveApkPath: effectiveApk,
  };
}
async function requireAdbPath(ctx: DeviceRuntimeContext): Promise<string> {
  if (ctx.adbPathOverride) return ctx.adbPathOverride;
  const { adbPath } = await resolveRuntimeConfig(ctx);
  if (!adbPath) {
    failError(
      'BLUESTACKS_ADB_NOT_FOUND',
      '未找到蓝蝶 HD-Adb.exe，请在左侧点击设置按钮指定 BlueStacks 安装目录',
      400,
    );
  }
  return adbPath;
}
async function awaitWithAbortSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('TASK_STOPPED'));
      return;
    }
    const onAbort = () => reject(new Error('TASK_STOPPED'));
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
async function ensureAdbServerStarted(
  ctx: DeviceRuntimeContext,
  adbExe: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('TASK_STOPPED');
  let starter = ctx.adbStartServerPromise;
  if (!starter) {
    if (Date.now() - ctx.lastAdbStartServerAt < 10_000) return;
    ctx.lastAdbStartServerAt = Date.now();
    const execProc = ctx.runProcOverride ?? runProcess;
    starter = (async () => {
      await execProc(adbExe, ['start-server'], { timeoutMs: 10_000 }).catch(() => null);
    })().finally(() => {
      if (ctx.adbStartServerPromise === starter) ctx.adbStartServerPromise = null;
    });
    ctx.adbStartServerPromise = starter;
  }
  await awaitWithAbortSignal(starter, signal);
}
export function getLiveSerialMaps(ctx: DeviceRuntimeContext): {
  byKey: Map<string, string>;
  byPort: Map<number, string>;
} {
  ctx.liveSerialByKey ??= new Map();
  ctx.liveSerialByPort ??= new Map();
  return { byKey: ctx.liveSerialByKey, byPort: ctx.liveSerialByPort };
}
export function parseSerialAdbPort(serial: string): number {
  const tcp = /:(\d+)$/.exec(serial);
  if (tcp?.[1]) {
    const port = Number(tcp[1]);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  }
  const emu = /^emulator-(\d+)$/i.exec(serial);
  if (emu?.[1]) {
    const consolePort = Number(emu[1]);
    const adbPort = consolePort % 2 === 0 ? consolePort + 1 : consolePort;
    return Number.isInteger(adbPort) && adbPort > 0 && adbPort <= 65535 ? adbPort : 0;
  }
  return 0;
}
export function resolveEffectiveSerial(ctx: DeviceRuntimeContext, serial: string): string {
  const m = /^(?:127\.0\.0\.1|localhost):(\d+)$/i.exec(serial);
  if (m?.[1]) {
    const port = Number(m[1]);
    const live = Number.isInteger(port) ? ctx.liveSerialByPort?.get(port) : undefined;
    if (live) return live;
  }
  return serial;
}
export async function recoverAdbSerial(
  ctx: DeviceRuntimeContext,
  adbExe: string,
  serial: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('TASK_STOPPED');
  const resolvedSerial = resolveEffectiveSerial(ctx, serial);
  let recovery = ctx.serialRecoveryPromises.get(resolvedSerial);
  if (!recovery) {
    const execProc = ctx.runProcOverride ?? runProcess;
    const isLoopbackSerial = /^(?:127\.0\.0\.1|localhost):\d+$/i.test(resolvedSerial);
    recovery = (async () => {
      if (isLoopbackSerial) {
        await execProc(adbExe, ['disconnect', resolvedSerial], { timeoutMs: 4000 }).catch(
          () => null,
        );
        await abortableWait(200).catch(() => null);
        await execProc(adbExe, ['connect', resolvedSerial], { timeoutMs: 6000 }).catch(() => null);
      } else {
        await execProc(adbExe, ['reconnect', 'offline'], { timeoutMs: 4000 }).catch(() => null);
      }
      for (const delayMs of [250, 500, 1000]) {
        const stateOut = await execProc(adbExe, ['-s', resolvedSerial, 'get-state'], {
          timeoutMs: 2500,
        })
          .then((b) => b.toString('utf8').trim())
          .catch(() => '');
        if (stateOut === 'device') return;
        await abortableWait(delayMs).catch(() => null);
        if (isLoopbackSerial) {
          await execProc(adbExe, ['connect', resolvedSerial], { timeoutMs: 5000 }).catch(
            () => null,
          );
        } else {
          await execProc(adbExe, ['reconnect', 'offline'], { timeoutMs: 4000 }).catch(() => null);
        }
      }
      await execProc(adbExe, ['-s', resolvedSerial, 'get-state'], { timeoutMs: 2500 }).catch(
        () => null,
      );
    })().finally(() => {
      if (ctx.serialRecoveryPromises.get(resolvedSerial) === recovery) {
        ctx.serialRecoveryPromises.delete(resolvedSerial);
      }
    });
    ctx.serialRecoveryPromises.set(resolvedSerial, recovery);
  }
  await awaitWithAbortSignal(recovery, signal);
}
export async function adb(
  ctx: DeviceRuntimeContext,
  serial: string,
  args: string[],
  timeoutMs = 15000,
  signal?: AbortSignal,
): Promise<Buffer> {
  const adbExe = await requireAdbPath(ctx);
  const execProc = ctx.runProcOverride ?? runProcess;
  const resolvedSerial = resolveEffectiveSerial(ctx, serial);
  try {
    const out = await execProc(adbExe, ['-s', resolvedSerial, ...args], { timeoutMs, signal });
    ctx.consecutiveAdbTimeoutsBySerial.delete(resolvedSerial);
    return out;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'TASK_STOPPED' || signal?.aborted) throw new Error('TASK_STOPPED');
    const isDaemonError =
      /daemon not running|cannot connect to daemon|protocol fault|adb server|failed to start daemon|could not read ok from adb/i.test(
        msg,
      );
    const isTimeout = msg === 'TIMEOUT';
    if (isTimeout) {
      ctx.consecutiveAdbTimeoutsBySerial.set(
        resolvedSerial,
        (ctx.consecutiveAdbTimeoutsBySerial.get(resolvedSerial) ?? 0) + 1,
      );
    }
    if (isDaemonError) {
      ctx.consecutiveAdbTimeoutsBySerial.delete(resolvedSerial);
      await ensureAdbServerStarted(ctx, adbExe, signal);
      await recoverAdbSerial(ctx, adbExe, resolvedSerial, signal);
      return await execProc(adbExe, ['-s', resolvedSerial, ...args], { timeoutMs, signal });
    }
    if (isTimeout || /not found|offline|closed/i.test(msg)) {
      ctx.consecutiveAdbTimeoutsBySerial.delete(resolvedSerial);
      await recoverAdbSerial(ctx, adbExe, resolvedSerial, signal);
      return await execProc(adbExe, ['-s', resolvedSerial, ...args], { timeoutMs, signal });
    }
    throw err;
  }
}
export async function readRunningHdPlayerInstances(): Promise<RunningHdPlayerSnapshot> {
  const keys = new Set<string>();
  const pidByKey = new Map<string, number[]>();
  if (process.platform !== 'win32')
    return { queried: false, keys, pidByKey, bareMasterRunning: false };
  try {
    const helperRows = await queryHdPlayerProcessesViaWin32Helper();
    const entries: Array<{ pid: number; cmd: string }> = helperRows
      ? helperRows.map((r) => ({ pid: r.pid, cmd: r.commandLine }))
      : (
          await runProcess(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name = \'HD-Player.exe\'" | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }',
            ],
            { timeoutMs: 4000 },
          )
        )
          .toString('utf8')
          .split(/\r?\n/)
          .flatMap((raw) => {
            const sep = raw.indexOf('|');
            if (sep < 0) return [];
            const pid = Number(raw.slice(0, sep).trim());
            return Number.isFinite(pid) && pid > 0 ? [{ pid, cmd: raw.slice(sep + 1).trim() }] : [];
          });
    let bareMasterRunning = false;
    let opaqueCount = 0;
    for (const { pid, cmd } of entries) {
      if (!cmd) {
        opaqueCount++;
        continue;
      }
      const m = /(?:^|\s)--instance\s+"?([A-Za-z0-9_.-]+)"?(?:\s|$)/i.exec(cmd);
      if (m?.[1]) {
        keys.add(m[1]);
        if (Number.isFinite(pid) && pid > 0) {
          const list = pidByKey.get(m[1]) ?? [];
          list.push(pid);
          pidByKey.set(m[1], list);
        }
      } else bareMasterRunning = true;
    }
    if (entries.length > 0 && opaqueCount === entries.length) {
      return { queried: false, keys, pidByKey, bareMasterRunning: false, hasOpaqueProcess: true };
    }
    return {
      queried: true,
      keys,
      pidByKey,
      bareMasterRunning,
      ...(opaqueCount > 0 ? { hasOpaqueProcess: true } : {}),
    };
  } catch {
    return { queried: false, keys, pidByKey, bareMasterRunning: false };
  }
}
/**
 * Probes whether `com.facebook.lite` is installed.
 * Returns:
 * - `true`  when confirmed installed
 * - `false` ONLY when Android PackageManager itself is healthy (`package:android` present) and FB Lite is absent
 * - `null`  when ADB / PackageManager is busy, booting, or shutting down (prevents false `missing-app` wipes!)
 */
export async function probeFbLiteInstalled(
  ctx: DeviceRuntimeContext,
  serial: string,
  force = false,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const cached = ctx.litePackageCache.get(serial);
  if (!force && cached && Date.now() - cached.checkedAt < 15000) return cached.installed;
  try {
    const out = (
      await adb(ctx, serial, ['shell', 'pm', 'list', 'packages', 'com.facebook.lite'], 5000, signal)
    ).toString('utf8');
    if (out.includes('package:com.facebook.lite')) {
      ctx.litePackageCache.set(serial, { installed: true, checkedAt: Date.now() });
      return true;
    }
    // Verify PackageManager itself is responsive before declaring the app uninstalled
    const sysOut = (
      await adb(ctx, serial, ['shell', 'pm', 'list', 'packages', 'android'], 4000, signal)
    ).toString('utf8');
    if (sysOut.includes('package:android')) {
      ctx.litePackageCache.set(serial, { installed: false, checkedAt: Date.now() });
      return false;
    }
    return null;
  } catch {
    return null;
  }
}
export async function hasFbLiteInstalled(
  ctx: DeviceRuntimeContext,
  serial: string,
  force = false,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await probeFbLiteInstalled(ctx, serial, force, signal)) === true;
}
export async function readLiveScreenSize(
  ctx: DeviceRuntimeContext,
  serial: string,
  fallbackW: number,
  fallbackH: number,
  force = false,
  signal?: AbortSignal,
): Promise<{ width: number; height: number }> {
  const cached = ctx.wmSizeCache.get(serial);
  if (!force && cached && Date.now() - cached.checkedAt < 30000) {
    return { width: cached.width, height: cached.height };
  }
  try {
    const out = (await adb(ctx, serial, ['shell', 'wm', 'size'], 4000, signal)).toString('utf8');
    const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(out);
    const physicalMatch = /Physical size:\s*(\d+)x(\d+)/i.exec(out);
    const ovW = overrideMatch?.[1] ? Number(overrideMatch[1]) : 0;
    const ovH = overrideMatch?.[2] ? Number(overrideMatch[2]) : 0;
    const phW = physicalMatch?.[1] ? Number(physicalMatch[1]) : 0;
    const phH = physicalMatch?.[2] ? Number(physicalMatch[2]) : 0;
    const preferPhysical =
      ovW >= 100 &&
      ovH >= 100 &&
      phW >= 100 &&
      phH >= 100 &&
      phW === fallbackW &&
      phH === fallbackH &&
      Math.abs(ovW / ovH - phW / phH) > 0.08;
    const width = preferPhysical ? phW : ovW >= 100 && ovH >= 100 ? ovW : phW;
    const height = preferPhysical ? phH : ovW >= 100 && ovH >= 100 ? ovH : phH;
    if (width >= 100 && height >= 100) {
      ctx.wmSizeCache.set(serial, { width, height, checkedAt: Date.now() });
      return { width, height };
    }
  } catch {
    /* fallback to conf dimensions */
  }
  return { width: fallbackW, height: fallbackH };
}
export async function readFbLiteVersion(
  ctx: DeviceRuntimeContext,
  serial: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const out = (
      await adb(
        ctx,
        serial,
        ['shell', 'dumpsys package com.facebook.lite | grep versionName | head -n 1'],
        4000,
        signal,
      )
    )
      .toString('utf8')
      .trim();
    const m = /versionName=([^\s]+)/.exec(out);
    return m?.[1]?.trim() || null;
  } catch {
    return null;
  }
}
export async function lockPortraitOrientation(
  ctx: DeviceRuntimeContext,
  serial: string,
  signal?: AbortSignal,
): Promise<void> {
  await adb(
    ctx,
    serial,
    ['shell', 'settings put system accelerometer_rotation 0; settings put system user_rotation 0'],
    4000,
    signal,
  ).catch(() => null);
}
export async function readGuestSdkVersion(
  ctx: DeviceRuntimeContext,
  serial: string,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const out = (await adb(ctx, serial, ['shell', 'getprop', 'ro.build.version.sdk'], 3500, signal))
      .toString('utf8')
      .trim();
    const sdk = Number(out);
    return Number.isFinite(sdk) && sdk > 0 ? sdk : null;
  } catch {
    return null;
  }
}
export function matchesInstanceSdk(instanceKey: string, sdk: number | null): boolean {
  if (!sdk) return true;
  const lower = instanceKey.toLowerCase();
  if (lower.startsWith('tiramisu')) return sdk >= 31;
  if (lower.startsWith('rvc')) return sdk >= 29 && sdk <= 30;
  if (lower.startsWith('pie')) return sdk === 28;
  if (lower.startsWith('nougat')) return sdk <= 25;
  return true;
}
