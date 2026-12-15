import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppConfig } from '../config.ts';
import type { ValidatedTelegramInput } from '../types.ts';
import { createInMemoryStorageForTests } from './database.ts';
import { GeminiQuotaOrAuthError } from './gemini.ts';
import { processAuthorizedTelegramMessage } from './jarvis.ts';
import { TelegramFileDownloadError } from './telegram.ts';

function makeTestConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    appUrl: 'https://example.vercel.app',
    geminiApiKey: 'test-gemini-key',
    telegramBotToken: '123456:test-telegram-token',
    telegramWebhookSecret: 'secret',
    allowedTelegramUserIds: [42],
    supabaseUrl: '',
    supabaseServiceRoleKey: '',
    defaultTtsVoice: 'Kore',
    rateLimitMaxRequests: 20,
    rateLimitWindowMs: 60_000,
    setupAdminToken: '',
    maxUploadBytes: 15 * 1024 * 1024,
    historyWindowSize: 12,
  };
}

function makeFakeTelegram(overrides?: {
  failSendText?: boolean;
  failDownload?: boolean;
  failSendVoice?: boolean;
}) {
  const sentTexts: Array<{ chatId: number; text: string; replyToMessageId?: number }> = [];
  const sentVoices: Array<{ chatId: number; method: string; bytes: number }> = [];
  const chatActions: string[] = [];

  return {
    sentTexts,
    sentVoices,
    chatActions,
    client: {
      async sendChatAction(_chatId: number, action: 'typing' | 'record_voice' | 'upload_voice') {
        chatActions.push(action);
      },
      async sendTextMessage(chatId: number, text: string, replyToMessageId?: number) {
        if (overrides?.failSendText) {
          throw new Error('Telegram sendMessage failed (502): Bad Gateway');
        }
        sentTexts.push({ chatId, text, replyToMessageId });
      },
      async sendVoiceOrAudio(params: {
        chatId: number;
        buffer: Buffer;
        method: 'sendVoice' | 'sendAudio';
      }) {
        if (overrides?.failSendVoice) {
          throw new Error('Telegram sendVoice failed (500)');
        }
        sentVoices.push({
          chatId: params.chatId,
          method: params.method,
          bytes: params.buffer.byteLength,
        });
      },
      async downloadTelegramFile() {
        if (overrides?.failDownload) {
          throw new TelegramFileDownloadError('Telegram file download failed with HTTP 504');
        }
        return { buffer: Buffer.from('fake-ogg-bytes'), filePath: 'voice/file_1.oga' };
      },
    },
  };
}

test('normal text chat retrieves memories and sends single plain-text reply', async () => {
  const storage = createInMemoryStorageForTests();
  await storage.upsertUser({ telegramUserId: 42, firstName: 'Deniel' }, 'Kore');
  await storage.upsertMemory({
    telegramUserId: 42,
    category: 'preference',
    memoryKey: 'drink',
    content: 'Prefers black coffee.',
    importance: 4,
  });

  const fakeTg = makeFakeTelegram();
  let receivedSystemInstruction = '';
  let receivedToolsCount = -1;

  const input: ValidatedTelegramInput = {
    updateId: 1001,
    messageId: 10,
    chatId: 42,
    chatType: 'private',
    userId: 42,
    firstName: 'Deniel',
    modality: 'text',
    text: 'What coffee do I prefer?',
  };

  const result = await processAuthorizedTelegramMessage(input, makeTestConfig(), {
    storage,
    telegram: fakeTg.client,
    generateReply: async (opts) => {
      receivedSystemInstruction = opts.systemInstruction;
      receivedToolsCount = opts.integrations.reduce((sum, i) => sum + i.tools.length, 0);
      return { text: 'You prefer black coffee.', toolsUsed: [] };
    },
  });

  assert.equal(result.action, 'text_reply_sent');
  assert.ok(receivedSystemInstruction.includes('Prefers black coffee.'));
  assert.equal(receivedToolsCount, 2);
  assert.equal(fakeTg.sentTexts.length, 1);
  assert.equal(fakeTg.sentTexts[0].text, 'You prefer black coffee.');

  let smalltalkToolsCount = -1;
  await processAuthorizedTelegramMessage(
    {
      updateId: 10011,
      messageId: 101,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      firstName: 'Deniel',
      modality: 'text',
      text: 'Hey, how are you?',
    },
    makeTestConfig(),
    {
      storage,
      telegram: fakeTg.client,
      generateReply: async (opts) => {
        smalltalkToolsCount = opts.integrations.reduce((sum, i) => sum + i.tools.length, 0);
        return { text: "Doing well. What's on your mind?", toolsUsed: [] };
      },
    },
  );
  assert.equal(smalltalkToolsCount, 0);

  const savedHistory = await storage.getRecentMessages(42, 10);
  assert.equal(savedHistory.length, 4);
});

