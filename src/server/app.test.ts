import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from './app.ts';
import type { AppConfig } from './config.ts';

function makeTestConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    appUrl: 'https://example.vercel.app',
    geminiApiKey: 'test-gemini-key',
    geminiChatModel: 'gemini-3.5-flash-lite',
    telegramBotToken: '123456:test-telegram-token',
    telegramWebhookSecret: 'super-secret-webhook-token',
    allowedTelegramUserIds: [424242],
    supabaseUrl: '',
    supabaseServiceRoleKey: '',
    defaultTtsVoice: 'Kore',
    rateLimitMaxRequests: 10,
    rateLimitWindowMs: 60_000,
    setupAdminToken: '',
    maxUploadBytes: 15 * 1024 * 1024,
    historyWindowSize: 12,
    timezone: 'Asia/Manila',
  };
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

test('webhook acknowledges immediately via waitUntil and runs background work', async () => {
  const scheduled: Array<Promise<unknown>> = [];
  let processorCalls = 0;

  const app = createServerApp({
    getConfigOverride: makeTestConfig,
    scheduleBackground: (promise) => {
      scheduled.push(promise);
    },
    processMessage: async (input) => {
      processorCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 180));
      return { handled: true, action: `processed:${input.text}` };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const start = Date.now();
    const res = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
      },
      body: JSON.stringify({
        update_id: 77001,
        message: {
          message_id: 10,
          date: 1700000000,
          from: { id: 424242, is_bot: false, first_name: 'Deniel' },
          chat: { id: 424242, type: 'private' },
          text: 'Check status',
        },
      }),
    });
    const elapsedMs = Date.now() - start;

    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; accepted: boolean; updateId: number };
    assert.equal(body.ok, true);
    assert.equal(body.accepted, true);
    assert.equal(body.updateId, 77001);
    assert.ok(elapsedMs < 150, `Expected immediate ack, took ${elapsedMs}ms`);
    assert.equal(scheduled.length, 1);

    // Duplicate update with same update_id must not re-run processor
    const dupRes = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
      },
      body: JSON.stringify({
        update_id: 77001,
        message: {
          message_id: 10,
          date: 1700000000,
          from: { id: 424242, is_bot: false, first_name: 'Deniel' },
          chat: { id: 424242, type: 'private' },
          text: 'Check status',
        },
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as { deduplicated?: boolean };
    assert.equal(dupBody.deduplicated, true);

    await Promise.all(scheduled);
    assert.equal(processorCalls, 1);
  });
});

test('webhook rejects invalid secrets and unauthorized users without scheduling work', async () => {
  const scheduled: Array<Promise<unknown>> = [];
  let processorCalls = 0;

  const app = createServerApp({
    getConfigOverride: makeTestConfig,
    scheduleBackground: (promise) => {
      scheduled.push(promise);
    },
    processMessage: async () => {
      processorCalls += 1;
      return { handled: true, action: 'ok' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const badSecretRes = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'wrong',
      },
      body: JSON.stringify({ update_id: 1 }),
    });
    assert.equal(badSecretRes.status, 401);

    const unauthorizedUserRes = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
      },
      body: JSON.stringify({
        update_id: 77002,
        message: {
          message_id: 11,
          date: 1700000001,
          from: { id: 999999, is_bot: false, first_name: 'Stranger' },
          chat: { id: 999999, type: 'private' },
          text: 'Hello',
        },
      }),
    });
    assert.equal(unauthorizedUserRes.status, 403);
    assert.equal(scheduled.length, 0);
    assert.equal(processorCalls, 0);
  });
});

test('background failure is caught, logged, and notifies Telegram user', async () => {
  const scheduled: Array<Promise<unknown>> = [];
  const notices: Array<{ chatId: number; messageId: number; text: string }> = [];

  const app = createServerApp({
    getConfigOverride: makeTestConfig,
    scheduleBackground: (promise) => {
      scheduled.push(promise);
    },
    processMessage: async () => {
      throw new Error('Simulated upstream failure');
    },
    sendTelegramErrorNotice: async (chatId, messageId, text) => {
      notices.push({ chatId, messageId, text });
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
      },
      body: JSON.stringify({
        update_id: 77003,
        message: {
          message_id: 12,
          date: 1700000002,
          from: { id: 424242, is_bot: false, first_name: 'Deniel' },
          chat: { id: 424242, type: 'private' },
          text: 'Trigger error',
        },
      }),
    });
    assert.equal(res.status, 200);
    await Promise.all(scheduled);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].chatId, 424242);
    assert.equal(notices[0].messageId, 12);
    assert.ok(notices[0].text.includes('unexpected error'));
  });
});

