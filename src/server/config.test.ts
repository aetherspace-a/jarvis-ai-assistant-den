import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_CHAT_MODEL,
  getConfig,
  resolveGeminiChatModel,
} from './config.ts';

test('DEFAULT_GEMINI_CHAT_MODEL is gemini-3.5-flash-lite and GEMINI_CHAT_MODEL override works', () => {
  assert.equal(DEFAULT_GEMINI_CHAT_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(resolveGeminiChatModel(undefined), 'gemini-3.5-flash-lite');
  assert.equal(resolveGeminiChatModel(''), 'gemini-3.5-flash-lite');
  assert.equal(resolveGeminiChatModel('   '), 'gemini-3.5-flash-lite');
  assert.equal(resolveGeminiChatModel('gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.equal(resolveGeminiChatModel('  gemini-3.8-flash  '), 'gemini-3.8-flash');
});

test('getConfig defaults geminiChatModel to gemini-3.5-flash-lite and respects GEMINI_CHAT_MODEL env var', () => {
  const previousModel = process.env.GEMINI_CHAT_MODEL;
  try {
    delete process.env.GEMINI_CHAT_MODEL;
    assert.equal(getConfig().geminiChatModel, 'gemini-3.5-flash-lite');

    process.env.GEMINI_CHAT_MODEL = 'gemini-3.8-flash';
    assert.equal(getConfig().geminiChatModel, 'gemini-3.8-flash');
  } finally {
    if (previousModel === undefined) {
      delete process.env.GEMINI_CHAT_MODEL;
    } else {
      process.env.GEMINI_CHAT_MODEL = previousModel;
    }
  }
});
