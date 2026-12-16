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
    geminiChatModel: 'gemini-3.5-flash-lite',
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
    timezone: 'Asia/Manila',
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
  let receivedModel = '';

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
      receivedModel = opts.model ?? '';
      receivedSystemInstruction = opts.systemInstruction;
      receivedToolsCount = opts.integrations.reduce((sum, i) => sum + i.tools.length, 0);
      return { text: 'You prefer black coffee.', toolsUsed: [] };
    },
  });

  assert.equal(result.action, 'text_reply_sent');
  assert.equal(receivedModel, 'gemini-3.5-flash-lite');
  assert.ok(receivedSystemInstruction.includes('Prefers black coffee.'));
  assert.ok(receivedSystemInstruction.includes('Asia/Manila'));
  assert.ok(receivedSystemInstruction.includes('"Sir"'));
  assert.equal(receivedSystemInstruction.includes('Deniel'), false);
  assert.equal(receivedToolsCount, 4);
  assert.equal(fakeTg.sentTexts.length, 1);
  assert.equal(fakeTg.sentTexts[0].text, 'You prefer black coffee.');

  let smalltalkToolsCount = -1;
  let smalltalkModel = '';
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
        smalltalkModel = opts.model ?? '';
        smalltalkToolsCount = opts.integrations.reduce((sum, i) => sum + i.tools.length, 0);
        return { text: "Doing well. What's on your mind?", toolsUsed: [] };
      },
    },
  );
  assert.equal(smalltalkModel, 'gemini-3.5-flash-lite');
  assert.equal(smalltalkToolsCount, 0);

  const savedHistory = await storage.getRecentMessages(42, 10);
  assert.equal(savedHistory.length, 4);
});

test('voice message delivers text first and uses gemini-3.5-flash-lite + Kore voice without duplicate text answers', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();
  const events: string[] = [];
  let ttsVoiceUsed = '';
  let voiceReplyModel = '';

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
    generateReply: async (opts) => {
      voiceReplyModel = opts.model ?? '';
      return {
        text: "Everything's on track for today.",
        toolsUsed: [],
      };
    },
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
  assert.equal(voiceReplyModel, 'gemini-3.5-flash-lite');
  assert.equal(ttsVoiceUsed, 'Kore');
  assert.equal(fakeTg.sentTexts.length, 1);
  assert.equal(fakeTg.sentVoices.length, 1);
  assert.deepEqual(events, ['sendTextMessage', 'synthesizeSpeech', 'sendVoiceOrAudio']);
});

test('function calling for memory and reminders executes and persists properly', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();

  const result = await processAuthorizedTelegramMessage(
    {
      updateId: 1008,
      messageId: 17,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: 'Remember I prefer green tea and remind me to order tea leaves.',
    },
    makeTestConfig(),
    {
      storage,
      telegram: fakeTg.client,
      generateReply: async (opts) => {
        const memIntegration = opts.integrations.find((i) => i.id === 'memory');
        const remIntegration = opts.integrations.find((i) => i.id === 'reminders');
        assert.ok(memIntegration, 'memory integration should be attached');
        assert.ok(remIntegration, 'reminders integration should be attached');

        const memRes = await memIntegration.execute(
          'save_memory',
          {
            memoryKey: 'tea_preference',
            category: 'preference',
            content: 'Prefers green tea.',
            importance: 4,
          },
          opts.integrationContext,
        );
        const remRes = await remIntegration.execute(
          'create_reminder',
          { title: 'Order tea leaves' },
          opts.integrationContext,
        );
        assert.equal(memRes.ok, true);
        assert.equal(remRes.ok, true);

        return {
          text: "I've noted that you prefer green tea and added a reminder to order tea leaves.",
          toolsUsed: ['save_memory', 'create_reminder'],
        };
      },
    },
  );

  assert.equal(result.action, 'text_reply_sent');
  const memories = await storage.listMemories(42);
  const reminders = await storage.listReminders(42, 'pending');
  assert.equal(memories.length, 1);
  assert.equal(memories[0].memoryKey, 'tea_preference');
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].title, 'Order tea leaves');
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
  assert.ok(fakeTg.sentTexts[0].text.includes('Sir'));
});

test('/start greeting addresses user as Sir, never uses first name, and respects voice/text personality', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();

  const startResult = await processAuthorizedTelegramMessage(
    {
      updateId: 1009,
      messageId: 18,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      firstName: 'Deniel',
      username: 'deniel',
      modality: 'text',
      text: '/start',
    },
    makeTestConfig(),
    {
      storage,
      telegram: fakeTg.client,
    },
  );

  assert.equal(startResult.action, 'command_start');
  assert.equal(fakeTg.sentTexts.length, 1);
  const greeting = fakeTg.sentTexts[0].text;
  assert.match(greeting, /^Good (morning|afternoon|evening), Sir\. I am JARVIS, at your service\./);
  assert.equal(greeting.includes('Deniel'), false);
  assert.equal(greeting.includes('deniel'), false);

  let capturedVoiceInstruction = '';
  const voiceResult = await processAuthorizedTelegramMessage(
    {
      updateId: 1010,
      messageId: 19,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      firstName: 'Deniel',
      modality: 'voice',
      fileId: 'voice-personality-check',
      mimeType: 'audio/ogg',
    },
    makeTestConfig(),
    {
      storage,
      telegram: fakeTg.client,
      transcribeAudio: async () => 'What time is it?',
      generateReply: async (opts) => {
        capturedVoiceInstruction = opts.systemInstruction;
        return { text: 'It is 10:15 AM in Manila, Sir.', toolsUsed: [] };
      },
      synthesizeSpeech: async () => Buffer.from('fake-wav'),
      convertWavToVoice: async () => ({
        buffer: Buffer.from('fake-opus'),
        filename: 'reply.ogg',
        mimeType: 'audio/ogg',
        method: 'sendVoice',
        durationSeconds: 2,
      }),
    },
  );

  assert.equal(voiceResult.action, 'voice_reply_sent');
  assert.ok(capturedVoiceInstruction.includes('spoken aloud'));
  assert.ok(capturedVoiceInstruction.includes('"Sir"'));
  assert.ok(capturedVoiceInstruction.includes('Asia/Manila'));
  assert.equal(capturedVoiceInstruction.includes('Deniel'), false);
});

