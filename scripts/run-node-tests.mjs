import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './run-node.mjs';

const LONG_SUITE_BUDGET_MS = new Map([
  ['dist/tests/bluestacks.test.js', 540_000],
  ['dist/tests/w9-humanization-and-nav-e2e.test.js', 300_000],
  ['dist/tests/w5-bluestacks.test.js', 240_000],
  ['scripts/tests/release-installer-aliases.test.mjs', 240_000],
  ['dist/tests/w8-bluestacks-bumper-fixes.test.js', 180_000],
  ['dist/tests/w8-high-value-e2e.test.js', 180_000],
  ['dist/tests/w7-bluestacks-dual-fixes.test.js', 180_000],
  ['dist/tests/w15-sheets-queue-and-pending-p1.test.js', 180_000],
  ['dist/tests/w15-bs-and-sheets-p0.test.js', 180_000],
  ['dist/tests/w13-bs-abnormal-and-evidence.test.js', 180_000],
  ['dist/tests/fb-automation-hardening.test.js', 180_000],
]);

const DEFAULT_TIMEOUT_MS = 90_000;
const FAST_CPU_SPIN_LIMIT_SEC = 30;
const LONG_CPU_SPIN_LIMIT_SEC = 120;
const POST_SUMMARY_GRACE_MS = 8_000;
const TEARDOWN_CPU_SAMPLE_MS = 2_000;
const TEARDOWN_SPIN_DELTA_SEC = 1.2;

function normalizeRel(filePath) {
  return filePath.replace(/\\/g, '/');
}

export function collectNodeTestFiles(baseDir = root) {
  const dirs = [
    { rel: 'dist/tests', suffix: '.test.js' },
    { rel: 'dist/tests/bridge', suffix: '.test.js' },
    { rel: 'dist/tests/mcp', suffix: '.test.js' },
    { rel: 'scripts/tests', suffix: '.test.mjs' },
  ];
  const files = [];
  for (const { rel, suffix } of dirs) {
    const abs = path.join(baseDir, rel);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(suffix)) {
        files.push(normalizeRel(path.join(rel, entry.name)));
      }
    }
  }
  files.sort((a, b) => {
    const ba = LONG_SUITE_BUDGET_MS.get(a) ?? 0;
    const bb = LONG_SUITE_BUDGET_MS.get(b) ?? 0;
    if (ba !== bb) return bb - ba;
    return a.localeCompare(b);
  });
  return files;
}

export function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      // Process may have already exited
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process may have already exited
  }
}

function parseNodeTestSummary(output) {
  const readMetric = (label) => {
    const re = new RegExp(`^ℹ\\s+${label}\\s+(\\d+)\\s*$`, 'gm');
    let match;
    let last = 0;
    while ((match = re.exec(output)) !== null) {
      last = Number(match[1]);
    }
    return last;
  };
  return {
    tests: readMetric('tests'),
    pass: readMetric('pass'),
    fail: readMetric('fail'),
    cancelled: readMetric('cancelled'),
    skipped: readMetric('skipped'),
  };
}

function hasTrailingDurationSummary(output) {
  const trimmed = output.trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trim();
  return /^ℹ\s+duration_ms\s+[\d.]+$/.test(lastLine);
}

