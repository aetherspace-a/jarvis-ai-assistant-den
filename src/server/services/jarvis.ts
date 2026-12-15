import type { AppConfig } from '../config.ts';
import { createJarvisIntegrations } from '../integrations/registry.ts';
import type { ValidatedTelegramInput } from '../types.ts';
import { log } from '../utils/logger.ts';
import {
  convertWavToTelegramVoice,
  normalizeAudioMimeType,
  prepareTextForSpeech,
} from './audio.ts';
import { getStorageRepository } from './database.ts';
import {
  GeminiQuotaOrAuthError,
  generateJarvisReply,
  synthesizeSpeechWithGemini,
  transcribeAudioWithGemini,
  type MultimodalAttachment,
} from './gemini.ts';
import {
  buildJarvisSystemInstruction,
  formatConversationTranscript,
  formatMemoriesSummary,
  formatRemindersSummary,
  parseTelegramCommand,
} from './memory.ts';
import { TelegramApiClient } from './telegram.ts';

const TEXT_FILE_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.json',
  '.csv',
  '.ts',
  '.tsx',
  '.js',
  '.py',
  '.yaml',
  '.yml',
  '.log',
]);

function isTextDocument(fileName: string | undefined, mimeType: string | undefined): boolean {
  if (mimeType && (mimeType.startsWith('text/') || mimeType === 'application/json')) {
    return true;
  }
  const lower = (fileName ?? '').toLowerCase();
  for (const ext of TEXT_FILE_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

export interface ProcessUpdateResult {
  handled: boolean;
  action: string;
  replyPreview?: string;
}

export async function processAuthorizedTelegramMessage(
  input: ValidatedTelegramInput,
  config: AppConfig,
): Promise<ProcessUpdateResult> {
  const storage = getStorageRepository(config);
  const telegram = new TelegramApiClient(config.telegramBotToken);
  const integrations = createJarvisIntegrations(storage);

  const user = await storage.upsertUser(
    {
      telegramUserId: input.userId,
      username: input.username,
      firstName: input.firstName,
    },
    config.defaultTtsVoice,
  );

  // 1. Handle slash commands for text messages
  if (input.modality === 'text') {
    const command = parseTelegramCommand(input.text);
    if (command) {
      switch (command.type) {
        case 'start': {
          const greeting = [
            `Good day${user.firstName ? `, ${user.firstName}` : ''}. I am JARVIS, your personal AI assistant.`,
            '',
            'Send me any text message, voice note, document, or image. When you speak to me via voice message, I transcribe your audio, reason with your persistent memory, and reply with a spoken voice message.',
            '',
            'Commands:',
            '/voice auto — Voice replies for voice notes (default)',
            '/voice always — Always reply with spoken audio',
            '/voice text — Text-only replies',
            '/speak <prompt> — Force a spoken voice reply',
            '/memory — View stored long-term memories',
            '/reminders — View pending reminders',
            '/reset — Clear conversation history (keeps long-term memory)',
            '/status — Check service & integration readiness',
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, greeting, input.messageId);
          return { handled: true, action: 'command_start' };
        }

        case 'help': {
          const helpText = [
            'JARVIS Commands:',
            '/voice auto | always | text — Control voice reply mode',
            '/speak <message> — Reply with a spoken voice message',
            '/memory — Inspect stored long-term memories',
            '/reminders — List pending reminders',
            '/reset — Clear recent conversation history',
            '/status — Check active capabilities & storage mode',
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, helpText, input.messageId);
          return { handled: true, action: 'command_help' };
        }

        case 'status': {
          const memories = await storage.listMemories(user.telegramUserId, 50);
          const reminders = await storage.listReminders(user.telegramUserId, 'pending');
          const statusMsg = [
            'JARVIS System Status:',
            `- Storage: ${storage.mode === 'supabase' ? 'Supabase PostgreSQL' : 'In-Memory Fallback'}`,
            `- Voice Mode: ${user.voiceMode} (${user.preferredVoice})`,
            `- Stored Memories: ${memories.length}`,
            `- Pending Reminders: ${reminders.length}`,
            `- Integrations: ${integrations.map((i) => `${i.name} (${i.status})`).join(', ')}`,
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, statusMsg, input.messageId);
          return { handled: true, action: 'command_status' };
        }

        case 'reset': {
          const count = await storage.clearConversationHistory(user.telegramUserId);
          await telegram.sendTextMessage(
            input.chatId,
            `Cleared ${count} recent conversation messages. Your long-term memories and reminders remain intact.`,
            input.messageId,
          );
          return { handled: true, action: 'command_reset' };
        }

        case 'memory': {
          const memories = await storage.listMemories(user.telegramUserId, 25);
          await telegram.sendTextMessage(
            input.chatId,
            formatMemoriesSummary(memories),
            input.messageId,
          );
          return { handled: true, action: 'command_memory' };
        }

        case 'reminders': {
          const reminders = await storage.listReminders(user.telegramUserId, 'pending');
          await telegram.sendTextMessage(
            input.chatId,
            formatRemindersSummary(reminders),
            input.messageId,
          );
          return { handled: true, action: 'command_reminders' };
        }

        case 'voice': {
          if (command.mode === 'invalid') {
            await telegram.sendTextMessage(
              input.chatId,
              'Usage: /voice auto, /voice always, or /voice text',
              input.messageId,
            );
            return { handled: true, action: 'command_voice_invalid' };
          }
          await storage.updateUserVoiceMode(user.telegramUserId, command.mode);
          await telegram.sendTextMessage(
            input.chatId,
            `Voice reply mode set to "${command.mode}".`,
            input.messageId,
          );
          return { handled: true, action: 'command_voice_updated' };
        }

        case 'speak': {
          if (!command.prompt) {
            await telegram.sendTextMessage(
              input.chatId,
              'Please provide a prompt after /speak, for example: /speak Brief me on today’s priorities.',
              input.messageId,
            );
            return { handled: true, action: 'command_speak_empty' };
          }
          input = { ...input, text: command.prompt };
          break;
        }
      }
    }
  }

  const forcedSpeak =
    input.modality === 'text' && parseTelegramCommand(input.text)?.type === 'speak';

  const shouldReplyWithVoice =
    forcedSpeak ||
    user.voiceMode === 'always' ||
    (user.voiceMode === 'auto' &&
      (input.modality === 'voice' || input.modality === 'audio'));

  await telegram.sendChatAction(
    input.chatId,
    shouldReplyWithVoice ? 'record_voice' : 'typing',
  );

  // 2. Resolve user prompt text (and transcribe voice/audio or prepare file attachment)
  let userPrompt = input.text ?? '';
  let attachment: MultimodalAttachment | undefined;

  try {
    if ((input.modality === 'voice' || input.modality === 'audio') && input.fileId) {
      const { buffer, filePath } = await telegram.downloadTelegramFile(
        input.fileId,
        config.maxUploadBytes,
      );
      const mimeType = normalizeAudioMimeType(input.mimeType, input.fileName ?? filePath);
      const transcript = await transcribeAudioWithGemini(buffer, mimeType);
      if (!transcript) {
        await telegram.sendTextMessage(
          input.chatId,
          'I could not clearly hear any speech in that voice message. Could you try sending it again?',
          input.messageId,
        );
        return { handled: true, action: 'empty_voice_transcript' };
      }
      userPrompt = input.caption ? `${transcript}\n\n[Caption]: ${input.caption}` : transcript;
    } else if (input.modality === 'file' && input.fileId) {
      const { buffer, filePath } = await telegram.downloadTelegramFile(
        input.fileId,
        config.maxUploadBytes,
      );
      const fileName = input.fileName || filePath.split('/').pop() || 'attachment';
      const mimeType = input.mimeType || 'application/octet-stream';

      if (mimeType.startsWith('image/')) {
        attachment = {
          kind: 'image',
          mimeType,
          base64: buffer.toString('base64'),
        };
        userPrompt = input.caption || 'Analyze this image and summarize what matters.';
      } else if (mimeType === 'application/pdf') {
        attachment = {
          kind: 'document',
          mimeType,
          base64: buffer.toString('base64'),
          fileName,
        };
        userPrompt =
          input.caption || `Analyze the attached PDF (${fileName}) and summarize key takeaways.`;
      } else if (isTextDocument(fileName, mimeType)) {
        attachment = {
          kind: 'text_file',
          fileName,
          textContent: buffer.toString('utf8'),
        };
        userPrompt =
          input.caption || `Analyze the attached file (${fileName}) and summarize key details.`;
      } else {
        await telegram.sendTextMessage(
          input.chatId,
          `Received "${fileName}" (${mimeType}). File analysis currently supports images, PDFs, and text/code/CSV/JSON documents.`,
          input.messageId,
        );
        return { handled: true, action: 'unsupported_file_type' };
      }
    }

    if (!userPrompt.trim()) {
      return { handled: false, action: 'empty_prompt' };
    }

    // 3. Load persistent history, memories, and reminders
    const [history, memories, reminders] = await Promise.all([
      storage.getRecentMessages(user.telegramUserId, config.historyWindowSize),
      storage.listMemories(user.telegramUserId, 25),
      storage.listReminders(user.telegramUserId, 'pending'),
    ]);

    const systemInstruction = buildJarvisSystemInstruction(
      user,
      memories,
      reminders,
      shouldReplyWithVoice,
    );
    const historyTranscript = formatConversationTranscript(
      history,
      config.historyWindowSize,
    );

    // 4. Generate intelligent reply with Gemini + tool calling
    const reply = await generateJarvisReply({
      systemInstruction,
      historyTranscript,
      userPrompt,
      attachment,
      integrations,
      integrationContext: {
        telegramUserId: user.telegramUserId,
        chatId: input.chatId,
      },
    });

    // 5. Persist both user turn and JARVIS reply
    await storage.addMessage({
      telegramUserId: user.telegramUserId,
      chatId: input.chatId,
      role: 'user',
      inputType: input.modality,
      content: userPrompt,
      metadata: {
        messageId: input.messageId,
        ...(input.fileName ? { fileName: input.fileName } : {}),
      },
    });

    await storage.addMessage({
      telegramUserId: user.telegramUserId,
      chatId: input.chatId,
      role: 'assistant',
      inputType: shouldReplyWithVoice ? 'voice' : 'text',
      content: reply.text,
      metadata: {
        toolsUsed: reply.toolsUsed,
      },
    });

    // 6. Deliver response (voice note + optional text transcript/details)
    if (shouldReplyWithVoice) {
      const spokenText = prepareTextForSpeech(reply.text);
      try {
        await telegram.sendChatAction(input.chatId, 'upload_voice');
        const wavBuffer = await synthesizeSpeechWithGemini(
          spokenText,
          user.preferredVoice,
        );
        const voicePayload = await convertWavToTelegramVoice(wavBuffer);
        await telegram.sendVoiceOrAudio({
          chatId: input.chatId,
          buffer: voicePayload.buffer,
          filename: voicePayload.filename,
          mimeType: voicePayload.mimeType,
          method: voicePayload.method,
          durationSeconds: voicePayload.durationSeconds,
          replyToMessageId: input.messageId,
        });

        // If full response has code, links, or was shortened for speech, also send text
        if (reply.text.length > spokenText.length + 80 || /https?:\/\/|```/.test(reply.text)) {
          await telegram.sendTextMessage(input.chatId, reply.text);
        }
        return {
          handled: true,
          action: 'voice_reply_sent',
          replyPreview: reply.text.slice(0, 120),
        };
      } catch (ttsError) {
        log('warn', 'tts_fallback_to_text', {
          error: ttsError instanceof Error ? ttsError.message : String(ttsError),
        });
        await telegram.sendTextMessage(input.chatId, reply.text, input.messageId);
        return {
          handled: true,
          action: 'text_fallback_reply_sent',
          replyPreview: reply.text.slice(0, 120),
        };
      }
    }

    await telegram.sendTextMessage(input.chatId, reply.text, input.messageId);
    return {
      handled: true,
      action: 'text_reply_sent',
      replyPreview: reply.text.slice(0, 120),
    };
  } catch (error) {
    if (error instanceof GeminiQuotaOrAuthError) {
      log('warn', 'jarvis_gemini_error', {
        kind: error.kind,
        message: error.message,
      });
      await telegram.sendTextMessage(input.chatId, error.message, input.messageId);
      return { handled: true, action: `gemini_${error.kind.toLowerCase()}` };
    }

    log('error', 'jarvis_processing_error', {
      error: error instanceof Error ? error.message : String(error),
    });
    await telegram.sendTextMessage(
      input.chatId,
      'I encountered a temporary error while processing that request. Please try again shortly.',
      input.messageId,
    );
    return { handled: true, action: 'error_notified' };
  }
}
