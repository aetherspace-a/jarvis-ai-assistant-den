import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAuthorizedTelegramUser,
  sanitizeTelegramFilePath,
  SlidingWindowRateLimiter,
  UpdateDeduplicator,
  validateTelegramUpdate,
  verifyTelegramSecretToken,
} from './security.ts';

test('verifyTelegramSecretToken performs strict timing-safe comparison', () => {
  assert.equal(verifyTelegramSecretToken('my-secret-123', 'my-secret-123'), true);
  assert.equal(verifyTelegramSecretToken('wrong-secret', 'my-secret-123'), false);
  assert.equal(verifyTelegramSecretToken(undefined, 'my-secret-123'), false);
  assert.equal(verifyTelegramSecretToken('anything', ''), false);
});

test('isAuthorizedTelegramUser enforces explicit allowlist', () => {
  assert.equal(isAuthorizedTelegramUser(123456789, [123456789, 987654321]), true);
  assert.equal(isAuthorizedTelegramUser(111111111, [123456789]), false);
  assert.equal(isAuthorizedTelegramUser(123456789, []), false);
  assert.equal(isAuthorizedTelegramUser(-5, [123456789]), false);
});

test('sanitizeTelegramFilePath rejects traversal and external URLs', () => {
  assert.equal(sanitizeTelegramFilePath('voice/file_12.oga'), 'voice/file_12.oga');
  assert.throws(() => sanitizeTelegramFilePath('../secret.txt'));
  assert.throws(() => sanitizeTelegramFilePath('https://evil.example/a.ogg'));
  assert.throws(() => sanitizeTelegramFilePath('/etc/passwd'));
});

test('validateTelegramUpdate parses text and voice updates cleanly', () => {
  const textResult = validateTelegramUpdate({
    update_id: 1001,
    message: {
      message_id: 55,
      date: 1700000000,
      from: { id: 42, is_bot: false, first_name: 'Deniel' },
      chat: { id: 42, type: 'private' },
      text: 'Hello JARVIS',
    },
  });
  assert.equal(textResult.ok, true);
  if (textResult.ok) {
    assert.equal(textResult.input.modality, 'text');
    assert.equal(textResult.input.text, 'Hello JARVIS');
  }

  const voiceResult = validateTelegramUpdate({
    update_id: 1002,
    message: {
      message_id: 56,
      date: 1700000010,
      from: { id: 42, is_bot: false, first_name: 'Deniel' },
      chat: { id: 42, type: 'private' },
      voice: { file_id: 'AwACAgIAAxk', duration: 4, mime_type: 'audio/ogg' },
    },
  });
  assert.equal(voiceResult.ok, true);
  if (voiceResult.ok) {
    assert.equal(voiceResult.input.modality, 'voice');
    assert.equal(voiceResult.input.fileId, 'AwACAgIAAxk');
    assert.equal(voiceResult.input.mimeType, 'audio/ogg');
  }

  const badResult = validateTelegramUpdate({ nope: true });
  assert.equal(badResult.ok, false);
});

test('SlidingWindowRateLimiter blocks excess requests and resets after window', () => {
  const limiter = new SlidingWindowRateLimiter(2, 10_000);
  assert.equal(limiter.check('user1', 1_000).allowed, true);
  assert.equal(limiter.check('user1', 2_000).allowed, true);
  const blocked = limiter.check('user1', 3_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  assert.equal(limiter.check('user1', 12_500).allowed, true);
});

test('UpdateDeduplicator rejects duplicate update IDs within TTL', () => {
  const dedup = new UpdateDeduplicator(10, 5_000);
  assert.equal(dedup.markIfNew(900, 1_000), true);
  assert.equal(dedup.markIfNew(900, 2_000), false);
  assert.equal(dedup.markIfNew(900, 7_000), true);
});
