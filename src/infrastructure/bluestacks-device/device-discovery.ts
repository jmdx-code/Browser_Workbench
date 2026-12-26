import { readFileSync } from 'node:fs';
import {
  isSyntheticIpPortInstanceKey,
  type BluestacksInstance,
  type BluestacksRuntimeConfig,
} from '../../shared/bluestacks.js';
import { devDiag } from '../../shared/dev-diagnostics.js';
import type { DiscoveredInstanceRecord } from '../bluestacks-store.js';
import {
  queryRunningBlueStacksWindows,
  type BlueStacksRunningWindow,
  type RunProcessFn,
} from '../bluestacks-win32.js';
import {
  type DeviceRuntimeContext,
  type RunningHdPlayerSnapshot,
  getLiveSerialMaps,
  matchesInstanceSdk,
  probeFbLiteInstalled,
  readFbLiteVersion,
  readGuestSdkVersion,
  readLiveScreenSize,
  readRunningHdPlayerInstances,
  resolveRuntimeConfig,
} from './device-runtime-and-adb.js';
import {
  checkTcpPortsBatched,
  isTcpPortOpen,
  parseBluestacksConfContent,
  runProcess,
} from './runner-helpers.js';

interface ConfCandidate {
  instanceKey: string;
  displayName: string;
  configuredPort: number;
  statusPort: number | null;
  fbWidth: number;
  fbHeight: number;
  fromConf: boolean;
}

interface ParsedAdbDevice {
  serial: string;
  state: string;
  port: number | null;
  isLoopback: boolean;
}

interface LiveSerialMeta {
  port: number;
  serial: string;
  installed: boolean | null;
  size: { width: number; height: number };
  sizeMeasured: boolean;
  sdk: number | null;
  version: string | null;
}

const IGNORED_LISTENING_PORTS = new Set([5037, 18767]);
const matchesCandidatePort = (
  c: Pick<ConfCandidate, 'configuredPort' | 'statusPort'>,
  port: number,
): boolean =>
  c.configuredPort === port ||
  (c.statusPort === port && (c.statusPort !== 5555 || c.configuredPort === 5555));
const isCandidatePort = (port: number): boolean =>
  Number.isInteger(port) && port >= 5000 && port <= 65535 && !IGNORED_LISTENING_PORTS.has(port);

const normTitle = (raw: string): string => raw.trim().toLowerCase();
const stripBsTitleSuffix = (raw: string): string =>
  normTitle(raw)
    .replace(/\s*-\s*bluestacks.*$/i, '')
    .trim();

export function parseAdbDevicesOutput(raw: string): ParsedAdbDevice[] {
  const out: ParsedAdbDevice[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices')) continue;
    const m = /^(\S+)\s+(\S+)(?:\s|$)/.exec(trimmed);
    if (!m?.[1] || !m[2]) continue;
    const serial = m[1];
    const state = m[2].toLowerCase();
    const loopbackMatch = /^(?:127\.0\.0\.1|localhost):(\d+)$/i.exec(serial);
    if (loopbackMatch?.[1]) {
      const port = Number(loopbackMatch[1]);
      out.push({
        serial,
        state,
        port: isCandidatePort(port) ? port : null,
        isLoopback: true,
      });
      continue;
    }
    const emuMatch = /^emulator-(\d+)$/i.exec(serial);
    if (emuMatch?.[1]) {
      const consolePort = Number(emuMatch[1]);
      const adbPort = consolePort % 2 === 0 ? consolePort + 1 : consolePort;
      out.push({
        serial,
        state,
        port: isCandidatePort(adbPort) ? adbPort : null,
        isLoopback: false,
      });
      continue;
    }
    out.push({ serial, state, port: null, isLoopback: false });
  }
  return out;
}

function buildPidToInstanceKey(runningProc: RunningHdPlayerSnapshot): Map<number, string> {
  const map = new Map<number, string>();
  for (const [key, pids] of runningProc.pidByKey.entries()) {
    for (const pid of pids) {
      if (Number.isFinite(pid) && pid > 0) map.set(pid, key);
    }
  }
  return map;
}

function buildWindowListeningPorts(
  runningWins: ReadonlyArray<BlueStacksRunningWindow>,
): Set<number> {
  const ports = new Set<number>();
  for (const w of runningWins) {
    for (const p of w.listeningPorts) {
      if (isCandidatePort(p)) ports.add(p);
    }
  }
  return ports;
}

const deriveNumericSuffixPort = (instanceKey: string): number | null => {
  const m = /_(\d+)$/.exec(instanceKey);
  if (!m?.[1]) return null;
  const port = 5555 + Number(m[1]) * 10;
  return isCandidatePort(port) ? port : null;
};

