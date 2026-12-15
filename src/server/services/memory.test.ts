import test from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryStorageForTests } from './database.ts';
import {
  buildJarvisSystemInstruction,
  formatMemoriesSummary,
  parseTelegramCommand,
  selectRelevantIntegrationIds,
  selectRelevantMemories,
} from './memory.ts';

test('parseTelegramCommand parses JARVIS slash commands accurately', () => {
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
  assert.equal(parseTelegramCommand('normal chat message'), null);
});

test('in-memory storage persists user, messages, memories, and reminders', async () => {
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

  assert.equal(memories.length, 1);
  assert.equal(reminders.length, 1);
  assert.equal(history.length, 1);

  const instruction = buildJarvisSystemInstruction(user, memories, reminders, false);
  assert.ok(instruction.includes('Prefers concise voice briefings at 8 AM.'));
  assert.ok(instruction.includes('Review quarterly roadmap'));
  assert.ok(instruction.includes('Write strictly in plain text'));
  assert.ok(instruction.includes('Never say "Certainly!"'));
  assert.ok(instruction.includes('everyday, conversational English'));
  assert.ok(formatMemoriesSummary(memories).includes('morning_briefing'));
});

test('selectRelevantMemories prioritizes topic-matching memories over unrelated ones', () => {
  const now = new Date().toISOString();
  const memories = Array.from({ length: 12 }, (_, idx) => ({
    id: `m-${idx}`,
    telegramUserId: 100,
    category: 'general' as const,
    memoryKey: idx === 10 ? 'coffee_preference' : `unrelated_note_${idx}`,
    content:
      idx === 10
        ? 'Drinks black pour-over coffee every morning.'
        : `Random archive item number ${idx} about gardening.`,
    importance: idx === 0 ? 5 : 2,
    createdAt: now,
    updatedAt: now,
  }));

  const relevant = selectRelevantMemories('What coffee do I like in the morning?', memories, 4);
  assert.equal(relevant.length, 4);
  assert.equal(relevant[0].memoryKey, 'coffee_preference');
});

test('selectRelevantIntegrationIds skips heavy tools for simple chat and enables them on intent', () => {
  const smalltalk = selectRelevantIntegrationIds('Hey Jarvis, how are you?', false);
  assert.equal(smalltalk.size, 0);

  const generalQuestion = selectRelevantIntegrationIds(
    'Can you explain how photosynthesis works in simple terms?',
    false,
  );
  assert.equal(generalQuestion.size, 0);

  const weather = selectRelevantIntegrationIds("What's the weather in Tokyo today?", false);
  assert.ok(weather.has('web_research'));

  const reminder = selectRelevantIntegrationIds('Remind me to call Alex at 5pm', false);
  assert.ok(reminder.has('reminders'));
  assert.equal(reminder.has('web_research'), false);
});
