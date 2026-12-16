import type { AppConfig } from '../config.ts';
import { createJarvisIntegrations } from '../integrations/registry.ts';
import type { TtsVoiceName, ValidatedTelegramInput } from '../types.ts';
import { log, logStageTiming, type PipelineStage } from '../utils/logger.ts';
import {
  convertWavToTelegramVoice,
  normalizeAudioMimeType,
  prepareTextForSpeech,
  type TelegramVoicePayload,
} from './audio.ts';
import { getStorageRepository, type StorageRepository } from './database.ts';
import {
  GeminiQuotaOrAuthError,
  generateJarvisReply,
  synthesizeSpeechWithGemini,
  transcribeAudioWithGemini,
  type GenerateJarvisReplyOptions,
  type MultimodalAttachment,
} from './gemini.ts';
import {
  buildJarvisSystemInstruction,
  formatConversationTranscript,
  formatLocalDateTime,
  formatMemoriesSummary,
  formatMemoryDetail,
  formatMemorySearchResults,
  formatRemindersSummary,
  normalizeMemoryKey,
  parseTelegramCommand,
  selectRelevantIntegrationIds,
  selectRelevantMemories,
} from './memory.ts';
import { TelegramApiClient, TelegramFileDownloadError } from './telegram.ts';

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

function resolveEffectiveVoice(
  userPreferredVoice: TtsVoiceName,
  configDefaultVoice: TtsVoiceName,
): TtsVoiceName {
  if (userPreferredVoice === 'Charon' && configDefaultVoice !== 'Charon') {
    return configDefaultVoice;
  }
  return userPreferredVoice || configDefaultVoice || 'Kore';
}

async function timeStage<T>(
  stage: PipelineStage,
  fn: () => Promise<T>,
  meta?: Record<string, unknown>,
): Promise<T> {
  const startedAt = Date.now();
  const result = await fn();
  logStageTiming(stage, Date.now() - startedAt, meta);
  return result;
}

export interface JarvisPipelineDependencies {
  storage?: StorageRepository;
  telegram?: Pick<
    TelegramApiClient,
    'sendChatAction' | 'sendTextMessage' | 'sendVoiceOrAudio' | 'downloadTelegramFile'
  >;
  transcribeAudio?: (buffer: Buffer, mimeType: string) => Promise<string>;
  generateReply?: (
    options: GenerateJarvisReplyOptions,
  ) => Promise<{ text: string; toolsUsed: string[] }>;
  synthesizeSpeech?: (text: string, voice: TtsVoiceName) => Promise<Buffer>;
  convertWavToVoice?: (wavBuffer: Buffer) => Promise<TelegramVoicePayload>;
}

export interface ProcessUpdateResult {
  handled: boolean;
  action: string;
  replyPreview?: string;
}

