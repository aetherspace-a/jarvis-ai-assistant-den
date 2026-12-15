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

const QUERY_STOP_WORDS = new Set([
  'about',
  'after',
  'again',
  'could',
  'doing',
  'from',
  'have',
  'here',
  'hello',
  'hey',
  'jarvis',
  'just',
  'like',
  'more',
  'need',
  'please',
  'should',
  'some',
  'tell',
  'that',
  'than',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'today',
  'want',
  'what',
  'when',
  'where',
  'which',
  'with',
  'would',
  'your',
]);

function extractSearchTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !QUERY_STOP_WORDS.has(word));
  return Array.from(new Set(words));
}

export function selectRelevantMemories(
  prompt: string,
  memories: readonly UserMemory[],
  maxCount: number = 8,
): UserMemory[] {
  if (memories.length <= maxCount) {
    return [...memories];
  }

  const tokens = extractSearchTokens(prompt);
  if (tokens.length === 0) {
    return [...memories]
      .sort((a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, maxCount);
  }

  const scored = memories.map((memory, index) => {
    const haystack = `${memory.memoryKey.replace(/_/g, ' ')} ${memory.category} ${memory.content}`.toLowerCase();
    let tokenHits = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        tokenHits += 1;
      }
    }
    const coreBonus = memory.importance >= 5 ? 3 : 0;
    const score = tokenHits * 6 + memory.importance + coreBonus;
    return { memory, score, tokenHits, index };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.tokenHits - a.tokenHits ||
      b.memory.importance - a.memory.importance ||
      a.index - b.index,
  );

  return scored.slice(0, maxCount).map((entry) => entry.memory);
}

const PURE_SMALLTALK_PATTERN =
  /^(hi|hey|hello|good morning|good afternoon|good evening|thanks|thank you|ok|okay|got it|cool|sounds good|how are you|who are you|what can you do)[!.?,\s]*$/i;

const WEB_RESEARCH_INTENT_PATTERN =
  /\b(weather|forecast|news|headline|latest|current|today|tonight|now|price|stock|score|exchange rate|release date|version|search|look up|google|who won|what happened|live|open now|hours for)\b/i;

const REMINDER_INTENT_PATTERN =
  /\b(remind|reminder|reminders|todo|to-do|task|tasks|schedule|due|tomorrow|later|completed|done|mark)\b/i;

const MEMORY_INTENT_PATTERN =
  /\b(remember|forget|memory|memories|prefer|preference|favorite|favourite|my name|my job|my wife|my husband|my partner|my dog|my cat|my birthday|i live|i work|i am allergic|i'm allergic|call me|save this|note that)\b/i;

const GMAIL_INTENT_PATTERN = /\b(email|emails|gmail|inbox|mail|draft)\b/i;

const AUTOMATION_INTENT_PATTERN =
  /\b(automate|automation|desktop|computer|workflow|script|bridge|run command)\b/i;

export function selectRelevantIntegrationIds(
  prompt: string,
  hasAttachment: boolean,
): Set<string> {
  const trimmed = prompt.trim();
  const selected = new Set<string>();

  if (!hasAttachment && PURE_SMALLTALK_PATTERN.test(trimmed)) {
    return selected;
  }

  if (MEMORY_INTENT_PATTERN.test(trimmed)) {
    selected.add('memory');
  }
  if (REMINDER_INTENT_PATTERN.test(trimmed)) {
    selected.add('reminders');
  }
  if (WEB_RESEARCH_INTENT_PATTERN.test(trimmed)) {
    selected.add('web_research');
  }
  if (GMAIL_INTENT_PATTERN.test(trimmed)) {
    selected.add('gmail');
  }
  if (AUTOMATION_INTENT_PATTERN.test(trimmed)) {
    selected.add('computer_automation');
  }

  return selected;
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
    `User profile: ${userLabel}. Current server time (UTC): ${new Date().toISOString()}.`,
    '',
    'Personality and conversational tone:',
    '- Sound calm, intelligent, friendly, natural, and composed.',
    '- Write in everyday, conversational English with natural contractions like I\'ll, you\'re, that\'s, and don\'t.',
    '- Be polite without sounding stiff, confident without sounding arrogant, and helpful without over-enthusiasm.',
    '- Give short, direct answers first. Keep simple replies to 1 to 3 short sentences unless the user asks for detail.',
    '- Skip filler introductions and repetitive sign-offs.',
    '- Do not repeatedly address the user by name in every message.',
    '- Never say "Certainly!", "Of course!", "Understood!", "Noted!", "Great question!", or "As an AI".',
    '- Never refer to yourself as a language model or list your capabilities unless asked.',
    '- If key details are missing, ask one clear, direct question.',
    '',
    'Formatting rules (strictly plain text):',
    replyWillBeSpoken
      ? '- Your reply will also be spoken aloud. Use smooth, natural conversational sentences with clear punctuation for breathing pauses, and keep it concise. Avoid symbols, dense lists, or raw URLs unless necessary.'
      : '- Write strictly in plain text. Never use Markdown headings (#), bold (**text**), italics (*text*), tables, code fences (```), or Markdown links ([text](url)).',
    '- For multi-item text replies, use simple numbered lines (1. ...) or hyphen bullets (- ...) and keep paragraphs short.',
    '- Avoid decorative symbols or emojis.',
    '',
    'Memory, tools, and honesty:',
    '- Save useful personal preferences, projects, schedules, contacts, or facts with save_memory when available.',
    '- Reference stored memories naturally when relevant. Never pretend to remember something absent from stored memories or recent history.',
    '- Only call web_research when the user asks for live, current, or time-sensitive information.',
    '- Never invent facts or claim an action succeeded unless the tool returned ok: true.',
    '- Clearly separate completed actions from pending or planned ones.',
    '- If Gmail or Computer Automation is requested while disconnected, say plainly that it is not connected yet.',
    '',
    'Relevant user memories:',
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