test('voice message delivers text first and uses Kore voice without duplicate text answers', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();
  const events: string[] = [];
  let ttsVoiceUsed = '';

  const input: ValidatedTelegramInput = {
    updateId: 1002,
    messageId: 11,
    chatId: 42,
    chatType: 'private',
    userId: 42,
    modality: 'voice',
    fileId: 'voice-file-1',
    mimeType: 'audio/ogg',
  };

  const result = await processAuthorizedTelegramMessage(input, makeTestConfig(), {
    storage,
    telegram: {
      ...fakeTg.client,
      async sendTextMessage(chatId, text, replyId) {
        events.push('sendTextMessage');
        return fakeTg.client.sendTextMessage(chatId, text, replyId);
      },
      async sendVoiceOrAudio(params) {
        events.push('sendVoiceOrAudio');
        return fakeTg.client.sendVoiceOrAudio(params);
      },
    },
    transcribeAudio: async () => 'Give me a quick update.',
    generateReply: async () => ({
      text: "Everything's on track for today.",
      toolsUsed: [],
    }),
    synthesizeSpeech: async (_text, voice) => {
      events.push('synthesizeSpeech');
      ttsVoiceUsed = voice;
      return Buffer.from('fake-wav');
    },
    convertWavToVoice: async () => ({
      buffer: Buffer.from('fake-opus'),
      filename: 'reply.ogg',
      mimeType: 'audio/ogg',
      method: 'sendVoice',
      durationSeconds: 2,
    }),
  });

  assert.equal(result.action, 'voice_reply_sent');
  assert.equal(ttsVoiceUsed, 'Kore');
  assert.equal(fakeTg.sentTexts.length, 1);
  assert.equal(fakeTg.sentVoices.length, 1);
  assert.deepEqual(events, ['sendTextMessage', 'synthesizeSpeech', 'sendVoiceOrAudio']);
});

test('TTS failure delivers text response cleanly without duplicate messages', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();

  const input: ValidatedTelegramInput = {
    updateId: 1003,
    messageId: 12,
    chatId: 42,
    chatType: 'private',
    userId: 42,
    modality: 'voice',
    fileId: 'voice-file-2',
    mimeType: 'audio/ogg',
  };

  const result = await processAuthorizedTelegramMessage(input, makeTestConfig(), {
    storage,
    telegram: fakeTg.client,
    transcribeAudio: async () => 'Hello JARVIS',
    generateReply: async () => ({ text: 'Hi there. How can I help?', toolsUsed: [] }),
    synthesizeSpeech: async () => {
      throw new GeminiQuotaOrAuthError('Voice synthesis timed out before completing.', 'TIMEOUT');
    },
  });

  assert.equal(result.action, 'text_fallback_reply_sent');
  assert.equal(fakeTg.sentTexts.length, 1);
  assert.equal(fakeTg.sentTexts[0].text, 'Hi there. How can I help?');
  assert.equal(fakeTg.sentVoices.length, 0);
});

test('voice transcription timeout and audio download failure return clear distinct errors', async () => {
  const storage = createInMemoryStorageForTests();

  const tgTimeout = makeFakeTelegram();
  const timeoutRes = await processAuthorizedTelegramMessage(
    {
      updateId: 1004,
      messageId: 13,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'voice',
      fileId: 'voice-file-timeout',
    },
    makeTestConfig(),
    {
      storage,
      telegram: tgTimeout.client,
      transcribeAudio: async () => {
        throw new GeminiQuotaOrAuthError(
          'Voice transcription took too long. Please try a shorter voice message or send text instead.',
          'TIMEOUT',
        );
      },
    },
  );
  assert.equal(timeoutRes.action, 'gemini_timeout');
  assert.ok(tgTimeout.sentTexts[0].text.includes('Voice transcription took too long'));

  const tgDownloadFail = makeFakeTelegram({ failDownload: true });
  const downloadRes = await processAuthorizedTelegramMessage(
    {
      updateId: 1005,
      messageId: 14,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'voice',
      fileId: 'voice-file-broken',
    },
    makeTestConfig(),
    {
      storage,
      telegram: tgDownloadFail.client,
    },
  );
  assert.equal(downloadRes.action, 'telegram_download_error');
  assert.ok(tgDownloadFail.sentTexts[0].text.includes('could not download'));
});

test('Telegram delivery failure propagates cleanly to background error handler', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram({ failSendText: true });

  await assert.rejects(
    () =>
      processAuthorizedTelegramMessage(
        {
          updateId: 1006,
          messageId: 15,
          chatId: 42,
          chatType: 'private',
          userId: 42,
          modality: 'text',
          text: 'Hello',
        },
        makeTestConfig(),
        {
          storage,
          telegram: fakeTg.client,
          generateReply: async () => ({ text: 'Hi.', toolsUsed: [] }),
        },
      ),
    /Telegram sendMessage failed/,
  );
});

test('Supabase errors notify user clearly instead of silently falling back', async () => {
  const brokenStorage = createInMemoryStorageForTests();
  brokenStorage.upsertUser = async () => {
    throw new Error('Supabase user_lookup failed: connection refused');
  };
  const fakeTg = makeFakeTelegram();

  const res = await processAuthorizedTelegramMessage(
    {
      updateId: 1007,
      messageId: 16,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: 'Check reminders',
    },
    makeTestConfig(),
    {
      storage: brokenStorage,
      telegram: fakeTg.client,
    },
  );

  assert.equal(res.action, 'supabase_error');
  assert.ok(fakeTg.sentTexts[0].text.includes('trouble accessing stored memory'));
});
