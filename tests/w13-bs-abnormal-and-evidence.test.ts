import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import {
  closeInstanceForce,
  recordBsPosterTargetFailure,
} from '../src/application/bluestacks/bs-extra-modules.js';
import { closeInstancesOp } from '../src/application/bluestacks/bs-instance-ops.js';
import { buildDefaultInstanceStatus } from '../src/application/bluestacks/bs-op-helpers.js';
import { runDirectPostsForSheet } from '../src/application/bluestacks/bs-scheduled-and-sheets.js';
import {
  createBluestacksServiceContext,
  recordBsFailure,
  type BluestacksBumperRunnerPort,
  type BluestacksDeviceController,
  type BluestacksServiceRepository,
} from '../src/application/bluestacks/bs-types.js';
import {
  AccountCircuitBreakError,
  BluestacksGroupBumperRunner,
} from '../src/infrastructure/bluestacks-bumper-runner.js';
import { runFeedBumperFlow } from '../src/infrastructure/bluestacks-bumper-runner/feed-bumper-runner.js';
import {
  BluestacksDeviceManager,
  createScreenOps,
} from '../src/infrastructure/bluestacks-device-manager.js';
import {
  BluestacksEvidenceRecorder,
  MAX_BS_EVIDENCE_ENTRIES,
} from '../src/infrastructure/bluestacks-device/bs-evidence-recorder.js';
import { reportAbnormalAccountState } from '../src/infrastructure/bluestacks-device/device-identity-and-inspect.js';
import { createDeviceRuntimeContext } from '../src/infrastructure/bluestacks-device/device-runtime-and-adb.js';
import {
  SqliteBluestacksRepository,
  deterministicBluestacksId,
} from '../src/infrastructure/bluestacks-store.js';
import {
  classifyAbnormalScreenDetail,
  classifyAbnormalScreenText,
  parseLiteXml,
  type OcrRecognizer,
} from '../src/infrastructure/bluestacks-vision.js';
import { WorkspaceStore } from '../src/infrastructure/workspace-store.js';
import { BumperSettings } from '../src/shared/group-bumper.js';
import type { PosterMaterial } from '../src/shared/group-poster.js';
import type { PostBumpRecordsPort } from '../src/shared/post-bump-records.js';

const mkPng = (w = 900, h = 1600): Buffer => createCanvas(w, h).toBuffer('image/png');

const PIE64_13_SELFIE_OCR =
  '上传址用目阳 请上传一张清楚显示你面部的照片。请确保照片足够亮、不模糊，而且其中没有其他人。上传图片或拍照 我们会将你自拍的加密副本存储最多1年，以帮助我们提高对虚假照片的检测能力，保护Facebook远离冒充行为。更改我们存储你自拍的时长或详细了解';

const CHECKPOINT_XML = `<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.facebook.lite" bounds="[0,0][900,1600]">
    <node index="1" class="android.widget.Button" text="上传图片或拍照" bounds="[60,1220][840,1310]" clickable="true" />
  </node>
</hierarchy>`;

const POST_CARD_NO_BAR_XML = `<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.facebook.lite" bounds="[0,0][900,1600]">
    <node index="1" class="android.view.ViewGroup" bounds="[0,160][900,900]">
      <node index="2" class="android.view.ViewGroup" bounds="[20,170][880,260]">
        <node index="3" class="android.view.ViewGroup" bounds="[20,175][100,255]" clickable="true" />
        <node index="4" class="android.view.ViewGroup" bounds="[110,175][520,220]" clickable="true" />
        <node index="5" class="android.view.ViewGroup" bounds="[110,222][300,252]" clickable="true" />
        <node index="6" class="android.view.ViewGroup" bounds="[820,175][880,245]" clickable="true" />
      </node>
      <node index="7" class="android.view.View" text="Post body without action bar" bounds="[20,270][880,500]" />
    </node>
  </node>
</hierarchy>`;

const POST_CARD_WITH_BAR_XML = `<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.facebook.lite" bounds="[0,0][900,1600]">
    <node index="1" class="android.view.ViewGroup" bounds="[0,160][900,900]">
      <node index="2" class="android.view.ViewGroup" bounds="[20,170][880,260]">
        <node index="3" class="android.view.ViewGroup" bounds="[20,175][100,255]" clickable="true" />
        <node index="4" class="android.view.ViewGroup" bounds="[110,175][520,220]" clickable="true" />
        <node index="5" class="android.view.ViewGroup" bounds="[110,222][300,252]" clickable="true" />
        <node index="6" class="android.view.ViewGroup" bounds="[820,175][880,245]" clickable="true" />
      </node>
      <node index="7" class="android.view.ViewGroup" bounds="[0,760][900,840]">
        <node index="8" class="android.view.ViewGroup" bounds="[0,760][300,840]" clickable="true" />
        <node index="9" class="android.view.ViewGroup" bounds="[300,760][600,840]" clickable="true" />
        <node index="10" class="android.view.ViewGroup" bounds="[600,760][900,840]" clickable="true" />
      </node>
    </node>
  </node>
</hierarchy>`;