const isCandidateProcessRunning = (
  instanceKey: string,
  runningProc: RunningHdPlayerSnapshot,
  claimedKeys?: ReadonlySet<string>,
): boolean => {
  if (runningProc.keys.has(instanceKey)) return true;
  if (instanceKey.includes('_') || !runningProc.bareMasterRunning) return false;
  if (claimedKeys) {
    for (const k of claimedKeys) {
      if (!k.includes('_') && !runningProc.keys.has(k)) return false;
    }
  }
  return true;
};

const isWindowPortCompatible = (listeningPorts: readonly number[], port: number): boolean => {
  if (listeningPorts.length === 0 || listeningPorts.includes(port)) return true;
  return !listeningPorts.some((p) => p >= 5555 && (p - 5555) % 10 === 0);
};
function matchesWindowTitle(candidateDisplayName: string, winTitle: string): boolean {
  const dn = normTitle(candidateDisplayName);
  const wt = normTitle(winTitle);
  if (!dn || !wt) return false;
  if (dn === wt) return true;
  const dnStripped = stripBsTitleSuffix(candidateDisplayName);
  const wtStripped = stripBsTitleSuffix(winTitle);
  return Boolean(dnStripped && wtStripped && dnStripped === wtStripped);
}

function resolvePortOwner(
  port: number,
  meta: LiveSerialMeta,
  candidates: ReadonlyArray<ConfCandidate>,
  claimedKeys: ReadonlySet<string>,
  runningWins: ReadonlyArray<BlueStacksRunningWindow>,
  runningProc: RunningHdPlayerSnapshot,
  pidToKey: ReadonlyMap<number, string>,
  unclaimedLiveCount: number,
  maxTier: 3 | 4 = 4,
  liveMetaPorts: ReadonlySet<number> = new Set(),
): string | null {
  const unclaimed = candidates.filter((c) => !claimedKeys.has(c.instanceKey));
  if (unclaimed.length === 0) return null;

  const winsOnPort = runningWins.filter((w) => w.listeningPorts.includes(port));

  // Tier 1: Running HD-Player PID listening on this port -> `--instance <key>`
  for (const w of winsOnPort) {
    const key = pidToKey.get(w.pid);
    if (!key) continue;
    const hit = unclaimed.find((c) => c.instanceKey === key);
    if (hit) return hit.instanceKey;
  }

  // Tier 2: Running window listening on this port with matching title
  for (const w of winsOnPort) {
    const winOwnerKey = pidToKey.get(w.pid);
    const eligible = unclaimed.filter(
      (c) =>
        (!winOwnerKey || winOwnerKey === c.instanceKey) &&
        matchesInstanceSdk(c.instanceKey, meta.sdk),
    );
    const exact = eligible.filter((c) => normTitle(c.displayName) === normTitle(w.title));
    if (exact.length === 1 && exact[0]) return exact[0].instanceKey;
    const stripped = eligible.filter((c) => matchesWindowTitle(c.displayName, w.title));
    if (stripped.length === 1 && stripped[0]) return stripped[0].instanceKey;
  }

  // Tier 3: Configured / saved port match (both statusPort and configuredPort)
  const rawPortContenders = unclaimed.filter((c) => matchesCandidatePort(c, port));
  const hasLiveDriftedOwnPort = (c: ConfCandidate): boolean => {
    const derived = deriveNumericSuffixPort(c.instanceKey);
    if (!derived || derived === port || !liveMetaPorts.has(derived)) return false;
    if (port !== 5555 && rawPortContenders.length <= 1) return false;
    if (candidates.some((other) => matchesCandidatePort(other, derived))) {
      return false;
    }
    return !winsOnPort.some(
      (w) => pidToKey.get(w.pid) === c.instanceKey || matchesWindowTitle(c.displayName, w.title),
    );
  };
  const isWindowExplicitlyElsewhere = (c: ConfCandidate): boolean =>
    runningWins.some((w) => {
      const winOwnerKey = pidToKey.get(w.pid);
      if (winOwnerKey && winOwnerKey !== c.instanceKey) return false;
      const winForCandidate =
        winOwnerKey === c.instanceKey || matchesWindowTitle(c.displayName, w.title);
      return winForCandidate && w.listeningPorts.some((p) => p !== port && liveMetaPorts.has(p));
    });
  const portContenders = rawPortContenders.filter((c) => !hasLiveDriftedOwnPort(c));
  if (portContenders.length === 1 && portContenders[0]) {
    const sole = portContenders[0];
    const sdkCompatible = matchesInstanceSdk(sole.instanceKey, meta.sdk);
    const noHdPlayerAtAll =
      runningProc.queried &&
      !runningProc.hasOpaqueProcess &&
      runningProc.keys.size === 0 &&
      !runningProc.bareMasterRunning &&
      runningWins.length === 0;
    const soleWinMatched = runningWins.some((w) => {
      if (!matchesWindowTitle(sole.displayName, w.title)) return false;
      const winOwnerKey = pidToKey.get(w.pid);
      if (winOwnerKey && winOwnerKey !== sole.instanceKey) return false;
      if (!isWindowPortCompatible(w.listeningPorts, port)) return false;
      return (
        w.listeningPorts.includes(port) ||
        !runningProc.queried ||
        Boolean(runningProc.hasOpaqueProcess) ||
        isCandidateProcessRunning(sole.instanceKey, runningProc, claimedKeys) ||
        winOwnerKey === sole.instanceKey
      );
    });
    const hasRunningEvidence =
      isCandidateProcessRunning(sole.instanceKey, runningProc, claimedKeys) || soleWinMatched;
    const procMismatch =
      noHdPlayerAtAll ||
      (runningProc.queried &&
        !runningProc.hasOpaqueProcess &&
        (runningProc.keys.size > 0 || runningProc.bareMasterRunning) &&
        !hasRunningEvidence);
    const hasAnotherOwnerOnPortWindow = runningWins.some(
      (w) =>
        (w.listeningPorts.includes(port) || w.listeningPorts.length === 0) &&
        unclaimed.some(
          (other) =>
            other.instanceKey !== sole.instanceKey &&
            (w.listeningPorts.includes(port) ||
              other.statusPort === port ||
              other.configuredPort === port) &&
            matchesWindowTitle(other.displayName, w.title),
        ),
    );
    const conflictingWindow =
      (!soleWinMatched && hasAnotherOwnerOnPortWindow) || isWindowExplicitlyElsewhere(sole);
    if (sdkCompatible && !procMismatch && !conflictingWindow) return sole.instanceKey;
    return null;
  }
  if (portContenders.length > 1) {
    const titleMatched = portContenders.filter((c) =>
      runningWins.some((w) => {
        if (!matchesWindowTitle(c.displayName, w.title)) return false;
        const winOwnerKey = pidToKey.get(w.pid);
        if (winOwnerKey && winOwnerKey !== c.instanceKey) return false;
        return isWindowPortCompatible(w.listeningPorts, port);
      }),
    );
    const procReadableWithEntries =
      runningProc.queried &&
      !runningProc.hasOpaqueProcess &&
      (runningProc.keys.size > 0 || runningProc.bareMasterRunning);
    const sdkTitleMatched = titleMatched.filter((c) => matchesInstanceSdk(c.instanceKey, meta.sdk));
    if (sdkTitleMatched.length === 1 && sdkTitleMatched[0]) {
      const hit = sdkTitleMatched[0];
      if (
        !procReadableWithEntries ||
        isCandidateProcessRunning(hit.instanceKey, runningProc, claimedKeys)
      ) {
        return hit.instanceKey;
      }
    }
    if (
      titleMatched.length > 0 &&
      sdkTitleMatched.length === 0 &&
      meta.sdk !== null &&
      meta.sdk > 0
    ) {
      return null;
    }

    if (
      runningProc.queried &&
      !runningProc.hasOpaqueProcess &&
      !procReadableWithEntries &&
      sdkTitleMatched.length === 0
    ) {
      return null;
    }

    const activePool = sdkTitleMatched.length > 0 ? sdkTitleMatched : portContenders;
    const procFiltered = procReadableWithEntries
      ? activePool.filter((c) => isCandidateProcessRunning(c.instanceKey, runningProc, claimedKeys))
      : [];
    if (procReadableWithEntries && procFiltered.length === 0) {
      return null;
    }
    const afterProcPool = procFiltered.length > 0 ? procFiltered : activePool;
    if (procFiltered.length === 1 && procFiltered[0]) {
      const soleProc = procFiltered[0];
      if (!matchesInstanceSdk(soleProc.instanceKey, meta.sdk)) return null;
      if (isWindowExplicitlyElsewhere(soleProc)) return null;
      return soleProc.instanceKey;
    }

    const eligibleProcPool = afterProcPool.filter((c) => !isWindowExplicitlyElsewhere(c));
    if (eligibleProcPool.length === 0) return null;
    const sdkFiltered = eligibleProcPool.filter((c) => matchesInstanceSdk(c.instanceKey, meta.sdk));
    if (meta.sdk !== null && meta.sdk > 0 && sdkFiltered.length === 0) {
      return null;
    }
    const afterSdkPool = sdkFiltered.length > 0 ? sdkFiltered : eligibleProcPool;
    if (sdkFiltered.length === 1 && sdkFiltered[0]) return sdkFiltered[0].instanceKey;

    const sizeFiltered = meta.sizeMeasured
      ? afterSdkPool.filter((c) => c.fbWidth === meta.size.width && c.fbHeight === meta.size.height)
      : [];
    if (sizeFiltered.length === 1 && sizeFiltered[0]) return sizeFiltered[0].instanceKey;

    return null;
  }

  if (maxTier < 4) return null;

  // Tier 4: Port-drift recovery via BlueStacks N=(port-5555)/10 suffix or sole running proc
  const noHdPlayerAtAll =
    runningProc.queried &&
    !runningProc.hasOpaqueProcess &&
    runningProc.keys.size === 0 &&
    !runningProc.bareMasterRunning &&
    runningWins.length === 0;
  const matchesTier4Window = (c: ConfCandidate, w: BlueStacksRunningWindow): boolean => {
    if (!matchesWindowTitle(c.displayName, w.title)) return false;
    const winOwnerKey = pidToKey.get(w.pid);
    if (winOwnerKey && winOwnerKey !== c.instanceKey) return false;
    if (!isWindowPortCompatible(w.listeningPorts, port)) return false;
    if (
      runningProc.queried &&
      !runningProc.hasOpaqueProcess &&
      (runningProc.keys.size > 0 || runningProc.bareMasterRunning) &&
      !isCandidateProcessRunning(c.instanceKey, runningProc, claimedKeys)
    ) {
      return false;
    }
    return true;
  };
  if (!noHdPlayerAtAll && port >= 5565 && (port - 5555) % 10 === 0) {
    const suffix = String((port - 5555) / 10);
    const suffixMatches = unclaimed.filter((c) => c.instanceKey.endsWith(`_${suffix}`));
    if (suffixMatches.length > 0) {
      const runningHits = suffixMatches.filter(
        (c) =>
          isCandidateProcessRunning(c.instanceKey, runningProc, claimedKeys) &&
          matchesInstanceSdk(c.instanceKey, meta.sdk),
      );
      if (runningHits.length === 1 && runningHits[0]) return runningHits[0].instanceKey;
      const titleHits = suffixMatches.filter(
        (c) =>
          runningWins.some((w) => matchesTier4Window(c, w)) &&
          matchesInstanceSdk(c.instanceKey, meta.sdk),
      );
      if (titleHits.length === 1 && titleHits[0]) return titleHits[0].instanceKey;
      if (!runningProc.queried || runningProc.hasOpaqueProcess) {
        const sdkHits = suffixMatches.filter((c) => matchesInstanceSdk(c.instanceKey, meta.sdk));
        if (sdkHits.length === 1 && sdkHits[0]) return sdkHits[0].instanceKey;
      }
    }
  }
  if (
    unclaimedLiveCount === 1 &&
    runningProc.queried &&
    (runningProc.keys.size > 0 || runningProc.bareMasterRunning)
  ) {
    const runningUnclaimed = unclaimed.filter(
      (c) =>
        isCandidateProcessRunning(c.instanceKey, runningProc, claimedKeys) &&
        matchesInstanceSdk(c.instanceKey, meta.sdk) &&
        !runningWins.some((w) => {
          const winOwnerKey = pidToKey.get(w.pid);
          if (winOwnerKey && winOwnerKey !== c.instanceKey) return false;
          const forC = winOwnerKey === c.instanceKey || matchesWindowTitle(c.displayName, w.title);
          return (
            forC &&
            w.listeningPorts.some(
              (p) =>
                p !== port &&
                (liveMetaPorts.has(p) || (p >= 5555 && p <= 65535 && (p - 5555) % 10 === 0)),
            )
          );
        }),
    );
    if (runningUnclaimed.length === 1 && runningUnclaimed[0])
      return runningUnclaimed[0].instanceKey;
  }
  if (unclaimedLiveCount === 1 && runningWins.length > 0) {
    const titleUnclaimed = unclaimed.filter(
      (c) =>
        runningWins.some((w) => matchesTier4Window(c, w)) &&
        matchesInstanceSdk(c.instanceKey, meta.sdk),
    );
    if (titleUnclaimed.length === 1 && titleUnclaimed[0]) return titleUnclaimed[0].instanceKey;
  }

  return null;
}

