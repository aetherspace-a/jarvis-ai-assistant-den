import type { TtsVoiceName } from './types.ts';

const VALID_VOICES: ReadonlySet<string> = new Set([
  'Charon',
  'Fenrir',
  'Kore',
  'Puck',
  'Zephyr',
]);

export interface AppConfig {
  nodeEnv: string;
  port: number;
  appUrl: string;
  geminiApiKey: string;
  geminiChatModel: string;
  telegramBotToken: string;
  telegramWebhookSecret: string;
  allowedTelegramUserIds: number[];
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  defaultTtsVoice: TtsVoiceName;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  setupAdminToken: string;
  maxUploadBytes: number;
  historyWindowSize: number;
  timezone: string;
  googleOAuthClientId?: string;
  googleOAuthClientSecret?: string;
  googleOAuthRedirectUri?: string;
  googleGmailScopes?: string[];
  tokenEncryptionKey?: string;
}

export function parseAllowedUserIds(raw: string | undefined): number[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => Number(part))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveVoice(raw: string | undefined): TtsVoiceName {
  if (raw && VALID_VOICES.has(raw)) {
    return raw as TtsVoiceName;
  }
  return 'Kore';
}

export const DEFAULT_GEMINI_CHAT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_TIMEZONE = 'Asia/Manila';
export const DEFAULT_GOOGLE_GMAIL_SCOPES: readonly string[] = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
];

export function resolveGoogleGmailScopes(raw: string | undefined): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return [...DEFAULT_GOOGLE_GMAIL_SCOPES];
  }
  const parsed = trimmed
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parsed.length > 0 ? Array.from(new Set(parsed)) : [...DEFAULT_GOOGLE_GMAIL_SCOPES];
}

export function resolveGeminiChatModel(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  return trimmed || DEFAULT_GEMINI_CHAT_MODEL;
}

export function resolveTimezone(raw: string | undefined): string {
  const candidate = (raw ?? '').trim();
  if (!candidate) {
    return DEFAULT_TIMEZONE;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function getConfig(): AppConfig {
  return {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    port: parsePositiveInt(process.env.PORT, 3000),
    appUrl: (process.env.APP_URL ?? '').trim().replace(/\/+$/, ''),
    geminiApiKey: (process.env.GEMINI_API_KEY ?? '').trim(),
    geminiChatModel: resolveGeminiChatModel(process.env.GEMINI_CHAT_MODEL),
    telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN ?? '').trim(),
    telegramWebhookSecret: (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim(),
    allowedTelegramUserIds: parseAllowedUserIds(process.env.TELEGRAM_ALLOWED_USER_ID),
    supabaseUrl: (process.env.SUPABASE_URL ?? '').trim(),
    supabaseServiceRoleKey: (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim(),
    defaultTtsVoice: resolveVoice(process.env.JARVIS_TTS_VOICE),
    rateLimitMaxRequests: parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 20),
    rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    setupAdminToken: (process.env.SETUP_ADMIN_TOKEN ?? '').trim(),
    maxUploadBytes: 15 * 1024 * 1024, // 15 MB free-tier safe cap
    historyWindowSize: 12,
    timezone: resolveTimezone(process.env.JARVIS_TIMEZONE),
    googleOAuthClientId: (process.env.GOOGLE_OAUTH_CLIENT_ID ?? '').trim(),
    googleOAuthClientSecret: (process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim(),
    googleOAuthRedirectUri: (process.env.GOOGLE_OAUTH_REDIRECT_URI ?? '').trim(),
    googleGmailScopes: resolveGoogleGmailScopes(process.env.GOOGLE_GMAIL_SCOPES),
    tokenEncryptionKey: (process.env.TOKEN_ENCRYPTION_KEY ?? '').trim(),
  };
}
