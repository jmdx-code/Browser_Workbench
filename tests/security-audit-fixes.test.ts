import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { isPrivateNetworkHost, parseSafeRemoteHttpUrl } from '../src/shared/url-safety.js';
import {
  GoogleOAuthManager,
  parseGoogleCredentialsJson,
} from '../src/infrastructure/google-oauth.js';
import { SqliteGoogleSheetsRepository } from '../src/infrastructure/google-sheets-store.js';
import { captureVideoFrameAtOneSecond } from '../plugins/post-exporter/server/video-frame-capture.js';
import { fetchAndValidateImage } from '../plugins/chrome-ocr-translate/server/image-fetcher.js';

test('isPrivateNetworkHost and parseSafeRemoteHttpUrl block IPv4/IPv6 loopback, private, link-local, and option flags', () => {
  const blocked = [
    'localhost',
    'sub.localhost',
    'printer.local',
    'metadata.internal',
    '127.0.0.1',
    '127.0.0.2',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '[::1]',
    '::1',
    '[::]',
    '[fc00::1]',
    '[fd12:3456::1]',
    '[fe80::1]',
    '[::ffff:127.0.0.1]',
    '[::ffff:7f00:1]',
    '[::ffff:169.254.169.254]',
  ];
  for (const host of blocked) {
    assert.equal(isPrivateNetworkHost(host), true, `expected private host to be blocked: ${host}`);
  }
  assert.equal(isPrivateNetworkHost('scontent.fbcdn.net'), false);
  assert.equal(isPrivateNetworkHost('1.1.1.1'), false);

  assert.equal(parseSafeRemoteHttpUrl('--exec=calc.exe'), null);
  assert.equal(parseSafeRemoteHttpUrl('file:///C:/Windows/win.ini'), null);
  assert.equal(parseSafeRemoteHttpUrl('http://[::1]:18767/mcp'), null);
  assert.equal(parseSafeRemoteHttpUrl('http://127.0.0.2:18767/'), null);
  assert.equal(parseSafeRemoteHttpUrl('http://169.254.169.254/latest/meta-data/'), null);
  assert.equal(parseSafeRemoteHttpUrl('https://user:pass@example.com/a.jpg'), null);
  assert.equal(
    parseSafeRemoteHttpUrl('https://scontent.fbcdn.net/v/photo.jpg')?.href,
    'https://scontent.fbcdn.net/v/photo.jpg',
  );
});

test('parseGoogleCredentialsJson restricts auth_uri/token_uri to official Google hosts and revokeAuth uses POST body', async () => {
  const parsed = parseGoogleCredentialsJson(
    JSON.stringify({
      installed: {
        client_id: 'cid-test.apps.googleusercontent.com',
        client_secret: 'sec-test',
        auth_uri: 'https://evil.example/oauth/auth',
        token_uri: 'https://evil.example/oauth/token',
      },
    }),
  );
  assert.equal(parsed.authUri, 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(parsed.tokenUri, 'https://oauth2.googleapis.com/token');

  const db = new DatabaseSync(':memory:');
  const repo = new SqliteGoogleSheetsRepository(db);
  await repo.saveAuthConfig({
    clientId: 'cid-test.apps.googleusercontent.com',
    clientSecret: 'sec-test',
    refreshToken: 'ref-tok-secret-value',
    accessToken: 'acc-tok-secret-value',
    expiryDate: Date.now() + 3600_000,
  });
  let seenUrl = '';
  let seenBody = '';
  let seenContentType = '';
  const mockFetch: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    seenBody = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    seenContentType = headers.get('content-type') ?? '';
    return new Response('', { status: 200 });
  };
  const oauth = new GoogleOAuthManager(repo, mockFetch);
  await oauth.revokeAuth();
  assert.equal(seenUrl, 'https://oauth2.googleapis.com/revoke');
  assert.equal(seenUrl.includes('ref-tok-secret-value'), false);
  assert.equal(seenContentType, 'application/x-www-form-urlencoded');
  assert.equal(seenBody, 'token=ref-tok-secret-value');
  await oauth.shutdown();
  db.close();
});

test('captureVideoFrameAtOneSecond rejects yt-dlp flag injection and non-media local file paths', async () => {
  const injected = await captureVideoFrameAtOneSecond({
    videoUrl: '--exec=calc.exe',
  });
  assert.equal(injected.ok, false);

  const localSecret = await captureVideoFrameAtOneSecond({
    videoUrl: 'file:///C:/Windows/win.ini',
  });
  assert.equal(localSecret.ok, false);

  const loopback = await captureVideoFrameAtOneSecond({
    videoUrl: 'http://127.0.0.1:18767/api/workspace',
  });
  assert.equal(loopback.ok, false);
});

test('chrome-ocr-translate fetchAndValidateImage blocks SSRF and redirects to private hosts', async () => {
  const signal = new AbortController().signal;
  let called = false;
  const spyFetch: typeof fetch = async () => {
    called = true;
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
  };
  await assert.rejects(
    () => fetchAndValidateImage('http://127.0.0.1:18767/api/workspace', signal, spyFetch),
    /IMAGE_URL_BLOCKED/,
  );
  await assert.rejects(
    () => fetchAndValidateImage('http://169.254.169.254/latest/meta-data/', signal, spyFetch),
    /IMAGE_URL_BLOCKED/,
  );
  assert.equal(called, false);

  const redirectToLoopback: typeof fetch = async () => {
    const resp = new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
    Object.defineProperty(resp, 'url', { value: 'http://127.0.0.1:18767/secret.png' });
    return resp;
  };
  await assert.rejects(
    () => fetchAndValidateImage('https://example.com/public.png', signal, redirectToLoopback),
    /IMAGE_REDIRECT_BLOCKED/,
  );
});
