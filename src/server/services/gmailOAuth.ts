import { DEFAULT_GOOGLE_GMAIL_SCOPES, type AppConfig } from '../config.ts';
import type {
  GmailConnectionRecord,
  GmailPublicStatus,
} from '../types.ts';
import { log } from '../utils/logger.ts';
import { isAuthorizedTelegramUser } from '../utils/security.ts';
import {
  decryptSecretToken,
  encryptSecretToken,
  generateOAuthStateToken,
  generatePkcePair,
  hashOAuthState,
  parseEncryptionKey,
  sanitizeOAuthErrorMessage,
} from '../utils/tokenCrypto.ts';
import type { StorageRepository } from './database.ts';

export const GMAIL_CALLBACK_PATH = '/api/integrations/gmail/callback';
export const GOOGLE_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

const OAUTH_STATE_TTL_MS = 10 * 60_000;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const MAX_CACHED_ACCESS_TOKENS = 500;
const HTTP_TIMEOUT_MS = 12_000;

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const globalAccessCache = globalThis as typeof globalThis & {
  __jarvisGmailAccessTokens?: Map<number, CachedAccessToken>;
};

function getAccessTokenCache(): Map<number, CachedAccessToken> {
  globalAccessCache.__jarvisGmailAccessTokens ??= new Map<number, CachedAccessToken>();
  return globalAccessCache.__jarvisGmailAccessTokens;
}

function setCachedAccessToken(userId: number, accessToken: string, expiresInSeconds: number): void {
  const cache = getAccessTokenCache();
  const now = Date.now();
  for (const [uid, entry] of cache) {
    if (entry.expiresAtMs <= now) {
      cache.delete(uid);
    }
  }
  while (cache.size >= MAX_CACHED_ACCESS_TOKENS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  const safeTtlMs = Math.max(60, Number.isFinite(expiresInSeconds) ? expiresInSeconds : 3600) * 1000;
  cache.set(userId, {
    accessToken,
    expiresAtMs: now + safeTtlMs,
  });
}

export function clearCachedGmailAccessToken(userId: number): void {
  getAccessTokenCache().delete(userId);
}

export class GmailOAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailOAuthConfigError';
  }
}

export class GmailOAuthStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailOAuthStateError';
  }
}

export class GmailSessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailSessionExpiredError';
  }
}

export class GmailOAuthExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailOAuthExchangeError';
  }
}

export interface GmailOAuthResolvedConfig {
  configured: boolean;
  missing: string[];
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
  encryptionKey: string;
}

function validateRedirectUri(rawUri: string, nodeEnv: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) {
    return '';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GmailOAuthConfigError('GOOGLE_OAUTH_REDIRECT_URI must be a valid URL.');
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(isLocal && nodeEnv !== 'production')) {
    throw new GmailOAuthConfigError('Gmail OAuth redirect URI must use HTTPS in production.');
  }
  return parsed.toString();
}

export function getGmailOAuthConfig(config: AppConfig): GmailOAuthResolvedConfig {
  const clientId = (config.googleOAuthClientId ?? '').trim();
  const clientSecret = (config.googleOAuthClientSecret ?? '').trim();
  const encryptionKey = (config.tokenEncryptionKey ?? '').trim();
  const scopes =
    config.googleGmailScopes && config.googleGmailScopes.length > 0
      ? [...config.googleGmailScopes]
      : [...DEFAULT_GOOGLE_GMAIL_SCOPES];

  const derivedRedirect = config.appUrl
    ? `${config.appUrl.replace(/\/+$/, '')}${GMAIL_CALLBACK_PATH}`
    : '';
  const rawRedirectUri = (config.googleOAuthRedirectUri ?? '').trim() || derivedRedirect;

  const missing: string[] = [];
  if (!clientId) missing.push('GOOGLE_OAUTH_CLIENT_ID');
  if (!clientSecret) missing.push('GOOGLE_OAUTH_CLIENT_SECRET');
  if (!rawRedirectUri) missing.push('APP_URL or GOOGLE_OAUTH_REDIRECT_URI');
  if (!encryptionKey) missing.push('TOKEN_ENCRYPTION_KEY');

  let redirectUri = '';
  if (rawRedirectUri) {
    try {
      redirectUri = validateRedirectUri(rawRedirectUri, config.nodeEnv);
    } catch {
      missing.push('valid HTTPS GOOGLE_OAUTH_REDIRECT_URI');
    }
  }

  if (encryptionKey) {
    try {
      parseEncryptionKey(encryptionKey);
    } catch {
      missing.push('valid 32-byte TOKEN_ENCRYPTION_KEY');
    }
  }

  return {
    configured: missing.length === 0,
    missing,
    clientId,
    clientSecret,
    redirectUri,
    scopes,
    encryptionKey,
  };
}