async function healOfflineAndConnectOpenPorts(
  adbPath: string,
  execProc: RunProcessFn,
  initialDevices: ReadonlyArray<ParsedAdbDevice>,
  openPorts: ReadonlySet<number>,
): Promise<void> {
  const alreadyHealthyPorts = new Set<number>();
  const offlineToHeal: ParsedAdbDevice[] = [];
  let hasOfflineEmuTransport = false;
  for (const d of initialDevices) {
    if (!d.isLoopback) {
      if (d.port && d.state === 'offline') hasOfflineEmuTransport = true;
      continue;
    }
    if (!d.port) continue;
    if (d.state === 'device' && openPorts.has(d.port) && d.serial.startsWith('127.0.0.1:')) {
      alreadyHealthyPorts.add(d.port);
    } else if (d.state === 'offline' && openPorts.has(d.port)) {
      offlineToHeal.push(d);
    }
  }

  if (hasOfflineEmuTransport) {
    await execProc(adbPath, ['reconnect', 'offline'], { timeoutMs: 4000 }).catch(() => null);
  }
  for (const dead of offlineToHeal) {
    await execProc(adbPath, ['disconnect', dead.serial], { timeoutMs: 3000 }).catch(() => null);
  }

  const portsToConnect = [
    ...new Set([
      ...offlineToHeal.map((d) => d.port).filter((p): p is number => Boolean(p)),
      ...[...openPorts].filter((p) => !alreadyHealthyPorts.has(p)),
    ]),
  ];
  for (let i = 0; i < portsToConnect.length; i += 8) {
    const batch = portsToConnect.slice(i, i + 8);
    await Promise.all(
      batch.map((port) =>
        execProc(adbPath, ['connect', `127.0.0.1:${port}`], { timeoutMs: 5000 }).catch(() => null),
      ),
    );
  }
}

