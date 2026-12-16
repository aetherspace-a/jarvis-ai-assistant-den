import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_TIMEZONE,
  getConfig,
  resolveGeminiChatModel,
  resolveTimezone,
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

test('DEFAULT_TIMEZONE is Asia/Manila and resolveTimezone safely handles overrides and invalid values', () => {
  assert.equal(DEFAULT_TIMEZONE, 'Asia/Manila');
  assert.equal(resolveTimezone(undefined), 'Asia/Manila');
  assert.equal(resolveTimezone(''), 'Asia/Manila');
  assert.equal(resolveTimezone('Invalid/Zone'), 'Asia/Manila');
  assert.equal(resolveTimezone('UTC'), 'UTC');

  const previousTz = process.env.JARVIS_TIMEZONE;
  try {
    delete process.env.JARVIS_TIMEZONE;
    assert.equal(getConfig().timezone, 'Asia/Manila');

    process.env.JARVIS_TIMEZONE = 'America/Los_Angeles';
    assert.equal(getConfig().timezone, 'America/Los_Angeles');
  } finally {
    if (previousTz === undefined) {
      delete process.env.JARVIS_TIMEZONE;
    } else {
      process.env.JARVIS_TIMEZONE = previousTz;
    }
  }
});