function assertGmailOAuthConfigured(config: AppConfig): GmailOAuthResolvedConfig {
  const resolved = getGmailOAuthConfig(config);
  if (!resolved.configured) {
    throw new GmailOAuthConfigError(
      `Gmail OAuth is not configured yet. Missing: ${resolved.missing.join(', ')}.`,
    );
  }
  return resolved;
}

function tokenAad(telegramUserId: number): string {
  return `gmail_refresh:${telegramUserId}`;
}

function stateVerifierAad(telegramUserId: number): string {
  return `gmail_pkce:${telegramUserId}`;
}

export function toGmailPublicStatus(
  config: AppConfig,
  record: GmailConnectionRecord | null,
): GmailPublicStatus {
  const oauthCfg = getGmailOAuthConfig(config);
  if (!record) {
    return {
      configured: oauthCfg.configured,
      connected: false,
      status: oauthCfg.configured ? 'disconnected' : 'not_configured',
      email: null,
      displayName: null,
      scopes: [],
      connectedAt: null,
      lastRefreshedAt: null,
      lastError: null,
    };
  }
  return {
    configured: oauthCfg.configured,
    connected: record.status === 'connected',
    status: record.status,
    email: record.email,
    displayName: record.displayName ?? null,
    scopes: [...record.scopes],
    connectedAt: record.connectedAt,
    lastRefreshedAt: record.lastRefreshedAt ?? null,
    lastError: record.lastError ? sanitizeOAuthErrorMessage(record.lastError) : null,
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface StartGmailOAuthResult {
  authorizationUrl: string;
  expiresAt: string;
  redirectUri: string;
  scopes: string[];
}

export async function startGmailOAuthFlow(params: {
  telegramUserId: number;
  chatId: number;
  config: AppConfig;
  storage: StorageRepository;
  now?: Date;
}): Promise<StartGmailOAuthResult> {
  const oauthCfg = assertGmailOAuthConfigured(params.config);
  if (!isAuthorizedTelegramUser(params.telegramUserId, params.config.allowedTelegramUserIds)) {
    throw new GmailOAuthStateError('Unauthorized Telegram user.');
  }

  const now = params.now ?? new Date();
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MS).toISOString();
  const state = generateOAuthStateToken();
  const stateHash = hashOAuthState(state);
  const pkce = generatePkcePair();
  const encryptedCodeVerifier = encryptSecretToken(
    pkce.codeVerifier,
    oauthCfg.encryptionKey,
    stateVerifierAad(params.telegramUserId),
  );

  await params.storage.createGmailOAuthState({
    stateHash,
    telegramUserId: params.telegramUserId,
    chatId: params.chatId,
    encryptedCodeVerifier,
    redirectUri: oauthCfg.redirectUri,
    expiresAt,
  });

  const authUrl = new URL(GOOGLE_OAUTH_AUTH_URL);
  authUrl.searchParams.set('client_id', oauthCfg.clientId);
  authUrl.searchParams.set('redirect_uri', oauthCfg.redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', oauthCfg.scopes.join(' '));
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
  authUrl.searchParams.set('code_challenge_method', pkce.method);

  log('info', 'gmail_oauth_flow_started', {
    telegramUserId: params.telegramUserId,
    expiresAt,
  });

  return {
    authorizationUrl: authUrl.toString(),
    expiresAt,
    redirectUri: oauthCfg.redirectUri,
    scopes: oauthCfg.scopes,
  };
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface GoogleUserInfoResponse {
  id?: string;
  email?: string;
  name?: string;
  verified_email?: boolean;
}

export async function completeGmailOAuthCallback(params: {
  state?: string;
  code?: string;
  oauthError?: string;
  config: AppConfig;
  storage: StorageRepository;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<{
  telegramUserId: number;
  chatId: number;
  status: GmailPublicStatus;
}> {
  const oauthCfg = assertGmailOAuthConfigured(params.config);
  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? new Date();

  if (params.oauthError) {
    // Still consume state if present so links cannot be replayed
    if (params.state) {
      await params.storage
        .consumeGmailOAuthState(hashOAuthState(params.state.trim()), now.toISOString())
        .catch(() => null);
    }
    throw new GmailOAuthExchangeError(
      `Google authorization was declined or failed (${sanitizeOAuthErrorMessage(params.oauthError)}).`,
    );
  }

  const rawState = (params.state ?? '').trim();
  const rawCode = (params.code ?? '').trim();
  if (!rawState || !rawCode) {
    throw new GmailOAuthStateError('Missing OAuth state or authorization code.');
  }

  const stateRecord = await params.storage.consumeGmailOAuthState(
    hashOAuthState(rawState),
    now.toISOString(),
  );
  if (!stateRecord) {
    throw new GmailOAuthStateError(
      'This authorization link is invalid, expired, or has already been used. Please run /gmail connect again, Sir.',
    );
  }

  if (!isAuthorizedTelegramUser(stateRecord.telegramUserId, params.config.allowedTelegramUserIds)) {
    throw new GmailOAuthStateError('Unauthorized Telegram user for this OAuth session.');
  }

  let codeVerifier: string;
  try {
    codeVerifier = decryptSecretToken(
      stateRecord.encryptedCodeVerifier,
      oauthCfg.encryptionKey,
      stateVerifierAad(stateRecord.telegramUserId),
    );
  } catch {
    throw new GmailOAuthStateError('Stored OAuth verification state could not be validated.');
  }

  // Exchange authorization code for tokens on the server only
  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code: rawCode,
    client_id: oauthCfg.clientId,
    client_secret: oauthCfg.clientSecret,
    redirect_uri: stateRecord.redirectUri,
    code_verifier: codeVerifier,
  });

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchWithTimeout(fetchImpl, GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString(),
    });
  } catch (err) {
    throw new GmailOAuthExchangeError(
      `Could not reach Google token service: ${sanitizeOAuthErrorMessage(err)}`,
    );
  }

  let tokenJson: GoogleTokenResponse;
  try {
    tokenJson = (await tokenResponse.json()) as GoogleTokenResponse;
  } catch {
    throw new GmailOAuthExchangeError('Google token service returned an invalid response.');
  }

  if (!tokenResponse.ok || !tokenJson.access_token) {
    const reason = sanitizeOAuthErrorMessage(
      tokenJson.error_description || tokenJson.error || `HTTP ${tokenResponse.status}`,
    );
    log('warn', 'gmail_oauth_token_exchange_failed', {
      telegramUserId: stateRecord.telegramUserId,
      httpStatus: tokenResponse.status,
      reason,
    });
    throw new GmailOAuthExchangeError(`Google token exchange failed: ${reason}`);
  }

  // Fetch connected Google account identity
  let userInfo: GoogleUserInfoResponse;
  try {
    const profileRes = await fetchWithTimeout(fetchImpl, GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!profileRes.ok) {
      throw new Error(`HTTP ${profileRes.status}`);
    }
    userInfo = (await profileRes.json()) as GoogleUserInfoResponse;
  } catch (err) {
    throw new GmailOAuthExchangeError(
      `Could not retrieve connected Google account info: ${sanitizeOAuthErrorMessage(err)}`,
    );
  }

  const email = (userInfo.email ?? '').trim();
  if (!email) {
    throw new GmailOAuthExchangeError('Google did not return an email address for this account.');
  }

  const existing = await params.storage.getGmailConnection(stateRecord.telegramUserId);
  let encryptedRefreshToken: string;
  if (tokenJson.refresh_token) {
    encryptedRefreshToken = encryptSecretToken(
      tokenJson.refresh_token,
      oauthCfg.encryptionKey,
      tokenAad(stateRecord.telegramUserId),
    );
  } else if (existing?.encryptedRefreshToken) {
    encryptedRefreshToken = existing.encryptedRefreshToken;
  } else {
    throw new GmailOAuthExchangeError(
      'Google did not issue a refresh token. Please run /gmail connect again and grant offline access.',
    );
  }

  const grantedScopes = tokenJson.scope
    ? tokenJson.scope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : oauthCfg.scopes;

  const saved = await params.storage.upsertGmailConnection({
    telegramUserId: stateRecord.telegramUserId,
    googleSub: userInfo.id ?? null,
    email,
    displayName: userInfo.name ?? null,
    scopes: grantedScopes,
    encryptedRefreshToken,
    tokenKeyVersion: 1,
    status: 'connected',
    lastRefreshedAt: now.toISOString(),
    lastError: null,
  });

  // Cache short-lived access token strictly in server memory
  setCachedAccessToken(
    stateRecord.telegramUserId,
    tokenJson.access_token,
    tokenJson.expires_in ?? 3600,
  );

  log('info', 'gmail_oauth_connected', {
    telegramUserId: stateRecord.telegramUserId,
    scopeCount: grantedScopes.length,
  });

  return {
    telegramUserId: stateRecord.telegramUserId,
    chatId: stateRecord.chatId,
    status: toGmailPublicStatus(params.config, saved),
  };
}

/**
 * Server-internal helper ONLY. Never expose the returned access token to frontend, Telegram, or logs.
 */
export async function getValidGmailAccessToken(params: {
  telegramUserId: number;
  config: AppConfig;
  storage: StorageRepository;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<string> {
  const oauthCfg = assertGmailOAuthConfigured(params.config);
  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  const cached = getAccessTokenCache().get(params.telegramUserId);
  if (cached && cached.expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS > nowMs) {
    return cached.accessToken;
  }

  const record = await params.storage.getGmailConnection(params.telegramUserId);
  if (!record) {
    throw new GmailSessionExpiredError('No Gmail account is connected. Use /gmail connect first, Sir.');
  }
  if (record.status === 'revoked') {
    throw new GmailSessionExpiredError('Gmail access was revoked. Please run /gmail connect to reconnect, Sir.');
  }

  let refreshToken: string;
  try {
    refreshToken = decryptSecretToken(
      record.encryptedRefreshToken,
      oauthCfg.encryptionKey,
      tokenAad(params.telegramUserId),
    );
  } catch (err) {
    const safeError = sanitizeOAuthErrorMessage(err);
    await params.storage.updateGmailConnectionStatus(
      params.telegramUserId,
      'error',
      safeError,
    );
    throw new GmailSessionExpiredError('Stored Gmail credentials could not be read. Please reconnect with /gmail connect, Sir.');
  }

  const refreshBody = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: oauthCfg.clientId,
    client_secret: oauthCfg.clientSecret,
  });

  let refreshResponse: Response;
  try {
    refreshResponse = await fetchWithTimeout(fetchImpl, GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: refreshBody.toString(),
    });
  } catch (err) {
    const safeError = sanitizeOAuthErrorMessage(err);
    throw new GmailOAuthExchangeError(`Failed to refresh Gmail session: ${safeError}`);
  }

  let tokenJson: GoogleTokenResponse;
  try {
    tokenJson = (await refreshResponse.json()) as GoogleTokenResponse;
  } catch {
    throw new GmailOAuthExchangeError('Google token service returned an invalid refresh response.');
  }

  if (!refreshResponse.ok || !tokenJson.access_token) {
    const errCode = (tokenJson.error ?? '').toLowerCase();
    const safeReason = sanitizeOAuthErrorMessage(
      tokenJson.error_description || tokenJson.error || `HTTP ${refreshResponse.status}`,
    );
    clearCachedGmailAccessToken(params.telegramUserId);

    if (
      errCode === 'invalid_grant' ||
      refreshResponse.status === 400 ||
      refreshResponse.status === 401
    ) {
      await params.storage.updateGmailConnectionStatus(
        params.telegramUserId,
        'expired',
        'Gmail authorization expired or was revoked. Please run /gmail connect to reconnect.',
      );
      log('warn', 'gmail_oauth_session_expired', {
        telegramUserId: params.telegramUserId,
        httpStatus: refreshResponse.status,
      });
      throw new GmailSessionExpiredError(
        'Your Gmail session has expired or been revoked, Sir. Please run /gmail connect to reconnect.',
      );
    }

    await params.storage.updateGmailConnectionStatus(
      params.telegramUserId,
      'error',
      safeReason,
    );
    throw new GmailOAuthExchangeError(`Failed to refresh Gmail session: ${safeReason}`);
  }

  const rotatedEncryptedRefreshToken = tokenJson.refresh_token
    ? encryptSecretToken(
        tokenJson.refresh_token,
        oauthCfg.encryptionKey,
        tokenAad(params.telegramUserId),
      )
    : record.encryptedRefreshToken;

  await params.storage.upsertGmailConnection({
    telegramUserId: params.telegramUserId,
    googleSub: record.googleSub ?? null,
    email: record.email,
    displayName: record.displayName ?? null,
    scopes: record.scopes,
    encryptedRefreshToken: rotatedEncryptedRefreshToken,
    tokenKeyVersion: record.tokenKeyVersion,
    status: 'connected',
    lastRefreshedAt: now.toISOString(),
    lastError: null,
  });

  setCachedAccessToken(
    params.telegramUserId,
    tokenJson.access_token,
    tokenJson.expires_in ?? 3600,
  );

  return tokenJson.access_token;
}

