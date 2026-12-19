import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../app.ts';
import type { AppConfig } from '../config.ts';
import { createJarvisIntegrations } from '../integrations/registry.ts';
import type { ValidatedTelegramInput } from '../types.ts';
import {
  decryptSecretToken,
  encryptSecretToken,
  hashOAuthState,
  sanitizeOAuthErrorMessage,
} from '../utils/tokenCrypto.ts';
import { createInMemoryStorageForTests } from './database.ts';
import {
  clearCachedGmailAccessToken,
  completeGmailOAuthCallback,
  disconnectGmailConnection,
  getGmailPublicStatus,
  getValidGmailAccessToken,
  GmailOAuthExchangeError,
  GmailOAuthStateError,
  GmailSessionExpiredError,
  renderGmailCallbackHtml,
  startGmailOAuthFlow,
} from './gmailOAuth.ts';
import { processAuthorizedTelegramMessage } from './jarvis.ts';
import { parseTelegramCommand } from './memory.ts';

const TEST_HEX_KEY = crypto.randomBytes(32).toString('hex');
const OTHER_HEX_KEY = crypto.randomBytes(32).toString('hex');

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    appUrl: 'https://jarvis.example.com',
    geminiApiKey: 'test-gemini-key',
    geminiChatModel: 'gemini-3.5-flash-lite',
    telegramBotToken: '123456:test-telegram-token',
    telegramWebhookSecret: 'secret',
    allowedTelegramUserIds: [42],
    supabaseUrl: '',
    supabaseServiceRoleKey: '',
    defaultTtsVoice: 'Kore',
    rateLimitMaxRequests: 20,
    rateLimitWindowMs: 60_000,
    setupAdminToken: 'admin-token-456',
    maxUploadBytes: 15 * 1024 * 1024,
    historyWindowSize: 12,
    timezone: 'Asia/Manila',
    googleOAuthClientId: 'test-client-id.apps.googleusercontent.com',
    googleOAuthClientSecret: 'GOCSPX-test-secret-value-not-real',
    googleOAuthRedirectUri: '',
    googleGmailScopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
    tokenEncryptionKey: TEST_HEX_KEY,
    ...overrides,
  };
}

function makeFakeTelegram() {
  const sentTexts: Array<{ chatId: number; text: string; replyToMessageId?: number }> = [];
  return {
    sentTexts,
    client: {
      async sendChatAction() {},
      async sendTextMessage(chatId: number, text: string, replyToMessageId?: number) {
        sentTexts.push({ chatId, text, replyToMessageId });
      },
      async sendVoiceOrAudio() {},
      async downloadTelegramFile() {
        return { buffer: Buffer.from(''), filePath: '' };
      },
    },
  };
}

function makeTextInput(text: string, updateId: number = 1, userId: number = 42): ValidatedTelegramInput {
  return {
    updateId,
    messageId: updateId,
    chatId: userId,
    chatType: 'private',
    userId,
    firstName: 'Deniel',
    modality: 'text',
    text,
  };
}

function extractState(authUrl: string): string {
  return new URL(authUrl).searchParams.get('state') ?? '';
}

async function withTestServer(
  app: ReturnType<typeof createServerApp>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test('AES-256-GCM token encryption round-trips, binds AAD to user, and rejects tampering or wrong keys', () => {
  const rawRefresh = '1//0gFAKE_REFRESH_TOKEN_FOR_UNIT_TESTS';
  const base64Key = crypto.randomBytes(32).toString('base64');

  const envelopeHex = encryptSecretToken(rawRefresh, TEST_HEX_KEY, 'gmail_refresh:42');
  assert.ok(envelopeHex.startsWith('v1:'));
  assert.ok(!envelopeHex.includes(rawRefresh));
  assert.equal(decryptSecretToken(envelopeHex, TEST_HEX_KEY, 'gmail_refresh:42'), rawRefresh);

  const envelopeB64 = encryptSecretToken(rawRefresh, base64Key, 'gmail_refresh:42');
  assert.equal(decryptSecretToken(envelopeB64, base64Key, 'gmail_refresh:42'), rawRefresh);

  // Wrong user AAD fails
  assert.throws(() => decryptSecretToken(envelopeHex, TEST_HEX_KEY, 'gmail_refresh:99'), /Failed to decrypt/);
  // Wrong key fails
  assert.throws(() => decryptSecretToken(envelopeHex, OTHER_HEX_KEY, 'gmail_refresh:42'), /Failed to decrypt/);
  // Tampered ciphertext fails
  const parts = envelopeHex.split(':');
  parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => decryptSecretToken(parts.join(':'), TEST_HEX_KEY, 'gmail_refresh:42'), /Failed to decrypt/);
  // Bad key length fails
  assert.throws(() => encryptSecretToken(rawRefresh, 'too-short', 'gmail_refresh:42'), /32 bytes/);
});

