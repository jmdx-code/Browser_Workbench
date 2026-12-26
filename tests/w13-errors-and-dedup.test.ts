import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  formatReadableErrorReason,
  isAccountAbnormalError,
  isUncertainAutomationError,
  normalizeAutomationError,
} from '../src/shared/automation-errors.js';
import {
  extractFacebookPostIdFromUrl,
  extractPendingPostIdFromUrl,
  isDirectFacebookPostUrl,
  isPendingApprovalFacebookPostUrl,
} from '../src/shared/google-sheets-metrics.js';
import {
  SqlitePostBumpRecordsRepository,
  ensurePostBumpRecordsSchema,
  syncPosterLogToPostBumpRecords,
} from '../src/infrastructure/post-bump-records-store.js';
import { applyBaselineSchemaV62 } from '../src/infrastructure/persistence/baseline-schema-v62.js';
import {
  deduplicatePostBumpRecordsV66,
  initializeOrMigrateWorkspaceDb,
  workspaceSchemaVersion,
} from '../src/infrastructure/persistence/workspace-migrations.js';

test('automation-errors normalizes Playwright, Facebook, risk, account, and uncertain patterns', () => {
  const closed = normalizeAutomationError(
    '\u001b[31mTarget page, context or browser has been closed\nCall log:\n  - waiting for locator("div")\u001b[39m',
  );
  assert.equal(closed.code, 'BROWSER_CLOSED');
  assert.equal(closed.category, 'transient_runtime');
  assert.equal(closed.retryable, true);
  assert.equal(closed.message, '浏览器窗口或标签页已关闭，操作中断');

  const openerTimeout = normalizeAutomationError(
    '\u001b[31mlocator.click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator(\'[data-testid="composer-opener"]\')\u001b[39m',
  );
  assert.equal(openerTimeout.code, 'COMPOSER_OPENER_TIMEOUT');
  assert.equal(openerTimeout.category, 'transient_runtime');
  assert.equal(openerTimeout.retryable, true);

  const editorTimeout = normalizeAutomationError(
    'locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator(".poster-editor")',
  );
  assert.equal(editorTimeout.code, 'POSTER_EDITOR_TIMEOUT');
  assert.equal(editorTimeout.category, 'transient_runtime');
  assert.equal(editorTimeout.retryable, true);

  const otherLocatorTimeout = normalizeAutomationError(
    'locator.fill: Timeout 8000ms exceeded.\nCall log:\n  - waiting for locator("textarea")',
  );
  assert.equal(otherLocatorTimeout.code, 'LOCATOR_TIMEOUT');
  assert.equal(otherLocatorTimeout.category, 'transient_runtime');
  assert.equal(otherLocatorTimeout.retryable, true);

  const cpCode = normalizeAutomationError('FACEBOOK_ACCOUNT_VERIFICATION_REQUIRED');
  assert.equal(cpCode.code, 'ACCOUNT_VERIFICATION');
  assert.equal(cpCode.category, 'account_verification');
  assert.equal(cpCode.shouldCircuitBreakAccount, true);
  assert.equal(cpCode.retryable, false);
  assert.equal(isAccountAbnormalError('FACEBOOK_ACCOUNT_VERIFICATION_REQUIRED'), 'verification');

  const notReady = normalizeAutomationError('FACEBOOK_COMPOSER_NOT_READY');
  assert.equal(notReady.code, 'COMPOSER_NOT_READY');
  assert.equal(notReady.category, 'target_unavailable');
  assert.equal(notReady.retryable, false);

  const submitNotReady = normalizeAutomationError('FACEBOOK_POST_SUBMIT_NOT_READY');
  assert.equal(submitNotReady.code, 'POST_SUBMIT_NOT_READY');
  assert.equal(submitNotReady.category, 'transient_runtime');
  assert.equal(submitNotReady.retryable, true);

  const docUnverified = normalizeAutomationError('FACEBOOK_REVIEW_CONTENT_OR_DOCUMENT_UNVERIFIED');
  assert.equal(docUnverified.code, 'PUBLISH_UNVERIFIED');
  assert.equal(docUnverified.category, 'uncertain_side_effect');
  assert.equal(docUnverified.isUncertain, true);
  assert.equal(docUnverified.retryable, false);

  for (const raw of [
    'UNKNOWN: 未获取到界面节点树',
    '未检测到发布成功提示',
    '主动回查 3 次未匹配到新帖',
    '发布结果未确认',
    '已记入待核对列表',
    '结果待核对',
  ]) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.code, 'UNCERTAIN_RESULT', raw);
    assert.equal(res.category, 'uncertain_side_effect', raw);
    assert.equal(res.isUncertain, true, raw);
    assert.equal(res.retryable, false, raw);
    assert.equal(isUncertainAutomationError(raw), true, raw);
  }

  for (const raw of ['RISK_LIMIT', '触发日限额', '已达操作上限']) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.code, 'RISK_LIMIT', raw);
    assert.equal(res.category, 'risk_limit', raw);
    assert.equal(res.retryable, false, raw);
  }

  for (const raw of ['账号受限', '账号封禁', '已停用', 'restricted', 'suspended', 'disabled']) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.category, 'account_restricted', raw);
    assert.equal(res.shouldCircuitBreakAccount, true, raw);
    assert.equal(res.retryable, false, raw);
    assert.equal(isAccountAbnormalError(raw), 'restricted', raw);
  }

  assert.equal(normalizeAutomationError('账号受限，需要安全验证').category, 'account_restricted');

  for (const raw of [
    '触发安全验证',
    'checkpoint_required',
    '需要自拍认证',
    'selfie',
    'verification',
  ]) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.category, 'account_verification', raw);
    assert.equal(res.shouldCircuitBreakAccount, true, raw);
    assert.equal(res.retryable, false, raw);
    assert.equal(isAccountAbnormalError(raw), 'verification', raw);
  }

  for (const raw of ['logged-out', 'logged_out', '账号未登录', '已退出登录', '登录身份已变化']) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.category, 'account_logged_out', raw);
    assert.equal(res.shouldCircuitBreakAccount, true, raw);
    assert.equal(res.retryable, false, raw);
    assert.equal(isAccountAbnormalError(raw), 'logged-out', raw);
  }

  for (const raw of [
    'content_unavailable',
    '内容目前无法查看',
    '无法查看此内容',
    '内容不可用',
    '贴文已删除',
    '发帖框未关闭',
    '发小组受限 · 该账号当前无法在小组发帖',
    '未找到发布按钮',
    '未匹配到有效目标',
  ]) {
    const res = normalizeAutomationError(raw);
    assert.equal(res.category, 'target_unavailable', raw);
    assert.equal(res.retryable, false, raw);
    assert.equal(res.shouldCircuitBreakAccount, false, raw);
    assert.equal(isAccountAbnormalError(raw), null, raw);
  }

  assert.equal(formatReadableErrorReason(''), '');
  assert.equal(formatReadableErrorReason(null), '');
  assert.equal(formatReadableErrorReason('   \n\t  '), '');
  const formatted = formatReadableErrorReason(
    '\u001b[33m自定义错误\n  第二行\nCall log:\n  - waiting for locator("a")\u001b[39m',
    120,
  );
  assert.equal(formatted, '自定义错误 第二行');
  const truncated = formatReadableErrorReason('A'.repeat(200), 25);
  assert.equal(truncated.length, 25);
});