const HOME_XML = `<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.facebook.lite" bounds="[0,0][900,1600]">
    <node index="1" class="android.view.ViewGroup" bounds="[0,110][180,190]" clickable="true" />
    <node index="2" class="android.view.ViewGroup" bounds="[180,110][360,190]" clickable="true" />
    <node index="3" class="android.view.ViewGroup" bounds="[360,110][540,190]" clickable="true" />
    <node index="4" class="android.view.ViewGroup" bounds="[540,110][720,190]" clickable="true" />
    <node index="5" class="android.view.ViewGroup" bounds="[720,110][900,190]" clickable="true" />
  </node>
</hierarchy>`;

const GROUP_FEED_NO_HOME_XML = `<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.facebook.lite" bounds="[0,0][900,1600]">
    <node index="1" class="android.view.ViewGroup" bounds="[20,80][160,130]" clickable="true" />
    <node index="2" class="android.view.ViewGroup" bounds="[780,80][860,130]" clickable="true" />
  </node>
</hierarchy>`;

function createTestRepoAndInstance() {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteBluestacksRepository(db, {
    isAvailable: () => false,
    encryptBatch: (v) => [...v],
    decryptBatch: (v) => [...v],
  });
  const instanceKey = 'Pie64_13';
  const inst = repo.upsertDiscoveredInstances([
    {
      instanceKey,
      displayName: instanceKey,
      adbPort: 5695,
      fbWidth: 900,
      fbHeight: 1600,
      online: true,
      fbLiteInstalled: true,
    },
  ])[0];
  if (!inst) throw new Error('expected instance');
  const loggedIn = repo.saveInspectionResult({
    id: inst.id,
    fbLiteInstalled: true,
    accountState: 'logged-in',
    accountId: '61580000123456',
    accountName: 'Daw Hla',
    numericAccountId: '61580000123456',
    identityType: 'personal',
    fbWidth: 900,
    fbHeight: 1600,
  });
  return { db, repo, inst: loggedIn };
}

test('W13: classifyAbnormalScreenDetail detects Pie64_13 garbled selfie OCR, EN selfie, restricted, and preserves home exemptions', () => {
  const selfieDetail = classifyAbnormalScreenDetail(PIE64_13_SELFIE_OCR);
  assert.deepEqual(selfieDetail, {
    state: 'verification',
    reason: '账号触发自拍验证 (Selfie Checkpoint)',
  });
  assert.equal(classifyAbnormalScreenText(PIE64_13_SELFIE_OCR), 'verification');

  const enSelfie = classifyAbnormalScreenDetail(
    'Upload a video selfie. Make sure it clearly shows your face. We store your selfie encrypted copy to protect Facebook from impersonation.',
  );
  assert.deepEqual(enSelfie, {
    state: 'verification',
    reason: '账号触发自拍验证 (Selfie Checkpoint)',
  });

  const appealDetail = classifyAbnormalScreenDetail('正在审核你的信息 还有180天内可提交申诉');
  assert.deepEqual(appealDetail, {
    state: 'verification',
    reason: '账号需安全验证 (Checkpoint)',
  });

  const enAppeal = classifyAbnormalScreenDetail(
    "We're reviewing your info. 180 days left to appeal. Submit an appeal.",
  );
  assert.deepEqual(enAppeal, {
    state: 'verification',
    reason: '账号需安全验证 (Checkpoint)',
  });

  const cnRestricted = classifyAbnormalScreenDetail('账号受限 功能受限 违反社区守则');
  assert.deepEqual(cnRestricted, {
    state: 'restricted',
    reason: '账号已受限或被停用',
  });

  const enRestricted = classifyAbnormalScreenDetail(
    "We've suspended your account because it doesn't follow our Community Standards",
  );
  assert.deepEqual(enRestricted, {
    state: 'restricted',
    reason: '账号已受限或被停用',
  });

  assert.equal(classifyAbnormalScreenDetail('在想些什么 分享新鲜事 上传图片或拍照'), null);
  assert.equal(classifyAbnormalScreenDetail('信任此设备 保存登录信息 上传图片或拍照'), null);
});

