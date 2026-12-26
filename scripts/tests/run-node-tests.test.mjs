import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSupervisedNodeTests } from '../run-node-tests.mjs';

test('runSupervisedNodeTests runs isolated per-file suites, fails strictly on assertion errors, kills hung children, and rejects idle post-summary handle leaks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-supervisor-'));
  try {
    const passFile = path.join(tmpDir, 'pass.test.mjs');
    const failFile = path.join(tmpDir, 'fail.test.mjs');
    const hangFile = path.join(tmpDir, 'hang.test.mjs');
    const leakFile = path.join(tmpDir, 'leak.test.mjs');

    fs.writeFileSync(
      passFile,
      `import test from 'node:test';
import assert from 'node:assert/strict';
test('passes cleanly', () => { assert.equal(1 + 1, 2); });
`,
      'utf8',
    );
    fs.writeFileSync(
      failFile,
      `import test from 'node:test';
import assert from 'node:assert/strict';
test('fails strictly', () => { assert.equal(1 + 1, 3); });
`,
      'utf8',
    );
    fs.writeFileSync(
      hangFile,
      `import test from 'node:test';
test('simulates mid-test hang', async () => {
  await new Promise(() => {});
});
`,
      'utf8',
    );
    fs.writeFileSync(
      leakFile,
      `import test from 'node:test';
test('simulates idle refd interval leak after test passes', () => {
  setInterval(() => {}, 60_000);
});
`,
      'utf8',
    );

    // 1. Passing file succeeds cleanly
    await runSupervisedNodeTests({
      cwd: tmpDir,
      files: ['pass.test.mjs'],
      concurrency: 1,
      defaultTimeoutMs: 10_000,
    });

    // 2. Failing assertion throws strictly (never swallowed)
    await assert.rejects(
      () =>
        runSupervisedNodeTests({
          cwd: tmpDir,
          files: ['fail.test.mjs'],
          concurrency: 1,
          defaultTimeoutMs: 10_000,
        }),
      /fail\.test\.mjs/,
    );

    // 3. Mid-test hung process is terminated promptly by external OS watchdog
    const t0 = Date.now();
    await assert.rejects(
      () =>
        runSupervisedNodeTests({
          cwd: tmpDir,
          files: ['hang.test.mjs'],
          concurrency: 1,
          defaultTimeoutMs: 2_000,
        }),
      /hang\.test\.mjs/,
    );
    assert.ok(Date.now() - t0 < 12_000, 'Expected hung child to be killed promptly');

    // 4. Idle post-summary leaked handle (~0% CPU) is NEVER masked and fails strictly!
    await assert.rejects(
      () =>
        runSupervisedNodeTests({
          cwd: tmpDir,
          files: ['leak.test.mjs'],
          concurrency: 1,
          defaultTimeoutMs: 15_000,
          postSummaryGraceMs: 1_000,
        }),
      /leak\.test\.mjs/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
