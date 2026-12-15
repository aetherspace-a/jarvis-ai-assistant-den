import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGeminiError,
  GEMINI_GENERATION_TIMEOUT_MS,
  GEMINI_MULTIMODAL_TIMEOUT_MS,
  getGeminiClientDiagnostics,
  resolveGenerationConfigForModel,
  runGeminiCall,
  withTimeout,
} from './gemini.ts';

test('withTimeout resolves fast operations and rejects stalled operations cleanly', async () => {
  const fast = await withTimeout(async () => 'ok', 500, 'fast_op');
  assert.equal(fast, 'ok');

  await assert.rejects(
    () =>
      withTimeout(
        () => new Promise((resolve) => setTimeout(() => resolve('late'), 500)),
        30,
        'slow_op',
      ),
    /slow_op timed out after 30ms/,
  );
});

test('resolveGenerationConfigForModel uses minimal thinking for gemini-3.5-flash-lite and avoids unsupported params', () => {
  const liteConfig = resolveGenerationConfigForModel('gemini-3.5-flash-lite');
  assert.deepEqual(liteConfig, { thinking_level: 'minimal' });
  assert.equal('temperature' in liteConfig, false);
  assert.equal('max_output_tokens' in liteConfig, false);

  const flashConfig = resolveGenerationConfigForModel('gemini-3.8-flash');
  assert.deepEqual(flashConfig, { thinking_level: 'low' });
  assert.equal('temperature' in flashConfig, false);
  assert.equal('max_output_tokens' in flashConfig, false);

  assert.equal(GEMINI_GENERATION_TIMEOUT_MS, 25_000);
  assert.equal(GEMINI_MULTIMODAL_TIMEOUT_MS, 35_000);
  const clientDiag = getGeminiClientDiagnostics();
  assert.equal(clientDiag.interactionsMaxRetriesConfigured, 0);
  assert.equal(clientDiag.sdkRetryAttemptsConfigured, 1);
});

test('classifyGeminiError distinguishes transcription timeout, unsupported audio, quota, and auth', () => {
  const timeoutErr = classifyGeminiError(
    new Error('transcribe_audio timed out after 20000ms'),
    'transcription',
  );
  assert.equal(timeoutErr.kind, 'TIMEOUT');
  assert.ok(timeoutErr.message.includes('Voice transcription took too long'));

  const unsupportedAudio = classifyGeminiError(
    new Error('400 INVALID_ARGUMENT: unsupported audio codec'),
    'transcription',
  );
  assert.equal(unsupportedAudio.kind, 'AUDIO_UNSUPPORTED');

  const quotaErr = classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED'), 'general');
  assert.equal(quotaErr.kind, 'QUOTA');

  const authErr = classifyGeminiError(new Error('401 API_KEY_INVALID'), 'general');
  assert.equal(authErr.kind, 'AUTH');
});

test('runGeminiCall enforces total timeout budget and limits transient retries', async () => {
  let timeoutAttempts = 0;
  await assert.rejects(
    () =>
      runGeminiCall(
        { operation: 'slow_gemini', model: 'gemini-3.8-flash', timeoutMs: 25, maxRetries: 1 },
        async () => {
          timeoutAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, 150));
          return 'late';
        },
      ),
    /too long/i,
  );
  assert.equal(timeoutAttempts, 1);

  let quotaAttempts = 0;
  await assert.rejects(
    () =>
      runGeminiCall(
        { operation: 'quota_gemini', model: 'gemini-3.8-flash', maxRetries: 1 },
        async () => {
          quotaAttempts += 1;
          throw new Error('429 RESOURCE_EXHAUSTED');
        },
      ),
    /quota/i,
  );
  assert.equal(quotaAttempts, 1);

  let transientAttempts = 0;
  const recovered = await runGeminiCall(
    { operation: 'transient_gemini', model: 'gemini-3.8-flash', maxRetries: 1 },
    async () => {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        throw new Error('ECONNRESET');
      }
      return 'recovered';
    },
  );
  assert.equal(recovered, 'recovered');
  assert.equal(transientAttempts, 2);

  let exhaustedAttempts = 0;
  await assert.rejects(
    () =>
      runGeminiCall(
        { operation: 'budget_exhausted', model: 'gemini-3.8-flash', timeoutMs: 40, maxRetries: 1 },
        async () => {
          exhaustedAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, 35));
          throw new Error('ECONNRESET');
        },
      ),
    /Gemini request failed: ECONNRESET/,
  );
  assert.equal(exhaustedAttempts, 1);
});
