import { existsSync, readFileSync } from 'node:fs';
import { ProductError } from '../../domain/workspace.js';
import {
  bluestacksDisplayTitle,
  isSyntheticIpPortInstanceKey,
  normalizeLocalPathInput,
  type BluestacksInstance,
  type BluestacksRuntimeConfig,
} from '../../shared/bluestacks.js';
import {
  arrangeBlueStacksWindows,
  closeBlueStacksPids,
  focusBlueStacksWindow,
  matchBlueStacksWindow,
  queryRunningBlueStacksWindows,
  type BlueStacksRunningWindow,
} from '../bluestacks-win32.js';
import { parseAdbDevicesOutput, runBluestacksDiscovery } from './device-discovery.js';
import {
  abortableWait,
  isTcpPortOpen,
  parseBluestacksConfContent,
  runProcess,
} from './runner-helpers.js';
import {
  type DeviceRuntimeContext,
  type RunningHdPlayerSnapshot,
  adb,
  getLiveSerialMaps,
  hasFbLiteInstalled,
  isValidApkFile,
  lockPortraitOrientation,
  matchesInstanceSdk,
  parseSerialAdbPort,
  probeFbLiteInstalled,
  readFbLiteVersion,
  readGuestSdkVersion,
  readLiveScreenSize,
  readRunningHdPlayerInstances,
  recoverAdbSerial,
  resolveRuntimeConfig,
  runSerializedPlayerSpawn,
} from './device-runtime-and-adb.js';
import { grantFbLiteMediaPerms } from './device-ui-and-media.js';
function matchWinForInstance(
  wins: readonly BlueStacksRunningWindow[],
  inst: Pick<BluestacksInstance, 'displayName' | 'instanceKey' | 'adbPort'>,
  sharedPort: boolean,
  pidHint?: { pids?: readonly number[]; otherInstancePids?: ReadonlySet<number> },
) {
  return matchBlueStacksWindow(wins, {
    displayName: inst.displayName,
    instanceKey: inst.instanceKey,
    adbPort: inst.adbPort,
    sharedPort,
    ...(pidHint ? pidHint : {}),
  });
}
function buildPidHint(
  proc: RunningHdPlayerSnapshot,
  instanceKey: string,
): { pids: readonly number[]; otherInstancePids: ReadonlySet<number> } {
  const otherInstancePids = new Set<number>();
  for (const [k, pidList] of proc.pidByKey.entries()) {
    if (k === instanceKey) continue;
    for (const pid of pidList) {
      if (Number.isFinite(pid) && pid > 0) otherInstancePids.add(pid);
    }
  }
  return {
    pids: proc.pidByKey.get(instanceKey) ?? [],
    otherInstancePids,
  };
}
const emptyRunningProcSnapshot = (): RunningHdPlayerSnapshot => ({
  queried: false,
  keys: new Set<string>(),
  pidByKey: new Map<string, number[]>(),
  bareMasterRunning: false,
});
const readRunningProcSnapshot = (ctx: DeviceRuntimeContext): Promise<RunningHdPlayerSnapshot> =>
  ctx.readRunningHdPlayerOverride
    ? ctx.readRunningHdPlayerOverride()
    : ctx.runProcOverride || process.platform !== 'win32'
      ? Promise.resolve(emptyRunningProcSnapshot())
      : readRunningHdPlayerInstances();
const queryRunningWinsSnapshot = (ctx: DeviceRuntimeContext): Promise<BlueStacksRunningWindow[]> =>
  ctx.queryRunningWindowsOverride
    ? ctx.queryRunningWindowsOverride()
    : ctx.runProcOverride || process.platform !== 'win32'
      ? Promise.resolve([])
      : queryRunningBlueStacksWindows();
const matchesConfEntryPort = (
  entry: { configuredPort: number; statusPort: number | null },
  port: number,
): boolean =>
  entry.configuredPort === port ||
  (entry.statusPort === port && (entry.statusPort !== 5555 || entry.configuredPort === 5555));