export async function getGmailPublicStatus(
  telegramUserId: number,
  config: AppConfig,
  storage: StorageRepository,
): Promise<GmailPublicStatus> {
  const record = await storage.getGmailConnection(telegramUserId);
  return toGmailPublicStatus(config, record);
}

export async function disconnectGmailConnection(params: {
  telegramUserId: number;
  config: AppConfig;
  storage: StorageRepository;
  fetchImpl?: typeof fetch;
}): Promise<{
  disconnected: boolean;
  hadConnection: boolean;
  revokedUpstream: boolean;
  email: string | null;
}> {
  const fetchImpl = params.fetchImpl ?? fetch;
  clearCachedGmailAccessToken(params.telegramUserId);

  const existing = await params.storage.getGmailConnection(params.telegramUserId);
  let revokedUpstream = false;

  if (existing && params.config.tokenEncryptionKey) {
    try {
      const refreshToken = decryptSecretToken(
        existing.encryptedRefreshToken,
        params.config.tokenEncryptionKey,
        tokenAad(params.telegramUserId),
      );
      const revokeRes = await fetchWithTimeout(fetchImpl, GOOGLE_OAUTH_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refreshToken }).toString(),
      });
      revokedUpstream = revokeRes.ok;
    } catch (err) {
      log('warn', 'gmail_oauth_revoke_warning', {
        telegramUserId: params.telegramUserId,
        error: sanitizeOAuthErrorMessage(err),
      });
    }
  }

  const deleted = await params.storage.deleteGmailConnection(params.telegramUserId);
  await params.storage.deleteGmailOAuthStatesForUser(params.telegramUserId).catch(() => 0);

  log('info', 'gmail_oauth_disconnected', {
    telegramUserId: params.telegramUserId,
    hadConnection: Boolean(existing),
    revokedUpstream,
  });

  return {
    disconnected: true,
    hadConnection: Boolean(existing || deleted),
    revokedUpstream,
    email: existing?.email ?? null,
  };
}

