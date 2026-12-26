import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  BluestacksDeviceManager,
  parseBluestacksConfContent,
} from '../src/infrastructure/bluestacks-device-manager.js';
import { parseAdbDevicesOutput } from '../src/infrastructure/bluestacks-device/device-discovery.js';
import { resolveConfFilePath } from '../src/infrastructure/bluestacks-device/device-runtime-and-adb.js';
import { SqliteBluestacksRepository } from '../src/infrastructure/bluestacks-store.js';
import { sanitizeBluestacksForDiagnostic } from '../src/infrastructure/diagnostic-package.js';
import type { OcrRecognizer } from '../src/infrastructure/bluestacks-vision.js';
import {
  matchBlueStacksWindow,
  type BlueStacksRunningWindow,
} from '../src/infrastructure/bluestacks-win32.js';
import {
  DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
  isSyntheticIpPortInstanceKey,
  type BluestacksInstance,
  type BluestacksState,
} from '../src/shared/bluestacks.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';

const NOOP_OCR: OcrRecognizer = {
  recognizeBounds: async () => '',
  close: () => {},
};

async function createTempBsFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'bw-w16-bs-'));
  const installDir = path.join(dir, 'BlueStacks_nxt');
  await mkdir(installDir, { recursive: true });
  await writeFile(path.join(installDir, 'HD-Adb.exe'), 'stub-adb', 'utf8');
  await writeFile(path.join(installDir, 'HD-Player.exe'), 'stub-player', 'utf8');
  const dataDir = path.join(dir, 'BlueStacksData');
  await mkdir(dataDir, { recursive: true });
  const confPath = path.join(dataDir, 'bluestacks.conf');
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = await WorkspaceStore.open(dbPath);
  const db = new DatabaseSync(dbPath);
  return {
    dir,
    installDir,
    dataDir,
    confPath,
    store,
    db,
    cleanup: async () => {
      try {
        db.close();
      } catch {}
      try {
        await store.close();
      } catch {}
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

test('W16: resolveConfFilePath, BOM conf parsing, directory confPath & invalid confPath fallback', async () => {
  const fx = await createTempBsFixture();
  try {
    const bomConf = [
      '\uFEFFbst.instance.Pie64_133.display_name="1206-1-Myint Tun"',
      'bst.instance.Pie64_133.adb_port="6885"',
      'bst.instance.Pie64_133.status.adb_port="6885"',
      'bst.instance.Pie64_133.fb_width="900"',
      'bst.instance.Pie64_133.fb_height="1600"',
    ].join('\n');
    await writeFile(fx.confPath, bomConf, 'utf8');

    const parsed = parseBluestacksConfContent(bomConf);
    assert.equal(parsed[0]?.instanceKey, 'Pie64_133');
    assert.equal(parsed[0]?.displayName, '1206-1-Myint Tun');
    assert.equal(parsed[0]?.configuredPort, 6885);

    // Passing a folder instead of bluestacks.conf still resolves the file cleanly.
    assert.equal(resolveConfFilePath(fx.dataDir), fx.confPath);
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.dataDir,
      apkPath: null,
    });
    const dirMgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR);
    const resolvedFromDir = await dirMgr.resolveRuntimeConfig();
    assert.equal(resolvedFromDir.effectiveConfPath, fx.confPath);
    assert.equal(resolvedFromDir.config.confReady, true);
    assert.equal(resolvedFromDir.config.confPathInvalid, false);

    // Passing a non-existent confPath flags confPathInvalid while falling back cleanly.
    const missingConf = path.join(fx.dir, 'nonexistent', 'bluestacks.conf');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: missingConf,
      apkPath: null,
    });
    const invalidMgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR);
    const resolvedInvalid = await invalidMgr.resolveRuntimeConfig();
    assert.equal(resolvedInvalid.config.confPathInvalid, true);
    assert.equal(resolvedInvalid.config.installDirInvalid, false);
  } finally {
    await fx.cleanup();
  }
});

test('W16: disconnects zombie ADB serials on closed ports & heals offline ADB transport on open port', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64_133.display_name="1206-1-Myint Tun"',
      'bst.instance.Pie64_133.adb_port="6885"',
      'bst.instance.Pie64_133.status.adb_port="6885"',
      'bst.instance.Pie64_134.display_name="1206-2-Ommar Thu"',
      'bst.instance.Pie64_134.adb_port="6895"',
      'bst.instance.Pie64_134.status.adb_port="6895"',
      'bst.instance.Pie64_135.display_name="1206-3-Marlar Yee"',
      'bst.instance.Pie64_135.adb_port="6905"',
      'bst.instance.Pie64_135.status.adb_port="6905"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const disconnected: string[] = [];
    const connected: string[] = [];
    const healedPorts = new Set<number>();
    const openPortSet = new Set<number>([6905]); // 6885 & 6895 are CLOSED!

    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (port) => openPortSet.has(port),
      queryRunningWindows: async () => [
        { pid: 4001, hwnd: '101', title: '1206-3-Marlar Yee', listeningPorts: [6905] },
      ],
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Pie64_135']),
        pidByKey: new Map([['Pie64_135', [4001]]]),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          const lines = [
            'List of devices attached',
            '127.0.0.1:6885\tdevice',
            '127.0.0.1:6895\tdevice',
            healedPorts.has(6905) ? '127.0.0.1:6905\tdevice' : '127.0.0.1:6905\toffline',
          ];
          return Buffer.from(lines.join('\n'), 'utf8');
        }
        if (args[0] === 'disconnect' && args[1]) {
          disconnected.push(args[1]);
          return Buffer.from(`disconnected ${args[1]}`, 'utf8');
        }
        if (args[0] === 'connect' && args[1]) {
          connected.push(args[1]);
          if (args[1] === '127.0.0.1:6905') healedPorts.add(6905);
          return Buffer.from(`connected to ${args[1]}`, 'utf8');
        }
        if (args[0] === '-s') {
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
        }
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    assert.ok(disconnected.includes('127.0.0.1:6885'));
    assert.ok(disconnected.includes('127.0.0.1:6895'));
    assert.ok(connected.includes('127.0.0.1:6905'));

    const online = res.instances.filter((i) => i.online);
    assert.equal(online.length, 1);
    assert.equal(online[0]?.instanceKey, 'Pie64_135');
    assert.equal(online[0]?.displayName, '1206-3-Marlar Yee');
    assert.equal(
      res.instances.some((i) => isSyntheticIpPortInstanceKey(i.instanceKey)),
      false,
    );
  } finally {
    await fx.cleanup();
  }
});

