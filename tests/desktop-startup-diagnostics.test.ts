import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserServiceMatrixSnapshot } from '../src/shared/plugin-sdk.js';
import {
  StartupStageTracker,
  appendStartupDiagnosticLog,
  classifyStartupFailure,
  superviseControllerStartup,
  type SupervisedControllerHandle,
} from '../src/infrastructure/startup-diagnostics.js';
import { classifyServiceReadinessState } from '../plugins/post-exporter/ui/use-library-live-sync.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

function createFakeControllerProcess() {
  const msgListeners: Array<(msg: unknown) => void> = [];
  const stderrListeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(code: number | null) => void> = [];
  let killed = false;
  let exited = false;

  const handle: SupervisedControllerHandle = {
    onMessage: (fn) => msgListeners.push(fn),
    onStderr: (fn) => stderrListeners.push(fn),
    onExit: (fn) => exitListeners.push(fn),
    kill: () => {
      killed = true;
      if (!exited) {
        exited = true;
        for (const fn of exitListeners) fn(null);
      }
    },
  };

  return {
    handle,
    emitMessage: (msg: unknown) => {
      for (const fn of msgListeners) fn(msg);
    },
    emitStderr: (text: string) => {
      for (const fn of stderrListeners) fn(text);
    },
    emitExit: (code: number | null) => {
      if (exited) return;
      exited = true;
      for (const fn of exitListeners) fn(code);
    },
    wasKilled: () => killed,
  };
}

