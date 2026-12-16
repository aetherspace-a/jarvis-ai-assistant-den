import test from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryStorageForTests } from './database.ts';
import {
  buildJarvisSystemInstruction,
  detectSecretInMemory,
  formatLocalDateTime,
  formatMemoriesSummary,
  inspectMemoryCandidate,
  normalizeMemoryCategory,
  parseTelegramCommand,
  searchUserMemories,
  selectRelevantIntegrationIds,
  selectRelevantMemories,
} from './memory.ts';

test('parseTelegramCommand parses JARVIS slash commands including /memory subcommands', () => {
  assert.deepEqual(parseTelegramCommand('/start'), { type: 'start' });
  assert.deepEqual(parseTelegramCommand('/voice@MyJarvisBot always'), {
    type: 'voice',
    mode: 'always',
  });
  assert.deepEqual(parseTelegramCommand('/voice off'), {
    type: 'voice',
    mode: 'text',
  });
  assert.deepEqual(parseTelegramCommand('/speak Summarize my schedule'), {
    type: 'speak',
    prompt: 'Summarize my schedule',
  });
  assert.deepEqual(parseTelegramCommand('/memory'), { type: 'memory', action: 'list' });
  assert.deepEqual(parseTelegramCommand('/memory search DMW deadline'), {
    type: 'memory',
    action: 'search',
    query: 'DMW deadline',
  });
  assert.deepEqual(parseTelegramCommand('/memory show dmw_client'), {
    type: 'memory',
    action: 'show',
    memoryKey: 'dmw_client',
  });
  assert.deepEqual(parseTelegramCommand('/memory delete old_deadline'), {
    type: 'memory',
    action: 'delete',
    memoryKey: 'old_deadline',
  });
  assert.equal(parseTelegramCommand('normal chat message'), null);
});

test('in-memory storage persists user, messages, expanded memories, and reminders', async () => {
  const storage = createInMemoryStorageForTests();
  const user = await storage.upsertUser(
    { telegramUserId: 100, firstName: 'Deniel', username: 'deniel' },
    'Kore',
  );
  assert.equal(user.voiceMode, 'auto');
  assert.equal(user.preferredVoice, 'Kore');

  await storage.upsertMemory({
    telegramUserId: 100,
    category: 'preference',
    memoryKey: 'morning_briefing',
    content: 'Prefers concise voice briefings at 8 AM.',
    importance: 5,
  });
  await storage.upsertMemory({
    telegramUserId: 100,
    category: 'decision',
    memoryKey: 'dmw_quotation_currency',
    projectKey: 'dmw',
    content: 'Use PHP pricing for local DMW machinery quotations.',
    importance: 4,
  });
  await storage.upsertMemory({
    telegramUserId: 100,
    category: 'important_date',
    memoryKey: 'anniversary',
    content: 'Company founding anniversary on November 14.',
    importance: 4,
  });

  await storage.createReminder({
    telegramUserId: 100,
    chatId: 100,
    title: 'Review quarterly roadmap',
  });

  await storage.addMessage({
    telegramUserId: 100,
    chatId: 100,
    role: 'user',
    inputType: 'voice',
    content: 'Remind me to review the quarterly roadmap.',
  });

  const memories = await storage.listMemories(100);
  const reminders = await storage.listReminders(100, 'pending');
  const history = await storage.getRecentMessages(100, 10);

  assert.equal(memories.length, 3);
  assert.equal(reminders.length, 1);
  assert.equal(history.length, 1);
  assert.equal(normalizeMemoryCategory('important dates'), 'important_date');
  assert.equal(normalizeMemoryCategory('decisions'), 'decision');

  const dmwOnly = await storage.listMemories(100, { projectKey: 'dmw' });
  assert.equal(dmwOnly.length, 1);
  assert.equal(dmwOnly[0].memoryKey, 'dmw_quotation_currency');

  const instruction = buildJarvisSystemInstruction(user, memories, reminders, false);
  assert.ok(instruction.includes('Prefers concise voice briefings at 8 AM.'));
  assert.ok(instruction.includes('project:dmw'));
  assert.ok(instruction.includes('Review quarterly roadmap'));
  assert.ok(instruction.includes('Write strictly in plain text'));
  assert.ok(instruction.includes('Never say "Certainly!"'));
  assert.ok(instruction.includes('everyday, conversational English'));
  assert.ok(instruction.includes('Always address the user naturally and respectfully as "Sir"'));
  assert.ok(instruction.includes('Long-term memory vs temporary conversation context'));
  assert.ok(instruction.includes('Asia/Manila'));
  assert.equal(instruction.includes('Deniel'), false);
  assert.equal(instruction.includes('deniel'), false);

  const voiceInstruction = buildJarvisSystemInstruction(user, memories, reminders, true);
  assert.ok(voiceInstruction.includes('spoken aloud'));
  assert.ok(voiceInstruction.includes('address the user naturally as "Sir"'));
  assert.equal(voiceInstruction.includes('Deniel'), false);

  assert.ok(formatMemoriesSummary(memories).includes('morning_briefing'));
  assert.ok(formatMemoriesSummary([]).includes('Sir'));
});

test('formatLocalDateTime computes Asia/Manila period of day accurately', () => {
  const morning = formatLocalDateTime(new Date('2026-12-15T01:00:00.000Z'), 'Asia/Manila');
  assert.equal(morning.timeZone, 'Asia/Manila');
  assert.equal(morning.periodOfDay, 'morning');

  const afternoon = formatLocalDateTime(new Date('2026-12-15T06:00:00.000Z'), 'Asia/Manila');
  assert.equal(afternoon.periodOfDay, 'afternoon');

  const evening = formatLocalDateTime(new Date('2026-12-15T13:00:00.000Z'), 'Asia/Manila');
  assert.equal(evening.periodOfDay, 'evening');
});

