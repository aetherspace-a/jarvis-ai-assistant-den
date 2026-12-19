import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import express, { type Express, type Request, type Response } from 'express';
import { getConfig, type AppConfig } from './config.ts';
import { createJarvisIntegrations } from './integrations/registry.ts';
import { isFfmpegAvailable } from './services/audio.ts';
import { getStorageRepository, type StorageRepository } from './services/database.ts';
import {
  runGeminiLatencyDiagnostics,
  runGeminiModelComparisonDiagnostics,
  type GeminiDiagnosticReport,
  type GeminiModelComparisonReport,
} from './services/geminiDiagnostics.ts';
import {
  completeGmailOAuthCallback,
  disconnectGmailConnection,
  getGmailPublicStatus,
  GmailOAuthConfigError,
  GmailOAuthExchangeError,
  GmailOAuthStateError,
  renderGmailCallbackHtml,
  startGmailOAuthFlow,
} from './services/gmailOAuth.ts';
import {
  processAuthorizedTelegramMessage,
  type ProcessUpdateResult,
} from './services/jarvis.ts';
import {
  inspectProjectDecisionCandidate,
  normalizeDecisionKey,
  normalizeDecisionStatus,
  normalizeProjectPriority,
  normalizeProjectStatus,
  normalizeTaskStatus,
} from './services/projects.ts';
import { TelegramApiClient } from './services/telegram.ts';
import type {
  ProjectDecisionStatus,
  ProjectTaskStatus,
  ServiceHealthResponse,
  ValidatedTelegramInput,
} from './types.ts';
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
  storageOverride?: StorageRepository;
  gmailFetch?: typeof fetch;
  notifyTelegramText?: (chatId: number, text: string, config: AppConfig) => Promise<void>;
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

  const resolveStorage = (cfg: AppConfig): StorageRepository =>
    options.storageOverride ?? getStorageRepository(cfg);

  const initialConfig = resolveConfig();
  const rateLimiter = new SlidingWindowRateLimiter(
    initialConfig.rateLimitMaxRequests,
    initialConfig.rateLimitWindowMs,
  );
  const deduplicator = new UpdateDeduplicator();

  app.get('/api/health', async (_req: Request, res: Response) => {
    const liveConfig = resolveConfig();
    const storage = resolveStorage(liveConfig);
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

  const authorizeProjectsApi = (
    req: Request,
    res: Response,
  ): { userId: number; storage: StorageRepository } | null => {
    const liveConfig = resolveConfig();
    if (!liveConfig.setupAdminToken) {
      res.status(503).json({
        ok: false,
        error: 'SETUP_ADMIN_TOKEN must be configured on the server to access project APIs.',
      });
      return null;
    }

    const auth = req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !timingSafeCompare(token, liveConfig.setupAdminToken)) {
      res.status(401).json({ ok: false, error: 'Unauthorized project API request.' });
      return null;
    }

    const rawUserId =
      req.query?.userId !== undefined
        ? req.query.userId
        : req.body?.userId !== undefined
          ? req.body.userId
          : undefined;

    let userId: number;
    if (rawUserId !== undefined && rawUserId !== '') {
      userId = Number(rawUserId);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        res.status(400).json({ ok: false, error: 'userId must be a positive integer.' });
        return null;
      }
    } else if (liveConfig.allowedTelegramUserIds.length === 1) {
      userId = liveConfig.allowedTelegramUserIds[0];
    } else {
      res.status(400).json({ ok: false, error: 'userId query or body parameter is required.' });
      return null;
    }

    if (
      liveConfig.allowedTelegramUserIds.length > 0 &&
      !isAuthorizedTelegramUser(userId, liveConfig.allowedTelegramUserIds)
    ) {
      res.status(403).json({ ok: false, error: 'Unauthorized Telegram user.' });
      return null;
    }

    return { userId, storage: resolveStorage(liveConfig) };
  };

  app.get('/api/projects', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const includeArchived =
        String(req.query?.includeArchived ?? '').toLowerCase() === 'true' ||
        String(req.query?.includeArchived ?? '') === '1';
      const projects = await ctx.storage.listProjects(ctx.userId, includeArchived);
      res.json({ ok: true, count: projects.length, projects });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to list projects.',
      });
    }
  });

  app.post('/api/projects', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name) {
        res.status(400).json({ ok: false, error: 'Project name is required.' });
        return;
      }
      const project = await ctx.storage.createProject({
        telegramUserId: ctx.userId,
        name,
        projectKey: typeof req.body?.projectKey === 'string' ? req.body.projectKey : undefined,
        description:
          typeof req.body?.description === 'string' ? req.body.description : undefined,
        priority: req.body?.priority ? normalizeProjectPriority(req.body.priority) : undefined,
        status: req.body?.status ? normalizeProjectStatus(req.body.status) : undefined,
        setActive: req.body?.setActive === true,
      });
      res.status(201).json({ ok: true, project });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create project.';
      const status = /already exists/i.test(message) ? 409 : /refused|cannot|invalid/i.test(message) ? 400 : 500;
      res.status(status).json({ ok: false, error: message });
    }
  });

  app.get('/api/projects/:projectKey', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const workspace = await ctx.storage.getProjectWorkspace(ctx.userId, req.params.projectKey);
      if (!workspace) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      res.json({ ok: true, workspace });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to load project workspace.',
      });
    }
  });

  app.patch('/api/projects/:projectKey', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const updated = await ctx.storage.updateProject(ctx.userId, req.params.projectKey, {
        ...(req.body?.name !== undefined ? { name: String(req.body.name) } : {}),
        ...(req.body?.description !== undefined
          ? { description: String(req.body.description) }
          : {}),
        ...(req.body?.status !== undefined
          ? { status: normalizeProjectStatus(req.body.status) }
          : {}),
        ...(req.body?.priority !== undefined
          ? { priority: normalizeProjectPriority(req.body.priority) }
          : {}),
      });
      if (!updated) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      res.json({ ok: true, project: updated });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update project.';
      const status = /already exists/i.test(message) ? 409 : /refused|cannot|invalid/i.test(message) ? 400 : 500;
      res.status(status).json({ ok: false, error: message });
    }
  });

  app.post('/api/projects/:projectKey/archive', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const archived = await ctx.storage.archiveProject(ctx.userId, req.params.projectKey);
      if (!archived) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      res.json({ ok: true, project: archived });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to archive project.',
      });
    }
  });

  app.delete('/api/projects/:projectKey', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    const confirmed =
      String(req.query?.confirm ?? '').toLowerCase() === 'true' ||
      String(req.query?.confirm ?? '') === '1' ||
      req.body?.confirmDelete === true;
    if (!confirmed) {
      res.status(400).json({
        ok: false,
        needsConfirmation: true,
        error: 'Permanent deletion requires confirm=true or confirmDelete: true.',
      });
      return;
    }
    try {
      const deleted = await ctx.storage.deleteProject(ctx.userId, req.params.projectKey);
      if (!deleted) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      res.json({ ok: true, deleted: true, projectKey: req.params.projectKey });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to delete project.',
      });
    }
  });

  app.get('/api/projects/:projectKey/tasks', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const project = await ctx.storage.getProject(ctx.userId, req.params.projectKey);
      if (!project) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      const rawStatus = String(req.query?.status ?? 'all').toLowerCase();
      const status: ProjectTaskStatus | 'open' | 'all' =
        rawStatus === 'all' || rawStatus === 'open'
          ? rawStatus
          : normalizeTaskStatus(rawStatus, 'todo');
      const tasks = await ctx.storage.listProjectTasks(ctx.userId, project.projectKey, status);
      res.json({ ok: true, projectKey: project.projectKey, count: tasks.length, tasks });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to list project tasks.',
      });
    }
  });

  app.post('/api/projects/:projectKey/tasks', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title) {
        res.status(400).json({ ok: false, error: 'Task title is required.' });
        return;
      }
      const task = await ctx.storage.createProjectTask({
        telegramUserId: ctx.userId,
        projectKey: req.params.projectKey,
        title,
        description:
          typeof req.body?.description === 'string' ? req.body.description : undefined,
        priority: req.body?.priority ? normalizeProjectPriority(req.body.priority) : undefined,
        status: req.body?.status ? normalizeTaskStatus(req.body.status) : undefined,
        dueAt: typeof req.body?.dueAt === 'string' ? req.body.dueAt : null,
        dependsOnTaskId:
          typeof req.body?.dependsOnTaskId === 'string' ? req.body.dependsOnTaskId : null,
        reminderId: typeof req.body?.reminderId === 'string' ? req.body.reminderId : null,
      });
      res.status(201).json({ ok: true, task });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create project task.';
      const status = /not found/i.test(message) ? 404 : /refused|cannot|cycle|invalid/i.test(message) ? 400 : 500;
      res.status(status).json({ ok: false, error: message });
    }
  });

  app.get('/api/projects/:projectKey/decisions', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const project = await ctx.storage.getProject(ctx.userId, req.params.projectKey);
      if (!project) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      const rawStatus = String(req.query?.status ?? 'all').toLowerCase();
      const status: ProjectDecisionStatus | 'all' =
        rawStatus === 'all' ? 'all' : normalizeDecisionStatus(rawStatus, 'active');
      const decisions = await ctx.storage.listProjectDecisions(
        ctx.userId,
        project.projectKey,
        status,
      );
      res.json({ ok: true, projectKey: project.projectKey, count: decisions.length, decisions });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to list project decisions.',
      });
    }
  });

  app.post('/api/projects/:projectKey/decisions', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const project = await ctx.storage.getProject(ctx.userId, req.params.projectKey);
      if (!project) {
        res.status(404).json({ ok: false, error: 'Project not found.' });
        return;
      }
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
      if (!title || !summary) {
        res.status(400).json({ ok: false, error: 'Decision title and summary are required.' });
        return;
      }
      const decisionKey = normalizeDecisionKey(req.body?.decisionKey || title);
      const confirmSupersede = req.body?.confirmSupersede === true;
      const existing = await ctx.storage.listProjectDecisions(
        ctx.userId,
        project.projectKey,
        'all',
      );
      const inspection = inspectProjectDecisionCandidate(
        { decisionKey, title, summary, confirmSupersede },
        existing,
      );
      if (inspection.status === 'duplicate' && inspection.existing) {
        res.status(200).json({
          ok: true,
          duplicatePrevented: true,
          decision: inspection.existing,
          message: inspection.reason,
        });
        return;
      }
      if (inspection.status === 'conflict' && inspection.existing) {
        res.status(409).json({
          ok: false,
          conflictDetected: true,
          existingDecision: inspection.existing,
          error: inspection.reason,
        });
        return;
      }
      const supersedeDecisionId = confirmSupersede
        ? existing.find(
            (d) =>
              d.status === 'active' &&
              d.decisionKey.toLowerCase() === decisionKey.toLowerCase(),
          )?.id ?? null
        : null;
      const decision = await ctx.storage.recordProjectDecision({
        telegramUserId: ctx.userId,
        projectKey: project.projectKey,
        decisionKey,
        title,
        summary,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        supersedeDecisionId,
      });
      res.status(201).json({ ok: true, decision });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record decision.';
      const status = /not found/i.test(message) ? 404 : /refused|required|invalid/i.test(message) ? 400 : 500;
      res.status(status).json({ ok: false, error: message });
    }
  });

  const handleGmailCallback = async (req: Request, res: Response): Promise<void> => {
    const liveConfig = resolveConfig();
    const storage = resolveStorage(liveConfig);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      const state = typeof req.query?.state === 'string' ? req.query.state : undefined;
      const code = typeof req.query?.code === 'string' ? req.query.code : undefined;
      const oauthError = typeof req.query?.error === 'string' ? req.query.error : undefined;

      const result = await completeGmailOAuthCallback({
        state,
        code,
        oauthError,
        config: liveConfig,
        storage,
        fetchImpl: options.gmailFetch,
      });

      const sendConfirmation =
        options.notifyTelegramText ??
        (async (chatId: number, text: string, cfg: AppConfig) => {
          if (!cfg.telegramBotToken) return;
          const telegram = new TelegramApiClient(cfg.telegramBotToken);
          await telegram.sendTextMessage(chatId, text);
        });

      await sendConfirmation(
        result.chatId,
        `Gmail account ${result.status.email} is now connected, Sir. Your credentials are encrypted and stored securely on the server. Email reading and actions are not enabled yet in Module 4.`,
        liveConfig,
      ).catch((notifyErr) => {
        log('warn', 'gmail_oauth_telegram_notify_failed', {
          telegramUserId: result.telegramUserId,
          error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        });
      });

      res.status(200).send(
        renderGmailCallbackHtml({
          ok: true,
          title: 'Gmail Connected',
          message:
            'Your Google account authorization is complete and your credentials are encrypted on the server.',
          email: result.status.email,
        }),
      );
    } catch (error) {
      const isBadRequest =
        error instanceof GmailOAuthStateError ||
        error instanceof GmailOAuthExchangeError ||
        error instanceof GmailOAuthConfigError;
      const safeMessage = isBadRequest
        ? error.message
        : 'Unable to complete Gmail authorization right now. Please try /gmail connect again from Telegram.';
      log('warn', 'gmail_oauth_callback_failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      res.status(isBadRequest ? 400 : 500).send(
        renderGmailCallbackHtml({
          ok: false,
          title: 'Gmail Connection Failed',
          message: safeMessage,
        }),
      );
    }
  };

  app.get('/api/integrations/gmail/callback', handleGmailCallback);
  app.get('/api/integrations/gmail/callback/', handleGmailCallback);

  app.post('/api/integrations/gmail/connect', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    const liveConfig = resolveConfig();
    const rawChatId = Number(req.body?.chatId ?? ctx.userId);
    const chatId = Number.isSafeInteger(rawChatId) && rawChatId > 0 ? rawChatId : ctx.userId;

    try {
      const started = await startGmailOAuthFlow({
        telegramUserId: ctx.userId,
        chatId,
        config: liveConfig,
        storage: ctx.storage,
      });
      res.status(200).json({
        ok: true,
        authorizationUrl: started.authorizationUrl,
        expiresAt: started.expiresAt,
        redirectUri: started.redirectUri,
        scopes: started.scopes,
      });
    } catch (error) {
      const status =
        error instanceof GmailOAuthConfigError
          ? 503
          : error instanceof GmailOAuthStateError
            ? 403
            : 500;
      res.status(status).json({
        ok: false,
        error:
          error instanceof Error ? error.message : 'Failed to initiate Gmail OAuth flow.',
      });
    }
  });

  app.get('/api/integrations/gmail/status', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const status = await getGmailPublicStatus(ctx.userId, resolveConfig(), ctx.storage);
      res.status(200).json({ ok: true, gmail: status });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to load Gmail status.',
      });
    }
  });

  app.post('/api/integrations/gmail/disconnect', async (req: Request, res: Response) => {
    const ctx = authorizeProjectsApi(req, res);
    if (!ctx) return;
    try {
      const result = await disconnectGmailConnection({
        telegramUserId: ctx.userId,
        config: resolveConfig(),
        storage: ctx.storage,
        fetchImpl: options.gmailFetch,
      });
      res.status(200).json({ ok: true, ...result });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to disconnect Gmail.',
      });
    }
  });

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
