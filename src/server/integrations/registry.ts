import type { StorageRepository } from '../services/database.ts';
import { runGroundedWebResearch } from '../services/gemini.ts';
import {
  detectSecretInMemory,
  inspectMemoryCandidate,
  normalizeMemoryCategory,
  normalizeMemoryKey,
  normalizeProjectKey,
} from '../services/memory.ts';
import type {
  IntegrationContext,
  JarvisIntegration,
  MemoryCategory,
} from '../types.ts';

export function createJarvisIntegrations(
  storage: StorageRepository,
): JarvisIntegration[] {
  const memoryIntegration: JarvisIntegration = {
    id: 'memory',
    name: 'Persistent Memory',
    description:
      'Stores, searches, updates, and protects long-term personal and project-scoped memories.',
    status: 'active',
    tools: [
      {
        type: 'function',
        name: 'save_memory',
        description:
          'Save a durable long-term memory (preference, fact, project, schedule, contact, decision, important_date, or general). Rejects secrets/credentials and flags duplicates or conflicts for clarification.',
        parameters: {
          type: 'object',
          properties: {
            memoryKey: {
              type: 'string',
              description: 'Short snake_case identifier, e.g. dmw_delivery_deadline or preferred_coffee',
            },
            category: {
              type: 'string',
              description:
                'One of: preference, fact, project, schedule, contact, decision, important_date, general',
            },
            projectKey: {
              type: 'string',
              description:
                'Optional project slug when scoped to a project, e.g. dmw, wwcf_pandi, school, personal, tech',
            },
            content: {
              type: 'string',
              description: 'Concise factual statement to remember across future sessions.',
            },
            importance: {
              type: 'number',
              description: 'Importance from 1 (low) to 5 (critical). Default 3.',
            },
            confirmOverwrite: {
              type: 'boolean',
              description:
                'Set true only when Sir has explicitly confirmed replacing an existing conflicting memory.',
            },
          },
          required: ['memoryKey', 'category', 'content'],
        },
      },
      {
        type: 'function',
        name: 'update_memory',
        description:
          'Explicitly update or revise an existing stored long-term memory by memoryKey.',
        parameters: {
          type: 'object',
          properties: {
            memoryKey: {
              type: 'string',
              description: 'Exact memoryKey of the memory to update.',
            },
            content: {
              type: 'string',
              description: 'Updated factual content.',
            },
            category: {
              type: 'string',
              description:
                'Optional updated category: preference, fact, project, schedule, contact, decision, important_date, general',
            },
            projectKey: {
              type: 'string',
              description: 'Optional updated project slug.',
            },
            importance: {
              type: 'number',
              description: 'Optional updated importance from 1 to 5.',
            },
          },
          required: ['memoryKey', 'content'],
        },
      },
      {
        type: 'function',
        name: 'search_memories',
        description:
          'Search stored long-term memories by keyword, topic, category, or projectKey.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Search keywords, topic, or project name (e.g. DMW, deadline, coffee).',
            },
            category: {
              type: 'string',
              description: 'Optional category filter.',
            },
            projectKey: {
              type: 'string',
              description: 'Optional project slug filter.',
            },
            limit: {
              type: 'number',
              description: 'Maximum results to return (default 10).',
            },
          },
          required: ['query'],
        },
      },
      {
        type: 'function',
        name: 'forget_memory',
        description: 'Delete a stored long-term memory by its exact memoryKey.',
        parameters: {
          type: 'object',
          properties: {
            memoryKey: {
              type: 'string',
              description: 'The memoryKey to remove.',
            },
          },
          required: ['memoryKey'],
        },
      },
    ],
    async execute(toolName, args, context) {
      if (toolName === 'save_memory') {
        const category: MemoryCategory = normalizeMemoryCategory(args.category);
        const memoryKey = normalizeMemoryKey(args.memoryKey);
        const projectKey = normalizeProjectKey(args.projectKey);
        const content = String(args.content ?? '').trim();
        const importance = Number(args.importance ?? 3);
        const confirmOverwrite = args.confirmOverwrite === true;

        if (!content) {
          return { ok: false, error: 'Memory content cannot be empty.' };
        }

        const secretCheck = detectSecretInMemory(memoryKey, content);
        if (secretCheck.hasSecret) {
          return {
            ok: false,
            rejectedReason: 'secret_detected',
            error: secretCheck.reason,
          };
        }

        const existingMemories = await storage.listMemories(context.telegramUserId, 100);
        const inspection = inspectMemoryCandidate(
          {
            memoryKey,
            category,
            projectKey,
            content,
            confirmOverwrite,
          },
          existingMemories,
        );

        if (inspection.status === 'duplicate' && inspection.existing) {
          return {
            ok: true,
            duplicatePrevented: true,
            memoryKey: inspection.existing.memoryKey,
            category: inspection.existing.category,
            projectKey: inspection.existing.projectKey ?? null,
            message: inspection.reason,
          };
        }

        if (inspection.status === 'conflict' && inspection.existing) {
          return {
            ok: false,
            conflictDetected: true,
            needsClarification: true,
            existingMemory: {
              memoryKey: inspection.existing.memoryKey,
              category: inspection.existing.category,
              projectKey: inspection.existing.projectKey ?? null,
              content: inspection.existing.content,
              updatedAt: inspection.existing.updatedAt,
            },
            message: inspection.reason,
          };
        }

        const saved = await storage.upsertMemory({
          telegramUserId: context.telegramUserId,
          category,
          memoryKey,
          projectKey,
          content,
          importance: Number.isFinite(importance) ? importance : 3,
        });
        return {
          ok: true,
          memoryKey: saved.memoryKey,
          category: saved.category,
          projectKey: saved.projectKey ?? null,
        };
      }

      if (toolName === 'update_memory') {
        const memoryKey = normalizeMemoryKey(args.memoryKey);
        const content = String(args.content ?? '').trim();
        if (!content) {
          return { ok: false, error: 'Updated memory content cannot be empty.' };
        }

        const secretCheck = detectSecretInMemory(memoryKey, content);
        if (secretCheck.hasSecret) {
          return {
            ok: false,
            rejectedReason: 'secret_detected',
            error: secretCheck.reason,
          };
        }

        const existing = await storage.getMemory(context.telegramUserId, memoryKey);
        const category = args.category
          ? normalizeMemoryCategory(args.category)
          : (existing?.category ?? 'general');
        const projectKey =
          args.projectKey !== undefined
            ? normalizeProjectKey(args.projectKey)
            : (existing?.projectKey ?? null);
        const importance =
          args.importance !== undefined ? Number(args.importance) : (existing?.importance ?? 3);

        const saved = await storage.upsertMemory({
          telegramUserId: context.telegramUserId,
          category,
          memoryKey,
          projectKey,
          content,
          importance,
        });
        return {
          ok: true,
          updated: Boolean(existing),
          memoryKey: saved.memoryKey,
          category: saved.category,
          projectKey: saved.projectKey ?? null,
          previousContent: existing?.content ?? null,
          content: saved.content,
        };
      }

      if (toolName === 'search_memories') {
        const query = String(args.query ?? '').trim();
        const category = args.category ? normalizeMemoryCategory(args.category) : undefined;
        const projectKey =
          args.projectKey !== undefined ? normalizeProjectKey(args.projectKey) : undefined;
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.min(25, Math.max(1, Math.round(args.limit)))
            : 10;

        const results = await storage.searchMemories(context.telegramUserId, query, {
          category,
          projectKey,
          limit,
        });
        return {
          ok: true,
          count: results.length,
          memories: results.map((m) => ({
            memoryKey: m.memoryKey,
            category: m.category,
            projectKey: m.projectKey ?? null,
            importance: m.importance,
            content: m.content,
            updatedAt: m.updatedAt,
          })),
        };
      }

      if (toolName === 'forget_memory') {
        const rawKey = String(args.memoryKey ?? '').trim();
        const cleanKey = normalizeMemoryKey(rawKey);
        const deleted = await storage.deleteMemory(context.telegramUserId, cleanKey);
        if (deleted) {
          return { ok: true, deleted: true, memoryKey: cleanKey };
        }
        const candidates = await storage.searchMemories(
          context.telegramUserId,
          rawKey.replace(/_/g, ' '),
          { limit: 5 },
        );
        return {
          ok: false,
          deleted: false,
          memoryKey: cleanKey,
          candidates: candidates.map((m) => ({
            memoryKey: m.memoryKey,
            category: m.category,
            content: m.content,
          })),
          message:
            candidates.length > 0
              ? 'Exact memoryKey not found. Ask Sir which candidate memoryKey to delete.'
              : 'No matching stored memory was found.',
        };
      }

      return { ok: false, error: `Unsupported memory tool: ${toolName}` };
    },
  };

  const remindersIntegration: JarvisIntegration = {
    id: 'reminders',
    name: 'Reminders & Tasks',
    description: 'Creates, lists, and completes persistent reminders in PostgreSQL.',
    status: 'active',
    tools: [
      {
        type: 'function',
        name: 'create_reminder',
        description: 'Create a persistent reminder or follow-up task for the user.',
        parameters: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Short description of what to remind the user about.',
            },
            dueAt: {
              type: 'string',
              description: 'Optional ISO-8601 timestamp or human due date note.',
            },
          },
          required: ['title'],
        },
      },
      {
        type: 'function',
        name: 'list_reminders',
        description: 'List the user’s pending reminders.',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
      {
        type: 'function',
        name: 'complete_reminder',
        description: 'Mark a pending reminder as completed by matching its title or ID.',
        parameters: {
          type: 'object',
          properties: {
            titleOrId: {
              type: 'string',
              description: 'Title substring or ID of the reminder to mark completed.',
            },
          },
          required: ['titleOrId'],
        },
      },
    ],
    async execute(toolName, args, context) {
      if (toolName === 'create_reminder') {
        const title = String(args.title ?? '').trim();
        if (!title) {
          return { ok: false, error: 'Reminder title is required.' };
        }
        const dueAtRaw = args.dueAt ? String(args.dueAt) : null;
        const parsedDate =
          dueAtRaw && !Number.isNaN(Date.parse(dueAtRaw))
            ? new Date(dueAtRaw).toISOString()
            : null;
        const created = await storage.createReminder({
          telegramUserId: context.telegramUserId,
          chatId: context.chatId,
          title,
          dueAt: parsedDate,
        });
        return { ok: true, reminder: created };
      }

      if (toolName === 'list_reminders') {
        const reminders = await storage.listReminders(context.telegramUserId, 'pending');
        return { ok: true, reminders };
      }

      if (toolName === 'complete_reminder') {
        const completed = await storage.completeReminder(
          context.telegramUserId,
          String(args.titleOrId ?? ''),
        );
        return completed
          ? { ok: true, completed }
          : { ok: false, message: 'No matching pending reminder found.' };
      }

      return { ok: false, error: `Unsupported reminder tool: ${toolName}` };
    },
  };

  const webResearchIntegration: JarvisIntegration = {
    id: 'web_research',
    name: 'Web Research',
    description: 'Live Google Search grounding via Gemini for current events and facts.',
    status: 'active',
    tools: [
      {
        type: 'function',
        name: 'web_research',
        description:
          'Search the live web for recent events, current prices, documentation, weather, or up-to-date facts.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Focused search query.',
            },
          },
          required: ['query'],
        },
      },
    ],
    async execute(_toolName, args, context: IntegrationContext) {
      const query = String(args.query ?? '').trim();
      if (!query) {
        return { ok: false, error: 'Search query cannot be empty.' };
      }
      const research = await runGroundedWebResearch(query);
      await storage.logIntegrationTask(
        context.telegramUserId,
        'web_research',
        'search',
        { query },
        'completed',
        { sourceCount: research.sources.length },
      );
      return { ok: true, ...research };
    },
  };

  const fileAnalysisIntegration: JarvisIntegration = {
    id: 'file_analysis',
    name: 'File & Image Analysis',
    description: 'Analyzes uploaded Telegram documents (PDF, TXT, CSV, JSON) and images.',
    status: 'active',
    tools: [],
    async execute() {
      return { ok: true };
    },
  };

  const gmailIntegration: JarvisIntegration = {
    id: 'gmail',
    name: 'Gmail Integration',
    description: 'Extensible adapter for inbox triage, search, and draft composition.',
    status: 'adapter_ready',
    tools: [
      {
        type: 'function',
        name: 'gmail_action',
        description:
          'Check Gmail integration status or queue an email triage/draft request when Gmail OAuth is connected.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: 'Action such as check_inbox, search_emails, or draft_email',
            },
            query: {
              type: 'string',
              description: 'Optional email query or draft instructions.',
            },
          },
          required: ['action'],
        },
      },
    ],
    async execute(_toolName, args, context) {
      const action = String(args.action ?? 'status');
      const configured = Boolean(
        process.env.GMAIL_CLIENT_ID && process.env.GMAIL_REFRESH_TOKEN,
      );
      await storage.logIntegrationTask(
        context.telegramUserId,
        'gmail',
        action,
        args,
        configured ? 'queued' : 'failed',
      );
      if (!configured) {
        return {
          ok: false,
          connected: false,
          message:
            'Gmail adapter is registered but not yet connected. Configure Gmail OAuth credentials on the server to enable inbox access.',
        };
      }
      return {
        ok: true,
        connected: true,
        queuedAction: action,
      };
    },
  };

  const computerAutomationIntegration: JarvisIntegration = {
    id: 'computer_automation',
    name: 'Computer Automation',
    description: 'Extensible bridge for triggering remote desktop or workflow automations.',
    status: 'adapter_ready',
    tools: [
      {
        type: 'function',
        name: 'queue_automation_task',
        description:
          'Queue a computer automation command for an authorized local agent bridge.',
        parameters: {
          type: 'object',
          properties: {
            commandName: {
              type: 'string',
              description: 'Named automation workflow or safe action identifier.',
            },
            parameters: {
              type: 'string',
              description: 'Optional JSON or text parameters for the workflow.',
            },
          },
          required: ['commandName'],
        },
      },
    ],
    async execute(_toolName, args, context) {
      const commandName = String(args.commandName ?? '').trim();
      const bridgeConfigured = Boolean(process.env.AUTOMATION_BRIDGE_URL);
      await storage.logIntegrationTask(
        context.telegramUserId,
        'computer_automation',
        commandName || 'unknown',
        args,
        bridgeConfigured ? 'queued' : 'failed',
      );
      return {
        ok: bridgeConfigured,
        connected: bridgeConfigured,
        message: bridgeConfigured
          ? `Automation task "${commandName}" queued for your bridge.`
          : 'Computer Automation adapter is registered and logged your request, but no AUTOMATION_BRIDGE_URL worker is connected yet.',
      };
    },
  };

  return [
    memoryIntegration,
    remindersIntegration,
    webResearchIntegration,
    fileAnalysisIntegration,
    gmailIntegration,
    computerAutomationIntegration,
  ];
}