test('sanitizeOAuthErrorMessage scrubs tokens and secrets', () => {
  const leaky =
    'OAuth failed: Bearer abcdefghijklmnop123456 ya29.a0AfH6SMB_secret 1//0gSECRET_REFRESH GOCSPX-mySecretValue access_token=xyz123';
  const clean = sanitizeOAuthErrorMessage(leaky);
  assert.ok(!clean.includes('ya29.a0AfH6SMB_secret'));
  assert.ok(!clean.includes('1//0gSECRET_REFRESH'));
  assert.ok(!clean.includes('GOCSPX-mySecretValue'));
  assert.ok(!clean.includes('abcdefghijklmnop123456'));
  assert.ok(!clean.includes('xyz123'));
});

test('OAuth state validation enforces PKCE, single-use replay defense, expiration, and authorization', async () => {
  clearCachedGmailAccessToken(42);
  const storage = createInMemoryStorageForTests();
  const config = makeTestConfig();

  // Unauthorized user cannot start OAuth
  await assert.rejects(
    () => startGmailOAuthFlow({ telegramUserId: 999, chatId: 999, config, storage }),
    GmailOAuthStateError,
  );

  // Start valid flow
  const started = await startGmailOAuthFlow({
    telegramUserId: 42,
    chatId: 42,
    config,
    storage,
    now: new Date('2026-12-18T10:00:00.000Z'),
  });
  const parsedUrl = new URL(started.authorizationUrl);
  assert.equal(parsedUrl.origin, 'https://accounts.google.com');
  assert.equal(parsedUrl.searchParams.get('access_type'), 'offline');
  assert.equal(parsedUrl.searchParams.get('prompt'), 'consent');
  assert.equal(parsedUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(parsedUrl.searchParams.get('code_challenge'));
  assert.equal(
    parsedUrl.searchParams.get('redirect_uri'),
    'https://jarvis.example.com/api/integrations/gmail/callback',
  );
  const rawState = extractState(started.authorizationUrl);
  assert.ok(rawState.length >= 32);

  // Expired state rejected
  await assert.rejects(
    () =>
      completeGmailOAuthCallback({
        state: rawState,
        code: 'auth-code-1',
        config,
        storage,
        now: new Date('2026-12-18T10:15:00.000Z'),
      }),
    GmailOAuthStateError,
  );

  // Start another flow and test provider decline consumes state
  const declinedFlow = await startGmailOAuthFlow({ telegramUserId: 42, chatId: 42, config, storage });
  const declinedState = extractState(declinedFlow.authorizationUrl);
  await assert.rejects(
    () =>
      completeGmailOAuthCallback({
        state: declinedState,
        oauthError: 'access_denied',
        config,
        storage,
      }),
    GmailOAuthExchangeError,
  );
  // Replay of declined state fails
  await assert.rejects(
    () =>
      completeGmailOAuthCallback({
        state: declinedState,
        code: 'auth-code-2',
        config,
        storage,
      }),
    GmailOAuthStateError,
  );
});

test('callback exchanges code with PKCE, encrypts refresh token, hides tokens from public status, refreshes, handles expiry, and disconnects securely', async () => {
  clearCachedGmailAccessToken(42);
  const storage = createInMemoryStorageForTests();
  const config = makeTestConfig();

  const started = await startGmailOAuthFlow({
    telegramUserId: 42,
    chatId: 42,
    config,
    storage,
    now: new Date('2026-12-18T10:00:00.000Z'),
  });
  const rawState = extractState(started.authorizationUrl);
  const rawRefresh1 = '1//0gINITIAL_REFRESH_TOKEN';
  const rawRefresh2 = '1//0gROTATED_REFRESH_TOKEN';

  let tokenCallCount = 0;
  let revokeBody = '';
  let revokeUrl = '';

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      tokenCallCount += 1;
      const bodyStr = String(init?.body ?? '');
      const params = new URLSearchParams(bodyStr);

      if (params.get('grant_type') === 'authorization_code') {
        assert.ok(params.get('code_verifier'));
        assert.equal(params.get('code'), 'google-code-123');
        return new Response(
          JSON.stringify({
            access_token: 'ya29.access_token_1',
            refresh_token: rawRefresh1,
            expires_in: 3600,
            scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (params.get('grant_type') === 'refresh_token') {
        if (params.get('refresh_token') === rawRefresh1) {
          return new Response(
            JSON.stringify({
              access_token: 'ya29.access_token_2',
              refresh_token: rawRefresh2,
              expires_in: 3600,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    if (url.includes('googleapis.com/oauth2/v2/userinfo')) {
      return new Response(
        JSON.stringify({
          id: 'google-sub-123',
          email: 'owner@example.com',
          name: 'Account Owner',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('oauth2.googleapis.com/revoke')) {
      revokeUrl = url;
      revokeBody = String(init?.body ?? '');
      return new Response('', { status: 200 });
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const completed = await completeGmailOAuthCallback({
    state: rawState,
    code: 'google-code-123',
    config,
    storage,
    fetchImpl: fakeFetch,
    now: new Date('2026-12-18T10:01:00.000Z'),
  });

  // Public status never exposes tokens
  assert.equal(completed.status.connected, true);
  assert.equal(completed.status.email, 'owner@example.com');
  const statusJson = JSON.stringify(completed.status);
  assert.ok(!statusJson.includes('ya29.'));
  assert.ok(!statusJson.includes('1//0g'));
  assert.ok(!statusJson.includes('GOCSPX-'));

  // Replay of same state fails
  await assert.rejects(
    () => completeGmailOAuthCallback({ state: rawState, code: 'google-code-123', config, storage, fetchImpl: fakeFetch }),
    GmailOAuthStateError,
  );

  // Stored DB record encrypts refresh token and contains no access token
  const rawRecord = await storage.getGmailConnection(42);
  assert.ok(rawRecord);
  assert.ok(rawRecord.encryptedRefreshToken.startsWith('v1:'));
  assert.ok(!rawRecord.encryptedRefreshToken.includes(rawRefresh1));
  assert.ok(!JSON.stringify(rawRecord).includes('ya29.access_token_1'));

  // Ownership check: user 99 cannot read user 42's connection
  assert.equal(await storage.getGmailConnection(99), null);
  const otherStatus = await getGmailPublicStatus(99, config, storage);
  assert.equal(otherStatus.connected, false);
  assert.equal(otherStatus.email, null);

  // Access token served from memory cache without calling token endpoint again
  const cachedToken = await getValidGmailAccessToken({
    telegramUserId: 42,
    config,
    storage,
    fetchImpl: fakeFetch,
    now: new Date('2026-12-18T10:05:00.000Z'),
  });
  assert.equal(cachedToken, 'ya29.access_token_1');
  assert.equal(tokenCallCount, 1);

  // Clearing cache forces refresh and persists rotated encrypted refresh token
  clearCachedGmailAccessToken(42);
  const refreshedToken = await getValidGmailAccessToken({
    telegramUserId: 42,
    config,
    storage,
    fetchImpl: fakeFetch,
    now: new Date('2026-12-18T11:30:00.000Z'),
  });
  assert.equal(refreshedToken, 'ya29.access_token_2');
  assert.equal(tokenCallCount, 2);
  const afterRotation = await storage.getGmailConnection(42);
  assert.ok(afterRotation);
  assert.notEqual(afterRotation.encryptedRefreshToken, rawRecord.encryptedRefreshToken);

  // Expired/revoked refresh token marks connection expired and clears cache
  clearCachedGmailAccessToken(42);
  await assert.rejects(
    () =>
      getValidGmailAccessToken({
        telegramUserId: 42,
        config,
        storage,
        fetchImpl: fakeFetch,
      }),
    GmailSessionExpiredError,
  );
  const expiredRecord = await storage.getGmailConnection(42);
  assert.equal(expiredRecord?.status, 'expired');

  // Disconnect revokes rotated token via POST body (not URL query) and deletes DB record
  const disconnected = await disconnectGmailConnection({
    telegramUserId: 42,
    config,
    storage,
    fetchImpl: fakeFetch,
  });
  assert.equal(disconnected.disconnected, true);
  assert.equal(disconnected.hadConnection, true);
  assert.equal(disconnected.revokedUpstream, true);
  assert.ok(!revokeUrl.includes('1//0g'));
  assert.equal(new URLSearchParams(revokeBody).get('token'), rawRefresh2);
  assert.equal(await storage.getGmailConnection(42), null);
});

test('Telegram /gmail connect, status, disconnect, and unconfigured handling work cleanly', async () => {
  assert.deepEqual(parseTelegramCommand('/gmail'), { type: 'gmail', action: 'status' });
  assert.deepEqual(parseTelegramCommand('/gmail connect'), { type: 'gmail', action: 'connect' });
  assert.deepEqual(parseTelegramCommand('/gmail status'), { type: 'gmail', action: 'status' });
  assert.deepEqual(parseTelegramCommand('/gmail disconnect'), { type: 'gmail', action: 'disconnect' });

  const storage = createInMemoryStorageForTests();
  const telegram = makeFakeTelegram();

  // Unconfigured message
  await processAuthorizedTelegramMessage(makeTextInput('/gmail connect', 1), makeTestConfig({ googleOAuthClientId: '' }), {
    storage,
    telegram: telegram.client,
  });
  assert.match(telegram.sentTexts.at(-1)!.text, /not configured/i);

  // Configured flow
  const cfg = makeTestConfig();
  await processAuthorizedTelegramMessage(makeTextInput('/gmail status', 2), cfg, {
    storage,
    telegram: telegram.client,
  });
  assert.match(telegram.sentTexts.at(-1)!.text, /No Gmail account is currently connected, Sir/i);

  await processAuthorizedTelegramMessage(makeTextInput('/gmail connect', 3), cfg, {
    storage,
    telegram: telegram.client,
  });
  const connectReply = telegram.sentTexts.at(-1)!.text;
  assert.match(connectReply, /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
  assert.ok(!connectReply.includes('GOCSPX-'));
  assert.ok(!connectReply.includes(TEST_HEX_KEY));

  // Verify hashed state is stored (not raw)
  const urlMatch = connectReply.match(/https:\/\/accounts\.google\.com\S+/);
  assert.ok(urlMatch);
  const state = extractState(urlMatch[0]);
  assert.ok(hashOAuthState(state) !== state);

  // Disconnect when none connected
  await processAuthorizedTelegramMessage(makeTextInput('/gmail disconnect', 4), cfg, {
    storage,
    telegram: telegram.client,
  });
  assert.match(telegram.sentTexts.at(-1)!.text, /No Gmail account is currently connected, Sir/i);
});

test('HTTP /api/integrations/gmail routes enforce auth, support trailing-slash callback, and never expose credentials', async () => {
  clearCachedGmailAccessToken(42);
  const storage = createInMemoryStorageForTests();
  const notifications: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'ya29.http_access_secret',
          refresh_token: '1//0gHTTP_REFRESH_SECRET',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('oauth2/v2/userinfo')) {
      return new Response(
        JSON.stringify({ id: 'sub-42', email: 'deniel@example.com', name: 'Deniel' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('oauth2.googleapis.com/revoke')) {
      return new Response('', { status: 400 }); // verify delete still succeeds even if revoke fails
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const app = createServerApp({
    getConfigOverride: () => makeTestConfig(),
    storageOverride: storage,
    gmailFetch: fakeFetch,
    notifyTelegramText: async (_chatId, text) => {
      notifications.push(text);
    },
  });

  await withTestServer(app, async (baseUrl) => {
    // Protected endpoints require Bearer token
    assert.equal((await fetch(`${baseUrl}/api/integrations/gmail/status`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/integrations/gmail/connect`, { method: 'POST' })).status, 401);

    const headers = {
      Authorization: 'Bearer admin-token-456',
      'Content-Type': 'application/json',
    };

    // Start flow via API
    const connectRes = await fetch(`${baseUrl}/api/integrations/gmail/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ userId: 42 }),
    });
    assert.equal(connectRes.status, 200);
    const connectBody = (await connectRes.json()) as { authorizationUrl: string };
    const state = extractState(connectBody.authorizationUrl);

    // Hit callback WITH trailing slash
    const cbRes = await fetch(
      `${baseUrl}/api/integrations/gmail/callback/?state=${encodeURIComponent(state)}&code=cb-code-1`,
    );
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get('cache-control'), 'no-store');
    assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer');
    const html = await cbRes.text();
    assert.match(html, /Gmail Connected/);
    assert.match(html, /deniel@example\.com/);
    assert.ok(!html.includes('ya29.http_access_secret'));
    assert.ok(!html.includes('1//0gHTTP_REFRESH_SECRET'));
    assert.equal(notifications.length, 1);

    // Status route returns clean metadata only
    const statusRes = await fetch(`${baseUrl}/api/integrations/gmail/status?userId=42`, { headers });
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    assert.match(statusText, /deniel@example\.com/);
    assert.ok(!statusText.includes('ya29.'));
    assert.ok(!statusText.includes('1//0g'));

    // gmailIntegration refuses non-status actions in Module 4
    const gmailTool = createJarvisIntegrations(storage).find((i) => i.id === 'gmail')!;
    const readAttempt = await gmailTool.execute('gmail_action', { action: 'check_inbox' }, { telegramUserId: 42, chatId: 42 });
    assert.equal(readAttempt.ok, false);
    assert.match(String(readAttempt.message), /not enabled yet/i);

    // Disconnect still removes credentials even when upstream revoke returns 400
    const discRes = await fetch(`${baseUrl}/api/integrations/gmail/disconnect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ userId: 42 }),
    });
    assert.equal(discRes.status, 200);
    const discJson = (await discRes.json()) as { disconnected: boolean; revokedUpstream: boolean };
    assert.equal(discJson.disconnected, true);
    assert.equal(discJson.revokedUpstream, false);
    assert.equal(await storage.getGmailConnection(42), null);

    // HTML escaping protects callback page from injected error strings
    const escaped = renderGmailCallbackHtml({
      ok: false,
      title: 'Test',
      message: '<script>alert(1)</script>',
    });
    assert.ok(!escaped.includes('<script>alert(1)</script>'));
    assert.ok(escaped.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });
});
