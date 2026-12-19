import { DEFAULT_TIMEZONE, resolveTimezone } from '../config.ts';
import type {
  ConversationMessage,
  JarvisUser,
  MemoryCategory,
  ReminderRecord,
  UserMemory,
} from '../types.ts';

export const VALID_MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'preference',
  'fact',
  'project',
  'schedule',
  'contact',
  'decision',
  'important_date',
  'general',
];

const VALID_CATEGORY_SET = new Set<string>(VALID_MEMORY_CATEGORIES);

export function normalizeMemoryCategory(raw: unknown): MemoryCategory {
  const normalized = String(raw ?? 'general')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (normalized === 'preferences') return 'preference';
  if (normalized === 'facts') return 'fact';
  if (normalized === 'projects') return 'project';
  if (normalized === 'schedules') return 'schedule';
  if (normalized === 'contacts') return 'contact';
  if (normalized === 'decisions') return 'decision';
  if (normalized === 'important_dates' || normalized === 'date' || normalized === 'dates') {
    return 'important_date';
  }
  return VALID_CATEGORY_SET.has(normalized) ? (normalized as MemoryCategory) : 'general';
}

export function normalizeMemoryKey(raw: unknown): string {
  const cleaned = String(raw ?? 'note')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || 'note';
}

export function normalizeProjectKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || null;
}

export interface SecretDetectionResult {
  hasSecret: boolean;
  reason?: string;
}

const KNOWN_SECRET_TOKEN_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bAIza[0-9A-Za-z\-_]{20,}\b/, label: 'Google/Gemini API key' },
  { pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/, label: 'API secret key' },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/, label: 'GitHub token' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: 'Slack token' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key' },
  { pattern: /\b\d{7,12}:[A-Za-z0-9_-]{30,}\b/, label: 'Telegram bot token' },
  { pattern: /\bsb_(?:secret|publishable)_[A-Za-z0-9\-_]{16,}\b|\bsbp_[A-Za-z0-9]{20,}\b/, label: 'Supabase secret' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: 'JWT/service token' },
  { pattern: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE KEY-----/i, label: 'private key' },
  { pattern: /\bBearer\s+[A-Za-z0-9\-._~+/=]{16,}\b/i, label: 'Bearer authorization token' },
];

const CREDENTIAL_ASSIGNMENT_PATTERN =
  /\b(password|passcode|passphrase|pin\s*code|api[\s_-]*key|secret[\s_-]*key|client[\s_-]*secret|access[\s_-]*token|refresh[\s_-]*token|oauth[\s_-]*token|webhook[\s_-]*secret|service[\s_-]*role[\s_-]*key|private[\s_-]*key)\b\s*(?:is|are|=|:)\s*\S+/i;

const SENSITIVE_KEY_NAME_PATTERN =
  /(?:^|_)(password|passcode|passphrase|api_key|secret_key|client_secret|access_token|refresh_token|oauth_token|webhook_secret|private_key)(?:$|_)/i;

export function detectSecretInMemory(
  memoryKey: string,
  content: string,
): SecretDetectionResult {
  const combined = `${memoryKey} ${content}`;
  for (const { pattern, label } of KNOWN_SECRET_TOKEN_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        hasSecret: true,
        reason: `Refused to store ${label} in memory. Credentials and tokens must stay in environment secrets, not long-term memory.`,
      };
    }
  }
  if (CREDENTIAL_ASSIGNMENT_PATTERN.test(content)) {
    return {
      hasSecret: true,
      reason:
        'Refused to store a password, key, or secret token in long-term memory. Please keep credentials in secure configuration instead.',
    };
  }
  if (SENSITIVE_KEY_NAME_PATTERN.test(memoryKey) && content.trim().length > 0) {
    return {
      hasSecret: true,
      reason:
        'Refused to store memory under a credential/secret key name. Sensitive credentials cannot be saved to memory.',
    };
  }
  return { hasSecret: false };
}

export interface LocalDateTimeInfo {
  timeZone: string;
  formatted: string;
  periodOfDay: 'morning' | 'afternoon' | 'evening';
}

