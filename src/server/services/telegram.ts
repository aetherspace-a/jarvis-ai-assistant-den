import { log, logStageTiming } from '../utils/logger.ts';
import { sanitizeTelegramFilePath } from '../utils/security.ts';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const TELEGRAM_HTTP_TIMEOUT_MS = 20_000;
const TELEGRAM_DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_TELEGRAM_MESSAGE_CHARS = 4_000;

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export function formatTelegramPlainText(text: string): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    // Remove fenced code block delimiters while keeping inner text
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_match, inner: string) => inner.trim())
    // Remove inline code backticks
    .replace(/`([^`\n]+)`/g, '$1')
    // Convert Markdown links [label](url) -> label (url)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
      label.trim() === url.trim() ? url : `${label.trim()} (${url})`,
    )
    // Strip Markdown headings (# Heading)
    .replace(/^#{1,6}\s+/gm, '')
    // Strip bold **text** and __text__
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|\s)__([^_\n]+)__(?=\s|$|[.,!?;:])/g, '$1$2')
    // Strip italic *text* and _text_ without corrupting snake_case identifiers
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,!?;:])/g, '$1$2')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:])/g, '$1$2')
    // Remove Markdown horizontal rules
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, '')
    // Remove Markdown table separator rows (e.g. | --- | --- |)
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, '')
    // Convert Markdown table pipe rows into clean plain lines
    .replace(/^\s*\|(.+)\|\s*$/gm, (_m, row: string) =>
      row
        .split('|')
        .map((cell) => cell.trim())
        .filter((cell) => cell.length > 0)
        .join(' - '),
    )
    // Collapse excess blank lines
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return normalized || 'Understood.';
}

export function splitTelegramText(text: string, maxChars: number): string[] {
  const normalized = text.trim();
  if (!normalized) {
    return ['Understood.'];
  }
  if (normalized.length <= maxChars) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  const minSplit = Math.floor(maxChars * 0.45);

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);

    // 1. Prefer paragraph break
    let splitAt = window.lastIndexOf('\n\n');
    // 2. Otherwise line break
    if (splitAt < minSplit) {
      splitAt = window.lastIndexOf('\n');
    }
    // 3. Otherwise sentence boundary
    if (splitAt < minSplit) {
      const sentenceMatch = Math.max(
        window.lastIndexOf('. '),
        window.lastIndexOf('! '),
        window.lastIndexOf('? '),
      );
      if (sentenceMatch >= minSplit) {
        splitAt = sentenceMatch + 1;
      }
    }
    // 4. Otherwise word boundary
    if (splitAt < minSplit) {
      splitAt = window.lastIndexOf(' ');
    }
    // 5. Hard fallback
    if (splitAt < minSplit) {
      splitAt = maxChars;
    }

    const chunk = remaining.slice(0, splitAt).trim();
    if (chunk) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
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
      signal: AbortSignal.timeout(TELEGRAM_HTTP_TIMEOUT_MS),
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
    const startedAt = Date.now();
    const plainText = formatTelegramPlainText(text);
    const chunks = splitTelegramText(plainText, MAX_TELEGRAM_MESSAGE_CHARS);
    for (let i = 0; i < chunks.length; i += 1) {
      await this.callJson('sendMessage', {
        chat_id: chatId,
        text: chunks[i],
        ...(i === 0 && replyToMessageId
          ? { reply_parameters: { message_id: replyToMessageId } }
          : {}),
      });
    }
    logStageTiming('telegram_delivery', Date.now() - startedAt, {
      channel: 'text',
      chunks: chunks.length,
    });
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
      form.append('caption', formatTelegramPlainText(params.caption).slice(0, 1_000));
    }
    if (params.replyToMessageId) {
      form.append(
        'reply_parameters',
        JSON.stringify({ message_id: params.replyToMessageId }),
      );
    }

    const startedAt = Date.now();
    const res = await fetch(`${this.baseUrl}/${params.method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(TELEGRAM_HTTP_TIMEOUT_MS),
    });
    const data = (await res.json()) as TelegramApiResponse<unknown>;
    if (!res.ok || !data.ok) {
      throw new Error(
        `Telegram ${params.method} failed (${data.error_code ?? res.status}): ${data.description ?? 'Unknown error'}`,
      );
    }
    logStageTiming('telegram_delivery', Date.now() - startedAt, {
      channel: params.method === 'sendVoice' ? 'voice' : 'audio',
      bytes: params.buffer.byteLength,
    });
  }

  async downloadTelegramFile(
    fileId: string,
    maxBytes: number,
    stage: 'audio_download' | 'file_download' = 'audio_download',
  ): Promise<{ buffer: Buffer; filePath: string }> {
    const startedAt = Date.now();
    try {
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
      const res = await fetch(downloadUrl, {
        signal: AbortSignal.timeout(TELEGRAM_DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Telegram file download failed with HTTP ${res.status}`);
      }

      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.byteLength === 0) {
        throw new Error('Downloaded Telegram file was empty.');
      }
      if (buffer.byteLength > maxBytes) {
        throw new Error('Downloaded file exceeds maximum allowed size.');
      }
      logStageTiming(stage, Date.now() - startedAt, {
        bytes: buffer.byteLength,
      });
      return { buffer, filePath: fileInfo.file_path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log('error', 'telegram_file_download_failed', {
        stage,
        durationMs: Date.now() - startedAt,
        error: message,
      });
      throw new TelegramFileDownloadError(message);
    }
  }
}

export class TelegramFileDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramFileDownloadError';
  }
}
