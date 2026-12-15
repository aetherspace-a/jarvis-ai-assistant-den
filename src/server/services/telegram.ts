import { log } from '../utils/logger.ts';
import { sanitizeTelegramFilePath } from '../utils/security.ts';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const MAX_TELEGRAM_MESSAGE_CHARS = 4_000;

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export class TelegramApiClient {
  private readonly botToken: string;

  constructor(botToken: string) {
    this.botToken = botToken;
  }

  private get baseUrl(): string {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
    }
    return `${TELEGRAM_API_BASE}/bot${this.botToken}`;
  }

  private async callJson<T>(
    method: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = (await res.json()) as TelegramApiResponse<T>;
    if (!res.ok || !data.ok || data.result === undefined) {
      throw new Error(
        `Telegram ${method} failed (${data.error_code ?? res.status}): ${data.description ?? 'Unknown error'}`,
      );
    }
    return data.result;
  }

  async getMe(): Promise<{ id: number; username?: string; first_name?: string }> {
    return this.callJson('getMe');
  }

  async getWebhookInfo(): Promise<{
    url: string;
    has_custom_certificate: boolean;
    pending_update_count: number;
    last_error_message?: string;
  }> {
    return this.callJson('getWebhookInfo');
  }

  async setWebhook(params: {
    url: string;
    secretToken?: string;
    allowedUpdates?: string[];
  }): Promise<boolean> {
    return this.callJson<boolean>('setWebhook', {
      url: params.url,
      ...(params.secretToken ? { secret_token: params.secretToken } : {}),
      allowed_updates: params.allowedUpdates ?? ['message'],
      drop_pending_updates: false,
    });
  }

  async sendChatAction(
    chatId: number,
    action: 'typing' | 'record_voice' | 'upload_voice',
  ): Promise<void> {
    try {
      await this.callJson('sendChatAction', { chat_id: chatId, action });
    } catch (err) {
      log('warn', 'telegram_chat_action_failed', {
        chatId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async sendTextMessage(
    chatId: number,
    text: string,
    replyToMessageId?: number,
  ): Promise<void> {
    const chunks = splitTelegramText(text, MAX_TELEGRAM_MESSAGE_CHARS);
    for (let i = 0; i < chunks.length; i += 1) {
      await this.callJson('sendMessage', {
        chat_id: chatId,
        text: chunks[i],
        ...(i === 0 && replyToMessageId
          ? { reply_parameters: { message_id: replyToMessageId } }
          : {}),
      });
    }
  }

  async sendVoiceOrAudio(params: {
    chatId: number;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    method: 'sendVoice' | 'sendAudio';
    durationSeconds?: number;
    caption?: string;
    replyToMessageId?: number;
  }): Promise<void> {
    const form = new FormData();
    form.append('chat_id', String(params.chatId));

    const uint8 = new Uint8Array(params.buffer);
    const blob = new Blob([uint8], { type: params.mimeType });
    const fieldName = params.method === 'sendVoice' ? 'voice' : 'audio';
    form.append(fieldName, blob, params.filename);

    if (params.durationSeconds && params.durationSeconds > 0) {
      form.append('duration', String(params.durationSeconds));
    }
    if (params.method === 'sendAudio') {
      form.append('title', 'JARVIS Voice Response');
      form.append('performer', 'JARVIS');
    }
    if (params.caption) {
      form.append('caption', params.caption.slice(0, 1_000));
    }
    if (params.replyToMessageId) {
      form.append(
        'reply_parameters',
        JSON.stringify({ message_id: params.replyToMessageId }),
      );
    }

    const res = await fetch(`${this.baseUrl}/${params.method}`, {
      method: 'POST',
      body: form,
    });
    const data = (await res.json()) as TelegramApiResponse<unknown>;
    if (!res.ok || !data.ok) {
      throw new Error(
        `Telegram ${params.method} failed (${data.error_code ?? res.status}): ${data.description ?? 'Unknown error'}`,
      );
    }
  }

  async downloadTelegramFile(
    fileId: string,
    maxBytes: number,
  ): Promise<{ buffer: Buffer; filePath: string }> {
    const fileInfo = await this.callJson<{
      file_id: string;
      file_size?: number;
      file_path?: string;
    }>('getFile', { file_id: fileId });

    if (fileInfo.file_size && fileInfo.file_size > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      );
    }
    if (!fileInfo.file_path) {
      throw new Error('Telegram did not return a downloadable file_path.');
    }

    const safePath = sanitizeTelegramFilePath(fileInfo.file_path);
    const downloadUrl = `${TELEGRAM_API_BASE}/file/bot${this.botToken}/${safePath}`;
    const res = await fetch(downloadUrl);
    if (!res.ok) {
      throw new Error(`Telegram file download failed with HTTP ${res.status}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.byteLength > maxBytes) {
      throw new Error('Downloaded file exceeds maximum allowed size.');
    }
    return { buffer, filePath: fileInfo.file_path };
  }
}

export function splitTelegramText(text: string, maxChars: number): string[] {
  const normalized = text.trim();
  if (!normalized) {
    return ['(Empty response)'];
  }
  if (normalized.length <= maxChars) {
    return [normalized];
  }
  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n', maxChars);
    if (splitAt < maxChars * 0.5) {
      splitAt = remaining.lastIndexOf(' ', maxChars);
    }
    if (splitAt < maxChars * 0.5) {
      splitAt = maxChars;
    }
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}
