import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getGeminiClientDiagnostics,
  parseGeminiDiagnosticError,
  sanitizeDiagnosticMessage,
} from './gemini.ts';
import {
  runGeminiLatencyDiagnostics,
  runGeminiModelComparisonDiagnostics,
  type DiagnosticInteractionCallOptions,
  type DiagnosticInteractionCallParams,
} from './geminiDiagnostics.ts';

test('getGeminiClientDiagnostics verifies non-Vertex Gemini endpoint, v1beta, and single-attempt SDK retries', () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  process.env.GEMINI_API_KEY = 'AIzaTestFakeKeyForConfigVerification12345';
  process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';

  try {
    const diag = getGeminiClientDiagnostics();
    assert.equal(diag.endpoint, 'https://generativelanguage.googleapis.com/');
    assert.equal(diag.apiVersion, 'v1beta');
    assert.equal(diag.audioApiVersion, 'v1beta');
    assert.equal(diag.vertexAiEnabled, false);
    assert.equal(diag.apiKeyConfigured, true);
    assert.equal(diag.apiKeySource, 'process.env.GEMINI_API_KEY');
    assert.equal(diag.conflictingEnvVars.googleGenaiUseVertexAiSet, true);
    assert.equal(diag.customFetchConfigured, false);
    assert.equal(diag.sdkRetryAttemptsConfigured, 1);
    assert.equal(diag.interactionsMaxRetriesConfigured, 0);
  } finally {
    if (prevKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevKey;
    }
    if (prevVertex === undefined) {
      delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
    } else {
      process.env.GOOGLE_GENAI_USE_VERTEXAI = prevVertex;
    }
  }
});

test('parseGeminiDiagnosticError categorizes HTTP 429, 403, 400, 503, client timeout, and network timeout with redaction', () => {
  const quotaErr = Object.assign(new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for key=AIzaSecret1234567890'), {
    status: 429,
    error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit hit' },
  });
  const quotaParsed = parseGeminiDiagnosticError(quotaErr);
  assert.equal(quotaParsed.category, 'HTTP_429_QUOTA');
  assert.equal(quotaParsed.httpStatus, 429);
  assert.equal(quotaParsed.googleErrorCode, 'RESOURCE_EXHAUSTED');
  assert.equal(quotaParsed.sanitizedMessage.includes('AIzaSecret'), false);

  const authErr = Object.assign(new Error('Permission denied'), {
    status: 403,
    error: { code: 403, status: 'PERMISSION_DENIED', message: 'API key blocked' },
  });
  const authParsed = parseGeminiDiagnosticError(authErr);
  assert.equal(authParsed.category, 'HTTP_403_AUTH');
  assert.equal(authParsed.httpStatus, 403);
  assert.equal(authParsed.googleErrorCode, 'PERMISSION_DENIED');

  const badReqErr = Object.assign(new Error('Invalid model parameter'), {
    status: 400,
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unsupported param' },
  });
  const badReqParsed = parseGeminiDiagnosticError(badReqErr);
  assert.equal(badReqParsed.category, 'HTTP_400_INVALID_REQUEST');
  assert.equal(badReqParsed.httpStatus, 400);
  assert.equal(badReqParsed.googleErrorCode, 'INVALID_ARGUMENT');

  const serverErr = Object.assign(new Error('Service unavailable'), {
    status: 503,
    error: { code: 503, status: 'UNAVAILABLE', message: 'Backend overloaded' },
  });
  const serverParsed = parseGeminiDiagnosticError(serverErr);
  assert.equal(serverParsed.category, 'HTTP_5XX_SERVER');
  assert.equal(serverParsed.httpStatus, 503);
  assert.equal(serverParsed.googleErrorCode, 'UNAVAILABLE');

  const clientTimeout = parseGeminiDiagnosticError(
    new Error('Client diagnostic timeout after 12000ms on A_minimal'),
  );
  assert.equal(clientTimeout.category, 'CLIENT_TIMEOUT');

  const netTimeout = parseGeminiDiagnosticError(
    Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
  );
  assert.equal(netTimeout.category, 'NETWORK_TIMEOUT');
  assert.equal(netTimeout.googleErrorCode, 'UND_ERR_CONNECT_TIMEOUT');

  const redacted = sanitizeDiagnosticMessage(
    'https://generativelanguage.googleapis.com/v1beta?key=AIzaSuperSecretKey999 Authorization: Bearer tok_abc123 sb_secret_xyz',
  );
  assert.equal(redacted.includes('AIzaSuperSecretKey999'), false);
  assert.equal(redacted.includes('tok_abc123'), false);
  assert.equal(redacted.includes('sb_secret_xyz'), false);
});