test('google-sheets-metrics handles pending_posts and keeps direct helpers strict', () => {
  const pendingUrl = 'https://www.facebook.com/groups/112233/pending_posts/9988776655/';
  const pendingMobileUrl =
    'https://m.facebook.com/groups/my-group/pending_posts/123456789?ref=notif';
  const share1Url = 'https://www.facebook.com/share/1AbCdEfG/';
  const directUrl = 'https://www.facebook.com/groups/112233/posts/4455667788/';

  assert.equal(extractPendingPostIdFromUrl(pendingUrl), '9988776655');
  assert.equal(extractPendingPostIdFromUrl(pendingMobileUrl), '123456789');
  assert.equal(extractPendingPostIdFromUrl(directUrl), null);
  assert.equal(extractPendingPostIdFromUrl('https://evil.com/groups/1/pending_posts/2/'), null);
  assert.equal(
    extractPendingPostIdFromUrl('https://www.facebook.com/groups/1/pending_posts/'),
    null,
  );

  assert.equal(isPendingApprovalFacebookPostUrl(pendingUrl), true);
  assert.equal(isPendingApprovalFacebookPostUrl(pendingMobileUrl), true);
  assert.equal(isPendingApprovalFacebookPostUrl(directUrl), false);
  assert.equal(isPendingApprovalFacebookPostUrl(share1Url), false);

  assert.equal(isDirectFacebookPostUrl(pendingUrl), false);
  assert.equal(extractFacebookPostIdFromUrl(pendingUrl), null);
  assert.equal(isDirectFacebookPostUrl(share1Url), false);
  assert.equal(extractFacebookPostIdFromUrl(share1Url), null);
  assert.equal(isDirectFacebookPostUrl(directUrl), true);
  assert.equal(extractFacebookPostIdFromUrl(directUrl), '4455667788');
});