export async function processAuthorizedTelegramMessage(
  input: ValidatedTelegramInput,
  config: AppConfig,
  deps: JarvisPipelineDependencies = {},
): Promise<ProcessUpdateResult> {
  const totalStartedAt = Date.now();
  const storage = deps.storage ?? getStorageRepository(config);
  const telegram = deps.telegram ?? new TelegramApiClient(config.telegramBotToken);
  const transcribeAudio = deps.transcribeAudio ?? transcribeAudioWithGemini;
  const generateReply = deps.generateReply ?? generateJarvisReply;
  const synthesizeSpeech = deps.synthesizeSpeech ?? synthesizeSpeechWithGemini;
  const convertWavToVoice = deps.convertWavToVoice ?? convertWavToTelegramVoice;
  const integrations = createJarvisIntegrations(storage);

  let forcedSpeak = false;

  // 1. Handle slash commands for text messages without pulling full history
  if (input.modality === 'text') {
    const command = parseTelegramCommand(input.text);
    if (command) {
      switch (command.type) {
        case 'start': {
          await timeStage('supabase_user_lookup', () =>
            storage.upsertUser(
              {
                telegramUserId: input.userId,
                username: input.username,
                firstName: input.firstName,
              },
              config.defaultTtsVoice,
            ),
          );
          const localTime = formatLocalDateTime(new Date(), config.timezone);
          const greeting = [
            `Good ${localTime.periodOfDay}, Sir. I am JARVIS, at your service.`,
            '',
            'Send a text message, voice note, document, or image whenever you need assistance.',
            '',
            'Commands:',
            '/voice auto - Voice replies for voice notes (default)',
            '/voice always - Always reply with audio',
            '/voice text - Text replies only',
            '/speak <prompt> - Request a spoken response',
            '/memory - View, search, show, or delete memories',
            '/reminders - View pending reminders',
            '/reset - Clear recent conversation history',
            '/status - Check system status',
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, greeting, input.messageId);
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_start',
          });
          return { handled: true, action: 'command_start' };
        }

        case 'help': {
          await timeStage('supabase_user_lookup', () =>
            storage.upsertUser(
              {
                telegramUserId: input.userId,
                username: input.username,
                firstName: input.firstName,
              },
              config.defaultTtsVoice,
            ),
          );
          const helpText = [
            'Available commands, Sir:',
            '/voice auto | always | text - Set voice reply mode',
            '/speak <message> - Reply with a spoken message',
            '/memory - List stored memories',
            '/memory search <query> - Search memories',
            '/memory show <key> - Inspect a memory by key',
            '/memory delete <key> - Delete a memory by key',
            '/reminders - View pending reminders',
            '/reset - Clear recent conversation history',
            '/status - Check system status',
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, helpText, input.messageId);
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_help',
          });
          return { handled: true, action: 'command_help' };
        }

        case 'status': {
          const [user, memories, reminders] = await Promise.all([
            timeStage('supabase_user_lookup', () =>
              storage.upsertUser(
                {
                  telegramUserId: input.userId,
                  username: input.username,
                  firstName: input.firstName,
                },
                config.defaultTtsVoice,
              ),
            ),
            timeStage('memory_retrieval', () => storage.listMemories(input.userId, 50)),
            timeStage('reminders_retrieval', () =>
              storage.listReminders(input.userId, 'pending'),
            ),
          ]);
          const effectiveVoice = resolveEffectiveVoice(
            user.preferredVoice,
            config.defaultTtsVoice,
          );
          const localTime = formatLocalDateTime(new Date(), config.timezone);
          const statusMsg = [
            'System status, Sir:',
            `- Local time (${localTime.timeZone}): ${localTime.formatted}`,
            `- Storage: ${storage.mode === 'supabase' ? 'Supabase PostgreSQL' : 'In-Memory Fallback'}`,
            `- Voice mode: ${user.voiceMode} (${effectiveVoice})`,
            `- Stored memories: ${memories.length}`,
            `- Pending reminders: ${reminders.length}`,
            `- Integrations: ${integrations
              .map((i) => `${i.name} (${i.status === 'active' ? 'available' : 'unavailable'})`)
              .join(', ')}`,
          ].join('\n');
          await telegram.sendTextMessage(input.chatId, statusMsg, input.messageId);
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_status',
          });
          return { handled: true, action: 'command_status' };
        }

        case 'reset': {
          const [, count] = await Promise.all([
            timeStage('supabase_user_lookup', () =>
              storage.upsertUser(
                {
                  telegramUserId: input.userId,
                  username: input.username,
                  firstName: input.firstName,
                },
                config.defaultTtsVoice,
              ),
            ),
            storage.clearConversationHistory(input.userId),
          ]);
          await telegram.sendTextMessage(
            input.chatId,
            `Cleared ${count} recent conversation messages, Sir. Your stored memories and reminders remain intact.`,
            input.messageId,
          );
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_reset',
          });
          return { handled: true, action: 'command_reset' };
        }

        case 'memory': {
          await timeStage('supabase_user_lookup', () =>
            storage.upsertUser(
              {
                telegramUserId: input.userId,
                username: input.username,
                firstName: input.firstName,
              },
              config.defaultTtsVoice,
            ),
          );

          if (command.action === 'search') {
            if (!command.query) {
              await telegram.sendTextMessage(
                input.chatId,
                'Usage, Sir: /memory search <keywords>',
                input.messageId,
              );
              return { handled: true, action: 'command_memory_search_empty' };
            }
            const matches = await timeStage('memory_retrieval', () =>
              storage.searchMemories(input.userId, command.query, { limit: 15 }),
            );
            await telegram.sendTextMessage(
              input.chatId,
              formatMemorySearchResults(command.query, matches),
              input.messageId,
            );
            logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
              action: 'command_memory_search',
            });
            return { handled: true, action: 'command_memory_search' };
          }

          if (command.action === 'show') {
            if (!command.memoryKey) {
              await telegram.sendTextMessage(
                input.chatId,
                'Usage, Sir: /memory show <memory_key>',
                input.messageId,
              );
              return { handled: true, action: 'command_memory_show_empty' };
            }
            const memory = await timeStage('memory_retrieval', () =>
              storage.getMemory(input.userId, command.memoryKey),
            );
            await telegram.sendTextMessage(
              input.chatId,
              memory
                ? formatMemoryDetail(memory)
                : `No memory found for key "${normalizeMemoryKey(command.memoryKey)}", Sir.`,
              input.messageId,
            );
            logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
              action: 'command_memory_show',
            });
            return { handled: true, action: 'command_memory_show' };
          }

          if (command.action === 'delete') {
            if (!command.memoryKey) {
              await telegram.sendTextMessage(
                input.chatId,
                'Usage, Sir: /memory delete <memory_key>',
                input.messageId,
              );
              return { handled: true, action: 'command_memory_delete_empty' };
            }
            const cleanKey = normalizeMemoryKey(command.memoryKey);
            const deleted = await timeStage('memory_retrieval', () =>
              storage.deleteMemory(input.userId, cleanKey),
            );
            await telegram.sendTextMessage(
              input.chatId,
              deleted
                ? `Deleted memory "${cleanKey}", Sir.`
                : `No memory found for key "${cleanKey}", Sir.`,
              input.messageId,
            );
            logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
              action: 'command_memory_delete',
            });
            return { handled: true, action: 'command_memory_delete' };
          }

          const memories = await timeStage('memory_retrieval', () =>
            storage.listMemories(input.userId, 25),
          );
          await telegram.sendTextMessage(
            input.chatId,
            formatMemoriesSummary(memories),
            input.messageId,
          );
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_memory',
          });
          return { handled: true, action: 'command_memory' };
        }

        case 'reminders': {
          const [, reminders] = await Promise.all([
            timeStage('supabase_user_lookup', () =>
              storage.upsertUser(
                {
                  telegramUserId: input.userId,
                  username: input.username,
                  firstName: input.firstName,
                },
                config.defaultTtsVoice,
              ),
            ),
            timeStage('reminders_retrieval', () =>
              storage.listReminders(input.userId, 'pending'),
            ),
          ]);
          await telegram.sendTextMessage(
            input.chatId,
            formatRemindersSummary(reminders),
            input.messageId,
          );
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_reminders',
          });
          return { handled: true, action: 'command_reminders' };
        }

        case 'voice': {
          if (command.mode === 'invalid') {
            await telegram.sendTextMessage(
              input.chatId,
              'Usage, Sir: /voice auto, /voice always, or /voice text',
              input.messageId,
            );
            return { handled: true, action: 'command_voice_invalid' };
          }
          await timeStage('supabase_user_lookup', () =>
            storage.upsertUser(
              {
                telegramUserId: input.userId,
                username: input.username,
                firstName: input.firstName,
              },
              config.defaultTtsVoice,
            ),
          );
          await storage.updateUserVoiceMode(input.userId, command.mode);
          await telegram.sendTextMessage(
            input.chatId,
            `Voice reply mode set to ${command.mode}, Sir.`,
            input.messageId,
          );
          logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
            action: 'command_voice_updated',
          });
          return { handled: true, action: 'command_voice_updated' };
        }

        case 'speak': {
          if (!command.prompt) {
            await telegram.sendTextMessage(
              input.chatId,
              'Please include a prompt after /speak, Sir. For example: /speak Brief me on today’s priorities.',
              input.messageId,
            );
            return { handled: true, action: 'command_speak_empty' };
          }
          forcedSpeak = true;
          input = { ...input, text: command.prompt };
          break;
        }
      }
    }
  }

  // Show typing indicator immediately without blocking pipeline startup
  const initialAction =
    forcedSpeak || input.modality === 'voice' || input.modality === 'audio'
      ? 'record_voice'
      : 'typing';
  void telegram.sendChatAction(input.chatId, initialAction);

  let currentStage: 'db_context' | 'media_prep' | 'generation' | 'delivery' = 'db_context';

  try {
    // 2. Run DB context loading in parallel with audio download/transcription or file prep
    const dbContextPromise = Promise.all([
      timeStage('supabase_user_lookup', () =>
        storage.upsertUser(
          {
            telegramUserId: input.userId,
            username: input.username,
            firstName: input.firstName,
          },
          config.defaultTtsVoice,
        ),
      ),
      timeStage('history_retrieval', () =>
        storage.getRecentMessages(input.userId, config.historyWindowSize),
      ),
      timeStage('memory_retrieval', () => storage.listMemories(input.userId, 50)),
      timeStage('reminders_retrieval', () => storage.listReminders(input.userId, 'pending')),
    ]);

    const mediaPrepPromise = (async (): Promise<{
      userPrompt: string;
      attachment?: MultimodalAttachment;
      earlyReturn?: ProcessUpdateResult;
    }> => {
      if ((input.modality === 'voice' || input.modality === 'audio') && input.fileId) {
        currentStage = 'media_prep';
        const { buffer, filePath } = await telegram.downloadTelegramFile(
          input.fileId,
          config.maxUploadBytes,
        );
        const mimeType = normalizeAudioMimeType(input.mimeType, input.fileName ?? filePath);
        const transcript = await transcribeAudio(buffer, mimeType);
        if (!transcript) {
          await telegram.sendTextMessage(
            input.chatId,
            'I could not make out any speech in that voice note, Sir. Please send it again or type your message.',
            input.messageId,
          );
          return {
            userPrompt: '',
            earlyReturn: { handled: true, action: 'empty_voice_transcript' },
          };
        }
        return {
          userPrompt: input.caption
            ? `${transcript}\n\n[Caption]: ${input.caption}`
            : transcript,
        };
      }

      if (input.modality === 'file' && input.fileId) {
        currentStage = 'media_prep';
        const { buffer, filePath } = await telegram.downloadTelegramFile(
          input.fileId,
          config.maxUploadBytes,
          'file_download',
        );
        const fileName = input.fileName || filePath.split('/').pop() || 'attachment';
        const mimeType = input.mimeType || 'application/octet-stream';

        if (mimeType.startsWith('image/')) {
          return {
            attachment: {
              kind: 'image',
              mimeType,
              base64: buffer.toString('base64'),
            },
            userPrompt: input.caption || 'Analyze this image and summarize what matters.',
          };
        }
        if (mimeType === 'application/pdf') {
          return {
            attachment: {
              kind: 'document',
              mimeType,
              base64: buffer.toString('base64'),
              fileName,
            },
            userPrompt:
              input.caption ||
              `Analyze the attached PDF (${fileName}) and summarize the key points.`,
          };
        }
        if (isTextDocument(fileName, mimeType)) {
          return {
            attachment: {
              kind: 'text_file',
              fileName,
              textContent: buffer.toString('utf8'),
            },
            userPrompt:
              input.caption ||
              `Analyze the attached file (${fileName}) and summarize the key details.`,
          };
        }

        await telegram.sendTextMessage(
          input.chatId,
          `Received "${fileName}" (${mimeType}), Sir. I can currently analyze images, PDFs, and text, code, CSV, or JSON files.`,
          input.messageId,
        );
        return {
          userPrompt: '',
          earlyReturn: { handled: true, action: 'unsupported_file_type' },
        };
      }

      return { userPrompt: input.text ?? '' };
    })();

    const [[user, history, memories, reminders], prepared] = await Promise.all([
      dbContextPromise,
      mediaPrepPromise,
    ]);

    if (prepared.earlyReturn) {
      logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
        modality: input.modality,
        action: prepared.earlyReturn.action,
      });
      return prepared.earlyReturn;
    }

    const userPrompt = prepared.userPrompt.trim();
    if (!userPrompt) {
      return { handled: false, action: 'empty_prompt' };
    }

    const shouldReplyWithVoice =
      forcedSpeak ||
      user.voiceMode === 'always' ||
      (user.voiceMode === 'auto' &&
        (input.modality === 'voice' || input.modality === 'audio'));
    const effectiveVoice = resolveEffectiveVoice(
      user.preferredVoice,
      config.defaultTtsVoice,
    );

    // 3. Select relevant memories (prompt + recent conversation context) and tools to minimize prompt bloat and latency
    const relevantMemories = selectRelevantMemories(userPrompt, memories, 8, {
      recentMessages: history,
    });
    const relevantIntegrationIds = selectRelevantIntegrationIds(
      userPrompt,
      Boolean(prepared.attachment),
    );
    const activeIntegrations = integrations.filter((item) =>
      relevantIntegrationIds.has(item.id),
    );

    const systemInstruction = buildJarvisSystemInstruction(
      user,
      relevantMemories,
      reminders,
      shouldReplyWithVoice,
      { timeZone: config.timezone },
    );
    const historyTranscript = formatConversationTranscript(
      history,
      config.historyWindowSize,
    );

    // 4. Generate reply with Gemini
    currentStage = 'generation';
    const reply = await generateReply({
      model: config.geminiChatModel,
      systemInstruction,
      historyTranscript,
      userPrompt,
      attachment: prepared.attachment,
      integrations: activeIntegrations,
      integrationContext: {
        telegramUserId: user.telegramUserId,
        chatId: input.chatId,
      },
    });

    // 5. Persist messages concurrently while delivering text immediately
    let persistError: unknown = null;
    const persistPromise = Promise.all([
      storage.addMessage({
        telegramUserId: user.telegramUserId,
        chatId: input.chatId,
        role: 'user',
        inputType: input.modality,
        content: userPrompt,
        metadata: {
          messageId: input.messageId,
          updateId: input.updateId,
          ...(input.fileName ? { fileName: input.fileName } : {}),
        },
      }),
      storage.addMessage({
        telegramUserId: user.telegramUserId,
        chatId: input.chatId,
        role: 'assistant',
        inputType: shouldReplyWithVoice ? 'voice' : 'text',
        content: reply.text,
        metadata: {
          toolsUsed: reply.toolsUsed,
        },
      }),
    ]).catch((err) => {
      persistError = err;
      log('error', 'jarvis_supabase_persist_failed', {
        updateId: input.updateId,
        userId: input.userId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // 6. Deliver text immediately so TTS never blocks text delivery, then follow up with voice if active
    currentStage = 'delivery';
    await telegram.sendTextMessage(input.chatId, reply.text, input.messageId);

    if (shouldReplyWithVoice) {
      const spokenText = prepareTextForSpeech(reply.text);
      try {
        void telegram.sendChatAction(input.chatId, 'upload_voice');
        const wavBuffer = await synthesizeSpeech(spokenText, effectiveVoice);
        const voicePayload = await convertWavToVoice(wavBuffer);
        await telegram.sendVoiceOrAudio({
          chatId: input.chatId,
          buffer: voicePayload.buffer,
          filename: voicePayload.filename,
          mimeType: voicePayload.mimeType,
          method: voicePayload.method,
          durationSeconds: voicePayload.durationSeconds,
          replyToMessageId: input.messageId,
        });
        await persistPromise;
        logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
          modality: input.modality,
          action: persistError ? 'voice_reply_sent_persist_warning' : 'voice_reply_sent',
          voice: effectiveVoice,
        });
        return {
          handled: true,
          action: 'voice_reply_sent',
          replyPreview: reply.text.slice(0, 120),
        };
      } catch (ttsError) {
        log('warn', 'tts_fallback_to_text', {
          error: ttsError instanceof Error ? ttsError.message : String(ttsError),
        });
        await persistPromise;
        logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
          modality: input.modality,
          action: 'text_fallback_reply_sent',
        });
        return {
          handled: true,
          action: 'text_fallback_reply_sent',
          replyPreview: reply.text.slice(0, 120),
        };
      }
    }

    await persistPromise;
    logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
      modality: input.modality,
      action: persistError ? 'text_reply_sent_persist_warning' : 'text_reply_sent',
    });
    return {
      handled: true,
      action: 'text_reply_sent',
      replyPreview: reply.text.slice(0, 120),
    };
  } catch (error) {
    let userNotice =
      'I ran into a temporary issue handling that request, Sir. Please try again shortly.';
    let action = 'error_notified';

    if (error instanceof TelegramFileDownloadError) {
      userNotice =
        'I could not download that file from Telegram, Sir. Please try sending it again.';
      action = 'telegram_download_error';
      log('error', 'jarvis_telegram_download_error', {
        updateId: input.updateId,
        userId: input.userId,
        modality: input.modality,
        error: error.message,
      });
    } else if (error instanceof GeminiQuotaOrAuthError) {
      userNotice = error.message;
      action = `gemini_${error.kind.toLowerCase()}`;
      log('warn', 'jarvis_gemini_error', {
        stage: currentStage,
        kind: error.kind,
        message: error.message,
      });
    } else if (error instanceof Error && error.message.startsWith('Supabase ')) {
      userNotice =
        'I am having trouble accessing stored memory right now, Sir. Please try again shortly.';
      action = 'supabase_error';
      log('error', 'jarvis_supabase_error', {
        updateId: input.updateId,
        userId: input.userId,
        error: error.message,
      });
    } else if (currentStage === 'delivery') {
      log('error', 'jarvis_telegram_delivery_failed', {
        updateId: input.updateId,
        userId: input.userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } else {
      log('error', 'jarvis_processing_error', {
        updateId: input.updateId,
        userId: input.userId,
        modality: input.modality,
        stage: currentStage,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      await telegram.sendTextMessage(input.chatId, userNotice, input.messageId);
    } catch (notifyError) {
      log('error', 'jarvis_error_notification_failed', {
        updateId: input.updateId,
        userId: input.userId,
        error: notifyError instanceof Error ? notifyError.message : String(notifyError),
      });
    }

    logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
      modality: input.modality,
      action,
    });
    return { handled: true, action };
  }
}