const hasSharedPort = async (
  ctx: DeviceRuntimeContext,
  adbPort: number,
  effectiveConfPath?: string | null,
): Promise<boolean> => {
  if (adbPort <= 0) return false;
  const matchingKeys = new Set<string>();
  for (const i of await ctx.repo.listInstances()) {
    if (!isSyntheticIpPortInstanceKey(i.instanceKey) && i.adbPort === adbPort) {
      matchingKeys.add(i.instanceKey);
    }
  }
  if (effectiveConfPath && existsSync(effectiveConfPath)) {
    try {
      for (const entry of parseBluestacksConfContent(readFileSync(effectiveConfPath, 'utf8'))) {
        if (matchesConfEntryPort(entry, adbPort)) {
          matchingKeys.add(entry.instanceKey);
        }
      }
    } catch {}
  }
  return matchingKeys.size > 1;
};
const errBs = (code: string, msg: string, status = 400) => new ProductError(code, msg, status);
async function requireSavedInstance(
  ctx: DeviceRuntimeContext,
  instanceId: string,
): Promise<BluestacksInstance> {
  const existing = await ctx.repo.getInstance(instanceId);
  if (!existing) throw errBs('INSTANCE_NOT_FOUND', '蓝蝶实例不存在', 404);
  return existing;
}
export async function discoverInstances(
  ctx: DeviceRuntimeContext,
): Promise<{ instances: BluestacksInstance[]; config: BluestacksRuntimeConfig }> {
  return runBluestacksDiscovery(ctx);
}
async function refreshSingleOnlineInstance(
  ctx: DeviceRuntimeContext,
  existing: BluestacksInstance,
  adbPort: number,
  signal?: AbortSignal,
  serialOverride?: string,
): Promise<BluestacksInstance | null> {
  const serialMaps = getLiveSerialMaps(ctx);
  const serial =
    serialOverride ??
    serialMaps.byKey.get(existing.instanceKey) ??
    serialMaps.byPort.get(adbPort) ??
    `127.0.0.1:${adbPort}`;
  const [installed, size, sdk] = await Promise.all([
    probeFbLiteInstalled(ctx, serial, true, signal),
    readLiveScreenSize(ctx, serial, existing.fbWidth, existing.fbHeight, true, signal),
    readGuestSdkVersion(ctx, serial, signal),
  ]);
  if (installed === null && sdk === null) return null;
  const fbLiteVersion = installed === true ? await readFbLiteVersion(ctx, serial, signal) : null;
  ctx.onlineInstanceKeys.add(existing.instanceKey);
  serialMaps.byPort.set(adbPort, serial);
  serialMaps.byKey.set(existing.instanceKey, serial);
  ctx.recentOnlinePreservations ??= new Map();
  ctx.recentOnlinePreservations.set(existing.instanceKey, {
    instanceKey: existing.instanceKey,
    displayName: existing.displayName,
    port: adbPort,
    serial,
    at: Date.now(),
  });
  await ctx.repo.upsertDiscoveredInstances(
    [
      {
        instanceKey: existing.instanceKey,
        displayName: existing.displayName,
        adbPort,
        fbWidth: size.width,
        fbHeight: size.height,
        online: true,
        fbLiteInstalled: installed,
        androidSdk: sdk,
        fbLiteVersion,
      },
    ],
    { prunePhantoms: false },
  );
  const list = await ctx.repo.listInstances([...ctx.onlineInstanceKeys]);
  const hit = list.find((i) => i.id === existing.id) ?? null;
  return hit ? { ...hit, serial } : null;
}
export async function launchInstance(
  ctx: DeviceRuntimeContext,
  instanceId: string,
  signal?: AbortSignal,
  options?: { onSpawned?: () => void },
): Promise<BluestacksInstance> {
  const existing = await requireSavedInstance(ctx, instanceId);
  if (isSyntheticIpPortInstanceKey(existing.instanceKey)) {
    throw errBs(
      'BLUESTACKS_SYNTHETIC_INSTANCE_UNLAUNCHABLE',
      '该记录为旧版临时 IP 端口项，无法直接启动。请先在蓝蝶路径设置中确认 bluestacks.conf 并刷新列表。',
      400,
    );
  }
  const {
    playerPath,
    adbPath: resolvedAdbPath,
    effectiveConfPath,
  } = await resolveRuntimeConfig(ctx);
  const adbPath = ctx.adbPathOverride ?? resolvedAdbPath;
  if (!playerPath)
    throw errBs(
      'BLUESTACKS_PLAYER_NOT_FOUND',
      '未找到 HD-Player.exe，请在设置中指定 BlueStacks 安装目录',
    );
  if (!adbPath)
    throw errBs(
      'BLUESTACKS_ADB_NOT_FOUND',
      '未找到 HD-Adb.exe，请在设置中指定 BlueStacks 安装目录',
    );
  const queryWins = () => queryRunningWinsSnapshot(ctx);
  const checkPort = ctx.isTcpPortOpenOverride ?? isTcpPortOpen;
  const execProc = ctx.runProcOverride ?? runProcess;
  const safeKey = existing.instanceKey.replace(/[^A-Za-z0-9_.-]/g, '');
  let initialTargetPort = existing.adbPort;
  if (effectiveConfPath && existsSync(effectiveConfPath)) {
    try {
      const match = parseBluestacksConfContent(readFileSync(effectiveConfPath, 'utf8')).find(
        (p) => p.instanceKey === existing.instanceKey,
      );
      if (match?.statusPort && (match.statusPort !== 5555 || match.configuredPort === 5555))
        initialTargetPort = match.statusPort;
      else if (match?.configuredPort && match.configuredPort > 0)
        initialTargetPort = match.configuredPort;
    } catch {}
  }
  const initialShared = await hasSharedPort(ctx, initialTargetPort, effectiveConfPath);
  const [initialWins, initialProc] = await Promise.all([queryWins(), readRunningProcSnapshot(ctx)]);
  const initialWin = matchWinForInstance(
    initialWins,
    { ...existing, adbPort: initialTargetPort },
    initialShared,
    buildPidHint(initialProc, existing.instanceKey),
  );
  const hasLiveEmuForPort = async (port: number): Promise<boolean> => {
    if (port <= 0) return false;
    const devsRaw = await execProc(adbPath, ['devices'], { timeoutMs: 3500, signal })
      .then((b) => b.toString('utf8'))
      .catch(() => '');
    return parseAdbDevicesOutput(devsRaw).some(
      (d) => !d.isLoopback && d.port === port && d.state === 'device',
    );
  };
  const alreadyOpen = initialShared
    ? Boolean(initialWin)
    : Boolean(initialWin) ||
      (await checkPort(initialTargetPort)) ||
      (await hasLiveEmuForPort(initialTargetPort));
  if (!alreadyOpen) options?.onSpawned?.();
  let spawnMonitor = alreadyOpen
    ? null
    : await runSerializedPlayerSpawn(ctx, playerPath, safeKey, signal);
  const deadline = Date.now() + 120_000;
  let activePort = initialTargetPort;
  let respawnRetries = 0;
  let consecutiveAdbFails = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('TASK_STOPPED');
    const [currentWins, currentProc] = await Promise.all([
      queryWins(),
      readRunningProcSnapshot(ctx),
    ]);
    const earlyActiveShared = await hasSharedPort(ctx, activePort, effectiveConfPath);
    const earlyCheckWin = matchWinForInstance(
      currentWins,
      { ...existing, adbPort: activePort },
      earlyActiveShared,
      buildPidHint(currentProc, existing.instanceKey),
    );
    if (
      spawnMonitor &&
      spawnMonitor.exitedEarly() !== null &&
      respawnRetries < 2 &&
      !earlyCheckWin &&
      (earlyActiveShared ||
        (!(await checkPort(activePort)) && !(await hasLiveEmuForPort(activePort))))
    ) {
      respawnRetries++;
      await abortableWait(2200, signal);
      options?.onSpawned?.();
      spawnMonitor = await runSerializedPlayerSpawn(ctx, playerPath, safeKey, signal);
    }
    let confEntriesForCheck: ReturnType<typeof parseBluestacksConfContent> = [];
    let confConfiguredPort = 0;
    if (effectiveConfPath && existsSync(effectiveConfPath)) {
      try {
        confEntriesForCheck = parseBluestacksConfContent(readFileSync(effectiveConfPath, 'utf8'));
        const match = confEntriesForCheck.find((p) => p.instanceKey === existing.instanceKey);
        if (match?.configuredPort && match.configuredPort > 0)
          confConfiguredPort = match.configuredPort;
        if (match?.statusPort && (match.statusPort !== 5555 || match.configuredPort === 5555))
          activePort = match.statusPort;
        else if (match?.configuredPort && match.configuredPort > 0)
          activePort = match.configuredPort;
      } catch {}
    }
    const activeShared = await hasSharedPort(ctx, activePort, effectiveConfPath);
    const winOnLaunch = matchWinForInstance(
      currentWins,
      { ...existing, adbPort: activePort },
      activeShared,
      buildPidHint(currentProc, existing.instanceKey),
    );
    const derivedSuffixMatch = /_(\d+)$/.exec(existing.instanceKey);
    const derivedSuffixPort = derivedSuffixMatch?.[1]
      ? 5555 + Number(derivedSuffixMatch[1]) * 10
      : 0;
    const validDerivedPort =
      Number.isInteger(derivedSuffixPort) &&
      derivedSuffixPort >= 5000 &&
      derivedSuffixPort <= 65535 &&
      derivedSuffixPort !== 5037 &&
      derivedSuffixPort !== 18767
        ? derivedSuffixPort
        : 0;
    const allSaved = await ctx.repo.listInstances();
    const confPeersSharingActivePort = activeShared
      ? confEntriesForCheck.filter(
          (c) => c.instanceKey !== existing.instanceKey && matchesConfEntryPort(c, activePort),
        )
      : [];
    const allSavedByKey = new Map(allSaved.map((s) => [s.instanceKey, s]));
    const peerWindowOnActivePort =
      activeShared &&
      currentWins.some(
        (w) =>
          w.listeningPorts.includes(activePort) &&
          w.pid !== winOnLaunch?.pid &&
          !buildPidHint(currentProc, existing.instanceKey).pids.includes(w.pid),
      );
    const peerOnlineOnActivePort =
      activeShared &&
      (peerWindowOnActivePort ||
        allSaved.some((other) => {
          if (
            isSyntheticIpPortInstanceKey(other.instanceKey) ||
            other.instanceKey === existing.instanceKey ||
            other.adbPort !== activePort
          ) {
            return false;
          }
          if (ctx.onlineInstanceKeys.has(other.instanceKey)) return true;
          const peerWin = matchWinForInstance(
            currentWins,
            other,
            true,
            buildPidHint(currentProc, other.instanceKey),
          );
          return Boolean(
            peerWin &&
            peerWin.pid !== winOnLaunch?.pid &&
            (peerWin.listeningPorts.length === 0 || peerWin.listeningPorts.includes(activePort)),
          );
        }) ||
        confPeersSharingActivePort.some((peer) => {
          const savedPeer = allSavedByKey.get(peer.instanceKey);
          const peerWin = matchWinForInstance(
            currentWins,
            {
              displayName: peer.displayName,
              instanceKey: peer.instanceKey,
              adbPort: activePort,
            },
            true,
            buildPidHint(currentProc, peer.instanceKey),
          );
          if (
            peerWin &&
            peerWin.pid !== winOnLaunch?.pid &&
            peerWin.listeningPorts.includes(activePort)
          ) {
            return true;
          }
          if (savedPeer && savedPeer.adbPort !== activePort) return false;
          const liveSerial = getLiveSerialMaps(ctx).byKey.get(peer.instanceKey);
          if (liveSerial) {
            const livePort = parseSerialAdbPort(liveSerial);
            if (livePort > 0 && livePort !== activePort) return false;
          }
          if (ctx.onlineInstanceKeys.has(peer.instanceKey)) return true;
          return Boolean(
            peerWin && peerWin.pid !== winOnLaunch?.pid && peerWin.listeningPorts.length === 0,
          );
        }));
    const validWinPorts = (winOnLaunch?.listeningPorts ?? []).filter(
      (p) => p >= 5000 && p <= 65535 && p !== 5037 && p !== 18767,
    );
    const isPortOwnedOrSharedByPeer = (p: number): boolean => {
      if (p <= 0) return true;
      if (
        allSaved.some(
          (other) =>
            !isSyntheticIpPortInstanceKey(other.instanceKey) &&
            other.instanceKey !== existing.instanceKey &&
            other.adbPort === p,
        )
      ) {
        return true;
      }
      return confEntriesForCheck.some(
        (c) => c.instanceKey !== existing.instanceKey && matchesConfEntryPort(c, p),
      );
    };
    const confPortSafe =
      confConfiguredPort > 0 &&
      confConfiguredPort !== activePort &&
      !isPortOwnedOrSharedByPeer(confConfiguredPort)
        ? [confConfiguredPort]
        : [];
    const existingPortSafe =
      existing.adbPort > 0 &&
      existing.adbPort !== activePort &&
      !isPortOwnedOrSharedByPeer(existing.adbPort)
        ? [existing.adbPort]
        : [];
    const derivedPortSafe =
      validDerivedPort > 0 &&
      validDerivedPort !== activePort &&
      !isPortOwnedOrSharedByPeer(validDerivedPort)
        ? [validDerivedPort]
        : [];
    const probePorts = (
      activeShared
        ? [
            ...new Set([
              ...validWinPorts,
              ...derivedPortSafe,
              ...confPortSafe,
              ...existingPortSafe,
              ...(!peerOnlineOnActivePort ? [activePort] : []),
            ]),
          ]
        : [
            ...new Set([
              activePort,
              ...confPortSafe,
              ...existingPortSafe,
              ...derivedPortSafe,
              ...validWinPorts,
            ]),
          ]
    ).filter((p) => p >= 5000 && p <= 65535 && p !== 5037 && p !== 18767);
    let anyOpenPort = false;
    let cachedDevicesRaw: string | null = null;
    const readCachedDevices = async (): Promise<string> => {
      if (cachedDevicesRaw !== null) return cachedDevicesRaw;
      cachedDevicesRaw = await execProc(adbPath, ['devices'], { timeoutMs: 4000, signal })
        .then((b) => b.toString('utf8'))
        .catch(() => '');
      return cachedDevicesRaw;
    };
    const reachableProbePorts: number[] = [];
    let readySerialFound = false;
    for (const candidatePort of probePorts) {
      if (activeShared && !winOnLaunch) break;
      const tcpOpen = await checkPort(candidatePort);
      let emuHitSerial: string | null = null;
      if (!tcpOpen) {
        const emuHit = parseAdbDevicesOutput(await readCachedDevices()).find(
          (d) => !d.isLoopback && d.port === candidatePort && d.state === 'device',
        );
        if (!emuHit) continue;
        emuHitSerial = emuHit.serial;
      }
      anyOpenPort = true;
      reachableProbePorts.push(candidatePort);
      const loopbackSerial = `127.0.0.1:${candidatePort}`;
      let readySerial: string | null = emuHitSerial;
      try {
        if (!readySerial && tcpOpen) {
          const connOut = (
            await execProc(adbPath, ['connect', loopbackSerial], { timeoutMs: 5000, signal })
          )
            .toString('utf8')
            .toLowerCase();
          if (!connOut.includes('offline') && !connOut.includes('cannot connect')) {
            const stateOut = await execProc(adbPath, ['-s', loopbackSerial, 'get-state'], {
              timeoutMs: 3500,
              signal,
            })
              .then((b) => b.toString('utf8').trim().toLowerCase())
              .catch(() => '');
            if (stateOut === 'device') {
              readySerial = loopbackSerial;
            }
          }
          if (!readySerial) {
            const emuHit = parseAdbDevicesOutput(await readCachedDevices()).find(
              (d) => !d.isLoopback && d.port === candidatePort && d.state === 'device',
            );
            if (emuHit) readySerial = emuHit.serial;
          }
        }
        if (!readySerial) continue;
        readySerialFound = true;
        const bootOut = (
          await execProc(adbPath, ['-s', readySerial, 'shell', 'getprop', 'sys.boot_completed'], {
            timeoutMs: 4000,
            signal,
          })
        )
          .toString('utf8')
          .trim();
        consecutiveAdbFails = 0;
        if (bootOut === '1') {
          if (activeShared || candidatePort !== activePort) {
            const guestSdk = await readGuestSdkVersion(ctx, readySerial, signal).catch(() => null);
            if (guestSdk !== null && !matchesInstanceSdk(existing.instanceKey, guestSdk)) {
              continue;
            }
          }
          activePort = candidatePort;
          const serialMaps = getLiveSerialMaps(ctx);
          serialMaps.byPort.set(candidatePort, readySerial);
          serialMaps.byKey.set(existing.instanceKey, readySerial);
          await abortableWait(800, signal);
          await lockPortraitOrientation(ctx, readySerial, signal);
          const refreshed =
            (await refreshSingleOnlineInstance(
              ctx,
              existing,
              candidatePort,
              signal,
              readySerial,
            ).catch(() => null)) ??
            (await discoverInstances(ctx)).instances.find((i) => i.id === instanceId);
          if (refreshed?.online) return refreshed;
        }
      } catch {
        consecutiveAdbFails++;
        if (consecutiveAdbFails >= 3) {
          consecutiveAdbFails = 0;
          const serialMaps = getLiveSerialMaps(ctx);
          if (!readySerial) serialMaps.byPort.delete(candidatePort);
          await recoverAdbSerial(ctx, adbPath, readySerial ?? loopbackSerial, signal).catch(
            () => null,
          );
        }
      }
    }
    if (!readySerialFound && reachableProbePorts.length > 0) {
      const recoverPort =
        reachableProbePorts.includes(activePort) && (!activeShared || !peerOnlineOnActivePort)
          ? activePort
          : reachableProbePorts[0];
      if (recoverPort && (!activeShared || !peerOnlineOnActivePort || recoverPort !== activePort)) {
        consecutiveAdbFails++;
        if (consecutiveAdbFails >= 2) {
          consecutiveAdbFails = 0;
          getLiveSerialMaps(ctx).byPort.delete(recoverPort);
          await recoverAdbSerial(ctx, adbPath, `127.0.0.1:${recoverPort}`, signal).catch(
            () => null,
          );
        }
      }
    }
    if (anyOpenPort && activeShared && !winOnLaunch) {
      await abortableWait(1400, signal);
      continue;
    }
    await abortableWait(1400, signal);
  }
  throw errBs(
    'BLUESTACKS_LAUNCH_TIMEOUT',
    `蓝蝶窗口 ${bluestacksDisplayTitle(existing)} 启动等待超时（120s），请检查多开器状态`,
    504,
  );
}
export async function closeInstance(ctx: DeviceRuntimeContext, instanceId: string): Promise<void> {
  const existing = await requireSavedInstance(ctx, instanceId),
    safeKey = existing.instanceKey.replace(/[^A-Za-z0-9_.-]/g, '');
  if (!safeKey) return;
  const queryWins = () => queryRunningWinsSnapshot(ctx);
  const checkPort = ctx.isTcpPortOpenOverride ?? isTcpPortOpen;
  const execProc = ctx.runProcOverride ?? runProcess;
  const runtimeCfg = await resolveRuntimeConfig(ctx);
  const adbPath = ctx.adbPathOverride ?? runtimeCfg.adbPath;
  const serialMaps = getLiveSerialMaps(ctx);
  const liveSerial = serialMaps.byKey.get(existing.instanceKey) ?? existing.serial;
  const parsedLivePort = parseSerialAdbPort(liveSerial);
  const livePort = parsedLivePort > 0 ? parsedLivePort : existing.adbPort;
  const [sharedSavedPort, sharedLivePort, runningWins, runningProc] = await Promise.all([
    hasSharedPort(ctx, existing.adbPort, runtimeCfg.effectiveConfPath),
    livePort !== existing.adbPort
      ? hasSharedPort(ctx, livePort, runtimeCfg.effectiveConfPath)
      : Promise.resolve(false),
    queryWins(),
    readRunningProcSnapshot(ctx),
  ]);
  const sharedPort = sharedSavedPort || sharedLivePort;
  const closePidHint = buildPidHint(runningProc, existing.instanceKey);
  const matchedWin = matchWinForInstance(
    runningWins,
    { ...existing, adbPort: livePort },
    sharedPort,
    closePidHint,
  );
  const ownsLivePort =
    (await checkPort(livePort)) &&
    (!sharedPort || matchedWin !== null || ctx.onlineInstanceKeys.has(existing.instanceKey));
  if (process.platform === 'win32') {
    const closeTargets: Array<{ pid: number; hwnd?: string | undefined }> = [];
    const seenPids = new Set<number>();
    const addTarget = (t: { pid: number; hwnd?: string | undefined }) => {
      if (t.pid > 0 && !seenPids.has(t.pid)) {
        seenPids.add(t.pid);
        closeTargets.push(t);
      }
    };
    if (matchedWin) addTarget({ pid: matchedWin.pid, hwnd: matchedWin.hwnd });
    for (const pid of runningProc.pidByKey.get(safeKey) ?? []) addTarget({ pid });
    if (closeTargets.length === 0 && !sharedPort && livePort > 0) {
      const portWin = runningWins.find(
        (w) => !closePidHint.otherInstancePids.has(w.pid) && w.listeningPorts.includes(livePort),
      );
      if (portWin) addTarget({ pid: portWin.pid, hwnd: portWin.hwnd });
    }
    if (closeTargets.length > 0) await closeBlueStacksPids(undefined, closeTargets);
  }
  if (adbPath && ownsLivePort && /^(?:127\.0\.0\.1|localhost):\d+$/i.test(liveSerial))
    await execProc(adbPath, ['disconnect', liveSerial], { timeoutMs: 1500 }).catch(() => null);
  const wasHyperVEmu = /^emulator-/i.test(liveSerial);
  if (
    livePort > 0 &&
    (ownsLivePort ||
      (wasHyperVEmu &&
        (!sharedPort || matchedWin !== null || ctx.onlineInstanceKeys.has(existing.instanceKey))))
  ) {
    serialMaps.byPort.delete(livePort);
  }
  ctx.onlineInstanceKeys.delete(existing.instanceKey);
  ctx.recentOnlinePreservations?.delete(existing.instanceKey);
  serialMaps.byKey.delete(existing.instanceKey);
}
export async function showInstance(
  ctx: DeviceRuntimeContext,
  instanceId: string,
): Promise<boolean> {
  const existing = await requireSavedInstance(ctx, instanceId);
  const queryWins = () => queryRunningWinsSnapshot(ctx);
  const runtimeCfg = await resolveRuntimeConfig(ctx);
  const [sharedPort, runningWins, runningProc] = await Promise.all([
    hasSharedPort(ctx, existing.adbPort, runtimeCfg.effectiveConfPath),
    queryWins(),
    readRunningProcSnapshot(ctx),
  ]);
  const matched = matchWinForInstance(
    runningWins,
    existing,
    sharedPort,
    buildPidHint(runningProc, existing.instanceKey),
  );
  if (!matched)
    throw errBs(
      'BLUESTACKS_WINDOW_NOT_FOUND',
      `未找到运行中的蓝蝶窗口 ${bluestacksDisplayTitle(existing)}，请先启动模拟器`,
      404,
    );
  return focusBlueStacksWindow(undefined, matched.hwnd, matched.pid);
}
export async function arrangeWindows(
  ctx: DeviceRuntimeContext,
  instanceIds?: readonly string[],
  options: {
    columns?: number;
    gap?: number;
    monitorBounds?: { left: number; top: number; width: number; height: number };
  } = {},
): Promise<number> {
  const queryWins = () => queryRunningWinsSnapshot(ctx);
  const [allInstances, runtimeCfg, wins, runningProc] = await Promise.all([
    ctx.repo.listInstances([...ctx.onlineInstanceKeys]),
    resolveRuntimeConfig(ctx),
    queryWins(),
    readRunningProcSnapshot(ctx),
  ]);
  const targetInstances =
    instanceIds && instanceIds.length > 0
      ? allInstances.filter((i) => instanceIds.includes(i.id))
      : allInstances.filter((i) => i.online);
  const matchedItems: Array<{ hwnd: string; pid: number }> = [];
  const usedPids = new Set<number>();
  for (const inst of targetInstances) {
    const sharedPort = await hasSharedPort(ctx, inst.adbPort, runtimeCfg.effectiveConfPath);
    const m = matchWinForInstance(
      wins,
      inst,
      sharedPort,
      buildPidHint(runningProc, inst.instanceKey),
    );
    if (m && !usedPids.has(m.pid)) {
      usedPids.add(m.pid);
      matchedItems.push({ hwnd: m.hwnd, pid: m.pid });
    }
  }
  if (matchedItems.length === 0) {
    return !instanceIds || instanceIds.length === 0
      ? arrangeBlueStacksWindows(
          undefined,
          wins.map((w) => ({ hwnd: w.hwnd, pid: w.pid })),
          options,
        )
      : 0;
  }
  return arrangeBlueStacksWindows(undefined, matchedItems, options);
}
export async function installFbLiteApk(
  ctx: DeviceRuntimeContext,
  instanceId: string,
  explicitApkPath?: string,
  signal?: AbortSignal,
): Promise<BluestacksInstance> {
  const cleanExplicit = normalizeLocalPathInput(explicitApkPath);
  const runtimeCfg = await resolveRuntimeConfig(ctx);
  const apkPath = cleanExplicit || runtimeCfg.effectiveApkPath;
  if (!isValidApkFile(apkPath)) {
    const hint = cleanExplicit || runtimeCfg.config.apkPath;
    throw errBs(
      'BLUESTACKS_APK_NOT_FOUND',
      hint
        ? `FB Lite APK 路径无效或文件不存在：${hint}`
        : '未找到 FB Lite APK 安装包，请在蓝蝶路径设置中指定 .apk 文件路径',
    );
  }
  const inst = (await discoverInstances(ctx)).instances.find((i) => i.id === instanceId) ?? null;
  if (!inst || !inst.online) throw errBs('BLUESTACKS_OFFLINE', '模拟器未在线，请先启动蓝蝶窗口');
  const runInstall = () => adb(ctx, inst.serial, ['install', '-r', '-g', apkPath], 120_000, signal);
  try {
    await runInstall();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (signal?.aborted || msg === 'TASK_STOPPED' || /INSTALL_FAILED_/i.test(msg)) throw err;
    if (/TIMEOUT|offline|not found|closed|broken pipe/i.test(msg)) {
      const { adbPath } = runtimeCfg;
      if (adbPath) await recoverAdbSerial(ctx, adbPath, inst.serial, signal).catch(() => null);
      await abortableWait(600, signal);
      await runInstall();
    } else {
      throw err;
    }
  }
  ctx.litePackageCache.delete(inst.serial);
  if (!(await hasFbLiteInstalled(ctx, inst.serial, true, signal)))
    throw errBs('BLUESTACKS_APK_INSTALL_FAILED', 'FB Lite APK 安装后未检测到应用包', 500);
  await grantFbLiteMediaPerms(ctx, inst.serial, signal);
  return await ctx.repo.saveInspectionResult({
    id: inst.id,
    fbLiteInstalled: true,
    accountState: inst.accountState === 'missing-app' ? 'unknown' : inst.accountState,
    fbLiteVersion: await readFbLiteVersion(ctx, inst.serial, signal),
  });
}