test('detectSecretInMemory blocks API keys, tokens, and passwords while permitting safe notes', () => {
  assert.equal(
    detectSecretInMemory('gemini_key', 'AIzaSyD-1234567890abcdefghijklmnop').hasSecret,
    true,
  );
  assert.equal(
    detectSecretInMemory('telegram_bot', '123456789:AAH1234567890abcdefghijklmnopqrstuvwxyz').hasSecret,
    true,
  );
  assert.equal(
    detectSecretInMemory('gmail_login', 'My gmail password is SuperSecretPassword123').hasSecret,
    true,
  );
  assert.equal(
    detectSecretInMemory('api_key', 'some-value-here').hasSecret,
    true,
  );
  assert.equal(
    detectSecretInMemory('security_tool', 'Uses a password manager for work accounts').hasSecret,
    false,
  );
});

test('inspectMemoryCandidate prevents duplicates and flags conflicting memories', () => {
  const now = new Date().toISOString();
  const existing = [
    {
      id: 'm1',
      telegramUserId: 100,
      category: 'project' as const,
      memoryKey: 'dmw_delivery_deadline',
      projectKey: 'dmw',
      content: 'DMW conveyor delivery deadline is December 20, 2026.',
      importance: 4,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const exactDup = inspectMemoryCandidate(
    {
      memoryKey: 'dmw_delivery_deadline_copy',
      category: 'project',
      projectKey: 'dmw',
      content: 'DMW conveyor delivery deadline is December 20, 2026!',
    },
    existing,
  );
  assert.equal(exactDup.status, 'duplicate');

  const sameKeyConflict = inspectMemoryCandidate(
    {
      memoryKey: 'dmw_delivery_deadline',
      category: 'project',
      projectKey: 'dmw',
      content: 'DMW conveyor delivery deadline moved to January 5, 2027.',
    },
    existing,
  );
  assert.equal(sameKeyConflict.status, 'conflict');

  const confirmedOverwrite = inspectMemoryCandidate(
    {
      memoryKey: 'dmw_delivery_deadline',
      category: 'project',
      projectKey: 'dmw',
      content: 'DMW conveyor delivery deadline moved to January 5, 2027.',
      confirmOverwrite: true,
    },
    existing,
  );
  assert.equal(confirmedOverwrite.status, 'clear');

  const crossKeyConflict = inspectMemoryCandidate(
    {
      memoryKey: 'dmw_shipping_deadline',
      category: 'project',
      projectKey: 'dmw',
      content: 'DMW conveyor delivery deadline is now January 10, 2027.',
    },
    existing,
  );
  assert.equal(crossKeyConflict.status, 'conflict');
});

test('selectRelevantMemories uses conversation context, project tags, and searchUserMemories ranks matches', () => {
  const now = new Date().toISOString();
  const memories = Array.from({ length: 12 }, (_, idx) => ({
    id: `m-${idx}`,
    telegramUserId: 100,
    category: idx === 10 ? ('preference' as const) : idx === 11 ? ('project' as const) : ('general' as const),
    memoryKey:
      idx === 10
        ? 'coffee_preference'
        : idx === 11
          ? 'dmw_mixer_spec'
          : `unrelated_note_${idx}`,
    projectKey: idx === 11 ? 'dmw' : null,
    content:
      idx === 10
        ? 'Drinks black pour-over coffee every morning.'
        : idx === 11
          ? 'DMW stainless ribbon mixer uses 304 food-grade steel.'
          : `Random archive item number ${idx} about gardening.`,
    importance: idx === 0 ? 5 : 2,
    createdAt: now,
    updatedAt: now,
  }));

  const relevant = selectRelevantMemories('What coffee do I like in the morning?', memories, 4);
  assert.equal(relevant.length, 4);
  assert.equal(relevant[0].memoryKey, 'coffee_preference');

  const contextAware = selectRelevantMemories('What steel grade did we standardize on?', memories, 4, {
    recentMessages: [
      {
        id: 'h1',
        telegramUserId: 100,
        chatId: 100,
        role: 'user',
        inputType: 'text',
        content: 'Let us review the DMW food processing mixer design.',
        createdAt: now,
      },
    ],
  });
  assert.equal(contextAware[0].memoryKey, 'dmw_mixer_spec');

  const searched = searchUserMemories(memories, 'DMW', 5);
  assert.equal(searched.length, 1);
  assert.equal(searched[0].memoryKey, 'dmw_mixer_spec');
});

test('selectRelevantIntegrationIds skips heavy tools for simple chat and enables memory on natural prompts', () => {
  const smalltalk = selectRelevantIntegrationIds('Hey Jarvis, how are you?', false);
  assert.equal(smalltalk.size, 0);

  const generalQuestion = selectRelevantIntegrationIds(
    'Can you explain how photosynthesis works in simple terms?',
    false,
  );
  assert.equal(generalQuestion.size, 0);

  for (const prompt of [
    'Remember this for future conversations.',
    'What do you remember about DMW?',
    'Forget my previous project deadline.',
    'Update my preferred settings.',
  ]) {
    assert.ok(selectRelevantIntegrationIds(prompt, false).has('memory'), `Expected memory tool for: ${prompt}`);
  }

  const weather = selectRelevantIntegrationIds("What's the weather in Tokyo today?", false);
  assert.ok(weather.has('web_research'));

  const reminder = selectRelevantIntegrationIds('Remind me to call Alex at 5pm', false);
  assert.ok(reminder.has('reminders'));
  assert.equal(reminder.has('web_research'), false);
});