test('W16: resolves drifted port, shared 5555 port, ambiguous refusal & localhost dedup', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64.display_name="BlueStacks App Player"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64.status.adb_port="5555"',
      'bst.instance.Pie64_133.display_name="1206-1-Myint Tun"',
      'bst.instance.Pie64_133.adb_port="5555"',
      'bst.instance.Pie64_133.status.adb_port="5555"',
      'bst.instance.Rvc64_254.display_name="BlueStacks App Player 254"',
      'bst.instance.Rvc64_254.adb_port="5555"',
      'bst.instance.Rvc64_254.status.adb_port="5555"',
      'bst.instance.Pie64_200.display_name="Ambiguous A"',
      'bst.instance.Pie64_200.adb_port="7995"',
      'bst.instance.Pie64_201.display_name="Ambiguous B"',
      'bst.instance.Pie64_201.adb_port="7995"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    // Live ports:
    // - 5555 -> Rvc64_254 running via PID/title/SDK 30 (shares 5555 with offline Pie64)
    // - 6885 -> Pie64_133 drifted port even though conf still says 5555! (formula N=(6885-5555)/10 = 133 + localhost serial)
    // - 7995 -> shared by Pie64_200 & Pie64_201 with NO PID/title match -> must NOT blindly mark Pie64_200 OR clone 127.0.0.1:7995
    const openPortSet = new Set([5555, 6885, 7995]);
    const windows: BlueStacksRunningWindow[] = [
      { pid: 5001, hwnd: '1', title: 'BlueStacks App Player 254', listeningPorts: [5555] },
    ];
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => openPortSet.has(p),
      queryRunningWindows: async () => windows,
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Rvc64_254', 'Pie64_133']),
        pidByKey: new Map([['Rvc64_254', [5001]]]),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from(
            [
              'List of devices attached',
              '127.0.0.1:5555\tdevice',
              'localhost:6885\tdevice',
              '127.0.0.1:6885\tdevice',
              '127.0.0.1:7995\tdevice',
            ].join('\n'),
            'utf8',
          );
        }
        const serial = args[0] === '-s' ? args[1] : '';
        const cmd = args.slice(2).join(' ');
        if (cmd.includes('pm list packages com.facebook.lite'))
          return Buffer.from('package:com.facebook.lite\n');
        if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
        if (cmd.includes('ro.build.version.sdk'))
          return Buffer.from(serial === '127.0.0.1:5555' ? '30\n' : '28\n');
        if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    const onlineKeys = new Set(res.instances.filter((i) => i.online).map((i) => i.instanceKey));
    assert.deepEqual(onlineKeys, new Set(['Rvc64_254', 'Pie64_133']));
    const pie133 = res.instances.find((i) => i.instanceKey === 'Pie64_133');
    assert.equal(pie133?.adbPort, 6885);
    assert.equal(
      res.instances.some((i) => isSyntheticIpPortInstanceKey(i.instanceKey)),
      false,
    );

    const parsedDevices = parseAdbDevicesOutput(
      'List of devices attached\nemulator-5554\tdevice\nlocalhost:5565\toffline\n',
    );
    assert.equal(parsedDevices[0]?.port, 5555);
    assert.equal(parsedDevices[1]?.isLoopback, true);
    assert.equal(parsedDevices[1]?.state, 'offline');
  } finally {
    await fx.cleanup();
  }
});