export function formatGmailStatusMessage(status: GmailPublicStatus): string {
  if (!status.configured && !status.connected && status.status === 'not_configured') {
    return [
      'Gmail OAuth is not configured on the server yet, Sir.',
      'Set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY, and APP_URL (or GOOGLE_OAUTH_REDIRECT_URI) before connecting.',
    ].join('\n');
  }
  if (!status.email) {
    return 'No Gmail account is currently connected, Sir. Run /gmail connect to authorize your account.';
  }
  const lines = [
    'Gmail connection status, Sir:',
    `- Account: ${status.displayName ? `${status.displayName} <${status.email}>` : status.email}`,
    `- Status: ${status.status}`,
    `- Connected: ${status.connectedAt ?? 'Unknown'}`,
    ...(status.lastRefreshedAt ? [`- Last refreshed: ${status.lastRefreshedAt}`] : []),
    ...(status.scopes.length > 0 ? [`- Scopes: ${status.scopes.length} authorized`] : []),
    ...(status.lastError ? [`- Note: ${status.lastError}`] : []),
    '',
    'Note: Email reading, searching, sending, and deleting are not enabled in Module 4.',
  ];
  return lines.join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderGmailCallbackHtml(params: {
  ok: boolean;
  title: string;
  message: string;
  email?: string | null;
}): string {
  const accent = params.ok ? '#059669' : '#dc2626';
  const badge = params.ok ? 'Connected' : 'Authorization Failed';
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  const safeEmail = params.email ? `<p style="margin:8px 0 0;color:#334155;font-size:14px;">Account: <strong>${escapeHtml(params.email)}</strong></p>` : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${safeTitle} — JARVIS</title>
  </head>
  <body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;">
    <main style="max-width:440px;width:100%;background:#ffffff;border-radius:16px;padding:32px;box-shadow:0 20px 45px rgba(15,23,42,0.35);">
      <div style="display:inline-block;padding:4px 10px;border-radius:6px;background:${accent};color:#ffffff;font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;">${badge}</div>
      <h1 style="margin:14px 0 8px;color:#0f172a;font-size:22px;line-height:1.3;">${safeTitle}</h1>
      <p style="margin:0;color:#475569;font-size:15px;line-height:1.5;">${safeMessage}</p>
      ${safeEmail}
      <p style="margin:20px 0 0;color:#64748b;font-size:13px;">You may close this window and return to Telegram.</p>
    </main>
  </body>
</html>`;
}