test('post-bump-records-store merges conflicts by priority and deduplicates failed writes', () => {
  const db = new DatabaseSync(':memory:');
  ensurePostBumpRecordsSchema(db);
  const repo = new SqlitePostBumpRecordsRepository(db);

  syncPosterLogToPostBumpRecords(db, {
    id: 'log-1',
    profileId: 'prof-1',
    accountId: '10001',
    accountName: 'Alice',
    accountAvatar: '',
    identityType: 'page',
    groupId: 'grp-1',
    groupName: 'Group One',
    groupAvatar: '',
    materialId: 'mat-1',
    captionPreview: 'Hello world',
    postId: '987654321',
    postUrl: 'https://www.facebook.com/groups/grp-1/posts/987654321/',
    postedAt: 10000,
  });

  // Lower-priority sync must NOT clobber non-empty fields, real post_id, or direct post_url
  syncPosterLogToPostBumpRecords(db, {
    id: 'log-1',
    profileId: 'prof-1',
    accountId: '10001',
    accountName: '',
    accountAvatar: '',
    identityType: 'personal',
    groupId: 'grp-1',
    groupName: '',
    groupAvatar: '',
    materialId: 'mat-1',
    captionPreview: '',
    postId: 'pending_approval',
    postUrl: 'https://www.facebook.com/share/1Fallback/',
    postedAt: 10000,
  });

  let row = db
    .prepare("SELECT * FROM post_bump_records WHERE source_log_id='log-1'")
    .get() as Record<string, unknown>;
  assert.equal(row.id, 'pbp:log-1');
  assert.equal(row.page_id, '10001');
  assert.equal(row.page_name, 'Alice');
  assert.equal(row.group_name, 'Group One');
  assert.equal(row.caption_preview, 'Hello world');
  assert.equal(row.post_id, '987654321');
  assert.equal(row.post_url, 'https://www.facebook.com/groups/grp-1/posts/987654321/');

  // Priority upgrades: '' -> pending_approval -> pending-<pid> -> real numeric id; '' -> /share/1 -> pending_posts -> posts
  syncPosterLogToPostBumpRecords(db, {
    id: 'log-2',
    profileId: 'prof-1',
    accountId: '10001',
    accountName: 'Alice',
    accountAvatar: '',
    identityType: 'personal',
    groupId: 'grp-2',
    groupName: 'Group Two',
    groupAvatar: '',
    materialId: 'mat-2',
    captionPreview: '',
    postId: 'pending_approval',
    postUrl: 'https://www.facebook.com/share/1Temp/',
    postedAt: 20000,
  });

  const mergedPending = repo.insert({
    id: 'custom-should-not-replace-pbp-id',
    recordType: 'post',
    carrier: 'browser',
    status: 'success',
    profileId: 'prof-1',
    accountId: '10001',
    groupId: 'grp-2',
    postId: 'pending-555666',
    postUrl: 'https://www.facebook.com/groups/grp-2/pending_posts/555666/',
    captionPreview: 'Cap 2',
    sourceLogId: 'log-2',
    createdAt: 20000,
  });
  assert.equal(mergedPending.id, 'pbp:log-2');
  assert.equal(mergedPending.postId, 'pending-555666');
  assert.equal(
    mergedPending.postUrl,
    'https://www.facebook.com/groups/grp-2/pending_posts/555666/',
  );
  assert.equal(mergedPending.groupName, 'Group Two');
  assert.equal(mergedPending.captionPreview, 'Cap 2');

  // Downgrade attempt via repo.insert must not overwrite pending-555666 or pending_posts URL
  const afterDowngrade = repo.insert({
    recordType: 'post',
    carrier: 'browser',
    status: 'success',
    profileId: 'prof-1',
    groupId: 'grp-2',
    postId: 'pending_approval',
    postUrl: 'https://www.facebook.com/share/1Worse/',
    sourceLogId: 'log-2',
    createdAt: 20000,
  });
  assert.equal(afterDowngrade.postId, 'pending-555666');
  assert.equal(
    afterDowngrade.postUrl,
    'https://www.facebook.com/groups/grp-2/pending_posts/555666/',
  );

  // Failed deduplication within 2000ms for null sourceLogId + errorReason sanitization
  const f1 = repo.insert({
    recordType: 'post',
    carrier: 'browser',
    status: 'failed',
    profileId: 'prof-2',
    groupId: 'grp-9',
    errorReason:
      '\u001b[31mlocator.click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator("[data-testid=composer-opener]")\u001b[39m',
    createdAt: 50000,
  });
  assert.equal(f1.errorReason, '发帖入口点击超时（页面加载慢或被遮挡）');

  const f2 = repo.insert({
    recordType: 'post',
    carrier: 'browser',
    status: 'failed',
    profileId: 'prof-2',
    groupId: 'grp-9',
    errorReason: '发帖入口点击超时（页面加载慢或被遮挡）',
    createdAt: 51500,
  });
  assert.equal(f2.id, f1.id);

  // Outside 2000ms window inserts a new row
  const f3 = repo.insert({
    recordType: 'post',
    carrier: 'browser',
    status: 'failed',
    profileId: 'prof-2',
    groupId: 'grp-9',
    errorReason: 'Target page, context or browser has been closed',
    createdAt: 53000,
  });
  assert.notEqual(f3.id, f1.id);
  assert.equal(f3.errorReason, '浏览器窗口或标签页已关闭，操作中断');

  const listed = repo.list({ recordType: 'post', status: 'failed' });
  assert.equal(listed.total, 2);
});