test('runGeminiLatencyDiagnostics executes 4 isolated tests A/B/C/D and captures per-test timings and error breakdown', async () => {
  const capturedCalls: Array<{
    params: DiagnosticInteractionCallParams;
    options: DiagnosticInteractionCallOptions;
  }> = [];

  const report = await runGeminiLatencyDiagnostics({
    timeoutMs: 120,
    createInteraction: async (params, callOptions) => {
      capturedCalls.push({ params, options: callOptions });
      if (params.tools && params.tools.length > 0) {
        // Simulate a slow tool-declaration request that hits the diagnostic client timeout
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return { output_text: 'OK', steps: [], status: 'completed' };
    },
  });

  assert.equal(report.model, 'gemini-3.5-flash-lite');
  assert.equal(report.timeoutPerTestMs, 120);
  assert.deepEqual(report.generationSettingsCheck.serializedGenerationConfig, {
    thinking_level: 'minimal',
  });
  assert.equal(report.generationSettingsCheck.unsupportedParamsPresent, false);
  assert.equal(report.generationSettingsCheck.ordinaryGreetingToolsCount, 0);
  assert.equal(report.tests.length, 4);
  assert.equal(capturedCalls.length, 4);

  // Every call uses maxRetries: 0
  for (const call of capturedCalls) {
    assert.equal(call.options.maxRetries, 0);
    assert.equal(call.options.timeout_ms, 120);
    assert.equal(call.params.model, 'gemini-3.5-flash-lite');
    assert.equal(call.params.input, 'Reply with exactly OK.');
    assert.deepEqual(call.params.generation_config, { thinking_level: 'minimal' });
  }

  // Test A: no system_instruction, no tools
  assert.equal(capturedCalls[0].params.system_instruction, undefined);
  assert.equal(capturedCalls[0].params.tools, undefined);
  assert.equal(report.tests[0].id, 'A_minimal');
  assert.equal(report.tests[0].ok, true);

  // Test B: JARVIS system_instruction, no history, no tools
  assert.ok(capturedCalls[1].params.system_instruction?.includes('You are JARVIS'));
  assert.equal(capturedCalls[1].params.system_instruction?.includes('Recent conversation history'), false);
  assert.equal(capturedCalls[1].params.tools, undefined);
  assert.equal(report.tests[1].id, 'B_system_instruction');
  assert.equal(report.tests[1].ok, true);

  // Test C: JARVIS system_instruction + conversation history, no tools
  assert.ok(capturedCalls[2].params.system_instruction?.includes('Recent conversation history'));
  assert.equal(capturedCalls[2].params.tools, undefined);
  assert.equal(report.tests[2].id, 'C_conversation_history');
  assert.equal(report.tests[2].requestShape.historyTurns, 4);
  assert.equal(report.tests[2].ok, true);

  // Test D: tool declarations attached, timed out cleanly
  assert.ok((capturedCalls[3].params.tools?.length ?? 0) > 0);
  assert.equal(report.tests[3].id, 'D_tool_declarations');
  assert.equal(report.tests[3].ok, false);
  assert.equal(report.tests[3].error?.category, 'CLIENT_TIMEOUT');
  assert.equal(report.tests[3].error?.retryInfo.effectiveAttempts, 1);
  assert.equal(report.summary.passedCount, 3);
  assert.equal(report.summary.failedCount, 1);
  assert.deepEqual(report.summary.failureCategories, ['CLIENT_TIMEOUT']);
  assert.ok(report.summary.suspectedBottleneck.includes('tool declarations'));
});

test('runGeminiModelComparisonDiagnostics compares gemini-3.8-flash against gemini-3.5-flash-lite across 3 probes without changing production model', async () => {
  const seenCalls: Array<{
    model: string;
    thinkingLevel: string;
    toolNames: string[];
    maxRetries: number;
    timeoutMs: number;
  }> = [];

  const comparison = await runGeminiModelComparisonDiagnostics({
    timeoutMs: 12_000,
    createInteraction: async (params, callOptions) => {
      seenCalls.push({
        model: params.model,
        thinkingLevel: params.generation_config.thinking_level,
        toolNames: (params.tools ?? []).map((t) => t.name),
        maxRetries: callOptions.maxRetries,
        timeoutMs: callOptions.timeout_ms,
      });

      if (params.model === 'gemini-3.8-flash') {
        throw Object.assign(new Error('503 service unavailable'), {
          status: 503,
          error: { code: 503, status: 'service_unavailable', message: 'High demand' },
        });
      }

      return {
        output_text: 'OK',
        steps: [],
        status: 'completed',
        sdkHttpResponse: { responseInternal: { status: 200 } },
      };
    },
  });

  assert.equal(comparison.productionModel, 'gemini-3.5-flash-lite');
  assert.equal(comparison.productionModelUnchanged, true);
  assert.equal(comparison.baselineModel, 'gemini-3.8-flash');
  assert.equal(comparison.candidateModel, 'gemini-3.5-flash-lite');
  assert.equal(comparison.maxRetriesConfigured, 0);
  assert.equal(comparison.timeoutPerTestMs, 12_000);
  assert.equal(seenCalls.length, 6);

  for (const call of seenCalls) {
    assert.equal(call.maxRetries, 0);
    assert.equal(call.timeoutMs, 12_000);
    assert.equal(
      call.thinkingLevel,
      call.model === 'gemini-3.5-flash-lite' ? 'minimal' : 'low',
    );
  }

  // Memory (4) + Reminder (3) tools = 7 tools on probe 3 for each model
  assert.deepEqual(seenCalls[2].toolNames, [
    'save_memory',
    'update_memory',
    'search_memories',
    'forget_memory',
    'create_reminder',
    'list_reminders',
    'complete_reminder',
  ]);
  assert.deepEqual(seenCalls[5].toolNames, [
    'save_memory',
    'update_memory',
    'search_memories',
    'forget_memory',
    'create_reminder',
    'list_reminders',
    'complete_reminder',
  ]);

  assert.equal(comparison.summary.baselinePassed, 0);
  assert.equal(comparison.summary.candidatePassed, 3);
  assert.equal(comparison.summary.allCandidatePassed, true);
  assert.equal(comparison.summary.allBaselinePassed, false);
  assert.equal(comparison.comparison[0].baseline.httpStatus, 503);
  assert.equal(comparison.comparison[0].baseline.apiErrorCode, 'service_unavailable');
  assert.equal(comparison.comparison[0].candidate.httpStatus, 200);
});
