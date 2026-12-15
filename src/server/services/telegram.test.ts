import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTelegramPlainText, splitTelegramText } from './telegram.ts';

test('formatTelegramPlainText strips Markdown syntax without mangling snake_case or lists', () => {
  const raw = [
    '## Briefing',
    '**Status**: All systems ready.',
    'Check `preferred_voice` and [Supabase Docs](https://supabase.com/docs).',
    '',
    '| Item | State |',
    '| --- | --- |',
    '| Memory | Active |',
    '',
    '1. First task',
    '- Second bullet',
    '',
    '```ts',
    'const ok = true;',
    '```',
  ].join('\n');

  const plain = formatTelegramPlainText(raw);
  assert.equal(plain.includes('##'), false);
  assert.equal(plain.includes('**'), false);
  assert.equal(plain.includes('`'), false);
  assert.equal(plain.includes(']('), false);
  assert.equal(plain.includes('| --- |'), false);
  assert.ok(plain.includes('Briefing'));
  assert.ok(plain.includes('Status: All systems ready.'));
  assert.ok(plain.includes('preferred_voice'));
  assert.ok(plain.includes('Supabase Docs (https://supabase.com/docs)'));
  assert.ok(plain.includes('Memory - Active'));
  assert.ok(plain.includes('1. First task'));
  assert.ok(plain.includes('- Second bullet'));
  assert.ok(plain.includes('const ok = true;'));
});

test('splitTelegramText splits safely at paragraph or sentence boundaries', () => {
  const sentenceA = 'First sentence is concise and clear. ';
  const sentenceB = 'Second sentence adds context without exceeding limits. ';
  const longText = `${sentenceA.repeat(4)}\n\n${sentenceB.repeat(4)}`;

  const chunks = splitTelegramText(longText, 180);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 180);
  }
});