test('W16: upsertDiscoveredInstances safely prunes unguarded offline phantom rows & preserves protected ones', async () => {
  const fx = await createTempBsFixture();
  try {
    const repo = fx.store.bluestacks;
    const folder = repo.createFolder({ name: '保留分组' });
    // Step 1: Seed pre-existing phantom rows (before named instances exist, simulating legacy DB rows).
    repo.upsertDiscoveredInstances([
      {
        instanceKey: '127.0.0.1:6885',
        displayName: '127.0.0.1:6885',
        adbPort: 6885,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: false,
      },
      {
        instanceKey: '127.0.0.1:6895',
        displayName: '127.0.0.1:6895',
        adbPort: 6895,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: false,
      },
      {
        instanceKey: '127.0.0.1:6905',
        displayName: '127.0.0.1:6905',
        adbPort: 6905,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: false,
      },
      {
        instanceKey: '127.0.0.1:6915',
        displayName: '127.0.0.1:6915',
        adbPort: 6915,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: false,
      },
      {
        instanceKey: '127.0.0.1:7995',
        displayName: '127.0.0.1:7995',
        adbPort: 7995,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: false,
      },
    ]);

    const afterSeed = repo.listInstances([]);
    const p6895 = afterSeed.find((i: BluestacksInstance) => i.instanceKey === '127.0.0.1:6895');
    const p6905 = afterSeed.find((i: BluestacksInstance) => i.instanceKey === '127.0.0.1:6905');
    const p6915 = afterSeed.find((i: BluestacksInstance) => i.instanceKey === '127.0.0.1:6915');
    assert.ok(p6895 && p6905 && p6915);

    // Protect 6895 (alias), 6905 (folder), 6915 (login credentials FK). Leave 6885 completely unguarded.
    repo.renameInstance({ id: p6895.id, alias: '手动备注' });
    repo.reorderInstances({ folderId: folder.id, ids: [p6905.id] });
    repo.upsertLoginAccounts({
      items: [{ instanceId: p6915.id, account: 'keep@example.com', password: 'secret' }],
    });

    // Step 2: Trigger discovery upsert with named items Pie64_133..136.
    const nextList = repo.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_133',
        displayName: '1206-1-Myint Tun',
        adbPort: 6885,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
      {
        instanceKey: 'Pie64_134',
        displayName: '1206-2-Ommar Thu',
        adbPort: 6895,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: true,
      },
      {
        instanceKey: 'Pie64_135',
        displayName: '1206-3-Marlar Yee',
        adbPort: 6905,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: true,
      },
      {
        instanceKey: 'Pie64_136',
        displayName: '1206-4-Tun Sanda',
        adbPort: 6915,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: true,
      },
    ]);
    const keys = new Set(nextList.map((i: BluestacksInstance) => i.instanceKey));
    assert.equal(keys.has('127.0.0.1:6885'), false); // Unguarded phantom pruned
    assert.equal(keys.has('127.0.0.1:6895'), false); // Alias migrated losslessly -> pruned
    assert.equal(keys.has('127.0.0.1:6905'), false); // Folder migrated losslessly -> pruned
    assert.equal(keys.has('127.0.0.1:6915'), false); // Login credential FK migrated losslessly -> pruned
    assert.equal(keys.has('127.0.0.1:7995'), true); // External port preserved when not authoritative

    const pie134 = nextList.find((i: BluestacksInstance) => i.instanceKey === 'Pie64_134');
    const pie135 = nextList.find((i: BluestacksInstance) => i.instanceKey === 'Pie64_135');
    const pie136 = nextList.find((i: BluestacksInstance) => i.instanceKey === 'Pie64_136');
    assert.equal(pie134?.alias, '手动备注');
    assert.equal(pie135?.folderId, folder.id);
    assert.ok(pie136);
    assert.equal(
      repo.listLoginAccountsEditable().find((a) => a.instanceId === pie136.id)?.account,
      'keep@example.com',
    );

    // When authoritativeNamedList: true (bluestacks.conf loaded), unguarded unmatched 7995 is also pruned!
    const afterAuth = repo.upsertDiscoveredInstances(
      [
        {
          instanceKey: 'Pie64_133',
          displayName: '1206-1-Myint Tun',
          adbPort: 6885,
          fbWidth: 900,
          fbHeight: 1600,
          online: true,
          fbLiteInstalled: true,
        },
      ],
      { prunePhantoms: true, authoritativeNamedList: true },
    );
    assert.equal(
      afterAuth.some((i: BluestacksInstance) => i.instanceKey === '127.0.0.1:7995'),
      false,
    );

    const fkCheck = fx.db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(fkCheck, []);
    assert.ok(SqliteBluestacksRepository);
  } finally {
    await fx.cleanup();
  }
});