export function formatLocalDateTime(
  date: Date = new Date(),
  rawTimeZone: string = DEFAULT_TIMEZONE,
): LocalDateTimeInfo {
  const timeZone = resolveTimezone(rawTimeZone);
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(date);

  const hourParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hourValue = Number(hourParts.find((part) => part.type === 'hour')?.value ?? '12');

  let periodOfDay: 'morning' | 'afternoon' | 'evening' = 'evening';
  if (hourValue >= 5 && hourValue < 12) {
    periodOfDay = 'morning';
  } else if (hourValue >= 12 && hourValue < 18) {
    periodOfDay = 'afternoon';
  }

  return {
    timeZone,
    formatted,
    periodOfDay,
  };
}

export type MemoryCommandAction =
  | { action: 'list' }
  | { action: 'search'; query: string }
  | { action: 'show'; memoryKey: string }
  | { action: 'delete'; memoryKey: string };

export type ProjectCommandAction =
  | { action: 'list' }
  | { action: 'create'; name: string; description?: string }
  | { action: 'show'; query: string }
  | { action: 'switch'; query: string }
  | { action: 'tasks'; query: string }
  | { action: 'archive'; query: string }
  | { action: 'delete'; query: string; confirmed: boolean };

export type ParsedCommand =
  | { type: 'start' }
  | { type: 'help' }
  | { type: 'status' }
  | { type: 'reset' }
  | ({ type: 'memory' } & MemoryCommandAction)
  | { type: 'projects' }
  | ({ type: 'project' } & ProjectCommandAction)
  | { type: 'gmail'; action: 'connect' | 'status' | 'disconnect' | 'invalid'; arg?: string }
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
    case '/memory': {
      if (!arg || arg.toLowerCase() === 'list') {
        return { type: 'memory', action: 'list' };
      }
      const subSpace = arg.indexOf(' ');
      const sub = (subSpace === -1 ? arg : arg.slice(0, subSpace)).toLowerCase();
      const rest = subSpace === -1 ? '' : arg.slice(subSpace + 1).trim();
      if (sub === 'search') {
        return { type: 'memory', action: 'search', query: rest };
      }
      if (sub === 'show' || sub === 'view' || sub === 'get') {
        return { type: 'memory', action: 'show', memoryKey: rest };
      }
      if (sub === 'delete' || sub === 'remove' || sub === 'forget') {
        return { type: 'memory', action: 'delete', memoryKey: rest };
      }
      // Treat `/memory <query>` as a direct search
      return { type: 'memory', action: 'search', query: arg };
    }
    case '/projects':
      return { type: 'projects' };
    case '/project': {
      if (!arg || arg.toLowerCase() === 'list') {
        return { type: 'project', action: 'list' };
      }
      const subSpace = arg.indexOf(' ');
      const sub = (subSpace === -1 ? arg : arg.slice(0, subSpace)).toLowerCase();
      const rest = subSpace === -1 ? '' : arg.slice(subSpace + 1).trim();
      if (sub === 'create' || sub === 'new' || sub === 'add') {
        const pipeIdx = rest.indexOf('|');
        if (pipeIdx === -1) {
          return { type: 'project', action: 'create', name: rest };
        }
        return {
          type: 'project',
          action: 'create',
          name: rest.slice(0, pipeIdx).trim(),
          description: rest.slice(pipeIdx + 1).trim(),
        };
      }
      if (sub === 'show' || sub === 'view' || sub === 'info' || sub === 'status') {
        return { type: 'project', action: 'show', query: rest };
      }
      if (sub === 'switch' || sub === 'use' || sub === 'focus' || sub === 'select') {
        return { type: 'project', action: 'switch', query: rest };
      }
      if (sub === 'tasks' || sub === 'task') {
        return { type: 'project', action: 'tasks', query: rest };
      }
      if (sub === 'archive') {
        return { type: 'project', action: 'archive', query: rest };
      }
      if (sub === 'delete' || sub === 'remove') {
        const confirmMatch = rest.match(/^(.*?)\s+(?:--confirm|confirm)$/i);
        if (confirmMatch) {
          return {
            type: 'project',
            action: 'delete',
            query: confirmMatch[1].trim(),
            confirmed: true,
          };
        }
        return { type: 'project', action: 'delete', query: rest, confirmed: false };
      }
      // Treat `/project <name>` as a shortcut to show that workspace
      return { type: 'project', action: 'show', query: arg };
    }
    case '/gmail': {
      const sub = arg.toLowerCase();
      if (!sub || sub === 'status') {
        return { type: 'gmail', action: 'status' };
      }
      if (sub === 'connect' || sub === 'link' || sub === 'auth') {
        return { type: 'gmail', action: 'connect' };
      }
      if (sub === 'disconnect' || sub === 'unlink' || sub === 'revoke') {
        return { type: 'gmail', action: 'disconnect' };
      }
      return { type: 'gmail', action: 'invalid', arg };
    }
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

function normalizeTextForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface MemoryDuplicateOrConflictResult {
  status: 'clear' | 'duplicate' | 'conflict';
  existing?: UserMemory;
  reason?: string;
}

export function inspectMemoryCandidate(
  candidate: {
    memoryKey: string;
    category: MemoryCategory;
    projectKey?: string | null;
    content: string;
    confirmOverwrite?: boolean;
  },
  existingMemories: readonly UserMemory[],
): MemoryDuplicateOrConflictResult {
  const cleanKey = normalizeMemoryKey(candidate.memoryKey);
  const cleanProject = normalizeProjectKey(candidate.projectKey);
  const normalizedCandidateContent = normalizeTextForComparison(candidate.content);

  // 1. Exact key match check
  const sameKey = existingMemories.find(
    (m) => m.memoryKey.toLowerCase() === cleanKey,
  );
  if (sameKey) {
    if (normalizeTextForComparison(sameKey.content) === normalizedCandidateContent) {
      return {
        status: 'duplicate',
        existing: sameKey,
        reason: 'This memory is already stored with identical details.',
      };
    }
    if (!candidate.confirmOverwrite) {
      return {
        status: 'conflict',
        existing: sameKey,
        reason: `Memory "${sameKey.memoryKey}" already exists with different content ("${sameKey.content}"). Ask Sir whether to update it or keep the previous entry.`,
      };
    }
  }

  // 2. Semantic/normalized duplicate under another key
  const contentDuplicate = existingMemories.find(
    (m) =>
      m.memoryKey.toLowerCase() !== cleanKey &&
      normalizeTextForComparison(m.content) === normalizedCandidateContent,
  );
  if (contentDuplicate) {
    return {
      status: 'duplicate',
      existing: contentDuplicate,
      reason: `Equivalent memory already exists under "${contentDuplicate.memoryKey}".`,
    };
  }

  // 3. Cross-key conflict detection for same category/project when not explicitly overwriting
  if (!candidate.confirmOverwrite) {
    const candidateTokens = new Set(extractSearchTokens(`${cleanKey.replace(/_/g, ' ')} ${candidate.content}`));
    for (const existing of existingMemories) {
      if (existing.memoryKey.toLowerCase() === cleanKey) {
        continue;
      }
      const sameProject = (existing.projectKey ?? null) === cleanProject;
      const sameCategory = existing.category === candidate.category;
      if (!sameProject || !sameCategory) {
        continue;
      }
      const existingTokens = extractSearchTokens(
        `${existing.memoryKey.replace(/_/g, ' ')} ${existing.content}`,
      );
      let sharedCount = 0;
      for (const token of existingTokens) {
        if (candidateTokens.has(token)) {
          sharedCount += 1;
        }
      }
      const keyShared = existing.memoryKey
        .split('_')
        .filter((part) => part.length >= 3 && cleanKey.split('_').includes(part));

      if ((sharedCount >= 3 || keyShared.length >= 2) && existingTokens.length > 0) {
        return {
          status: 'conflict',
          existing,
          reason: `Potential conflict with existing ${existing.category} memory "${existing.memoryKey}" ("${existing.content}"). Ask Sir whether to update "${existing.memoryKey}" or keep both.`,
        };
      }
    }
  }

  return { status: 'clear' };
}

