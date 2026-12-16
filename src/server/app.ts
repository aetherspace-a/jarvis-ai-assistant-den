import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import express, { type Express, type Request, type Response } from 'express';
import { getConfig, type AppConfig } from './config.ts';
import { createJarvisIntegrations } from './integrations/registry.ts';
import { isFfmpegAvailable } from './services/audio.ts';
import { getStorageRepository } from './services/database.ts';
import {
  runGeminiLatencyDiagnostics,
  runGeminiModelComparisonDiagnostics,
  type GeminiDiagnosticReport,
  type GeminiModelComparisonReport,
} from './services/geminiDiagnostics.ts';
import {
  processAuthorizedTelegramMessage,
  type ProcessUpdateResult,
} from './services/jarvis.ts';
import { TelegramApiClient } from './services/telegram.ts';
import type { ServiceHealthResponse, ValidatedTelegramInput } from './types.ts';
import { log, logStageTiming } from './utils/logger.ts';
import {
  isAuthorizedTelegramUser,
  SlidingWindowRateLimiter,
  UpdateDeduplicator,
  validateTelegramUpdate,
  verifyTelegramSecretToken,
} from './utils/security.ts';

const BACKGROUND_EXECUTION_LIMIT_MS = 120_000;

export interface CreateServerAppOptions {
  getConfigOverride?: () => AppConfig;
  scheduleBackground?: (promise: Promise<unknown>) => void;
  processMessage?: (
    input: ValidatedTelegramInput,
    config: AppConfig,
  ) => Promise<ProcessUpdateResult>;
  sendTelegramErrorNotice?: (
    chatId: number,
    messageId: number,
    text: string,
    config: AppConfig,
  ) => Promise<void>;
  runGeminiDiagnostics?: (config: AppConfig) => Promise<GeminiDiagnosticReport>;
  runGeminiModelComparison?: (
    config: AppConfig,
    candidateModel?: string,
  ) => Promise<GeminiModelComparisonReport>;
}

function isPublicHttpsUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Please provide a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Telegram webhooks require an HTTPS URL.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return {
      ok: false,
      error: 'Webhook URL must point to a public hostname, not a private or local address.',
    };
  }

  return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
}