test('W16: handles 90-instance large conf with throttled TCP batching & exports config/adbPort in diagnostic snapshot', async () => {
  const fx = await createTempBsFixture();
  try {
    const lines: string[] = [];
    for (let i = 1; i <= 90; i++) {
      const port = 5555 + i * 10;
      lines.push(`bst.instance.Pie64_${i}.display_name="Inst-${i}"`);
      lines.push(`bst.instance.Pie64_${i}.adb_port="${port}"`);
      lines.push(`bst.instance.Pie64_${i}.status.adb_port="${port}"`);
      lines.push(`bst.instance.Pie64_${i}.fb_width="900"`);
      lines.push(`bst.instance.Pie64_${i}.fb_height="1600"`);
    }
    await writeFile(fx.confPath, lines.join('\n'), 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const openPorts = new Set<number>([5555 + 15 * 10, 5555 + 88 * 10]);
    let concurrentProbes = 0;
    let maxConcurrentProbes = 0;
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (port) => {
        concurrentProbes++;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, concurrentProbes);
        await new Promise((r) => setTimeout(r, 2));
        concurrentProbes--;
        return openPorts.has(port);
      },
      queryRunningWindows: async () => [],
      readRunningHdPlayer: async () => ({
        queried: false,
        keys: new Set(),
        pidByKey: new Map(),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from(
            'List of devices attached\n127.0.0.1:5705\tdevice\n127.0.0.1:6435\tdevice\n',
            'utf8',
          );
        }
        const cmd = args.slice(2).join(' ');
        if (cmd.includes('pm list packages com.facebook.lite'))
          return Buffer.from('package:com.facebook.lite\n');
        if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
        if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
        if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    assert.ok(
      maxConcurrentProbes <= 16,
      `expected <= 16 concurrent probes, got ${maxConcurrentProbes}`,
    );
    const onlineKeys = new Set(
      res.instances
        .filter((i: BluestacksInstance) => i.online)
        .map((i: BluestacksInstance) => i.instanceKey),
    );
    assert.deepEqual(onlineKeys, new Set(['Pie64_15', 'Pie64_88']));

    const bsState: BluestacksState = {
      running: false,
      pageBumperRunning: false,
      activeRunning: false,
      posterRunning: false,
      inviterRunning: false,
      launchingIds: [],
      closingIds: [],
      inspectingIds: [],
      statusText: '就绪',
      pageBumperStatusText: '就绪',
      activeStatusText: '就绪',
      posterStatusText: '就绪',
      inviterStatusText: '就绪',
      instances: res.instances.slice(0, 2),
      folders: [],
      config: res.config,
      bumperSettings: BumperSettings.parse({}),
      pageBumperSettings: BumperSettings.parse({}),
      riskLimitSettings: DEFAULT_BLUESTACKS_RISK_LIMIT_SETTINGS,
      dailyUsage: {
        dateYmd: '2026-12-06',
        totalGroupBumps: 0,
        totalPageBumps: 0,
        totalPosts: 0,
        totalInvites: 0,
        totalActiveLikes: 0,
        totalStoryShares: 0,
        totalGroupJoins: 0,
        totalActions: 0,
        reachedLimitInstances: 0,
        perInstance: {},
      },
      total: 0,
      pageTotal: 0,
      profileCounts: {},
      pageBumperProfileCounts: {},
      activeProfileCounts: {},
      posterProfileCounts: {},
      inviterProfileCounts: {},
      loginAccounts: {
        secretInst: {
          instanceId: 'secretInst',
          hasAccount: true,
          maskedAccount: 'u***@example.com',
          hasPassword: true,
          hasTotp: true,
          lastLoginStatus: 'idle',
          lastLoginError: null,
          lastAttemptAt: null,
          updatedAt: 1,
        },
      },
    };
    const diag = sanitizeBluestacksForDiagnostic(bsState);
    assert.equal((diag.config as Record<string, unknown>).confReady, true);
    assert.equal((diag.config as Record<string, unknown>).confPath, fx.confPath);
    assert.equal('loginAccounts' in diag, false);
    const firstDiagInst = (diag.instances as Array<Record<string, unknown>>)[0];
    assert.ok(typeof firstDiagInst?.adbPort === 'number');
    assert.ok(typeof firstDiagInst?.serial === 'string');
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit: frozen adbd bypasses 15s cache via force=true, shared queried=false refuses pool[0], and prunePhantoms=false keeps online externals', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64_10.display_name="LiveThenFrozen"',
      'bst.instance.Pie64_10.adb_port="5655"',
      'bst.instance.Pie64_10.status.adb_port="5655"',
      'bst.instance.Pie64_11.display_name="SharedA"',
      'bst.instance.Pie64_11.adb_port="5555"',
      'bst.instance.Pie64_12.display_name="SharedB"',
      'bst.instance.Pie64_12.adb_port="5555"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    let guestFrozen = false;
    const disconnected: string[] = [];
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5655 || p === 5555,
      queryRunningWindows: async () => [],
      readRunningHdPlayer: async () => ({
        queried: false,
        keys: new Set(),
        pidByKey: new Map(),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from(
            'List of devices attached\n127.0.0.1:5655\tdevice\n127.0.0.1:5555\tdevice\n',
            'utf8',
          );
        }
        if (args[0] === 'disconnect' && args[1]) {
          disconnected.push(args[1]);
          return Buffer.from(`disconnected ${args[1]}`, 'utf8');
        }
        if (args[0] === '-s' && args[1] === '127.0.0.1:5655') {
          if (guestFrozen) throw new Error('TIMEOUT');
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
        }
        if (args[0] === '-s' && args[1] === '127.0.0.1:5555') {
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
        }
        return Buffer.alloc(0);
      },
    });

    // Pass 1: 5655 healthy; 5555 shared between Pie64_11 & Pie64_12 with queried=false -> must NOT blindly assign Pie64_11!
    const res1 = await mgr.discoverInstances();
    const online1 = res1.instances
      .filter((i: BluestacksInstance) => i.online)
      .map((i: BluestacksInstance) => i.instanceKey);
    assert.deepEqual(online1, ['Pie64_10']);

    // Pass 2 (within 15s cache window!): freeze guest adbd on 5655 while TCP port stays open!
    guestFrozen = true;
    const res2 = await mgr.discoverInstances();
    assert.ok(disconnected.includes('127.0.0.1:5655'));
    assert.equal(res2.instances.filter((i: BluestacksInstance) => i.online).length, 0);

    // Check prunePhantoms=false keeps an online external synthetic row intact while updating another row
    fx.store.bluestacks.upsertDiscoveredInstances(
      [
        {
          instanceKey: '127.0.0.1:5655',
          displayName: '127.0.0.1:5655',
          adbPort: 5655,
          fbWidth: 900,
          fbHeight: 1600,
          online: true,
          fbLiteInstalled: false,
        },
      ],
      { prunePhantoms: false },
    );
    const partialRefresh = fx.store.bluestacks.upsertDiscoveredInstances(
      [
        {
          instanceKey: 'Pie64_10',
          displayName: 'LiveThenFrozen',
          adbPort: 5655,
          fbWidth: 900,
          fbHeight: 1600,
          online: true,
          fbLiteInstalled: true,
        },
      ],
      { prunePhantoms: false },
    );
    assert.equal(
      partialRefresh.some((i: BluestacksInstance) => i.instanceKey === '127.0.0.1:5655'),
      true,
    );
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit2: Engine path, emulator-5554 serial routing, multi-pass shared+drifted recovery & stopped process guard', async () => {
  const fx = await createTempBsFixture();
  try {
    const engineDir = path.join(fx.dataDir, 'Engine');
    await mkdir(engineDir, { recursive: true });

    const conf = [
      'bst.instance.Pie64.display_name="Master"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64.status.adb_port="5555"',
      'bst.instance.Pie64_133.display_name="DriftedClone"',
      'bst.instance.Pie64_133.adb_port="5555"',
      'bst.instance.Pie64_133.status.adb_port="5555"',
      'bst.instance.Pie64_1.display_name="StoppedClone"',
      'bst.instance.Pie64_1.adb_port="5565"',
      'bst.instance.Pie64_1.status.adb_port="5565"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    assert.equal(resolveConfFilePath(engineDir), fx.confPath);
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: engineDir,
      apkPath: null,
    });

    const connected: number[] = [];
    const adbSerialsUsed: string[] = [];
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5555 || p === 6885 || p === 5565 || p === 5585,
      queryRunningWindows: async () => [],
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Pie64_133']),
        pidByKey: new Map(),
        bareMasterRunning: true,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'connect' && args[1]) {
          const port = Number(args[1].split(':')[1]);
          if (Number.isInteger(port)) connected.push(port);
          return Buffer.from(`connected to ${args[1]}`, 'utf8');
        }
        if (args[0] === 'devices') {
          // Cold ADB has Hyper-V emulator-5554 + external 127.0.0.1:5585; 6885 & 5565 connect on probe
          const lines = [
            'List of devices attached',
            'emulator-5554\tdevice',
            '127.0.0.1:5585\tdevice',
          ];
          if (connected.includes(6885)) lines.push('127.0.0.1:6885\tdevice');
          if (connected.includes(5565)) lines.push('127.0.0.1:5565\tdevice');
          return Buffer.from(lines.join('\n'), 'utf8');
        }
        if (args[0] === '-s' && args[1]) {
          adbSerialsUsed.push(args[1]);
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    const byKey = new Map(res.instances.map((i: BluestacksInstance) => [i.instanceKey, i]));
    // Pass 1 resolved 6885 -> Pie64_133 (derived 5555+133*10), Pass 2 unlocked 5555 -> Pie64!
    assert.equal(byKey.get('Pie64')?.online, true);
    assert.equal(byKey.get('Pie64')?.serial, 'emulator-5554');
    assert.equal(byKey.get('Pie64_133')?.online, true);
    assert.equal(byKey.get('Pie64_133')?.adbPort, 6885);
    // Stopped Pie64_1 must NOT hijack 5565, AND neither 5565 nor unowned 5585 should pollute DB when conf is loaded.
    assert.equal(byKey.get('Pie64_1')?.online, false);
    assert.equal(byKey.get('127.0.0.1:5565'), undefined);
    assert.equal(byKey.get('127.0.0.1:5585'), undefined);

    // Calling adb with synthesized loopback '127.0.0.1:5555' transparently translates to 'emulator-5554'
    adbSerialsUsed.length = 0;
    await mgr.adb('127.0.0.1:5555', ['shell', 'echo', '_alive_']);
    assert.deepEqual(adbSerialsUsed, ['emulator-5554']);
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit2: frozen duplicate localhost+127.0.0.1 disconnect & launchInstance ignores non-ADB HD-Player port', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64_5.display_name="LaunchTarget"',
      'bst.instance.Pie64_5.adb_port="5605"',
      'bst.instance.Pie64_5.status.adb_port="5605"',
      'bst.instance.Pie64_6.display_name="FrozenDup"',
      'bst.instance.Pie64_6.adb_port="5615"',
      'bst.instance.Pie64_6.status.adb_port="5615"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const disconnected: string[] = [];
    const adbCheckedSerials: string[] = [];
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5615 || p === 5605 || p === 5999,
      queryRunningWindows: async () => [
        {
          pid: 1001,
          title: 'LaunchTarget',
          hwnd: '1',
          listeningPorts: [5999, 5605],
          x: 0,
          y: 0,
          width: 900,
          height: 1600,
        },
      ],
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Pie64_5']),
        pidByKey: new Map([['Pie64_5', [1001]]]),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'disconnect' && args[1]) {
          disconnected.push(args[1]);
          return Buffer.from(`disconnected ${args[1]}`, 'utf8');
        }
        if (args[0] === 'devices') {
          return Buffer.from(
            ['List of devices attached', 'localhost:5615\tdevice', '127.0.0.1:5615\tdevice'].join(
              '\n',
            ),
            'utf8',
          );
        }
        if (args[0] === '-s' && args[1] === '127.0.0.1:5615') {
          throw new Error('TIMEOUT');
        }
        if (args[0] === 'connect' && args[1]) {
          adbCheckedSerials.push(args[1]);
          return Buffer.from(`connected to ${args[1]}`, 'utf8');
        }
        if (args[0] === '-s' && args[1]) {
          const serial = args[1];
          const cmd = args.slice(2).join(' ');
          if (serial === '127.0.0.1:5999') return Buffer.alloc(0);
          if (cmd === 'get-state') return Buffer.from('device\n');
          if (cmd.includes('sys.boot_completed')) return Buffer.from('1\n');
          if (cmd.includes('wm set-user-rotation')) return Buffer.alloc(0);
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
        }
        return Buffer.alloc(0);
      },
    });

    await mgr.discoverInstances();
    assert.ok(disconnected.includes('localhost:5615'));
    assert.ok(disconnected.includes('127.0.0.1:5615'));

    const savedLaunch = fx.store.bluestacks
      .listInstances()
      .find((i) => i.instanceKey === 'Pie64_5');
    assert.ok(savedLaunch);
    adbCheckedSerials.length = 0;
    const launched = await mgr.launchInstance(savedLaunch.id);
    assert.equal(launched.online, true);
    assert.equal(launched.adbPort, 5605);
    assert.ok(!adbCheckedSerials.includes('127.0.0.1:5999'));
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit3: shared-port launch skips online peer port, bareMaster stops clone hijack, total SDK mismatch rejected, and synthetic null PM keeps unknown state', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64.display_name="Master"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64.status.adb_port="5555"',
      'bst.instance.Pie64_133.display_name="SharedTarget"',
      'bst.instance.Pie64_133.adb_port="5555"',
      'bst.instance.Pie64_133.status.adb_port="5555"',
      'bst.instance.Pie64_2.display_name="StoppedA"',
      'bst.instance.Pie64_2.adb_port="5575"',
      'bst.instance.Pie64_3.display_name="StoppedB"',
      'bst.instance.Pie64_3.adb_port="5575"',
      'bst.instance.Pie64_4.display_name="Running5605"',
      'bst.instance.Pie64_4.adb_port="5605"',
      'bst.instance.Pie64_1.display_name="PieSuffix"',
      'bst.instance.Pie64_1.adb_port="5555"',
      'bst.instance.Rvc64_1.display_name="RvcSuffix"',
      'bst.instance.Rvc64_1.adb_port="5555"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const connectAttempted: string[] = [];
    let allowTarget6885 = false;
    const windows: BlueStacksRunningWindow[] = [
      { pid: 100, hwnd: '10', title: 'Master', listeningPorts: [5555] },
      { pid: 101, hwnd: '11', title: 'Running5605', listeningPorts: [] },
    ];
    const runningKeys = new Set<string>(['Pie64_4', 'Pie64_1', 'Rvc64_1']);
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) =>
        p === 5555 ||
        p === 5575 ||
        p === 5605 ||
        p === 5585 ||
        p === 5565 ||
        (allowTarget6885 && p === 6885),
      queryRunningWindows: async () => windows,
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(runningKeys),
        pidByKey: new Map([
          ['Pie64', [100]],
          ['Pie64_4', [101]],
        ]),
        bareMasterRunning: true,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'connect' && args[1]) {
          connectAttempted.push(args[1]);
          return Buffer.from(`connected to ${args[1]}`, 'utf8');
        }
        if (args[0] === 'devices') {
          return Buffer.from(
            [
              'List of devices attached',
              '127.0.0.1:5555\tdevice',
              '127.0.0.1:5575\tdevice',
              '127.0.0.1:5605\tdevice',
              '127.0.0.1:5565\tdevice',
              '127.0.0.1:5585\tdevice',
              ...(allowTarget6885 ? ['127.0.0.1:6885\tdevice'] : []),
            ].join('\n'),
            'utf8',
          );
        }
        if (args[0] === '-s' && args[1]) {
          const serial = args[1];
          const cmd = args.slice(2).join(' ');
          if (serial === '127.0.0.1:5998') return Buffer.alloc(0);
          if (cmd === 'get-state') return Buffer.from('device\n');
          if (cmd.includes('sys.boot_completed')) return Buffer.from('1\n');
          if (cmd.includes('wm set-user-rotation')) return Buffer.alloc(0);
          if (cmd.includes('pm list packages com.facebook.lite')) {
            if (serial === '127.0.0.1:5585') throw new Error('TIMEOUT');
            return Buffer.from('package:com.facebook.lite\n');
          }
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) {
            if (serial === '127.0.0.1:5565' || serial === '127.0.0.1:5575')
              return Buffer.from('30\n');
            return Buffer.from('28\n');
          }
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });

    const disc = await mgr.discoverInstances();
    const byKey = new Map(disc.instances.map((i: BluestacksInstance) => [i.instanceKey, i]));
    assert.equal(byKey.get('Pie64')?.online, true);
    // Running5605 stays online despite other window having listeningPorts: []
    assert.equal(byKey.get('Pie64_4')?.online, true);
    // Stopped clones on 5575 remain offline when bareMasterRunning=true + SDK 30 mismatch
    assert.equal(byKey.get('Pie64_2')?.online, false);
    assert.equal(byKey.get('Pie64_3')?.online, false);
    // Tier 4 SDK 30 selects Rvc64_1 cleanly over Pie64_1
    assert.equal(byKey.get('Rvc64_1')?.online, true);
    assert.equal(byKey.get('Pie64_1')?.online, false);
    // Unowned 5585 must NOT pollute DB with synthetic IP row when conf is loaded.
    assert.equal(byKey.get('127.0.0.1:5585'), undefined);

    // Launch Pie64_133 (shares stale adb_port=5555 with online Pie64):
    // must NOT probe 5555, wait until SharedTarget window & 6885 open, and bind 6885!
    const target = byKey.get('Pie64_133');
    assert.ok(target);
    connectAttempted.length = 0;
    setTimeout(() => {
      runningKeys.add('Pie64_133');
      windows.push({ pid: 202, hwnd: '22', title: 'SharedTarget', listeningPorts: [6885] });
      allowTarget6885 = true;
    }, 300);
    const launched = await mgr.launchInstance(target.id);
    assert.equal(launched.instanceKey, 'Pie64_133');
    assert.equal(launched.adbPort, 6885);
    assert.ok(!connectAttempted.includes('127.0.0.1:5555'));
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit4: conf-aware hasSharedPort, SDK guard on shared title/proc singletons, auxiliary window port fallback & in-flight coalescing', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64.display_name="Master9"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64.status.adb_port="5555"',
      'bst.instance.Rvc64_1.display_name="Drifted11"',
      'bst.instance.Rvc64_1.adb_port="5555"',
      'bst.instance.Rvc64_1.status.adb_port="5555"',
      'bst.instance.Pie64_133.display_name="AuxPortClone"',
      'bst.instance.Pie64_133.adb_port="5555"',
      'bst.instance.Pie64_133.status.adb_port="5555"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });
    // Pre-seed DB where Pie64 has 5555 and Pie64_133 had previously saved 6885 (so DB alone wouldn't flag 5555 shared)
    fx.store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64',
        displayName: 'Master9',
        adbPort: 5555,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
      {
        instanceKey: 'Rvc64_1',
        displayName: 'Drifted11',
        adbPort: 5565,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: true,
      },
      {
        instanceKey: 'Pie64_133',
        displayName: 'AuxPortClone',
        adbPort: 6885,
        fbWidth: 900,
        fbHeight: 1600,
        online: false,
        fbLiteInstalled: true,
      },
    ]);

    let slowDiscoveryDelay = 0;
    let devicesCalls = 0;
    const windows: BlueStacksRunningWindow[] = [
      { pid: 301, hwnd: '31', title: 'Drifted11', listeningPorts: [] },
    ];
    const runningKeys = new Set<string>(['Rvc64_1']);
    let cloneReady = false;
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) =>
        p === 5555 || p === 5565 || (cloneReady && (p === 5998 || p === 6885)),
      queryRunningWindows: async () => windows,
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(runningKeys),
        pidByKey: new Map([['Rvc64_1', [301]]]),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          devicesCalls++;
          if (slowDiscoveryDelay > 0) {
            await new Promise((r) => setTimeout(r, slowDiscoveryDelay));
          }
          return Buffer.from(
            [
              'List of devices attached',
              '127.0.0.1:5555\tdevice',
              '127.0.0.1:5565\tdevice',
              ...(cloneReady ? ['127.0.0.1:6885\tdevice'] : []),
            ].join('\n'),
            'utf8',
          );
        }
        if (args[0] === '-s' && args[1]) {
          const serial = args[1];
          const cmd = args.slice(2).join(' ');
          if (serial === '127.0.0.1:5998') return Buffer.alloc(0);
          if (cmd === 'get-state') return Buffer.from('device\n');
          if (cmd.includes('sys.boot_completed')) return Buffer.from('1\n');
          if (cmd.includes('wm set-user-rotation')) return Buffer.alloc(0);
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) {
            return Buffer.from(serial === '127.0.0.1:5565' ? '30\n' : '28\n');
          }
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });

    // Rvc64_1 (SDK 30) must NOT be bound to external SDK 28 device on 5555; must bind to its real 5565!
    const d1 = await mgr.discoverInstances();
    const m1 = new Map(d1.instances.map((i: BluestacksInstance) => [i.instanceKey, i]));
    assert.equal(m1.get('Rvc64_1')?.online, true);
    assert.equal(m1.get('Rvc64_1')?.adbPort, 5565);

    // Launch Pie64_133 when window only reports auxiliary non-ADB port 5998 while 6885 is open (BstkSVC owns 6885):
    // must NOT probe Pie64's 5555 via conf-aware hasSharedPort, must fall through aux 5998 -> validDerivedPort 6885!
    windows.push({ pid: 300, hwnd: '30', title: 'Master9', listeningPorts: [5555] });
    const auxTarget = m1.get('Pie64_133');
    assert.ok(auxTarget);
    setTimeout(() => {
      runningKeys.add('Pie64_133');
      windows.push({ pid: 302, hwnd: '32', title: 'AuxPortClone', listeningPorts: [5998] });
      cloneReady = true;
    }, 250);
    const launchedAux = await mgr.launchInstance(auxTarget.id);
    assert.equal(launchedAux.instanceKey, 'Pie64_133');
    assert.equal(launchedAux.adbPort, 6885);

    // Concurrent discoverInstances coalescing check: two simultaneous calls share a single run!
    devicesCalls = 0;
    slowDiscoveryDelay = 120;
    const [co1, co2] = await Promise.all([mgr.discoverInstances(), mgr.discoverInstances()]);
    assert.equal(co1.instances.length, co2.instances.length);
    assert.ok(
      devicesCalls <= 2,
      `expected coalesced discovery (<=2 devices calls), got ${devicesCalls}`,
    );
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit5: non-conf file rejected, matchBlueStacksWindow duplicate title port/PID guard, Stage A Tier 3 beats Tier 4, and closeInstance conf-shared guard', async () => {
  const fx = await createTempBsFixture();
  try {
    // Passing HD-Player.exe instead of .conf must return null and flag confPathInvalid!
    assert.equal(resolveConfFilePath(path.join(fx.installDir, 'HD-Player.exe')), null);
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: path.join(fx.installDir, 'HD-Player.exe'),
      apkPath: null,
    });
    const invalidFileMgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR);
    const badCfg = await invalidFileMgr.resolveRuntimeConfig();
    assert.equal(badCfg.config.confPathInvalid, true);

    // Same default title across Pie64 (5555, stopped) & Rvc64 (5565, running) must NOT hijack Rvc64's window!
    const dupWindows: BlueStacksRunningWindow[] = [
      { pid: 401, hwnd: '41', title: 'BlueStacks App Player', listeningPorts: [5565] },
    ];
    assert.equal(
      matchBlueStacksWindow(dupWindows, {
        displayName: 'BlueStacks App Player',
        instanceKey: 'Pie64',
        adbPort: 5555,
        sharedPort: false,
      }),
      null,
    );
    assert.equal(
      matchBlueStacksWindow(dupWindows, {
        displayName: 'BlueStacks App Player',
        instanceKey: 'Pie64',
        adbPort: 5555,
        sharedPort: true,
        otherInstancePids: new Set([401]),
      }),
      null,
    );
    assert.equal(
      matchBlueStacksWindow(dupWindows, {
        displayName: 'BlueStacks App Player',
        instanceKey: 'Rvc64',
        adbPort: 5565,
        sharedPort: false,
        pids: [401],
      })?.pid,
      401,
    );

    // Stage A explicit port (Pie64_1 -> 5595) beats Stage B Tier 4 formula (5565 = 5555 + 1*10)
    const conf = [
      'bst.instance.Pie64_1.display_name="ExplicitClone"',
      'bst.instance.Pie64_1.adb_port="5595"',
      'bst.instance.Pie64_1.status.adb_port="5595"',
      'bst.instance.Pie64.display_name="MasterShared"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64_9.display_name="PeerShared"',
      'bst.instance.Pie64_9.adb_port="5555"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const disconnected: string[] = [];
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5565 || p === 5595 || p === 5555,
      queryRunningWindows: async () => [
        { pid: 501, hwnd: '51', title: 'MasterShared', listeningPorts: [5555] },
      ],
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Pie64_1']),
        pidByKey: new Map([
          ['Pie64', [501]],
          ['Pie64_1', [502]],
        ]),
        bareMasterRunning: true,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'disconnect' && args[1]) {
          disconnected.push(args[1]);
          return Buffer.from(`disconnected ${args[1]}`, 'utf8');
        }
        if (args[0] === 'devices') {
          return Buffer.from(
            'List of devices attached\n127.0.0.1:5555\tdevice\n127.0.0.1:5565\tdevice\n127.0.0.1:5595\tdevice\n',
            'utf8',
          );
        }
        if (args[0] === '-s') {
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    const byKey = new Map(res.instances.map((i: BluestacksInstance) => [i.instanceKey, i]));
    assert.equal(byKey.get('Pie64_1')?.online, true);
    assert.equal(byKey.get('Pie64_1')?.adbPort, 5595);
    assert.equal(byKey.get('127.0.0.1:5565'), undefined);

    // Pre-seed DB so only Pie64_9 has 5555 in DB while Pie64 shares 5555 in conf: closing Pie64_9 must NOT disconnect 5555!
    fx.store.bluestacks.upsertDiscoveredInstances(
      [
        {
          instanceKey: 'Pie64',
          displayName: 'MasterShared',
          adbPort: 5645,
          fbWidth: 900,
          fbHeight: 1600,
          online: true,
          fbLiteInstalled: true,
        },
        {
          instanceKey: 'Pie64_9',
          displayName: 'PeerShared',
          adbPort: 5555,
          fbWidth: 900,
          fbHeight: 1600,
          online: false,
          fbLiteInstalled: true,
        },
      ],
      { prunePhantoms: false },
    );
    const peerInst = fx.store.bluestacks.listInstances().find((i) => i.instanceKey === 'Pie64_9');
    assert.ok(peerInst);
    disconnected.length = 0;
    await mgr.closeInstance(peerInst.id);
    assert.equal(disconnected.includes('127.0.0.1:5555'), false);
  } finally {
    await fx.cleanup();
  }
});