test('gemini diagnostics endpoint requires configured SETUP_ADMIN_TOKEN and returns report when authorized', async () => {
  const unconfiguredApp = createServerApp({
    getConfigOverride: makeTestConfig,
  });

  await withTestServer(unconfiguredApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/diagnostics/gemini`);
    assert.equal(res.status, 503);
  });

  const configuredApp = createServerApp({
    getConfigOverride: () => ({
      ...makeTestConfig(),
      setupAdminToken: 'admin-diagnostic-secret',
    }),
    runGeminiDiagnostics: async (cfg) => ({
      timestamp: '2026-12-15T00:00:00.000Z',
      model: cfg.geminiChatModel,
      timeoutPerTestMs: 12_000,
      clientConfig: {
        endpoint: 'https://generativelanguage.googleapis.com/',
        apiVersion: 'v1beta',
        audioApiVersion: 'v1beta',
        vertexAiEnabled: false,
        apiKeyConfigured: true,
        apiKeySource: 'process.env.GEMINI_API_KEY',
        conflictingEnvVars: {
          googleApiKeySet: false,
          googleGenaiUseVertexAiSet: false,
          googleGenaiUseEnterpriseSet: false,
          googleGeminiBaseUrlSet: false,
          googleVertexBaseUrlSet: false,
          proxyEnvSet: false,
        },
        customFetchConfigured: false,
        sdkRetryAttemptsConfigured: 1,
        interactionsMaxRetriesConfigured: 0,
        defaultHttpTimeoutMs: 35_000,
      },
      generationSettingsCheck: {
        chatModel: cfg.geminiChatModel,
        serializedGenerationConfig: { thinking_level: 'minimal' },
        unsupportedParamsPresent: false,
        storeEnabled: false,
        ordinaryGreetingToolsCount: 0,
        historyWindowSize: 12,
        maxMemoriesInjected: 8,
      },
      tests: [],
      summary: {
        allPassed: true,
        passedCount: 0,
        failedCount: 0,
        slowestTestId: null,
        slowestDurationMs: 0,
        failureCategories: [],
        suspectedBottleneck: 'All four diagnostic probes completed within budget.',
      },
    }),
  });

  await withTestServer(configuredApp, async (baseUrl) => {
    const missingAuth = await fetch(`${baseUrl}/api/diagnostics/gemini`, { method: 'POST' });
    assert.equal(missingAuth.status, 401);

    const wrongAuth = await fetch(`${baseUrl}/api/diagnostics/gemini`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongAuth.status, 401);

    const okRes = await fetch(`${baseUrl}/api/diagnostics/gemini`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-diagnostic-secret' },
    });
    assert.equal(okRes.status, 200);
    const json = (await okRes.json()) as {
      ok: boolean;
      report: { model: string; clientConfig: { vertexAiEnabled: boolean } };
    };
    assert.equal(json.ok, true);
    assert.equal(json.report.model, 'gemini-3.5-flash-lite');
    assert.equal(json.report.clientConfig.vertexAiEnabled, false);
  });

  const compareApp = createServerApp({
    getConfigOverride: () => ({
      ...makeTestConfig(),
      setupAdminToken: 'admin-diagnostic-secret',
    }),
    runGeminiModelComparison: async (cfg, candidateModel) => ({
      timestamp: '2026-12-15T00:00:00.000Z',
      productionModel: cfg.geminiChatModel,
      productionModelUnchanged: true,
      baselineModel: 'gemini-3.8-flash',
      candidateModel: candidateModel ?? 'gemini-3.5-flash-lite',
      timeoutPerTestMs: 12_000,
      maxRetriesConfigured: 0,
      clientConfig: {
        endpoint: 'https://generativelanguage.googleapis.com/',
        apiVersion: 'v1beta',
        audioApiVersion: 'v1beta',
        vertexAiEnabled: false,
        apiKeyConfigured: true,
        apiKeySource: 'process.env.GEMINI_API_KEY',
        conflictingEnvVars: {
          googleApiKeySet: false,
          googleGenaiUseVertexAiSet: false,
          googleGenaiUseEnterpriseSet: false,
          googleGeminiBaseUrlSet: false,
          googleVertexBaseUrlSet: false,
          proxyEnvSet: false,
        },
        customFetchConfigured: false,
        sdkRetryAttemptsConfigured: 1,
        interactionsMaxRetriesConfigured: 0,
        defaultHttpTimeoutMs: 35_000,
      },
      models: [],
      comparison: [],
      summary: {
        baselinePassed: 0,
        candidatePassed: 3,
        totalProbesPerModel: 3,
        allCandidatePassed: true,
        allBaselinePassed: false,
        candidateFasterOnAllPassedProbes: true,
        verdict: 'gemini-3.5-flash-lite passed all 3 probes.',
      },
    }),
  });

  await withTestServer(compareApp, async (baseUrl) => {
    const compareRes = await fetch(
      `${baseUrl}/api/diagnostics/gemini?compare=true&candidate=gemini-3.5-flash-lite`,
      {
        method: 'GET',
        headers: { Authorization: 'Bearer admin-diagnostic-secret' },
      },
    );
    assert.equal(compareRes.status, 200);
    const body = (await compareRes.json()) as {
      ok: boolean;
      comparison: { candidateModel: string; productionModelUnchanged: boolean };
    };
    assert.equal(body.ok, true);
    assert.equal(body.comparison.candidateModel, 'gemini-3.5-flash-lite');
    assert.equal(body.comparison.productionModelUnchanged, true);
  });
});