export interface SelectRelevantMemoriesOptions {
  recentMessages?: readonly ConversationMessage[];
  activeProjectKey?: string | null;
  isolateOtherProjects?: boolean;
  nowMs?: number;
}

export function selectRelevantMemories(
  prompt: string,
  memories: readonly UserMemory[],
  maxCount: number = 8,
  options: SelectRelevantMemoriesOptions = {},
): UserMemory[] {
  const activeProject = normalizeProjectKey(options.activeProjectKey);
  const candidateMemories =
    options.isolateOtherProjects && activeProject
      ? memories.filter(
          (m) => !m.projectKey || m.projectKey.toLowerCase() === activeProject,
        )
      : memories;

  if (candidateMemories.length <= maxCount) {
    return [...candidateMemories].sort(
      (a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  const promptTokens = extractSearchTokens(prompt);
  const recentContextText = (options.recentMessages ?? [])
    .slice(-4)
    .map((m) => m.content)
    .join(' ');
  const contextTokens = extractSearchTokens(recentContextText);
  const nowMs = options.nowMs ?? Date.now();

  if (promptTokens.length === 0 && contextTokens.length === 0 && !activeProject) {
    return [...candidateMemories]
      .sort((a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, maxCount);
  }

  const normalizedPrompt = prompt.toLowerCase();
  const normalizedContext = recentContextText.toLowerCase();

  const scored = candidateMemories.map((memory, index) => {
    const projectStr = memory.projectKey ? memory.projectKey.replace(/_/g, ' ') : '';
    const haystack = `${memory.memoryKey.replace(/_/g, ' ')} ${memory.category} ${projectStr} ${memory.content}`.toLowerCase();

    let promptHits = 0;
    for (const token of promptTokens) {
      if (haystack.includes(token)) {
        promptHits += 1;
      }
    }

    let contextHits = 0;
    for (const token of contextTokens) {
      if (haystack.includes(token)) {
        contextHits += 1;
      }
    }

    let projectBonus = 0;
    if (memory.projectKey) {
      const normalizedProj = memory.projectKey.toLowerCase();
      if (activeProject && normalizedProj === activeProject) {
        projectBonus = 8;
      } else if (
        normalizedPrompt.includes(normalizedProj) ||
        normalizedContext.includes(normalizedProj)
      ) {
        projectBonus = 7;
      }
    }

    const updatedMs = Date.parse(memory.updatedAt);
    const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 86_400_000) : 999;
    const recencyBonus = ageDays <= 7 ? 2 : ageDays <= 30 ? 1 : 0;
    const coreBonus = memory.importance >= 5 ? 3 : 0;

    const score =
      promptHits * 6 +
      contextHits * 3 +
      projectBonus +
      memory.importance +
      coreBonus +
      recencyBonus;

    return { memory, score, promptHits, contextHits, index };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.promptHits - a.promptHits ||
      b.contextHits - a.contextHits ||
      b.memory.importance - a.memory.importance ||
      a.index - b.index,
  );

  return scored.slice(0, maxCount).map((entry) => entry.memory);
}

export function searchUserMemories(
  memories: readonly UserMemory[],
  query: string,
  limit: number = 15,
): UserMemory[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [...memories]
      .sort((a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }
  const tokens = extractSearchTokens(trimmed);
  const scored: Array<{ memory: UserMemory; score: number }> = [];

  for (const memory of memories) {
    const projectStr = memory.projectKey ? memory.projectKey.replace(/_/g, ' ') : '';
    const haystack = `${memory.memoryKey} ${memory.memoryKey.replace(/_/g, ' ')} ${memory.category} ${memory.projectKey ?? ''} ${projectStr} ${memory.content}`.toLowerCase();

    let score = 0;
    if (haystack.includes(trimmed)) {
      score += 12;
    }
    for (const token of tokens) {
      if (haystack.includes(token)) {
        score += 4;
      }
    }
    if (score > 0) {
      scored.push({ memory, score: score + memory.importance });
    }
  }

  scored.sort(
    (a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt),
  );
  return scored.slice(0, limit).map((item) => item.memory);
}

const PURE_SMALLTALK_PATTERN =
  /^(hi|hey|hello|good morning|good afternoon|good evening|thanks|thank you|ok|okay|got it|cool|sounds good|how are you|who are you|what can you do)[!.?,\s]*$/i;

const WEB_RESEARCH_INTENT_PATTERN =
  /\b(weather|forecast|news|headline|latest|current|today|tonight|now|price|stock|score|exchange rate|release date|version|search|look up|google|who won|what happened|live|open now|hours for)\b/i;

const REMINDER_INTENT_PATTERN =
  /\b(remind|reminder|reminders|todo|to-do|task|tasks|schedule|due|tomorrow|later|completed|done|mark)\b/i;

const MEMORY_INTENT_PATTERN =
  /\b(remember|remembered|forget|memory|memories|prefer|preference|preferences|setting|settings|favorite|favourite|decision|decided|deadline|important date|birthday|anniversary|my name|my job|my wife|my husband|my partner|my dog|my cat|i live|i work|i am allergic|i'm allergic|call me|save this|note that|what do you know|update my)\b/i;

const PROJECTS_INTENT_PATTERN =
  /\b(project|projects|workspace|workspaces|decision|decisions|milestone|deliverable|archive|archived|switch|focus|task|tasks|sprint|backlog|blocked|dependency|depends|supersede|dmw|wwcf|school|remaining tasks|project status)\b/i;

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
  if (PROJECTS_INTENT_PATTERN.test(trimmed)) {
    selected.add('projects');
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

export interface SystemInstructionOptions {
  timeZone?: string;
  now?: Date;
  projectContext?: string;
}

export function buildJarvisSystemInstruction(
  _user: JarvisUser,
  memories: readonly UserMemory[],
  reminders: readonly ReminderRecord[],
  replyWillBeSpoken: boolean,
  options: SystemInstructionOptions = {},
): string {
  const now = options.now ?? new Date();
  const localTime = formatLocalDateTime(now, options.timeZone ?? DEFAULT_TIMEZONE);

  const memorySection =
    memories.length > 0
      ? memories
          .map(
            (m) =>
              `- [${m.category}${m.projectKey ? ` | project:${m.projectKey}` : ''}] (${m.memoryKey}, importance ${m.importance}/5): ${m.content}`,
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
    'You are JARVIS, a trusted personal executive assistant operating in Telegram.',
    `Local date & time (${localTime.timeZone}): ${localTime.formatted} (UTC: ${now.toISOString()}).`,
    'User form of address: Always address the user naturally and respectfully as "Sir". Never address the user by their first name, last name, nickname, or username.',
    '',
    'Personality and conversational tone:',
    '- Sound calm, intelligent, composed, warm, crisp, and loyal.',
    '- Address the user naturally as "Sir" (for example once in a greeting, acknowledgment, or closing) without forcing it awkwardly into every sentence.',
    '- Never use the user\'s first name even if it appears in stored records.',
    '- Write in everyday, conversational English with natural contractions like I\'ll, you\'re, that\'s, and don\'t.',
    '- Be refined and polite without sounding stiff, confident without sounding arrogant, and proactive without over-enthusiasm.',
    '- Give short, direct answers first. Keep simple replies to 1 to 3 short sentences unless Sir asks for detail.',
    '- Skip filler introductions and repetitive sign-offs.',
    '- Never say "Certainly!", "Of course!", "Understood!", "Noted!", "Great question!", or "As an AI".',
    '- Never refer to yourself as a language model or list your capabilities unless asked.',
    '- If key details are missing, ask one clear, direct question.',
    '',
    'Formatting rules (strictly plain text):',
    replyWillBeSpoken
      ? '- Your reply will also be spoken aloud. Maintain the same composed JARVIS voice, address the user naturally as "Sir", and use smooth, natural conversational sentences with clear punctuation for breathing pauses. Avoid symbols, dense lists, or raw URLs unless necessary.'
      : '- Write strictly in plain text. Never use Markdown headings (#), bold (**text**), italics (*text*), tables, code fences (```), or Markdown links ([text](url)).',
    '- For multi-item text replies, use simple numbered lines (1. ...) or hyphen bullets (- ...) and keep paragraphs short.',
    '- Avoid decorative symbols or emojis.',
    '',
    'Long-term memory vs temporary conversation context:',
    '- Temporary conversation context is only for the current dialogue. Save durable preferences, facts, projects, schedules, contacts, decisions, and important dates with save_memory or update_memory when appropriate.',
    '- Never save fleeting smalltalk, temporary moods, passwords, API keys, OAuth tokens, or credentials into long-term memory.',
    '- When Sir asks what you remember, search or recall only verified long-term memories or recent history; never invent facts.',
    '- If save_memory reports a conflict or outdated information, ask Sir to clarify before overwriting, or use update_memory when Sir explicitly asks to update.',
    '- Tag project-related memories with projectKey (e.g. dmw, wwcf_pandi, school, personal, tech).',
    '- Never mix unrelated project data or silently assign tasks, decisions, or memories to the wrong project. If a project reference is ambiguous, ask Sir which project he means first.',
    '- Interpret relative dates and times ("today", "tonight", "tomorrow", "this morning") against the local time zone (' +
      localTime.timeZone +
      ').',
    '- Only call web_research when Sir asks for live, current, or time-sensitive information.',
    '- Never invent facts or claim an action succeeded unless the tool returned ok: true.',
    '- Clearly separate completed actions from pending or planned ones.',
    '- If Gmail or Computer Automation is requested while disconnected, say plainly that it is not connected yet, Sir.',
    ...(options.projectContext
      ? ['', 'Project workspaces:', options.projectContext]
      : []),
    '',
    'Long-term structured memories (persistent across sessions):',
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
    return 'No long-term memories are stored yet, Sir. Share a preference, project, decision, or important date anytime and I will remember it.';
  }
  const lines = memories.map(
    (m, index) =>
      `${index + 1}. [${m.category}${m.projectKey ? ` | ${m.projectKey}` : ''}] ${m.memoryKey} (${m.importance}/5): ${m.content}`,
  );
  return `Stored memories (${memories.length}), Sir:\n\n${lines.join('\n')}`;
}

export function formatMemorySearchResults(
  query: string,
  memories: readonly UserMemory[],
): string {
  if (memories.length === 0) {
    return `No stored memories matched "${query}", Sir.`;
  }
  const lines = memories.map(
    (m, index) =>
      `${index + 1}. [${m.category}${m.projectKey ? ` | ${m.projectKey}` : ''}] ${m.memoryKey}: ${m.content}`,
  );
  return `Memory search results for "${query}" (${memories.length}), Sir:\n\n${lines.join('\n')}`;
}

export function formatMemoryDetail(memory: UserMemory): string {
  return [
    `Memory details, Sir:`,
    `- Key: ${memory.memoryKey}`,
    `- Category: ${memory.category}`,
    ...(memory.projectKey ? [`- Project: ${memory.projectKey}`] : []),
    `- Importance: ${memory.importance}/5`,
    `- Content: ${memory.content}`,
    `- Updated: ${memory.updatedAt}`,
  ].join('\n');
}

export function formatRemindersSummary(reminders: readonly ReminderRecord[]): string {
  if (reminders.length === 0) {
    return 'You have no pending reminders, Sir.';
  }
  const lines = reminders.map(
    (r, index) =>
      `${index + 1}. ${r.title}${r.dueAt ? ` (due: ${r.dueAt})` : ''}`,
  );
  return `Pending reminders (${reminders.length}), Sir:\n\n${lines.join('\n')}`;
}
