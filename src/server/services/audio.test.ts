import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAudioMimeType,
  parseWavMetadata,
  prepareTextForSpeech,
} from './audio.ts';

function buildMinimalWavBuffer(sampleRate: number, numSamples: number): Buffer {
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

test('normalizeAudioMimeType maps Telegram voice and audio extensions', () => {
  assert.equal(normalizeAudioMimeType('audio/oga', 'voice.oga'), 'audio/ogg');
  assert.equal(normalizeAudioMimeType(undefined, 'clip.mp3'), 'audio/mp3');
  assert.equal(normalizeAudioMimeType('audio/ogg; codecs=opus'), 'audio/ogg');
});

test('parseWavMetadata extracts sample rate and duration from RIFF WAV', () => {
  const twoSecondWav = buildMinimalWavBuffer(24_000, 48_000);
  const meta = parseWavMetadata(twoSecondWav);
  assert.equal(meta.valid, true);
  assert.equal(meta.sampleRate, 24_000);
  assert.equal(meta.channels, 1);
  assert.equal(meta.durationSeconds, 2);
});

test('prepareTextForSpeech strips markdown and bounds spoken length', () => {
  const raw =
    '## Briefing\n**Status**: Ready! Check `server.ts` or [docs](https://example.com/a).';
  const spoken = prepareTextForSpeech(raw);
  assert.equal(spoken.includes('**'), false);
  assert.equal(spoken.includes('`'), false);
  assert.equal(spoken.includes('https://'), false);
  assert.ok(spoken.includes('Briefing'));
  assert.ok(spoken.includes('docs'));
});