test('W16-Audit6: same-title shared port narrows via runningProc when listeningPorts empty & bareMasterRunning claims at most one master', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64.display_name="BlueStacks App Player"',
      'bst.instance.Pie64.adb_port="5555"',
      'bst.instance.Pie64_1.display_name="BlueStacks App Player"',
      'bst.instance.Pie64_1.adb_port="5555"',
      'bst.instance.Rvc64.display_name="StoppedRvcMaster"',
      'bst.instance.Rvc64.adb_port="5595"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });

    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5555 || p === 5595,
      queryRunningWindows: async () => [
        { pid: 701, hwnd: '71', title: 'BlueStacks App Player', listeningPorts: [] },
      ],
      readRunningHdPlayer: async () => ({
        queried: true,
        keys: new Set(['Pie64_1']),
        pidByKey: new Map([['Pie64_1', [701]]]),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from(
            'List of devices attached\n127.0.0.1:5555\tdevice\n127.0.0.1:5595\tdevice\n',
            'utf8',
          );
        }
        if (args[0] === '-s' && args[1]) {
          const serial = args[1];
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) {
            return Buffer.from(serial === '127.0.0.1:5595' ? '30\n' : '28\n');
          }
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=524.0.0.0\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });

    const res = await mgr.discoverInstances();
    const byKey = new Map(res.instances.map((i: BluestacksInstance) => [i.instanceKey, i]));
    assert.equal(byKey.get('Pie64_1')?.online, true);
    assert.equal(byKey.get('Pie64_1')?.adbPort, 5555);
    assert.equal(byKey.get('Pie64')?.online, false);
    assert.equal(byKey.get('Rvc64')?.online, false);
    assert.equal(
      matchBlueStacksWindow(
        [{ pid: 801, hwnd: '81', title: 'BareMaster', listeningPorts: [5037, 18767] }],
        {
          displayName: 'BareMaster',
          instanceKey: 'Pie64',
          adbPort: 5555,
          sharedPort: false,
        },
      )?.pid,
      801,
    );
  } finally {
    await fx.cleanup();
  }
});