test('W13: BluestacksEvidenceRecorder enforces 10-min per-(instance, stage) cooldown and fair per-instance pruning', async () => {
  assert.equal(MAX_BS_EVIDENCE_ENTRIES, 48);
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-bs-ev-'));
  try {
    let now = 1_760_000_000_000;
    const png = mkPng(200, 320);
    const recorder = new BluestacksEvidenceRecorder(dir, 10, () => now);

    // 2 captures within 10 minutes succeed; 3rd returns null
    const c1 = await recorder.capture({
      instanceId: 'inst-a',
      instanceName: 'Pie64_1',
      stage: 'bumper-direct-no-bar',
      reason: 'no bar 1',
      png,
      xml: null,
    });
    now += 1000;
    const c2 = await recorder.capture({
      instanceId: 'inst-a',
      instanceName: 'Pie64_1',
      stage: 'bumper-direct-no-bar',
      reason: 'no bar 2',
      png,
      xml: null,
    });
    now += 1000;
    const c3 = await recorder.capture({
      instanceId: 'inst-a',
      instanceName: 'Pie64_1',
      stage: 'bumper-direct-no-bar',
      reason: 'no bar 3 (throttled)',
      png,
      xml: null,
    });
    assert.ok(c1);
    assert.ok(c2);
    assert.equal(c3, null);

    // Different stage for same instance is still allowed
    now += 1000;
    const cDiffStage = await recorder.capture({
      instanceId: 'inst-a',
      instanceName: 'Pie64_1',
      stage: 'account-checkpoint',
      reason: 'selfie',
      png,
      xml: null,
    });
    assert.ok(cDiffStage);

    // Advancing past 10 minutes resets cooldown window
    now += 600_001;
    const cAfterWindow = await recorder.capture({
      instanceId: 'inst-a',
      instanceName: 'Pie64_1',
      stage: 'bumper-direct-no-bar',
      reason: 'no bar after 10m',
      png,
      xml: null,
    });
    assert.ok(cAfterWindow);

    // Fair per-instance pruning with default maxEntries=48:
    // Seed 5 older files for healthy instance + 46 newer files for flooding broken instance (=51 > 48)
    const fairDir = await mkdtemp(path.join(tmpdir(), 'wb-bs-ev-fair-'));
    try {
      const fairRecorder = new BluestacksEvidenceRecorder(fairDir);
      await mkdir(fairRecorder.dir, { recursive: true });
      const baseTs = 1_760_000_000_000;
      for (let i = 0; i < 5; i++) {
        const stamp = new Date(baseTs + i * 1000).toISOString().replace(/[:.]/g, '-');
        const id = `${stamp}-inst-healthy-stage-${i}`;
        await writeFile(
          path.join(fairRecorder.dir, `${id}.json`),
          JSON.stringify({
            id,
            fileName: `${id}.jpg`,
            jsonFileName: `${id}.json`,
            capturedAt: baseTs + i * 1000,
            instanceId: 'inst-healthy',
            instanceName: 'Healthy',
            fbLiteVersion: null,
            stage: `stage-${i}`,
            reason: 'healthy',
            sizeBytes: 10,
          }),
        );
        await writeFile(path.join(fairRecorder.dir, `${id}.jpg`), png);
      }
      for (let i = 0; i < 45; i++) {
        const stamp = new Date(baseTs + 100_000 + i * 1000).toISOString().replace(/[:.]/g, '-');
        const id = `${stamp}-inst-broken-stage-${i}`;
        await writeFile(
          path.join(fairRecorder.dir, `${id}.json`),
          JSON.stringify({
            id,
            fileName: `${id}.jpg`,
            jsonFileName: `${id}.json`,
            capturedAt: baseTs + 100_000 + i * 1000,
            instanceId: 'inst-broken',
            instanceName: 'Broken',
            fbLiteVersion: null,
            stage: `stage-${i}`,
            reason: 'broken',
            sizeBytes: 10,
          }),
        );
        await writeFile(path.join(fairRecorder.dir, `${id}.jpg`), png);
      }
      // One more capture triggers prune() -> total 51 -> 48, evicting 3 oldest from inst-broken (>8), keeping all 5 of inst-healthy
      const extra = await fairRecorder.capture({
        instanceId: 'inst-other',
        instanceName: 'Other',
        stage: 'account-restricted',
        reason: 'restricted',
        png,
        xml: null,
      });
      assert.ok(extra);
      const list = await fairRecorder.list();
      assert.equal(list.total, 48);
      const healthyCount = list.items.filter((it) => it.instanceId === 'inst-healthy').length;
      const brokenCount = list.items.filter((it) => it.instanceId === 'inst-broken').length;
      assert.equal(healthyCount, 5);
      assert.equal(brokenCount, 42);
      const remainingFiles = await readdir(fairRecorder.dir);
      assert.equal(remainingFiles.filter((f) => f.endsWith('.json')).length, 48);
    } finally {
      await rm(fairDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('W13: reportAbnormalAccountState, syncCurrentIdentityIfNeeded & createScreenOps persist selfie checkpoint & capture evidence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-bs-abn-sync-'));
  const installDir = path.join(dir, 'BlueStacks_nxt');
  await mkdir(installDir, { recursive: true });
  await writeFile(path.join(installDir, 'HD-Player.exe'), '');
  await writeFile(path.join(installDir, 'HD-Adb.exe'), '');
  const server = createServer();
  let port = 0;
  for (let i = 0; i < 16 && port < 5000; i += 1) {
    const candidate = 25000 + Math.floor(Math.random() * 20000);
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(candidate, '127.0.0.1', () => resolve(true));
    });
    if (ok) {
      const addr = server.address();
      if (addr && typeof addr !== 'string') port = addr.port;
    }
  }
  assert.ok(port >= 5000);
  const confPath = path.join(dir, 'bluestacks.conf');
  await writeFile(
    confPath,
    [
      'bst.instance.Pie64_13.display_name="Pie64_13"',
      `bst.instance.Pie64_13.status.adb_port="${port}"`,
      'bst.instance.Pie64_13.fb_width="900"',
      'bst.instance.Pie64_13.fb_height="1600"',
    ].join('\n'),
    'utf8',
  );
  const { db, repo } = createTestRepoAndInstance();
  const inst = repo.upsertDiscoveredInstances([
    {
      instanceKey: 'Pie64_13',
      displayName: 'Pie64_13',
      adbPort: port,
      fbWidth: 900,
      fbHeight: 1600,
      online: true,
      fbLiteInstalled: true,
    },
  ])[0];
  if (!inst) throw new Error('expected instance');
  try {
    repo.savePaths({ installDir, confPath });
    const recorder = new BluestacksEvidenceRecorder(dir);
    const png = mkPng();

    // 1. reportAbnormalAccountState directly persists verification + lastStatus + evidence, and skips evidence on logged-out
    const devCtx = createDeviceRuntimeContext(
      repo,
      {
        recognizeBounds: async () => PIE64_13_SELFIE_OCR,
        close: () => {},
      },
      { evidenceRecorder: recorder },
    );
    devCtx.lastIdentityVerifiedAt.set(inst.id, Date.now());
    const reported = await reportAbnormalAccountState(
      devCtx,
      inst.id,
      'verification',
      '账号触发自拍验证 (Selfie Checkpoint)',
      { png, xml: parseLiteXml(CHECKPOINT_XML, 900, 1600), ocrText: PIE64_13_SELFIE_OCR },
    );
    assert.equal(reported?.accountState, 'verification');
    assert.equal(reported?.lastStatus, '异常拦截：账号触发自拍验证 (Selfie Checkpoint)');
    assert.equal(devCtx.lastIdentityVerifiedAt.has(inst.id), false);
    assert.equal((await recorder.list()).total, 1);

    await reportAbnormalAccountState(devCtx, inst.id, 'logged-out', 'FB Lite 未登录账号', {
      png,
      xml: null,
    });
    assert.equal((await recorder.list()).total, 1);

    // 2. Restore logged-in state & verify syncCurrentIdentityIfNeeded detects abnormal screen even when needsMenuCheck is false (verified recently)
    repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61580000123456',
      accountName: 'Daw Hla',
      numericAccountId: '61580000123456',
      identityType: 'personal',
      fbWidth: 900,
      fbHeight: 1600,
    });
    const ocr: OcrRecognizer = {
      recognizeBounds: async () => PIE64_13_SELFIE_OCR,
      close: () => {},
    };
    const mgr = new BluestacksDeviceManager(repo, ocr, recorder, {
      adbPath: path.join(installDir, 'HD-Adb.exe'),
      runProc: async (_exe, args) => {
        const joined = args.join(' ');
        if (joined.includes('devices')) return Buffer.from(`${inst.serial}\tdevice\n`);
        if (joined.includes('get-state')) return Buffer.from('device\n');
        if (joined.includes('sys.boot_completed')) return Buffer.from('1\n');
        if (joined.includes('pm list packages com.facebook.lite'))
          return Buffer.from('package:com.facebook.lite\n');
        if (joined.includes('wm size')) return Buffer.from('Physical size: 900x1600\n');
        if (joined.includes('exec-out screencap')) return png;
        if (joined.includes('dumpsys activity top')) return Buffer.from('');
        if (joined.includes('exec-out cat')) return Buffer.from(CHECKPOINT_XML);
        return Buffer.from('OK\n');
      },
    });
    // First sync with verifyMenuName=false (needsMenuCheck=false) on non-home checkpoint screen
    const synced = await mgr.syncCurrentIdentityIfNeeded(inst.id, undefined, {
      verifyMenuName: false,
    });
    assert.equal(synced.accountState, 'verification');
    assert.equal(synced.lastStatus, '异常拦截：账号触发自拍验证 (Selfie Checkpoint)');

    // ensureReadyAndLoggedIn throws verification skip immediately
    await assert.rejects(() => mgr.ensureReadyAndLoggedIn(inst.id), /安全验证 \(Checkpoint\)/);

    // 3. createScreenOps.healthy() & reportAbnormalAndThrow() persist state via reportAbnormalAccountState
    repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61580000123456',
      accountName: 'Daw Hla',
      numericAccountId: '61580000123456',
      identityType: 'personal',
      fbWidth: 900,
      fbHeight: 1600,
    });
    const ops = createScreenOps(mgr, ocr, inst, new AbortController().signal);
    await assert.rejects(
      () => ops.healthy(parseLiteXml(CHECKPOINT_XML, 900, 1600), png),
      /Selfie Checkpoint/,
    );
    assert.equal(repo.getInstance(inst.id)?.accountState, 'verification');

    await assert.rejects(
      () =>
        ops.reportAbnormalAndThrow('restricted', 'active-abnormal', {
          xml: null,
          png,
          ocrText: 'Account suspended',
        }),
      /已被封禁或停用/,
    );
    assert.equal(repo.getInstance(inst.id)?.accountState, 'restricted');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W13: runDirectPosts circuit-breaks on no_action_bar selfie screen and invokes onPostSkipped on healthy skips', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-bs-bmp-abn-'));
  const { db, repo, inst } = createTestRepoAndInstance();
  try {
    const png = mkPng();
    const recorder = new BluestacksEvidenceRecorder(dir);
    let currentScreen: 'selfie' | 'home' | 'unavailable' | 'no_bar' = 'selfie';
    let reportCalls = 0;

    const fakeDevices = {
      ensureReadyAndLoggedIn: async () => inst,
      getEvidenceRecorder: () => recorder,
      openDeepLink: async () => {},
      dumpXml: async () => {
        if (currentScreen === 'home') return parseLiteXml(HOME_XML, 900, 1600);
        if (currentScreen === 'selfie') return parseLiteXml(CHECKPOINT_XML, 900, 1600);
        return parseLiteXml(POST_CARD_NO_BAR_XML, 900, 1600);
      },
      screencap: async () => png,
      tap900: async () => {},
      swipe900: async () => {},
      keyevent: async () => {},
      detectAbnormalScreen: async () => (currentScreen === 'selfie' ? 'verification' : null),
      detectAbnormalScreenDetail: async () =>
        currentScreen === 'selfie'
          ? {
              state: 'verification',
              reason: '账号触发自拍验证 (Selfie Checkpoint)',
              ocrText: PIE64_13_SELFIE_OCR,
              png,
            }
          : null,
      reportAbnormalAccountState: async (
        id: string,
        state: 'logged-out' | 'verification' | 'restricted',
        reason?: string,
      ) => {
        reportCalls++;
        const saved = repo.saveInspectionResult({
          id,
          fbLiteInstalled: true,
          accountState: state,
          fbWidth: 900,
          fbHeight: 1600,
        });
        repo.saveLastStatus(id, `异常拦截：${reason ?? state}`);
        return saved;
      },
    } as unknown as BluestacksDeviceManager;

    const ocr: OcrRecognizer = {
      recognizeBounds: async () =>
        currentScreen === 'unavailable' ? '此内容目前无法查看 content is not available' : '',
      close: () => {},
    };

    const runner = new BluestacksGroupBumperRunner(
      {
        eligibility: () => ({ today: 0, postCount: 0, duplicate: false, allowed: true }),
        pickComment: () => null,
        recordBump: () => true,
        saveInspectionResult: (input) => repo.saveInspectionResult(input),
      },
      { applyResolvedTargetMetadata: () => {} },
      fakeDevices,
      ocr,
    );

    const posts = [
      {
        postCode: 'P-1',
        postId: '111',
        postUrl: 'https://www.facebook.com/groups/222/posts/111/',
        groupId: '222',
        groupName: 'G222',
        pageId: '333',
        pageName: 'P333',
      },
      {
        postCode: 'P-2',
        postId: '112',
        postUrl: 'https://www.facebook.com/groups/222/posts/112/',
        groupId: '222',
        groupName: 'G222',
        pageId: '333',
        pageName: 'P333',
      },
    ];

    // 1. Selfie checkpoint stops loop immediately with AccountCircuitBreakError & persists state
    await assert.rejects(
      () =>
        runner.runDirectPosts(
          inst.id,
          posts,
          BumperSettings.parse({}),
          [],
          new AbortController().signal,
          { status: () => {} },
          { groupBumpMode: 'direct' },
        ),
      (err: unknown) => err instanceof AccountCircuitBreakError,
    );
    assert.equal(reportCalls, 1);
    assert.equal(repo.getInstance(inst.id)?.accountState, 'verification');

    // 2. Healthy skip paths invoke onPostSkipped with exact reasons
    const skippedEvents: Array<{ postCode: string; postId: string; reason: string }> = [];
    currentScreen = 'home';
    await runner.runDirectPosts(
      inst.id,
      [
        posts[0] ?? {
          postCode: 'P-1',
          postId: '111',
          postUrl: 'https://www.facebook.com/groups/222/posts/111/',
          groupId: '222',
          groupName: 'G',
          pageId: '333',
          pageName: 'P',
        },
      ],
      BumperSettings.parse({}),
      [],
      new AbortController().signal,
      {
        status: () => {},
        onPostSkipped: (info) => {
          skippedEvents.push(info);
        },
      },
      { groupBumpMode: 'direct' },
    );
    currentScreen = 'unavailable';
    await runner.runDirectPosts(
      inst.id,
      [
        posts[0] ?? {
          postCode: 'P-1',
          postId: '111',
          postUrl: 'https://www.facebook.com/groups/222/posts/111/',
          groupId: '222',
          groupName: 'G',
          pageId: '333',
          pageName: 'P',
        },
      ],
      BumperSettings.parse({}),
      [],
      new AbortController().signal,
      {
        status: () => {},
        onPostSkipped: (info) => {
          skippedEvents.push(info);
        },
      },
      { groupBumpMode: 'direct' },
    );
    currentScreen = 'no_bar';
    await runner.runDirectPosts(
      inst.id,
      [
        posts[1] ?? {
          postCode: 'P-2',
          postId: '112',
          postUrl: 'https://www.facebook.com/groups/222/posts/112/',
          groupId: '222',
          groupName: 'G',
          pageId: '333',
          pageName: 'P',
        },
      ],
      BumperSettings.parse({}),
      [],
      new AbortController().signal,
      {
        status: () => {},
        onPostSkipped: (info) => {
          skippedEvents.push(info);
        },
      },
      { groupBumpMode: 'direct' },
    );
    assert.deepEqual(skippedEvents, [
      { postCode: 'P-1', postId: '111', reason: 'home_tab_bar' },
      { postCode: 'P-1', postId: '111', reason: 'content_unavailable' },
      { postCode: 'P-2', postId: '112', reason: 'no_action_bar' },
    ]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W13: runFeedBumperFlow strictly skips posts when copyLinkFromMoreMenu returns null (no synthetic postId)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-bs-feed-skip-'));
  const store = await WorkspaceStore.open(path.join(dir, 'workspace.sqlite'));
  try {
    const inst = store.bluestacks.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_feed',
        displayName: 'Pie64_feed',
        adbPort: 5699,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ])[0];
    if (!inst) throw new Error('expected inst');
    const loggedIn = store.bluestacks.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61580000999111',
      accountName: 'Tester',
      numericAccountId: '61580000999111',
      identityType: 'personal',
      fbWidth: 900,
      fbHeight: 1600,
    });
    store.groupBumper.upsertTargets('pages', {
      items: [{ id: '61580000222333', name: 'Target Page', folderId: null }],
    });
    const pages = store.bluestacks.targets('pages');
    const png = mkPng();
    let cardShown = false;

    const fakeDevices = {
      ensureReadyAndLoggedIn: async () => loggedIn,
      openDeepLink: async () => {},
      detectAbnormalScreen: async () => null,
      detectAbnormalScreenDetail: async () => null,
      dumpXml: async () => {
        if (!cardShown) {
          cardShown = true;
          return parseLiteXml(POST_CARD_WITH_BAR_XML, 900, 1600);
        }
        return parseLiteXml(GROUP_FEED_NO_HOME_XML, 900, 1600);
      },
      screencap: async () => png,
      swipe900: async () => {},
      tap900: async () => {},
      keyevent: async () => {},
      copyLinkFromMoreMenu: async () => null,
    } as unknown as BluestacksDeviceManager;

    await runFeedBumperFlow(
      {
        repo: store.bluestacks,
        targetAvatarUpdater: { applyResolvedTargetMetadata: () => {} },
        devices: fakeDevices,
        ocr: {
          recognizeBounds: async (_p, b) => (b.y2 <= 260 ? 'Target Page' : ''),
          close: () => {},
        },
        postClaims: new Set<string>(),
        commentClaims: new Set<string>(),
      },
      inst.id,
      [],
      pages,
      BumperSettings.parse({ maxPostsPerPage: 1, likeProbability: 100, commentProbability: 0 }),
      new AbortController().signal,
      { status: () => {}, added: () => {} },
      'page',
    );

    assert.equal(store.bluestacks.total('page'), 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('W13: closeInstanceForce preserves abnormal lastStatus and recordBsFailure filters risk/stop & formats errors', async () => {
  const { db, repo, inst } = createTestRepoAndInstance();
  try {
    const idAbnormal = inst.id;
    const idNormal = deterministicBluestacksId('Pie64_normal');
    repo.upsertDiscoveredInstances([
      {
        instanceKey: 'Pie64_normal',
        displayName: 'Pie64_normal',
        adbPort: 5697,
        fbWidth: 900,
        fbHeight: 1600,
        online: true,
        fbLiteInstalled: true,
      },
    ]);
    repo.saveInspectionResult({
      id: idAbnormal,
      fbLiteInstalled: true,
      accountState: 'verification',
      fbWidth: 900,
      fbHeight: 1600,
    });
    repo.saveLastStatus(idAbnormal, '异常拦截：账号触发自拍验证 (Selfie Checkpoint)');
    repo.saveInspectionResult({
      id: idNormal,
      fbLiteInstalled: true,
      accountState: 'logged-in',
      accountId: '61580000111222',
      accountName: 'Normal',
      fbWidth: 900,
      fbHeight: 1600,
    });
    repo.saveLastStatus(idNormal, '在线就绪');

    const insertedFailures: Array<{ errorReason?: string }> = [];
    const ctx = createBluestacksServiceContext(
      repo as unknown as BluestacksServiceRepository,
      {
        getOnlineKeys: () => new Set(),
        discoverInstances: async () => ({
          instances: repo.listInstances(),
          config: {
            installDir: null,
            confPath: null,
            detectedInstallDir: null,
            detectedConfPath: null,
            adbReady: true,
            playerReady: true,
            confReady: true,
            apkPath: null,
            detectedApkPath: null,
            effectiveApkPath: null,
            apkReady: true,
            apkPathInvalid: false,
            error: null,
          },
        }),
        launchInstance: async () => inst,
        closeInstance: async () => {},
        inspectAccount: async () => inst,
      } satisfies BluestacksDeviceController,
      { run: async () => {} } satisfies BluestacksBumperRunnerPort,
    );
    ctx.postBumpRecords = {
      insert: (row: Parameters<PostBumpRecordsPort['insert']>[0]) => {
        insertedFailures.push({ errorReason: row.errorReason });
        return {
          id: 'r-1',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          recordType: row.recordType,
          carrier: row.carrier,
          status: row.status,
          profileId: row.profileId ?? '',
          accountId: row.accountId ?? '',
          accountName: row.accountName ?? '',
          groupId: row.groupId ?? '',
          groupName: row.groupName ?? '',
          pageId: row.pageId ?? '',
          pageName: row.pageName ?? '',
          postId: row.postId ?? '',
          postUrl: row.postUrl ?? '',
          captionPreview: row.captionPreview ?? '',
          errorReason: row.errorReason ?? '',
        };
      },
      list: () => ({ items: [], total: 0 }),
      summary: () => ({ total: 0, success: 0, failed: 0, skipped: 0 }),
    } as unknown as PostBumpRecordsPort;

    await closeInstanceForce(ctx, idAbnormal);
    assert.equal(
      repo.getInstance(idAbnormal)?.lastStatus,
      '异常拦截：账号触发自拍验证 (Selfie Checkpoint)',
    );

    await closeInstanceForce(ctx, idNormal);
    assert.equal(repo.getInstance(idNormal)?.lastStatus, '排班结束已自动关闭');

    // Filtered out: risk limit & manual stop
    recordBsFailure(ctx, {
      recordType: 'post',
      carrier: 'bluestacks',
      status: 'failed',
      profileId: idNormal,
      errorReason: 'RISK_LIMIT_REACHED:今日已达蓝蝶风控安全上限',
    });
    recordBsFailure(ctx, {
      recordType: 'post',
      carrier: 'bluestacks',
      status: 'failed',
      profileId: idNormal,
      errorReason: 'TASK_STOPPED',
    });
    const testMaterial: PosterMaterial = {
      id: 'm1',
      caption: 'hi',
      mediaSource: '',
      background: 'plain',
      aiLabel: 'default',
      localFilePath: null,
      mediaKind: 'none',
      cacheStatus: 'ready',
      cacheError: null,
      selected: true,
      usedCount: 0,
      sortOrder: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    recordBsPosterTargetFailure(ctx, idNormal, {
      groupId: '1',
      groupName: 'G1',
      isTimeline: false,
      material: testMaterial,
      reason: '已手动停止',
    });
    assert.equal(insertedFailures.length, 0);

    // Real failure gets formatted cleanly (no Call log / ANSI noise)
    recordBsPosterTargetFailure(ctx, idNormal, {
      groupId: '1',
      groupName: 'G1',
      isTimeline: false,
      material: testMaterial,
      reason:
        'locator.click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator(\'[data-testid="poster-editor"]\')',
    });
    assert.equal(insertedFailures.length, 1);
    assert.equal(insertedFailures[0]?.errorReason?.includes('Call log'), false);
    assert.ok((insertedFailures[0]?.errorReason?.length ?? 0) > 0);
  } finally {
    db.close();
  }
});

test('W13: runDirectPostsForSheet forwards onPostSkipped callback to runner.runDirectPosts', async () => {
  const { db, repo, inst } = createTestRepoAndInstance();
  try {
    const forwardedSkips: Array<{ postCode: string; postId?: string; reason: string }> = [];
    const ctx = createBluestacksServiceContext(
      repo as unknown as BluestacksServiceRepository,
      {
        getOnlineKeys: () => new Set([inst.instanceKey]),
        discoverInstances: async () => ({
          instances: [inst],
          config: {
            installDir: null,
            confPath: null,
            detectedInstallDir: null,
            detectedConfPath: null,
            adbReady: true,
            playerReady: true,
            confReady: true,
            apkPath: null,
            detectedApkPath: null,
            effectiveApkPath: null,
            apkReady: true,
            apkPathInvalid: false,
            error: null,
          },
        }),
        launchInstance: async () => inst,
        closeInstance: async () => {},
        inspectAccount: async () => inst,
      } satisfies BluestacksDeviceController,
      {
        run: async () => {},
        runDirectPosts: async (_instanceId, posts, _settings, _comments, _signal, callbacks) => {
          for (const p of posts) {
            await callbacks.onPostSkipped?.({
              postCode: p.postCode ?? p.postId,
              postId: p.postId,
              reason: 'content_unavailable',
            });
          }
          return { bumped: 0, attempted: posts.length };
        },
      } satisfies BluestacksBumperRunnerPort,
    );

    await runDirectPostsForSheet(ctx, {
      instanceId: inst.id,
      posts: [
        {
          postCode: 'CODE-1',
          postId: '998877',
          postUrl: 'https://www.facebook.com/groups/111/posts/998877/',
          groupId: '111',
          groupName: 'G1',
          pageId: '222',
          pageName: 'P1',
        },
      ],
      settings: BumperSettings.parse({}),
      commentPool: [],
      onPostSkipped: (info) => {
        forwardedSkips.push(info);
      },
    });

    assert.deepEqual(forwardedSkips, [
      { postCode: 'CODE-1', postId: '998877', reason: 'content_unavailable' },
    ]);
  } finally {
    db.close();
  }
});

test('W13: offline abnormal status is preserved by closeInstancesOp and prioritized in buildDefaultInstanceStatus', async () => {
  const { db, repo, inst } = createTestRepoAndInstance();
  try {
    repo.saveInspectionResult({
      id: inst.id,
      fbLiteInstalled: true,
      accountState: 'verification',
      fbWidth: 900,
      fbHeight: 1600,
    });
    repo.saveLastStatus(inst.id, '异常拦截：账号触发自拍验证 (Selfie Checkpoint)');
    const closedInst = {
      ...inst,
      online: false,
      accountState: 'verification' as const,
      lastStatus: '已关闭',
    };
    const autoClosedInst = {
      ...inst,
      online: false,
      accountState: 'verification' as const,
      lastStatus: '排班结束已自动关闭',
    };
    const selfieInst = {
      ...inst,
      online: false,
      accountState: 'verification' as const,
      lastStatus: '异常拦截：账号触发自拍验证 (Selfie Checkpoint)',
    };
    const restrictedClosedInst = {
      ...inst,
      online: false,
      accountState: 'restricted' as const,
      lastStatus: '已关闭',
    };

    const ctx = createBluestacksServiceContext(
      repo as unknown as BluestacksServiceRepository,
      {
        getOnlineKeys: () => new Set(),
        discoverInstances: async () => ({
          instances: [inst],
          config: {
            installDir: null,
            confPath: null,
            detectedInstallDir: null,
            detectedConfPath: null,
            adbReady: true,
            playerReady: true,
            confReady: true,
            apkPath: null,
            detectedApkPath: null,
            effectiveApkPath: null,
            apkReady: true,
            apkPathInvalid: false,
            error: null,
          },
        }),
        launchInstance: async () => inst,
        closeInstance: async () => {},
        inspectAccount: async () => inst,
      } satisfies BluestacksDeviceController,
      {
        run: async () => {},
      } satisfies BluestacksBumperRunnerPort,
    );

    assert.equal(buildDefaultInstanceStatus(ctx, closedInst), '需安全验证 (Checkpoint)');
    assert.equal(buildDefaultInstanceStatus(ctx, autoClosedInst), '需安全验证 (Checkpoint)');
    assert.equal(
      buildDefaultInstanceStatus(ctx, selfieInst),
      '异常拦截：账号触发自拍验证 (Selfie Checkpoint)',
    );
    assert.equal(buildDefaultInstanceStatus(ctx, restrictedClosedInst), '账号受限/停用');

    await closeInstancesOp(ctx, { instanceIds: [inst.id] });
    assert.equal(
      repo.getInstance(inst.id)?.lastStatus,
      '异常拦截：账号触发自拍验证 (Selfie Checkpoint)',
    );
  } finally {
    db.close();
  }
});
