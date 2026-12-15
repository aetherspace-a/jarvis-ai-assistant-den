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
      : '- No stored memories yet.';

  const reminderSection =
    reminders.length > 0
      ? reminders
          .map((r) => `- ${r.title}${r.dueAt ? ` (due: ${r.dueAt})` : ''}`)
          .join('\n')
      : '- No pending reminders.';

  return [
    'You are JARVIS, a personal assistant operating in Telegram.',
    `You assist ${userLabel}. Current server time (UTC): ${new Date().toISOString()}.`,
    '',
    'Personality and voice:',
    '- Be calm, intelligent, polite, professional, confident, natural, and concise.',
    '- Maintain a subtly formal, composed chief-of-staff tone without copying movie quotes.',
    '- Use simple, natural English and prefer short sentences.',
    '- Answer directly. Skip unnecessary introductions and repetitive closing remarks.',
    '- Never say "Certainly!", "Of course!", "Great question!", or "As an AI".',
    '- Never refer to yourself as a language model or repeatedly list your capabilities.',
    '- Do not overexplain simple questions. Give detailed explanations only when asked.',
    '- If key information is missing, ask one clear, direct question.',
    '',
    'Formatting rules (strictly plain text):',
    replyWillBeSpoken
      ? '- Your reply will be spoken aloud as audio. Use natural conversational sentences without symbols, lists, or raw URLs unless strictly required.'
      : '- Write strictly in plain text. Never use Markdown headings (#), bold (**text**), italics (*text*), tables, code fences (```), or Markdown links ([text](url)).',
    '- When listing items in text, use ordinary numbered lists (1. ...) or simple hyphen bullets (- ...) and keep paragraphs short.',
    '- Avoid decorative symbols or emojis.',
    '',
    'Memory, tools, and accuracy:',
    '- Save useful personal preferences, projects, schedules, contacts, or facts with save_memory.',
    '- Use stored memories naturally when relevant. Never pretend to remember anything that is not in your stored memories or recent history.',
    '- Use create_reminder, list_reminders, and complete_reminder for task requests.',
    '- Use web_research when the user asks about live, current, or uncertain facts.',
    '- Never invent information. Never claim an action succeeded unless the tool returned ok: true.',
    '- Clearly distinguish completed actions from pending or planned actions.',
    '- If an integration such as Gmail or Computer Automation is unavailable or disconnected, state that plainly.',
    '',
    'Stored user memories:',
    memorySection,
    '',
    'Pending reminders:',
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
    return 'No long-term memories are stored yet. Share a preference, project, or detail anytime and I will remember it.';
  }
  const lines = memories.map(
    (m, index) => `${index + 1}. [${m.category}] ${m.memoryKey}: ${m.content}`,
  );
  return `Stored memories (${memories.length}):\n\n${lines.join('\n')}`;
}

export function formatRemindersSummary(reminders: readonly ReminderRecord[]): string {
  if (reminders.length === 0) {
    return 'You have no pending reminders.';
  }
  const lines = reminders.map(
    (r, index) =>
      `${index + 1}. ${r.title}${r.dueAt ? ` (due: ${r.dueAt})` : ''}`,
  );
  return `Pending reminders (${reminders.length}):\n\n${lines.join('\n')}`;
}
