import crypto from 'node:crypto';
import type { TelegramUpdate, ValidatedTelegramInput } from '../types.ts';

const MAX_TEXT_LENGTH = 8_000;

export function verifyTelegramSecretToken(
  receivedHeader: string | undefined,
  expectedSecret: string,
): boolean {
  if (!expectedSecret) {
    return false;
  }
  if (!receivedHeader) {
    return false;
  }
  const receivedHash = crypto.createHash('sha256').update(receivedHeader, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(expectedSecret, 'utf8').digest();
  return crypto.timingSafeEqual(receivedHash, expectedHash);
}

export function isAuthorizedTelegramUser(
  userId: number,
  allowedUserIds: readonly number[],
): boolean {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return false;
  }
  if (allowedUserIds.length === 0) {
    return false;
  }
  return allowedUserIds.includes(userId);
}

export function sanitizeTelegramFilePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    /^https?:/i.test(trimmed)
  ) {
    throw new Error('Invalid Telegram file path.');
  }
  return trimmed
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function validateTelegramUpdate(
  payload: unknown,
): { ok: true; input: ValidatedTelegramInput } | { ok: false; reason: string; ignore?: boolean } {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'Invalid JSON update payload.' };
  }

  const update = payload as Partial<TelegramUpdate>;
  if (typeof update.update_id !== 'number' || !Number.isInteger(update.update_id)) {
    return { ok: false, reason: 'Missing or invalid update_id.' };
  }

  const message = update.message;
  if (!message) {
    // Non-message updates (edited_message, callback_query, my_chat_member) are safely acknowledged
    return { ok: false, reason: 'Update does not contain a new message.', ignore: true };
  }

  if (typeof message.message_id !== 'number' || !message.chat || typeof message.chat.id !== 'number') {
    return { ok: false, reason: 'Malformed message metadata.' };
  }

  if (!message.from || typeof message.from.id !== 'number' || message.from.is_bot) {
    return { ok: false, reason: 'Missing non-bot sender.' };
  }

  const base = {
    updateId: update.update_id,
    messageId: message.message_id,
    chatId: message.chat.id,
    chatType: String(message.chat.type || 'private'),
    userId: message.from.id,
    username: message.from.username,
    firstName: message.from.first_name,
  };

  if (message.voice?.file_id) {
    return {
      ok: true,
      input: {
        ...base,
        modality: 'voice',
        fileId: message.voice.file_id,
        mimeType: message.voice.mime_type || 'audio/ogg',
        fileSize: message.voice.file_size,
        durationSeconds: message.voice.duration,
        caption: message.caption?.slice(0, MAX_TEXT_LENGTH),
      },
    };
  }

  if (message.audio?.file_id) {
    return {
      ok: true,
      input: {
        ...base,
        modality: 'audio',
        fileId: message.audio.file_id,
        fileName: message.audio.file_name,
        mimeType: message.audio.mime_type || 'audio/mpeg',
        fileSize: message.audio.file_size,
        durationSeconds: message.audio.duration,
        caption: message.caption?.slice(0, MAX_TEXT_LENGTH),
      },
    };
  }

  if (message.document?.file_id) {
    return {
      ok: true,
      input: {
        ...base,
        modality: 'file',
        fileId: message.document.file_id,
        fileName: message.document.file_name || 'attachment',
        mimeType: message.document.mime_type || 'application/octet-stream',
        fileSize: message.document.file_size,
        caption: message.caption?.slice(0, MAX_TEXT_LENGTH),
      },
    };
  }

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    if (largest?.file_id) {
      return {
        ok: true,
        input: {
          ...base,
          modality: 'file',
          fileId: largest.file_id,
          fileName: 'photo.jpg',
          mimeType: 'image/jpeg',
          fileSize: largest.file_size,
          caption: message.caption?.slice(0, MAX_TEXT_LENGTH),
        },
      };
    }
  }

  if (typeof message.text === 'string' && message.text.trim().length > 0) {
    return {
      ok: true,
      input: {
        ...base,
        modality: 'text',
        text: message.text.trim().slice(0, MAX_TEXT_LENGTH),
      },
    };
  }

  return { ok: false, reason: 'Unsupported message type.', ignore: true };
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1_000, windowMs);
  }

  check(key: string, nowMs: number = Date.now()): RateLimitResult {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryMs = Math.max(1_000, oldest + this.windowMs - nowMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryMs / 1_000),
      };
    }

    active.push(nowMs);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSeconds: 0,
    };
  }
}

export class UpdateDeduplicator {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly seen = new Map<number, number>();

  constructor(maxEntries: number = 1_000, ttlMs: number = 10 * 60_000) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  markIfNew(updateId: number, nowMs: number = Date.now()): boolean {
    const existingTs = this.seen.get(updateId);
    if (existingTs !== undefined && nowMs - existingTs < this.ttlMs) {
      return false;
    }

    // Evict expired or oldest entries when bounded size is reached
    if (this.seen.size >= this.maxEntries) {
      for (const [id, ts] of this.seen) {
        if (nowMs - ts >= this.ttlMs) {
          this.seen.delete(id);
        }
      }
      if (this.seen.size >= this.maxEntries) {
        const oldestKey = this.seen.keys().next().value;
        if (oldestKey !== undefined) {
          this.seen.delete(oldestKey);
        }
      }
    }

    this.seen.set(updateId, nowMs);
    return true;
  }
}