export async function runBluestacksDiscovery(
  ctx: DeviceRuntimeContext,
): Promise<{ instances: BluestacksInstance[]; config: BluestacksRuntimeConfig }> {
  if (ctx.discoveryInFlight) return ctx.discoveryInFlight;
  const runPromise = runBluestacksDiscoveryInner(ctx).finally(() => {
    if (ctx.discoveryInFlight === runPromise) ctx.discoveryInFlight = null;
  });
  ctx.discoveryInFlight = runPromise;
  return runPromise;
}

async function runBluestacksDiscoveryInner(
  ctx: DeviceRuntimeContext,
): Promise<{ instances: BluestacksInstance[]; config: BluestacksRuntimeConfig }> {
  const discoveryStartedAt = Date.now();
  const { config, adbPath: resolvedAdbPath, effectiveConfPath } = await resolveRuntimeConfig(ctx);
  const adbPath = ctx.adbPathOverride ?? resolvedAdbPath;
  const execProc = ctx.runProcOverride ?? runProcess;
  const checkPort = ctx.isTcpPortOpenOverride ?? isTcpPortOpen;
  const queryWindows =
    ctx.queryRunningWindowsOverride ??
    (ctx.runProcOverride || process.platform !== 'win32'
      ? async () => [] as BlueStacksRunningWindow[]
      : queryRunningBlueStacksWindows);
  const readRunningProc =
    ctx.readRunningHdPlayerOverride ??
    (ctx.runProcOverride || process.platform !== 'win32'
      ? async (): Promise<RunningHdPlayerSnapshot> => ({
          queried: false,
          keys: new Set<string>(),
          pidByKey: new Map<string, number[]>(),
          bareMasterRunning: false,
        })
      : readRunningHdPlayerInstances);

  let confEntries: ReturnType<typeof parseBluestacksConfContent> = [];
  if (effectiveConfPath) {
    try {
      confEntries = parseBluestacksConfContent(readFileSync(effectiveConfPath, 'utf8'));
    } catch {
      confEntries = [];
    }
  }

  const savedInstances = await ctx.repo.listInstances([]);
  const savedNamed = savedInstances.filter((i) => !isSyntheticIpPortInstanceKey(i.instanceKey));

  if (!adbPath) {
    const offlineItems: DiscoveredInstanceRecord[] = confEntries.map((e) => ({
      instanceKey: e.instanceKey,
      displayName: e.displayName,
      adbPort: e.configuredPort,
      fbWidth: e.fbWidth,
      fbHeight: e.fbHeight,
      online: false,
      fbLiteInstalled: null,
    }));
    ctx.onlineInstanceKeys = new Set();
    const instances =
      offlineItems.length > 0
        ? await ctx.repo.upsertDiscoveredInstances(offlineItems, {
            prunePhantoms: true,
            authoritativeNamedList: confEntries.length > 0,
          })
        : await ctx.repo.listInstances([]);
    return { instances, config };
  }

  const [runningWins, runningProc, initialDevicesBuf] = await Promise.all([
    queryWindows().catch(() => [] as BlueStacksRunningWindow[]),
    readRunningProc().catch((): RunningHdPlayerSnapshot => ({
      queried: false,
      keys: new Set(),
      pidByKey: new Map(),
      bareMasterRunning: false,
    })),
    execProc(adbPath, ['devices'], { timeoutMs: 6000 }).catch(() => Buffer.alloc(0)),
  ]);

  const initialDevices = parseAdbDevicesOutput(initialDevicesBuf.toString('utf8'));
  const pidToKey = buildPidToInstanceKey(runningProc);
  const runningWinPorts = buildWindowListeningPorts(runningWins);

  const candidates: ConfCandidate[] =
    confEntries.length > 0
      ? confEntries.map((e) => ({
          instanceKey: e.instanceKey,
          displayName: e.displayName,
          configuredPort: e.configuredPort,
          statusPort: e.statusPort,
          fbWidth: e.fbWidth,
          fbHeight: e.fbHeight,
          fromConf: true,
        }))
      : savedNamed.map((s) => ({
          instanceKey: s.instanceKey,
          displayName: s.displayName,
          configuredPort: s.adbPort,
          statusPort: s.adbPort,
          fbWidth: s.fbWidth,
          fbHeight: s.fbHeight,
          fromConf: false,
        }));

  // Prioritized TCP probing: active window ports, initial adb ports, running conf & drifted 5555+N*10 ports first.
  const priorityPortsSet = new Set<number>([...runningWinPorts]);
  for (const d of initialDevices)
    if (d.port && isCandidatePort(d.port)) priorityPortsSet.add(d.port);
  for (const c of candidates) {
    const derivedPort = deriveNumericSuffixPort(c.instanceKey);
    if (
      isCandidateProcessRunning(c.instanceKey, runningProc) ||
      runningWins.some((w) => matchesWindowTitle(c.displayName, w.title))
    ) {
      if (isCandidatePort(c.configuredPort)) priorityPortsSet.add(c.configuredPort);
      if (c.statusPort && isCandidatePort(c.statusPort)) priorityPortsSet.add(c.statusPort);
      if (derivedPort) priorityPortsSet.add(derivedPort);
    }
  }

  const allConfPorts = new Set<number>();
  for (const c of candidates) {
    if (isCandidatePort(c.configuredPort)) allConfPorts.add(c.configuredPort);
    if (c.statusPort && isCandidatePort(c.statusPort)) allConfPorts.add(c.statusPort);
    const derivedPort = deriveNumericSuffixPort(c.instanceKey);
    if (derivedPort && derivedPort !== c.configuredPort) allConfPorts.add(derivedPort);
  }
  const priorityPorts = [...priorityPortsSet];
  const secondaryPorts = [...allConfPorts].filter((p) => !priorityPortsSet.has(p));

  const openPorts = await checkTcpPortsBatched(priorityPorts, checkPort, {
    batchSize: 16,
    timeoutMs: 350,
  });
  const missedPriority = priorityPorts.filter((p) => !openPorts.has(p) && runningWinPorts.has(p));
  if (missedPriority.length > 0) {
    for (const p of await checkTcpPortsBatched(missedPriority, checkPort, {
      batchSize: 8,
      timeoutMs: 450,
    })) {
      openPorts.add(p);
    }
  }
  if (secondaryPorts.length > 0) {
    for (const p of await checkTcpPortsBatched(secondaryPorts, checkPort, {
      batchSize: 16,
      timeoutMs: 280,
    })) {
      openPorts.add(p);
    }
  }

  await healOfflineAndConnectOpenPorts(adbPath, execProc, initialDevices, openPorts);

  const freshDevicesRaw = (
    await execProc(adbPath, ['devices'], { timeoutMs: 6000 }).catch(() => Buffer.alloc(0))
  ).toString('utf8');
  const freshDevices = parseAdbDevicesOutput(freshDevicesRaw);

  let zombieDisconnectedCount = 0;
  const liveSerialByPort = new Map<number, string>();
  const loopbackSerialsByPort = new Map<number, string[]>();
  const serialsToDisconnect = new Set<string>();

  for (const d of freshDevices) {
    if (d.isLoopback) {
      if (!d.port) {
        serialsToDisconnect.add(d.serial);
        continue;
      }
      const portAlive = openPorts.has(d.port) || (await checkPort(d.port, 350).catch(() => false));
      if (portAlive) openPorts.add(d.port);
      if (!portAlive || d.state !== 'device') {
        serialsToDisconnect.add(d.serial);
        continue;
      }
      const aliases = loopbackSerialsByPort.get(d.port) ?? [];
      if (!aliases.includes(d.serial)) {
        aliases.push(d.serial);
        loopbackSerialsByPort.set(d.port, aliases);
      }
      const prev = liveSerialByPort.get(d.port);
      if (!prev || d.serial.startsWith('127.0.0.1:')) {
        liveSerialByPort.set(d.port, d.serial);
      }
      continue;
    }
    // Hyper-V / console `emulator-<evenPort>` transport support when no loopback serial holds the port.
    if (d.port && d.state === 'device' && !liveSerialByPort.has(d.port)) {
      liveSerialByPort.set(d.port, d.serial);
    }
  }

  for (const serial of serialsToDisconnect) {
    zombieDisconnectedCount++;
    await execProc(adbPath, ['disconnect', serial], { timeoutMs: 3000 }).catch(() => null);
  }

  // Sync live serial map before probing metadata so adb() uses fresh discovered transports.
  const preProbeMaps = getLiveSerialMaps(ctx);
  preProbeMaps.byPort.clear();
  for (const [port, serial] of liveSerialByPort.entries()) {
    preProbeMaps.byPort.set(port, serial);
  }

  // Probe live metadata with force=true to bypass 15s caches and catch frozen guest adbd transports.
  const metaByPort = new Map<number, LiveSerialMeta>();
  await Promise.all(
    [...liveSerialByPort.entries()].map(async ([port, serial]) => {
      const portMatches = candidates.filter(
        (c) => c.statusPort === port || c.configuredPort === port,
      );
      const confMatch = portMatches.length === 1 ? portMatches[0] : undefined;
      ctx.wmSizeCache.delete(serial);
      const [installed, size, sdk] = await Promise.all([
        probeFbLiteInstalled(ctx, serial, true),
        readLiveScreenSize(
          ctx,
          serial,
          confMatch?.fbWidth ?? 900,
          confMatch?.fbHeight ?? 1600,
          true,
        ),
        readGuestSdkVersion(ctx, serial),
      ]);
      const sizeMeasured = ctx.wmSizeCache.has(serial);
      if (installed === null && sdk === null) {
        const shellAlive = await execProc(adbPath, ['-s', serial, 'shell', 'echo', '_alive_'], {
          timeoutMs: 2000,
        })
          .then((b) => b.toString('utf8').includes('_alive_'))
          .catch(() => false);
        if (!shellAlive) {
          const deadLoopbacks = new Set<string>([
            ...(loopbackSerialsByPort.get(port) ?? []),
            ...(/^(?:127\.0\.0\.1|localhost):/i.test(serial) ? [serial] : []),
          ]);
          for (const deadSerial of deadLoopbacks) {
            zombieDisconnectedCount++;
            await execProc(adbPath, ['disconnect', deadSerial], { timeoutMs: 3000 }).catch(
              () => null,
            );
          }
          if (deadLoopbacks.size === 0) zombieDisconnectedCount++;
          return;
        }
      }
      const version = installed === true ? await readFbLiteVersion(ctx, serial) : null;
      metaByPort.set(port, { port, serial, installed, size, sizeMeasured, sdk, version });
    }),
  );

  // Deterministic 2-stage fixpoint resolution: Tiers 1-3 (PID/window/explicit port) first, then Tier 4 drift recovery.
  const claimedKeys = new Set<string>();
  const matchedMetaByKey = new Map<string, LiveSerialMeta>();
  const liveMetaPorts = new Set<number>(metaByPort.keys());
  const sortedPorts = [...metaByPort.keys()].sort((a, b) => a - b);
  let pendingMeta: LiveSerialMeta[] = sortedPorts
    .map((port) => metaByPort.get(port))
    .filter((m): m is LiveSerialMeta => Boolean(m));
  for (const stageMaxTier of [3, 4] as const) {
    let resolvedAny = true;
    while (resolvedAny && pendingMeta.length > 0) {
      resolvedAny = false;
      const stillUnmatched: LiveSerialMeta[] = [];
      for (const meta of pendingMeta) {
        const ownerKey = resolvePortOwner(
          meta.port,
          meta,
          candidates,
          claimedKeys,
          runningWins,
          runningProc,
          pidToKey,
          pendingMeta.length,
          stageMaxTier,
          liveMetaPorts,
        );
        if (ownerKey) {
          claimedKeys.add(ownerKey);
          matchedMetaByKey.set(ownerKey, meta);
          resolvedAny = true;
        } else {
          stillUnmatched.push(meta);
        }
      }
      pendingMeta = stillUnmatched;
    }
  }
  const unmatchedMeta = pendingMeta;

  const items: DiscoveredInstanceRecord[] = [];
  const onlineKeys = new Set<string>();
  const claimedPorts = new Set<number>();

  for (const entry of confEntries) {
    const matched = matchedMetaByKey.get(entry.instanceKey);
    const online = Boolean(matched);
    if (online && matched) {
      onlineKeys.add(entry.instanceKey);
      claimedPorts.add(matched.port);
    }
    const preferredPort =
      matched?.port ??
      (entry.statusPort &&
      entry.statusPort > 0 &&
      (entry.statusPort !== 5555 || entry.configuredPort === 5555)
        ? entry.statusPort
        : entry.configuredPort);
    items.push({
      instanceKey: entry.instanceKey,
      displayName: entry.displayName,
      adbPort: preferredPort,
      fbWidth: matched?.size.width ?? entry.fbWidth,
      fbHeight: matched?.size.height ?? entry.fbHeight,
      online,
      fbLiteInstalled: matched ? matched.installed : null,
      androidSdk: matched ? matched.sdk : null,
      fbLiteVersion: matched ? matched.version : null,
    });
  }

  // If confEntries was empty (broken/absent conf), update matched saved named DB rows too.
  if (confEntries.length === 0) {
    for (const saved of savedNamed) {
      const matched = matchedMetaByKey.get(saved.instanceKey);
      if (!matched) continue;
      onlineKeys.add(saved.instanceKey);
      claimedPorts.add(matched.port);
      items.push({
        instanceKey: saved.instanceKey,
        displayName: saved.displayName,
        adbPort: matched.port,
        fbWidth: matched.size.width,
        fbHeight: matched.size.height,
        online: true,
        fbLiteInstalled: matched.installed,
        androidSdk: matched.sdk,
        fbLiteVersion: matched.version,
      });
    }
  }

  const activePreservations: Array<{
    instanceKey: string;
    displayName: string;
    port: number;
    serial: string;
    at: number;
  }> = [];
  const preservedEntries = ctx.recentOnlinePreservations
    ? [...ctx.recentOnlinePreservations.values()]
    : [];
  const savedByKey = new Map(savedNamed.map((s) => [s.instanceKey, s]));
  for (const preserved of preservedEntries) {
    if (preserved.at < discoveryStartedAt) {
      ctx.recentOnlinePreservations?.delete(preserved.instanceKey);
      continue;
    }
    if (claimedKeys.has(preserved.instanceKey) || claimedPorts.has(preserved.port)) continue;
    activePreservations.push(preserved);
    onlineKeys.add(preserved.instanceKey);
    claimedKeys.add(preserved.instanceKey);
    claimedPorts.add(preserved.port);
    const savedFallback = savedByKey.get(preserved.instanceKey);
    const itemIdx = items.findIndex((item) => item.instanceKey === preserved.instanceKey);
    if (itemIdx >= 0 && items[itemIdx]) {
      const prev = items[itemIdx];
      items[itemIdx] = { ...prev, adbPort: preserved.port, online: true };
    } else {
      items.push({
        instanceKey: preserved.instanceKey,
        displayName: savedFallback?.displayName ?? preserved.displayName,
        adbPort: preserved.port,
        fbWidth: savedFallback?.fbWidth ?? 900,
        fbHeight: savedFallback?.fbHeight ?? 1600,
        online: true,
        fbLiteInstalled: savedFallback?.fbLiteInstalled ?? null,
      });
    }
  }

  // Never pollute DB with synthetic `127.0.0.1:<port>` rows when named instances are known
  // (from bluestacks.conf or prior saved named rows). Only surface synthetic rows as a standalone
  // ADB fallback when both confEntries and savedNamed are completely empty.
  const allowSyntheticRows = confEntries.length === 0 && savedNamed.length === 0;
  const unmatchedSerials: string[] = [];
  const ambiguousPorts: number[] = [];
  for (const meta of unmatchedMeta) {
    if (claimedPorts.has(meta.port)) continue;
    if (!allowSyntheticRows) {
      ambiguousPorts.push(meta.port);
      unmatchedSerials.push(`127.0.0.1:${meta.port}`);
      continue;
    }
    const canonicalKey = `127.0.0.1:${meta.port}`;
    onlineKeys.add(canonicalKey);
    unmatchedSerials.push(canonicalKey);
    items.push({
      instanceKey: canonicalKey,
      displayName: canonicalKey,
      adbPort: meta.port,
      fbWidth: meta.size.width,
      fbHeight: meta.size.height,
      online: true,
      fbLiteInstalled: meta.installed,
      androidSdk: meta.sdk,
      fbLiteVersion: meta.version,
    });
  }

  const signature = JSON.stringify({
    confCount: confEntries.length,
    online: [...onlineKeys].sort(),
    zombieDisconnectedCount,
    ambiguousPorts,
    confPathInvalid: Boolean(config.confPathInvalid),
  });
  if (
    ctx.lastDiscoverySignature !== signature ||
    zombieDisconnectedCount > 0 ||
    unmatchedSerials.length > 0 ||
    ambiguousPorts.length > 0 ||
    Boolean(config.confPathInvalid)
  ) {
    ctx.lastDiscoverySignature = signature;
    devDiag.emit('INFO', 'SYSTEM', 'BLUESTACKS_DISCOVERY_SUMMARY', {
      data: {
        effectiveConfPath,
        confPathInvalid: Boolean(config.confPathInvalid),
        confEntries: confEntries.length,
        runningWinCount: runningWins.length,
        runningProcKeys: runningProc.keys.size,
        openPortsCount: openPorts.size,
        onlineKeys: [...onlineKeys],
        zombieDisconnectedCount,
        unmatchedSerials,
        ambiguousPorts,
      },
    });
  }

  ctx.onlineInstanceKeys = onlineKeys;
  const serialMaps = getLiveSerialMaps(ctx);
  serialMaps.byPort.clear();
  for (const [port, meta] of metaByPort.entries()) {
    serialMaps.byPort.set(port, meta.serial);
  }
  serialMaps.byKey.clear();
  for (const [key, meta] of matchedMetaByKey.entries()) {
    serialMaps.byKey.set(key, meta.serial);
  }
  for (const meta of unmatchedMeta) {
    const canonicalKey = `127.0.0.1:${meta.port}`;
    if (onlineKeys.has(canonicalKey)) {
      serialMaps.byKey.set(canonicalKey, meta.serial);
    }
  }
  for (const preserved of activePreservations) {
    serialMaps.byKey.set(preserved.instanceKey, preserved.serial);
    serialMaps.byPort.set(preserved.port, preserved.serial);
  }
  const rawInstances =
    items.length > 0
      ? await ctx.repo.upsertDiscoveredInstances(items, {
          prunePhantoms: true,
          authoritativeNamedList: confEntries.length > 0,
        })
      : await ctx.repo.listInstances([...onlineKeys]);
  const instances = rawInstances.map((inst) => {
    const liveSerial = serialMaps.byKey.get(inst.instanceKey);
    return inst.online && liveSerial && liveSerial !== inst.serial
      ? { ...inst, serial: liveSerial }
      : inst;
  });
  return { instances, config };
}