test('W17: UAC opaque HD-Player process keeps matching online without cloning IP rows; launchInstance rejects synthetic keys; standalone ADB fallback works', async () => {
  const fx = await createTempBsFixture();
  try {
    const conf = [
      'bst.instance.Pie64_7.display_name="ElevatedPlayer7"',
      'bst.instance.Pie64_7.adb_port="5625"',
      'bst.instance.Pie64_7.status.adb_port="5625"',
      'bst.instance.Pie64_8.display_name="ElevatedDrift8"',
      'bst.instance.Pie64_8.adb_port="5555"',
      'bst.instance.Pie64_8.status.adb_port="5555"',
    ].join('\n');
    await writeFile(fx.confPath, conf, 'utf8');
    await fx.store.bluestacks.savePaths({
      installDir: fx.installDir,
      confPath: fx.confPath,
      apkPath: null,
    });
    const mgr = new BluestacksDeviceManager(fx.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5625 || p === 5635,
      queryRunningWindows: async () => [
        { pid: 901, hwnd: '91', title: 'ElevatedPlayer7', listeningPorts: [5625] },
      ],
      readRunningHdPlayer: async () => ({
        queried: false,
        keys: new Set(),
        pidByKey: new Map(),
        bareMasterRunning: false,
        hasOpaqueProcess: true,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from(
            'List of devices attached\n127.0.0.1:5625\tdevice\n127.0.0.1:5635\tdevice\n',
            'utf8',
          );
        }
        if (args[0] === '-s') {
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=500.0.0.8.103\n');
          if (cmd.includes('echo _alive_')) return Buffer.from('_alive_\n');
        }
        return Buffer.alloc(0);
      },
    });
    const res = await mgr.discoverInstances();
    const onlineKeys = new Set(res.instances.filter((i) => i.online).map((i) => i.instanceKey));
    assert.deepEqual(onlineKeys, new Set(['Pie64_7', 'Pie64_8']));
    assert.equal(
      res.instances.some((i) => isSyntheticIpPortInstanceKey(i.instanceKey)),
      false,
    );

    // launchInstance rejects legacy synthetic IP keys clearly.
    fx.store.bluestacks.upsertDiscoveredInstances(
      [
        {
          instanceKey: '127.0.0.1:5815',
          displayName: '127.0.0.1:5815',
          adbPort: 5815,
          fbWidth: 900,
          fbHeight: 1600,
          online: false,
          fbLiteInstalled: false,
        },
      ],
      { prunePhantoms: false },
    );
    const synRow = fx.store.bluestacks
      .listInstances([])
      .find((i) => i.instanceKey === '127.0.0.1:5815');
    assert.ok(synRow);
    await assert.rejects(
      () => mgr.launchInstance(synRow.id),
      /BLUESTACKS_SYNTHETIC_INSTANCE_UNLAUNCHABLE|旧版临时 IP 端口项/,
    );
  } finally {
    await fx.cleanup();
  }

  // Standalone ADB fallback when both confEntries and savedNamed are empty.
  const fxEmpty = await createTempBsFixture();
  try {
    await fxEmpty.store.bluestacks.savePaths({
      installDir: fxEmpty.installDir,
      confPath: path.join(fxEmpty.dir, 'missing.conf'),
      apkPath: null,
    });
    const emptyMgr = new BluestacksDeviceManager(fxEmpty.store.bluestacks, NOOP_OCR, undefined, {
      isTcpPortOpen: async (p) => p === 5995,
      queryRunningWindows: async () => [],
      readRunningHdPlayer: async () => ({
        queried: false,
        keys: new Set(),
        pidByKey: new Map(),
        bareMasterRunning: false,
      }),
      runProc: async (_exe, args) => {
        if (args[0] === 'devices') {
          return Buffer.from('List of devices attached\n127.0.0.1:5995\tdevice\n', 'utf8');
        }
        if (args[0] === '-s') {
          const cmd = args.slice(2).join(' ');
          if (cmd.includes('pm list packages com.facebook.lite'))
            return Buffer.from('package:com.facebook.lite\n');
          if (cmd.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
          if (cmd.includes('ro.build.version.sdk')) return Buffer.from('28\n');
          if (cmd.includes('dumpsys package')) return Buffer.from('versionName=500.0.0.8.103\n');
        }
        return Buffer.alloc(0);
      },
    });
    const res = await emptyMgr.discoverInstances();
    const standalone = res.instances.find((i) => i.instanceKey === '127.0.0.1:5995');
    if (res.config.detectedConfPath === null) {
      assert.equal(standalone?.online, true);
    } else {
      assert.ok(res.config.confPathInvalid);
    }
  } finally {
    await fxEmpty.cleanup();
  }
});