test('Module 2 memory tools & /memory commands handle project save, search, update, conflict, secret rejection, and delete', async () => {
  const storage = createInMemoryStorageForTests();
  const fakeTg = makeFakeTelegram();

  // 1. Natural conversation saving, duplicate prevention, conflict detection, update, search, secret rejection, and delete
  await processAuthorizedTelegramMessage(
    {
      updateId: 2001,
      messageId: 30,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: 'Remember this for DMW and update my preferred settings.',
    },
    makeTestConfig(),
    {
      storage,
      telegram: fakeTg.client,
      generateReply: async (opts) => {
        const mem = opts.integrations.find((i) => i.id === 'memory');
        assert.ok(mem, 'memory integration must be attached');

        // Save project memory
        const saveRes = await mem.execute(
          'save_memory',
          {
            memoryKey: 'dmw_deadline',
            category: 'project',
            projectKey: 'dmw',
            content: 'DMW machine proposal due December 22, 2026.',
            importance: 5,
          },
          opts.integrationContext,
        );
        assert.equal(saveRes.ok, true);

        // Reject secret credential
        const secretRes = await mem.execute(
          'save_memory',
          {
            memoryKey: 'gmail_pass',
            category: 'general',
            content: 'My password is MyUltraSecretPassword!',
          },
          opts.integrationContext,
        );
        assert.equal(secretRes.ok, false);
        assert.equal(secretRes.rejectedReason, 'secret_detected');

        // Prevent exact duplicate under another key
        const dupRes = await mem.execute(
          'save_memory',
          {
            memoryKey: 'dmw_deadline_dup',
            category: 'project',
            projectKey: 'dmw',
            content: 'DMW machine proposal due December 22, 2026.',
          },
          opts.integrationContext,
        );
        assert.equal(dupRes.ok, true);
        assert.equal(dupRes.duplicatePrevented, true);

        // Detect conflict on same key without confirmOverwrite
        const conflictRes = await mem.execute(
          'save_memory',
          {
            memoryKey: 'dmw_deadline',
            category: 'project',
            projectKey: 'dmw',
            content: 'DMW machine proposal moved to December 30, 2026.',
          },
          opts.integrationContext,
        );
        assert.equal(conflictRes.ok, false);
        assert.equal(conflictRes.conflictDetected, true);
        assert.equal(conflictRes.needsClarification, true);

        // Explicit update_memory succeeds
        const updateRes = await mem.execute(
          'update_memory',
          {
            memoryKey: 'dmw_deadline',
            content: 'DMW machine proposal moved to December 30, 2026.',
          },
          opts.integrationContext,
        );
        assert.equal(updateRes.ok, true);
        assert.equal(updateRes.updated, true);

        // Search memories
        const searchRes = await mem.execute(
          'search_memories',
          { query: 'DMW', projectKey: 'dmw' },
          opts.integrationContext,
        );
        assert.equal(searchRes.ok, true);
        assert.equal(searchRes.count, 1);

        return { text: 'Updated DMW deadline to December 30, 2026, Sir.', toolsUsed: ['save_memory', 'update_memory'] };
      },
    },
  );

  // 2. Telegram /memory search, show, and delete commands
  const searchCmd = await processAuthorizedTelegramMessage(
    {
      updateId: 2002,
      messageId: 31,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: '/memory search DMW',
    },
    makeTestConfig(),
    { storage, telegram: fakeTg.client },
  );
  assert.equal(searchCmd.action, 'command_memory_search');
  assert.ok(fakeTg.sentTexts.at(-1)?.text.includes('December 30, 2026'));

  const showCmd = await processAuthorizedTelegramMessage(
    {
      updateId: 2003,
      messageId: 32,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: '/memory show dmw_deadline',
    },
    makeTestConfig(),
    { storage, telegram: fakeTg.client },
  );
  assert.equal(showCmd.action, 'command_memory_show');
  assert.ok(fakeTg.sentTexts.at(-1)?.text.includes('Project: dmw'));

  const deleteCmd = await processAuthorizedTelegramMessage(
    {
      updateId: 2004,
      messageId: 33,
      chatId: 42,
      chatType: 'private',
      userId: 42,
      modality: 'text',
      text: '/memory delete dmw_deadline',
    },
    makeTestConfig(),
    { storage, telegram: fakeTg.client },
  );
  assert.equal(deleteCmd.action, 'command_memory_delete');
  assert.ok(fakeTg.sentTexts.at(-1)?.text.includes('Deleted memory "dmw_deadline", Sir.'));
  assert.equal(await storage.getMemory(42, 'dmw_deadline'), null);
});