describe('Phase 2 Module D: Desktop startup diagnostics, failure taxonomy & readiness state', () => {
  it('D.1/D.2: normal cold start records stage timings, verifies HTTP readiness before reporting ready, and writes startup-diagnostics.jsonl', async () => {
    const dataDir = makeTempDir('wb-d1-cold-');
    const proc = createFakeControllerProcess();
    const stagesSeen: string[] = [];
    let verifiedOrigin = '';

    const promise = superviseControllerStartup(proc.handle, {
      initialTimeoutMs: 500,
      stageProgressTimeoutMs: 500,
      onStage: (s) => stagesSeen.push(s),
      verifyOriginReady: async (origin) => {
        verifiedOrigin = origin;
        return true;
      },
    });

    const tracker = new StartupStageTracker((msg) => proc.emitMessage(msg));
    tracker.enterStage('extension_sync');
    tracker.enterStage('config_load');
    tracker.enterStage('port_bind');
    tracker.enterStage('sqlite_open');
    tracker.enterStage('bridge_listen');
    tracker.enterStage('plugin_load');
    proc.emitMessage({ type: 'READY', origin: 'http://127.0.0.1:18799' });

    const res = await promise;
    expect(res.ok).toBe(true);
    expect(res.origin).toBe('http://127.0.0.1:18799');
    expect(verifiedOrigin).toBe('http://127.0.0.1:18799');
    expect(res.summary.category).toBeNull();
    expect(res.summary.lastStage).toBe('ready');
    expect(stagesSeen).toEqual([
      'extension_sync',
      'config_load',
      'port_bind',
      'sqlite_open',
      'bridge_listen',
      'plugin_load',
    ]);
    expect(proc.wasKilled()).toBe(false);

    await appendStartupDiagnosticLog(dataDir, res.summary);
    const logPath = path.join(dataDir, 'logs', 'startup-diagnostics.jsonl');
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as { ok?: boolean; lastStage?: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.lastStage).toBe('ready');
  });

  it('D.2: distinguishes silent hang (before first signal), continuous progress survival, plugin_load hang, port conflict, premature crash, existing busy DB, and post-timeout clean recovery', async () => {
    const dataDir = makeTempDir('wb-d2-faults-');

    // 1. Silent hang before first signal -> SILENT_HANG + child cleanly killed
    const silentProc = createFakeControllerProcess();
    const silentRes = await superviseControllerStartup(silentProc.handle, {
      initialTimeoutMs: 60,
      stageProgressTimeoutMs: 80,
    });
    expect(silentRes.ok).toBe(false);
    expect(silentRes.summary.category).toBe('SILENT_HANG');
    expect(silentRes.summary.lastStage).toBe('spawn');
    expect(silentProc.wasKilled()).toBe(true);
    await appendStartupDiagnosticLog(dataDir, silentRes.summary);

    // 2. Post-timeout clean restart in the same dataDir succeeds cleanly!
    const recoveryProc = createFakeControllerProcess();
    const recPromise = superviseControllerStartup(recoveryProc.handle, {
      initialTimeoutMs: 120,
      stageProgressTimeoutMs: 120,
    });
    recoveryProc.emitMessage({ type: 'STARTUP_STAGE', stage: 'sqlite_open', elapsedMs: 15 });
    recoveryProc.emitMessage({ type: 'READY', origin: 'http://127.0.0.1:18798' });
    const recRes = await recPromise;
    expect(recRes.ok).toBe(true);
    expect(recRes.origin).toBe('http://127.0.0.1:18798');
    expect(recoveryProc.wasKilled()).toBe(false);

    // 3. Continuous real STARTUP_PROGRESS survives longer than initialTimeoutMs without fake timers
    const progProc = createFakeControllerProcess();
    const seenProgress: Array<[number, number]> = [];
    const progPromise = superviseControllerStartup(progProc.handle, {
      initialTimeoutMs: 70,
      stageProgressTimeoutMs: 120,
      onProgress: (c, t) => seenProgress.push([c, t]),
    });
    setTimeout(
      () => progProc.emitMessage({ type: 'STARTUP_PROGRESS', completed: 1, total: 3 }),
      30,
    );
    setTimeout(
      () => progProc.emitMessage({ type: 'STARTUP_PROGRESS', completed: 2, total: 3 }),
      75,
    );
    setTimeout(
      () => progProc.emitMessage({ type: 'READY', origin: 'http://127.0.0.1:18797' }),
      115,
    );
    const progRes = await progPromise;
    expect(progRes.ok).toBe(true);
    expect(seenProgress).toEqual([
      [1, 3],
      [2, 3],
    ]);

    // 4. Hang inside plugin_load -> classified specifically as PLUGIN_LOAD_SLOW + kills ONLY own child
    const slowPluginProc = createFakeControllerProcess();
    const slowPluginPromise = superviseControllerStartup(slowPluginProc.handle, {
      initialTimeoutMs: 60,
      stageProgressTimeoutMs: 70,
    });
    slowPluginProc.emitMessage({ type: 'STARTUP_STAGE', stage: 'plugin_load', elapsedMs: 20 });
    const slowPluginRes = await slowPluginPromise;
    expect(slowPluginRes.ok).toBe(false);
    expect(slowPluginRes.summary.category).toBe('PLUGIN_LOAD_SLOW');
    expect(slowPluginProc.wasKilled()).toBe(true);

    // 5. Port conflict -> PORT_CONFLICT and NEVER calls kill() on external serving instance
    const portProc = createFakeControllerProcess();
    const portPromise = superviseControllerStartup(portProc.handle, { initialTimeoutMs: 300 });
    portProc.emitStderr('Error: listen EADDRINUSE: address already in use 127.0.0.1:18767');
    portProc.emitExit(1);
    const portRes = await portPromise;
    expect(portRes.ok).toBe(false);
    expect(portRes.summary.category).toBe('PORT_CONFLICT');
    expect(portProc.wasKilled()).toBe(false);

    // 6. Premature exit -> PREMATURE_EXIT
    const crashProc = createFakeControllerProcess();
    const crashPromise = superviseControllerStartup(crashProc.handle, { initialTimeoutMs: 300 });
    crashProc.emitMessage({ type: 'STARTUP_STAGE', stage: 'bridge_listen', elapsedMs: 10 });
    crashProc.emitExit(137);
    const crashRes = await crashPromise;
    expect(crashRes.ok).toBe(false);
    expect(crashRes.summary.category).toBe('PREMATURE_EXIT');
    expect(crashRes.summary.lastStage).toBe('bridge_listen');

    // 7. Existing busy DB & DB version too new taxonomy
    expect(
      classifyStartupFailure({
        timedOut: false,
        exitCode: 1,
        lastStage: 'sqlite_open',
        receivedAnySignal: true,
        stderrDiagnostics: 'SqliteError: SQLITE_BUSY: database is locked',
      }).category,
    ).toBe('EXISTING_INSTANCE_BUSY');
    expect(
      classifyStartupFailure({
        timedOut: false,
        exitCode: 1,
        lastStage: 'sqlite_open',
        receivedAnySignal: true,
        stderrDiagnostics: 'DATABASE_VERSION_TOO_NEW',
      }).category,
    ).toBe('DATABASE_VERSION_TOO_NEW');
  });

  it('D.3: classifyServiceReadinessState distinguishes probing, unauthorized, offline, and ready', () => {
    expect(classifyServiceReadinessState(null, 'authorized')).toBe('probing');
    expect(classifyServiceReadinessState(null, 'unauthorized')).toBe('unauthorized');

    const probingSnap: BrowserServiceMatrixSnapshot = {
      updatedAtMs: 1,
      browsers: [
        {
          profileId: 'p1',
          name: 'P1',
          online: true,
          services: {
            'ai-studio': { enabled: true, status: 'checking' },
          },
        },
      ],
    } as unknown as BrowserServiceMatrixSnapshot;
    expect(classifyServiceReadinessState(probingSnap, 'authorized')).toBe('probing');

    const offlineSnap: BrowserServiceMatrixSnapshot = {
      updatedAtMs: 2,
      browsers: [
        {
          profileId: 'p1',
          name: 'P1',
          online: false,
          services: {
            'ai-studio': { enabled: true, status: 'offline' },
          },
        },
      ],
    } as unknown as BrowserServiceMatrixSnapshot;
    expect(classifyServiceReadinessState(offlineSnap, 'authorized')).toBe('offline');

    const readySnap: BrowserServiceMatrixSnapshot = {
      updatedAtMs: 3,
      browsers: [
        {
          profileId: 'p1',
          name: 'P1',
          online: true,
          services: {
            'ai-studio': { enabled: true, status: 'ready' },
          },
        },
      ],
    } as unknown as BrowserServiceMatrixSnapshot;
    expect(classifyServiceReadinessState(readySnap, 'authorized')).toBe('ready');
    expect(classifyServiceReadinessState(readySnap, 'unauthorized')).toBe('unauthorized');
  });
});
