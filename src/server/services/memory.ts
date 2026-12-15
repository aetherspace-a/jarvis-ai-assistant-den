import type {
  ConversationMessage,
  JarvisUser,
  ReminderRecord,
  UserMemory,
} from '../types.ts';

export type ParsedCommand =
  | { type: 'start' }
  | { type: 'help' }
  | { type: 'status' }
  | { type: 'reset' }
  | { type: 'memory' }
  | { type: 'reminders' }
  | { type: 'voice'; mode: 'auto' | 'always' | 'text' | 'invalid'; arg?: string }
  | { type: 'speak'; prompt: string }
  | null;

export function parseTelegramCommand(text: string | undefined): ParsedCommand {
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const spaceIndex = trimmed.indexOf(' ');
  const rawCmd = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase();
  const cmd = rawCmd.split('@')[0];
  const arg = spaceIndex === -1 ? '' : trimmed.slice(spaceIndex + 1).trim();

  switch (cmd) {
    case '/start':
      return { type: 'start' };
    case '/help':
      return { type: 'help' };
    case '/status':
      return { type: 'status' };
    case '/reset':
      return { type: 'reset' };
    case '/memory':
      return { type: 'memory' };
    case '/reminders':
      return { type: 'reminders' };
    case '/voice': {
      const normalized = arg.toLowerCase();
      if (normalized === 'auto' || normalized === 'always' || normalized === 'text') {
        return { type: 'voice', mode: normalized };
      }
      if (normalized === 'on') {
        return { type: 'voice', mode: 'always' };
      }
      if (normalized === 'off') {
        return { type: 'voice', mode: 'text' };
      }
      return { type: 'voice', mode: 'invalid', arg };
    }
    case '/speak':
      return { type: 'speak', prompt: arg };
    default:
      return null;
  }
}

export function buildJarvisSystemInstruction(
  user: JarvisUser,
  memories: readonly UserMemory[],
  reminders: readonly ReminderRecord[],
  replyWillBeSpoken: boolean,
): string {
  const userLabel = user.firstName || user.username || `User ${user.telegramUserId}`;
  const memorySection =
    memories.length > 0
      ? memories
          .map(
            (m) =>
              `- [${m.category}] (${m.memoryKey}, importance ${m.importance}/5): ${m.content}`,
          )
          .join('\n')
      : '- No long-term memories recorded yet.';

  const reminderSection =
    reminders.length > 0
      ? reminders
          .map((r) => `- ${r.title}${r.dueAt ? ` (due: ${r.dueAt})` : ''}`)
          .join('\n')
      : '- No pending reminders.';

  return [
    'You are JARVIS, a poised, articulate, loyal, and highly capable personal AI assistant operating inside Telegram.',
    `You are assisting ${userLabel}. Current server time (UTC): ${new Date().toISOString()}.`,
    '',
    'Communication style:',
    '- Be concise, perceptive, and helpful—warmly composed like a trusted chief of staff.',
    replyWillBeSpoken
      ? '- Your response will be converted to spoken audio. Write in natural, clear conversational sentences without Markdown formatting, tables, or raw URLs unless strictly essential.'
      : '- Format replies cleanly for Telegram mobile readability using concise paragraphs or short bullet points.',
    '- When the user shares personal preferences, ongoing projects, contacts, schedules, or facts worth remembering across sessions, proactively call `save_memory`.',
    '- When the user asks to be reminded of something or asks about tasks, use `create_reminder`, `list_reminders`, or `complete_reminder`.',
    '- When the user asks about live/recent information, news, weather, prices, or facts you are unsure about, call `web_research`.',
    '- Never fabricate tool results, emails, or local system actions. If an external adapter (like Gmail or Computer Automation) is not yet connected with user credentials, state clearly what is needed.',
    '',
    'Known long-term user memories:',
    memorySection,
    '',
    'Active pending reminders:',
    reminderSection,
  ].join('\n');
}

export function formatConversationTranscript(
  history: readonly ConversationMessage[],
  maxMessages: number = 14,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  return history
    .slice(-Math.max(1, maxMessages))
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.inputType === 'voice' ? `[Voice message] ${m.content}` : m.content,
    }));
}

export function formatMemoriesSummary(memories: readonly UserMemory[]): string {
  if (memories.length === 0) {
    return 'I have no stored long-term memories for you yet. Share a preference, project, or fact anytime and I will remember it.';
  }
  const lines = memories.map(
    (m, index) => `${index + 1}. [${m.category}] ${m.memoryKey}: ${m.content}`,
  );
  return `Stored long-term memories (${memories.length}):\n\n${lines.join('\n')}`;
}

export function formatRemindersSummary(reminders: readonly ReminderRecord[]): string {
  if (reminders.length === 0) {
    return 'You have no pending reminders right now.';
  }
  const lines = reminders.map(
    (r, index) =>
      `${index + 1}. ${r.title}${r.dueAt ? ` (due: ${r.dueAt})` : ''}`,
  );
  return `Pending reminders (${reminders.length}):\n\n${lines.join('\n')}`;
}
