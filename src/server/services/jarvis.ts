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
import {
  getStorageRepository,
  isMissingGmailTablesError,
  isMissingProjectsTableError,
  type StorageRepository,
} from './database.ts';
import {
  disconnectGmailConnection,
  formatGmailStatusMessage,
  getGmailPublicStatus,
  GmailOAuthConfigError,
  startGmailOAuthFlow,
} from './gmailOAuth.ts';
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
import {
  formatProjectsList,
  formatProjectsPromptContext,
  formatProjectTasks,
  formatProjectWorkspace,
  recognizeProjectFromContext,
  resolveProjectByKeyOrName,
} from './projects.ts';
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
  gmailFetch?: typeof fetch;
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
            '/projects - Manage project workspaces',
            '/gmail - Connect, check, or disconnect Gmail',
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
            '/projects - List project workspaces',
            '/project create <name> | <description> - Create a project',
            '/project show <key|name> - View project workspace',
            '/project switch <key|name|none> - Set active workspace',
            '/project tasks [key|name] - List project tasks',
            '/project archive <key|name> - Archive a project',
            '/project delete <key|name> confirm - Permanently delete a project',
            '/gmail connect - Authorize your Gmail account via Google OAuth',
            '/gmail status - View Gmail connection status',
            '/gmail disconnect - Revoke Gmail access and remove stored credentials',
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
          const [user, memories, reminders, projects, gmailStatus] = await Promise.all([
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
            storage.listProjects(input.userId, false).catch((err) => {
              if (isMissingProjectsTableError(err)) {
                return [];
              }
              throw err;
            }),
            getGmailPublicStatus(input.userId, config, storage).catch(() => null),
          ]);
          const effectiveVoice = resolveEffectiveVoice(
            user.preferredVoice,
            config.defaultTtsVoice,
          );
          const localTime = formatLocalDateTime(new Date(), config.timezone);
          const activeProject = projects.find((p) => p.isActive);
          const gmailLine = gmailStatus
            ? gmailStatus.connected
              ? `connected (${gmailStatus.email})`
              : gmailStatus.status
            : 'unavailable';
          const statusMsg = [
            'System status, Sir:',
            `- Local time (${localTime.timeZone}): ${localTime.formatted}`,
            `- Storage: ${storage.mode === 'supabase' ? 'Supabase PostgreSQL' : 'In-Memory Fallback'}`,
            `- Voice mode: ${user.voiceMode} (${effectiveVoice})`,
            `- Stored memories: ${memories.length}`,
            `- Pending reminders: ${reminders.length}`,
            `- Active projects: ${projects.length}${activeProject ? ` (focused: ${activeProject.name})` : ''}`,
            `- Gmail OAuth: ${gmailLine}`,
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

        case 'projects':
        case 'project': {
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

          try {
            if (command.type === 'projects' || command.action === 'list') {
              const projects = await storage.listProjects(input.userId, true);
              await telegram.sendTextMessage(
                input.chatId,
                formatProjectsList(projects),
                input.messageId,
              );
              logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
                action: 'command_projects',
              });
              return { handled: true, action: 'command_projects' };
            }

            if (command.action === 'create') {
              if (!command.name) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project create <name> | <description>',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_create_empty' };
              }
              const created = await storage.createProject({
                telegramUserId: input.userId,
                name: command.name,
                description: command.description,
              });
              await telegram.sendTextMessage(
                input.chatId,
                `Created project "${created.name}" (${created.projectKey}), Sir.`,
                input.messageId,
              );
              logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
                action: 'command_project_create',
              });
              return { handled: true, action: 'command_project_create' };
            }

            if (command.action === 'switch') {
              if (!command.query) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project switch <key_or_name> (or "none" to clear)',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_switch_empty' };
              }
              if (/^(none|clear|off)$/i.test(command.query)) {
                await storage.switchActiveProject(input.userId, null);
                await telegram.sendTextMessage(
                  input.chatId,
                  'Cleared the active project workspace, Sir.',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_switch_clear' };
              }
              const all = await storage.listProjects(input.userId, true);
              const resolved = resolveProjectByKeyOrName(command.query, all);
              if (resolved.ambiguous) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Multiple projects match "${command.query}", Sir: ${resolved.candidates
                    .map((p) => `${p.name} (${p.projectKey})`)
                    .join(', ')}. Please specify the exact project key.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_ambiguous' };
              }
              if (!resolved.match) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `No project found matching "${command.query}", Sir.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_not_found' };
              }
              const active = await storage.switchActiveProject(
                input.userId,
                resolved.match.projectKey,
              );
              await telegram.sendTextMessage(
                input.chatId,
                active
                  ? `Active workspace switched to ${active.name} (${active.projectKey}), Sir.`
                  : `Could not switch to "${command.query}", Sir.`,
                input.messageId,
              );
              return { handled: true, action: 'command_project_switch' };
            }

            if (command.action === 'show') {
              const all = await storage.listProjects(input.userId, true);
              const query = command.query || all.find((p) => p.isActive)?.projectKey || '';
              if (!query) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project show <key_or_name> (or switch to an active project first).',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_show_empty' };
              }
              const resolved = resolveProjectByKeyOrName(query, all);
              if (resolved.ambiguous) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Multiple projects match "${query}", Sir: ${resolved.candidates
                    .map((p) => `${p.name} (${p.projectKey})`)
                    .join(', ')}. Please specify the exact project key.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_ambiguous' };
              }
              if (!resolved.match) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `No project found matching "${query}", Sir.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_not_found' };
              }
              const snapshot = await storage.getProjectWorkspace(
                input.userId,
                resolved.match.projectKey,
              );
              await telegram.sendTextMessage(
                input.chatId,
                snapshot
                  ? formatProjectWorkspace(snapshot)
                  : `Project "${query}" could not be loaded, Sir.`,
                input.messageId,
              );
              return { handled: true, action: 'command_project_show' };
            }

            if (command.action === 'tasks') {
              const all = await storage.listProjects(input.userId, true);
              const query = command.query || all.find((p) => p.isActive)?.projectKey || '';
              if (!query) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project tasks <key_or_name> (or switch to an active project first).',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_tasks_empty' };
              }
              const resolved = resolveProjectByKeyOrName(query, all);
              if (resolved.ambiguous) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Multiple projects match "${query}", Sir: ${resolved.candidates
                    .map((p) => `${p.name} (${p.projectKey})`)
                    .join(', ')}. Please specify the exact project key.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_ambiguous' };
              }
              if (!resolved.match) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `No project found matching "${query}", Sir.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_not_found' };
              }
              const tasks = await storage.listProjectTasks(
                input.userId,
                resolved.match.projectKey,
                'all',
              );
              await telegram.sendTextMessage(
                input.chatId,
                formatProjectTasks(resolved.match, tasks),
                input.messageId,
              );
              return { handled: true, action: 'command_project_tasks' };
            }

            if (command.action === 'archive') {
              if (!command.query) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project archive <key_or_name>',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_archive_empty' };
              }
              const all = await storage.listProjects(input.userId, true);
              const resolved = resolveProjectByKeyOrName(command.query, all);
              if (resolved.ambiguous) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Multiple projects match "${command.query}", Sir: ${resolved.candidates
                    .map((p) => `${p.name} (${p.projectKey})`)
                    .join(', ')}. Please specify the exact project key.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_ambiguous' };
              }
              if (!resolved.match) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `No project found matching "${command.query}", Sir.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_not_found' };
              }
              await storage.archiveProject(input.userId, resolved.match.projectKey);
              await telegram.sendTextMessage(
                input.chatId,
                `Archived project "${resolved.match.name}" (${resolved.match.projectKey}), Sir.`,
                input.messageId,
              );
              return { handled: true, action: 'command_project_archive' };
            }

            if (command.action === 'delete') {
              if (!command.query) {
                await telegram.sendTextMessage(
                  input.chatId,
                  'Usage, Sir: /project delete <key_or_name> confirm',
                  input.messageId,
                );
                return { handled: true, action: 'command_project_delete_empty' };
              }
              const all = await storage.listProjects(input.userId, true);
              const resolved = resolveProjectByKeyOrName(command.query, all);
              if (resolved.ambiguous) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Multiple projects match "${command.query}", Sir: ${resolved.candidates
                    .map((p) => `${p.name} (${p.projectKey})`)
                    .join(', ')}. Please specify the exact project key.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_ambiguous' };
              }
              if (!resolved.match) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `No project found matching "${command.query}", Sir.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_not_found' };
              }
              if (!command.confirmed) {
                await telegram.sendTextMessage(
                  input.chatId,
                  `Permanent deletion will remove "${resolved.match.name}" (${resolved.match.projectKey}) along with its tasks and decisions, Sir. To proceed, reply:\n/project delete ${resolved.match.projectKey} confirm\nOr archive it instead with /project archive ${resolved.match.projectKey}.`,
                  input.messageId,
                );
                return { handled: true, action: 'command_project_delete_needs_confirm' };
              }
              const deleted = await storage.deleteProject(
                input.userId,
                resolved.match.projectKey,
              );
              await telegram.sendTextMessage(
                input.chatId,
                deleted
                  ? `Permanently deleted project "${resolved.match.name}" (${resolved.match.projectKey}), Sir.`
                  : `Could not delete project "${resolved.match.projectKey}", Sir.`,
                input.messageId,
              );
              return { handled: true, action: 'command_project_delete' };
            }
          } catch (error) {
            const msg = isMissingProjectsTableError(error)
              ? 'Project workspace tables are not set up in Supabase yet, Sir. Please run the Module 3 SQL migration from supabase/schema.sql first.'
              : error instanceof Error
                ? error.message
                : 'Could not complete that project command, Sir.';
            await telegram.sendTextMessage(input.chatId, msg, input.messageId);
            return { handled: true, action: 'command_project_error' };
          }
          break;
        }

        case 'gmail': {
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

          try {
            if (command.action === 'invalid') {
              await telegram.sendTextMessage(
                input.chatId,
                'Usage, Sir: /gmail connect, /gmail status, or /gmail disconnect',
                input.messageId,
              );
              return { handled: true, action: 'command_gmail_invalid' };
            }

            if (command.action === 'connect') {
              const started = await startGmailOAuthFlow({
                telegramUserId: input.userId,
                chatId: input.chatId,
                config,
                storage,
              });
              const message = [
                'To connect your Gmail account, open this official Google authorization link, Sir:',
                '',
                started.authorizationUrl,
                '',
                'This one-time link expires in 10 minutes. Your tokens are encrypted and stored strictly on the server.',
                'Note: Email reading, searching, sending, and deleting are not enabled yet in Module 4.',
              ].join('\n');
              await telegram.sendTextMessage(input.chatId, message, input.messageId);
              logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
                action: 'command_gmail_connect',
              });
              return { handled: true, action: 'command_gmail_connect' };
            }

            if (command.action === 'disconnect') {
              const result = await disconnectGmailConnection({
                telegramUserId: input.userId,
                config,
                storage,
                fetchImpl: deps.gmailFetch,
              });
              const reply = result.hadConnection
                ? `Disconnected Gmail account${result.email ? ` (${result.email})` : ''}, Sir. Stored credentials were removed${result.revokedUpstream ? ' and access was revoked with Google' : ' (upstream revocation could not be confirmed; you can also remove access in your Google Account security settings)'}.`
                : 'No Gmail account is currently connected, Sir.';
              await telegram.sendTextMessage(input.chatId, reply, input.messageId);
              logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
                action: 'command_gmail_disconnect',
              });
              return { handled: true, action: 'command_gmail_disconnect' };
            }

            const status = await getGmailPublicStatus(input.userId, config, storage);
            await telegram.sendTextMessage(
              input.chatId,
              formatGmailStatusMessage(status),
              input.messageId,
            );
            logStageTiming('total_processing_time', Date.now() - totalStartedAt, {
              action: 'command_gmail_status',
            });
            return { handled: true, action: 'command_gmail_status' };
          } catch (error) {
            let msg: string;
            if (isMissingGmailTablesError(error)) {
              msg =
                'Gmail OAuth tables are not set up in Supabase yet, Sir. Please run the Module 4 SQL migration from supabase/schema.sql first.';
            } else if (error instanceof GmailOAuthConfigError) {
              msg = `${error.message.replace(/\.$/, '')}, Sir.`;
            } else {
              msg =
                'I could not complete that Gmail connection command, Sir. Please check server configuration and try again.';
            }
            await telegram.sendTextMessage(input.chatId, msg, input.messageId);
            return { handled: true, action: 'command_gmail_error' };
          }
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
      storage.listProjects(input.userId, true).catch((err) => {
        if (isMissingProjectsTableError(err)) {
          log('warn', 'supabase_projects_tables_missing_fallback');
          return [];
        }
        throw err;
      }),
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

    const [[user, history, memories, reminders, projects], prepared] = await Promise.all([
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

    // 3. Recognize project context, isolate project memories, and select relevant tools
    const projectRecognition = recognizeProjectFromContext(userPrompt, projects, history);
    const focusedProject =
      projectRecognition.kind === 'matched' ? projectRecognition.project : undefined;

    const [focusedTasks, focusedDecisions] = focusedProject
      ? await Promise.all([
          storage.listProjectTasks(input.userId, focusedProject.projectKey, 'open').catch(() => []),
          storage
            .listProjectDecisions(input.userId, focusedProject.projectKey, 'active')
            .catch(() => []),
        ])
      : [[], []];

    const relevantMemories = selectRelevantMemories(userPrompt, memories, 8, {
      recentMessages: history,
      activeProjectKey: focusedProject?.projectKey ?? null,
      isolateOtherProjects: Boolean(focusedProject),
    });
    const relevantIntegrationIds = selectRelevantIntegrationIds(
      userPrompt,
      Boolean(prepared.attachment),
    );
    if (
      projectRecognition.kind === 'ambiguous' ||
      projectRecognition.source === 'prompt' ||
      (focusedProject &&
        /\b(task|tasks|decision|status|update|add|create|remember|note|done|complete|finished|remaining|next)\b/i.test(
          userPrompt,
        ))
    ) {
      relevantIntegrationIds.add('projects');
    }
    const activeIntegrations = integrations.filter((item) =>
      relevantIntegrationIds.has(item.id),
    );

    const projectContext =
      projects.length > 0
        ? formatProjectsPromptContext(
            projects,
            projectRecognition,
            focusedTasks,
            focusedDecisions,
          )
        : undefined;

    const systemInstruction = buildJarvisSystemInstruction(
      user,
      relevantMemories,
      reminders,
      shouldReplyWithVoice,
      { timeZone: config.timezone, projectContext },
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