test('v66 migration deduplicates orphan successes, failed duplicates, and cleans legacy errors', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-v66-'));
  const dbPath = path.join(dir, 'workspace.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    applyBaselineSchemaV62(db);
    db.exec('PRAGMA user_version = 65');

    const ins = db.prepare(
      `INSERT INTO post_bump_records(id, record_type, carrier, status, profile_id, account_id, account_name, group_id, group_name, page_id, page_name, post_id, post_url, liked, comment_text, story_shared, caption_preview, error_reason, source_log_id, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?, ?)`,
    );

    // Pair 1: authoritative p with empty metadata + matching orphan o with page_id/page_name/group_name/post_url
    ins.run(
      'auth-1',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      'acc1',
      '',
      '',
      '',
      'pending-777',
      '',
      'Cap',
      '',
      'slog-1',
      100000,
    );
    ins.run(
      'orphan-1',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      '',
      'Page Group',
      'page-1',
      'Page One',
      '',
      'https://www.facebook.com/acc1/posts/777/',
      'Cap',
      '',
      null,
      100800,
    );

    // Pair 2: DIFFERENT real numeric post_ids within 2000ms must NOT be deduplicated
    ins.run(
      'auth-2',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      'g2',
      'G2',
      '',
      '',
      '111111',
      'https://www.facebook.com/groups/g2/posts/111111/',
      'Cap A',
      '',
      'slog-2',
      200000,
    );
    ins.run(
      'orphan-diff-id',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      'g2',
      'G2',
      '',
      '',
      '222222',
      'https://www.facebook.com/groups/g2/posts/222222/',
      'Cap B',
      '',
      null,
      200500,
    );

    // Standalone __story__ and timeline posts with NO matching p must NEVER be deleted
    ins.run(
      'story-keep',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      '__story__',
      'Story',
      '',
      '',
      '333333',
      '',
      '',
      '',
      null,
      300000,
    );
    ins.run(
      'timeline-keep',
      'post',
      'browser',
      'success',
      'p1',
      'acc1',
      'Acc 1',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      null,
      400000,
    );

    // Failed duplicates sharing normalized error_reason within 2000ms: keep row with non-empty group_id
    ins.run(
      'fail-a',
      'post',
      'browser',
      'failed',
      'p3',
      'acc3',
      'Acc 3',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '\u001b[31mTarget page, context or browser has been closed\nCall log:\n  - waiting\u001b[39m',
      null,
      500000,
    );
    ins.run(
      'fail-b',
      'post',
      'browser',
      'failed',
      'p3',
      'acc3',
      'Acc 3',
      'grp-keep',
      'Grp Keep',
      '',
      '',
      '',
      '',
      '',
      'Target page, context or browser has been closed',
      null,
      501000,
    );

    await initializeOrMigrateWorkspaceDb(db, dbPath, true);
    assert.equal(workspaceSchemaVersion, 67);
    assert.equal(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      67,
    );

    const rows = db
      .prepare(
        'SELECT id, group_id, group_name, page_id, page_name, post_url, error_reason FROM post_bump_records',
      )
      .all() as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((r) => [String(r.id), r]));

    assert.equal(byId.has('orphan-1'), false);
    const auth1 = byId.get('auth-1');
    assert.ok(auth1);
    assert.equal(auth1.page_id, 'page-1');
    assert.equal(auth1.page_name, 'Page One');
    assert.equal(auth1.group_name, 'Page Group');
    assert.equal(auth1.post_url, 'https://www.facebook.com/acc1/posts/777/');

    assert.equal(byId.has('auth-2'), true);
    assert.equal(byId.has('orphan-diff-id'), true);
    assert.equal(byId.has('story-keep'), true);
    assert.equal(byId.has('timeline-keep'), true);

    assert.equal(byId.has('fail-a'), false);
    const failB = byId.get('fail-b');
    assert.ok(failB);
    assert.equal(failB.group_id, 'grp-keep');
    assert.equal(failB.error_reason, '浏览器窗口或标签页已关闭，操作中断');

    // Direct idempotency check
    deduplicatePostBumpRecordsV66(db);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM post_bump_records').get() as { n: number }).n,
      6,
    );
  } finally {
    try {
      db.close();
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});