function queryWindowsCpuSeconds(pids) {
  if (process.platform !== 'win32' || !pids.length) return Promise.resolve(new Map());
  const list = pids.filter((id) => Number.isInteger(id) && id > 0).join(',');
  if (!list) return Promise.resolve(new Map());
  const psScript = `Get-Process -Id @(${list}) -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)=$([math]::Round($_.CPU,2))" }`;
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      (err, stdout) => {
        const out = new Map();
        if (!err && stdout) {
          for (const line of stdout.split(/\r?\n/)) {
            const m = /^(\d+)=([0-9.]+)$/.exec(line.trim());
            if (m) out.set(Number(m[1]), Number(m[2]));
          }
        }
        resolve(out);
      },
    );
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function runSingleTestFile(file, activeChildren, timeoutMs, cwd, postSummaryGraceMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const innerTimeoutMs = Math.max(10_000, timeoutMs - 5_000);
    // Run each file in its own fresh OS process with --test-isolation=none to avoid
    // Node v24 Windows nested --test-isolation=process child IPC hangs while keeping
    // 100% OS-level process isolation per test file.
    const child = spawn(
      process.execPath,
      ['--test', '--test-isolation=none', `--test-timeout=${innerTimeoutMs}`, file],
      {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const chunks = [];
    let outputBytes = 0;
    const MAX_CAPTURE_BYTES = 512 * 1024;
    let settled = false;
    let killedReason = null;
    let teardownSpinReaped = false;
    let postSummaryTimer = null;
    let checkingTeardown = false;

    const clearPostSummaryTimer = () => {
      if (postSummaryTimer) {
        clearTimeout(postSummaryTimer);
        postSummaryTimer = null;
      }
    };

    const schedulePostSummaryCheck = () => {
      clearPostSummaryTimer();
      if (settled || checkingTeardown) return;
      const snapshot = Buffer.concat(chunks).toString('utf8');
      if (!hasTrailingDurationSummary(snapshot)) return;
      const summary = parseNodeTestSummary(snapshot);
      if (summary.tests <= 0) return;

      postSummaryTimer = setTimeout(async () => {
        if (settled || checkingTeardown) return;
        checkingTeardown = true;
        try {
          const pid = child.pid ?? 0;
          if (process.platform === 'win32' && pid > 0) {
            const c1 = (await queryWindowsCpuSeconds([pid])).get(pid);
            await sleep(TEARDOWN_CPU_SAMPLE_MS);
            if (settled) return;
            const c2 = (await queryWindowsCpuSeconds([pid])).get(pid);
            const deltaCpu = c1 !== undefined && c2 !== undefined ? c2 - c1 : 0;
            if (deltaCpu >= TEARDOWN_SPIN_DELTA_SEC) {
              // Node v24 Windows C++ teardown 100% CPU spin after all tests & hooks completed.
              // Reap cleanly and settle strictly by the completed test summary.
              teardownSpinReaped = true;
              console.warn(
                `[node:test TEARDOWN_SPIN_GUARD] ${file} completed ${summary.tests} tests (pass=${summary.pass}, fail=${summary.fail}) then spun at 100% CPU in Node teardown (Δcpu=+${deltaCpu.toFixed(2)}s/${TEARDOWN_CPU_SAMPLE_MS / 1000}s); reaping pid=${pid}`,
              );
              killProcessTree(pid);
              return;
            }
          }
          // Still alive with ~0% CPU after summary: genuine leaked JS handle (timer/socket/worker).
          record.triggerKill(`POST_SUMMARY_HANDLE_LEAK_${Math.round(postSummaryGraceMs / 1000)}s`);
        } finally {
          checkingTeardown = false;
        }
      }, postSummaryGraceMs);
      postSummaryTimer.unref?.();
    };

    const append = (chunk) => {
      if (outputBytes < MAX_CAPTURE_BYTES) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        outputBytes += buf.length;
        chunks.push(buf);
      }
      schedulePostSummaryCheck();
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const record = {
      file,
      pid: child.pid ?? 0,
      startedAt,
      timeoutMs,
      cpuLimitSec:
        timeoutMs > DEFAULT_TIMEOUT_MS ? LONG_CPU_SPIN_LIMIT_SEC : FAST_CPU_SPIN_LIMIT_SEC,
      triggerKill(reason) {
        if (killedReason || teardownSpinReaped) return;
        killedReason = reason;
        killProcessTree(child.pid);
      },
    };
    activeChildren.set(file, record);

    const wallTimer = setTimeout(() => {
      record.triggerKill(`WALL_TIMEOUT_${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    wallTimer.unref?.();

    const finish = (code, signal, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      clearPostSummaryTimer();
      activeChildren.delete(file);
      const output = Buffer.concat(chunks).toString('utf8');
      const summary = parseNodeTestSummary(output);
      const elapsedMs = Date.now() - startedAt;
      const ok = teardownSpinReaped
        ? !spawnErr && summary.tests > 0 && summary.fail === 0 && summary.cancelled === 0
        : !spawnErr && !killedReason && code === 0 && summary.fail === 0 && summary.cancelled === 0;
      resolve({
        file,
        ok,
        code,
        signal,
        killedReason,
        teardownSpinReaped,
        spawnErr: spawnErr ? String(spawnErr) : null,
        elapsedMs,
        summary,
        output,
      });
    };

    child.once('error', (err) => finish(-1, null, err));
    child.once('exit', (code, signal) => finish(code, signal, null));
  });
}

export async function runSupervisedNodeTests(options = {}) {
  const cwd = options.cwd ?? root;
  const files = options.files ?? collectNodeTestFiles(cwd);
  if (!files.length) throw new Error('No node:test files discovered');

  const requestedConcurrency = Number(options.concurrency ?? process.env.WB_TEST_CONCURRENCY ?? 6);
  const concurrency = Math.max(1, Math.min(12, Math.floor(requestedConcurrency) || 6));
  const postSummaryGraceMs = options.postSummaryGraceMs ?? POST_SUMMARY_GRACE_MS;
  const activeChildren = new Map();

  const cleanupAll = () => {
    for (const rec of activeChildren.values()) {
      killProcessTree(rec.pid);
    }
  };
  const onSigInt = () => {
    cleanupAll();
    process.exit(130);
  };
  const onSigTerm = () => {
    cleanupAll();
    process.exit(143);
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  const startedAt = Date.now();
  let nextIdx = 0;
  let completed = 0;
  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;
  let totalSkipped = 0;
  let totalCancelled = 0;
  let teardownSpinReapedCount = 0;
  const failures = [];
  let cpuPolling = false;

  console.log(
    `Running ${files.length} node:test files (isolated process per file, concurrency=${concurrency})...`,
  );

  const watchdog = setInterval(async () => {
    const running = [...activeChildren.values()];
    if (!running.length) return;
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const activeSummary = running
      .map((r) => `${path.basename(r.file)}(${Math.round((Date.now() - r.startedAt) / 1000)}s)`)
      .join(', ');
    console.log(
      `[node:test ${completed}/${files.length} · ${elapsedSec}s] active(${running.length}): ${activeSummary}`,
    );
    if (process.platform === 'win32' && !cpuPolling) {
      const longRunning = running.filter((r) => Date.now() - r.startedAt >= 25_000);
      if (longRunning.length > 0) {
        cpuPolling = true;
        try {
          const cpuMap = await queryWindowsCpuSeconds(longRunning.map((r) => r.pid));
          for (const rec of longRunning) {
            const cpuSec = cpuMap.get(rec.pid) ?? 0;
            if (cpuSec >= rec.cpuLimitSec) {
              console.error(
                `[node:test WATCHDOG] Killing ${rec.file} (pid=${rec.pid}, cpu=${cpuSec}s >= ${rec.cpuLimitSec}s)`,
              );
              rec.triggerKill(`CPU_SPIN_${cpuSec}s`);
            }
          }
        } finally {
          cpuPolling = false;
        }
      }
    }
  }, 30_000);
  watchdog.unref?.();

  const worker = async () => {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      const file = files[idx];
      if (!file) break;
      const timeoutMs =
        options.timeoutOverrides?.get(file) ??
        LONG_SUITE_BUDGET_MS.get(file) ??
        options.defaultTimeoutMs ??
        DEFAULT_TIMEOUT_MS;
      const res = await runSingleTestFile(file, activeChildren, timeoutMs, cwd, postSummaryGraceMs);
      completed += 1;
      totalTests += res.summary.tests;
      totalPass += res.summary.pass;
      totalFail += res.summary.fail;
      totalSkipped += res.summary.skipped;
      totalCancelled += res.summary.cancelled;
      if (res.teardownSpinReaped) teardownSpinReapedCount += 1;
      if (!res.ok) {
        failures.push(res);
        console.error(
          `✖ ${file} (${Math.round(res.elapsedMs)}ms, code=${res.code}, reason=${res.killedReason ?? res.spawnErr ?? 'TEST_FAILED'})`,
        );
      } else if (completed % 25 === 0 || completed === files.length) {
        console.log(
          `✔ node:test progress ${completed}/${files.length} files (${totalPass} pass, ${failures.length} failed files, ${Math.round((Date.now() - startedAt) / 1000)}s)`,
        );
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));
  } finally {
    clearInterval(watchdog);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    cleanupAll();
  }

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `node:test summary: ${files.length - failures.length}/${files.length} files passed · tests ${totalTests} · pass ${totalPass} · fail ${totalFail} · cancelled ${totalCancelled} · skipped ${totalSkipped} · teardownSpinReaped ${teardownSpinReapedCount} · ${totalSec}s`,
  );

  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`\n===== FAILED FILE: ${f.file} (${f.killedReason ?? `exit ${f.code}`}) =====`);
      console.error(f.output.trim() || '(no output)');
    }
    throw new Error(
      `node:test failed in ${failures.length} file(s): ${failures.map((f) => f.file).join(', ')}`,
    );
  }
}