function timingSafeCompare(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

async function runWithExecutionBound<T>(
  promise: Promise<T>,
  limitMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Background task exceeded ${limitMs}ms execution bound.`));
        }, limitMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function createServerApp(options: CreateServerAppOptions = {}): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  const resolveConfig = options.getConfigOverride ?? getConfig;
  const scheduleBackground =
    options.scheduleBackground ?? ((promise: Promise<unknown>) => waitUntil(promise));
  const runMessageProcessor =
    options.processMessage ?? processAuthorizedTelegramMessage;
  const notifyTelegramError =
    options.sendTelegramErrorNotice ??
    (async (chatId: number, messageId: number, text: string, cfg: AppConfig) => {
      const telegram = new TelegramApiClient(cfg.telegramBotToken);
      await telegram.sendTextMessage(chatId, text, messageId);
    });
  const executeGeminiDiagnostics =
    options.runGeminiDiagnostics ??
    ((cfg: AppConfig) => runGeminiLatencyDiagnostics({ config: cfg }));
  const executeGeminiModelComparison =
    options.runGeminiModelComparison ??
    ((cfg: AppConfig, candidateModel?: string) =>
      runGeminiModelComparisonDiagnostics({
        config: cfg,
        ...(candidateModel ? { candidateModel } : {}),
      }));

  const initialConfig = resolveConfig();
  const rateLimiter = new SlidingWindowRateLimiter(
    initialConfig.rateLimitMaxRequests,
    initialConfig.rateLimitWindowMs,
  );
  const deduplicator = new UpdateDeduplicator();

  app.get('/api/health', async (_req: Request, res: Response) => {
    const liveConfig = resolveConfig();
    const storage = getStorageRepository(liveConfig);
    const integrations = createJarvisIntegrations(storage);
    const ffmpegAvailable = await isFfmpegAvailable();

    const payload: ServiceHealthResponse = {
      status: 'ok',
      service: 'JARVIS Telegram AI Assistant',
      interface: 'telegram-only',
      storageMode: storage.mode,
      capabilities: {
        geminiConfigured: Boolean(liveConfig.geminiApiKey),
        telegramBotConfigured: Boolean(liveConfig.telegramBotToken),
        webhookSecretConfigured: Boolean(liveConfig.telegramWebhookSecret),
        allowedUserConfigured: liveConfig.allowedTelegramUserIds.length > 0,
        supabaseConfigured: Boolean(
          liveConfig.supabaseUrl && liveConfig.supabaseServiceRoleKey,
        ),
        ffmpegAvailable,
      },
      integrations: integrations.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        status: item.status,
      })),
      webhookEndpoint: '/api/telegram/webhook',
    };

    res.json(payload);
  });

  app.get('/api/telegram/webhook-info', async (_req: Request, res: Response) => {
    const liveConfig = resolveConfig();
    if (!liveConfig.telegramBotToken) {
      res.status(503).json({
        ok: false,
        error: 'TELEGRAM_BOT_TOKEN is not configured on the server.',
      });
      return;
    }

    try {
      const telegram = new TelegramApiClient(liveConfig.telegramBotToken);
      const [bot, webhook] = await Promise.all([
        telegram.getMe(),
        telegram.getWebhookInfo(),
      ]);
      res.json({
        ok: true,
        bot: {
          username: bot.username ?? null,
          firstName: bot.first_name ?? null,
        },
        webhook: {
          configured: Boolean(webhook.url),
          url: webhook.url || null,
          pendingUpdateCount: webhook.pending_update_count,
          lastErrorMessage: webhook.last_error_message ?? null,
        },
        suggestedBaseUrl: liveConfig.appUrl || null,
      });
    } catch (error) {
      log('error', 'telegram_webhook_info_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(502).json({
        ok: false,
        error: 'Failed to retrieve bot info from Telegram API.',
      });
    }
  });

  app.post('/api/telegram/setup', async (req: Request, res: Response) => {
    const liveConfig = resolveConfig();

    if (liveConfig.setupAdminToken) {
      const auth = req.header('authorization') ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token || !timingSafeCompare(token, liveConfig.setupAdminToken)) {
        res.status(401).json({ ok: false, error: 'Unauthorized setup request.' });
        return;
      }
    }

    if (!liveConfig.telegramBotToken) {
      res.status(503).json({
        ok: false,
        error: 'TELEGRAM_BOT_TOKEN is not configured on the server.',
      });
      return;
    }

    if (!liveConfig.telegramWebhookSecret) {
      res.status(400).json({
        ok: false,
        error: 'TELEGRAM_WEBHOOK_SECRET must be set on the server before registering the webhook.',
      });
      return;
    }

    const bodyBaseUrl =
      typeof req.body?.baseUrl === 'string' ? req.body.baseUrl.trim() : '';
    const rawBaseUrl = bodyBaseUrl || liveConfig.appUrl;

    if (!rawBaseUrl) {
      res.status(400).json({
        ok: false,
        error: 'Provide a public HTTPS base URL or configure APP_URL on the server.',
      });
      return;
    }

    const validated = isPublicHttpsUrl(rawBaseUrl);
    if (!validated.ok) {
      res.status(400).json({ ok: false, error: validated.error });
      return;
    }

    const webhookUrl = validated.url.endsWith('/api/telegram/webhook')
      ? validated.url
      : `${validated.url}/api/telegram/webhook`;

    try {
      const telegram = new TelegramApiClient(liveConfig.telegramBotToken);
      await telegram.setWebhook({
        url: webhookUrl,
        secretToken: liveConfig.telegramWebhookSecret,
        allowedUpdates: ['message'],
      });
      const info = await telegram.getWebhookInfo();
      log('info', 'telegram_webhook_registered', { webhookUrl });
      res.json({
        ok: true,
        webhookUrl: info.url,
        pendingUpdateCount: info.pending_update_count,
      });
    } catch (error) {
      log('error', 'telegram_webhook_setup_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(502).json({
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to register Telegram webhook.',
      });
    }
  });

  const handleGeminiDiagnostics = async (req: Request, res: Response): Promise<void> => {
    const liveConfig = resolveConfig();
    if (!liveConfig.setupAdminToken) {
      res.status(503).json({
        ok: false,
        error: 'SETUP_ADMIN_TOKEN must be configured on the server to access diagnostics.',
      });
      return;
    }

    const auth = req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !timingSafeCompare(token, liveConfig.setupAdminToken)) {
      res.status(401).json({ ok: false, error: 'Unauthorized diagnostic request.' });
      return;
    }

    try {
      const compareQuery = String(req.query?.compare ?? '').toLowerCase();
      const candidateQuery =
        typeof req.query?.candidate === 'string' ? req.query.candidate.trim() : '';
      const candidateBody =
        typeof req.body?.candidateModel === 'string'
          ? req.body.candidateModel.trim()
          : '';
      const candidateModel = candidateQuery || candidateBody || undefined;
      const shouldCompare =
        compareQuery === '1' ||
        compareQuery === 'true' ||
        req.body?.compare === true ||
        Boolean(candidateModel);

      if (shouldCompare) {
        const comparison = await executeGeminiModelComparison(liveConfig, candidateModel);
        res.status(200).json({ ok: comparison.summary.allCandidatePassed, comparison });
        return;
      }

      const report = await executeGeminiDiagnostics(liveConfig);
      res.status(200).json({ ok: report.summary.allPassed, report });
    } catch (error) {
      log('error', 'gemini_diagnostic_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        ok: false,
        error: 'Failed to execute Gemini diagnostic.',
      });
    }
  };

  app.get('/api/diagnostics/gemini', handleGeminiDiagnostics);
  app.post('/api/diagnostics/gemini', handleGeminiDiagnostics);

  app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
    const liveConfig = resolveConfig();

    // 1. Verify webhook secret token
    if (!liveConfig.telegramWebhookSecret) {
      log('error', 'telegram_webhook_secret_missing');
      res.status(503).json({ ok: false, error: 'Webhook secret not configured.' });
      return;
    }

    const receivedSecret = req.header('x-telegram-bot-api-secret-token');
    if (!verifyTelegramSecretToken(receivedSecret, liveConfig.telegramWebhookSecret)) {
      log('warn', 'telegram_webhook_invalid_secret');
      res.status(401).json({ ok: false, error: 'Unauthorized webhook request.' });
      return;
    }

    // 2. Validate incoming Telegram Update structure
    const validated = validateTelegramUpdate(req.body);
    if (!validated.ok) {
      if (validated.ignore) {
        res.status(200).json({ ok: true, ignored: true, reason: validated.reason });
        return;
      }
      res.status(400).json({ ok: false, error: validated.reason });
      return;
    }

    const input = validated.input;

    // 3. Enforce private chat & authorized Telegram user ID allowlist
    if (input.chatType !== 'private') {
      log('warn', 'telegram_non_private_chat_ignored', {
        chatType: input.chatType,
        userId: input.userId,
      });
      res.status(403).json({ ok: false, error: 'Private chats only.' });
      return;
    }

    if (!isAuthorizedTelegramUser(input.userId, liveConfig.allowedTelegramUserIds)) {
      log('warn', 'telegram_unauthorized_user_blocked', { userId: input.userId });
      res.status(403).json({ ok: false, error: 'Unauthorized Telegram user.' });
      return;
    }

    if (!liveConfig.telegramBotToken) {
      log('error', 'telegram_bot_token_missing');
      res.status(503).json({ ok: false, error: 'TELEGRAM_BOT_TOKEN not configured.' });
      return;
    }

    // 4. Deduplicate Telegram webhook retries
    if (!deduplicator.markIfNew(input.updateId)) {
      log('info', 'telegram_duplicate_update_ignored', { updateId: input.updateId });
      res.status(200).json({ ok: true, deduplicated: true });
      return;
    }

    // 5. Rate-limit per user
    const rate = rateLimiter.check(String(input.userId));
    if (!rate.allowed) {
      log('warn', 'telegram_rate_limited', {
        userId: input.userId,
        retryAfterSeconds: rate.retryAfterSeconds,
      });
      const rateLimitNotice = notifyTelegramError(
        input.chatId,
        input.messageId,
        `Too many requests, Sir. Please wait ${rate.retryAfterSeconds} seconds before sending another message.`,
        liveConfig,
      ).catch((err) => {
        log('error', 'telegram_rate_limit_notice_failed', {
          updateId: input.updateId,
          chatId: input.chatId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      scheduleBackground(rateLimitNotice);
      res.status(200).json({ ok: true, rateLimited: true });
      return;
    }

    // 6. Register bounded background processing with waitUntil BEFORE returning HTTP 200
    const startedAt = Date.now();
    logStageTiming('telegram_update_received', 0, {
      updateId: input.updateId,
      userId: input.userId,
      modality: input.modality,
    });
    const backgroundPromise = (async () => {
      try {
        const result = await runWithExecutionBound(
          runMessageProcessor(input, liveConfig),
          BACKGROUND_EXECUTION_LIMIT_MS,
        );
        log('info', 'telegram_background_completed', {
          updateId: input.updateId,
          userId: input.userId,
          modality: input.modality,
          action: result.action,
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        log('error', 'telegram_background_failed', {
          updateId: input.updateId,
          userId: input.userId,
          chatId: input.chatId,
          modality: input.modality,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          await notifyTelegramError(
            input.chatId,
            input.messageId,
            'I ran into an unexpected error while processing your request, Sir. Please try again.',
            liveConfig,
          );
        } catch (notifyErr) {
          log('error', 'telegram_error_notice_failed', {
            updateId: input.updateId,
            chatId: input.chatId,
            error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
          });
        }
      }
    })();

    scheduleBackground(backgroundPromise);
    res.status(200).json({ ok: true, accepted: true, updateId: input.updateId });
  });

  return app;
}
