import crypto from 'node:crypto';

const ENCRYPTION_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const REQUIRED_KEY_BYTES = 32;

export function parseEncryptionKey(rawKey: string | undefined): Buffer {
  const trimmed = (rawKey ?? '').trim();
  if (!trimmed) {
    throw new Error('TOKEN_ENCRYPTION_KEY is not configured on the server.');
  }

  let keyBuffer: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, 'hex');
  } else {
    try {
      keyBuffer = Buffer.from(trimmed, 'base64');
    } catch {
      throw new Error('TOKEN_ENCRYPTION_KEY must be a valid 32-byte hex or base64 key.');
    }
  }

  if (keyBuffer.byteLength !== REQUIRED_KEY_BYTES) {
    throw new Error(
      'TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex characters or 32-byte base64).',
    );
  }

  return keyBuffer;
}

export function encryptSecretToken(
  plaintext: string,
  rawKey: string | undefined,
  aad: string,
): string {
  if (!plaintext) {
    throw new Error('Cannot encrypt an empty token.');
  }
  if (!aad) {
    throw new Error('Encryption context (AAD) is required.');
  }

  const key = parseEncryptionKey(rawKey);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENCRYPTION_VERSION,
    iv.toString('base64'),
    authTag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

export function decryptSecretToken(
  envelope: string,
  rawKey: string | undefined,
  aad: string,
): string {
  if (!envelope || typeof envelope !== 'string') {
    throw new Error('Encrypted token payload is missing.');
  }
  if (!aad) {
    throw new Error('Decryption context (AAD) is required.');
  }

  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_VERSION) {
    throw new Error('Encrypted token format is invalid or unsupported.');
  }

  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  if (iv.byteLength !== IV_BYTES || authTag.byteLength !== AUTH_TAG_BYTES || ciphertext.byteLength === 0) {
    throw new Error('Encrypted token envelope is malformed.');
  }

  const key = parseEncryptionKey(rawKey);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new Error('Failed to decrypt stored OAuth token. Key mismatch or tampered record.');
  }
}

export function hashOAuthState(state: string): string {
  return crypto.createHash('sha256').update(state, 'utf8').digest('hex');
}

export function generateOAuthStateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  method: 'S256';
} {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return { codeVerifier, codeChallenge, method: 'S256' };
}

export function sanitizeOAuthErrorMessage(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? 'Unknown OAuth error');
  return raw
    .replace(/\bya29\.[0-9A-Za-z\-_.]+\b/g, '[redacted_access_token]')
    .replace(/\b1\/\/[0-9A-Za-z\-_.]+\b/g, '[redacted_refresh_token]')
    .replace(/\bGOCSPX-[0-9A-Za-z\-_]+\b/g, '[redacted_client_secret]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/=]+\b/gi, 'Bearer [redacted]')
    .replace(/(access_token|refresh_token|client_secret|id_token|code|token)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}
